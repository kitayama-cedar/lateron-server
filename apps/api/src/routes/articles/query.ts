import { eq, or, type SQL, sql } from 'drizzle-orm';
import type { SqliteExecutor } from '../../db/sqlite/client';
import { libraryArticle, libraryBody, user } from '../../db/sqlite/schema';
import { ArticleUnavailable, type Page, type Query } from './model';

// 所有客户端共用账号 SQLite 库。只投影管理标量，正文、标题和笔记不进入结果。
// 当前库没有公开条目；内容地址、运营清单和超级管理员身份都不授予公开权限。
const libraryRows = sql`select a.id, a.owner_id as owner, 'private' as scope,
  coalesce(json_extract(a.data,'$.entry.saved_at'),a.saved) as savedAt,
  coalesce(json_extract(a.data,'$.entry.updated_at'),json_extract(a.data,'$.entry.saved_at'),a.saved) as updatedAt,
  coalesce(json_extract(a.data,'$.entry.kind'),'other') as kind,
  octet_length(b.markdown) as bytes,
  coalesce(json_extract(a.data,'$.entry.is_read'),0) as isRead,
  coalesce(json_extract(a.data,'$.entry.is_archived'),0) as archived,
  coalesce(json_extract(a.data,'$.entry.is_starred'),0) as starred,
  (select count(*) from json_each(a.data,'$.marks') m where json_extract(m.value,'$.has_highlight')=1) as highlights,
  (coalesce(length(trim(json_extract(a.data,'$.note.body'))),0)>0) as notes
  from ${libraryArticle} a left join ${libraryBody} b on a.owner_id=b.owner_id and a.body_key=b.key
  where a.data is not null`;

type Result = {
  saveCount: number;
  today: number;
  people: number;
  missing: number;
  objects: number | null;
  storedBytes: number | null;
  total: number;
  id: string | null;
  owner: string | null;
  scope: 'private';
  kind: string;
  firstSaved: number;
  lastSaved: number;
  updatedAt: number;
  collectors: number;
  saves: number;
  bytes: number | null;
  missingCount: number;
  readCount: number;
  archived: number;
  starred: number;
  highlights: number;
  notes: number;
};

export async function articlePage(
  db: SqliteExecutor,
  q: Query,
  inspect: boolean,
) {
  const records = q.view === 'records';
  // 普通管理员只有总览与已许可公开元数据的权限；当前私人库不返回条目。
  const filters: SQL[] = [inspect ? sql`1` : sql`0`];
  let accountId: string | undefined;
  if (q.account) {
    const [target] = await db
      .select({ id: user.id })
      .from(user)
      .where(
        or(eq(user.id, q.account), eq(user.email, q.account.toLowerCase())),
      )
      .limit(1);
    accountId = target?.id;
    filters.push(accountId ? sql`owner=${accountId}` : sql`0`);
  }
  if (q.articleId) filters.push(sql`id=${q.articleId}`);
  if (q.scope) filters.push(sql`scope=${q.scope}`);
  if (q.kind) filters.push(sql`kind=${q.kind}`);
  if (q.from !== undefined) filters.push(sql`savedAt>=${q.from}`);
  if (q.to !== undefined) filters.push(sql`savedAt<=${q.to}`);
  if (q.status)
    filters.push(
      q.status === 'ok' ? sql`bytes is not null` : sql`bytes is null`,
    );
  // 不按私人标题、网址或笔记搜索，以免通过结果数量泄露用户内容。
  if (q.q) filters.push(sql`instr(lower(id),${q.q.toLowerCase()})>0`);
  const order =
    q.sort === 'bytes'
      ? sql`bytes`
      : q.sort === 'collectors'
        ? sql`collectors`
        : sql`lastSaved`;
  const direction = q.direction === 'asc' ? sql`asc` : sql`desc`;
  const storage = inspect
    ? sql`select count(*) objects,coalesce(sum(octet_length(markdown)),0) storedBytes from ${libraryBody}`
    : sql`select null objects,null storedBytes`;
  // 同一快照计算全库指标与筛选结果，删除水位不是收藏，空页仍保留总数。
  const rows = await db.all<Result>(sql`
    with entries as materialized (${libraryRows}),
    storage as (${storage}),
    stats as (select count(*) saveCount,count(distinct owner) people,count(*)-count(bytes) missing,
      count(*) filter(where date(savedAt,'unixepoch','+8 hours')=date('now','+8 hours')) today from entries),
    grouped as materialized (select id, ${records ? sql`owner` : sql`null`} as owner,
      min(scope) scope,min(kind) kind,min(savedAt) firstSaved,max(savedAt) lastSaved,max(updatedAt) updatedAt,
      count(distinct owner) collectors,count(*) saves,max(bytes) bytes,count(*)-count(bytes) missingCount,
      sum(isRead) readCount,sum(archived) archived,sum(starred) starred,sum(highlights) highlights,sum(notes) notes
      from entries where ${sql.join(filters, sql` and `)} group by id${records ? sql`,owner` : sql``}),
    page as (select * from grouped order by ${order} ${direction},id,owner limit 20 offset ${(q.page - 1) * 20})
    select stats.*,storage.*,(select count(*) from grouped) total,page.* from stats cross join storage left join page on 1
    order by ${order} ${direction},id,owner`);
  const first = rows[0];
  if (!first) throw new ArticleUnavailable();
  const data: Page = {
    stats: {
      saves: first.saveCount,
      today: first.today,
      collectors: first.people,
      missing: first.missing,
      objects: first.objects,
      storedBytes: first.storedBytes,
    },
    total: first.total,
    items: rows.flatMap((row) => {
      if (!row.id) return [];
      const aggregate = !records && !q.account && row.collectors >= 3;
      return [
        {
          id: row.id,
          title: null,
          url: null,
          author: null,
          summary: null,
          kind: /^[a-zA-Z0-9_-]{1,64}$/.test(row.kind) ? row.kind : 'other',
          scope: row.scope,
          status: row.missingCount ? 'missing' : 'ok',
          firstSaved: row.firstSaved,
          lastSaved: row.lastSaved,
          updatedAt: row.updatedAt,
          collectors: row.collectors,
          saves: row.saves,
          bytes: inspect ? row.bytes : null,
          read: aggregate ? row.readCount : null,
          starred: aggregate ? row.starred : null,
          archived: aggregate ? row.archived : null,
          notes: aggregate ? row.notes : null,
          highlights: aggregate ? row.highlights : null,
          ownerId: row.owner,
          previewKey: null,
        },
      ];
    }),
  };
  return { data, accountId };
}
