import { and, count, eq, gt, isNotNull, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { libraryArticle, libraryTrash } from '../../db/sqlite/schema';
import { readMembershipProfile } from '../memberships/service';
import type { StoredLibraryArticle } from './article';
import type { StoredLibraryCollections } from './collections';
import { LibraryError } from './errors';

const freeLimit = 200;
async function articleLimit(tx: SqliteTransaction, owner: string) {
  const profile = await readMembershipProfile(tx, owner);
  return profile.memberships.some((plan) => plan.active) ? null : freeLimit;
}
async function usedArticles(tx: SqliteTransaction, owner: string) {
  const [row] = await tx
    .select({ used: count() })
    .from(libraryArticle)
    .where(
      and(eq(libraryArticle.owner, owner), isNotNull(libraryArticle.data)),
    );
  if (!row) throw new Error('无法统计收藏篇数。');
  return row.used;
}
export async function quota(tx: SqliteTransaction, owner: string) {
  return {
    limit: await articleLimit(tx, owner),
    used: await usedArticles(tx, owner),
  };
}
export async function requireSlot(tx: SqliteTransaction, owner: string) {
  const limit = await articleLimit(tx, owner);
  if (limit !== null && (await usedArticles(tx, owner)) >= limit)
    throw new LibraryError('LIBRARY_ARTICLE_LIMIT');
}
export function trashEntry(owner: string, id: string) {
  return and(eq(libraryTrash.owner, owner), eq(libraryTrash.id, id));
}
export async function moveToTrash(
  tx: SqliteTransaction,
  owner: string,
  id: string,
  deletion: number,
  value: StoredLibraryArticle,
  c: StoredLibraryCollections,
) {
  const assignments = {
    entry_folders: c.entry_folders.filter((row) => row.entry_id === id),
    entry_tags: c.entry_tags.filter((row) => row.entry_id === id),
  };
  const fields = {
    deletion,
    expiresAt: Date.now() + 30 * 86400_000,
    bodyKey: value.content.body_key,
    data: JSON.stringify(value),
    assignments: JSON.stringify(assignments),
  };
  await tx
    .insert(libraryTrash)
    .values({ owner, id, ...fields })
    .onConflictDoUpdate({
      target: [libraryTrash.owner, libraryTrash.id],
      set: fields,
    });
}
export async function recoverEntry(
  tx: SqliteTransaction,
  owner: string,
  id: string,
  c: StoredLibraryCollections,
  deletion?: number,
) {
  const [row] = await tx
    .select()
    .from(libraryTrash)
    .where(and(trashEntry(owner, id), gt(libraryTrash.expiresAt, Date.now())));
  if (!row || (deletion !== undefined && deletion !== row.deletion))
    return undefined;
  const saved: Pick<StoredLibraryCollections, 'entry_folders' | 'entry_tags'> =
    JSON.parse(row.assignments);
  for (const link of saved.entry_folders)
    if (c.folders.some((f) => f.id === link.folder_id))
      c.entry_folders.push(link);
  for (const link of saved.entry_tags)
    if (c.tags.some((t) => t.id === link.tag_id)) c.entry_tags.push(link);
  await tx.delete(libraryTrash).where(trashEntry(owner, id));
  return JSON.parse(row.data) as StoredLibraryArticle;
}
export async function trashPage(
  tx: SqliteTransaction,
  owner: string,
  after = '',
) {
  const rows = await tx
    .select({
      entry: libraryTrash.id,
      title: sql<string>`substr(json_extract(data,'$.entry.title'),1,512)`,
      deletion: libraryTrash.deletion,
      expiresAt: libraryTrash.expiresAt,
    })
    .from(libraryTrash)
    .where(
      and(
        eq(libraryTrash.owner, owner),
        gt(libraryTrash.id, after),
        gt(libraryTrash.expiresAt, Date.now()),
      ),
    )
    .orderBy(libraryTrash.id)
    .limit(51);
  const items = rows.slice(0, 50);
  return {
    items,
    next: rows.length > 50 ? (items.at(-1)?.entry ?? null) : null,
  };
}
