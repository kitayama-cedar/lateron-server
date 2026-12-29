import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v5 } from 'uuid';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import {
  libraryArticle,
  libraryState,
  session,
  user,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { closeLibraryEvents } from '../src/routes/library/events';
import { deriveLibraryId } from '../src/routes/library/library-id';
import { collectBodies } from '../src/routes/library/store';

const app = createApp(undefined, { docsEnabled: false });
let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const owner = randomUUID(),
  other = randomUUID();
const web: { token: string; client: string } = {
  token: randomUUID(),
  client: randomUUID(),
};
const plugin = { token: randomUUID(), client: randomUUID() };
const phone = { token: randomUUID(), client: randomUUID() };
const outsider = { token: randomUUID(), client: randomUUID() };
const markdown = '测试正文';
const key = `p1:${createHash('sha256').update(`folinel.markdown.v1\0${markdown}`).digest('hex')}`;
const url = 'https://example.test/article';
const entry = v5(JSON.stringify(['folinel.entry.v1', url]), v5.URL);
const save = {
  type: 'save',
  entry,
  key,
  url,
  title: '测试',
  summary: '',
  author: '',
  kind: 'article',
  cover: null,
  revision: randomUUID(),
  refresh: false,
  resultJson: JSON.stringify({
    platform: 'generic_web',
    type: 'richtext',
    title: '测试',
    content: '',
    sourceUrl: url,
    media: [],
    usedBrowser: true,
    subtitleResult: null,
  }),
  time: 1000000,
};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'browser-library-'));
  const path = join(directory, 'test.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  await store.transaction(async (tx) => {
    for (const id of [owner, other])
      await tx.insert(user).values({
        id,
        email: `${id}@example.test`,
        emailVerified: true,
        name: '测试',
      });
    for (const actor of [web, plugin, phone, outsider])
      await tx.insert(session).values({
        id: randomUUID(),
        token: actor.token,
        userId: actor === outsider ? other : owner,
        expiresAt: new Date(Date.now() + 3600000),
      });
  });
});
afterEach(async () => {
  closeLibraryEvents();
  vi.restoreAllMocks();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});
function request(
  actor: typeof web,
  path: string,
  data?: object,
  version = '1',
) {
  return app.handle(
    new Request(`http://localhost/api/v1/account/library/sync/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${actor.token}`,
        'x-folinel-sync-client': actor.client,
        'x-folinel-sync-version': version,
        ...(data && { 'content-type': 'application/json' }),
      },
      ...(data && { body: JSON.stringify(data) }),
    }),
  );
}
async function json<T = unknown>(
  actor: typeof web,
  path: string,
  data?: object,
) {
  const response = await request(actor, path, data);
  const result = (await response.json()) as { error?: unknown; data: T };
  expect(response.status, JSON.stringify(result.error)).toBe(200);
  return result.data;
}
const write = (actor: typeof web, operation: object) =>
  json(actor, 'exchange', { operation });
const read = (actor = web) =>
  json<{ version: string; articles: unknown[] }>(actor, 'exchange', {
    reader: true,
  });
async function subscribe(actor: typeof web) {
  const response = await request(actor, 'events');
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (!response.body) throw new Error('缺少事件流');
  const reader = response.body.getReader();
  const next = async () =>
    new TextDecoder().decode((await reader.read()).value);
  expect(await next()).toMatch(/event: ?update/);
  return { next, close: () => reader.cancel() };
}

it('拒绝旧收藏，按原样同步分轨媒体和字幕正文', async () => {
  await json(plugin, 'body/put', { key, markdown });
  const legacy = JSON.stringify({ schemaVersion: 1, canonicalUrl: url });
  expect(
    (
      await request(plugin, 'exchange', {
        operation: { ...save, resultJson: legacy },
      })
    ).status,
  ).toBe(422);
  const track = {
    id: 'a.en',
    language: 'en',
    name: 'English',
    isAutomatic: true,
  };
  const sourceUrl = 'https://example.test/resolved';
  const result = {
    platform: 'youtube',
    type: 'video',
    title: '测试',
    content: '',
    sourceUrl,
    usedBrowser: true,
    media: [
      {
        kind: 'video',
        streamType: 'videoOnly',
        url: 'https://example.test/video',
        headers: {},
        backupUrls: [],
      },
    ],
    formatsWithoutUrl: [
      { kind: 'audio', streamType: 'audioOnly', formatId: '140' },
    ],
    subtitles: [track],
    subtitleResult: {
      platform: 'youtube',
      sourceUrl,
      usedBrowser: true,
      track,
      cues: [{ start: 1.25, duration: 2, text: 'Hello' }],
    },
  };
  const resultJson = JSON.stringify(result);
  for (const invalid of [
    {
      ...result,
      formatsWithoutUrl: [
        { ...result.formatsWithoutUrl[0], url: 'unexpected' },
      ],
    },
    { ...result, subtitles: [{ ...track, isAutomatic: 'yes' }] },
    {
      ...result,
      subtitleResult: {
        ...result.subtitleResult,
        cues: [{ start: '1.25', duration: 2, text: 'Hello' }],
      },
    },
  ]) {
    expect(
      (
        await request(plugin, 'exchange', {
          operation: { ...save, resultJson: JSON.stringify(invalid) },
        })
      ).status,
    ).toBe(422);
  }
  expect(await write(plugin, { ...save, resultJson })).toEqual({
    changed: true,
  });
  expect((await read()).articles).toMatchObject([
    { content: { result_json: resultJson } },
  ]);
});

