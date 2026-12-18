// What the context guard knows about a conversation from the provider's own counts.
//
// A local estimate of a whole request drifts from the provider's tokenizer, and the drift grows
// with the conversation. Each completed response reports the prompt size the provider counted, so
// the guard anchors on the last one whose messages the new request still starts with and estimates
// only what came after. Claude Code and Codex size their own context the same way.

import { createHash } from 'node:crypto';
import { estimateAnthropicInputTokens } from './anthropic-endpoints.js';

/** One completed response's prompt, as the provider counted it. */
interface Anchor {
  /** How many of the request's messages the count covers. */
  messageCount: number;
  promptTokens: number;
  /** The local estimate of the request's system prompt and tools, which the count also covers. */
  preambleEstimate: number;
}

/**
 * Each request records one anchor, so a conversation keeps its own while the gateway records up to
 * this many others between two of its requests. The least recently recorded goes first.
 */
const DEFAULT_CAPACITY = 4096;

function isBareTextBlock(value: unknown): value is { type: 'text'; text: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const block = value as Record<string, unknown>;
  return block.type === 'text' && typeof block.text === 'string'
    && Object.keys(block).every(key => key === 'type' || key === 'text' || key === 'cache_control');
}

const withoutCacheControl = (key: string, value: unknown): unknown => (key === 'cache_control' ? undefined : value);

/**
 * A message's identity leaves out what Claude Code changes about a message it sends again. It moves
 * its `cache_control` markers from request to request, and it sends its newest message as one text
 * block to carry a marker, then the same message as a plain string once it is no longer the newest.
 */
function messageIdentity(message: unknown): string {
  const { content } = (message ?? {}) as { content?: unknown };
  const normalized = Array.isArray(content) && content.length === 1 && isBareTextBlock(content[0])
    ? { ...(message as object), content: content[0].text }
    : message;
  return JSON.stringify(normalized, withoutCacheControl) ?? 'null';
}

/**
 * `prefixes[i]` identifies the route plus the first `i + 1` messages. The route stays out of the
 * hash and prefixes it instead: counts are per route, and a model id is not data worth hashing.
 */
function messageChain(route: string, messages: readonly unknown[]): string[] {
  const hash = createHash('sha256');
  const prefixes: string[] = [];
  for (const message of messages) {
    // A message serializes to one line, so the newline keeps neighbours from running together.
    hash.update('\n').update(messageIdentity(message));
    prefixes.push(`${route}\0${hash.copy().digest('hex')}`);
  }
  return prefixes;
}

/** The local estimate of everything in a request but its messages. */
function preambleEstimate(body: object): number {
  const { messages: _messages, ...preamble } = body as { messages?: unknown };
  return estimateAnthropicInputTokens(preamble);
}

export interface AnchoredRequest {
  /**
   * The provider's count for the longest recorded prefix of this request, plus a local estimate of
   * the messages after it and of any change to the system prompt and tools. Absent with no anchor.
   */
  anchoredTokens?: number;
  /** Store the provider's count for this request, once its response reports one. */
  record: (promptTokens: number) => void;
}

/** One gateway's anchors. Nothing is persisted: a restarted gateway estimates until it has counts. */
export class ContextAnchors {
  private readonly anchors = new Map<string, Anchor>();

  constructor(private readonly capacity = DEFAULT_CAPACITY) {}

  anchor(route: string, body: { messages: readonly unknown[] } & object): AnchoredRequest {
    const prefixes = messageChain(route, body.messages);
    const preamble = preambleEstimate(body);
    const messageCount = body.messages.length;
    const record = (promptTokens: number): void => {
      if (!Number.isFinite(promptTokens) || promptTokens <= 0 || messageCount === 0) return;
      const key = prefixes[messageCount - 1];
      if (key === undefined) return;
      this.anchors.delete(key);
      this.anchors.set(key, { messageCount, promptTokens, preambleEstimate: preamble });
      const oldest = this.anchors.keys().next();
      if (this.anchors.size > this.capacity && !oldest.done) this.anchors.delete(oldest.value);
    };
    for (let count = messageCount; count > 0; count -= 1) {
      const key = prefixes[count - 1];
      const anchor = key === undefined ? undefined : this.anchors.get(key);
      if (!anchor) continue;
      const after = body.messages.slice(anchor.messageCount);
      const afterEstimate = after.length === 0 ? 0 : estimateAnthropicInputTokens({ messages: after });
      return {
        anchoredTokens: Math.max(0, anchor.promptTokens + afterEstimate + preamble - anchor.preambleEstimate),
        record,
      };
    }
    return { record };
  }
}
