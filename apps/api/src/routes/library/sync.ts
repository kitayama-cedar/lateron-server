import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { syncOwner, withSyncOwner } from './access';
import { LibraryError } from './errors';
import { libraryEvents, notifyLibrary } from './events';
import { deriveLibraryId } from './library-id';
import { download, exchange, upload } from './store';
import {
  bodyKeySchema,
  libraryExchangeRequestSchema,
  libraryExchangeResponseSchema,
} from './sync-model';

const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  tags: ['内容库'],
  security: [{ bearerAuth: [] }],
});
const authErrors = {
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
      data: await withSyncOwner(bearer(request), (tx, owner) =>
        download(tx, owner, body.key),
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
        404: missing,
        200: t.Object({ data: libraryExchangeResponseSchema }),
      },
    },
    async ({ request, body }) => {
      const { owner, data } = await withSyncOwner(
        bearer(request),
        async (tx, owner) => ({ owner, data: await exchange(tx, owner, body) }),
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
