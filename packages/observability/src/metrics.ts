/**
 * Mirrored in gpu/supervisor/benchmark.py; both are tested on the same vectors. Every function returns null when
 * its inputs make the quantity undefined — never 0, never NaN.
 */

export function decodeTokensPerSecond(
  committed: number | null,
  firstDelivery: number,
  firstTokenAt: number | null,
  lastTokenAt: number | null,
): number | null {
  if (committed === null || firstTokenAt === null || lastTokenAt === null) return null;
  const tokens = committed - firstDelivery;
  const seconds = lastTokenAt - firstTokenAt;
  return tokens > 0 && seconds > 0 ? tokens / seconds : null;
}

export function endToEndTokensPerSecond(committed: number | null, ingressAt: number, completedAt: number): number | null {
  const seconds = completedAt - ingressAt;
  return committed && seconds > 0 ? committed / seconds : null;
}

export function cacheReuseRatio(cachedTokens: number | null, promptTokens: number | null): number | null {
  if (cachedTokens === null || !promptTokens) return null;
  return cachedTokens / promptTokens;
}

export function costPerMillionTokens(allocatedGpuCostUsd: number | null, committedTokens: number | null): number | null {
  if (allocatedGpuCostUsd === null || !committedTokens) return null;
  return (allocatedGpuCostUsd / committedTokens) * 1_000_000;
}

interface ChatLike {
  messages?: unknown;
  tools?: unknown;
}

/**
 * Not a tokenizer: ~3 UTF-8 bytes per token over the serialized messages and tool schemas plus per-message
 * overhead, which over-counts for typical English and code.
 */
export function estimatePromptTokens(body: ChatLike): number {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value ?? "")).length;
  let total = 0;
  for (const message of messages) total += Math.ceil(bytes(message) / 3) + 4;
  if (body.tools !== undefined) total += Math.ceil(bytes(body.tools) / 3);
  return total + 8;
}
