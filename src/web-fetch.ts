import type { IncomingHttpHeaders } from 'node:http';
import { APICallError, RetryError } from 'ai';
import { claudeCodeCompactionKind, claudeCodeRequestClass } from './claude-code-compact-prompt.js';
import { CLAUDE_CODE_BILLING_HEADER_PREFIX } from './oauth/claude-identity.js';
import { classifyClaudeCodeCompaction, extractClaudeSessionId, type AnthropicRequest } from './sdk-adapter.js';
import { OAuthSignInRequiredError } from './oauth/refresh.js';
import { oauthRefreshFailureMessage } from './oauth/refresh-http.js';
import { emitParentNotice } from './parent-notice.js';
import type { FavoriteModel } from './types.js';
import type { WebFetchRules, WebFetchSource } from './web-tools.js';

export function webFetchAddressAllowed(baseURL?: string): boolean {
  if (!baseURL) return true;
  try {
    return new URL(baseURL).hostname.replace(/\.$/, '') !== 'api.anthropic.com';
  } catch {
    return false;
  }
}

export function capWebFetchOutput(params: { maxOutputTokens?: number }): void {
  if (params.maxOutputTokens !== undefined && params.maxOutputTokens > 32_000) params.maxOutputTokens = 32_000;
}

export function webFetchUnavailable(target: FavoriteModel, catalog: 'active' | 'published'): string {
  return `WebFetch target ${target.providerId}:${target.modelId} unavailable. Choose a translated model in the ${catalog} catalog.`;
}

function connectionFailure(error: unknown) {
  let fetchFailed = false;
  for (let depth = 0; depth < 3 && error instanceof Error; depth++) {
    if (error.name === 'TimeoutError') return 'timeout';
    if (error instanceof TypeError && error.message === 'fetch failed') fetchFailed = true;
    switch ('code' in error && error.code) {
      case 'ENOTFOUND': case 'EAI_AGAIN': return 'dns';
      case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT':
      case 'UND_ERR_HEADERS_TIMEOUT': case 'UND_ERR_BODY_TIMEOUT': return 'timeout';
      case 'ECONNREFUSED': return 'refused';
      case 'ECONNRESET': case 'ENETUNREACH': case 'EHOSTUNREACH': case 'UND_ERR_SOCKET': return 'network';
    }
    error = error.cause;
  }
  return fetchFailed ? 'network' : undefined;
}

export function webFetchRefreshReason(error: unknown): string | undefined {
  if (error instanceof OAuthSignInRequiredError) return error.signInHint;
  if (error instanceof Error && error.cause instanceof OAuthSignInRequiredError) return error.cause.signInHint;
  const reason = oauthRefreshFailureMessage(error);
  if (reason) return reason;
  if (connectionFailure(error)) return 'Check your connection and try again. OAuth token refresh failed.';
  const failure = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (failure instanceof Error && /^OpenAI token refresh failed \((429|503)\)$/.test(failure.message)) {
    return 'OpenAI token refresh failed. Try again later.';
  }
}

export function webFetchCredentialError(target: FavoriteModel, reason?: string): string {
  return `WebFetch target ${target.providerId}:${target.modelId}: OAuth credential is unavailable. `
    + (reason ?? 'Sign in again with the provider in clodex.');
}

export function webFetchFailure(
  err: unknown, status: number, target: FavoriteModel | undefined,
  { oauth, refreshFailure, planErrorCode, transportCode }: {
    oauth: boolean; refreshFailure?: string; planErrorCode?: string; transportCode?: 'websocket_transport_error';
  },
) {
  const failure = RetryError.isInstance(err) ? err.lastError : err;
  const blockedRedirect = !!target && [301, 302, 303, 307, 308].includes(status)
    && APICallError.isInstance(failure) && failure.responseHeaders?.location !== undefined;
  const safeError = `WebFetch request failed (status ${status}).`;
  if (!target) return { blockedRedirect, safeError };
  const reader = `WebFetch target ${target.providerId}:${target.modelId}`;
  const clientStatus = status === 401 || status === 403 ? 400 : status;
  const connection = connectionFailure(failure);
  const adapterDeadline = failure instanceof Error && failure.name === 'Error'
    && /^(?:no data received from provider for|provider (?:request|stream) exceeded) \d+s$/.test(failure.message);
  let reason = 'The provider could not complete the request.';
  if (refreshFailure) {
    return { blockedRedirect, safeError, clientStatus, clientMessage: webFetchCredentialError(target, refreshFailure) };
  } else if (planErrorCode) {
    reason = planErrorCode === 'subscription_sharing_usage_limit_exceeded'
      ? 'ChatGPT usage limit reached.' : `ChatGPT plan refused the request (${planErrorCode}).`;
  } else if (status === 401) {
    reason = oauth ? 'Sign in again with the provider in clodex.' : 'Check the provider API key.';
  } else if (status === 402) {
    reason = 'Payment required (HTTP 402). Check provider billing.';
  } else if (status === 403) {
    reason = 'Access denied. Check model permissions.';
  } else if (status === 404) {
    reason = 'Resource not found (HTTP 404). Check the provider URL and model.';
  } else if (connection === 'dns') {
    reason = 'Could not resolve the provider host. Check the provider URL and DNS.';
  } else if (adapterDeadline || connection === 'timeout') {
    reason = 'The provider request timed out. Check your connection and try again.';
  } else if (connection === 'refused') {
    reason = 'Connection refused. Check that the provider is running.';
  } else if (transportCode) {
    reason = 'WebSocket connection failed.';
  } else if (blockedRedirect) {
    reason = `Redirect blocked (HTTP ${status}). Check the provider URL.`;
  } else if (APICallError.isInstance(failure) && failure.statusCode !== undefined) {
    reason = `The provider rejected the request (HTTP ${status}).`;
  }
  return { blockedRedirect, safeError, clientStatus, clientMessage: `${reader}: ${reason}` };
}

