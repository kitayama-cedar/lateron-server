import { z } from 'zod';

const count = z.number().int().nonnegative();
const scope = z.enum(['public', 'private']);
const status = z.enum(['ok', 'missing']);
const text = z.string().trim().min(1).max(256);
export const queryModel = z
  .strictObject({
    view: z.enum(['articles', 'records']),
    page: z.number().int().min(1).max(10_000_000),
    q: text.optional(),
    account: text.max(320).optional(),
    kind: text.max(64).optional(),
    scope: scope.optional(),
    status: status.optional(),
    from: count.optional(),
    to: count.optional(),
    sort: z.enum(['latest', 'collectors', 'bytes']).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    articleId: text.optional(),
  })
  .refine(
    ({ from, to }) => from === undefined || to === undefined || from <= to,
  );
export type Query = z.infer<typeof queryModel>;
export const publicKey = z.string().regex(/^p1:[a-f0-9]{64}$/);
export const previewModel = z.strictObject({ key: publicKey });
export const previewResponse = z.strictObject({
  data: z.strictObject({ markdown: z.string() }),
});
const item = z.strictObject({
  id: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  url: z.string().nullable(),
  summary: z.string().nullable(),
  kind: z.string(),
  scope,
  status,
  firstSaved: count,
  lastSaved: count,
  updatedAt: count,
  collectors: count,
  saves: count,
  bytes: count.nullable(),
  read: count.nullable(),
  starred: count.nullable(),
  archived: count.nullable(),
  highlights: count.nullable(),
  notes: count.nullable(),
  ownerId: z.string().nullable(),
  previewKey: publicKey.nullable(),
});
export const pageModel = z.strictObject({
  data: z.strictObject({
    stats: z.strictObject({
      saves: count,
      today: count,
      collectors: count,
      missing: count,
      objects: count.nullable(),
      storedBytes: count.nullable(),
    }),
    total: count,
    items: z.array(item).max(20),
  }),
});
export type Page = z.infer<typeof pageModel>['data'];
export class ArticleUnavailable extends Error {}
