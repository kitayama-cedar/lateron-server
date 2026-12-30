import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { AccessRejected } from '../../auth/management-policy';
import type { SqliteExecutor, SqliteTransaction } from '../../db/sqlite/client';
import { db, readDatabase } from '../../db/sqlite/runtime';
import {
  aiVectorIndex,
  vectorDocument,
  vectorProvider,
} from '../../db/sqlite/schema';
import { countAiCharacters } from '../../libs/ai-character-units';
import { counts, durations } from '../../libs/metrics';
import { withAiOwner } from '../ai-wallet/owner';
import {
  finishWalletRequestInTransaction,
  reserveWalletInTransaction,
  WalletServiceError,
  walletConfig,
  walletEligibility,
} from '../ai-wallet/service';
import { withSyncReader } from '../library/access';
import { LibraryError } from '../library/errors';
import {
  type ArticleSource,
  readArticleBodies,
  readArticleSnapshot,
  sourcesCurrent,
  sourcesInSnapshot,
} from '../library/read';
import { consumeMembershipLimit } from '../memberships/access';
import { chunksFor, takeCodePoints } from './chunks';
import {
  dimensions,
  maxEvidenceItems,
  modelName,
  queryText,
  VectorError,
} from './model';
import { embed } from './providers';

export { chunksFor } from './chunks';

const indexVersion = 2;
const embedBatch = 12;
const embedConcurrency = 3;
export const libraryEvidenceBudget = 6000;
const evidenceTitleLimit = 160;
const limiter = new RateLimiterMemory({ points: 60, duration: 60 });
// 单实例文档级锁：同账号同文档写入与清除串行，不同文档可并行索引。
const updatingDocs = new Set<string>();
const userUpdatingCount = new Map<string, number>();
const docLockKey = (userId: string, documentId: string) =>
  `${userId}:${documentId}`;
function acquireDocLock(userId: string, documentId: string) {
  const key = docLockKey(userId, documentId);
  if (updatingDocs.has(key)) return false;
  updatingDocs.add(key);
  userUpdatingCount.set(userId, (userUpdatingCount.get(userId) ?? 0) + 1);
  return true;
}
function releaseDocLock(userId: string, documentId: string) {
  const key = docLockKey(userId, documentId);
  if (!updatingDocs.delete(key)) return;
  const next = (userUpdatingCount.get(userId) ?? 1) - 1;
  if (next <= 0) userUpdatingCount.delete(userId);
  else userUpdatingCount.set(userId, next);
}
const hasActiveUserUpdates = (userId: string) =>
  (userUpdatingCount.get(userId) ?? 0) > 0;

const documentScope = (userId: string, documentId: string) =>
  and(
    eq(vectorDocument.userId, userId),
    eq(vectorDocument.documentId, documentId),
  );
const indexScope = (userId: string, documentId: string) =>
  and(
    eq(aiVectorIndex.userId, userId),
    eq(aiVectorIndex.documentId, documentId),
  );

function sourceFingerprint(source: ArticleSource) {
  // 正文键是不可变内容地址，标题与分块版本参与身份，不受其他文章变更影响。
  return createHash('sha256')
    .update(
      JSON.stringify([
        indexVersion,
        modelName,
        dimensions,
        source.id,
        source.bodyKey,
        source.title,
      ]),
    )
    .digest('hex');
}

function embeddingInput(title: string, chunkText: string) {
  const cleanTitle = title.trim();
  if (!cleanTitle) return chunkText;
  const shortTitle = takeCodePoints(cleanTitle, evidenceTitleLimit).text;
  return `${shortTitle}\n\n${chunkText}`;
}

function encode(vector: number[] | undefined) {
  if (!vector || vector.length !== dimensions)
    throw new VectorError('VECTOR_UNAVAILABLE');
  const bytes = Buffer.alloc(dimensions * 4);
  vector.forEach((v, i) => {
    bytes.writeFloatLE(v, i * 4);
  });
  return bytes;
}

