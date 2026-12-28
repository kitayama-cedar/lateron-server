import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:crdt_sync/crdt_sync.dart';
import 'package:crdt_sync/src/article_bodies.dart';
import 'package:crdt_sync/src/body_codec.dart';
import 'package:crdt_sync/src/database.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

void main() {
  final random = Random.secure();
  final secret = base64Url.encode(
    List.generate(24, (_) => random.nextInt(256)),
  );
  final a = 'a' * 64, b = 'b' * 64;
  late String path;
  late CRDTSqlite backend;
  late ArticleBodies bodies;
  late Uri uri;
  late CrdtServer server;
  late int syncAuthCalls;

  Future<void> start(String config) async {
    server = await CrdtServer.open(
      path,
      port: 0,
      authUri: Uri.parse('http://127.0.0.1:1/unused'),
      articleAdminSecret: config,
      authorize: (_) async {
        syncAuthCalls++;
        return a;
      },
    );
    uri = Uri.parse('http://127.0.0.1:${server.port}/internal/admin/articles');
    addTearDown(server.close);
  }

  setUp(() async {
    final dir = await Directory.systemTemp.createTemp('article_admin_');
    addTearDown(() => dir.delete(recursive: true));
    path = '${dir.path}/test.sqlite';
    initializeContentDatabase(path);
    backend = openContentDatabase(path);
    addTearDown(backend.close);
    bodies = ArticleBodies(backend.database);
    syncAuthCalls = 0;
  });

  Future<http.Response> post({String? key, String? raw, Uri? target}) =>
      http.post(
        target ?? uri,
        headers: {
          'authorization': 'Bearer $secret',
          'content-type': 'application/json',
        },
        body: raw ?? jsonEncode({'previewKey': ?key}),
      );

  Future<Map> read({String? key}) async {
    final response = await post(key: key);
    expect(response.statusCode, 200);
    expect(response.headers['cache-control'], 'no-store');
    return jsonDecode(response.body) as Map;
  }

  String put(String library, String text, {bool shared = true}) {
    final key = articleBodyKey(text, shared: shared);
    bodies.put(library, key, text);
    return key;
  }

  test('未配置、长度不足、包含非法字符均关闭入口', () async {
    for (final config in ['', secret.substring(1), '$secret=', '$secret文']) {
      await start(config);
      expect((await post()).statusCode, 404);
    }
    expect(syncAuthCalls, 0);
  });

  test('只接受独立凭据及严格 JSON，不挂在 API 下，也不走用户鉴权', () async {
    await start(secret);
    expect((await http.get(uri)).statusCode, 405);
    expect((await http.post(uri)).statusCode, 401);
    final wrong = await http.post(
      uri,
      headers: {'authorization': 'Bearer ${secret}x'},
    );
    expect(wrong.statusCode, 401);
    expect(wrong.body, isEmpty);
    expect(
      (await post(target: uri.resolve('/api/internal/admin/articles')))
          .statusCode,
      404,
    );
    expect((await post(target: uri.replace(query: 'a=b'))).statusCode, 404);
    for (final raw in [
      'null',
      '[]',
      '{',
      '{"key":1}',
      '{"previewKey":null}',
      '{"previewKey":"s1:bad"}',
      '{"previewKey":null,"previewKey":"s1:$a"}',
      '{"previewKey":"s1:$a","other":1}',
    ]) {
      expect((await post(raw: raw)).statusCode, 400);
    }
    expect((await post(raw: ' ' * 1025)).statusCode, 413);
    expect(await read(), {'objects': 0, 'storedBytes': 0, 'rows': []});
    expect(syncAuthCalls, 0);
    expect(server.metrics['syncRequests'], 0);
  });

  test('同一时刻只处理一个内部请求，不阻塞健康检查与原同步', () async {
    await start(secret);
    final client = HttpClient();
    addTearDown(() => client.close(force: true));
    final pending = await client.postUrl(uri);
    pending.headers.set(HttpHeaders.authorizationHeader, 'Bearer $secret');
    pending.contentLength = 2;
    pending.write('{');
    await pending.flush();
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect((await post()).statusCode, 429);
    expect((await http.get(uri.resolve('/health'))).statusCode, 200);
    final sync = await http.post(
      uri.resolve('/api/v1/account/library/crdt/extension'),
      headers: {
        syncProtocolHeader: syncProtocolVersion,
        'authorization': 'Bearer test',
      },
      body: '{}',
    );
    expect(sync.statusCode, 200);
    expect(syncAuthCalls, 1);
    pending.write('}');
    final response = await pending.close();
    expect(response.statusCode, 200);
    await response.drain<void>();
  });

  test('合并快照和增量，统计可见收藏、实际字节和有效标记，不输出私密字段或写库', () async {
    await start(secret);
    final shared = '测试共享文章' * 200;
    final key = put(a, shared);
    put(b, shared);
    const private = '私有';
    final privateKey = put(a, private, shared: false);
    bodies.publish(a, {key, privateKey});
    final compressed = encodeArticleBody(shared).storedBytes;
    final plain = utf8.encode(private).length;
    final events = <LibraryEvent>[];
    void add(String table, String id, Map<String, dynamic> fields) {
      events.add(rowEvent(table, [id], fields, 1, create: true));
    }

    void article(String id, String bodyKey, String url) {
      add('library_entries', id, {
        'id': id,
        'canonical_url': url,
        'title': '隐私标题',
        'summary': '隐私摘要',
        'saved_at': 1234,
        'updated_at': 5678,
        'is_read': 1,
        'is_starred': 0,
        'kind': bodyKey == privateKey
            ? 'https://invalid.test/private'
            : 'article',
      });
      add('content_bodies', id, {
        'entry_id': id,
        'body_key': bodyKey,
        'result_json': '隐私元数据',
      });
    }

    const url = 'https://invalid.test/a';
    article('e1', key, url);
    article('alias', key, url);
    article('private', privateKey, 'https://invalid.test/b');
    article('deleted', key, 'https://invalid.test/c');
    events.add(rowEvent('library_entries', ['deleted'], null, 2));
    add('article_notes', 'e1', {'entry_id': 'e1', 'body': '整篇笔记'});
    add('article_notes', 'private', {'entry_id': 'private', 'body': '  \n'});
    for (final mark in ['active', 'removed', 'thought']) {
      add('annotations', mark, {
        'id': mark,
        'entry_id': 'alias',
        'has_highlight': mark == 'thought' ? 0 : 1,
        'note': '划线想法',
      });
    }
    events.add(rowEvent('annotations', ['removed'], null, 2));
    final doc = CRDTDocument(documentId: a);
    addTearDown(doc.dispose);
    final handler = libraryHandler(doc)..dispatchAll(events);
    doc.takeSnapshot();
    backend.snapshotStorageForDocument(a).saveSnapshot(doc.snapshot!);
    handler.dispatch(
      rowEvent('library_entries', ['alias'], {'is_starred': 1}, 3),
    );
    await backend.changeStorageForDocument(a).saveChanges(doc.exportChanges());
    events.clear();
    article('e2', key, url);
    final other = CRDTDocument(documentId: b);
    addTearDown(other.dispose);
    libraryHandler(other).dispatchAll(events);
    await backend
        .changeStorageForDocument(b)
        .saveChanges(other.exportChanges());
    int version() =>
        backend.database.select('PRAGMA data_version').single.values.single
            as int;
    final before = version();
    final report = await read();
    expect(report.keys, unorderedEquals(['objects', 'storedBytes', 'rows']));
    expect(report['objects'], 2);
    expect(report['storedBytes'], compressed + plain);
    final common = {
      'savedAt': 1234,
      'updatedAt': 5678,
      'read': true,
      'archived': false,
      'starred': false,
      'kind': 'article',
      'highlights': 0,
      'notes': 0,
    };
    expect(
      report['rows'],
      unorderedEquals([
        {
          ...common,
          'libraryId': a,
          'id': 'alias',
          'bodyKey': key,
          'bytes': compressed,
          'starred': true,
          'highlights': 1,
          'notes': 1,
        },
        {
          ...common,
          'libraryId': a,
          'id': 'private',
          'bodyKey': privateKey,
          'kind': 'unknown',
          'bytes': plain,
        },
        {...common, 'libraryId': b, 'id': 'e2', 'bodyKey': key, 'bytes': null},
      ]),
    );
    expect(await read(key: key), {'markdown': shared});
    expect(version(), before);
    expect(backend.database.select('SELECT * FROM peers'), isEmpty);
    expect(server.metrics['cacheMisses'], 0);
    expect(server.metrics['bodyReadCount'], 0);
  });

  test('预览只允许共享域、摘要匹配且至少有一个活跃授权的对象', () async {
    await start(secret);
    final private = put(a, '私有正文', shared: false);
    final shared = put(b, '共享正文');
    bodies.publish(a, {private});
    expect((await post(key: private)).statusCode, 400);
    expect((await post(key: 's1:$a')).statusCode, 404);
    expect((await post(key: shared)).statusCode, 404);
    bodies.publish(b, {shared});
    expect(await read(key: shared), {'markdown': '共享正文'});
    bodies.publish(b, {});
    final released = await post(key: shared);
    expect(released.statusCode, 404);
    expect(released.body, isEmpty);
    bodies.publish(b, {shared});
    backend.database.execute(
      'UPDATE article_objects SET markdown=? WHERE body_key=?',
      ['错误内容', shared],
    );
    expect((await post(key: shared)).statusCode, 404);
  });

  test('超过四万对象或 CRDT 记录时整次失败，不输出截断数据', () async {
    await start(secret);
    const seq =
        'WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<40001)';
    backend.database.execute(
      "$seq INSERT INTO article_objects SELECT '',x,'' FROM seq",
    );
    final large = await post();
    expect(large.statusCode, 413);
    expect(large.body, isEmpty);
    backend.database.execute('DELETE FROM article_objects');
    backend.database.execute(
      "$seq INSERT INTO changes SELECT ?, 'p', x, 0, zeroblob(1) FROM seq",
      [a],
    );
    expect((await post()).statusCode, 413);
  });

  test('重放前拒绝多库增量及快照累计超过 16 MiB', () async {
    await start(secret);
    final db = backend.database;
    db.execute("INSERT INTO changes VALUES (?, 'p', 1, 0, zeroblob(?))", [
      a,
      8 * 1024 * 1024,
    ]);
    db.execute("INSERT INTO snapshots VALUES (?, 's', zeroblob(?))", [
      b,
      8 * 1024 * 1024 + 1,
    ]);
    final response = await post();
    expect(response.statusCode, 413);
    expect(response.body, isEmpty);
  });

  test('解压或 JSON 转义超出 16 MiB 时拒绝整份预览', () async {
    await start(secret);
    for (final text in [
      '\u0001' * (3 * 1024 * 1024),
      'a' * (16 * 1024 * 1024 + 1),
    ]) {
      final key = put(a, text);
      bodies.publish(a, {key});
      final response = await post(key: key);
      expect(response.statusCode, 413);
      expect(response.body, isEmpty);
    }
  });
}
