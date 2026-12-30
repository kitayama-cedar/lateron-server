const chunkSize = 1500;
const chunkOverlap = 200;

function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function takeCodePoints(text: string, limit: number) {
  if (limit <= 0) return { text: '', count: 0 };
  let count = 0;
  let i = 0;
  while (i < text.length && count < limit) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    i++;
    count++;
  }
  return { text: text.slice(0, i), count };
}

function tailCodePoints(text: string, max: number): string {
  if (max <= 0 || !text) return '';
  let count = 0;
  let i = text.length;
  while (i > 0 && count < max) {
    i--;
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) i--;
    }
    count++;
  }
  let tail = text.slice(i);
  // 尽量在重叠区前 40% 内对齐到段落/句末/空白边界，避免从半词或半句开始。
  const snapLimit = Math.floor(tail.length * 0.4);
  const boundary = tail
    .slice(0, snapLimit)
    .search(/(?:[。！？!?\n]|(?:\.\s))\s*/u);
  if (boundary >= 0) {
    const match = tail
      .slice(boundary)
      .match(/^(?:[。！？!?\n]|(?:\.\s))\s*/u)?.[0];
    if (match && boundary + match.length < tail.length)
      tail = tail.slice(boundary + match.length);
  }
  return tail.trim();
}

function splitMarkdownBlocks(body: string): string[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let buffer: string[] = [];
  let inFence = false;
  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) blocks.push(text);
    buffer = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```|^~~~/.test(trimmed)) {
      if (!inFence && buffer.length) flush();
      inFence = !inFence;
      buffer.push(line);
      if (!inFence) flush();
      continue;
    }
    if (inFence) {
      buffer.push(line);
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      flush();
      blocks.push(trimmed);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return blocks;
}

function splitOversizedBlock(block: string, maxLen: number): string[] {
  if (codePointLength(block) <= maxLen) return [block];
  // 先按句子边界切分，再按字符边界兜底，始终不拆分代理对。
  const sentences = block
    .split(/(?<=[。！？!?]|\.\s+|\n)/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const parts: string[] = [];
  let current = '';
  let currentLen = 0;
  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    current = '';
    currentLen = 0;
  };
  for (const sentence of sentences) {
    const len = codePointLength(sentence);
    if (len > maxLen) {
      pushCurrent();
      let rest = sentence;
      while (rest.length > 0) {
        const slice = takeCodePoints(rest, maxLen);
        const trimmed = slice.text.trim();
        if (trimmed) parts.push(trimmed);
        rest = rest.slice(slice.text.length);
      }
      continue;
    }
    const joiner = current ? (/\s$/.test(current) ? '' : ' ') : '';
    if (current && currentLen + joiner.length + len > maxLen) {
      pushCurrent();
    }
    currentLen = (current ? currentLen + joiner.length : 0) + len;
    current = current ? `${current}${joiner}${sentence}` : sentence;
  }
  pushCurrent();
  return parts;
}

export function chunksFor(body: string) {
  const rawBlocks = splitMarkdownBlocks(body);
  if (!rawBlocks.length) return [];
  // 将 Markdown 标题尽量与其紧邻的下一段合并，避免孤立标题成为独立分块。
  const blocks: string[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const current = rawBlocks[i] ?? '';
    const next = rawBlocks[i + 1];
    if (
      /^#{1,6}\s+/.test(current) &&
      next &&
      !/^#{1,6}\s+/.test(next) &&
      codePointLength(current) + 2 + codePointLength(next) <= chunkSize
    ) {
      blocks.push(`${current}\n\n${next}`);
      i++;
    } else {
      blocks.push(current);
    }
  }
  const units = blocks.flatMap((block) =>
    splitOversizedBlock(block, chunkSize),
  );
  const coreChunks: string[] = [];
  let current = '';
  let currentLen = 0;
  for (const unit of units) {
    const unitLen = codePointLength(unit);
    if (current && currentLen + 2 + unitLen > chunkSize) {
      coreChunks.push(current.trim());
      current = unit;
      currentLen = unitLen;
    } else {
      currentLen = (current ? currentLen + 2 : 0) + unitLen;
      current = current ? `${current}\n\n${unit}` : unit;
    }
  }
  if (current.trim()) coreChunks.push(current.trim());

  const chunks: { id: string; text: string }[] = [];
  for (let i = 0; i < coreChunks.length; i++) {
    const core = coreChunks[i] ?? '';
    if (!core) continue;
    let text = core;
    if (i > 0 && chunkOverlap > 0) {
      const prev = coreChunks[i - 1] ?? '';
      const budget = Math.min(
        chunkOverlap,
        Math.max(0, chunkSize - codePointLength(core) - 1),
      );
      const overlap = budget > 0 ? tailCodePoints(prev, budget) : '';
      if (overlap && !core.startsWith(overlap)) {
        text = `${overlap}\n${core}`;
      }
    }
    chunks.push({ id: `chunk-${chunks.length + 1}`, text });
  }
  return chunks;
}