it('插件收藏唤醒网页，网页修改唤醒插件，断线后立即补拉；不跨账号或回送自身', async () => {
  const browser = await subscribe(web),
    extension = await subscribe(plugin),
    third = await subscribe(outsider);
  expect(await read()).toMatchObject({ version: '0', articles: [] });
  expect(await json(plugin, 'body/put', { key, markdown })).toEqual({ key });
  expect((await request(web, 'body/get', { key })).status).toBe(404);
  expect(await write(plugin, save)).toEqual({ changed: true });
  expect(await browser.next()).toMatch(/event: ?update/);
  expect(await write(plugin, save)).toEqual({ changed: false });
  const snapshot = await read();
  expect(snapshot.articles).toMatchObject([
    { entry: { id: entry }, content: { body_key: key }, marks: [] },
  ]);
  expect(await json(web, 'body/get', { key })).toEqual({ key, markdown });
  expect(
    await json(plugin, 'exchange', { reader: true, version: snapshot.version }),
  ).toEqual({ version: snapshot.version });
  expect((await request(outsider, 'body/get', { key })).status).toBe(404);
  expect((await read(outsider)).articles).toEqual([]);
  expect(
    await write(web, { type: 'note', entry, time: 2000000, text: '网页笔记' }),
  ).toEqual({ changed: true });
  expect(await extension.next()).toMatch(/event: ?update/);
  expect((await read(plugin)).articles).toMatchObject([
    { note: { body: '网页笔记' } },
  ]);
  await extension.close();
  await write(web, {
    type: 'flag',
    field: 'is_read',
    entry,
    time: 3000000,
    value: true,
  });
  const reconnect = await subscribe(plugin);
  expect((await read(plugin)).articles).toMatchObject([
    { entry: { is_read: 1 } },
  ]);
  closeLibraryEvents();
  for (const stream of [browser, extension, third, reconnect])
    expect(await stream.next()).toBe('');
});

it('同选区去重，保留想法，离线旧操作不覆盖；删除后不能重放复活', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  const selection = {
    entry,
    quote: '测试',
    anchors: [{ block: 0, text: markdown, start: 0, end: 2 }],
  };
  await write(plugin, {
    ...selection,
    type: 'add',
    color: 'green',
    time: 2000000,
  });
  await write(web, {
    ...selection,
    type: 'highlight',
    color: 'pink',
    style: 'wavy',
    time: 3000000,
  });
  await write(web, {
    ...selection,
    type: 'writeThought',
    text: '新',
    time: 4000000,
  });
  expect(
    await write(plugin, {
      ...selection,
      type: 'thought',
      text: '旧',
      time: 3500000,
    }),
  ).toEqual({ changed: false });
  await write(web, { ...selection, type: 'unhighlight', time: 5000000 });
  expect((await read()).articles).toMatchObject([
    { marks: [{ color: 'pink', style: 'wavy', note: '新', has_highlight: 0 }] },
  ]);
  await write(plugin, { ...selection, type: 'remove', time: 6000000 });
  expect((await read()).articles).toMatchObject([{ marks: [] }]);
  await store.transaction((tx) =>
    collectBodies(tx, new Date(Date.now() + 32 * 86400000)),
  );
  expect((await request(web, 'body/get', { key })).status).toBe(200);
  await write(plugin, { type: 'delete', entry, time: 7000000 });
  expect(await write(plugin, save)).toEqual({ changed: false });
  expect((await read()).articles).toEqual([]);
  expect((await request(web, 'body/get', { key })).status).toBe(404);
});

