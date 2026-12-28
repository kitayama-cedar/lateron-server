import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import {
  auditEvent,
  libraryArticle,
  libraryBody,
  session,
  user,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { pageModel } from '../src/routes/articles/model';

let dir: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const base = { view: 'articles', page: 1 };
const hidden = '私人样例';
const saved = Math.floor(Date.now() / 1000);
const call = (input: object = {}, who = 'root', preview = false) =>
  app.handle(
    new Request(
      `http://localhost/api/v1/admin/articles/${preview ? 'preview' : 'query'}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${who}-test`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(preview ? input : { ...base, ...input }),
      },
    ),
  );
async function query(input: object = {}, who = 'root') {
  const res = await call(input, who);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toContain('no-store');
  const json = await res.json();
  expect(JSON.stringify(json)).not.toContain(hidden);
  return pageModel.parse(json).data;
}
const data = JSON.stringify({
  entry: {
    saved_at: saved,
    updated_at: saved + 1,
    title: hidden,
    kind: 'article',
    is_read: 1,
    is_archived: 0,
    is_starred: 0,
  },
  marks: [{ has_highlight: 1, quote: hidden }],
  note: { body: hidden },
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'admin-article-'));
  const path = join(dir, 'isolated.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.spyOn(db, 'read').mockImplementation(store.read);
  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['manager', 'admin'],
      ['member', 'user'],
    ] as const) {
      await tx.insert(user).values({
        id,
        name: id,
        email: `${id}@example.test`,
        emailVerified: true,
        role,
      });
      await tx.insert(session).values({
        id,
        userId: id,
        token: `${id}-test`,
        expiresAt: new Date(Date.now() + 60000),
      });
      await tx
        .insert(libraryArticle)
        .values({ owner: id, id: 'common', saved, bodyKey: 'private', data });
      if (id !== 'member')
        await tx.insert(libraryBody).values({
          owner: id,
          key: 'private',
          markdown: hidden,
          uploadedAt: Date.now(),
        });
    }
    await tx
      .insert(libraryArticle)
      .values({ owner: 'root', id: 'deleted', saved });
  });
  app = createApp(undefined, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});
