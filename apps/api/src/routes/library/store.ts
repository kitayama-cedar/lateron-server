import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryBody as body,
  libraryState as library,
} from '../../db/sqlite/schema';
import { editArticle, type StoredLibraryArticle, saveArticle } from './article';
import {
  assign,
  categorize,
  type StoredLibraryCollections,
  unassign,
} from './collections';
import { LibraryError } from './errors';
import type {
  LibraryExchangeRequest,
  LibraryExchangeResponse,
  LibraryOperation,
  SyncArticleDto,
} from './sync-model';

const maxArticleBytes = 8 * 1024 * 1024;
const maxSnapshotBytes = 16 * 1024 * 1024;

// 原文、划线和完成问答均为活跃引用；任何引用都必须属于同一账号。
const referenced = sql`a.data is not null and (a.body_key=b.key
  or exists(select 1 from json_each(a.data,'$.marks') m where json_extract(m.value,'$.body_key')=b.key)
  or exists(select 1 from json_each(a.data,'$.qa') q where json_extract(q.value,'$.body_key')=b.key))`;
export async function upload(
  tx: SqliteTransaction,
  owner: string,
  key: string,
  markdown: string,
) {
  const hash = createHash('sha256')
    .update('folinel.markdown.v1\0')
    .update(markdown)
    .digest('hex');
  if (key !== `p1:${hash}` || !markdown.isWellFormed())
    throw new LibraryError('INVALID_REQUEST');
  const uploadedAt = Date.now();
  await tx
    .insert(body)
    .values({ owner, key, markdown, uploadedAt })
    .onConflictDoUpdate({
      target: [body.owner, body.key],
      set: { uploadedAt },
    });
  return { key };
}

export async function download(
  tx: SqliteTransaction,
  owner: string,
  key: string,
) {
  const [found] = await tx.all<{
    markdown: string;
  }>(sql`select b.markdown from browser_body b
    where b.owner_id=${owner} and b.key=${key}
    and exists(select 1 from browser_article a where a.owner_id=b.owner_id and ${referenced}) limit 1`);
  if (!found) throw new LibraryError('BODY_NOT_FOUND');
  return { key, markdown: found.markdown };
}

// 暂存未发布或已无引用的正文分批回收，保留其他文章仍在使用的版本。
export async function collectBodies(tx: SqliteTransaction, now: Date) {
  const cutoff = now.getTime() - 30 * 86400_000;
  await tx.run(sql`delete from browser_body where rowid in (
    select b.rowid from browser_body b where b.uploaded_at < ${cutoff}
    and not exists (select 1 from browser_article a where a.owner_id=b.owner_id and ${referenced}) limit 50)`);
}

async function updateEntry(
  tx: SqliteTransaction,
  owner: string,
  c: StoredLibraryCollections,
  op: Extract<LibraryOperation, { entry: string }>,
) {
  const id = op.entry;
  const [row] = await tx
    .select()
    .from(article)
    .where(and(eq(article.owner, owner), eq(article.id, id)));
  let value: StoredLibraryArticle | undefined = row?.data
    ? JSON.parse(row.data)
    : undefined;
  let saved = row?.saved ?? 0;
  if (op.type === 'save') {
    if (saved >= op.time || (value && !op.refresh)) return false;
    const [uploaded] = await tx
      .select({ key: body.key })
      .from(body)
      .where(and(eq(body.owner, owner), eq(body.key, op.key)));
    if (!uploaded) throw new LibraryError('BODY_NOT_FOUND');
    value = saveArticle(op, value);
    saved = op.time;
  } else if (op.type === 'delete') {
    if (saved >= op.time) return false;
    unassign(c, id);
    value = undefined;
    saved = op.time;
  } else {
    if (!value || op.time < (value.times.created ?? 0)) return false;
    if (op.type === 'folder' || op.type === 'tag') {
      assign(c, op);
      return false;
    }
    if (op.type === 'qaPut') {
      const [uploaded] = await tx
        .select({ key: body.key })
        .from(body)
        .where(and(eq(body.owner, owner), eq(body.key, op.bodyKey)));
      if (!uploaded) throw new LibraryError('BODY_NOT_FOUND');
    }
    editArticle(value, op);
  }
  if (value) value.times.created ??= saved;
  const data = value ? JSON.stringify(value) : null;
  if (data && Buffer.byteLength(data) > maxArticleBytes)
    throw new LibraryError('SYNC_TOO_LARGE');
  if (row?.data === data && saved === row.saved) return false;
  const fields = { saved, bodyKey: value?.content.body_key ?? null, data };
  await tx
    .insert(article)
    .values({ owner, id, ...fields })
    .onConflictDoUpdate({ target: [article.owner, article.id], set: fields });
  return true;
}

export async function exchange(
  tx: SqliteTransaction,
  owner: string,
  input: LibraryExchangeRequest,
): Promise<LibraryExchangeResponse> {
  const [current] = await tx
    .select()
    .from(library)
    .where(eq(library.owner, owner));
  const version = current?.version ?? '0';
  if ('reader' in input && input.version === version) return { version };
  const c: StoredLibraryCollections = current
    ? JSON.parse(current.collections)
    : { folders: [], tags: [], entry_folders: [], entry_tags: [], times: {} };
  if ('reader' in input) {
    const [size] = await tx.all<{ bytes: number }>(
      sql`select coalesce(sum(octet_length(data)),0) bytes from browser_article where owner_id=${owner} and data is not null`,
    );
    if (
      (size?.bytes ?? 0) + Buffer.byteLength(current?.collections ?? '') >
      maxSnapshotBytes
    )
      throw new LibraryError('SYNC_TOO_LARGE');
    const rows = await tx
      .select({ data: article.data })
      .from(article)
      .where(and(eq(article.owner, owner), isNotNull(article.data)));
    const articles: SyncArticleDto[] = rows.map((row) => {
      const { times: _, ...visible }: StoredLibraryArticle = JSON.parse(
        row.data ?? 'null',
      );
      return visible;
    });
    const { times: _, ...collections } = c;
    return { version, articles, ...collections };
  }
  const op = input.operation;
  const before = current?.collections ?? JSON.stringify(c);
  let changed = false;
  if ('id' in op) categorize(c, op);
  else changed = await updateEntry(tx, owner, c, op);
  const collections = JSON.stringify(c);
  if (!changed && collections === before) return { changed: false };
  const fields = { version: randomUUID(), collections };
  await tx
    .insert(library)
    .values({ owner, ...fields })
    .onConflictDoUpdate({ target: library.owner, set: fields });
  return { changed: true };
}