it('文件夹、标签、阅读位置双向同步，拒绝分类成环', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  await write(web, {
    type: 'folderCreate',
    id: 'a',
    name: '父',
    parentId: null,
    time: 2,
  });
  await write(web, {
    type: 'folderCreate',
    id: 'b',
    name: '子',
    parentId: 'a',
    time: 3,
  });
  expect(
    (
      await request(web, 'exchange', {
        operation: {
          type: 'folderUpdate',
          id: 'a',
          name: '父',
          parentId: 'b',
          time: 4,
        },
      })
    ).status,
  ).toBe(422);
  await write(plugin, { type: 'tagCreate', id: 't', name: '标签', time: 5 });
  await write(plugin, {
    type: 'tag',
    entry,
    tag: 't',
    enabled: true,
    time: 2000000,
  });
  await write(web, { type: 'folder', entry, folder: 'a', time: 2000001 });
  await write(web, {
    type: 'position',
    entry,
    block: 3,
    text: '',
    fraction: 0,
    progress: 0.5,
    time: 2000002,
  });
  expect(await read(plugin)).toMatchObject({
    entry_tags: [{ tag_id: 't' }],
    entry_folders: [{ folder_id: 'a' }],
    articles: [{ position: { progress: 0.5 } }],
  });
  await write(web, { type: 'tagDelete', id: 't', time: 3000000 });
  await write(web, { type: 'folderDelete', id: 'a', time: 3000001 });
  expect(await read(plugin)).toMatchObject({
    entry_tags: [],
    entry_folders: [],
    folders: [{ id: 'b', parent_id: null }],
  });
});

it('鉴权、版本、哈希和连接上限；断开立即回收', async () => {
  const access = await json<{ ownerId: string; libraryId: string }>(
    web,
    'access',
  );
  expect(access.ownerId).toBe(owner);
  expect(access.libraryId).not.toBe(deriveLibraryId(owner));
  expect(access.libraryId).toBe(
    createHash('sha256').update(`browser-v1:${owner}`).digest('hex'),
  );
  expect((await request({ ...web, token: '' }, 'events')).status).toBe(401);
  expect(
    (await request(plugin, 'exchange', { reader: true }, '0')).status,
  ).toBe(426);
  expect(
    (await request(web, 'body/put', { key, markdown: '不匹配' })).status,
  ).toBe(422);
  expect((await request(plugin, 'exchange', { operation: save })).status).toBe(
    404,
  );
  expect(
    (
      await request(plugin, 'exchange', {
        operation: {
          type: 'flag',
          entry,
          time: 100,
          field: 'title',
          value: true,
        },
      })
    ).status,
  ).toBe(422);
  const first = await subscribe(web);
  for (let n = 1; n < 16; n++) await subscribe(web);
  expect((await request(plugin, 'events')).status).toBe(429);
  await first.close();
  await subscribe(plugin);
});

it('手机与网页共用库；离线保存时间而非补传顺序决定笔记、想法和阅读位置', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  expect(await json(phone, 'access')).toEqual(await json(web, 'access'));
  await write(phone, { type: 'note', entry, text: '较新', time: 4000000 });
  await write(web, { type: 'note', entry, text: '旧补传', time: 3000000 });
  expect((await read(phone)).articles).toMatchObject([
    { note: { body: '较新', edited_micros: 4000000 } },
  ]);
  await write(phone, { type: 'note', entry, text: '', time: 5000000 });
  await write(web, { type: 'note', entry, text: '旧补传', time: 4500000 });
  expect((await read()).articles).toMatchObject([
    { note: { body: '', edited_micros: 5000000 } },
  ]);
  const selection = {
    entry,
    quote: '测试',
    anchors: [{ block: 0, text: markdown, start: 0, end: 2 }],
  };
  await write(phone, {
    ...selection,
    type: 'thought',
    text: '较新想法',
    time: 6000000,
  });
  await write(web, {
    ...selection,
    type: 'thought',
    text: '旧想法补传',
    time: 5500000,
  });
  await write(phone, {
    type: 'position',
    entry,
    block: 2,
    text: '',
    fraction: 0,
    progress: 0.8,
    time: 7000000,
  });
  await write(web, {
    type: 'position',
    entry,
    block: 1,
    text: '',
    fraction: 0,
    progress: 0.2,
    time: 6500000,
  });
  expect((await read(phone)).articles).toMatchObject([
    {
      marks: [{ note: '较新想法' }],
      position: { progress: 0.8, updated_at: 7 },
    },
  ]);
});

