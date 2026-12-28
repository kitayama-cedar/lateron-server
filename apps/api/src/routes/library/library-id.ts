import { createHash } from 'node:crypto';

// 作用域包含协议前缀与区分大小写的账号 ID；不透明库标识不对应数据库文件。
export const deriveLibraryId = (scope: string) =>
  createHash('sha256').update(scope).digest('hex');
