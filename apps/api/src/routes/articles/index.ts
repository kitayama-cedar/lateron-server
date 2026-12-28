import { Elysia, status as httpStatus, t } from 'elysia';
import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import { db, readDatabase } from '../../db/sqlite/runtime';
import { auditEvent } from '../../db/sqlite/schema';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  forbiddenModel,
  unauthorized,
  unauthorizedModel,
} from '../../plugins/admin-access';
import {
  ArticleUnavailable,
  pageModel,
  previewModel,
  queryModel,
} from './model';
import { articlePage } from './query';

const errors = {
  401: unauthorizedModel,
  403: forbiddenModel,
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  503: errorResponseModel(t.Literal('ARTICLE_UNAVAILABLE')),
};
const detail = { tags: ['管理'], security: [{ bearerAuth: [] }] };
const actor = (request: Request, actorUserId: string) => ({
  actorUserId,
  authorization: request.headers.get('authorization') ?? '',
});

// 本地只读扫描不占用写队列。发回结果前复核原会话与本次权限，审计失败不得放行。
async function confirm(
  input: ManagementInput,
  inspect: boolean,
  event?: { eventType: string; target: string },
) {
  return db.transaction(async (tx) => {
    const scoped = createTransactionAuth(tx, {
      readOnlySession: true,
      disableVerificationCleanup: true,
    });
    const current = await requireAdminSession(scoped, input, {
      article: inspect ? ['list', 'inspect'] : ['list'],
    });
    if (inspect && current.user.role !== 'super_admin')
      throw new AccessRejected('forbidden');
    if (event)
      await tx
        .insert(auditEvent)
        .values({ actorUserId: input.actorUserId, ...event });
  });
}
function failure(error: unknown) {
  if (error instanceof AccessRejected)
    return error.status === 'unauthorized'
      ? httpStatus(401, unauthorized)
      : httpStatus(403, forbidden);
  if (error instanceof ArticleUnavailable)
    return httpStatus(503, {
      error: {
        code: 'ARTICLE_UNAVAILABLE' as const,
        message: '文章数据暂不可用，请稍后重试。',
      },
    });
  throw error;
}
export const articleRoutes = new Elysia({ name: 'admin-articles' })
  .use(adminAccess)
  .post(
    '/articles/query',
    {
      body: queryModel,
      response: { 200: pageModel, ...errors },
      detail: {
        ...detail,
        operationId: 'queryAdminArticles',
        summary: '查询统一内容库的文章与收藏统计',
        description:
          '每页 20 条，时间为 Unix 秒，今日按上海时区。统计不随筛选变化。仅超管可查个人收藏记录、存储和私人文章的脱敏信息；私人正文、标题和笔记不返回。',
      },
    },
    async ({ adminUser, body, request, status }) => {
      const inspect = adminUser.role === 'super_admin';
      if (
        !inspect &&
        (body.account || body.view === 'records' || body.sort === 'bytes')
      )
        return status(403, forbidden);
      try {
        const { data, accountId } = await readDatabase(db, (reader) =>
          articlePage(reader, body, inspect),
        ).catch(() => {
          throw new ArticleUnavailable();
        });
        const audit = body.account || body.view === 'records';
        await confirm(
          actor(request, adminUser.id),
          inspect,
          audit
            ? {
                eventType: 'article.records_viewed',
                target: `${body.view}:${body.account ? (accountId ?? 'unknown') : 'all'}:page:${body.page}`,
              }
            : undefined,
        );
        return { data };
      } catch (error) {
        return failure(error);
      }
    },
  )
  .post(
    '/articles/preview',
    {
      body: previewModel,
      response: {
        403: forbiddenModel,
        401: unauthorizedModel,
        422: errors[422],
      },
      detail: {
        ...detail,
        operationId: 'previewAdminArticle',
        summary: '拒绝私人或不存在的正文预览',
      },
    },
    ({ status }) => {
      // 当前账号库中的正文全部私人；即使清单许可、内容地址有效或超管也不能预览。
      // 私人和不存在使用同一错误，不查询正文，也不产生成功预览审计。
      return status(403, forbidden);
    },
  );