it('完成问答按轮次同步与删除，保留水位且不接受草稿或服务凭据', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  const round = {
    type: 'qaPut',
    entry,
    conversation: 'thread',
    round: 'r1',
    question: '问题',
    answer: '回答',
    bodyKey: key,
    sources: [{ quote: '摘录' }],
    time: 2000000,
  };
  await write(phone, round);
  expect(await write(web, round)).toEqual({ changed: false });
  expect((await read()).articles).toMatchObject([
    {
      qa: [
        { id: 'r1', question: '问题', answer: '回答', edited_micros: 2000000 },
      ],
    },
  ]);
  await write(web, { ...round, round: 'r2', time: 3000000 });
  await write(phone, {
    type: 'qaDelete',
    entry,
    conversation: 'thread',
    round: 'r1',
    time: 4000000,
  });
  expect(await write(web, round)).toEqual({ changed: false });
  expect((await read(phone)).articles).toMatchObject([{ qa: [{ id: 'r2' }] }]);
  await write(phone, {
    type: 'conversationDelete',
    entry,
    conversation: 'thread',
    time: 5000000,
  });
  expect(await write(web, { ...round, round: 'r2', time: 4500000 })).toEqual({
    changed: false,
  });
  expect((await read()).articles).toMatchObject([{ qa: [] }]);
  for (const bad of [
    { ...round, answer: '' },
    { ...round, apiKey: 'must-not-store' },
    { type: 'qaDraft', entry, text: '草稿', time: 6000000 },
  ])
    expect((await request(phone, 'exchange', { operation: bad })).status).toBe(
      422,
    );
});

it('刷新正文后旧划线及问答引用仍可读；解除引用后自动回收但不跨账号', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  const selection = {
    entry,
    quote: '测试',
    anchors: [{ block: 0, text: markdown, start: 0, end: 2 }],
  };
  await write(phone, {
    ...selection,
    type: 'highlight',
    color: 'green',
    style: 'wavy',
    time: 2000000,
  });
  await write(phone, {
    type: 'qaPut',
    entry,
    conversation: 'thread',
    round: 'r1',
    bodyKey: key,
    question: '问题',
    answer: '回答',
    sources: [],
    time: 3000000,
  });
  const nextText = '新版正文';
  const nextKey = `p1:${createHash('sha256').update(`folinel.markdown.v1\0${nextText}`).digest('hex')}`;
  await json(web, 'body/put', { key: nextKey, markdown: nextText });
  await write(web, {
    ...save,
    key: nextKey,
    refresh: true,
    revision: '2',
    time: 4000000,
  });
  const collect = () =>
    store.transaction((tx) =>
      collectBodies(tx, new Date(Date.now() + 32 * 86400000)),
    );
  await collect();
  expect(await json(phone, 'body/get', { key })).toEqual({ key, markdown });
  expect((await request(outsider, 'body/get', { key })).status).toBe(404);
  await write(web, { ...selection, type: 'remove', time: 5000000 });
  await write(web, {
    type: 'conversationDelete',
    entry,
    conversation: 'thread',
    time: 6000000,
  });
  await collect();
  expect((await request(phone, 'body/get', { key })).status).toBe(404);
  expect(await json(phone, 'body/get', { key: nextKey })).toEqual({
    key: nextKey,
    markdown: nextText,
  });
});

