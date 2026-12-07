/** Token counts are taken only from the engine's `usage` block; SSE chunks are not tokens and are not counted. */

export interface Usage {
  prompt_tokens: number | null;
  cached_tokens: number | null;
  completion_tokens: number | null;
  reasoning_tokens: number | null;
}

const MAX_BUFFER = 1024 * 1024;
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function readUsage(raw: any): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  return {
    prompt_tokens: count(raw.prompt_tokens),
    cached_tokens: count(raw.prompt_tokens_details?.cached_tokens),
    completion_tokens: count(raw.completion_tokens),
    reasoning_tokens: count(raw.completion_tokens_details?.reasoning_tokens),
  };
}

export class SseMeter {
  usage: Usage | null = null;
  firstTokenAt: number | null = null;
  lastTokenAt: number | null = null;
  /** Tokens already delivered by the first content chunk, when the engine reports it; otherwise 1. */
  firstDeliveryTokens = 1;
  sawDone = false;
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private readonly toolCallIds = new Set<string>();

  get toolCalls(): number {
    return this.toolCallIds.size;
  }

  feed(chunk: Uint8Array, at: number): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    if (this.buffer.length > MAX_BUFFER) this.buffer = this.buffer.slice(-MAX_BUFFER);
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        this.sawDone = true;
        continue;
      }
      let event: any;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      const usage = readUsage(event.usage);
      if (usage) this.usage = usage;
      const delta = event.choices?.[0]?.delta;
      if (!delta) continue;
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (typeof call?.id === "string") this.toolCallIds.add(call.id);
      }
      if (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls) {
        if (this.firstTokenAt === null) {
          this.firstTokenAt = at;
          this.firstDeliveryTokens = usage?.completion_tokens ?? 1;
        }
        this.lastTokenAt = at;
      }
    }
  }
}
