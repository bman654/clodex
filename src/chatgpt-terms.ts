// src/chatgpt-terms.ts — the Claude-Code-only boundary for Sign in with ChatGPT models.
//
// OpenAI's Sign in with ChatGPT terms let an app spend the user's ChatGPT plan inside that
// app; they do not allow offering it as general-purpose API access to other tools. clodex's
// app is Claude Code, so:
// - the OpenAI-format gateway (`/openai/v1/*`) never serves or lists a `chatgpt` model;
// - every Anthropic-format route that can reach one (the `clodex server` endpoint, the
//   per-launch endpoint gateway, and the proxy-mode MITM through it) serves it only to a
//   request that identifies as Claude Code.
// Routes to every other provider, the Codex sign-in included, are untouched.

import type { ChatGptBackend } from './registry/provider-kind.js';

/** A route or catalog model that spends a Sign in with ChatGPT sign-in. */
export function isChatGptSiwcRoute(
  target: { authType?: string; chatGptBackend?: ChatGptBackend } | undefined,
): boolean {
  return target?.authType === 'oauth' && target.chatGptBackend === 'siwc';
}

/**
 * Whether a request's User-Agent is Claude Code's. Every Claude Code API request — the
 * interactive CLI, background sessions, and Agent-SDK-driven runs alike — carries
 * `User-Agent: claude-cli/<version> (…)` from its API client's default headers (verified in
 * the 2.1.325 bundle). This is a good-faith client check that keeps clodex from handing the
 * plan to other tools by default; it is not a security boundary, and any client can claim
 * the header.
 */
export function isClaudeCodeUserAgent(userAgent: string | string[] | undefined): boolean {
  const value = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  return typeof value === 'string' && /^claude-cli\//i.test(value);
}

export const CHATGPT_SIWC_CLAUDE_CODE_ONLY =
  'ChatGPT (Sign in with ChatGPT) models are available to Claude Code only: OpenAI\'s Sign in '
  + 'with ChatGPT terms do not allow clodex to offer them to other tools. If this request did come '
  + 'from Claude Code, check ANTHROPIC_CUSTOM_HEADERS: a User-Agent set there may replace Claude Code\'s own.';

export const CHATGPT_SIWC_OPENAI_GATEWAY_REFUSAL =
  'ChatGPT (Sign in with ChatGPT) models are not served on the OpenAI-compatible endpoint: '
  + 'OpenAI\'s Sign in with ChatGPT terms allow them in Claude Code only.';

/** The refusal for an Anthropic-format request, or undefined when it may proceed. */
export function chatGptSiwcClientRefusal(
  target: { authType?: string; chatGptBackend?: ChatGptBackend } | undefined,
  userAgent: string | string[] | undefined,
): string | undefined {
  if (!isChatGptSiwcRoute(target)) return undefined;
  return isClaudeCodeUserAgent(userAgent) ? undefined : CHATGPT_SIWC_CLAUDE_CODE_ONLY;
}