function requestSignal(client?: AbortSignal) {
  const timeout = AbortSignal.timeout(45_000);
  return client ? AbortSignal.any([client, timeout]) : timeout;
}
function active(signal: AbortSignal) {
  if (signal.aborted) throw new VectorError('VECTOR_UNAVAILABLE');
}
async function requireProPlus(tx: SqliteTransaction, userId: string) {
  if (!(await walletEligibility(tx, userId, new Date())))
    throw new VectorError('PRO_PLUS_REQUIRED');
}
async function authorizedOwner(authorization: string, signal: AbortSignal) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    active(signal);
    await requireProPlus(tx, actor.id);
    await consumeMembershipLimit(limiter, actor.id);
    return actor.id;
  });
}
function withVerifiedOwner<T>(
  authorization: string,
  userId: string,
  signal: AbortSignal,
  work: (tx: SqliteTransaction) => Promise<T>,
) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    if (actor.id !== userId) throw new AccessRejected('forbidden');
    active(signal);
    await requireProPlus(tx, userId);
    const result = await work(tx);
    active(signal);
    return result;
  });
}
async function readLibraryForVectorOperation<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof LibraryError)
      throw new AccessRejected(
        error.code === 'UNAUTHORIZED' ? 'unauthorized' : 'forbidden',
      );
    throw new VectorError('VECTOR_UNAVAILABLE');
  }
}
async function assertCurrent(
  tx: SqliteTransaction,
  owner: string,
  sources: ArticleSource[],
) {
  if (!(await sourcesCurrent(tx, owner, sources)))
    throw new VectorError('VECTOR_SOURCE_CHANGED');
}
async function providers(executor: SqliteExecutor) {
  const now = new Date();
  const enabled = await executor
    .select()
    .from(vectorProvider)
    .where(eq(vectorProvider.enabled, true))
    .orderBy(vectorProvider.priority);
  if (!enabled.length) throw new VectorError('VECTOR_NOT_CONFIGURED');
  const available = enabled.filter(
    (row) => !row.paused && (!row.cooldownUntil || row.cooldownUntil <= now),
  );
  if (!available.length) throw new VectorError('VECTOR_UNAVAILABLE');
  return available;
}
async function reserve(
  tx: SqliteTransaction,
  userId: string,
  key: string,
  inputUnits: number,
  category: 'embedding_index' | 'embedding_query',
) {
  let config: ReturnType<typeof walletConfig>;
  try {
    config = walletConfig();
  } catch {
    throw new VectorError('VECTOR_NOT_CONFIGURED');
  }
  try {
    const receipt = await reserveWalletInTransaction(
      tx,
      {
        userId,
        idempotencyKey: key,
        inputUnits,
        outputLimitUnits: 0,
        category,
      },
      new Date(),
      config,
    );
    if (receipt.replayed) throw new VectorError('VECTOR_REQUEST_CONFLICT');
  } catch (error) {
    if (error instanceof WalletServiceError) {
      if (error.code === 'INSUFFICIENT_BALANCE')
        throw new VectorError('AI_POINTS_INSUFFICIENT');
      if (error.code === 'IDEMPOTENCY_CONFLICT')
        throw new VectorError('VECTOR_REQUEST_CONFLICT');
      if (error.code === 'PRO_PLUS_REQUIRED')
        throw new VectorError('PRO_PLUS_REQUIRED');
      if (error.code === 'AI_NOT_CONFIGURED')
        throw new VectorError('VECTOR_NOT_CONFIGURED');
    }
    throw error;
  }
}
function finish(
  tx: SqliteTransaction,
  userId: string,
  key: string,
  outcome: 'settle' | 'release',
  actualInputUnits?: number,
) {
  return finishWalletRequestInTransaction(
    tx,
    userId,
    key,
    outcome,
    0,
    new Date(),
    actualInputUnits,
  );
}

async function pruneDeleted(tx: SqliteTransaction, userId: string) {
  // 永远用提交时的账号库判断存活，单篇查询和分页候选都不是完整清单。
  const stale = await tx.all<{
    id: string;
  }>(sql`select i.document_id id from ai_vector_index i where i.user_id=${userId}
    and not exists(select 1 from browser_article a where a.owner_id=i.user_id and a.id=i.document_id and a.data is not null) limit 16`);
  if (!stale.length) return;
  const ids = stale.map((row) => row.id);
  await tx
    .delete(vectorDocument)
    .where(
      and(
        eq(vectorDocument.userId, userId),
        inArray(vectorDocument.documentId, ids),
      ),
    );
  await tx
    .delete(aiVectorIndex)
    .where(
      and(
        eq(aiVectorIndex.userId, userId),
        inArray(aiVectorIndex.documentId, ids),
      ),
    );
}

