import { t, type UnwrapSchema } from 'elysia';

export const bodyKeySchema = t.String({ pattern: '^p1:[a-f0-9]{64}$' });
export const libraryEntityIdSchema = t.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9_-]+$',
});
const libraryTextSchema = t.String({ maxLength: 1_000_000 });
const collectionNameSchema = t.String({
  minLength: 1,
  maxLength: 512,
  pattern: '\\S',
});
const unitIntervalSchema = t.Number({ minimum: 0, maximum: 1 });
const blockOffsetSchema = t.Integer({ minimum: 0, maximum: 10_000_000 });
const editedMicrosSchema = t.Integer({
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  description: '设备保存编辑的 Unix 时间，单位为微秒；补传和重试不改变此值。',
});
const unixSecondsSchema = t.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
  description: 'Unix 时间，单位为秒。',
});
const numericFlagSchema = t.UnionEnum([0, 1]);
const annotationColorSchema = t.UnionEnum([
  'purple',
  'pink',
  'blue',
  'green',
  'yellow',
]);
const annotationStyleSchema = t.UnionEnum(['background', 'underline', 'wavy']);
const textBlockAnchorSchema = t.Object({
  block: blockOffsetSchema,
  text: libraryTextSchema,
  start: blockOffsetSchema,
  end: blockOffsetSchema,
});
const millisecondsSchema = t.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});
const sentenceFields = {
  id: t.String({ format: 'uuid' }),
  startMs: millisecondsSchema,
  endMs: millisecondsSchema,
  text: t.String({ minLength: 1, maxLength: 1_000_000, pattern: '\\S' }),
  sourceUrl: t.String({
    format: 'uri',
    pattern: '^https://',
    maxLength: 32768,
  }),
  translation: libraryTextSchema,
  note: libraryTextSchema,
  trackId: t.Optional(t.String({ maxLength: 256 })),
  kind: t.Optional(t.UnionEnum(['quote', 'note'])),
  onBoard: t.Optional(t.Boolean()),
};
const videoWordFields = {
  id: t.String({ format: 'uuid' }),
  sourceUrl: sentenceFields.sourceUrl,
  trackId: t.Optional(t.String({ maxLength: 256 })),
  word: t.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  meaning: t.String({ maxLength: 2000 }),
  translation: t.Optional(t.String({ maxLength: 12000 })),
  onBoard: t.Optional(t.Boolean()),
  anchor: t.Object({
    startMs: millisecondsSchema,
    endMs: millisecondsSchema,
    text: t.String({ minLength: 1, maxLength: 12000, pattern: '\\S' }),
  }, { additionalProperties: false }),
};
const qaSourceSchema = t.Object({ quote: t.String({ maxLength: 4000 }) });
const operationFields = { time: editedMicrosSchema };
const articleOperationFields = {
  ...operationFields,
  entry: libraryEntityIdSchema,
};
const annotationOperationFields = {
  ...articleOperationFields,
  quote: t.String({ minLength: 1, maxLength: 500_000 }),
  anchors: t.Array(textBlockAnchorSchema, { minItems: 1, maxItems: 4096 }),
};