it('聚合排除删除水位，按账号关联正文，缺失、占用和阅读统计互不混淆', async () => {
  expect(await query()).toMatchObject({
    total: 1,
    stats: {
      saves: 3,
      today: 3,
      collectors: 3,
      objects: 2,
      missing: 1,
      storedBytes: 2 * Buffer.byteLength(hidden),
    },
    items: [
      {
        id: 'common',
        ownerId: null,
        status: 'missing',
        collectors: 3,
        read: 3,
        highlights: 3,
        notes: 3,
        title: null,
        url: null,
        author: null,
        summary: null,
        scope: 'private',
        previewKey: null,
      },
    ],
  });
  expect(
    await query({
      status: 'missing',
      kind: 'article',
      q: 'Com',
      from: saved,
      to: saved,
    }),
  ).toMatchObject({
    total: 1,
    items: [{ collectors: 1, bytes: null, notes: null }],
  });
  for (const filter of [
    { from: saved + 1 },
    { scope: 'public' },
    { q: hidden },
    { account: 'unknown' },
  ])
    expect(await query(filter)).toMatchObject({
      items: [],
      total: 0,
      stats: { saves: 3 },
    });
});
it('普通管理员仅看汇总、不看私人条目，拒绝越权及无效参数', async () => {
  expect(await query({}, 'manager')).toMatchObject({
    stats: { saves: 3, objects: null, storedBytes: null },
    total: 0,
    items: [],
  });
  for (const filter of [
    { view: 'records' },
    { account: 'member' },
    { sort: 'bytes' },
  ])
    expect((await call(filter, 'manager')).status).toBe(403);
  expect((await call({}, 'member')).status).toBe(403);
  expect((await call({}, 'unknown')).status).toBe(401);
  for (const input of [{ from: 2, to: 1 }, { page: 0 }, { includeBody: true }])
    expect((await call(input)).status).toBe(422);
});
it('收藏记录按用户精确查询并审计，不记录邮箱、搜索词或阅读内容', async () => {
  expect(
    await query({
      view: 'records',
      account: 'MEMBER@example.test',
      articleId: 'common',
      q: 'Com',
    }),
  ).toMatchObject({
    items: [{ ownerId: 'member', read: null, notes: null, bytes: null }],
  });
  const events = await store.transaction((tx) => tx.select().from(auditEvent));
  expect(events).toMatchObject([
    {
      actorUserId: 'root',
      eventType: 'article.records_viewed',
      target: 'records:member:page:1',
    },
  ]);
  expect(JSON.stringify(events)).not.toContain('example.test');
  expect(JSON.stringify(events)).not.toContain('Com');
});
it('账号 ID 和邮箱精确匹配，局部账号或邮箱不匹配且记录空查询审计', async () => {
  expect(await query({ view: 'records', account: 'member' })).toMatchObject({
    total: 1,
    items: [{ ownerId: 'member', read: null, notes: null }],
    stats: { saves: 3 },
  });
  for (const account of ['mem', 'member@example'])
    expect(await query({ view: 'records', account })).toMatchObject({
      total: 0,
      items: [],
      stats: { saves: 3 },
    });
  const events = await store.transaction((tx) => tx.select().from(auditEvent));
  expect(events).toHaveLength(3);
  expect(
    events.filter((event) => event.target === 'records:unknown:page:1'),
  ).toHaveLength(2);
});
it('同时间分页稳定，空页保留总数', async () => {
  await store.transaction((tx) =>
    tx.insert(libraryArticle).values(
      Array.from({ length: 20 }, (_, i) => ({
        id: `item-${i}`,
        owner: 'root',
        saved,
        bodyKey: 'private',
        data,
      })),
    ),
  );
  const first = await query({ sort: 'bytes' });
  const second = await query({ sort: 'bytes', page: 2 });
  expect(first.items).toHaveLength(20);
  expect(second.items).toHaveLength(1);
  expect(
    new Set([...first.items, ...second.items].map((row) => row.id)).size,
  ).toBe(21);
  expect(await query({ page: 3 })).toMatchObject({ total: 21, items: [] });
});
it('所有正文仍私人，许可清单和内容地址不开放元数据或预览，且无需网络', async () => {
  const digest = createHash('sha256')
    .update('folinel.markdown.v1\0')
    .update(hidden)
    .digest('hex');
  const key = `p1:${digest}`;
  await store.transaction(async (tx) => {
    await tx.insert(libraryBody).values({
      owner: 'root',
      key,
      markdown: hidden,
      uploadedAt: Date.now(),
    });
    await tx
      .update(libraryArticle)
      .set({ bodyKey: key })
      .where(eq(libraryArticle.owner, 'root'));
  });
  vi.stubEnv(
    'ARTICLE_PUBLIC_CATALOG',
    JSON.stringify([
      {
        key,
        title: '许可元数据',
        url: 'https://example.test/a',
        preview: true,
      },
    ]),
  );
  const network = vi.fn(() => {
    throw new Error('管理查询不能请求网络');
  });
  vi.stubGlobal('fetch', network);
  expect(await query({}, 'manager')).toMatchObject({ total: 0, items: [] });
  expect(await query()).toMatchObject({
    items: [{ scope: 'private', title: null, url: null, previewKey: null }],
  });
  expect(await query({ q: '许可元数据' })).toMatchObject({
    total: 0,
    items: [],
  });
  const responses = [];
  for (const who of ['root', 'manager']) {
    for (const candidate of [key, `p1:${'0'.repeat(64)}`]) {
      const res = await call({ key: candidate }, who, true);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(JSON.stringify(json)).not.toContain(hidden);
      responses.push(json);
    }
  }
  expect(responses).toEqual(
    Array(4).fill({
      error: { code: 'FORBIDDEN', message: '当前账号无权访问管理接口。' },
    }),
  );
  expect(network).not.toHaveBeenCalled();
  expect(await store.transaction((tx) => tx.select().from(auditEvent))).toEqual(
    [],
  );
});