export async function indexLibraryArticle(
  authorization: string,
  articleId: string,
  client?: AbortSignal,
) {
  const signal = requestSignal(client);
  const userId = await authorizedOwner(authorization, signal);
  if (!acquireDocLock(userId, articleId))
    throw new VectorError('VECTOR_DOCUMENT_BUSY');
  const start = performance.now();
  const key = `vector:index:${randomUUID()}`;
  let reserved = false;
  let acceptedUnits = 0;
  try {
    const snapshot = await readLibraryForVectorOperation(() =>
      readArticleSnapshot(authorization, { signal, articleId }),
    );
    const source = snapshot.articles.find(({ id }) => id === articleId);
    if (!source) {
      await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        if ((userUpdatingCount.get(userId) ?? 0) === 1)
          await pruneDeleted(tx, userId);
      });
      throw new VectorError('VECTOR_ARTICLE_NOT_FOUND');
    }
    const fingerprint = sourceFingerprint(source);
    const current = await withVerifiedOwner(
      authorization,
      userId,
      signal,
      async (tx) => {
        const [row] = await tx
          .select()
          .from(aiVectorIndex)
          .where(indexScope(userId, articleId));
        await assertCurrent(tx, userId, [source]);
        return row?.state === 'ready' &&
          row.indexVersion === indexVersion &&
          row.sourceVersion === fingerprint
          ? row
          : undefined;
      },
    );
    const result = { model: modelName, dimensions };
    if (current) {
      return { ...result, indexed: current.chunkCount, chargedUnits: 0 };
    }
    const bodies = await readLibraryForVectorOperation(() =>
      readArticleBodies(authorization, [source], {
        signal,
      }),
    );
    const body = bodies.get(source.bodyKey);
    if (body === undefined) throw new VectorError('VECTOR_UNAVAILABLE');
    const chunks = chunksFor(body);
    const embeddings: Buffer[] = new Array<Buffer>(chunks.length);
    // 仅按分块正文计费，标题上下文不重复扣点。
    const chargedUnits = chunks.reduce(
      (total, { text }) => total + countAiCharacters(text),
      0,
    );
    if (chargedUnits) {
      const available = await withVerifiedOwner(
        authorization,
        userId,
        signal,
        async (tx) => {
          const rows = await providers(tx);
          await assertCurrent(tx, userId, [source]);
          await reserve(tx, userId, key, chargedUnits, 'embedding_index');
          return rows;
        },
      );
      reserved = true;
      const batches: {
        start: number;
        inputs: string[];
        units: number;
      }[] = [];
      for (let i = 0; i < chunks.length; i += embedBatch) {
        const slice = chunks.slice(i, i + embedBatch);
        batches.push({
          start: i,
          inputs: slice.map(({ text }) => embeddingInput(source.title, text)),
          units: slice.reduce(
            (total, { text }) => total + countAiCharacters(text),
            0,
          ),
        });
      }
      const batchAbort = new AbortController();
      const batchSignal = AbortSignal.any([signal, batchAbort.signal]);
      const workerCount = Math.min(embedConcurrency, batches.length);
      let cursor = 0;
      const workerResults = await Promise.allSettled(
        Array.from({ length: workerCount }, async () => {
          while (cursor < batches.length) {
            if (batchSignal.aborted) break;
            const batch = batches[cursor++];
            if (!batch) break;
            active(signal);
            let batchAccepted = false;
            try {
              const vectors = await embed(
                available,
                batch.inputs,
                batchSignal,
                () => {
                  if (batchAccepted) return;
                  batchAccepted = true;
                  acceptedUnits += batch.units;
                },
              );
              for (let j = 0; j < vectors.length; j++) {
                embeddings[batch.start + j] = encode(vectors[j]);
              }
            } catch (error) {
              batchAbort.abort(error);
              throw error;
            }
          }
        }),
      );
      const failed = workerResults.find(
        (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
      );
      if (failed) throw failed.reason;
      active(signal);
    }
    await withVerifiedOwner(authorization, userId, signal, async (tx) => {
      await assertCurrent(tx, userId, [source]);
      await tx.delete(vectorDocument).where(documentScope(userId, articleId));
      for (let i = 0; i < chunks.length; i += embedBatch) {
        await tx.insert(vectorDocument).values(
          chunks.slice(i, i + embedBatch).map(({ id }, offset) => {
            const embedding = embeddings[i + offset];
            if (!embedding) throw new VectorError('VECTOR_UNAVAILABLE');
            return { userId, documentId: articleId, chunkId: id, embedding };
          }),
        );
      }
      const state = {
        sourceVersion: fingerprint,
        indexVersion,
        chunkCount: chunks.length,
        state: 'ready' as const,
        updatedAt: new Date(),
      };
      await tx
        .insert(aiVectorIndex)
        .values({ userId, documentId: articleId, ...state })
        .onConflictDoUpdate({
          target: [aiVectorIndex.userId, aiVectorIndex.documentId],
          set: state,
        });
      if (reserved) await finish(tx, userId, key, 'settle');
    });
    reserved = false;
    counts.vectorChunks += chunks.length;
    return { ...result, indexed: chunks.length, chargedUnits };
  } finally {
    try {
      if (reserved) {
        const charge =
          client?.aborted &&
          signal.reason === client.reason &&
          acceptedUnits > 0;
        await db
          .transaction((tx) =>
            charge
              ? finish(tx, userId, key, 'settle', acceptedUnits)
              : finish(tx, userId, key, 'release'),
          )
          .catch(() => {
            counts.settlementErrors++;
          });
      }
    } finally {
      releaseDocLock(userId, articleId);
      durations.vectorIndex.record(start);
    }
  }
}

