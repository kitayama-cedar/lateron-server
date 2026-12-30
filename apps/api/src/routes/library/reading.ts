import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryStats,
  libraryReading as reading,
} from '../../db/sqlite/schema';
import {
  editReading,
  type ReadingOperation,
  type ReadingState,
  type StoredLibraryArticle,
} from './article';
import { LibraryError } from './errors';

export const maxArticleBytes = 8 * 1024 * 1024;
export const readingJoin = and(
  eq(article.owner, reading.owner),
  eq(article.id, reading.id),
);
export const articleBytes = sql<number>`coalesce(${reading.baseBytes}+octet_length(${reading.state}),octet_length(${article.data}))`;

// 只在首次编辑或整篇更新后读取原文档，后续只读写阅读字段与对应冲突时钟。
export async function updateReading(
  tx: SqliteTransaction,
  owner: string,
  op: ReadingOperation,
) {
  const id = op.entry;
  const [row] = await tx
    .select()
    .from(reading)
    .where(and(eq(reading.owner, owner), eq(reading.id, id)));
  let state: ReadingState;
  let baseBytes: number;
  if (row) {
    state = JSON.parse(row.state);
    baseBytes = row.baseBytes;
  } else {
    const [source] = await tx
      .select({ data: article.data })
      .from(article)
      .where(and(eq(article.owner, owner), eq(article.id, id)));
    if (!source?.data) return false;
    const {
      entry: { is_read, is_archived, is_starred },
      times,
      position,
    }: StoredLibraryArticle = JSON.parse(source.data);
    state = {
      entry: { is_read, is_archived, is_starred },
      times: {},
      ...(position ? { position } : {}),
    };
    for (const name of [
      'created',
      'position',
      'is_read',
      'is_archived',
      'is_starred',
    ]) {
      const value = times[name];
      if (value !== undefined) state.times[name] = value;
    }
    // 仅这几个字段可变，用等长的嵌套结构计算 UTF-8 大小差；非空时钟间另有一个逗号。
    baseBytes =
      Buffer.byteLength(source.data) - Buffer.byteLength(JSON.stringify(state));
    if (!Object.keys(state.times).length && Object.keys(times).length)
      baseBytes++;
  }
  if (op.time < (state.times.created ?? 0) || !editReading(state, op))
    return false;
  const fields = { state: JSON.stringify(state), baseBytes };
  if (baseBytes + Buffer.byteLength(fields.state) > maxArticleBytes)
    throw new LibraryError('SYNC_TOO_LARGE');
  await tx
    .insert(reading)
    .values({ owner, id, ...fields })
    .onConflictDoUpdate({ target: [reading.owner, reading.id], set: fields });
  if (op.type === 'flag')
    await tx
      .update(libraryStats)
      .set({
        isRead: state.entry.is_read,
        archived: state.entry.is_archived,
        starred: state.entry.is_starred,
      })
      .where(and(eq(libraryStats.owner, owner), eq(libraryStats.id, id)));
  return true;
}

export function mergedArticle(data: string, state: string | null) {
  const value: StoredLibraryArticle = JSON.parse(data);
  if (state) {
    const overlay: ReadingState = JSON.parse(state);
    Object.assign(value.entry, overlay.entry);
    Object.assign(value.times, overlay.times);
    if (overlay.position) value.position = overlay.position;
  }
  return value;
}

export async function visibleArticles(
  tx: SqliteTransaction,
  owner: string,
  ids?: string[],
) {
  if (ids && !ids.length) return [];
  const rows = await tx
    .select({ data: article.data, state: reading.state })
    .from(article)
    .leftJoin(reading, readingJoin)
    .where(
      and(
        eq(article.owner, owner),
        isNotNull(article.data),
        ids ? inArray(article.id, ids) : undefined,
      ),
    )
    .orderBy(article.id);
  return rows.map((row) => {
    const { times: _, ...visible } = mergedArticle(
      row.data ?? 'null',
      row.state,
    );
    return visible;
  });
}
