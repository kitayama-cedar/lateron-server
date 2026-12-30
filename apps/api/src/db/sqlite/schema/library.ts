import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';

const owner = () =>
  text('owner_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' });

// 同一篇文章内相同正文键只需一个引用。活跃与回收站分开计，只有前者允许下载。
export const libraryReference = sqliteTable(
  'browser_reference',
  {
    owner: owner(),
    id: text('id').notNull(),
    trash: integer('trash').notNull(),
    bodyKey: text('body_key').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.id, t.trash, t.bodyKey] }),
    index('browser_reference_key').on(t.owner, t.bodyKey, t.trash),
  ],
);

export const librarySweep = sqliteTable('browser_sweep', {
  id: integer('id').primaryKey(),
  uploadedAt: integer('uploaded_at').notNull(),
  lastRow: integer('last_row').notNull(),
});

// 高频阅读字段在下次整篇编辑时合并，按原 JSON 大小计算单篇上限。
export const libraryReading = sqliteTable(
  'browser_reading',
  {
    owner: owner(),
    id: text('id').notNull(),
    state: text('state').notNull(),
    baseBytes: integer('base_bytes').notNull(),
  },
  (t) => [primaryKey({ columns: [t.owner, t.id] })],
);

export const libraryChange = sqliteTable(
  'browser_change',
  {
    owner: owner(),
    sequence: integer('sequence').notNull(),
    version: text('version').notNull(),
    entry: text('entry'),
    collections: integer('collections').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.sequence] }),
    uniqueIndex('browser_change_version').on(t.owner, t.version),
  ],
);

// 管理统计只需要标量，避免每次查询都解码所有文章及批注。
export const libraryStats = sqliteTable(
  'browser_stats',
  {
    owner: owner(),
    id: text('id').notNull(),
    bodyKey: text('body_key'),
    savedAt: integer('saved_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    kind: text('kind').notNull(),
    isRead: integer('is_read').notNull(),
    archived: integer('archived').notNull(),
    starred: integer('starred').notNull(),
    highlights: integer('highlights').notNull(),
    notes: integer('notes').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.id] }),
    index('browser_stats_id').on(t.id, t.owner),
  ],
);

// 物理表名保留已有迁移；所有客户端共用账号库，不按平台分库。
export const libraryState = sqliteTable('browser_library', {
  owner: owner().primaryKey(),
  version: text('version').notNull(),
  collections: text('collections').notNull(),
});

export const libraryArticle = sqliteTable(
  'browser_article',
  {
    owner: owner(),
    id: text('id').notNull(),
    saved: integer('saved').notNull(),
    bodyKey: text('body_key'),
    // 删除仅留 ID 和时间，防止旧队列复活文章。
    data: text('data'),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.id] }),
    index('browser_article_body').on(t.owner, t.bodyKey),
  ],
);

export const libraryBody = sqliteTable(
  'browser_body',
  {
    owner: owner(),
    key: text('key').notNull(),
    markdown: text('markdown').notNull(),
    uploadedAt: integer('uploaded_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.key] }),
    index('browser_body_upload').on(t.uploadedAt),
  ],
);

// 正常书库保留删除水位；回收站保存可恢复的内容与原分类。
export const libraryTrash = sqliteTable(
  'browser_trash',
  {
    owner: owner(),
    id: text('id').notNull(),
    deletion: integer('deletion').notNull(),
    expiresAt: integer('expires_at').notNull(),
    bodyKey: text('body_key').notNull(),
    data: text('data').notNull(),
    assignments: text('assignments').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.id] }),
    index('browser_trash_expiry').on(t.expiresAt),
  ],
);
