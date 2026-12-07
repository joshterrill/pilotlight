/** Sizes are UTF-8 bytes; ~4 bytes per token, so the default is roughly 3K tokens. */
export const DEFAULT_MAX_BYTES = 12_000;

const decoder = new TextDecoder();
const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

function floorBoundary(bytes: Uint8Array, index: number): number {
  let i = Math.min(index, bytes.length);
  while (i > 0 && i < bytes.length && isContinuation(bytes[i])) i--;
  return i;
}

function ceilBoundary(bytes: Uint8Array, index: number): number {
  let i = Math.max(0, index);
  while (i < bytes.length && isContinuation(bytes[i])) i++;
  return Math.min(i, bytes.length);
}

export interface Clipped {
  text: string;
  truncated: boolean;
  bytes_total: number;
}

export function clip(text: string, maxBytes = DEFAULT_MAX_BYTES): Clipped {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return { text, truncated: false, bytes_total: bytes.length };
  return { text: decoder.decode(bytes.subarray(0, floorBoundary(bytes, maxBytes))), truncated: true, bytes_total: bytes.length };
}

export function headTail(text: string, maxBytes = DEFAULT_MAX_BYTES): Clipped {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return { text, truncated: false, bytes_total: bytes.length };
  const headBudget = Math.floor(maxBytes * 0.6);
  let headEnd = floorBoundary(bytes, headBudget);
  const headNewline = bytes.lastIndexOf(0x0a, headEnd - 1);
  if (headNewline > 0) headEnd = headNewline + 1;
  let tailStart = ceilBoundary(bytes, bytes.length - (maxBytes - headBudget));
  const tailNewline = bytes.indexOf(0x0a, tailStart);
  if (tailNewline !== -1 && tailNewline < bytes.length - 1) tailStart = tailNewline + 1;
  const omitted = tailStart - headEnd;
  const head = decoder.decode(bytes.subarray(0, headEnd));
  const tail = decoder.decode(bytes.subarray(tailStart));
  return { text: `${head}[... ${omitted} bytes omitted ...]\n${tail}`, truncated: true, bytes_total: bytes.length };
}

export interface Page {
  text: string;
  offset: number;
  next_offset: number | null;
  bytes_total: number;
}

export function page(text: string, offset = 0, maxBytes = DEFAULT_MAX_BYTES): Page {
  const bytes = Buffer.from(text);
  const start = ceilBoundary(bytes, Math.max(0, offset));
  if (start >= bytes.length) return { text: "", offset: bytes.length, next_offset: null, bytes_total: bytes.length };
  let end = floorBoundary(bytes, start + maxBytes);
  if (end <= start) end = ceilBoundary(bytes, start + 1);
  return {
    text: decoder.decode(bytes.subarray(start, end)),
    offset: start,
    next_offset: end < bytes.length ? end : null,
    bytes_total: bytes.length,
  };
}