it('无 writer 的完整响应保留数字状态、秒与微秒、正文元数据、批注、问答和分类关联', async () => {
  expect(save).not.toHaveProperty('writer');
  await json(plugin, 'body/put', { key, markdown });
  expect(await write(plugin, save)).toEqual({ changed: true });
  const anchors = [{ block: 0, text: markdown, start: 0, end: 2 }];
  const selection = { entry, quote: '测试', anchors };
  const markId = v5(
    JSON.stringify(['folinel.selection.v1', entry, 0, 0, 0, 2, '测试']),
    v5.URL,
  );
  for (const operation of [
    {
      type: 'folderCreate',
      id: 'folder',
      name: '分类',
      parentId: null,
      time: 2_000_001,
    },
    { type: 'tagCreate', id: 'tag', name: '标签', time: 2_000_002 },
    { type: 'folder', entry, folder: 'folder', time: 2_000_003 },
    { type: 'tag', entry, tag: 'tag', enabled: true, time: 2_000_004 },
    {
      ...selection,
      type: 'highlight',
      color: 'yellow',
      style: 'wavy',
      time: 3_000_001,
    },
    { ...selection, type: 'thought', text: '想法', time: 3_000_002 },
    { type: 'note', entry, text: '笔记', time: 4_000_123 },
    {
      type: 'position',
      entry,
      block: 0,
      text: markdown,
      fraction: 0.25,
      progress: 0.5,
      time: 5_000_123,
    },
    { type: 'flag', entry, field: 'is_starred', value: true, time: 6_000_001 },
    {
      type: 'qaPut',
      entry,
      conversation: 'thread',
      round: 'round',
      bodyKey: key,
      question: '问题',
      answer: '回答',
      sources: [{ quote: '摘录' }],
      time: 7_000_123,
    },
  ])
    expect(await write(web, operation)).toEqual({ changed: true });
  const expectedArticle = {
    entry: {
      id: entry,
      canonical_url: url,
      title: save.title,
      author: save.author,
      summary: save.summary,
      cover_url: null,
      kind: 'article',
      body_revision: save.revision,
      saved_at: 1,
      updated_at: 1,
      is_read: 0,
      is_archived: 0,
      is_starred: 1,
    },
    content: { entry_id: entry, body_key: key, result_json: save.resultJson },
    marks: [
      {
        id: markId,
        entry_id: entry,
        quote: '测试',
        anchors_json: JSON.stringify(anchors),
        body_key: key,
        color: 'yellow',
        style: 'wavy',
        created_at: 3,
        has_highlight: 1,
        note: '想法',
      },
    ],
    qa: [
      {
        id: 'round',
        conversation_id: 'thread',
        body_key: key,
        question: '问题',
        answer: '回答',
        sources: [{ quote: '摘录' }],
        edited_micros: 7_000_123,
      },
    ],
    note: { entry_id: entry, body: '笔记', edited_micros: 4_000_123 },
    position: {
      entry_id: entry,
      position_json: JSON.stringify({
        version: 1,
        block: 0,
        text: markdown,
        offset: null,
        fraction: 0.25,
        viewportOffset: 0,
        progress: 0.5,
        atEnd: false,
      }),
      progress: 0.5,
      updated_at: 5,
    },
  };
  const snapshot = await read(plugin);
  expect(snapshot).toEqual({
    version: expect.any(String),
    articles: [expectedArticle],
    folders: [{ id: 'folder', name: '分类', created_at: 2, parent_id: null }],
    tags: [{ id: 'tag', name: '标签', created_at: 2 }],
    entry_folders: [{ entry_id: entry, folder_id: 'folder' }],
    entry_tags: [{ entry_id: entry, tag_id: 'tag' }],
  });
  expect(await read(phone)).toEqual(snapshot);
  expect(
    await json(web, 'exchange', { reader: true, version: snapshot.version }),
  ).toEqual({ version: snapshot.version });
  expect(await write(phone, save)).toEqual({ changed: false });
  expect(await json(web, 'body/get', { key })).toEqual({ key, markdown });
});

it('重开隔离库后保留冲突时钟，离线重传不改变编辑时间、水位、版本和幂等回执', async () => {
  await json(plugin, 'body/put', { key, markdown });
  await write(plugin, save);
  const latest = { type: 'note', entry, text: '较新', time: 4_000_123 };
  const tag = { type: 'tagCreate', id: 'tag', name: '新标签', time: 4_000_124 };
  await write(phone, latest);
  await write(phone, tag);
  const before = await read();
  const persisted = () =>
    store.transaction(async (tx) => ({
      articles: await tx.select().from(libraryArticle),
      state: await tx.select().from(libraryState),
    }));
  const stored = await persisted();
  expect(JSON.parse(stored.articles[0]?.data ?? 'null')).toMatchObject({
    times: { created: save.time, note: latest.time },
    note: { edited_micros: latest.time },
  });
  expect(JSON.parse(stored.state[0]?.collections ?? 'null')).toMatchObject({
    times: { 'tags:tag': tag.time },
  });
  await store.close();
  store = await openSqliteStore(join(directory, 'test.sqlite'));
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  for (const operation of [
    save,
    latest,
    tag,
    { ...latest, text: '旧补传', time: 3_000_999 },
    { type: 'tagUpdate', id: 'tag', name: '旧标签', time: 3_000_999 },
  ])
    expect(await write(web, operation)).toEqual({ changed: false });
  expect(await persisted()).toEqual(stored);
  expect(await read(phone)).toEqual(before);
});
