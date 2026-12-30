import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { t, type UnwrapSchema } from 'elysia';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryReading,
  libraryState,
} from '../../db/sqlite/schema';
import { counts } from '../../libs/metrics';
import type { StoredLibraryCollections } from './collections';
import { LibraryError } from './errors';
import { articleBytes, readingJoin, visibleArticles } from './reading';
import { libraryEntityIdSchema, libraryFullSnapshotSchema } from './sync-model';

export const snapshotCursor = t.Object({
  version: t.String({ maxLength: 128 }),
  after: t.Nullable(libraryEntityIdSchema),
  offset: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
});
export const snapshotPageSchema = t.Object({
  ...libraryFullSnapshotSchema.properties,
  next: t.Nullable(snapshotCursor),
});
type Cursor = UnwrapSchema<typeof snapshotCursor>;

// 游标绑定同一版本。每页限制文章字节及分类条数，客户端收齐后再替换本地视图。
export async function snapshotPage(
  tx: SqliteTransaction,
  owner: string,
  cursor?: Cursor,
) {
  const [current] = await tx
    .select()
    .from(libraryState)
    .where(eq(libraryState.owner, owner));
  const version = current?.version ?? '0';
  if (cursor && cursor.version !== version)
    throw new LibraryError('SNAPSHOT_CHANGED');
  const c: StoredLibraryCollections = current
    ? JSON.parse(current.collections)
    : { folders: [], tags: [], entry_folders: [], entry_tags: [], times: {} };
  const offset = cursor?.offset ?? 0;
  const end = offset + 128;
  const collections = {
    folders: c.folders.slice(offset, end),
    tags: c.tags.slice(offset, end),
    entry_folders: c.entry_folders.slice(offset, end),
    entry_tags: c.entry_tags.slice(offset, end),
  };
  const moreCollections =
    Math.max(
      c.folders.length,
      c.tags.length,
      c.entry_folders.length,
      c.entry_tags.length,
    ) > end;
  const sizes =
    cursor?.after === null
      ? []
      : await tx
          .select({
            id: article.id,
            bytes: articleBytes,
          })
          .from(article)
          .leftJoin(libraryReading, readingJoin)
          .where(
            and(
              eq(article.owner, owner),
              gt(article.id, cursor?.after ?? ''),
              isNotNull(article.data),
            ),
          )
          .orderBy(article.id)
          .limit(65);
  let bytes = 0;
  const ids: string[] = [];
  for (const row of sizes) {
    if (
      ids.length === 64 ||
      (ids.length && bytes + row.bytes > 8 * 1024 * 1024)
    )
      break;
    ids.push(row.id);
    bytes += row.bytes;
  }
  const articles = await visibleArticles(tx, owner, ids);
  const after = ids.length < sizes.length ? (ids.at(-1) ?? null) : null;
  const next =
    after || moreCollections ? { version, after, offset: end } : null;
  counts.syncPages++;
  return { version, articles, ...collections, next };
}
