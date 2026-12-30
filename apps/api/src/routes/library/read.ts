import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryBody as body,
  libraryState as library,
} from '../../db/sqlite/schema';
import { withSyncReader } from './access';
import { LibraryError } from './errors';

const maxArticles = 500;
const maxBodyBytes = 1_000_000;
const maxTotalBytes = 8_000_000;
type ReadOptions = { signal?: AbortSignal };
export type ArticleSource = { id: string; title: string; bodyKey: string };

function rejected(): never {
  throw new Error('内容库读取失败。');
}
function stringValue(value: unknown, max: number, required = false): string {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    (required && !value.length) ||
    !value.isWellFormed()
  )
    rejected();
  return value;
}
function bodyKeyValue(value: unknown) {
  const key = stringValue(value, 256, true);
  if (!/^p1:[0-9a-f]{64}$/.test(key)) rejected();
  return key;
}

// 只投影 AI 所需元数据，不把批注、解析结果或正文装载进清单。
function jsonField(path: string, max: number) {
  const value = sql`json_extract(${article.data}, ${path})`;
  return sql<unknown>`case when json_valid(${article.data}) then
    case when octet_length(${value}) <= ${max * 4} then ${value} end end`;
}
export async function sourcesInSnapshot(
  tx: SqliteTransaction,
  owner: string,
  ids?: readonly string[],
): Promise<ArticleSource[]> {
  const rows = await tx
    .select({
      id: article.id,
      bodyKey: article.bodyKey,
      entryId: jsonField('$.entry.id', 256),
      title: jsonField('$.entry.title', 4096),
      contentId: jsonField('$.content.entry_id', 256),
      contentKey: jsonField('$.content.body_key', 256),
    })
    .from(article)
    .where(
      and(
        eq(article.owner, owner),
        isNotNull(article.data),
        ids ? inArray(article.id, [...ids]) : undefined,
      ),
    )
    .orderBy(article.id)
    .limit(maxArticles + 1);
  if (rows.length > maxArticles) rejected();
  return rows.map((row) => {
    const id = stringValue(row.id, 256, true);
    const bodyKey = bodyKeyValue(row.bodyKey);
    if (
      row.entryId !== id ||
      row.contentId !== id ||
      row.contentKey !== bodyKey
    )
      rejected();
    return { id, title: stringValue(row.title, 4096), bodyKey };
  });
}
async function versionInSnapshot(tx: SqliteTransaction, owner: string) {
  const [current] = await tx
    .select({ version: library.version })
    .from(library)
    .where(eq(library.owner, owner));
  return stringValue(current?.version ?? '0', 4096, true);
}
async function withReader<T>(
  authorization: string,
  options: ReadOptions,
  read: (tx: SqliteTransaction, owner: string) => Promise<T>,
): Promise<T> {
  try {
    options.signal?.throwIfAborted();
    // 官方基础 Bearer 检查与所有查询共用短事务；不在事务中重新进入数据库入口。
    return await withSyncReader(authorization, async (tx, owner) => {
      options.signal?.throwIfAborted();
      const result = await read(tx, owner);
      options.signal?.throwIfAborted();
      return result;
    });
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    rejected();
  }
}

/** 本人版本和文章元数据来自同一 SQLite 快照，不读取正文。 */
export function readArticleSnapshot(
  authorization: string,
  options: ReadOptions & { articleId?: string } = {},
): Promise<{ version: string; articles: ArticleSource[] }> {
  return withReader(authorization, options, async (tx, owner) => ({
    version: await versionInSnapshot(tx, owner),
    articles: await sourcesInSnapshot(
      tx,
      owner,
      options.articleId === undefined ? undefined : [options.articleId],
    ),
  }));
}

// 仅复核实际送给上游的来源。用户修改阅读进度、分类或其他文章不会改变证据。
export async function sourcesCurrent(
  tx: SqliteTransaction,
  owner: string,
  sources: readonly ArticleSource[],
) {
  if (!sources.length) return true;
  const selected = new Map(sources.map((s) => [s.id, s]));
  const current = await sourcesInSnapshot(tx, owner, [...selected.keys()]);
  return (
    current.length === selected.size &&
    current.every((row) => {
      const old = selected.get(row.id);
      return old?.bodyKey === row.bodyKey && old.title === row.title;
    })
  );
}

/** 只读取当前本人文章仍引用的正文；旧键、暂存正文和跨账号来源均不可读取。 */
export function readArticleBodies(
  authorization: string,
  sources: readonly ArticleSource[],
  options: ReadOptions = {},
): Promise<Map<string, string>> {
  return withReader(authorization, options, async (tx, owner) => {
    if (!Array.isArray(sources) || sources.length > maxArticles) rejected();
    const requested = new Map<string, string>();
    for (const source of sources) {
      const id = stringValue(source?.id, 256, true);
      const key = bodyKeyValue(source?.bodyKey);
      stringValue(source?.title, 4096);
      const prior = requested.get(id);
      if (prior !== undefined && prior !== key) rejected();
      requested.set(id, key);
    }
    if (!requested.size) return new Map();
    const current = new Map(
      (await sourcesInSnapshot(tx, owner, [...requested.keys()])).map(
        ({ id, bodyKey }) => [id, bodyKey],
      ),
    );
    for (const [id, key] of requested) {
      if (current.get(id) !== key) rejected();
    }
    const keys = [...new Set(requested.values())];
    const scope = and(eq(body.owner, owner), inArray(body.key, keys));
    // 先在数据库中计算 UTF-8 字节数；超限时绝不把正文值传回进程。
    const sizes = await tx
      .select({
        key: body.key,
        bytes: sql<number>`octet_length(${body.markdown})`,
        kind: sql<string>`typeof(${body.markdown})`,
      })
      .from(body)
      .where(scope);
    if (sizes.length !== keys.length) rejected();
    let total = 0;
    for (const { bytes, kind } of sizes) {
      if (
        kind !== 'text' ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        bytes > maxBodyBytes
      )
        rejected();
      total += bytes;
      if (total > maxTotalBytes) rejected();
    }
    options.signal?.throwIfAborted();
    const rows = await tx
      .select({ key: body.key, markdown: body.markdown })
      .from(body)
      .where(
        and(scope, sql`octet_length(${body.markdown}) <= ${maxBodyBytes}`),
      );
    if (rows.length !== keys.length) rejected();
    const bodies = new Map<string, string>();
    for (const { key, markdown } of rows) {
      options.signal?.throwIfAborted();
      if (typeof markdown !== 'string' || !markdown.isWellFormed()) rejected();
      const hash = createHash('sha256')
        .update('folinel.markdown.v1\0')
        .update(markdown)
        .digest('hex');
      if (key !== `p1:${hash}`) rejected();
      bodies.set(key, markdown);
    }
    return bodies;
  });
}

/** 每次复核都重新验证本人 Bearer，并在同一事务读取当前版本。 */
export function isArticleSnapshotCurrent(
  authorization: string,
  version: string,
  options: ReadOptions = {},
): Promise<boolean> {
  return withReader(authorization, options, async (tx, owner) => {
    stringValue(version, 4096, true);
    return (await versionInSnapshot(tx, owner)) === version;
  });
}