export function removeDocument(authorization: string, documentId: string) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    if (updatingDocs.has(docLockKey(actor.id, documentId)))
      throw new VectorError('VECTOR_DOCUMENT_BUSY');
    const deleted = await tx
      .delete(vectorDocument)
      .where(documentScope(actor.id, documentId))
      .returning({ id: vectorDocument.id });
    await tx.delete(aiVectorIndex).where(indexScope(actor.id, documentId));
    return { deleted: deleted.length };
  });
}

type Evidence = {
  articleId: string;
  chunkId: string;
  title: string;
  text: string;
  score: number;
};
type SearchInput = {
  query: string;
  articleId?: string | undefined;
  limit?: number | undefined;
  requestId?: string;
  billing?: 'retrieval' | 'generation';
  verifiedUserId?: string;
  onQueryAccepted?: () => void;
  onSources?: (sources: ArticleSource[]) => void;
};

/** generation 仅供已预留生成用量的服务端调用，检索不得重复扣同一次 query。 */
export async function retrieveLibraryEvidence(
  authorization: string,
  input: SearchInput,
  client?: AbortSignal,
): Promise<{ evidence: Evidence[]; chargedUnits: number }> {
  const maxItems = input.limit ?? maxEvidenceItems;
  const start = performance.now();
  if (
    !queryText.safeParse(input.query).success ||
    !Number.isInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > maxEvidenceItems
  )
    throw new VectorError('INVALID_REQUEST');
  const signal = requestSignal(client);
  const userId =
    input.verifiedUserId ?? (await authorizedOwner(authorization, signal));
  const sources = new Map<
    string,
    { source: ArticleSource; fingerprint: string }
  >();
  let hasStale = false;
  // 仅投影已建索引的文章；每批最多 256 个 ID，查询时不占写队列。
  await readLibraryForVectorOperation(() =>
    withSyncReader(authorization, async (tx, owner) => {
      if (owner !== userId) throw new LibraryError('FORBIDDEN');
      let after = '';
      for (;;) {
        active(signal);
        const rows = await tx
          .select({
            id: aiVectorIndex.documentId,
            version: aiVectorIndex.sourceVersion,
          })
          .from(aiVectorIndex)
          .where(
            and(
              eq(aiVectorIndex.userId, owner),
              eq(aiVectorIndex.state, 'ready'),
              eq(aiVectorIndex.indexVersion, indexVersion),
              gt(aiVectorIndex.chunkCount, 0),
              input.articleId === undefined
                ? gt(aiVectorIndex.documentId, after)
                : eq(aiVectorIndex.documentId, input.articleId),
            ),
          )
          .orderBy(aiVectorIndex.documentId)
          .limit(256);
        if (!rows.length) break;
        const versions = new Map(rows.map((r) => [r.id, r.version]));
        const batch = await sourcesInSnapshot(tx, owner, [...versions.keys()]);
        if (batch.length !== rows.length) hasStale = true;
        for (const source of batch) {
          const fingerprint = sourceFingerprint(source);
          if (versions.get(source.id) === fingerprint)
            sources.set(source.id, { source, fingerprint });
        }
        if (rows.length < 256 || input.articleId !== undefined) break;
        after = rows[rows.length - 1]?.id ?? '';
      }
    }),
  );
  const chargedUnits =
    input.billing === 'generation' ? 0 : countAiCharacters(input.query);
  const key = `vector:query:${input.requestId ?? randomUUID()}`;
  const prepared = !sources.size
    ? undefined
    : chargedUnits
      ? await withVerifiedOwner(authorization, userId, signal, async (tx) => {
          const available = await providers(tx);
          await reserve(tx, userId, key, chargedUnits, 'embedding_query');
          return available;
        })
      : await readDatabase(db, providers);
  let reserved = Boolean(prepared && chargedUnits);
  let accepted = false;
  try {
    const evidence: Evidence[] = [];
    const used = new Map<string, ArticleSource>();
    if (prepared) {
      const vector = (
        await embed(
          prepared,
          [
            `Instruct: Given a search query, retrieve relevant passages from the user's reading library\nQuery:${input.query}`,
          ],
          signal,
          () => {
            accepted = true;
            input.onQueryAccepted?.();
          },
        )
      )[0];
      active(signal);
      const score = sql<number>`1 - vector_distance_cos(${vectorDocument.embedding}, ${encode(vector)})`;
      // 重型向量相似度全表扫描走 WAL 只读通道，避免阻塞单并发写队列。
      const matches = await readDatabase(db, (ro) =>
        ro
          .select({
            articleId: vectorDocument.documentId,
            chunkId: vectorDocument.chunkId,
            fingerprint: aiVectorIndex.sourceVersion,
            score,
          })
          .from(vectorDocument)
          .innerJoin(
            aiVectorIndex,
            and(
              eq(aiVectorIndex.userId, vectorDocument.userId),
              eq(aiVectorIndex.documentId, vectorDocument.documentId),
              eq(aiVectorIndex.state, 'ready'),
              eq(aiVectorIndex.indexVersion, indexVersion),
            ),
          )
          .where(
            and(
              eq(vectorDocument.userId, userId),
              sql`${vectorDocument.documentId} in (select value from json_each(${JSON.stringify([...sources.keys()])}))`,
            ),
          )
          .orderBy(
            desc(score),
            vectorDocument.documentId,
            vectorDocument.chunkId,
          )
          .limit(maxItems * 3),
      );
      const selected = new Map<string, ArticleSource>();
      for (const { articleId, fingerprint } of matches) {
        const entry = sources.get(articleId);
        if (
          entry?.fingerprint === fingerprint &&
          selected.size < maxEvidenceItems
        )
          selected.set(articleId, entry.source);
      }
      if (!selected.size) throw new VectorError('VECTOR_SOURCE_CHANGED');
      if (selected.size) {
        await withSyncReader(authorization, (tx, owner) =>
          assertCurrent(tx, owner, [...selected.values()]),
        );
        const bodies = await readLibraryForVectorOperation(() =>
          readArticleBodies(authorization, [...selected.values()], {
            signal,
          }),
        );
        const parts = new Map<string, Map<string, string>>();
        const seen = new Set<string>();
        let remaining = libraryEvidenceBudget;
        for (const { articleId, chunkId, fingerprint, score } of matches) {
          const source = selected.get(articleId);
          if (
            !source ||
            sources.get(articleId)?.fingerprint !== fingerprint ||
            !Number.isFinite(score)
          )
            continue;
          let chunks = parts.get(source.bodyKey);
          if (!chunks) {
            const body = bodies.get(source.bodyKey);
            if (body === undefined) throw new VectorError('VECTOR_UNAVAILABLE');
            chunks = new Map(chunksFor(body).map(({ id, text }) => [id, text]));
            parts.set(source.bodyKey, chunks);
          }
          const text = chunks.get(chunkId);
          if (!text || seen.has(text)) continue;
          seen.add(text);
          const title = takeCodePoints(source.title, evidenceTitleLimit);
          if (remaining <= title.count) break;
          const passage = takeCodePoints(text, remaining - title.count);
          used.set(articleId, source);
          evidence.push({
            articleId,
            chunkId,
            title: title.text,
            text: passage.text,
            score,
          });
          remaining -= title.count + passage.count;
          if (evidence.length >= maxItems || remaining <= 0) break;
        }
      }
    }
    const shouldPrune = hasStale && !hasActiveUserUpdates(userId);
    if (reserved || shouldPrune || !input.verifiedUserId || used.size) {
      await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        await assertCurrent(tx, userId, [...used.values()]);
        if (shouldPrune && !hasActiveUserUpdates(userId))
          await pruneDeleted(tx, userId);
        if (reserved) await finish(tx, userId, key, 'settle');
      });
    }
    reserved = false;
    input.onSources?.([...used.values()]);
    return { evidence, chargedUnits: prepared ? chargedUnits : 0 };
  } finally {
    durations.vectorQuery.record(start);
    if (reserved) {
      const charge =
        client?.aborted && signal.reason === client.reason && accepted;
      await db
        .transaction((tx) =>
          finish(tx, userId, key, charge ? 'settle' : 'release'),
        )
        .catch(() => {
          counts.settlementErrors++;
        });
    }
  }
}
