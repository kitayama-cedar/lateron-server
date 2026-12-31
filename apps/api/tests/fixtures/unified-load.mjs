// 只在新临时目录中运行；不接受数据库、服务地址或外部凭据参数。

import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { v5 } from 'uuid';
import { openSqliteDatabase } from '../../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import * as tables from '../../src/db/sqlite/schema';
import { createLibraryArticle } from './library-articles';

const dir = mkdtempSync(join(tmpdir(), 'lateron-bench-'));
const file = join(dir, 'isolated.sqlite');
const mode = process.argv[2] ?? 'sync';
const duration = Number(process.argv[3] ?? 26);
const connections =
  process.argv[4] === undefined ? undefined : Number(process.argv[4]);
assert.ok(
  connections === undefined ||
    (Number.isInteger(connections) && connections >= 1 && connections <= 500),
);
assert.ok(
  ['sync', 'full', 'vectors', 'storage'].includes(mode) &&
    Number.isInteger(duration) &&
    duration >= 0 &&
    duration <= 3600,
);
Object.assign(process.env, {
  SQLITE_DATABASE_PATH: file,
  BETTER_AUTH_SECRET: randomUUID(),
  BETTER_AUTH_URL: 'http://127.0.0.1:8787',
  API_DOCS_ENABLED: 'false',
  AI_MONTHLY_GIFT_UNITS: '100000',
});
mock.module('../../src/libs/provider-http', () => ({
  postProviderJson: async () => {
    await Bun.sleep(10);
    const response = new IncomingMessage(new Socket());
    response.statusCode = 200;
    response.headers['content-type'] = 'text/event-stream';
    response.push(
      'data: {"choices":[{"delta":{"content":"示例"}}]}\n\ndata: [DONE]\n\n',
    );
    response.push(null);
    return response;
  },
}));
const { openDatabase, closeDatabase } = await import(
  '../../src/db/sqlite/runtime'
);
const { createApp } = await import('../../src/app');
const { keys } = await import('../../src/routes/ai-providers/service');
const { collectBodies, exchange } = await import(
  '../../src/routes/library/store'
);
const { libraryEventMetrics, closeLibraryEvents } = await import(
  '../../src/routes/library/events'
);
const { readArticleBodies } = await import('../../src/routes/library/read');
const { articlePage } = await import('../../src/routes/articles/query');
const { takeMetrics } = await import('../../src/libs/metrics');
const app = createApp(undefined, { docsEnabled: false });
const tokens = Array.from({ length: 32 }, () => randomUUID());
const owner = 'u0';
const cpu = process.cpuUsage();
const report = (stage, values) =>
  console.log(
    JSON.stringify({
      stage,
      ...values,
      rss: process.memoryUsage.rss(),
      wal: statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0,
      cpuUs: process.cpuUsage(cpu),
    }),
  );
