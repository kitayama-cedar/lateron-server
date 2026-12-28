import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import { session, user } from '../../src/db/sqlite/schema';

// 仅供相邻插件的 Chromium 集成测试使用。进程退出时清理临时库。
const directory = mkdtempSync(join(tmpdir(), 'lateron-sync-'));
const path = join(directory, 'api.sqlite');
process.env.SQLITE_DATABASE_PATH = path;
process.env.BETTER_AUTH_SECRET = randomUUID();
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:8787';
const runtime = await import('../../src/db/sqlite/runtime');
const { createApp } = await import('../../src/app');
const { closeLibraryEvents } = await import('../../src/routes/library/events');
const app = createApp(undefined, { docsEnabled: false });
try {
  await initializeSqliteDatabase(path);
  await runtime.db.transaction(async (tx) => {
    const userId = randomUUID();
    await tx.insert(user).values({
      id: userId,
      name: '测试',
      email: 'a@example.test',
      emailVerified: true,
    });
    await tx.insert(session).values({
      id: randomUUID(),
      userId,
      token: 'test-only-a',
      expiresAt: new Date(Date.now() + 300_000),
    });
  });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  console.log(`PORT=${app.server?.port}`);
  for await (const _ of process.stdin) break;
} finally {
  closeLibraryEvents();
  if (app.server) await app.stop(true);
  await runtime.closeDatabase();
  rmSync(directory, { recursive: true, force: true });
}
