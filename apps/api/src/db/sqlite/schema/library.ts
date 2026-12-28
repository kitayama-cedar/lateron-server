import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';

const owner = () =>
  text('owner_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' });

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
