import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { syncOwner, withSyncOwner, withSyncReader } from './access';
import { changesSchema, changesSince } from './changes';
import { LibraryError } from './errors';
import { libraryEvents, notifyLibrary } from './events';
import { deriveLibraryId } from './library-id';
import { quota, trashPage } from './retention';
import {
  snapshotCursor,
  snapshotPage,
  snapshotPageSchema,
} from './snapshot-page';
import { download, exchange, upload } from './store';
import {
  bodyKeySchema,
  libraryEntityIdSchema,
  libraryExchangeRequestSchema,
  libraryExchangeResponseSchema,
} from './sync-model';

const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  description:
    '排队失败或连接暂不可用时返回 503 SERVICE_BUSY，遵循 Retry-After（秒）。写入结果未知时应先补拉核对。',
  tags: ['内容库'],
  security: [{ bearerAuth: [] }],
});
const authErrors = {
  503: errorResponseModel(t.Literal('SERVICE_BUSY')),
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
};
const syncErrors = {
  ...authErrors,
  413: errorResponseModel(t.Literal('SYNC_TOO_LARGE')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  426: errorResponseModel(t.Literal('UNSUPPORTED_SYNC_VERSION')),
};
const missing = errorResponseModel(t.Literal('BODY_NOT_FOUND'));
function bearer(request: Request) {
  if (request.headers.get('x-folinel-sync-version') !== '1')
    throw new LibraryError('UNSUPPORTED_SYNC_VERSION');
  return request.headers.get('authorization') ?? '';
}

export const syncRoutes = new Elysia({ prefix: '/sync' })
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get(
    '/access',
    {
      detail: detail('getLibrarySyncAccess', '取得本人通用内容库身份'),
      response: {
        ...authErrors,
        200: t.Object({
          data: t.Object({ ownerId: t.String(), libraryId: t.String() }),
        }),
      },
    },
    async ({ request }) => {
      const ownerId = await syncOwner(
        request.headers.get('authorization') ?? '',
      );
      return {
        data: { ownerId, libraryId: deriveLibraryId(`browser-v1:${ownerId}`) },
      };
    },
  )
  .post(
    '/body/put',
    {
      detail: detail('uploadLibraryBody', '按账号暂存并校验私人正文'),
      body: t.Object({
        key: bodyKeySchema,
        markdown: t.String({ maxLength: 16_777_216 }),
      }),
      response: {
        ...syncErrors,
        200: t.Object({ data: t.Object({ key: bodyKeySchema }) }),
      },
    },
    async ({ request, body }) => ({
      data: await withSyncOwner(bearer(request), (tx, owner) =>
        upload(tx, owner, body.key, body.markdown),
      ),
    }),
  )
  .post(
    '/body/get',
    {
      detail: detail('downloadLibraryBody', '读取本人文章及有效引用的正文'),
      body: t.Object({ key: bodyKeySchema }),
      response: {
        ...syncErrors,
        404: missing,
        200: t.Object({
          data: t.Object({ key: bodyKeySchema, markdown: t.String() }),
        }),
      },
    },
    async ({ request, body }) => ({
      data: await withSyncReader(bearer(request), (tx, owner) =>
        download(tx, owner, body.key),
      ),
    }),
  )
  .get(
    '/quota',
    {
      detail: detail('getLibraryQuota', '查询本人的收藏篇数及上限'),
      response: {
        ...syncErrors,
        200: t.Object({
          data: t.Object({ used: t.Integer(), limit: t.Nullable(t.Integer()) }),
        }),
      },
    },
    async ({ request }) => ({
      data: await withSyncReader(bearer(request), quota),
    }),
  )
  .post(
    '/trash',
    {
      detail: detail('listLibraryTrash', '分页读取本人最近删除的收藏'),
      body: t.Object({ after: t.Optional(libraryEntityIdSchema) }),
      response: {
        ...syncErrors,
        200: t.Object({
          data: t.Object({
            items: t.Array(
              t.Object({
                entry: libraryEntityIdSchema,
                title: t.String(),
                deletion: t.Integer(),
                expiresAt: t.Integer(),
              }),
            ),
            next: t.Nullable(libraryEntityIdSchema),
          }),
        }),
      },
    },
    async ({ request, body }) => ({
      data: await withSyncReader(bearer(request), (tx, owner) =>
        trashPage(tx, owner, body.after),
      ),
    }),
  )
  .post(
    '/changes',
    {
      detail: detail(
        'getLibraryChanges',
        '按已应用的本人版本合并变更，reset 为 true 时重新分页读取',
      ),
      body: t.Object(
        { version: t.String({ minLength: 1, maxLength: 128 }) },
        { additionalProperties: false },
      ),
      response: { ...syncErrors, 200: t.Object({ data: changesSchema }) },
    },
    async ({ request, body }) => ({
      data: await withSyncReader(bearer(request), (tx, owner) =>
        changesSince(tx, owner, body.version),
      ),
    }),
  )
  .post(
    '/page',
    {
      detail: detail(
        'getLibrarySnapshotPage',
        '按同一版本分批读取本人书库，版本变化时从头重试',
      ),
      body: t.Object({ cursor: t.Optional(snapshotCursor) }),
      response: {
        ...syncErrors,
        409: errorResponseModel(t.Literal('SNAPSHOT_CHANGED')),
        200: t.Object({ data: snapshotPageSchema }),
      },
    },
    async ({ request, body }) => ({
      data: await withSyncReader(bearer(request), (tx, owner) =>
        snapshotPage(tx, owner, body.cursor),
      ),
    }),
  )
  .post(
    '/exchange',
    {
      detail: detail(
        'exchangeLibrarySync',
        '写入一项操作或按版本读取本人完整元数据，所有客户端使用同一内容库',
      ),
      body: libraryExchangeRequestSchema,
      response: {
        ...syncErrors,
        404: errorResponseModel(
          t.UnionEnum(['BODY_NOT_FOUND', 'TRASH_NOT_FOUND']),
        ),
        409: errorResponseModel(t.Literal('LIBRARY_ARTICLE_LIMIT')),
        200: t.Object({ data: libraryExchangeResponseSchema }),
      },
    },
    async ({ request, body }) => {
      const { owner, data } = await withSyncOwner(
        bearer(request),
        async (tx, owner) => ({ owner, data: await exchange(tx, owner, body) }),
        'reader' in body,
      );
      if ('changed' in data && data.changed) notifyLibrary(owner, request);
      return { data };
    },
  )
  .get(
    '/events',
    {
      detail: {
        ...detail(
          'watchLibraryChanges',
          '订阅本人内容变更，建连及变更时发送 update，25 秒复核会话',
        ),
        responses: {
          200: {
            description: '轻量同步通知',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          401: { description: '未登录' },
          403: { description: '无权访问' },
          426: { description: '版本不兼容' },
          429: { description: '连接已满' },
          503: { description: 'SERVICE_BUSY，遵循 Retry-After 退避' },
        },
      },
    },
    async ({ request, server }) => {
      const authorization = bearer(request);
      const owner = await syncOwner(authorization);
      server?.timeout(request, 75);
      return libraryEvents(
        owner,
        request,
        async () => (await syncOwner(authorization)) === owner,
      );
    },
  );
