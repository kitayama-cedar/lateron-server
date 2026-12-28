import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import { closeLibraryEvents } from '../../src/routes/library/events';

const directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-full-bun-test-'));
process.env.SQLITE_DATABASE_PATH = join(directory, 'api.sqlite');
Object.assign(process.env, {
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '465',
  SMTP_SECURE: 'true',
  SMTP_USER: 'isolated',
  SMTP_PASSWORD: 'isolated',
  SMTP_FROM: 'noreply@whispera.ink',
});
const originalTransport = nodemailer.createTransport;
let otp = '';
nodemailer.createTransport = (() => ({
  sendMail: async (message: { text: string }) => {
    otp = /验证码是 ([0-9]{6})/.exec(message.text)?.[1] ?? '';
    assert.ok(otp);
    return {};
  },
})) as typeof nodemailer.createTransport;
const runtime = await import('../../src/db/sqlite/runtime');
const { createApp } = await import('../../src/app');
const { authHandler } = await import('../../src/auth/config');
let app: ReturnType<typeof createApp> | undefined;
try {
  await initializeSqliteDatabase(process.env.SQLITE_DATABASE_PATH);
  await runtime.openDatabase();
  app = createApp(authHandler, { docsEnabled: false }).listen({
    hostname: '127.0.0.1',
    port: 0,
  });
  const origin = `http://127.0.0.1:${app.server?.port}`;
  const send = (path: string, method = 'GET', body?: unknown, token?: string) =>
    fetch(origin + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const email = 'full-bun@example.test',
    password = 'FullBunPassword123!';
  assert.equal(
    (await send('/api/v1/auth/register', 'POST', { email, password })).status,
    200,
  );
  const registered = await send('/api/v1/auth/verify-registration', 'POST', {
    email,
    password,
    otp,
  });
  assert.equal(registered.status, 200);
  assert.equal(registered.headers.get('set-device-token'), null);
  const login = await send('/api/auth/sign-in/email', 'POST', {
    email,
    password,
  });
  assert.equal(login.status, 200);
  const token = login.headers.get('set-auth-token') ?? undefined;
  assert.ok(token);
  for (const path of [
    '/api/auth/get-session',
    '/api/v1/account/memberships',
    '/api/v1/account/library/sync/access',
  ])
    assert.equal((await send(path, 'GET', undefined, token)).status, 200);
  // 真实 Bun SSE：订阅与写入用不同客户端标识，不启动 Dart。
  const syncUrl = `${origin}/api/v1/account/library/sync`;
  const headers = {
    authorization: `Bearer ${token}`,
    'x-folinel-sync-version': '1',
  };
  const events = await fetch(`${syncUrl}/events`, {
    headers: { ...headers, 'x-folinel-sync-client': crypto.randomUUID() },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(events.status, 200);
  const reader = events.body?.getReader();
  assert.ok(reader);
  const receive = async () => {
    let frame = '';
    while (!frame.includes('\n\n')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      frame += new TextDecoder().decode(chunk.value);
    }
    assert.match(frame, /event: ?update\ndata: ?1\n\n/);
  };
  const exchange = async (data: object) => {
    const result = await fetch(`${syncUrl}/exchange`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        'x-folinel-sync-client': crypto.randomUUID(),
      },
      body: JSON.stringify(data),
    });
    assert.equal(result.status, 200);
    return (
      (await result.json()) as {
        data: { changed?: boolean; tags?: { id: string }[] };
      }
    ).data;
  };
  try {
    await receive();
    const operation = {
      type: 'tagCreate',
      id: crypto.randomUUID(),
      name: '测试',
      time: Date.now() * 1000,
    };
    assert.equal((await exchange({ operation })).changed, true);
    await receive();
    assert.equal(
      (await exchange({ reader: true })).tags?.[0]?.id,
      operation.id,
    );
  } finally {
    await reader.cancel();
  }
  // 真实网络断开释放活动名额；资源保护只影响 SSE，不影响 HTTP 同步。
  const streams: {
    controller: AbortController;
    reader: ReadableStreamDefaultReader<Uint8Array>;
  }[] = [];
  const connect = async () => {
    const controller = new AbortController();
    const response = await fetch(`${syncUrl}/events`, {
      headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body?.getReader();
    assert.ok(reader);
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /event: ?update/,
    );
    return { controller, reader };
  };
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    for (let index = 0; index < 16; index++) streams.push(await connect());
    const busy = await fetch(`${syncUrl}/events`, { headers });
    assert.equal(busy.status, 429);
    await busy.body?.cancel();
    await exchange({ reader: true });
    for (let index = 0; index < 3; index++) {
      const disconnected = streams.shift();
      assert.ok(disconnected);
      await disconnected.reader.cancel();
      disconnected.controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      streams.push(await connect());
    }
  } finally {
    for (const stream of streams) {
      stream.controller.abort();
      await stream.reader.cancel().catch(() => {});
    }
  }
  for (const suffix of [
    'crdt-access',
    'crdt/pull',
    'crdt/events',
    'crdt/body/get',
  ])
    assert.equal(
      (await send(`/api/v1/account/library/${suffix}`, 'GET', undefined, token))
        .status,
      404,
    );
  // 手机通过扫码授权第二台桌面；真实 Bun HTTP 验证领取后可访问本人内容库。
  const requested = await send('/api/v1/auth/qr-login/requests', 'POST', {});
  assert.equal(requested.status, 200);
  const qr = (
    (await requested.json()) as {
      data: { userCode: string; deviceCode: string; verificationUri: string };
    }
  ).data;
  assert.equal(
    qr.verificationUri,
    `folinel://login/qr?user_code=${qr.userCode}`,
  );
  assert.ok(!qr.verificationUri.includes(qr.deviceCode));
  for (const action of ['review', 'approve'])
    assert.equal(
      (
        await send(
          `/api/v1/account/qr-login/${action}`,
          'POST',
          { userCode: qr.userCode },
          token,
        )
      ).status,
      200,
    );
  const desktop = await send('/api/v1/auth/qr-login/poll', 'POST', {
    deviceCode: qr.deviceCode,
  });
  assert.equal(desktop.status, 200);
  assert.equal(desktop.headers.get('set-device-token'), null);
  const desktopToken = ((await desktop.json()) as { data: { token: string } })
    .data.token;
  assert.ok(desktopToken && desktopToken !== token);
  assert.equal(
    (
      await send('/api/v1/auth/qr-login/poll', 'POST', {
        deviceCode: qr.deviceCode,
      })
    ).status,
    404,
  );
  const third = await send('/api/auth/sign-in/email', 'POST', {
    email,
    password,
  });
  assert.equal(third.status, 200);
  assert.ok(third.headers.get('set-auth-token'));
  assert.equal(third.headers.get('set-device-token'), null);
  assert.equal(
    (
      await send(
        '/api/v1/account/library/sync/access',
        'GET',
        undefined,
        desktopToken,
      )
    ).status,
    200,
  );
  assert.equal(
    (await send('/api/v1/account/library/mutations', 'POST', {}, token)).status,
    404,
  );
  assert.equal(
    (await send('/api/auth/sign-out', 'POST', {}, token)).status,
    200,
  );
  assert.equal(
    (await send('/api/v1/account/memberships', 'GET', undefined, token)).status,
    401,
  );
  console.info(
    'Bun SQLite 完整入口、密码登录、账户查询、扫码授权、选库和退出通过。',
  );
} finally {
  closeLibraryEvents();
  await app?.stop(true);
  await runtime.closeDatabase();
  nodemailer.createTransport = originalTransport;
  rmSync(directory, { recursive: true, force: true });
}
