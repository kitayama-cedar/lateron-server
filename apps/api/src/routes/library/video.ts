import { z } from 'zod';

export const videoMetadataSchema = z.object({
  version: z.literal(1),
  platform: z.enum(['youtube', 'bilibili']),
  sourceUrl: z.string().max(32768),
  durationMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  identity: z.object({
    videoId: z.string().max(200).optional(),
    bvid: z.string().max(200).optional(),
    cid: z.string().max(200).optional(),
    part: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    episodeId: z.string().max(200).optional(),
    seasonId: z.string().max(200).optional(),
    playlistId: z.string().max(200).optional(),
  }),
  chapters: z.array(z.object({
    startMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    title: z.string().min(1).max(1000),
  })).max(1000),
});

/** Same single-episode identity as the extension, excluding timestamps/tracking. */
export function normalizedVideoUrl(input: string): string | undefined {
  let url: URL;
  try { url = new URL(input); } catch { return; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
  if (url.hostname === 'youtu.be' || /^(?:[\w-]+\.)*youtube\.com$/.test(url.hostname)) {
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.pathname === '/watch'
      ? url.searchParams.get('v') : url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)\/?$/)?.[1];
    const list = url.searchParams.get('list');
    if (!id && url.pathname === '/playlist' && list && /^[\w-]+$/.test(list)) return 'https://www.youtube.com/playlist?list=' + list;
    if (id && /^[\w-]+$/.test(id)) return 'https://www.youtube.com/watch?v=' + id;
  }
  if (!/^(?:www\.|m\.)?bilibili\.com$/.test(url.hostname)) return;
  const match = url.pathname.match(/^\/(video\/(?:BV[\da-z]+|av\d+|\d+)|bangumi\/(?:play\/(?:ep|ss)|media\/md)\d+)\/?$/i);
  if (!match) return;
  const part = Number(url.searchParams.get('p'));
  return 'https://www.bilibili.com/' + match[1] +
    (match[1]!.startsWith('video/') && Number.isSafeInteger(part) && part > 1 ? '?p=' + part : '');
}
