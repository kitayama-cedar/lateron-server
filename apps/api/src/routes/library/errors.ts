export const errors = {
  UNAUTHORIZED: [401, '请重新登录账号。'],
  FORBIDDEN: [403, '无权访问内容库。'],
  INVALID_REQUEST: [422, '内容库操作无效。'],
  LIBRARY_ARTICLE_LIMIT: [
    409,
    '免费收藏已达 200 篇。请腾出名额或开通会员后重试。',
  ],
  TRASH_NOT_FOUND: [404, '该回收站记录已失效。'],
  SNAPSHOT_CHANGED: [409, '书库已变更，请重新分页拉取。'],
  BODY_NOT_FOUND: [404, '正文不存在。'],
  UNSUPPORTED_SYNC_VERSION: [426, '同步版本不兼容。'],
  SYNC_TOO_LARGE: [413, '同步数据超过单次处理上限。'],
  SYNC_BUSY: [429, '通知连接已满，请稍后重试。'],
} as const;
export class LibraryError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
  }
}
