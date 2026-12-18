// The context-window guard's rule: a pure function of one request.
//
// Some clodex windows are pricing stops, not provider limits (a ChatGPT 272k window sits below the
// ~872k the provider accepts). Claude Code only knows a model's window when something tells it, so a
// subagent can run far past its stop. In `enforce`, the default, the guard answers a translated
// Claude Code request that has reached the point where Claude Code would auto-compact with Claude
// Code's own "prompt is too long" error, which prompts Claude Code to compact; it never stops a
// request that compacting cannot shrink. The request's size is the provider's count for the part
// of it an earlier response covered, when there is one (`src/context-guard-anchor.ts`), plus a
// local estimate of the rest.

import { estimateAnthropicInputTokens } from './anthropic-endpoints.js';

/** What Claude Code holds back below the window it is told: min(max output, 20k) + 13k. */
export const CLAUDE_CODE_COMPACTION_RESERVE = 33_000;
/** Pmin never exceeds this: it must sit above the largest summary (~32k) and stay reachable. */
const PREFIX_MIN_CAP = 100_000;
/**
 * The guard never refuses a request to a smaller window. Below it a summary plus a round or two can
 * already fill the window, a refusal can end the turn, and the guard has not been shown to do as
 * well as Claude Code compacting on its own (the small-window matrix, 73k–272k).
 */
export const CONTEXT_GUARD_MIN_WINDOW = 113_000;

/** `enforce` (the default) refuses requests at or past T; `off` does nothing at all. */
export type ContextGuardMode = 'off' | 'enforce';
export const CONTEXT_GUARD_ENV = 'CLODEX_CONTEXT_GUARD';

export interface ResolvedContextGuardMode {
  mode: ContextGuardMode;
  /** Set when the deciding value was not `off` or `enforce`; the guard is then off. */
  unrecognised?: { source: 'env' | 'config'; value: string };
}

/**
 * The environment, when it is set to anything but blank, decides; otherwise the saved
 * `contextGuard` does; otherwise the guard enforces. A value that is neither `off` nor `enforce`
 * turns the guard off: the guard can only refuse requests, so the safe reading of a setting nobody
 * can understand is the one that refuses nothing — and with the guard on by default, a setting
 * someone wrote is most likely an attempt to turn it off.
 */
export function resolveContextGuardMode(configured: unknown, env: string | undefined): ResolvedContextGuardMode {
  const fromEnv = env !== undefined && env.trim() !== '';
  const value: unknown = fromEnv ? env : configured;
  if (value === undefined) return { mode: 'enforce' };
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  if (normalized === 'off' || normalized === 'enforce') return { mode: normalized };
  const shown = typeof value === 'string' ? value.slice(0, 100) : value === null ? 'null' : typeof value;
  return { mode: 'off', unrecognised: { source: fromEnv ? 'env' : 'config', value: shown } };
}

export interface ContextGuardLimits {
  /** W: the route's effective window, the one clodex reports to clients. */
  window: number;
  /** T = max(W − 33k, ⌈W/2⌉): about where Claude Code itself would auto-compact. */
  threshold: number;
  /** Pmin = min(⌈T/2⌉, 100k): history below this is not worth compacting for. */
  prefixMin: number;
}

export function contextGuardLimits(window: number): ContextGuardLimits {
  const threshold = Math.max(window - CLAUDE_CODE_COMPACTION_RESERVE, Math.ceil(window / 2));
  return { window, threshold, prefixMin: Math.min(Math.ceil(threshold / 2), PREFIX_MIN_CAP) };
}

const isAssistant = (message: unknown): boolean =>
  !!message && typeof message === 'object' && (message as { role?: unknown }).role === 'assistant';