it('上海今日包含零点不包含次日零点，刷新不改变首次收藏时间', async () => {
  const day =
    Math.floor((Date.now() / 1000 + 8 * 3600) / 86400) * 86400 - 8 * 3600;
  await store.transaction(async (tx) => {
    await tx.insert(libraryArticle).values(
      [-1, 0, 86400].map((offset) => ({
        owner: 'root',
        id: `boundary-${offset}`,
        saved: day + offset,
        bodyKey: 'private',
        data: JSON.stringify({
          entry: { saved_at: day + offset, updated_at: saved, kind: 'article' },
        }),
      })),
    );
    const current = JSON.parse(data);
    await tx
      .update(libraryArticle)
      .set({
        data: JSON.stringify({
          ...current,
          entry: { ...current.entry, updated_at: saved + 86400 },
        }),
      })
      .where(eq(libraryArticle.id, 'common'));
  });
  expect(await query({ articleId: 'common' })).toMatchObject({
    stats: { saves: 6, today: 4 },
    items: [{ firstSaved: saved, lastSaved: saved, updatedAt: saved + 86400 }],
  });
});

it('空库返回零值总览，管理员存储指标仍隐藏', async () => {
  await store.transaction(async (tx) => {
    await tx.delete(libraryArticle);
    await tx.delete(libraryBody);
  });
  expect(await query()).toEqual({
    stats: {
      saves: 0,
      today: 0,
      collectors: 0,
      missing: 0,
      objects: 0,
      storedBytes: 0,
    },
    total: 0,
    items: [],
  });
  expect(await query({}, 'manager')).toMatchObject({
    stats: { saves: 0, objects: null, storedBytes: null },
    total: 0,
    items: [],
  });
});

it('本地查询失败返回统一脱敏错误，无成功审计，重试可恢复', async () => {
  vi.spyOn(db, 'read').mockRejectedValueOnce(new Error(hidden));
  const res = await call({ view: 'records', account: 'member' });
  expect(res.status).toBe(503);
  expect(res.headers.get('cache-control')).toContain('no-store');
  expect(await res.json()).toEqual({
    error: {
      code: 'ARTICLE_UNAVAILABLE',
      message: '文章数据暂不可用，请稍后重试。',
    },
  });
  expect(await store.transaction((tx) => tx.select().from(auditEvent))).toEqual(
    [],
  );
  expect(await query()).toMatchObject({ total: 1 });
});

it.each(['降级', '撤销会话', '停用'] as const)(
  '本地扫描期间%s，发送收藏记录前必须复核原权限',
  async (change) => {
    vi.spyOn(db, 'read').mockImplementationOnce(async (work) => {
      const result = await store.read(work);
      await store.transaction(async (tx) => {
        if (change === '降级')
          await tx
            .update(user)
            .set({ role: 'admin' })
            .where(eq(user.id, 'root'));
        else if (change === '停用')
          await tx
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, 'root'));
        else await tx.delete(session).where(eq(session.userId, 'root'));
      });
      return result;
    });
    const res = await call({ view: 'records' });
    expect(res.status).toBe(change === '撤销会话' ? 401 : 403);
    const json = await res.json();
    expect(json).not.toHaveProperty('data');
    expect(JSON.stringify(json)).not.toContain(hidden);
    expect(
      await store.transaction((tx) => tx.select().from(auditEvent)),
    ).toEqual([]);
  },
);

it('普通管理员扫描期间失去角色也不能收到总览', async () => {
  vi.spyOn(db, 'read').mockImplementationOnce(async (work) => {
    const result = await store.read(work);
    await store.transaction((tx) =>
      tx.update(user).set({ role: 'user' }).where(eq(user.id, 'manager')),
    );
    return result;
  });
  expect((await call({}, 'manager')).status).toBe(403);
});

it('收藏查询审计写入失败不得返回结果，修复后可重新查询', async () => {
  await store.transaction((tx) =>
    tx.run(sql`
      create trigger reject_article_audit before insert on audit_event
      when new.event_type='article.records_viewed' begin select raise(abort, 'isolated failure'); end`),
  );
  const res = await call({ view: 'records', account: 'member' });
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: '服务暂时不可用，请稍后重试。',
    },
  });
  expect(await store.transaction((tx) => tx.select().from(auditEvent))).toEqual(
    [],
  );
  await store.transaction((tx) =>
    tx.run(sql`drop trigger reject_article_audit`),
  );
  expect(await query({ view: 'records', account: 'member' })).toMatchObject({
    total: 1,
    items: [{ ownerId: 'member', read: null, highlights: null, notes: null }],
  });
});
