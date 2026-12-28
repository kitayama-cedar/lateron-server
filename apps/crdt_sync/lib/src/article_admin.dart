import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
// 复用 folinel_crdt 已锁定的 crypto 3.0.8：Digest 对等长摘要做恒时比较。
// ignore: depend_on_referenced_packages
import 'package:crypto/crypto.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:sqlite3/sqlite3.dart';

import 'body_codec.dart';

const _limit = 40000;
const _maxBytes = 16 * 1024 * 1024;
final _secretFormat = RegExp(r'^[A-Za-z0-9_-]{32,}$');
final _libraryFormat = RegExp(r'^[a-f0-9]{64}$');
final _idFormat = RegExp(r'^[A-Za-z0-9_-]{1,128}$');
final _kindFormat = RegExp(r'^[a-zA-Z][a-zA-Z0-9_-]{0,31}$');

class _Limit implements Exception {
  const _Limit();
}

/// 仅服务本机 Bun。内部凭据不走用户鉴权、会话缓存或同步监控。
class ArticleAdmin {
  ArticleAdmin(this._path, String? secret)
    : _expected = secret != null && _secretFormat.hasMatch(secret)
          ? sha256.convert(ascii.encode('Bearer $secret'))
          : null;

  final String _path;
  final Digest? _expected;
  bool _busy = false;

  Future<void> handle(HttpRequest request) async {
    final response = request.response;
    response.headers.set(HttpHeaders.cacheControlHeader, 'no-store');
    Future<void> reject(int status) async {
      response.statusCode = status;
      await response.close();
    }

    if (_expected == null ||
        request.connectionInfo?.remoteAddress.isLoopback != true) {
      return reject(HttpStatus.notFound);
    }
    if (request.method != 'POST') return reject(HttpStatus.methodNotAllowed);
    final bearer =
        request.headers[HttpHeaders.authorizationHeader]?.singleOrNull;
    if (bearer == null || sha256.convert(utf8.encode(bearer)) != _expected) {
      return reject(HttpStatus.unauthorized);
    }
    if (_busy) return reject(HttpStatus.tooManyRequests);
    _busy = true;
    try {
      String? previewKey;
      try {
        previewKey = await _parse(request).timeout(const Duration(seconds: 3));
      } on FormatException {
        return await reject(HttpStatus.badRequest);
      } on TimeoutException {
        return await reject(HttpStatus.requestTimeout);
      }
      final bytes = await _query(_path, previewKey);
      if (bytes == null) return await reject(HttpStatus.notFound);
      response.headers.contentType = ContentType.json;
      response.contentLength = bytes.length;
      response.add(bytes);
      await response.close().timeout(const Duration(seconds: 10));
    } on _Limit {
      await reject(HttpStatus.requestEntityTooLarge);
    } finally {
      _busy = false;
    }
  }

  Future<String?> _parse(HttpRequest request) async {
    if (request.contentLength > 1024) throw const _Limit();
    final bytes = BytesBuilder();
    await for (final chunk in request.timeout(const Duration(seconds: 3))) {
      if (bytes.length + chunk.length > 1024) throw const _Limit();
      bytes.add(chunk);
    }
    var fields = 0;
    final body = jsonDecode(
      utf8.decode(bytes.takeBytes()),
      reviver: (key, value) {
        if (key != null && ++fields > 1) throw const FormatException();
        return value;
      },
    );
    if (body is! Map) throw const FormatException();
    if (body.isEmpty) return null;
    final key = checkedBodyKey(body['previewKey']);
    if (!key.startsWith('s1:')) throw const FormatException();
    return key;
  }
}

// 只向工作 isolate 传文件路径和已校验的共享键，不传请求、凭据或同步连接。
Future<Uint8List?> _query(String path, String? key) => Isolate.run(() {
  final db = sqlite3.open(path, mode: OpenMode.readOnly);
  try {
    // 同一 WAL 读快照覆盖文档、授权和对象。不能走建表、升级或创建 peer 的入口。
    db.execute('BEGIN');
    return key == null ? _report(db) : _preview(db, key);
  } on _Limit {
    rethrow;
  } catch (_) {
    throw StateError('无法读取文章统计或预览');
  } finally {
    db.close();
  }
});

class _Output implements Sink<List<int>> {
  final bytes = BytesBuilder(copy: false);

  @override
  void add(List<int> chunk) {
    if (bytes.length + chunk.length > _maxBytes) throw const _Limit();
    bytes.add(chunk);
  }

  @override
  void close() {}
}

Uint8List? _preview(Database db, String key) {
  // 仅查询共享域。待发布与释放后的授权均有时间戳，不能用于预览。
  final grants = db
      .select(
        '''
    SELECT count(*) AS n, max(released_at IS NULL) AS active FROM (
      SELECT released_at FROM article_grants INDEXED BY grants_object
      WHERE scope='' AND body_key=? LIMIT ${_limit + 1}
    )
  ''',
        [key],
      )
      .single;
  if (grants['n'] > _limit) throw const _Limit();
  if (grants['active'] != 1) return null;
  final row = db
      .select(
        '''
    SELECT CASE WHEN octet_length(markdown) <= ? THEN markdown END AS value
    FROM article_objects WHERE scope='' AND body_key=?
  ''',
        [_maxBytes, key],
      )
      .singleOrNull;
  if (row == null) return null;
  final raw = row['value'];
  if (raw == null) throw const _Limit();
  final String markdown;
  if (raw is Uint8List) {
    final decoded = _Output();
    decodeCompressedBodyTo(raw, decoded);
    markdown = utf8.decode(decoded.bytes.takeBytes());
  } else {
    markdown = raw as String;
  }
  if (articleBodyKey(markdown, shared: true) != key) return null;
  final output = _Output();
  JsonUtf8Encoder().startChunkedConversion(output)
    ..add({'markdown': markdown})
    ..close();
  return output.bytes.takeBytes();
}

