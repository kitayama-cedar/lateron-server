import {
  AccessRejected,
  requireTransactionAccountSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import { LibraryError } from './errors';
export async function syncOwner(authorization: string) {
  return withSyncReader(authorization, async (_, owner) => owner);
}

export function withSyncReader<T>(
  authorization: string,
  work: (tx: SqliteTransaction, owner: string) => Promise<T>,
) {
  return withSyncOwner(authorization, work, true);
}

export async function withSyncOwner<T>(
  authorization: string,
  work: (tx: SqliteTransaction, owner: string) => Promise<T>,
  readOnly = false,
) {
  if (!/^Bearer \S+$/i.test(authorization))
    throw new LibraryError('UNAUTHORIZED');
  try {
    const check = async (tx: SqliteTransaction) => {
      const current = await requireTransactionAccountSession(tx, authorization);
      if (current.session.expiresAt.getTime() <= Date.now())
        throw new AccessRejected('unauthorized');
      return work(tx, current.user.id);
    };
    return await (readOnly && db.read
      ? db.read((ro) => ro.transaction(check))
      : db.transaction(check));
  } catch (error) {
    if (error instanceof AccessRejected)
      throw new LibraryError(
        error.status === 'forbidden' ? 'FORBIDDEN' : 'UNAUTHORIZED',
      );
    throw error;
  }
}
