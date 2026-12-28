import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import {
  isArticleSnapshotCurrent,
  readArticleBodies,
  readArticleSnapshot,
} from '../src/routes/library/read';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const authorization = 'Bearer owner-token';
const keyOf = (markdown: string) =>
  `p1:${createHash('sha256').update(`folinel.markdown.v1\0${markdown}`).digest('hex')}`;
async function seedArticle(
  id = 'article-1',
  markdown = '正文',
  owner = 'owner',
) {
  const bodyKey = keyOf(markdown);
  await store.transaction(async (tx) => {
    await tx
      .insert(t.libraryBody)
      .values({ owner, key: bodyKey, markdown, uploadedAt: Date.now() })
      .onConflictDoNothing();
    await tx
      .insert(t.libraryArticle)
      .values({
        owner,
        id,
        saved: 1,
        bodyKey,
        data: JSON.stringify({
          entry: { id, title: '标题', private: '不返回' },
          content: { entry_id: id, body_key: bodyKey },
          note: { body: '私人笔记' },
        }),
      })
      .onConflictDoUpdate({
        target: [t.libraryArticle.owner, t.libraryArticle.id],
        set: {
          bodyKey,
          data: JSON.stringify({
            entry: { id, title: '标题' },
            content: { entry_id: id, body_key: bodyKey },
          }),
        },
      });
  });
  return { id, title: '标题', bodyKey };
}
beforeEach(async () => {
  directory = mkdtempSync(
    join(process.env.PI_SCRATCH_DIR ?? '/tmp', 'library-read-'),
  );
  const path = join(directory, 'test.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  await store.transaction(async (tx) => {
    for (const id of ['owner', 'other']) {
      await tx.insert(t.user).values({
        id,
        email: `${id}@example.test`,
        emailVerified: true,
        name: id,
      });
      await tx.insert(t.session).values({
        id,
        userId: id,
        token: `${id}-token`,
        expiresAt: new Date(Date.now() + 60_000),
      });
    }
    await tx
      .insert(t.libraryState)
      .values({ owner: 'owner', version: 'v1', collections: '{}' });
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('本人版本与白名单文章元数据来自同一 SQLite 快照，无网络读取', async () => {
  const source = await seedArticle();
  const fetcher = vi.spyOn(globalThis, 'fetch');
  expect(await readArticleSnapshot(authorization)).toEqual({
    version: 'v1',
    articles: [source],
  });
  expect(await readArticleBodies(authorization, [source])).toEqual(
    new Map([[source.bodyKey, '正文']]),
  );
  expect(await isArticleSnapshotCurrent(authorization, 'v1')).toBe(true);
  expect(await isArticleSnapshotCurrent(authorization, 'old')).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it('每次重新验证本人 Bearer，拒绝跨账号正文、停用及到期会话', async () => {
  const source = await seedArticle();
  expect(await readArticleSnapshot('Bearer other-token')).toEqual({
    version: '0',
    articles: [],
  });
  await expect(
    readArticleBodies('Bearer other-token', [source]),
  ).rejects.toThrow('内容库读取失败');
  for (const token of ['', 'Bearer missing-token', 'owner-token'])
    await expect(readArticleSnapshot(token)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  await store.transaction((tx) =>
    tx.update(t.user).set({ banned: true }).where(eq(t.user.id, 'owner')),
  );
  await expect(readArticleSnapshot(authorization)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await store.transaction(async (tx) => {
    await tx
      .update(t.user)
      .set({ banned: false })
      .where(eq(t.user.id, 'owner'));
    await tx
      .update(t.session)
      .set({ expiresAt: new Date(0) })
      .where(eq(t.session.id, 'owner'));
  });
  await expect(
    isArticleSnapshotCurrent(authorization, 'v1'),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

it('只读本人当前文章引用，拒绝暂存、旧键及已删除文章', async () => {
  const old = await seedArticle();
  const current = await seedArticle('article-1', '新正文');
  await expect(readArticleBodies(authorization, [old])).rejects.toThrow(
    '内容库读取失败',
  );
  expect(await readArticleBodies(authorization, [current])).toEqual(
    new Map([[current.bodyKey, '新正文']]),
  );
  await store.transaction((tx) =>
    tx
      .update(t.libraryArticle)
      .set({ data: null, bodyKey: null })
      .where(eq(t.libraryArticle.id, current.id)),
  );
  expect((await readArticleSnapshot(authorization)).articles).toEqual([]);
  await expect(readArticleBodies(authorization, [current])).rejects.toThrow(
    '内容库读取失败',
  );
});

it('拒绝缺失、篡改正文和畸形投影，不返回内部异常', async () => {
  const source = await seedArticle();
  await store.transaction((tx) =>
    tx.update(t.libraryBody).set({ markdown: '错误正文' }),
  );
  await expect(readArticleBodies(authorization, [source])).rejects.toThrow(
    '内容库读取失败',
  );
  await store.transaction((tx) => tx.delete(t.libraryBody));
  await expect(readArticleBodies(authorization, [source])).rejects.toThrow(
    '内容库读取失败',
  );
  for (const data of [
    'not-json',
    JSON.stringify({
      entry: { id: 'other', title: '标题' },
      content: { entry_id: source.id, body_key: source.bodyKey },
    }),
    JSON.stringify({
      entry: { id: source.id, title: 123 },
      content: { entry_id: source.id, body_key: source.bodyKey },
    }),
  ]) {
    await store.transaction((tx) => tx.update(t.libraryArticle).set({ data }));
    await expect(readArticleSnapshot(authorization)).rejects.toThrow(
      '内容库读取失败',
    );
  }
});

it('读取前检查 UTF-8 单篇与总字节预算，不放行超限正文', async () => {
  const large = await seedArticle('large', '字'.repeat(333_334));
  await expect(readArticleBodies(authorization, [large])).rejects.toThrow(
    '内容库读取失败',
  );
  const sources = [];
  for (let index = 0; index < 9; index++)
    sources.push(
      await seedArticle(`small-${index}`, `${index}${'x'.repeat(899_999)}`),
    );
  await expect(readArticleBodies(authorization, sources)).rejects.toThrow(
    '内容库读取失败',
  );
});

it('拒绝超量文章、非法来源参数及取消，不允许跳过会话检查', async () => {
  const source = await seedArticle();
  await expect(
    readArticleBodies(authorization, [{ ...source, bodyKey: 'invalid' }]),
  ).rejects.toThrow('内容库读取失败');
  await expect(
    readArticleBodies(authorization, [
      { ...source, bodyKey: keyOf('other') },
      source,
    ]),
  ).rejects.toThrow('内容库读取失败');
  const controller = new AbortController();
  controller.abort();
  vi.mocked(db.transaction).mockClear();
  await expect(
    readArticleSnapshot(authorization, { signal: controller.signal }),
  ).rejects.toThrow('内容库读取失败');
  expect(db.transaction).not.toHaveBeenCalled();
  await store.transaction(async (tx) => {
    await tx.insert(t.libraryArticle).values(
      Array.from({ length: 500 }, (_, index) => ({
        owner: 'owner',
        id: `extra-${index}`,
        saved: 1,
        bodyKey: source.bodyKey,
        data: JSON.stringify({
          entry: { id: `extra-${index}`, title: '标题' },
          content: { entry_id: `extra-${index}`, body_key: source.bodyKey },
        }),
      })),
    );
  });
  await expect(readArticleSnapshot(authorization)).rejects.toThrow(
    '内容库读取失败',
  );
});
