// The window guard at a translated handler (`src/proxy.ts`, `src/server/router.ts`). Each gateway
// reads the mode once, when it starts, and calls `refuseOverWindow` only in `enforce`, so with the
// guard off none of this runs on a request.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promptTooLongMessage } from './anthropic-endpoints.js';
import { claudeCodeCompactionKind, claudeCodeRequestClass } from './claude-code-compact-prompt.js';
import { ContextAnchors } from './context-guard-anchor.js';
import { CONTEXT_GUARD_ENV, evaluateContextGuard, resolveContextGuardMode, type ContextGuardMode } from './context-guard.js';
import { loadPreferences } from './config.js';
import { sendJson } from './http-utils.js';
import type { AnthropicRequestMessage, AnthropicToolDefinition } from './proxy-types.js';
import { classifyClaudeCodeCompaction, type AnthropicRequest } from './sdk-adapter.js';
import { resolveUpstreamTools } from './tool-search.js';

/** The gateway's debug log; a no-op unless debug logging is on. */
export type ContextGuardLog = (message: string) => void;

/** Logging is best-effort: neither building the line nor writing it may reach the request. */
function safeLog(log: ContextGuardLog, line: () => string): void {
  try {
    log(line());
  } catch {
    // Nothing to do: the request must not depend on the debug log.
  }
}

/**
 * The guard's mode, read once at gateway start. Never throws. A config.json that cannot be read or
 * parsed holds no settings (`loadPreferences`), so the default applies, as for every other setting;
 * an error that escapes that leaves the guard off. The config file is read only when the env var
 * does not decide.
 */
export function loadContextGuardMode(log: ContextGuardLog, env: NodeJS.ProcessEnv = process.env): ContextGuardMode {
  try {
    const fromEnv = env[CONTEXT_GUARD_ENV];
    const configured = fromEnv !== undefined && fromEnv.trim() !== '' ? undefined : loadPreferences().contextGuard;
    const resolved = resolveContextGuardMode(configured, fromEnv);
    if (resolved.unrecognised) {
      const { source, value } = resolved.unrecognised;
      const setting = source === 'env' ? CONTEXT_GUARD_ENV : 'contextGuard';
      safeLog(log, () => `context guard: off; ${setting} is ${JSON.stringify(value)}, not off or enforce`);
    }
    return resolved.mode;
  } catch {
    return 'off';
  }
}

/**
 * A gateway's context guard: off, or enforcing with the anchors that size its requests from the
 * provider's counts. Each gateway loads one when it starts, so the anchors live as long as it does.
 */
export type ContextGuard = { mode: 'off' } | { mode: 'enforce'; anchors: ContextAnchors };

export function loadContextGuard(log: ContextGuardLog, env: NodeJS.ProcessEnv = process.env): ContextGuard {
  return loadContextGuardMode(log, env) === 'enforce' ? { mode: 'enforce', anchors: new ContextAnchors() } : { mode: 'off' };
}

function hasMessages(body: unknown): body is AnthropicRequest & { messages: unknown[] } {
  return !!body && typeof body === 'object' && Array.isArray((body as { messages?: unknown }).messages);
}

/**
 * The request with the tools the provider receives: a deferred tool goes upstream only once the
 * conversation references it (`resolveUpstreamTools`, as `translateRequest` sends them), so a tool
 * ToolSearch loads adds to the request's size while Claude Code's `tools` stays the same.
 */
function withUpstreamTools<T extends { messages: unknown[] }>(body: T): T {
  const { tools } = body as { tools?: unknown };
  if (!Array.isArray(tools)) return body;
  return {
    ...body,
    tools: resolveUpstreamTools(tools as AnthropicToolDefinition[], body.messages as AnthropicRequestMessage[]),
  };
}

export interface ContextGuardRequest {
  req: IncomingMessage;
  res: ServerResponse;
  body: unknown;
  /** W: the window clodex reports for this route. Looked up only for a request the guard measures. */
  window: () => number;
  /** The id the 400 carries; a fresh one when the handler has none. */
  requestId: string | undefined;
  /** The resolved route: it keys the request's anchors and names it in the debug log. */
  route: string;
  /** The gateway's anchors, which size the request from the provider's earlier counts. */
  anchors: ContextAnchors;
  log: ContextGuardLog;
}

export type ContextGuardVerdict =
  | { refused: true }
  /** `recordPromptTokens` stores the provider's count for this request; absent when unmeasured. */
  | { refused: false; recordPromptTokens?: (promptTokens: number) => void };

/**
 * `enforce` only: refuse a translated Claude Code `messages` request that has reached T with
 * Claude Code's "prompt is too long" 400, before any credential or provider work. `refused` means
 * the 400 has been sent and the handler must stop. Only Claude Code traffic
 * (`x-claude-code-session-id`) is measured, a compaction request never is, and a request the guard
 * cannot measure is sent. A measured request that is sent comes back with the means to record the
 * provider's count for it, which sizes the conversation's next requests.
 */
export function refuseOverWindow(input: ContextGuardRequest): ContextGuardVerdict {
  const { req, res, body } = input;
  if (typeof req.headers['x-claude-code-session-id'] !== 'string' || !hasMessages(body)) return { refused: false };
  let evaluation;
  let anchoredTokens: number | undefined;
  let recordPromptTokens: ((promptTokens: number) => void) | undefined;
  try {
    const { compactRequest } = classifyClaudeCodeCompaction(
      body,
      claudeCodeCompactionKind(req.headers),
      claudeCodeRequestClass(req.headers),
    );
    if (compactRequest) return { refused: false };
    const sent = withUpstreamTools(body);
    const anchored = input.anchors.anchor(input.route, sent);
    anchoredTokens = anchored.anchoredTokens;
    recordPromptTokens = anchored.record;
    evaluation = evaluateContextGuard(sent, input.window(), anchoredTokens);
  } catch (error) {
    // No estimate, so no verdict to enforce: the request goes ahead as it would without the guard.
    safeLog(input.log, () => `context guard: could not measure a request for ${input.route}, sending it: ${
      error instanceof Error ? error.message : typeof error}`);
    return { refused: false, recordPromptTokens };
  }
  const size = `${anchoredTokens === undefined ? 'estimate' : 'anchored estimate'} ${evaluation.estimate}`;
  if (!evaluation.refuse) {
    safeLog(input.log, () => `context guard: sending a request for ${input.route}: ${size}, threshold ${evaluation.threshold}`);
    return { refused: false, recordPromptTokens };
  }
  sendJson(res, 400, {
    type: 'error',
    error: { type: 'invalid_request_error', message: promptTooLongMessage(evaluation.estimate, evaluation.threshold) },
    request_id: input.requestId ?? randomUUID(),
  });
  safeLog(input.log, () => `context guard: refused a request for ${input.route}: `
    + `${size} >= threshold ${evaluation.threshold}`);
  return { refused: true };
}
