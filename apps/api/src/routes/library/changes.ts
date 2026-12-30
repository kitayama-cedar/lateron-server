import { and, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { t } from 'elysia';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryArticle as article,
  libraryChange as change,
  libraryReading,
  libraryState,
} from '../../db/sqlite/schema';
import type { StoredLibraryCollections } from './collections';
import {
  articleBytes,
  maxArticleBytes,
  readingJoin,
  visibleArticles,
} from './reading';
import {
  libraryEntityIdSchema,
  syncArticleSchema,
  syncCollectionsSchema,
} from './sync-model';

export const changesSchema = t.Union([
  t.Object({ reset: t.Literal(true) }),
  t.Object({
    reset: t.Literal(false),
    version: t.String(),
    articles: t.Array(syncArticleSchema),
    deleted: t.Array(libraryEntityIdSchema),
    collections: t.Optional(syncCollectionsSchema),
  }),
]);

// 保留最近 1024 次变更及其起始版本，序号仅在本人库内递增。版本仍复用 v1 不透明游标。
export async function recordChange(
  tx: SqliteTransaction,
  owner: string,
  version: string,
  entry: string | null,
  collections: boolean,
) {
  await tx.run(sql`insert into browser_change(owner_id,sequence,version,entry,collections)
    select ${owner},coalesce(max(sequence),0)+1,${version},${entry},${Number(collections)} from browser_change where owner_id=${owner}`);
  await tx.run(
    sql`delete from browser_change where owner_id=${owner} and sequence < (select max(sequence)-1024 from browser_change where owner_id=${owner})`,
  );
}

export async function changesSince(
  tx: SqliteTransaction,
  owner: string,
  version: string,
) {
  const reset = { reset: true as const };
  const [current] = await tx
    .select({ version: libraryState.version })
    .from(libraryState)
    .where(eq(libraryState.owner, owner));
  if (version === (current?.version ?? '0'))
    return { reset: false as const, version, articles: [], deleted: [] };
  const [base] = await tx
    .select({ sequence: change.sequence })
    .from(change)
    .where(and(eq(change.owner, owner), eq(change.version, version)));
  if (!base || !current) return reset;
  const rows = await tx
    .select()
    .from(change)
    .where(and(eq(change.owner, owner), gt(change.sequence, base.sequence)))
    .orderBy(change.sequence);
  if (
    rows.at(-1)?.version !== current.version ||
    rows.some((row, i) => row.sequence !== base.sequence + i + 1)
  )
    return reset;
  const ids = [
    ...new Set(rows.flatMap((row) => (row.entry ? [row.entry] : []))),
  ];
  if (ids.length > 64) return reset;
  const sizes = ids.length
    ? await tx
        .select({ id: article.id, bytes: articleBytes })
        .from(article)
        .leftJoin(libraryReading, readingJoin)
        .where(
          and(
            eq(article.owner, owner),
            isNotNull(article.data),
            inArray(article.id, ids),
          ),
        )
    : [];
  const bytes = sizes.reduce((sum, row) => sum + row.bytes, 0);
  if (bytes > maxArticleBytes) return reset;
  let collections: Omit<StoredLibraryCollections, 'times'> | undefined;
  if (rows.some((row) => row.collections)) {
    const [state] = await tx
      .select({ collections: libraryState.collections })
      .from(libraryState)
      .where(
        and(
          eq(libraryState.owner, owner),
          sql`octet_length(${libraryState.collections})<=${maxArticleBytes - bytes}`,
        ),
      );
    if (!state) return reset;
    const { times: _, ...visible }: StoredLibraryCollections = JSON.parse(
      state.collections,
    );
    collections = visible;
  }
  const live = new Set(sizes.map((row) => row.id));
  return {
    reset: false as const,
    version: current.version,
    articles: await visibleArticles(tx, owner, ids),
    deleted: ids.filter((id) => !live.has(id)),
    ...(collections ? { collections } : {}),
  };
}