/**
 * The history Claude Code's prompt-too-long recovery can summarize: the messages before the final
 * round, and none at all when they hold no `assistant` message.
 *
 * Claude Code 2.1.335's reactive compaction (`Fjo`) splits a transcript into rounds, each starting
 * at an `assistant` message (`Cne`), keeps the newest round and summarizes the rounds before it;
 * with no `assistant` message in that set its main path bails ("no assistant messages in summarize
 * set"). Its fallback can still split at the latest eligible user prompt, or summarize an opening
 * user-only round when the reported token gap allows, so this rule is the conservative reading: a
 * user prompt followed by a single tool call counts as nothing compactable, and the guard sends it.
 * Once a turn has two or more rounds, its earlier rounds (prompt included) count.
 *
 * Recovery may also keep several rounds, sized by the reported gap, and Claude Code gives up after
 * a fixed number of attempts. A history several times the window (a session resumed from a
 * larger-window model) can therefore still end its turn with "Prompt is too long" after repeated
 * compactions. A provider whose limit is W refuses those requests too and ends it the same way; one
 * whose W is a pricing stop may still have accepted them.
 */
export function compactableHistory(messages: readonly unknown[]): readonly unknown[] {
  let finalRound = messages.length - 1;
  while (finalRound >= 0 && !isAssistant(messages[finalRound])) finalRound -= 1;
  if (finalRound <= 0) return [];
  const before = messages.slice(0, finalRound);
  return before.some(isAssistant) ? before : [];
}

export interface ContextGuardSizes {
  window: number;
  /** N̂: the request's size, anchored on the provider's count when one covers part of it. */
  requestTokens: number;
  /** P̂: the local estimate of the history compaction can summarize (`compactableHistory`). */
  prefixTokens: number;
}

export interface ContextGuardEvaluation extends ContextGuardLimits {
  estimate: number;
  prefixEstimate: number;
  refuse: boolean;
}

/**
 * Refuse an ordinary request at or above T that has history compaction can reclaim. A request
 * whose compactable history is at most Pmin (a huge first round, a prompt and its first tool call,
 * or a request that is already "summary + newest round") is sent: refusing it cannot make Claude
 * Code send anything smaller, it only ends the turn. A request to a window below
 * `CONTEXT_GUARD_MIN_WINDOW` is always sent. Compaction requests never reach this rule.
 */
export function decideContextGuard(sizes: ContextGuardSizes): ContextGuardEvaluation {
  const limits = contextGuardLimits(sizes.window);
  return {
    ...limits,
    estimate: sizes.requestTokens,
    prefixEstimate: sizes.prefixTokens,
    refuse: sizes.window >= CONTEXT_GUARD_MIN_WINDOW
      && sizes.requestTokens >= limits.threshold
      && sizes.prefixTokens > limits.prefixMin,
  };
}

/**
 * Measure one ordinary request body and decide. `messages` must already be known to be an array.
 * `anchoredTokens` is the request's size from the provider's own count, when one covers part of it;
 * without it the whole request is estimated locally.
 */
export function evaluateContextGuard(
  body: { messages: readonly unknown[] } & object,
  window: number,
  anchoredTokens?: number,
): ContextGuardEvaluation {
  const prefix = compactableHistory(body.messages);
  return decideContextGuard({
    window,
    requestTokens: anchoredTokens ?? estimateAnthropicInputTokens(body),
    prefixTokens: prefix.length === 0 ? 0 : estimateAnthropicInputTokens({ messages: prefix }),
  });
}

/** The help section `clodex claude --help` and `clodex server --help` share. */
export const CONTEXT_GUARD_HELP_TITLE = 'Context guard (OpenAI-format models):';
export const CONTEXT_GUARD_HELP_BODY = `  On by default. Turn it off with CLODEX_CONTEXT_GUARD=off, or
  "contextGuard": "off" in ~/.clodex/config.json (the env var wins).
  enforce  (default) Answer a request that reaches the point where Claude
           Code would auto-compact (window - 33k tokens) with "prompt is
           too long", which prompts Claude Code to compact near that
           model's own window. The size is the provider's count for the
           conversation so far plus a local estimate of what was added
           since (all of it estimated until a response reports a count).
           Compaction requests, and requests compaction cannot shrink,
           are still sent. Does nothing for windows below 113k. A request
           just after a compaction can itself be refused when the summary
           plus the rounds Claude Code kept exceed min(threshold / 2, 100k).
           With Claude Code's auto-compact off, a refusal ends the turn,
           main sessions included; use off if you work that way.
  off      Do nothing. Any value other than enforce or off also means off.`;
