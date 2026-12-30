import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import {
  openSqliteDatabase,
  requireSqlitePath,
  type SqliteTransaction,
} from './client';

const migrationsFolder = fileURLToPath(
  new URL('../../../drizzle-sqlite/', import.meta.url),
);

// 只用于用户确认的全新 SQLite；拒绝打开或覆盖已有数据库。
export async function initializeSqliteDatabase(path: string) {
  requireSqlitePath(path);
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('SQLite 文件已存在，拒绝覆盖或重新初始化。');
    throw new Error('无法创建 SQLite 文件，请检查目录是否存在及写入权限。');
  }
  const database = await openSqliteDatabase(path);
  try {
    await migrate(database.db, { migrationsFolder });
    if ((await database.client.execute('PRAGMA foreign_key_check')).rows.length)
      throw new Error('SQLite 外键检查失败。');
  } finally {
    database.close();
  }
}

const baselineTables = [
  'user',
  'session',
  'account',
  'verification',
  'blocked_email_domain',
  'membership',
  'membership_point_grant',
  'redemption_code',
  'audit_event',
  'sync_notification_state',
];

export function migrationState(
  recorded: Array<{ hash: string; created_at: number }>,
  allowUpgrade: boolean,
) {
  const expected = readMigrationFiles({ migrationsFolder });
  // 当前已发布的 SQLite 业务库起点为 0003。显式升级也验证完整前缀。
  if (
    recorded.length < 4 ||
    recorded.length > expected.length ||
    (!allowUpgrade && recorded.length !== expected.length) ||
    recorded.some(
      (row, i) =>
        row.hash !== expected[i]?.hash ||
        Number(row.created_at) !== expected[i]?.folderMillis,
    )
  )
    throw new Error('SQLite 迁移记录不符合当前版本。');
  const tables = [...baselineTables];
  if (recorded.length < 12) tables.push('login_device');
  if (recorded.length >= 7) tables.push('device_code');
  if (recorded.length >= 10) {
    tables.push('ai_subscription');
    if (recorded.length < 21)
      tables.push('ai_period', 'ai_request', 'ai_ledger');
  }
  if (recorded.length >= 13) tables.push('site_settings');
  if (recorded.length >= 14) {
    tables.push('vector_provider', 'vector_document', 'vector_settings');
    if (recorded.length < 21) tables.push('vector_request');
  }
  if (recorded.length >= 15) tables.push('ai_provider', 'ai_settings');
  if (recorded.length >= 17) tables.push('ai_provider_usage');
  if (recorded.length >= 18)
    tables.push('alert_settings', 'alert_channel', 'backup_settings');
  if (recorded.length >= 19)
    tables.push(
      'ai_prompt_settings',
      'ai_prompt_template',
      'ai_vector_index',
      'ai_wallet',
      'ai_gift_period',
      'ai_wallet_request',
      'ai_wallet_ledger',
      'ai_wallet_redemption',
    );
  if (recorded.length >= 20) tables.push('ai_purchase_code');
  if (recorded.length >= 21) tables.push('vector_provider_usage');
  if (recorded.length >= 22)
    tables.push('browser_article', 'browser_body', 'browser_library');
  if (recorded.length >= 24) tables.push('browser_trash');
  if (recorded.length >= 25) tables.push('browser_reference', 'browser_sweep');
  if (recorded.length >= 26)
    tables.push('browser_change', 'browser_reading', 'browser_stats');
  const views = recorded.length >= 26 ? ['browser_stats_source'] : [];
  return { tables, views, pending: recorded.length < expected.length };
}

async function verifyHistory(tx: SqliteTransaction, allowUpgrade: boolean) {
  const recorded = await tx.all<{ hash: string; created_at: number }>(
    sql`select hash, created_at from __drizzle_migrations order by created_at`,
  );
  const { tables, views, pending } = migrationState(recorded, allowUpgrade);
  for (const table of [...tables, ...views])
    await tx.all(sql`select * from ${sql.identifier(table)} limit 0`);
  if (recorded.length >= 16) {
    if (recorded.length < 21) {
      await tx.all(
        sql`select input_rate,output_rate,max_input,max_output,concurrency from ai_settings limit 0`,
      );
    } else {
      await tx.all(
        sql`select max_input,max_output,concurrency from ai_settings limit 0`,
      );
      await tx.all(
        sql`select paused,cooldown_until from vector_provider limit 0`,
      );
    }
    await tx.all(sql`select paused,cooldown_until from ai_provider limit 0`);
  }
  if (recorded.length >= 23)
    await tx.all(sql`select notice from site_settings limit 0`);
  if (recorded.length >= 25) {
    const triggers = await tx.all(
      sql`select name from sqlite_schema where type='trigger' and name in ('article_ref_insert','article_ref_update','article_ref_delete','trash_ref_insert','trash_ref_update','trash_ref_delete')`,
    );
    if (triggers.length !== 6) throw new Error('正文引用触发器缺失。');
  }
  if (recorded.length >= 26) {
    const triggers = await tx.all(
      sql`select name from sqlite_schema where type='trigger' and name in ('article_stats_insert','article_stats_update','article_stats_delete')`,
    );
    if (triggers.length !== 3) throw new Error('文章统计触发器缺失。');
  }
  if ((await tx.all(sql`pragma foreign_key_check`)).length)
    throw new Error('SQLite 外键检查失败。');
  return pending;
}

// 启动仅读取迁移记录。升级已有文件需要显式执行维护命令。
export async function assertSqliteSchemaCurrent(
  database: import('./runtime').Database,
) {
  await database.transaction((tx) => verifyHistory(tx, false));
}

export async function upgradeSqliteDatabase(path: string) {
  const database = await openSqliteDatabase(path);
  try {
    const pending = await database.db.transaction((tx) =>
      verifyHistory(tx, true),
    );
    if (pending) {
      await migrate(database.db, { migrationsFolder });
      await assertSqliteSchemaCurrent(database.db);
    }
    return pending;
  } finally {
    database.close();
  }
}
