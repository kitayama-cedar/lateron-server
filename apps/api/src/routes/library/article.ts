import { v5 } from 'uuid';
import { z } from 'zod';
import { LibraryError } from './errors';
import { normalizedVideoUrl, videoMetadataSchema } from './video';
import type {
  LibraryOperation,
  SyncAnnotationDto,
  SyncArticleDto,
} from './sync-model';

type SaveOperation = Extract<LibraryOperation, { type: 'save' }>;
type AnnotationOperation = Extract<LibraryOperation, { quote: string }>;
export interface StoredLibraryArticle extends SyncArticleDto {
  times: Record<string, number>;
}

const subtitleTrack = z.object({
  id: z.string(),
  language: z.string(),
  name: z.string(),
  isAutomatic: z.boolean(),
});
const format = z.object({
  kind: z.enum(['video', 'audio', 'image', 'livePhoto', 'unknown']),
  streamType: z.enum(['muxed', 'videoOnly', 'audioOnly']).optional(),
});
const subtitleBody = z.object({
  sourceUrl: z.string(),
  platform: z.string(),
  usedBrowser: z.boolean(),
  track: subtitleTrack,
  cues: z.array(
    z.object({ start: z.number(), duration: z.number(), text: z.string() }),
  ),
});
const savedResult = z.object({
  sourceUrl: z.string(),
  platform: z.string().min(1),
  title: z.string(),
  content: z.string(),
  type: z.enum([
    'richtext',
    'video',
    'image',
    'music',
    'multimedia',
    'unknown',
  ]),
  usedBrowser: z.boolean(),
  media: z.array(format.extend({ url: z.string().min(1) })),
  formatsWithoutUrl: z
    .array(format.extend({ url: z.never().optional() }))
    .optional(),
  subtitles: z.array(subtitleTrack).optional(),
  subtitleResult: subtitleBody.nullable(),
  video: videoMetadataSchema.optional(),
});

export function saveArticle(
  op: SaveOperation,
  old?: StoredLibraryArticle,
): StoredLibraryArticle {
  const url = URL.parse(op.url);
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    op.entry !== v5(JSON.stringify(['folinel.entry.v1', op.url]), v5.URL)
  )
    throw new LibraryError('INVALID_REQUEST');
  try {
    const metadata = savedResult.parse(JSON.parse(op.resultJson));
    const source = URL.parse(metadata.sourceUrl);
    const subtitle = metadata.subtitleResult;
    if (
      !source ||
      !['https:', 'http:'].includes(source.protocol) ||
      source.username ||
      source.password ||
      (metadata.video && (metadata.video.sourceUrl !== normalizedVideoUrl(op.url) ||
        metadata.video.platform !== metadata.platform || metadata.type !== 'video')) ||
      (subtitle &&
        (subtitle.sourceUrl !== metadata.sourceUrl ||
          subtitle.platform !== metadata.platform))
    )
      throw new LibraryError('INVALID_REQUEST');
  } catch {
    throw new LibraryError('INVALID_REQUEST');
  }
  const seconds = Math.floor(op.time / 1e6);
  return {
    ...old,
    entry: {
      saved_at: seconds,
      is_read: 0,
      is_archived: 0,
      is_starred: 0,
      ...old?.entry,
      id: op.entry,
      canonical_url: op.url,
      title: op.title,
      author: op.author,
      summary: op.summary,
      cover_url: op.cover ?? null,
      kind: op.kind,
      body_revision: op.revision,
      updated_at: seconds,
    },
    content: {
      entry_id: op.entry,
      body_key: op.key,
      result_json: op.resultJson,
    },
    marks: old?.marks ?? [],
    times: old?.times ?? {},
  };
}

// 保存时刻随离线操作上传，不用 HTTP 到达顺序覆盖较新的编辑。
export function newer(
  times: Record<string, number>,
  field: string,
  time: number,
) {
  if ((times[field] ?? 0) >= time) return false;
  times[field] = time;
  return true;
}