const ms = (t) => Number((performance.now() - t).toFixed(3));
function summary(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return {
    count: sorted.length,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
  };
}
const source = createLibraryArticle('a0', '示例', '测试');
const entry = (id) => ({
  entry: {
    id,
    title: '测试',
    saved_at: 1,
    updated_at: 1,
    is_read: 0,
    is_starred: 0,
    is_archived: 0,
    kind: 'article',
    canonical_url: 'https://example.test/',
    body_revision: '1',
    author: '',
    summary: '',
    cover_url: null,
  },
  content: { entry_id: id, body_key: source.bodyKey, result_json: '{}' },
  marks: [],
  qa: [],
  times: { created: 1 },
});
async function seed(db, n) {
  await db.transaction(async (tx) => {
    await tx.run(sql`delete from browser_article`);
    await tx.run(sql`delete from browser_body`);
    await tx.run(sql`delete from browser_sweep`);
    await tx.run(
      sql`with recursive s(i) as (values(0) union all select i+1 from s where i+1<${n}) insert into browser_body(owner_id,key,markdown,uploaded_at) select ${owner},case when i=0 then ${source.bodyKey} else printf('p1:%064d',i) end,${source.body},1 from s`,
    );
    await tx.run(
      sql`insert into browser_article(owner_id,id,saved,body_key,data) select owner_id,'a'||(rowid-1),1,key,json_set(${JSON.stringify(entry('a0'))},'$.entry.id','a'||(rowid-1),'$.content.entry_id','a'||(rowid-1),'$.content.body_key',key) from browser_body`,
    );
  });
}
async function storage(db) {
  for (const n of [100, 200, 500, 1000, 5000, 10000]) {
    await seed(db, n);
    const times = [],
      wait = [],
      admin = [];
    for (let i = 0; i < 3; i++) {
      await db.transaction((tx) => tx.delete(tables.librarySweep));
      const t = performance.now();
      const sweep = db.transaction((tx) => collectBodies(tx, new Date()));
      const other = db.transaction(async () => wait.push(ms(t)));
      assert.deepEqual(await sweep, { scanned: 50, deleted: 0 });
      times.push(ms(t));
      await other;
      const start = performance.now();
      const result = await db.read((ro) =>
        articlePage(ro, { page: 1, view: 'articles' }, true),
      );
      assert.equal(result.data.total, n);
      admin.push(ms(start));
    }
    report('storage', { n, times, wait, admin });
  }
  const large = entry('a0');
  large.content.result_json = 'x'.repeat(1024 * 1024);
  await db.transaction((tx) =>
    tx.run(
      sql`update browser_article set data=${JSON.stringify(large)} where id='a0'`,
    ),
  );
  const checkpoint = await openSqliteDatabase(file);
  try {
    await checkpoint.client.execute('pragma wal_checkpoint(truncate)');
  } finally {
    checkpoint.close();
  }
  const times = [];
  for (let i = 0; i < 30; i++) {
    const t = performance.now();
    assert.deepEqual(
      await db.transaction((tx) =>
        exchange(tx, owner, {
          operation: {
            type: 'position',
            entry: 'a0',
            time: i + 2,
            block: i,
            text: '测试',
            fraction: 0,
            progress: i / 30,
          },
        }),
      ),
      { changed: true },
    );
    times.push(ms(t));
  }
  report('position-1MiB', { ms: summary(times) });
}
async function vectors(db) {
  const target = Buffer.alloc(4096);
  target.writeFloatLE(1, 0);
  const other = Buffer.alloc(4096);
  other.writeFloatLE(1, 4);
  let previous = 0;
  for (const n of [1000, 10000, 50000, 100000]) {
    await db.transaction((tx) =>
      tx.run(
        sql`with recursive s(i) as (values(cast(${previous + 1} as integer)) union all select i+1 from s where i<${n}) insert into vector_document(id,user_id,document_id,chunk_id,embedding) select cast(i as text),${owner},'a'||cast(i/10 as int),printf('%06d',i),case when i<=8 then ${target} else ${other} end from s`,
      ),
    );
    previous = n;
    const times = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      const rows = await db.read((ro) =>
        ro.all(
          sql`select id,1-vector_distance_cos(embedding,${target}) as score from vector_document where user_id=${owner} order by score desc,document_id,chunk_id limit 8`,
        ),
      );
      times.push(ms(t));
      assert.deepEqual(
        rows.map((r) => r.id),
        ['1', '2', '3', '4', '5', '6', '7', '8'],
      );
    }
    report('exact-cosine', { n, ms: summary(times), recallAt8: 1 });
  }
}
async function sync(db) {
  const base = () =>
    `http://127.0.0.1:${app.server.port}/api/v1/account/library/sync/`;
  const headers = (i) => ({
    authorization: `Bearer ${tokens[i % 32]}`,
    'x-folinel-sync-version': '1',
    'content-type': 'application/json',
  });
  const post = async (path, body) => {
    const r = await fetch(base() + path, {
      method: 'POST',
      headers: headers(0),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const { data, error } = await r.json();
    if (!r.ok) throw Error(String(error?.code ?? r.status));
    return data;
  };
  for (const n of [1000, 5000, 10000]) {
    await seed(db, n);
    const start = performance.now();
    let cursor;
    let total = 0;
    const times = [];
    do {
      const t = performance.now();
      const page = await post('page', { cursor });
      cursor = page.next;
      total += page.articles.length;
      times.push(ms(t));
    } while (cursor);
    assert.equal(total, n);
    report('pages', { n, ms: summary(times), totalMs: ms(start) });
  }
  const flag = (time) =>
    post('exchange', {
      operation: {
        type: 'flag',
        entry: 'a0',
        field: 'is_read',
        value: true,
        time,
      },
    });
  await flag(2);
  const baseline = await post('exchange', { reader: true });
  await flag(3);
  const delta = await post('changes', { version: baseline.version });
  assert.equal(delta.articles.length, 1);
  report('single-change', {
    fullBytes: Buffer.byteLength(JSON.stringify(baseline)),
    deltaBytes: Buffer.byteLength(JSON.stringify(delta)),
  });
  let version = delta.version;
  for (const n of connections === undefined ? [100, 300, 500] : [connections]) {
    const streams = [];
    const t = performance.now();
    for (let i = 0; i < n; i += 10)
      await Promise.all(
        Array.from({ length: Math.min(10, n - i) }, async (_, j) => {
          const r = await fetch(`${base()}events`, { headers: headers(i + j) });
          assert.equal(r.status, 200);
          const reader = r.body.getReader();
          assert.ok(!(await reader.read()).done);
          streams.push(reader);
        }),
      );
    assert.equal(libraryEventMetrics().sseActive, n);
    report('sse-open', { n, ms: ms(t) });
    if (connections !== undefined || n === 500) {
      db.takeWindow();
      takeMetrics();
      const start = performance.now();
      const latency = [];
      let nextTask = start;
      let errors = 0;
      let round = 0;
      do {
        const i = round++;
        await Promise.all(
          Array.from({ length: 12 }, async (_, j) => {
            const at = performance.now();
            try {
              if (j === 0)
                await db.transaction((tx) => collectBodies(tx, new Date()));
              else if (j === 1 && at >= nextTask) {
                nextTask = at + 2500;
                const res = await fetch(
                  new URL('/api/v1/account/ai/tasks', base()),
                  {
                    method: 'POST',
                    headers: headers(0),
                    body: JSON.stringify({
                      task: 'article_summary',
                      articleId: source.id,
                      requestId: randomUUID(),
                    }),
                    signal: AbortSignal.timeout(15000),
                  },
                );
                assert.equal(res.status, 200);
                assert.ok((await res.text()).includes('event: done'));
              } else if (j === 1) {
                const bodies = await readArticleBodies(`Bearer ${tokens[0]}`, [
                  source,
                ]);
                assert.equal(bodies.get(source.bodyKey), source.body);
                await Bun.sleep(10); // 模拟上游等待，不访问网络。
              } else if (j === 2) {
                const data =
                  mode === 'full'
                    ? await post('exchange', { reader: true, version: 'old' })
                    : await post('changes', { version });
                assert.ok(data.version);
                version = data.version;
              } else if (j === 3) {
                const url = `https://example.test/${i}`;
                const entry = v5(
                  JSON.stringify(['folinel.entry.v1', url]),
                  v5.URL,
                );
                await post('exchange', {
                  operation: {
                    type: 'save',
                    time: 100 + i,
                    entry,
                    url,
                    key: source.bodyKey,
                    title: '测试',
                    revision: '1',
                    author: '',
                    summary: '',
                    kind: 'article',
                    refresh: false,
                    resultJson: JSON.stringify({
                      sourceUrl: url,
                      title: '测试',
                      platform: 'web',
                      type: 'richtext',
                      media: [],
                      content: '',
                      usedBrowser: false,
                      subtitleResult: null,
                    }),
                  },
                });
              } else
                await post('exchange', {
                  operation: {
                    type: 'position',
                    entry: `a${j}`,
                    time: 100 + i,
                    block: 1,
                    text: '示例',
                    progress: 0.5,
                    fraction: 0,
                  },
                });
            } catch {
              errors++;
            }
            latency.push(ms(at));
          }),
        );
      } while (performance.now() - start < duration * 1000);
      report('mixed', {
        ms: summary(latency),
        opsPerSec: Math.round((latency.length * 1000) / ms(start)),
        errors,
        ...db.takeWindow(),
        ...libraryEventMetrics(),
        ...takeMetrics(),
      });
      assert.equal(errors, 0);
      assert.equal(libraryEventMetrics().sseActive, n);
    }
    await Promise.all(streams.map((r) => r.cancel()));
    for (let i = 0; i < 100 && libraryEventMetrics().sseActive > 0; i++)
      await Bun.sleep(10);
    report('sse-close', libraryEventMetrics());
    assert.equal(libraryEventMetrics().sseActive, 0);
    await app.stop(true);
    app.listen({ hostname: '127.0.0.1', port: 0 });
  }
}
try {
  await initializeSqliteDatabase(file);
  const db = await openDatabase();
  await db.transaction(async (tx) => {
    const provider = {
      id: randomUUID(),
      name: '隔离测试',
      baseUrl: 'https://example.test/v1',
      model: 'chosen',
      priority: 1,
      enabled: true,
      timeoutMs: 5000,
    };
    await tx.insert(tables.aiSettings).values({
      id: 1,
      revision: 1,
      enabled: true,
      maxOutput: 32,
      model: 'chosen',
    });
    await tx.insert(tables.aiProvider).values({
      ...provider,
      encryptedApiKey: keys.seal(provider, randomUUID()),
    });
    await tx.insert(tables.aiPromptSettings).values({ id: 1, revision: 1 });
    await tx
      .insert(tables.aiPromptTemplate)
      .values({ task: 'article_summary', template: '测试', revision: 1 });
    for (const [i, token] of tokens.entries()) {
      const id = `u${i}`;
      const expiresAt = new Date(Date.now() + 7200000);
      await tx.insert(tables.user).values({
        id,
        email: `${id}@example.test`,
        name: id,
        emailVerified: true,
      });
      await tx
        .insert(tables.session)
        .values({ userId: id, id, token, expiresAt });
      await tx
        .insert(tables.membership)
        .values({ userId: id, plan: 'pro_plus', expiresAt });
    }
  });
  report('environment', {
    bun: Bun.version,
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    mode,
    duration,
  });
  if (mode === 'sync' || mode === 'full')
    app.listen({ hostname: '127.0.0.1', port: 0 });
  await { sync, full: sync, storage, vectors }[mode](db);
} finally {
  closeLibraryEvents();
  if (app.server) await app.stop(true);
  await closeDatabase();
  rmSync(dir, { recursive: true, force: true });
}
