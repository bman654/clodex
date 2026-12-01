// src/chatgpt-plan-errors.ts — Sign in with ChatGPT plan errors that no retry can change.
//
// OpenAI documents these codes as answers about the user's plan or this app's access to
// it: the usage limit is reached, the user is not eligible, the route or capability is not
// part of Subscription Sharing, or the authorization context is wrong. Resending the same
// request gets the same answer, so:
// - clodex does not resend it (neither the AI SDK's retry nor clodex's OAuth retry);
// - the gateway answers Claude Code with `x-should-retry: false`, which Claude Code's
//   retry predicate honours for a 429 (verified in the 2.1.325 bundle; a 401 is retried
//   for a Claude.ai login before the header is read — see claude-code-internals.md), plus
//   OpenAI's message and where to look.
// A disabled clodex entry in ChatGPT's settings has been observed to surface as the
// usage-limit code, so the hint names both places. The retryable `…_usage_unavailable`
// and `…_user_unavailable` (503) are deliberately absent, as is the Codex sign-in's
// `usage_limit_reached`.

import { APICallError, RetryError } from 'ai';
import { readOAuthErrorCode } from './oauth/refresh-http.js';

export const CHATGPT_PLAN_TERMINAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_invalid_user',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
]);

export const CHATGPT_PLAN_ERROR_HINT =
  'Check your ChatGPT usage at https://chatgpt.com/settings/usage, and that clodex is still '
  + 'enabled in ChatGPT\'s settings.';

export function isChatGptPlanTerminalCode(code: unknown): code is string {
  return typeof code === 'string' && CHATGPT_PLAN_TERMINAL_ERROR_CODES.has(code);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

/** The terminal code an error payload carries in any of OpenAI's error shapes. */
function terminalCodeOfPayload(payload: unknown): string | undefined {
  const outer = record(payload);
  if (!outer) return undefined;
  const candidates = [
    record(outer.error)?.code,
    record(record(outer.response)?.error)?.code,
    outer.code,
  ];
  return candidates.find(isChatGptPlanTerminalCode);
}

/**
 * The terminal plan code behind an upstream failure, or undefined. Reads an AI SDK
 * `APICallError` (an HTTP error, or an error frame the SDK converted before output), the
 * plain frame payload the adapter rethrows after output, and a retry wrapper's last error.
 */
export function chatGptPlanTerminalCode(err: unknown): string | undefined {
  const inner = RetryError.isInstance(err) ? err.lastError : err;
  if (APICallError.isInstance(inner)) {
    const fromData = terminalCodeOfPayload(inner.data);
    if (fromData) return fromData;
    if (!inner.responseBody) return undefined;
    try {
      return terminalCodeOfPayload(JSON.parse(inner.responseBody));
    } catch {
      return undefined;
    }
  }
  return inner instanceof Error ? undefined : terminalCodeOfPayload(inner);
}

const MAX_PLAN_ERROR_MESSAGE_CHARS = 300;

/**
 * OpenAI's message for a terminal plan error, made safe to show: first line, control,
 * bidi and line-separator characters dropped, bounded. It is documented, fixed text ("The ChatGPT user has reached
 * their Subscription Sharing usage limit…"), and it is the only place the user learns what
 * happened, so unlike other failure terminals it is passed on rather than summarised.
 */
export function boundedChatGptPlanErrorMessage(message: unknown): string | undefined {
  if (typeof message !== 'string') return undefined;
  // C0/C1 controls, Unicode bidi overrides and isolates, and the line/paragraph separators:
  // upstream text must not be able to reorder or break the terminal line it lands on.
  const line = (message.split(/\r?\n/)[0] ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  if (!line) return undefined;
  const chars = [...line];
  return chars.length <= MAX_PLAN_ERROR_MESSAGE_CHARS
    ? line
    : `${chars.slice(0, MAX_PLAN_ERROR_MESSAGE_CHARS - 1).join('')}…`;
}

/**
 * A final plan error in an HTTP error body (the WebSocket upgrade's), or undefined: the code
 * through the same bounded reader the token endpoints use, and OpenAI's message made safe.
 */
export function chatGptPlanErrorOfBody(body: string): { code: string; message?: string } | undefined {
  const code = readOAuthErrorCode(body);
  if (!isChatGptPlanTerminalCode(code)) return undefined;
  let message: string | undefined;
  try {
    const parsed = record(JSON.parse(body));
    message = boundedChatGptPlanErrorMessage(record(parsed?.error)?.message ?? parsed?.message);
  } catch {
    // The code was read from this same text, so it parses; nothing else to recover.
  }
  return { code, ...(message ? { message } : {}) };
}

/** The client message for a terminal plan error: OpenAI's text, then where to look. */
export function withChatGptPlanErrorHint(message: string): string {
  return `${message} — ${CHATGPT_PLAN_ERROR_HINT}`;
}

/**
 * The same failure, marked not retryable, when it carries a terminal plan code. The AI SDK
 * retries every `APICallError` whose `isRetryable` is true, and a 429 is; this is what keeps
 * it from resending a request whose answer cannot change.
 */
export function asNonRetryableChatGptPlanError(err: unknown): unknown {
  if (!APICallError.isInstance(err) || !err.isRetryable || !chatGptPlanTerminalCode(err)) return err;
  return new APICallError({
    message: err.message,
    url: err.url,
    requestBodyValues: err.requestBodyValues,
    statusCode: err.statusCode,
    responseHeaders: err.responseHeaders,
    responseBody: err.responseBody,
    cause: err.cause,
    isRetryable: false,
    data: err.data,
  });
}
