const MESSAGE_PATH = '/v1/messages';
const COUNT_TOKENS_PATH = '/v1/messages/count_tokens';

export type AnthropicMessagesEndpoint = 'messages' | 'count_tokens';

/** Match Anthropic message endpoints by pathname, never by a shared prefix. */
export function anthropicMessagesEndpoint(url: string | undefined): AnthropicMessagesEndpoint | null {
  if (!url) return null;
  let pathname: string;
  try {
    pathname = new URL(url, 'http://relay.local').pathname;
  } catch {
    return null;
  }
  if (pathname === MESSAGE_PATH) return 'messages';
  if (pathname === COUNT_TOKENS_PATH) return 'count_tokens';
  return null;
}

const NON_CONTEXT_FIELDS = new Set([
  'model',
  'stream',
  'max_tokens',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'metadata',
]);

/**
 * Rough vision-input cost per image. Images are forwarded as real image parts
 * (never inline base64 text), so they cost tile-based vision tokens — for a
 * typical screenshot on GPT-family and Claude models that lands around 1-2k.
 */
const IMAGE_INPUT_TOKEN_ESTIMATE = 1600;

function isThinkingBlock(value: unknown): value is { type: 'thinking'; signature?: unknown } {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as { type?: unknown }).type === 'thinking';
}

/**
 * The messages with the signature taken off each assistant thinking block, and nothing else changed.
 * A signature can be most of a long conversation's bytes. For an OpenAI model it carries the
 * encrypted reasoning clodex replays, which the provider may count, but at far less than bytes/4.
 * Leaving it out is a calibration on one session: over 191 consecutive requests of a gpt-6.3-astra
 * transcript the provider's count grew by 403k tokens, and bytes/4 of the added blocks came to 391k
 * without their signatures and 683k with them (Codex's own discount for encrypted reasoning: 567k).
 * The estimate is a fallback for the context guard, which anchors on the provider's counts.
 */
function withoutThinkingSignatures(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message: unknown) => {
    const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
    if (role !== 'assistant' || !Array.isArray(content)) return message;
    return {
      ...(message as object),
      content: content.map((block: unknown) => {
        if (!isThinkingBlock(block) || block.signature === undefined) return block;
        const { signature: _signature, ...visible } = block;
        return visible;
      }),
    };
  });
}

function isAnthropicImageBlock(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as { type?: unknown; source?: unknown };
  return rec.type === 'image' && !!rec.source && typeof rec.source === 'object';
}

/**
 * Provider-neutral local estimate for translated models, whose SDKs do not expose
 * a token-count API. It is intentionally conservative and, unlike inference, is
 * immediate, local, free, and side-effect free. Claude Code labels /context counts
 * as estimates already.
 *
 * Image blocks (top-level or inside tool_result content) are excluded from the
 * bytes/4 text heuristic — base64 payloads are huge but are delivered as vision
 * parts — and counted at a flat per-image estimate instead. The signatures on
 * assistant thinking blocks are left out (`isThinkingBlock`).
 */
export function estimateAnthropicInputTokens(body: object): number {
  const contextBody = Object.fromEntries(
    Object.entries(body)
      .filter(([key]) => !NON_CONTEXT_FIELDS.has(key))
      .map(([key, value]) => [key, key === 'messages' ? withoutThinkingSignatures(value) : value]),
  );
  let imageCount = 0;
  const serialized = JSON.stringify(contextBody, (_key, value: unknown) => {
    if (isAnthropicImageBlock(value)) {
      imageCount += 1;
      return { type: 'image' };
    }
    return value;
  });
  if (!serialized || serialized === '{}') return 0;
  const textTokens = Math.ceil(Buffer.byteLength(serialized, 'utf8') / 4);
  return Math.max(1, textTokens + imageCount * IMAGE_INPUT_TOKEN_ESTIMATE);
}

/** Anthropic-compatible message for an upstream context-length rejection. */
export function anthropicPromptTooLongMessage(body: object, contextWindow: number): string {
  // The translated providers do not expose an exact token-count endpoint, so the
  // count is the local estimate.
  return promptTooLongMessage(estimateAnthropicInputTokens(body), contextWindow);
}

/**
 * Anthropic's own "prompt is too long" wording, which Claude Code answers by compacting. Keep the
 * message structurally compatible with Anthropic while ensuring the rejected prompt count is
 * represented as larger than the advertised maximum.
 */
export function promptTooLongMessage(promptTokens: number, contextWindow: number): string {
  const maximum = Math.max(1, Math.floor(contextWindow));
  return `prompt is too long: ${Math.max(Math.ceil(promptTokens), maximum + 1)} tokens > ${maximum} maximum`;
}
