import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app';

interface Schema {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  enum?: unknown[];
  items?: Schema;
  description?: string;
}
interface DocumentOperation {
  operationId: string;
  requestBody?: { content: { 'application/json': { schema: Schema } } };
  responses: Record<
    string,
    { content: { 'application/json': { schema: Schema } } }
  >;
}
let paths: Record<string, Record<string, DocumentOperation>>;
const prefix = '/api/v1/account/library/sync';
beforeAll(async () => {
  const response = await createApp(undefined, { docsEnabled: true }).handle(
    new Request('http://localhost/docs/json'),
  );
  expect(response.status).toBe(200);
  ({ paths } = (await response.json()) as { paths: typeof paths });
});

it('同步操作标识明确方向，请求不再声明无效 writer', () => {
  expect(paths[`${prefix}/changes`]?.post?.operationId).toBe(
    'getLibraryChanges',
  );
  for (const path of ['changes', 'exchange', 'page', 'body/get', 'body/put']) {
    expect(
      JSON.stringify(paths[`${prefix}/${path}`]?.post?.responses[503]),
    ).toContain('SERVICE_BUSY');
  }
  expect(paths[`${prefix}/access`]?.get?.operationId).toBe(
    'getLibrarySyncAccess',
  );
  expect(paths[`${prefix}/events`]?.get?.operationId).toBe(
    'watchLibraryChanges',
  );
  expect(paths[`${prefix}/exchange`]?.post?.operationId).toBe(
    'exchangeLibrarySync',
  );
  expect(
    JSON.stringify(paths[`${prefix}/exchange`]?.post?.requestBody),
  ).not.toContain('"writer"');
});

it('完整快照、版本未变与写入回执是三个独立分支，公开全部已知业务字段', () => {
  const data =
    paths[`${prefix}/exchange`]?.post?.responses[200]?.content[
      'application/json'
    ].schema.properties?.data;
  const branches = data?.anyOf;
  expect(branches).toHaveLength(3);
  expect(branches?.find((s) => s.properties?.changed)?.required).toEqual([
    'changed',
  ]);
  expect(
    branches?.find((s) => s.properties?.version && !s.properties.articles)
      ?.required,
  ).toEqual(['version']);
  const snapshot = branches?.find((s) => s.properties?.articles);
  expect(snapshot?.required).toEqual([
    'version',
    'articles',
    'folders',
    'tags',
    'entry_folders',
    'entry_tags',
  ]);
  const article = snapshot?.properties?.articles?.items;
  expect(Object.keys(article?.properties ?? {}).sort()).toEqual([
    'content',
    'entry',
    'marks',
    'note',
    'position',
    'qa',
    'sentences',
  ]);
  expect(article?.required).toEqual(['entry', 'content', 'marks']);
  const entry = article?.properties?.entry;
  expect(Object.keys(entry?.properties ?? {}).sort()).toEqual([
    'author',
    'body_revision',
    'canonical_url',
    'cover_url',
    'id',
    'is_archived',
    'is_read',
    'is_starred',
    'kind',
    'saved_at',
    'summary',
    'title',
    'updated_at',
  ]);
  for (const flag of ['is_read', 'is_starred', 'is_archived'])
    expect(entry?.properties?.[flag]?.enum).toEqual([0, 1]);
  expect(entry?.properties?.saved_at?.description).toContain('秒');
  expect(entry?.properties?.updated_at?.description).toContain('秒');
  expect(Object.keys(article?.properties?.content?.properties ?? {})).toEqual([
    'entry_id',
    'body_key',
    'result_json',
  ]);
  const mark = article?.properties?.marks?.items;
  expect(Object.keys(mark?.properties ?? {}).sort()).toEqual([
    'anchors_json',
    'body_key',
    'color',
    'created_at',
    'entry_id',
    'has_highlight',
    'id',
    'note',
    'quote',
    'style',
  ]);
  expect(mark?.properties?.has_highlight?.enum).toEqual([0, 1]);
  expect(mark?.properties?.created_at?.description).toContain('秒');
  expect(article?.properties?.sentences?.items?.required).toEqual([
    'id',
    'startMs',
    'endMs',
    'text',
    'sourceUrl',
    'translation',
    'note',
  ]);
  const qa = article?.properties?.qa?.items;
  expect(qa?.required).toEqual([
    'id',
    'conversation_id',
    'body_key',
    'question',
    'answer',
    'sources',
    'edited_micros',
  ]);
  expect(qa?.properties?.sources?.items?.required).toEqual(['quote']);
  expect(qa?.properties?.edited_micros?.description).toContain('微秒');
  expect(article?.properties?.note?.required).toEqual([
    'entry_id',
    'body',
    'edited_micros',
  ]);
  expect(
    article?.properties?.note?.properties?.edited_micros?.description,
  ).toContain('微秒');
  expect(article?.properties?.position?.required).toEqual([
    'entry_id',
    'position_json',
    'progress',
    'updated_at',
  ]);
  expect(
    article?.properties?.position?.properties?.updated_at?.description,
  ).toContain('秒');
  expect(snapshot?.properties?.folders?.items?.properties).toHaveProperty(
    'parent_id',
  );
  for (const name of ['folders', 'tags'])
    expect(snapshot?.properties?.[name]?.items?.required).toEqual([
      'id',
      'name',
      'created_at',
    ]);
  expect(snapshot?.properties?.entry_folders?.items?.required).toEqual([
    'entry_id',
    'folder_id',
  ]);
  expect(snapshot?.properties?.entry_tags?.items?.required).toEqual([
    'entry_id',
    'tag_id',
  ]);
});