function isPageRequest(body: AnthropicRequest): boolean {
  if (!Array.isArray(body.tools) || body.tools.length || !Array.isArray(body.messages) || body.messages.length !== 1) return false;
  const message = body.messages[0];
  if (message?.role !== 'user' || !Array.isArray(message.content) || message.content.length !== 1) return false;
  const block = message.content[0];
  return block?.type === 'text' && typeof block.text === 'string'
    && /^(?:The content below is one part of a longer page: [^\n]*\n)?\n?Web page content:\r?\n---\r?\n[\s\S]+\n---\r?\n[\s\S]*\S/.test(block.text);
}

interface Session {
  touched: number;
  // Null session map: unreliable. Null agent entry: known source without ordinary access.
  agents: Map<string, WebFetchSource | null> | null;
}

function remember<T>(entries: Map<string, T>, key: string, value: T, limit: number): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) entries.delete(entries.keys().next().value!);
}

export class WebFetchRouting {
  private readonly sessions = new Map<string, Session>();

  close(): void {
    this.sessions.clear();
  }

  constructor(private readonly rules: WebFetchRules) {}

  warnUnavailable(isAvailable: (target: FavoriteModel) => boolean): void {
    const limit = 3;
    const unavailable = new Set<string>();
    for (const target of this.rules.targets()) {
      const id = `${target.providerId}:${target.modelId}`;
      if (unavailable.has(id) || isAvailable(target)) continue;
      unavailable.add(id);
      if (unavailable.size > limit) continue;
      emitParentNotice(`clodex: WebFetch target ${id} is unavailable. Choose a translated model in this gateway's catalog.`);
    }
    if (unavailable.size > limit) {
      const others = [...unavailable].slice(limit);
      emitParentNotice(`clodex: ${others.length} more unavailable WebFetch targets in web-tools.json: ${others.join(', ')}`);
    }
  }

  observe(body: AnthropicRequest, headers: IncomingHttpHeaders): {
    page?: boolean;
    target?: FavoriteModel;
    bind?: (source: WebFetchSource | null) => void;
  } {
    const header = headers['x-claude-code-session-id'];
    const id = extractClaudeSessionId(body, typeof header === 'string' ? header : undefined);
    const agentHeader = headers['x-claude-code-agent-id'];
    const agent = typeof agentHeader === 'string' ? agentHeader.trim() : '';
    const claudeAgentId = /^[A-Za-z0-9._@-]+$/.test(agent) ? agent.slice(0, 256) : undefined;
    const first = Array.isArray(body.system) ? body.system[0] : undefined;
    const billing = typeof first === 'object' ? first?.text : undefined;
    const kind = claudeCodeRequestClass(headers);
    const subagent = kind === 'subagent' || (typeof billing === 'string'
      && billing.startsWith(CLAUDE_CODE_BILLING_HEADER_PREFIX)
      && /[;\s]cc_is_subagent=true(?:[;\s]|$)/.test(billing.split('\n', 1)[0]!));
    const now = Date.now();
    for (const [key, session] of this.sessions) {
      if (now - session.touched < 24 * 60 * 60_000) break;
      this.sessions.delete(key);
    }
    const invalid = !claudeAgentId && agentHeader !== undefined;
    let agents = id ? this.sessions.get(id)?.agents : null;
    if (id) {
      if (!claudeAgentId && subagent) agents = null;
      if (agents !== undefined) remember(this.sessions, id, { touched: now, agents }, 512);
    }
    if (invalid) agents = null;
    const key = claudeAgentId ?? '';
    // The compaction classifier expects well-formed messages; leave malformed requests to their usual route.
    if (!Array.isArray(body.messages) || body.messages.some(message => typeof message?.content !== 'string'
      && (!Array.isArray(message?.content) || message.content.some(block => !block
        || (block.type === 'text' && typeof block.text !== 'string'))))) return {};
    if (classifyClaudeCodeCompaction(body, claudeCodeCompactionKind(headers), kind).compactRequest) return {};
    if (kind !== 'main' && kind !== 'workflow' && isPageRequest(body)) {
      const known = agents?.get(key);
      if (known === null) return { page: true };
      return { page: true, target: known ? this.rules.targetFor(known) : this.rules.fallback };
    }
    const turn = kind === 'main' || kind === 'subagent' || kind === 'workflow'
      || (kind === undefined && Array.isArray(body.tools) && body.tools.some(tool => tool?.name === 'WebFetch'));
    if (!id || agents === null || !turn) return {};
    if (!agents) {
      agents = new Map();
      remember(this.sessions, id, { touched: now, agents }, 512);
    }
    const participants = agents;
    return { bind: source => remember(participants, key, source, 128) };
  }
}