export type ReadingState = Pick<StoredLibraryArticle, 'position' | 'times'> & {
  entry: Pick<
    StoredLibraryArticle['entry'],
    'is_read' | 'is_starred' | 'is_archived'
  >;
};
export type ReadingOperation = Extract<
  LibraryOperation,
  { type: 'position' | 'videoPosition' | 'flag' }
>;
export function editReading(article: ReadingState, op: ReadingOperation) {
  const { times } = article;
  switch (op.type) {
    case 'flag':
      if (!newer(times, op.field, op.time)) return false;
      article.entry[op.field] = op.value ? 1 : 0;
      return true;
    case 'videoPosition': {
      if (op.positionMs > op.durationMs) throw new LibraryError('INVALID_REQUEST');
      if (!newer(times, 'position', op.time)) return false;
      article.position = {
        entry_id: op.entry,
        position_json: JSON.stringify({ version: 'lateron.video.position.v1',
          positionMs: op.positionMs, durationMs: op.durationMs }),
        progress: op.positionMs / op.durationMs,
        updated_at: Math.floor(op.time / 1e6),
      };
      return true;
    }
    case 'position': {
      if (!newer(times, 'position', op.time)) return false;
      const { block, text, fraction, progress } = op;
      article.position = {
        entry_id: op.entry,
        position_json: JSON.stringify({
          version: 1,
          block,
          text,
          offset: null,
          fraction,
          viewportOffset: 0,
          progress,
          atEnd: progress === 1,
        }),
        progress,
        updated_at: Math.floor(op.time / 1e6),
      };
      return true;
    }
  }
}

export function editArticle(
  article: StoredLibraryArticle,
  op: Extract<LibraryOperation, { entry: string }>,
) {
  switch (op.type) {
    case 'flag':
    case 'position':
    case 'videoPosition':
      editReading(article, op);
      break;
    case 'note':
      if (newer(article.times, 'note', op.time))
        article.note = {
          entry_id: op.entry,
          body: op.text,
          edited_micros: op.time,
        };
      break;
    case 'sentencePut':
    case 'sentenceDelete':
      editSentence(article, op);
      break;
    case 'videoWordPut':
    case 'videoWordDelete':
      editVideoWord(article, op);
      break;
    case 'qaPut':
    case 'qaDelete':
    case 'conversationDelete':
      editQuestionAnswer(article, op);
      break;
    default:
      if ('quote' in op) editMark(article, op);
  }
}

function editSentence(
  article: StoredLibraryArticle,
  op: Extract<LibraryOperation, { type: 'sentencePut' | 'sentenceDelete' }>,
) {
  if (op.type === 'sentencePut') {
    const url = URL.parse(op.sourceUrl);
    if (
      op.endMs <= op.startMs ||
      url?.protocol !== 'https:' ||
      url.username ||
      url.password
    )
      throw new LibraryError('INVALID_REQUEST');
  }
  if (!newer(article.times, `sentence:${op.id}`, op.time)) return;
  const sentences = article.sentences ?? [];
  const prior = sentences.find(sentence => sentence.id === op.id);
  article.sentences = sentences.filter((sentence) => sentence.id !== op.id);
  if (op.type === 'sentencePut') {
    const { id, startMs, endMs, text, sourceUrl, translation, note } = op;
    article.sentences.push({
      id,
      startMs,
      endMs,
      text,
      sourceUrl,
      translation,
      note,
      ...(op.trackId !== undefined ? { trackId: op.trackId } : prior?.trackId !== undefined ? { trackId: prior.trackId } : {}),
      ...(op.kind !== undefined ? { kind: op.kind } : prior?.kind !== undefined ? { kind: prior.kind } : {}),
      ...(op.onBoard !== undefined ? { onBoard: op.onBoard } : prior?.onBoard !== undefined ? { onBoard: prior.onBoard } : {}),
    });
  }
}