export const libraryOperationSchema = t.Union([
  t.Object({
    ...operationFields,
    type: t.UnionEnum([
      'folderCreate',
      'folderUpdate',
      'tagCreate',
      'tagUpdate',
    ]),
    id: libraryEntityIdSchema,
    name: collectionNameSchema,
    parentId: t.Optional(t.Nullable(libraryEntityIdSchema)),
  }),
  t.Object({
    ...operationFields,
    type: t.UnionEnum(['folderDelete', 'tagDelete']),
    id: libraryEntityIdSchema,
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('save'),
    url: t.String({ maxLength: 32768 }),
    title: libraryTextSchema,
    author: libraryTextSchema,
    summary: libraryTextSchema,
    cover: t.Optional(t.Nullable(libraryTextSchema)),
    kind: collectionNameSchema,
    revision: libraryEntityIdSchema,
    key: bodyKeySchema,
    resultJson: t.String({ maxLength: 4_194_304 }),
    refresh: t.Boolean(),
  }),
  t.Object({ ...articleOperationFields, type: t.Literal('delete') }),
  t.Object({
    ...articleOperationFields,
    type: t.UnionEnum(['restore', 'purge']),
    deletion: editedMicrosSchema,
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('folder'),
    folder: t.Nullable(libraryEntityIdSchema),
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('tag'),
    tag: libraryEntityIdSchema,
    enabled: t.Boolean(),
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('flag'),
    field: t.UnionEnum(['is_read', 'is_starred', 'is_archived']),
    value: t.Boolean(),
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('position'),
    block: blockOffsetSchema,
    text: libraryTextSchema,
    fraction: unitIntervalSchema,
    progress: unitIntervalSchema,
  }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('note'),
    text: libraryTextSchema,
  }),
  t.Object({
    ...annotationOperationFields,
    type: t.Literal('highlight'),
    color: annotationColorSchema,
    style: annotationStyleSchema,
  }),
  t.Object({
    ...annotationOperationFields,
    type: t.UnionEnum(['add', 'color']),
    color: annotationColorSchema,
  }),
  t.Object({
    ...annotationOperationFields,
    type: t.UnionEnum(['remove', 'unhighlight']),
  }),
  t.Object({
    ...annotationOperationFields,
    type: t.UnionEnum(['thought', 'writeThought']),
    text: libraryTextSchema,
  }),
  t.Object(
    {
      ...articleOperationFields,
      type: t.Literal('sentencePut'),
      ...sentenceFields,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...articleOperationFields,
      type: t.Literal('sentenceDelete'),
      id: sentenceFields.id,
    },
    { additionalProperties: false },
  ),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('videoWordPut'),
    ...videoWordFields,
  }, { additionalProperties: false }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('videoWordDelete'),
    id: videoWordFields.id,
  }, { additionalProperties: false }),
  t.Object({
    ...articleOperationFields,
    type: t.Literal('videoPosition'),
    positionMs: millisecondsSchema,
    durationMs: t.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  }, { additionalProperties: false }),
  // 仅同步已完成的一问一答；流式草稿和服务凭据没有对应字段。
  t.Object(
    {
      ...articleOperationFields,
      type: t.Literal('qaPut'),
      conversation: libraryEntityIdSchema,
      round: libraryEntityIdSchema,
      bodyKey: bodyKeySchema,
      question: t.String({ minLength: 1, maxLength: 20000, pattern: '\\S' }),
      answer: t.String({ minLength: 1, maxLength: 128000, pattern: '\\S' }),
      sources: t.Array(qaSourceSchema, { maxItems: 8 }),
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...articleOperationFields,
      type: t.Literal('qaDelete'),
      conversation: libraryEntityIdSchema,
      round: libraryEntityIdSchema,
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...articleOperationFields,
      type: t.Literal('conversationDelete'),
      conversation: libraryEntityIdSchema,
    },
    { additionalProperties: false },
  ),
]);
export const libraryExchangeRequestSchema = t.Union([
  t.Object(
    { operation: libraryOperationSchema },
    { additionalProperties: false },
  ),
  t.Object(
    {
      reader: t.Literal(true),
      version: t.Optional(t.String({ maxLength: 128 })),
    },
    { additionalProperties: false },
  ),
]);
export type LibraryOperation = UnwrapSchema<typeof libraryOperationSchema>;
export type LibraryExchangeRequest = UnwrapSchema<
  typeof libraryExchangeRequestSchema
>;

