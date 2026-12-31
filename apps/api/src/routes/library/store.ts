import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryBody as body,
  libraryState as library,
  libraryReading,
  librarySweep,
  libraryTrash,
} from '../../db/sqlite/schema';
import { counts } from '../../libs/metrics';
import { editArticle, type StoredLibraryArticle, saveArticle } from './article';
import { recordChange } from './changes';
import {
  assign,
  categorize,
  type StoredLibraryCollections,
  unassign,
} from './collections';
import { LibraryError } from './errors';
import {
  articleBytes,
  maxArticleBytes,
  mergedArticle,
  readingJoin,
  updateReading,
  visibleArticles,
} from './reading';
import {
  moveToTrash,
  recoverEntry,
  requireSlot,
  trashEntry,
} from './retention';
import type {
  LibraryExchangeRequest,
  LibraryExchangeResponse,
  LibraryOperation,
} from './sync-model';

const maxSnapshotBytes = 16 * 1024 * 1024;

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
  counts.uploadedBytes += Buffer.byteLength(markdown);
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
    and exists(select 1 from browser_reference r where r.owner_id=b.owner_id and r.body_key=b.key and r.trash=0) limit 1`);
  if (!found) throw new LibraryError('BODY_NOT_FOUND');
  counts.downloadedBytes += Buffer.byteLength(found.markdown);
  return { key, markdown: found.markdown };
}

// 暂存未发布或已无引用的正文分批回收，保留其他文章仍在使用的版本。
export async function collectBodies(tx: SqliteTransaction, now: Date) {
  const cutoff = now.getTime() - 30 * 86400_000;
  await tx.run(
    sql`delete from browser_trash where rowid in (select rowid from browser_trash where expires_at <= ${now.getTime()} order by expires_at limit 50)`,
  );
  // 先限制候选，再用覆盖索引检查引用；游标与删除同事务，扫完从头复查。
  const [cursor] = await tx
    .select()
    .from(librarySweep)
    .where(eq(librarySweep.id, 1));
  const rows = await tx.all<{
    rid: number;
    at: number;
  }>(sql`select rowid rid, uploaded_at as at from browser_body
    where uploaded_at < ${cutoff} ${cursor ? sql`and (uploaded_at,rowid)>(${cursor.uploadedAt},${cursor.lastRow})` : sql``}
    order by uploaded_at,rowid limit 50`);
  const last = rows.at(-1);
  const deleted = last
    ? await tx.all(sql`delete from browser_body where rowid in (${sql.join(
        rows.map(({ rid }) => sql`${rid}`),
        sql`,`,
      )})
    and not exists(select 1 from browser_reference r where r.owner_id=browser_body.owner_id and r.body_key=browser_body.key) returning rowid`)
    : [];
  if (last && rows.length === 50) {
    const next = { uploadedAt: last.at, lastRow: last.rid };
    await tx
      .insert(librarySweep)
      .values({ id: 1, ...next })
      .onConflictDoUpdate({ target: librarySweep.id, set: next });
  } else if (cursor)
    await tx.delete(librarySweep).where(eq(librarySweep.id, 1));
  return { scanned: rows.length, deleted: deleted.length };
}

async function updateEntry(
  tx: SqliteTransaction,
  owner: string,
  c: StoredLibraryCollections,
  op: Extract<LibraryOperation, { entry: string }>,
) {
  const id = op.entry;
  const [row] = await tx
    .select({
      data: article.data,
      saved: article.saved,
      state: libraryReading.state,
    })
    .from(article)
    .leftJoin(libraryReading, readingJoin)
    .where(and(eq(article.owner, owner), eq(article.id, id)));
  let value: StoredLibraryArticle | undefined = row?.data
    ? mergedArticle(row.data, row.state)
    : undefined;
  let saved = row?.saved ?? 0;
  const original = row?.state ? JSON.stringify(value) : row?.data;
  if (op.type === 'save') {
    if (saved >= op.time || (value && !op.refresh)) return false;
    if (!value) {
      await requireSlot(tx, owner);
      value = await recoverEntry(tx, owner, id, c);
      if (value) value.times.created = op.time;
    }
    const [uploaded] = await tx
      .select({ key: body.key })
      .from(body)
      .where(and(eq(body.owner, owner), eq(body.key, op.key)));
    if (!uploaded) throw new LibraryError('BODY_NOT_FOUND');
    value = saveArticle(op, value);
    saved = op.time;
  } else if (op.type === 'delete') {
    if (saved >= op.time) return false;
    if (value) await moveToTrash(tx, owner, id, op.time, value, c);
    unassign(c, id);
    value = undefined;
    saved = op.time;
  } else if (op.type === 'restore' || op.type === 'purge') {
    if (value || saved >= op.time) return false;
    if (op.type === 'restore') {
      value = await recoverEntry(tx, owner, id, c, op.deletion);
      if (!value) throw new LibraryError('TRASH_NOT_FOUND');
      await requireSlot(tx, owner);
      value.times.created = op.time;
    } else {
      const removed = await tx
        .delete(libraryTrash)
        .where(
          and(trashEntry(owner, id), eq(libraryTrash.deletion, op.deletion)),
        )
        .returning({ id: libraryTrash.id });
      if (!removed.length) return false;
    }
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
  if (row && original === data && saved === row.saved) return false;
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
  if (
    'operation' in input &&
    (input.operation.type === 'position' || input.operation.type === 'videoPosition' || input.operation.type === 'flag')
  ) {
    const op = input.operation;
    if (!(await updateReading(tx, owner, op))) return { changed: false };
    const version = randomUUID();
    await tx
      .insert(library)
      .values({
        owner,
        version,
        collections: JSON.stringify({
          folders: [],
          tags: [],
          entry_folders: [],
          entry_tags: [],
          times: {},
        }),
      })
      .onConflictDoUpdate({ target: library.owner, set: { version } });
    await recordChange(tx, owner, version, op.entry, false);
    return { changed: true };
  }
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
    const [size] = await tx
      .select({ bytes: sql<number>`coalesce(sum(${articleBytes}),0)` })
      .from(article)
      .leftJoin(libraryReading, readingJoin)
      .where(and(eq(article.owner, owner), isNotNull(article.data)));
    if (
      (size?.bytes ?? 0) + Buffer.byteLength(current?.collections ?? '') >
      maxSnapshotBytes
    )
      throw new LibraryError('SYNC_TOO_LARGE');
    const articles = await visibleArticles(tx, owner);
    const { times: _, ...collections } = c;
    counts.syncFull++;
    return { version, articles, ...collections };
  }
  const op = input.operation;
  const before = current?.collections ?? JSON.stringify(c);
  let changed = false;
  if ('entry' in op) changed = await updateEntry(tx, owner, c, op);
  else categorize(c, op);
  const collections = JSON.stringify(c);
  if (!changed && collections === before) return { changed: false };
  const fields = { version: randomUUID(), collections };
  await tx
    .insert(library)
    .values({ owner, ...fields })
    .onConflictDoUpdate({ target: library.owner, set: fields });
  await recordChange(
    tx,
    owner,
    fields.version,
    changed && 'entry' in op ? op.entry : null,
    collections !== before,
  );
  return { changed: true };
}