function editVideoWord(
  article: StoredLibraryArticle,
  op: Extract<LibraryOperation, { type: 'videoWordPut' | 'videoWordDelete' }>,
) {
  if (op.type === 'videoWordPut' && (op.anchor.endMs <= op.anchor.startMs ||
    !normalizedVideoUrl(op.sourceUrl) || normalizedVideoUrl(op.sourceUrl) !== normalizedVideoUrl(article.entry.canonical_url))) {
    throw new LibraryError('INVALID_REQUEST');
  }
  if (!newer(article.times, `video-word:${op.id}`, op.time)) return;
  article.videoWords = (article.videoWords ?? []).filter(word => word.id !== op.id);
  if (op.type === 'videoWordPut') {
    const { id, sourceUrl, word, meaning, anchor } = op;
    article.videoWords.push({ id, sourceUrl, word, meaning, anchor,
      ...(op.trackId !== undefined ? { trackId: op.trackId } : {}),
      ...(op.translation !== undefined ? { translation: op.translation } : {}),
      ...(op.onBoard !== undefined ? { onBoard: op.onBoard } : {}),
    });
  }
}

function editMark(article: StoredLibraryArticle, op: AnnotationOperation) {
  const { anchors, entry, quote, time } = op;
  if (anchors.some((a) => a.start >= a.end || a.end > a.text.length))
    throw new LibraryError('INVALID_REQUEST');
  const first = anchors[0];
  const last = anchors.at(-1);
  if (!first || !last) throw new LibraryError('INVALID_REQUEST');
  const id = v5(
    JSON.stringify([
      'folinel.selection.v1',
      entry,
      first.block,
      first.start,
      last.block,
      last.end,
      quote,
    ]),
    v5.URL,
  );
  const mark: SyncAnnotationDto = article.marks.find((m) => m.id === id) ?? {
    id,
    entry_id: entry,
    quote,
    anchors_json: JSON.stringify(anchors),
    body_key: article.content.body_key,
    color: 'purple',
    style: 'underline',
    created_at: Math.floor(time / 1e6),
    has_highlight: 0,
    note: '',
  };
  if ('color' in op && newer(article.times, `line:${id}`, time)) {
    mark.color = op.color;
    if (op.type === 'highlight') mark.style = op.style;
    else if (op.type === 'add') mark.style = 'background';
    mark.has_highlight = 1;
  }
  // 取消划线保留想法，插件的删除操作才同时移除两者。
  if (
    (op.type === 'remove' || op.type === 'unhighlight') &&
    newer(article.times, `line:${id}`, time)
  )
    mark.has_highlight = 0;
  if (
    ('text' in op || op.type === 'remove') &&
    newer(article.times, `thought:${id}`, time)
  )
    mark.note = 'text' in op ? op.text : '';
  if (!mark.has_highlight && !mark.note)
    article.marks = article.marks.filter((m) => m.id !== id);
  else if (!article.marks.includes(mark)) article.marks.push(mark);
}

function editQuestionAnswer(
  article: StoredLibraryArticle,
  op: Extract<LibraryOperation, { conversation: string }>,
) {
  const field = `conversation:${op.conversation}`;
  const rounds = article.qa ?? [];
  if (op.type === 'conversationDelete') {
    if (!newer(article.times, field, op.time)) return;
    article.qa = rounds.filter(
      (round) =>
        round.conversation_id !== op.conversation ||
        round.edited_micros > op.time,
    );
    return;
  }
  if ((article.times[field] ?? 0) >= op.time) return;
  if (!newer(article.times, `qa:${op.conversation}:${op.round}`, op.time))
    return;
  article.qa = rounds.filter(
    (round) =>
      round.conversation_id !== op.conversation || round.id !== op.round,
  );
  if (op.type === 'qaPut')
    article.qa.push({
      id: op.round,
      conversation_id: op.conversation,
      body_key: op.bodyKey,
      question: op.question,
      answer: op.answer,
      sources: op.sources,
      edited_micros: op.time,
    });
  if (article.qa.length > 100) throw new LibraryError('SYNC_TOO_LARGE');
}
