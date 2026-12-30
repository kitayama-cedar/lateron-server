import { sql } from 'drizzle-orm';
import { Elysia, t } from 'elysia';
import { db, readDatabase } from '../../db/sqlite/runtime';
import { errorResponseModel } from '../../libs/error-model';

export const systemRoutes = new Elysia()
  .get(
    '/health',
    {
      detail: {
        operationId: 'getHealth',
        summary: 'GET /health',
        description: '仅表示 API 进程能处理请求，不检查数据库或邮件服务。',
        tags: ['基础'],
      },
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('ok') }) }),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
    },
    () => ({ data: { status: 'ok' } }),
  )
  .get(
    '/ready',
    {
      detail: {
        operationId: 'getReadiness',
        summary: 'GET /ready',
        description: '一秒内可读取统一库迁移表。',
        tags: ['基础'],
      },
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('ready') }) }),
        503: errorResponseModel(t.Literal('NOT_READY')),
      },
    },
    async ({ status, set }) => {
      set.headers['cache-control'] = 'no-store';
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          readDatabase(db, (ro) =>
            ro.all(sql`select 1 from __drizzle_migrations limit 1`),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(reject, 1000);
          }),
        ]);
        return { data: { status: 'ready' as const } };
      } catch {
        return status(503, {
          error: { code: 'NOT_READY' as const, message: '数据库暂不可用。' },
        });
      } finally {
        clearTimeout(timer);
      }
    },
  );
