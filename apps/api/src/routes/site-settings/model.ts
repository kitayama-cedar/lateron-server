import { z } from 'zod';

const label = (max = 80) => z.string().trim().min(1).max(max);
const link = z
  .string()
  .max(2048)
  .refine((value) => {
    if (/[\s\\\p{Cc}]/u.test(value)) return false;
    if (value.startsWith('/')) return !value.startsWith('//');
    if (!/^https:\/\/[^/]/i.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  })
  .describe('公开 HTTPS 链接或以单个 / 开头的站内路径，不含凭据。');

const artifact = z
  .strictObject({
    url: link,
    fileName: label(255).optional(),
    size: label(32).optional(),
    sha256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),
  })
  .optional();
export const releasesModel = z.strictObject({
  version: label(64).nullable(),
  publishedAt: z.iso.datetime({ offset: true }).max(35).nullish(),
  releaseNotesUrl: link.nullish(),
  artifacts: z.strictObject({
    'macos-arm64': artifact,
    'macos-x64': artifact,
    'windows-x64': artifact,
    'windows-arm64': artifact,
    'linux-appimage': artifact,
    'linux-deb': artifact,
    'ios-app-store': artifact,
    'android-apk': artifact,
    'android-google-play': artifact,
  }),
});

const price = label().optional();
const pack = z
  .strictObject({
    price,
    points: label().optional(),
    unitPrice: label().optional(),
    featured: z.boolean().optional(),
    checkoutUrl: link.nullish(),
  })
  .optional();
const plan = z
  .strictObject({
    price,
    originalPrice: label()
      .nullish()
      .describe(
        '省略时不覆盖客户端展示，null 隐藏原价；不代表已确认商业条款。',
      ),
    earlyBirdActive: z.boolean().optional(),
    checkoutUrl: link.nullish(),
  })
  .optional();
export const pricingModel = z.strictObject({
  free: z.strictObject({ price }).optional(),
  pro: plan,
  proPlus: plan,
  packs: z.strictObject({ small: pack, medium: pack, large: pack }).optional(),
});

export const noticeModel = z
  .strictObject({
    id: label(),
    message: label(1000),
    badge: label(32).optional(),
    actionLabel: label().optional(),
    actionUrl: link.nullish(),
    tone: z.enum(['info', 'promo', 'warning']),
    dismissible: z.boolean(),
    startsAt: z.iso.datetime({ offset: true }).max(35).nullish(),
    endsAt: z.iso.datetime({ offset: true }).max(35).nullish(),
  })
  .refine(
    (notice) =>
      !notice.startsAt ||
      !notice.endsAt ||
      Date.parse(notice.startsAt) < Date.parse(notice.endsAt),
    { message: '公告结束时间必须晚于开始时间。' },
  )
  .refine(
    (notice) => Boolean(notice.actionLabel) === Boolean(notice.actionUrl),
    {
      message: '公告按钮文字与链接必须一起配置。',
    },
  );
export type SiteNotice = z.infer<typeof noticeModel>;

export const settingsModel = z.strictObject({
  revision: z.int().nonnegative(),
  releases: releasesModel,
  pricing: pricingModel,
  notice: noticeModel.nullable().default(null),
});
export type SiteSettings = z.infer<typeof settingsModel>;
