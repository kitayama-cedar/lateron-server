import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  libraryArticle,
  libraryBody,
  libraryState,
} from '../../src/db/sqlite/schema';
import type { openSqliteStore } from '../../src/db/sqlite/store';

export type LibraryArticleFixture = {
  id: string;
  title: string;
  bodyKey: string;
  body: string;
};

export function createLibraryArticle(
  id: string,
  body: string,
  title = `标题 ${id}`,
): LibraryArticleFixture {
  const hash = createHash('sha256')
    .update('folinel.markdown.v1\0')
    .update(body)
    .digest('hex');
  return { id, title, body, bodyKey: `p1:${hash}` };
}

/** 在隔离库中原子替换本人文章清单；历史正文仍按不可变内容键保留。 */
export async function writeLibraryArticles(
  store: Pick<Awaited<ReturnType<typeof openSqliteStore>>, 'transaction'>,
  owner: string,
  version: string,
  ...articles: LibraryArticleFixture[]
) {
  await store.transaction(async (tx) => {
    const now = Date.now();
    await tx.delete(libraryArticle).where(eq(libraryArticle.owner, owner));
    await tx
      .insert(libraryState)
      .values({
        owner,
        version,
        collections: JSON.stringify({ folders: [], tags: [] }),
      })
      .onConflictDoUpdate({ target: libraryState.owner, set: { version } });
    for (const { id, title, bodyKey, body } of articles) {
      await tx.insert(libraryArticle).values({
        owner,
        id,
        saved: now * 1000,
        bodyKey,
        data: JSON.stringify({
          entry: { id, title },
          content: { entry_id: id, body_key: bodyKey },
        }),
      });
      await tx
        .insert(libraryBody)
        .values({ owner, key: bodyKey, markdown: body, uploadedAt: now })
        .onConflictDoUpdate({
          target: [libraryBody.owner, libraryBody.key],
          set: { markdown: body, uploadedAt: now },
        });
    }
  });
}