Uint8List _report(Database db) {
  final watch = Stopwatch()..start();
  // octet_length 直接读取 SQLite 记录长度，不加载或解压正文。物理占用包含待回收对象。
  final totals = db.select('''
    SELECT count(*) AS objects, coalesce(sum(n), 0) AS storedBytes FROM (
      SELECT octet_length(markdown) AS n FROM article_objects LIMIT ${_limit + 1}
    )
  ''').single;
  if (totals['objects'] > _limit) throw const _Limit();
  // 先限制底层输入再聚合，避免 documentIds 无界 UNION，忽略仅有 peer 的空库。
  final libraries = db.select('''
    SELECT document_id, count(*) AS records, sum(n) AS size FROM (
      SELECT document_id, octet_length(bytes) AS n FROM changes
      UNION ALL SELECT document_id, octet_length(bytes) AS n FROM snapshots
      LIMIT ${_limit + 1}
    ) GROUP BY document_id
  ''');
  var records = 0, size = 0;
  for (final row in libraries) {
    records += row['records'] as int;
    size += row['size'] as int;
    if (records > _limit || size > _maxBytes) {
      throw const _Limit();
    }
  }
  final output = _Output();
  output.add(
    utf8.encode(
      '{"objects":${totals['objects']},"storedBytes":${totals['storedBytes']},"rows":[',
    ),
  );
  final lookup = db.prepare('''
    SELECT octet_length(markdown) AS n
    FROM article_grants JOIN article_objects USING(scope, body_key)
    WHERE library_id=? AND body_key=? AND scope=? AND released_at IS NULL
  ''');
  var count = 0, scanned = 0;
  try {
    for (final library in libraries) {
      if (watch.elapsed > const Duration(seconds: 10)) throw const _Limit();
      final id = library['document_id'] as String;
      if (!_libraryFormat.hasMatch(id)) throw const FormatException();
      final storage = CRDTSqliteDocumentStorage(
        database: db,
        changes: CRDTSqliteChangeStorage(db, id),
        snapshots: CRDTSqliteSnapshotStorage(db, id),
      );
      final doc = storage.readDocument() as CRDTDocument;
      try {
        final state = libraryHandler(doc).value;
        scanned += state.length;
        if (scanned > _limit) throw const _Limit();
        for (final data in _rows(id, libraryView(state).rows, lookup)) {
          if (++count > _limit) throw const _Limit();
          if (count > 1) output.add(const [44]);
          output.add(utf8.encode(jsonEncode(data)));
        }
      } finally {
        doc.dispose();
      }
      if (watch.elapsed > const Duration(seconds: 10)) throw const _Limit();
    }
  } finally {
    lookup.close();
  }
  output.add(const [93, 125]);
  return output.bytes.takeBytes();
}

bool _enabled(Object? value) => value == 1 || value == true;

Iterable<Map<String, Object?>> _rows(
  String libraryId,
  LibraryState state,
  PreparedStatement lookup,
) sync* {
  final highlights = <String, int>{};
  for (final key in state.keys) {
    if (!key.startsWith('["annotations",')) continue;
    final mark = visibleRow(state, key);
    final entry = mark?['entry_id'];
    if (entry is String && _enabled(mark?['has_highlight'])) {
      highlights[entry] = (highlights[entry] ?? 0) + 1;
    }
  }
  for (final key in state.keys) {
    if (!key.startsWith('["library_entries",')) continue;
    final entry = visibleRow(state, key);
    if (entry == null) continue;
    final id = entry['id'],
        saved = entry['saved_at'],
        updated = entry['updated_at'];
    if (id is! String ||
        !_idFormat.hasMatch(id) ||
        key != rowKey('library_entries', [id]) ||
        saved is! int ||
        updated is! int ||
        saved < 0 ||
        updated < 0 ||
        saved > 253402300799 ||
        updated > 253402300799) {
      continue;
    }
    final content = visibleRow(state, rowKey('content_bodies', [id]));
    if (content == null ||
        content['entry_id'] != id ||
        content['body_key'] == null) {
      continue;
    }
    final bodyKey = checkedBodyKey(content['body_key']);
    final scope = bodyKey.startsWith('s1:') ? '' : libraryId;
    final bytes = lookup.select([libraryId, bodyKey, scope]).singleOrNull?['n'];
    final note = visibleRow(state, rowKey('article_notes', [id]))?['body'];
    final kind = entry['kind'];
    yield {
      'libraryId': libraryId,
      'id': id,
      'bodyKey': bodyKey,
      'savedAt': saved,
      'updatedAt': updated,
      'kind': kind is String && _kindFormat.hasMatch(kind) ? kind : 'unknown',
      'bytes': bytes,
      'read': _enabled(entry['is_read']),
      'starred': _enabled(entry['is_starred']),
      'archived': _enabled(entry['is_archived']),
      'highlights': highlights[id] ?? 0,
      'notes': note is String && note.trim().isNotEmpty ? 1 : 0,
    };
  }
}