// 传输 DTO 保留 snake_case、数字状态及原时间单位，不包含存储冲突时钟 times。
export const syncEntrySchema = t.Object({
  id: libraryEntityIdSchema,
  canonical_url: t.String(),
  title: t.String(),
  author: t.String(),
  summary: t.String(),
  cover_url: t.Nullable(t.String()),
  kind: t.String(),
  body_revision: libraryEntityIdSchema,
  saved_at: unixSecondsSchema,
  updated_at: unixSecondsSchema,
  is_read: numericFlagSchema,
  is_archived: numericFlagSchema,
  is_starred: numericFlagSchema,
});
export const syncContentSchema = t.Object({
  entry_id: libraryEntityIdSchema,
  body_key: bodyKeySchema,
  result_json: t.String({
    description:
      '统一 ParseResult JSON，包含 subtitleResult（已获取的字幕正文或 null）。',
  }),
});
export const syncAnnotationSchema = t.Object({
  id: libraryEntityIdSchema,
  entry_id: libraryEntityIdSchema,
  quote: t.String(),
  anchors_json: t.String({ description: '正文选区锚点的 JSON 字符串。' }),
  body_key: bodyKeySchema,
  color: annotationColorSchema,
  style: annotationStyleSchema,
  created_at: unixSecondsSchema,
  has_highlight: numericFlagSchema,
  note: t.String(),
});
export const syncQaRoundSchema = t.Object({
  id: libraryEntityIdSchema,
  conversation_id: libraryEntityIdSchema,
  body_key: bodyKeySchema,
  question: t.String(),
  answer: t.String(),
  sources: t.Array(qaSourceSchema),
  edited_micros: editedMicrosSchema,
});
export const syncNoteSchema = t.Object({
  entry_id: libraryEntityIdSchema,
  body: t.String(),
  edited_micros: editedMicrosSchema,
});
export const syncPositionSchema = t.Object({
  entry_id: libraryEntityIdSchema,
  position_json: t.String({
    description: '阅读位置 JSON 字符串，保留锚点与视口信息。',
  }),
  progress: unitIntervalSchema,
  updated_at: unixSecondsSchema,
});
export const syncArticleSchema = t.Object({
  entry: syncEntrySchema,
  content: syncContentSchema,
  marks: t.Array(syncAnnotationSchema),
  sentences: t.Optional(t.Array(t.Object(sentenceFields))),
  videoWords: t.Optional(t.Array(t.Object(videoWordFields))),
  qa: t.Optional(t.Array(syncQaRoundSchema)),
  note: t.Optional(syncNoteSchema),
  position: t.Optional(syncPositionSchema),
});
const collectionFields = {
  id: libraryEntityIdSchema,
  name: t.String(),
  created_at: unixSecondsSchema,
  parent_id: t.Optional(t.Nullable(libraryEntityIdSchema)),
};
export const syncFolderSchema = t.Object(collectionFields);
export const syncTagSchema = t.Object(collectionFields);
export const syncEntryFolderSchema = t.Object({
  entry_id: libraryEntityIdSchema,
  folder_id: libraryEntityIdSchema,
});
export const syncEntryTagSchema = t.Object({
  entry_id: libraryEntityIdSchema,
  tag_id: libraryEntityIdSchema,
});
export const syncCollectionsSchema = t.Object({
  folders: t.Array(syncFolderSchema),
  tags: t.Array(syncTagSchema),
  entry_folders: t.Array(syncEntryFolderSchema),
  entry_tags: t.Array(syncEntryTagSchema),
});
export const libraryVersionUnchangedSchema = t.Object({ version: t.String() });
export const libraryFullSnapshotSchema = t.Object({
  version: t.String(),
  articles: t.Array(syncArticleSchema),
  ...syncCollectionsSchema.properties,
});
export const libraryMutationAckSchema = t.Object({ changed: t.Boolean() });
export const libraryExchangeResponseSchema = t.Union([
  libraryFullSnapshotSchema,
  libraryVersionUnchangedSchema,
  libraryMutationAckSchema,
]);
export type SyncEntryDto = UnwrapSchema<typeof syncEntrySchema>;
export type SyncContentDto = UnwrapSchema<typeof syncContentSchema>;
export type SyncAnnotationDto = UnwrapSchema<typeof syncAnnotationSchema>;
export type SyncQaRoundDto = UnwrapSchema<typeof syncQaRoundSchema>;
export type SyncNoteDto = UnwrapSchema<typeof syncNoteSchema>;
export type SyncPositionDto = UnwrapSchema<typeof syncPositionSchema>;
export type SyncArticleDto = UnwrapSchema<typeof syncArticleSchema>;
export type SyncFolderDto = UnwrapSchema<typeof syncFolderSchema>;
export type SyncTagDto = UnwrapSchema<typeof syncTagSchema>;
export type SyncEntryFolderDto = UnwrapSchema<typeof syncEntryFolderSchema>;
export type SyncEntryTagDto = UnwrapSchema<typeof syncEntryTagSchema>;
export type SyncCollectionsDto = UnwrapSchema<typeof syncCollectionsSchema>;
export type LibraryVersionUnchanged = UnwrapSchema<
  typeof libraryVersionUnchangedSchema
>;
export type LibraryFullSnapshot = UnwrapSchema<
  typeof libraryFullSnapshotSchema
>;
export type LibraryMutationAck = UnwrapSchema<typeof libraryMutationAckSchema>;
export type LibraryExchangeResponse = UnwrapSchema<
  typeof libraryExchangeResponseSchema
>;
