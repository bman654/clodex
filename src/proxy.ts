// src/proxy.ts — Local Anthropic-to-OpenAI translation proxy
// Adapted from cucoleadan/opencode-cowork-proxy (MIT)
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { readBody, extractApiKey, sendJson, watchClientDisconnect, clientDisconnected } from './http-utils.js';
import { formatAnthropicModelEntry, formatAnthropicModelList } from './server/models.js';
import {
  claudeCodeClientModelId,
  normalizeRouteLookupId,
  stripOneMContextSuffix,
} from './context-model-id.js';
import { reportPricingBoundaryCrossing } from './pricing-boundary.js';
import {
  routeIdentityKey,
  routeUnavailableRefusal,
  tagBackstopRefusal,
  unservedModelMessage,
  type RouteIdentity,
} from './model-refusals.js';
import { passesWithoutRoute } from '../claude-mod/hooks/tag.js';
import type { BridgeRoutes } from './claude-mod-bridge.js';
import { catalogBridgeRoutes, publishGatewayBridge } from './gateway-bridge.js';
import type { AccessPrograms, CyberAccessProgram } from './daybreak.js';
import {
  getProxyDebugLogPath,
  INFERENCE_PROGRESS_INTERVAL_MS,
  redactTraceLine,
  resetTraceLog,
  writeInferenceResponseLifecycleLog,
  writeInferenceResponseErrorLog,
  writeWebSocketDiagnosticLog,
} from './trace-log.js';
import {
  isThreadContinuation,
  relayAnthropicMessages,
  resolveOAuthRetryReplacement,
  THREAD_UNSUPPORTED_BODY,
  upstreamHoldsThreads,
  UpstreamUnreachableError,
} from './upstream-forward.js';
import {
  CLAUDE_CODE_CLI_VERSION,
  injectClaudeCodeBillingSystemLine,
  injectClaudeIdentity,
  selectBetaFlags,
} from './oauth/claude-identity.js';
import { createLanguageModel, isSdkMigratedNpm, maxToolsForNpm } from './provider-factory.js';
import { randomUUID } from 'node:crypto';
import {
  isOpenAiOAuthRoute,
  oauthServiceTier,
  translateRequest as sdkTranslateRequest,
  streamAnthropicResponse,
  generateAnthropicResponse,
  extractClaudeAgentIds,
  extractClaudeSessionId,
  sdkTranslationErrorSignature,
  silenceSdkWarnings,
} from './sdk-adapter.js';
import {
  capWebFetchOutput, webFetchAddressAllowed, webFetchCredentialError, webFetchFailure,
  webFetchRefreshReason, WebFetchRouting, webFetchUnavailable,
} from './web-fetch.js';
import type { WebFetchRules } from './web-tools.js';
import type { FavoriteModel } from './types.js';
import { claudeCodeCompactionKind, claudeCodeRequestClass } from './claude-code-compact-prompt.js';
import { loadContextGuard, refuseOverWindow, type ContextGuardVerdict } from './context-guard-request.js';
import {
  anthropicErrorType,
  formatUpstreamError,
  isContextLengthExceededError,
  sdkUpstreamErrorDetails,
  upstreamHttpStatus,
} from './upstream-error.js';
import {
  anthropicMessagesEndpoint,
  anthropicPromptTooLongMessage,
  estimateAnthropicInputTokens,
} from './anthropic-endpoints.js';
import { withResponsesWebSocketDiagnosticContext } from './oauth/responses-websocket.js';
import { openCodeGoSessionHeaders } from './data/opencode-go-models.js';
import { resolveContextWindow } from './context-window.js';
import { listenTcpServer } from './listener-ready.js';
import type { ModelRuntimeCompatibility } from './model-runtime-compatibility.js';
import type { ChatGptBackend } from './registry/provider-kind.js';
import { chatGptSiwcClientRefusal } from './chatgpt-terms.js';
import { requiredServerTool, serverToolRefusal } from './server-tool-refusal.js';
import { oauthRefreshFailureMessage } from './oauth/refresh-http.js';
import { chatGptPlanTerminalCode, withChatGptPlanErrorHint } from './chatgpt-plan-errors.js';

type ProxyLog = (message: string | (() => string)) => void;

// Claude Code aborts a streaming response after ~180s without a single SSE byte.
// When an OpenAI model streams a large tool-call argument, the SDK delivers
// thousands of `tool-input-delta` parts that Relay must buffer (they are only
// flushed as one `input_json_delta` once the call completes so the input can be
// sanitized) — so the client sees dead air and disconnects mid-argument. While
// upstream is still actively delivering parts but no real output has been
// written, emit an Anthropic `ping` SSE event to keep the client's read-idle
// timer warm. Gated on recent upstream activity so a genuine upstream stall is
// still surfaced by the SDK idle watchdog rather than masked by pings forever.
const STREAM_KEEPALIVE_INTERVAL_MS = 20_000;
const STREAM_KEEPALIVE_PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const INTERNAL_ADAPTER_KEEPALIVE_TIMEOUT_MS = 60_000;

function createTranslationLifecycle(
  logPath: string | undefined,
  requestId: string | undefined,
  claudeSessionId: string | undefined,
  modelId: string,
  provider: string,
) {
  if (!logPath || !requestId) return undefined;

  const startedAt = Date.now();
  let firstPartAt: number | undefined;
  let lastPartAt: number | undefined;
  let lastPartType: string | undefined;
  let lastOutputAt: number | undefined;
  let sdkParts = 0;
  let translatedBytes = 0;
  let translatedChunks = 0;
  let stopped = false;
  let dispatched = false;

  const write = (
    event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
    extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
  ) => writeInferenceResponseLifecycleLog(logPath, {
    event,
    requestId,
    claudeSessionId,
    modelId,
    provider,
    route: 'translated',
    ...extra,
  });
  const snapshot = (now: number) => ({
    phase: !dispatched
      ? 'preparing_translation' as const
      : sdkParts === 0
        ? 'waiting_for_sdk' as const
        : 'translating' as const,
    durationMs: now - startedAt,
    sdkParts,
    ...(lastPartAt !== undefined ? { sdkIdleMs: now - lastPartAt } : {}),
    translatedBytes,
    translatedChunks,
    ...(lastOutputAt !== undefined ? { outputIdleMs: now - lastOutputAt } : {}),
    ...(lastPartType ? { lastPartType } : {}),
  });
  const timer = setInterval(() => {
    if (!stopped) write('translation_progress', snapshot(Date.now()));
  }, INFERENCE_PROGRESS_INTERVAL_MS);
  timer.unref();

  return {
    dispatched() {
      if (stopped || dispatched) return;
      dispatched = true;
      write('translation_dispatched', snapshot(Date.now()));
    },
    onPart(partType: string) {
      const now = Date.now();
      sdkParts += 1;
      lastPartAt = now;
      lastPartType = partType;
      if (firstPartAt === undefined) {
        firstPartAt = now;
        write('translation_started', {
          durationMs: now - startedAt,
          sdkParts,
          lastPartType,
        });
      }
    },
    onOutput(chunk: string) {
      translatedBytes += Buffer.byteLength(chunk);
      translatedChunks += 1;
      lastOutputAt = Date.now();
    },
    complete() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      write('translation_completed', snapshot(Date.now()));
    },
    cancel() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      write('translation_cancelled', snapshot(Date.now()));
    },
    fail(errorType: string, errorSignature?: string, errorCode?: string) {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      write('translation_failed', {
        ...snapshot(Date.now()),
        errorType,
        errorSignature,
        errorCode,
      });
    },
  };
}

function appendSecureLog(logPath: string, line: string): void {
  const redacted = redactTraceLine(line);
  try {
    const fd = openSync(logPath, 'a', 0o600);
    try {
      writeSync(fd, `${new Date().toISOString()} ${redacted}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${redacted}\n`);
    } catch { /* ignore */ }
  }
}

function makeProxyLog(debug: boolean, logPath?: string): ProxyLog {
  if (!debug) return () => {};
  const path = logPath ?? getProxyDebugLogPath();
  resetTraceLog(path);
  return (message) => {
    const line = typeof message === 'function' ? message() : message;
    appendSecureLog(path, line);
  };
}

// ── HTTP server ─────────────────────────────────────────────────────

function anthropicError(res: ServerResponse, status: number, message: string, requestId?: string) {
  sendJson(res, status, {
    type: 'error',
    error: { type: anthropicErrorType(status), message },
    ...(requestId ? { request_id: requestId } : {}),
  });
}

export interface ProxyHandle {
  port: number;
  token: string;
  /** What this gateway serves and refuses, as clodex's Claude Code mod reads it. */
  bridgeRoutes?: BridgeRoutes;
  close: () => void;
}

/**
 * A single entry in a proxy catalog.
 * aliasId: the id advertised in /v1/models (must start with 'claude-' or 'anthropic-')
 * realModelId: the actual model id sent to the upstream provider
 * upstreamUrl: full chat-completions URL (openai) or base URL without /v1 (anthropic)
 * apiKey: per-route upstream key. SDK routes may intentionally be empty for
 * anonymous free providers; passthrough and Cloud Code routes still require it.
 */
export interface ProxyRoute {
  aliasId: string;
  catalogModelId?: string;
  realModelId: string;
  displayName: string;
  upstreamUrl: string;
  apiKey: string;
  modelFormat: 'anthropic' | 'openai';
  contextWindow?: number;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  npm?: string;      // OpenCode api.npm — when SDK-migrated, routes via the adapter
  baseURL?: string;  // base URL for openai-compatible / openrouter SDK providers
  providerId?: string;
  authType?: 'api' | 'oauth' | 'none';
  oauthAccountId?: string;
  providerData?: Record<string, unknown>;
  /** ChatGPT-plan backend for an OAuth route (Codex sign-in or Sign in with ChatGPT). */
  chatGptBackend?: ChatGptBackend;
  /** Resolves the current OAuth token before dispatch and once more after an upstream HTTP 401. */
  refreshToken?: (rejectedAccessToken?: string) => Promise<string | null>;
  supportedParameters?: string[];
  reasoning?: boolean;
  interleavedReasoningField?: string;
  /** Backend capability: model requires the Responses-Lite request shape (x-openai-internal-codex-responses-lite). */
  useResponsesLite?: boolean;
  /** Backend capability: model must use the WebSocket Responses transport instead of HTTP. */
  preferWebSockets?: boolean;
  /** Provider-neutral per-model wire quirks. */
  compatibility?: ModelRuntimeCompatibility;
  /** Static headers sent on every upstream request (e.g. a plan/auth-tracking header a custom endpoint requires). */
  headers?: Record<string, string>;
  /** Access programs the ChatGPT Codex catalog offers this account for the model. */
  cyberAccessPrograms?: CyberAccessProgram[];
  /** Responses `access_programs` to send; set only on the route copy of a Daybreak alias. */
  accessPrograms?: AccessPrograms;
}

/**
 * Produce a gateway-discovery-safe alias for a model id.
 * Claude Code's gateway discovery only shows ids starting with 'claude' or 'anthropic'.
 * claude-* ids are returned unchanged; everything else gets an 'anthropic-{providerId}__' prefix.
 * Uses stable provider id (slug), not display name — renaming a provider does not break aliases.
 */
export function aliasModelId(realId: string, providerId: string): string {
  if (realId.startsWith('claude-')) return realId;
  const sanitized = providerId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `anthropic-${sanitized}__${realId}`;
}

/** Resolve catalog alias when Claude Code or legacy registry ids differ by prefix/suffix. */
function lookupRoute(byAlias: Map<string, ProxyRoute>, id: string): ProxyRoute | undefined {
  return byAlias.get(normalizeRouteLookupId(id));
}

/** Short alias name → route id, resolvable in request bodies alongside route aliasIds. */
export interface ProxyModelAlias {
  name: string;
  /** Exact spelling retained in configuration, used only for diagnostics and blocking. */
  savedName?: string;
  /** All exact saved spellings represented by this canonical alias. Never routed. */
  sourceNames?: string[];
  routeId?: string;
  unavailableReason?: string;
  /** Daybreak program this alias sends; its route is copied so the target model stays plain. */
  accessPrograms?: AccessPrograms;
}

function configuredAliasLookupNames(alias: ProxyModelAlias): string[] {
  const sourceNames = [
    alias.name,
    ...(alias.savedName === undefined ? [] : [alias.savedName]),
    ...(alias.sourceNames ?? []),
  ];
  return [...new Set(sourceNames.flatMap(name => {
    const trimmed = name.trim();
    return trimmed === name ? [name] : [name, trimmed];
  }))].map(normalizeRouteLookupId);
}

export type WebFetchRelay = ReturnType<WebFetchRouting['observe']> & { selected?: ProxyRoute };

export function webFetchRoute(routes: ProxyRoute[], byAlias: Map<string, ProxyRoute>, target: FavoriteModel): ProxyRoute | undefined {
  const route = routes.find(candidate => candidate.providerId === target.providerId
    && candidate.catalogModelId === target.modelId && candidate.modelFormat !== 'anthropic'
    && lookupRoute(byAlias, candidate.aliasId) === candidate);
  return webFetchAddressAllowed(route?.baseURL) ? route : undefined;
}

/** Multi-model proxy: routes each request by body.model to the correct upstream. */
export async function startProxyCatalog(
  routes: ProxyRoute[],
  defaultAliasId: string,
  debug = false,
  inferenceLogPath?: string,
  debugLogPath?: string,
  webSocketDiagnosticsLogPath?: string,
  modelAliases?: ProxyModelAlias[],
  options: {
    /**
     * Whether this gateway publishes its own endpoint bridge file. The proxy-mode MITM, which
     * fronts it, publishes one for its own port instead.
     */
    publishBridge?: boolean;
    webFetch?: WebFetchRules;
    webFetchRelay?: Map<string, WebFetchRelay>;
  } = {},
): Promise<ProxyHandle> {
  const proxyToken = randomUUID();
  silenceSdkWarnings();

  if (routes.length === 0) {
    throw new Error('Proxy catalog requires at least one route');
  }

  const webFetch = options.webFetch && new WebFetchRouting(options.webFetch);
  const byAlias = new Map(routes.map(r => [normalizeRouteLookupId(r.aliasId), r]));
  const configuredAliasNames = new Set(
    (modelAliases ?? []).flatMap(configuredAliasLookupNames),
  );
  const unavailableAliasReasons = new Map(
    (modelAliases ?? [])
      .filter(alias => alias.unavailableReason !== undefined)
      .flatMap(alias => configuredAliasLookupNames(alias).map(name => (
        [name, alias.unavailableReason!] as const
      ))),
  );
  for (const alias of modelAliases ?? []) {
    if (alias.routeId === undefined || alias.unavailableReason !== undefined) continue;
    const route = lookupRoute(byAlias, alias.routeId);
    const aliasId = normalizeRouteLookupId(alias.name);
    if (route && !byAlias.has(aliasId)) {
      byAlias.set(aliasId, alias.accessPrograms ? { ...route, accessPrograms: alias.accessPrograms } : route);
    }
  }
  webFetch?.warnUnavailable(target => !!webFetchRoute(routes, byAlias, target));
  const defaultRoute = lookupRoute(byAlias, defaultAliasId) ?? routes[0]!;
  /** A configured clodex id or alias this launch cannot serve: refused, never answered by fallback. */
  const isConfiguredButUnavailable = (id: string): boolean => {
    const key = normalizeRouteLookupId(id);
    return key.startsWith('clodex:') || configuredAliasNames.has(key);
  };
  /**
   * The route a request for `id` is served on: its own, or the launch model's when `id` is a Claude
   * id with no route (an agent run on `haiku` goes out as claude-haiku-…). `undefined` when the
   * request is refused. The request path below makes the same three decisions in the same order.
   */
  const servingRoute = (id: string): ProxyRoute | undefined => {
    const route = lookupRoute(byAlias, id);
    if (route) return route;
    if (isConfiguredButUnavailable(id)) return undefined;
    return passesWithoutRoute('endpoint', normalizeRouteLookupId(id)) ? defaultRoute : undefined;
  };
  // The tag backstop compares a follow-up's tag with the model the agent runs on by the route each
  // is actually served on, the launch-model fallback included: a native Haiku agent on a one-model
  // Qwen launch runs on Qwen, so a follow-up tagged for Qwen names its own model. A Daybreak alias's
  // copy carries its program, so it is a different route from its plain target.
  const routeIdentity: RouteIdentity = id => {
    const route = servingRoute(id);
    return route && routeIdentityKey(route.aliasId, route.accessPrograms);
  };
  const bridgeRoutes = catalogBridgeRoutes(
    byAlias,
    new Set(routes.map(route => normalizeRouteLookupId(route.aliasId))),
    new Map([...configuredAliasNames].map(name => [name, unavailableAliasReasons.get(name)] as const)),
  );

  const plog = makeProxyLog(debug, debugLogPath);
  const contextGuard = loadContextGuard(message => plog(message));

  const onRejection = (reason: unknown) => {
    plog(() => `Unhandled Rejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
  };
  const onException = (error: Error) => {
    plog(() => `Uncaught Exception: ${error.stack || error.message}`);
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);

  const modelsPayload = JSON.stringify(
    formatAnthropicModelList(
      routes.map(r => ({ id: r.aliasId, name: r.displayName, contextWindow: r.contextWindow })),
    ),
  );

  const server = createServer(async (req, res) => {
    plog(() => `${req.method} ${req.url}`);

    // HEAD / — health check ping from Claude Code
    if (req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return;
    }

    // GET /v1/models — Claude Code validates the model on startup and populates /model picker
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
      const modelPathMatch = req.url.match(/^\/v1\/models\/([^?]+)/);
      if (modelPathMatch) {
        const id = decodeURIComponent(modelPathMatch[1]);
        const route = lookupRoute(byAlias, id);
        if (route) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatAnthropicModelEntry(route.aliasId, route.displayName, route.contextWindow)));
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'not_found_error', message: `Model '${id}' not found` } }));
        }
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(modelsPayload);
      }
      return;
    }

    const messagesEndpoint = anthropicMessagesEndpoint(req.url);

    // Anthropic message creation and token counting are distinct endpoints.
    if (req.method === 'POST' && messagesEndpoint) {
      const inboundKey = extractApiKey(req);
      if (inboundKey !== proxyToken) {
        anthropicError(res, 401, 'Invalid proxy token');
        return;
      }

      const clientAbort = watchClientDisconnect(res);

      let anthropicBody: any;
      try {
        const raw = await readBody(req);
        anthropicBody = JSON.parse(raw);
      } catch {
        anthropicError(res, 400, 'Invalid JSON body');
        return;
      }

      const relayRequestIdRaw = req.headers['x-relay-request-id'];
      const relayRequestId = Array.isArray(relayRequestIdRaw) ? relayRequestIdRaw[0] : relayRequestIdRaw;
      let observation: WebFetchRelay | undefined;
      if (messagesEndpoint === 'messages') {
        if (options.webFetchRelay) {
          observation = relayRequestId ? options.webFetchRelay.get(relayRequestId) : undefined;
          if (!observation || !relayRequestId) {
            anthropicError(res, 400, 'Missing WebFetch routing decision.');
            return;
          }
          options.webFetchRelay.delete(relayRequestId);
        } else {
          observation = webFetch?.observe(anthropicBody, req.headers);
        }
      }

      // An agent whose prompt still opens with a model tag was routed by nothing; refuse it
      // before any route, the launch-model fallback included, can answer it.
      const backstop = tagBackstopRefusal(anthropicBody, messagesEndpoint, req.headers, routeIdentity);
      if (backstop) {
        plog(() => `tagged agent request refused: model=${anthropicBody.model}`);
        anthropicError(res, 400, backstop);
        return;
      }

      const originalModel = anthropicBody.model;
      const clientWantsStream = Boolean(anthropicBody.stream);

      // Per-request route resolution: look up the alias, fall back to default
      const resolvedRoute = typeof originalModel === 'string'
        ? lookupRoute(byAlias, originalModel)
        : undefined;
      const configuredModelUnavailable = typeof originalModel === 'string'
        && isConfiguredButUnavailable(originalModel);
      if (!resolvedRoute && configuredModelUnavailable) {
        anthropicError(
          res,
          400,
          routeUnavailableRefusal(
            originalModel,
            unavailableAliasReasons.get(normalizeRouteLookupId(originalModel)),
            messagesEndpoint,
            req.headers,
          ),
        );
        return;
      }
      // The launch model answers an id this launch has no route for only when it is certainly
      // Anthropic's: an endpoint launch has no path to Anthropic, and a Claude id the session still
      // names (an agent run on `haiku` goes out as claude-haiku-…) has to be answered by something.
      // Anything else — a removed alias, `claude-review` included — is refused, never answered by
      // a different model.
      if (
        !resolvedRoute
        && !observation?.selected
        && typeof originalModel === 'string'
        // The same key the route lookup uses, so `models/claude-haiku-5-5` passes as it did.
        && !passesWithoutRoute('endpoint', normalizeRouteLookupId(originalModel))
      ) {
        plog(() => `unserved model refused: model=${originalModel}`);
        anthropicError(res, 400, unservedModelMessage(originalModel, messagesEndpoint, req.headers));
        return;
      }
      const requested = resolvedRoute ?? defaultRoute;
      const target = observation?.target;
      const page = observation?.page;
      const route = !target ? requested : options.webFetchRelay ? observation?.selected : webFetchRoute(routes, byAlias, target);
      if (!route) {
        anthropicError(res, 400, webFetchUnavailable(target!, 'active'));
        return;
      }
      // Sign in with ChatGPT models serve Claude Code only (see chatgpt-terms.ts). Checked
      // on the RESOLVED route, so an alias, a clodex: id and the default-route fallback are
      // all covered, and before anything — token counting included — is answered.
      const siwcRefusal = chatGptSiwcClientRefusal(route, req.headers['user-agent']);
      if (siwcRefusal) {
        plog(() => `chatgpt route refused: model=${originalModel} client is not Claude Code`);
        anthropicError(res, 403, siwcRefusal);
        return;
      }
      // The identity a translated response reports. A request that named a
      // route we honoured keeps its public id: substituting the canonical id broke
      // auto-compaction for patched/alias ids in the field. (The window lookup does
      // not read the response body in 2.1.261 — see
      // `.claude/docs/claude-code-internals.md` — so keep this for identity
      // consistency, not because the client parses it.)
      // On a default-route fallback, report the answering/default model rather
      // than the unresolved requested id. Built-in Anthropic-format fallback is
      // routine in this PR, so the translated path must make that identity explicit.
      const responseModelId = (target || resolvedRoute) && typeof originalModel === 'string'
        ? originalModel
        : route.realModelId;
      // Anthropic-format is not the same question as "implements
      // count_tokens". Before third-party anthropic-format routes existed the
      // local path was the only one ever taken; now a route whose upstream
      // documents no token-counting endpoint would forward the count and
      // answer Claude Code's token accounting with a 404. Only an explicit
      // `false` diverts — an unset capability keeps forwarding, so a custom
      // Anthropic-compatible endpoint that does implement it is unaffected.
      if (
        messagesEndpoint === 'count_tokens'
        && (route.modelFormat !== 'anthropic'
          || route.compatibility?.supportsCountTokens === false)
      ) {
        const inputTokens = estimateAnthropicInputTokens(anthropicBody);
        plog(() => `token-count: local estimate model=${originalModel} input_tokens=${inputTokens}`);
        res.setHeader('x-relay-token-count-source', 'local-estimate');
        sendJson(res, 200, { input_tokens: inputTokens });
        return;
      }

      // The context-window guard, on by default. Checked first, so with it off nothing else here
      // runs; in `enforce` it decides before any credential or provider work.
      const guardVerdict: ContextGuardVerdict = contextGuard.mode === 'enforce'
        && messagesEndpoint === 'messages'
        && route.modelFormat !== 'anthropic'
        && isSdkMigratedNpm(route.npm)
        ? refuseOverWindow({
          req,
          res,
          body: anthropicBody,
          window: () => resolveContextWindow(route.realModelId, route.contextWindow),
          requestId: relayRequestId,
          route: route.aliasId,
          anchors: contextGuard.anchors,
          log: message => plog(message),
        })
        : { refused: false };
      if (guardVerdict.refused) return;
      const serverTool = messagesEndpoint === 'messages'
        && route.modelFormat !== 'anthropic'
        && isSdkMigratedNpm(route.npm)
        ? requiredServerTool(anthropicBody)
        : undefined;
      if (serverTool) {
        plog(() => `server tool refused: model=${originalModel} tool=${serverTool.name}`);
        anthropicError(res, 400, serverToolRefusal(responseModelId, serverTool), relayRequestId);
        return;
      }
      const recordPromptTokens = guardVerdict.recordPromptTokens;
      const onPromptTokens = (total: number) => {
        reportPricingBoundaryCrossing({
          modelKey: route.aliasId,
          modelLabel: route.displayName || route.aliasId,
          pricingBoundary: route.pricingBoundary,
          inputTokens: total,
        });
        recordPromptTokens?.(total);
      };

      let apiKey = route.apiKey;
      if (route.authType === 'oauth' && route.refreshToken) {
        try {
          const current = await route.refreshToken();
          if (observation && clientDisconnected(clientAbort.signal)) return;
          if (!current) throw new Error('credential is missing');
          apiKey = current;
          route.apiKey = current;
        } catch (err) {
          plog(() => page ? 'WebFetch OAuth credential unavailable'
            : `oauth credential unavailable: ${err instanceof Error ? err.message : String(err)}`);
          // A token-endpoint refusal carries a bounded reason and the command that fixes it.
          const reason = target ? webFetchRefreshReason(err) : oauthRefreshFailureMessage(err);
          if (target) anthropicError(res, 400, webFetchCredentialError(target, reason));
          else anthropicError(res, 401, reason ? `OAuth credential is unavailable: ${reason}` : 'OAuth credential is unavailable');
          return;
        }
      }
      const upstreamUrl = route.upstreamUrl;
      const routeAuthType = route.authType ?? 'api';

      // Record the tier clodex resolved for this route before dispatch. This is
      // requested intent; the provider SDK may still omit it during serialization.
      const loggedTier = isOpenAiOAuthRoute(route) ? oauthServiceTier() : undefined;
      plog(() =>
        `POST /v1/messages - alias=${originalModel} route=${route.realModelId} format=${route.modelFormat} key=${routeAuthType === 'none' ? 'none' : apiKey ? `len:${apiKey.length}` : 'MISSING'}`
        + (loggedTier ? ` tier=${loggedTier}` : ''),
      );

      const usesSdkAdapter = isSdkMigratedNpm(route.npm);

      if (messagesEndpoint === 'count_tokens') {
        if (!apiKey && routeAuthType !== 'none') {
          anthropicError(res, 401, 'Missing API key');
          return;
        }

        const betaHeaderRaw = req.headers['anthropic-beta'];
        const inboundBeta = Array.isArray(betaHeaderRaw) ? betaHeaderRaw.join(',') : betaHeaderRaw;
        const forwardBody = { ...anthropicBody, model: route.realModelId };
        const targetUrl = `${upstreamUrl}/v1/messages/count_tokens`;
        const isOAuth = routeAuthType === 'oauth';
        try {
          await relayAnthropicMessages(res, targetUrl, forwardBody, apiKey, false, {
            inboundBeta,
            authType: routeAuthType,
            log: message => plog(message),
            extraHeaders: route.headers,
            refreshToken: route.refreshToken,
            onTokenRefreshed: refreshed => { route.apiKey = refreshed; },
            signal: clientAbort.signal,
          });
        } catch (err) {
          if (clientDisconnected(clientAbort.signal)) return;
          const message = err instanceof UpstreamUnreachableError ? err.message : String(err);
          plog(() => `anthropic token-count error: ${message}`);
          anthropicError(res, 502, message);
        }
        return;
      }

      // A thread continuation carries only the messages after Claude Code's
      // anchor. Only Anthropic's own API, reached by raw passthrough, holds the
      // rest; any other upstream, and any translated route (the SDK does not
      // send `thread`), would answer the fragment as if it were the whole
      // conversation. Refuse it here, before any format branch, with the code
      // Claude Code answers by resending the full history.
      const holdsThreads = route.modelFormat === 'anthropic' && upstreamHoldsThreads(upstreamUrl);
      if (!holdsThreads && isThreadContinuation(anthropicBody)) {
        plog(() => `thread continuation refused: route=${route.realModelId} upstream does not hold threads`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(THREAD_UNSUPPORTED_BODY);
        return;
      }

      if (!apiKey && routeAuthType !== 'none' && !usesSdkAdapter) {
        anthropicError(res, 401, 'Missing API key');
        return;
      }

      if (observation?.bind && route.providerId && route.catalogModelId) {
        observation.bind(route.accessPrograms ? null : { providerId: route.providerId, modelId: route.catalogModelId });
      }

      // ── Anthropic passthrough ───────────────────────────────────────
      // Forward raw Anthropic body (with real model id) directly to the upstream.
      // No translation needed — the upstream speaks Anthropic natively.
      if (route.modelFormat === 'anthropic') {
        const betaHeaderRaw = req.headers['anthropic-beta'];
        const inboundBeta = Array.isArray(betaHeaderRaw) ? betaHeaderRaw.join(',') : betaHeaderRaw;
        const forwardBody = { ...anthropicBody, model: route.realModelId };
        const targetUrl = `${upstreamUrl}/v1/messages`;
        const isOAuth = routeAuthType === 'oauth';

        let effectiveBeta = inboundBeta;
        let claudeCodeSessionId: string | undefined;
        const inboundSessionRaw = req.headers['x-claude-code-session-id'];
        const goSessionHeaders = openCodeGoSessionHeaders(
          { providerId: route.providerId, baseUrl: upstreamUrl },
          extractClaudeSessionId(
            anthropicBody,
            Array.isArray(inboundSessionRaw) ? inboundSessionRaw[0] : inboundSessionRaw,
          ),
        );
        if (isOAuth) {
          // Identity injection and beta selection for Claude Code OAuth.
          const seed = route.providerId ?? route.realModelId;
          const identity = injectClaudeIdentity(forwardBody, route.providerData, seed);
          if (route.providerId === 'claude-code') injectClaudeCodeBillingSystemLine(forwardBody);
          claudeCodeSessionId = identity.sessionId;
          effectiveBeta = selectBetaFlags(forwardBody, route.realModelId, inboundBeta);
          plog(() => `anthropic-oauth: model=${route.realModelId}, beta=${effectiveBeta}`);
          plog(() => `anthropic-oauth headers: user-agent=claude-cli/${CLAUDE_CODE_CLI_VERSION} x-app=cli session-header=${claudeCodeSessionId ? 'set' : 'missing'}`);
        } else {
          plog(() => `anthropic-passthrough: model=${route.realModelId}, stream=${clientWantsStream}`);
        }

        try {
          await relayAnthropicMessages(res, targetUrl, forwardBody, apiKey, clientWantsStream, {
            inboundBeta: effectiveBeta,
            authType: routeAuthType,
            log: page ? undefined : message => plog(message),
            claudeCodeSessionId,
            extraHeaders: { ...route.headers, ...goSessionHeaders },
            refreshToken: route.refreshToken,
            onTokenRefreshed: refreshed => { route.apiKey = refreshed; },
            signal: clientAbort.signal,
            // A route selected through a clodex: id or short alias must echo the
            // exact requested id back, or patched Claude Code misses the alias
            // context-window key and can skip auto-compaction.
            //
            // Only when the alias actually resolved. On the default-route
            // fallback the requested id names no route we honoured, so echoing
            // it would report the request's identity as the answering model —
            // the client would believe it reached a model it never reached, and
            // would key its context window off that phantom id.
            responseModelOverride:
              resolvedRoute
                && typeof originalModel === 'string'
                && originalModel !== route.realModelId
                ? originalModel
                : undefined,
            // An upstream that holds no threads must not hand Claude Code an id
            // it would anchor the next request on.
            anchorSafeMessageIds: !holdsThreads,
            onUpstreamError: inferenceLogPath
              ? (statusCode, errorContent) => writeInferenceResponseErrorLog(inferenceLogPath, {
                  modelId: originalModel,
                  provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
                  route: 'passthrough',
                  statusCode,
                  errorContent: page ? undefined : errorContent,
                })
              : undefined,
          });
        } catch (err) {
          if (clientDisconnected(clientAbort.signal)) return;
          const message = err instanceof UpstreamUnreachableError ? err.message : String(err);
          plog(() => page ? 'WebFetch passthrough failed' : `anthropic-passthrough error: ${message}`);
          anthropicError(res, 502, message);
        }
        return;
      }

      // ── SDK-backed providers (Vercel AI SDK) ────────────────────────
      // OpenCode-assigned npm packages route through the SDK, which owns wire
      // format, endpoint selection, and provider quirks.
      if (usesSdkAdapter) {
        const openAiOAuth = isOpenAiOAuthRoute(route);
        const claudeSessionIdHeader = Array.isArray(req.headers['x-claude-code-session-id'])
          ? req.headers['x-claude-code-session-id'][0]
          : req.headers['x-claude-code-session-id'];
        const claudeSessionId = extractClaudeSessionId(anthropicBody, claudeSessionIdHeader);
        const claudeAgentIds = extractClaudeAgentIds(req.headers);
        const translationLifecycle = createTranslationLifecycle(
          inferenceLogPath,
          relayRequestId,
          claudeSessionId,
          originalModel,
          route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
        );
        const runSdkRequest = async (): Promise<void> => {
          const params = sdkTranslateRequest(anthropicBody, route.npm!, {
            openAiOAuth,
            claudeSessionId,
            compactionKind: claudeCodeCompactionKind(req.headers),
            requestClass: claudeCodeRequestClass(req.headers),
            maxTools: maxToolsForNpm(route.npm),
            log: page ? undefined : plog,
            reasoningMetadata: {
              providerId: route.providerId,
              apiBaseUrl: route.baseURL,
              supportedParameters: route.supportedParameters,
              reasoning: route.reasoning,
              interleavedReasoningField: route.interleavedReasoningField,
              compatibility: route.compatibility,
              upstreamModelId: route.realModelId,
            },
          });
          if (target) capWebFetchOutput(params);
          const goSdkSessionHeaders = openCodeGoSessionHeaders(
            { providerId: route.providerId, baseUrl: route.baseURL },
            claudeSessionId,
          );
          if (goSdkSessionHeaders) params.headers = { ...params.headers, ...goSdkSessionHeaders };
          plog(() =>
            `sdk: npm=${route.npm} model=${route.realModelId}, stream=${clientWantsStream}, ` +
            `tools=${anthropicBody.tools?.length ?? 0}, msgs=${params.messages.length}`,
          );
          const model = await createLanguageModel({
            npm: route.npm!,
            modelId: route.realModelId,
            apiKey,
            baseURL: route.baseURL,
            providerId: route.providerId ?? route.aliasId,
            authType: route.authType,
            oauthAccountId: route.oauthAccountId,
            providerData: route.providerData,
            chatGptBackend: route.chatGptBackend,
            headers: route.headers,
            useResponsesLite: route.useResponsesLite,
            preferWebSockets: route.preferWebSockets,
            compatibility: route.compatibility,
            accessPrograms: route.accessPrograms,
            ...(target ? { refuseRedirects: true } : {}),
            onDebug: page ? undefined : (msg: string) => plog(() => msg),
            onWebSocketDiagnostic: webSocketDiagnosticsLogPath
              ? event => writeWebSocketDiagnosticLog(webSocketDiagnosticsLogPath, event)
              : undefined,
          });
          translationLifecycle?.dispatched();
          if (clientWantsStream) {
            // Internal override (primarily a test seam / operational tuning knob).
            const keepAliveMs =
              Number(process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS) || STREAM_KEEPALIVE_INTERVAL_MS;
            let lastDownstreamWriteAt = Date.now();
            let lastUpstreamPartAt = Date.now();
            const writeStreamChunk = (chunk: string) => {
              translationLifecycle?.onOutput(chunk);
              if (!res.headersSent) {
                res.writeHead(200, {
                  'Content-Type': 'text/event-stream',
                  'Cache-Control': 'no-cache',
                  'Connection': 'keep-alive',
                });
              }
              lastDownstreamWriteAt = Date.now();
              res.write(chunk);
            };
            // Heartbeat: while upstream keeps delivering parts but nothing has
            // been written downstream for a full interval (a large tool-call
            // argument being buffered), emit a ping so Claude Code's ~180s
            // read-idle timeout does not fire mid-argument. Deliberately does
            // NOT go through translationLifecycle.onOutput so diagnostic
            // outputIdleMs still reflects the real buffering gap.
            const keepAlive = setInterval(() => {
              if (res.writableEnded || !res.headersSent) return;
              const now = Date.now();
              const outputIdleMs = now - lastDownstreamWriteAt;
              const upstreamIdleMs = now - lastUpstreamPartAt;
              if (outputIdleMs >= keepAliveMs && upstreamIdleMs < keepAliveMs) {
                lastDownstreamWriteAt = now;
                res.write(STREAM_KEEPALIVE_PING);
                plog(() => `stream keepalive ping: output idle ${outputIdleMs}ms, upstream active (${upstreamIdleMs}ms since last part)`);
              }
            }, keepAliveMs);
            keepAlive.unref();
            try {
              await withResponsesWebSocketDiagnosticContext(
                { requestId: relayRequestId, claudeSessionId, ...claudeAgentIds, omitHistoryDump: page },
                () => streamAnthropicResponse(
                  model,
                  params,
                  responseModelId,
                  writeStreamChunk,
                  page ? undefined : plog,
                  {
                    onPart: partType => {
                      lastUpstreamPartAt = Date.now();
                      translationLifecycle?.onPart(partType);
                    },
                    onPromptTokens,
                    initialInputTokens: estimateAnthropicInputTokens(anthropicBody),
                    abortSignal: clientAbort.signal,
                  },
                ),
              );
            } finally {
              clearInterval(keepAlive);
            }
            translationLifecycle?.complete();
            if (!res.headersSent) writeStreamChunk('');
            res.end();
          } else {
            // ChatGPT's Codex backend (OpenAI OAuth) rejects non-streaming requests
            // outright ("Stream must be set to true"), so always stream internally
            // for it and collect the result, regardless of what the client asked for.
            const anthropicResponse = await withResponsesWebSocketDiagnosticContext(
              { requestId: relayRequestId, claudeSessionId, ...claudeAgentIds, omitHistoryDump: page },
              () => generateAnthropicResponse(
                model,
                params,
                responseModelId,
                {
                  forceStream: openAiOAuth,
                  abortSignal: clientAbort.signal,
                  onPart: partType => translationLifecycle?.onPart(partType),
                  onPromptTokens,
                },
              ),
            );
            translationLifecycle?.onOutput(JSON.stringify(anthropicResponse));
            translationLifecycle?.complete();
            sendJson(res, 200, anthropicResponse);
          }
        };

        let sdkAttempt = 0;
        const handleSdkError = async (
          err: unknown,
        ): Promise<'retry' | 'cancelled' | 'done'> => {
          if (clientDisconnected(clientAbort.signal)) {
            translationLifecycle?.cancel();
            return 'cancelled';
          }
          const message = formatUpstreamError(err);
          const details = sdkUpstreamErrorDetails(err);
          const upstreamStatus = details?.statusCode ?? upstreamHttpStatus(err, message);
          // A plan error OpenAI documents as final: no resend here, none by the client.
          const planErrorCode = chatGptPlanTerminalCode(err);
          let refreshFailure: string | undefined;
          const replacement = await resolveOAuthRetryReplacement(
            openAiOAuth && planErrorCode === undefined,
            upstreamStatus,
            sdkAttempt,
            res.headersSent,
            apiKey,
            route.refreshToken,
            error => { refreshFailure = target ? webFetchRefreshReason(error) : oauthRefreshFailureMessage(error); },
          );
          if (replacement) {
            apiKey = replacement;
            route.apiKey = replacement;
            sdkAttempt += 1;
            plog(() => 'sdk oauth credential replaced after 401; retrying once');
            return 'retry';
          }
          translationLifecycle?.fail(
            err instanceof Error ? err.name : 'UpstreamError',
            sdkTranslationErrorSignature(err),
            details?.transportCode,
          );
          const contextLengthExceeded = upstreamStatus === 400
            && isContextLengthExceededError(err, message);
          const failure = page ? webFetchFailure(err, upstreamStatus, target, {
            oauth: route.authType === 'oauth', refreshFailure, planErrorCode, transportCode: details?.transportCode,
          }) : undefined;
          const { safeError, blockedRedirect } = failure ?? {};
          const status = failure?.clientStatus ?? upstreamStatus;
          const reason = failure?.clientMessage ?? message;
          const clientMessage = planErrorCode !== undefined
            ? withChatGptPlanErrorHint(reason)
            : refreshFailure && !target
              ? `${message} — OAuth credential is unavailable: ${refreshFailure}`
              : contextLengthExceeded
                ? anthropicPromptTooLongMessage(
                    anthropicBody,
                    resolveContextWindow(route.realModelId, route.contextWindow),
                  ) + (target ? ` (WebFetch target ${target.providerId}:${target.modelId})` : '')
                : reason;
          plog(() => safeError ?? `sdk error: ${message}${details?.errorContent ? ` — body: ${details.errorContent}` : ''}`);
          if (inferenceLogPath && (upstreamStatus >= 400 || blockedRedirect)) {
            writeInferenceResponseErrorLog(inferenceLogPath, {
              ...(relayRequestId ? { requestId: relayRequestId } : {}),
              modelId: originalModel,
              provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
              route: 'translated',
              statusCode: upstreamStatus,
              errorContent: safeError ?? details?.errorContent ?? message,
              isRetryable: details?.isRetryable,
              attemptCount: details?.attemptCount,
            });
          }
          if (!res.headersSent) {
            if (planErrorCode !== undefined) {
              res.setHeader('x-should-retry', 'false');
            } else if (details?.retryAfterSeconds !== undefined) {
              res.setHeader('retry-after', String(details.retryAfterSeconds));
            }
            anthropicError(
              res,
              status === 500 || blockedRedirect ? 502 : status,
              clientMessage,
              contextLengthExceeded ? (relayRequestId ?? randomUUID()) : undefined,
            );
          } else {
            const errorType = anthropicErrorType(status, details?.transportCode);
            res.write(`event: error\ndata: ${JSON.stringify({
              type: 'error',
              error: { type: errorType, message: clientMessage },
              ...(contextLengthExceeded ? { request_id: relayRequestId ?? randomUUID() } : {}),
            })}\n\n`);
            res.end();
          }
          return 'done';
        };

        for (;;) {
          try {
            await runSdkRequest();
            break;
          } catch (err) {
            const outcome = await handleSdkError(err);
            if (outcome === 'retry') continue;
            if (outcome === 'cancelled') return;
            break;
          }
        }
        return;
      }

      // Non-anthropic route without a registered SDK npm — misconfigured route.
      anthropicError(res, 500, `No SDK provider configured for model ${originalModel} (npm=${route.npm ?? 'none'})`);
      return;
    }

    // Everything else → 404
    anthropicError(res, 404, `Unknown endpoint: ${req.method} ${req.url}`);
  });
  server.keepAliveTimeout = INTERNAL_ADAPTER_KEEPALIVE_TIMEOUT_MS;

  let address: AddressInfo;
  try {
    address = await listenTcpServer(server, 0, '127.0.0.1');
  } catch (error) {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
    throw error;
  }
  plog(() =>
    `started on port ${address.port}, catalog=${routes.length} model(s), default=${defaultRoute.aliasId}`,
  );
  const bridge = options.publishBridge === false
    ? null
    : publishGatewayBridge('endpoint', address.port, 'route-id', bridgeRoutes);
  return {
    port: address.port,
    token: proxyToken,
    bridgeRoutes,
    close: () => {
      webFetch?.close();
      bridge?.remove();
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onException);
      server.close();
    },
  };
}

/** Per-model metadata the single-model wrapper carries onto its route. */
export interface SingleModelProxyOptions {
  npm?: string;
  baseURL?: string;
  upstreamModelId?: string;
  providerId?: string;
  authType?: 'api' | 'oauth' | 'none';
  oauthAccountId?: string;
  providerData?: Record<string, unknown>;
  chatGptBackend?: ChatGptBackend;
  /** OAuth token source; see `oauthRouteRefreshToken`. Without it the launch token never refreshes. */
  refreshToken?: ProxyRoute['refreshToken'];
  modelFormat?: 'anthropic' | 'openai';
  supportedParameters?: string[];
  reasoning?: boolean;
  interleavedReasoningField?: string;
  useResponsesLite?: boolean;
  preferWebSockets?: boolean;
  compatibility?: ModelRuntimeCompatibility;
  headers?: Record<string, string>;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  cyberAccessPrograms?: CyberAccessProgram[];
}

/**
 * The route the single-model wrapper hands to the catalog. Exported because this
 * literal is where a field silently stops being carried: it has no spread, so a
 * property omitted here reaches the runtime as `undefined` with nothing failing.
 */
export function singleModelProxyRoute(
  completionsUrl: string,
  modelId: string,
  contextWindow?: number,
  sdk?: SingleModelProxyOptions,
  apiKey?: string,
): ProxyRoute {
  const bareModelId = stripOneMContextSuffix(modelId);
  return {
    aliasId: claudeCodeClientModelId(modelId, contextWindow),
    realModelId: sdk?.upstreamModelId ?? bareModelId,
    displayName: bareModelId,
    upstreamUrl: completionsUrl,
    apiKey: apiKey ?? '',
    modelFormat: sdk?.modelFormat ?? 'openai',
    contextWindow,
    pricingBoundary: sdk?.pricingBoundary,
    npm: sdk?.npm,
    baseURL: sdk?.baseURL,
    providerId: sdk?.providerId,
    authType: sdk?.authType,
    refreshToken: sdk?.refreshToken,
    oauthAccountId: sdk?.oauthAccountId,
    providerData: sdk?.providerData,
    chatGptBackend: sdk?.chatGptBackend,
    supportedParameters: sdk?.supportedParameters,
    reasoning: sdk?.reasoning,
    interleavedReasoningField: sdk?.interleavedReasoningField,
    useResponsesLite: sdk?.useResponsesLite,
    preferWebSockets: sdk?.preferWebSockets,
    compatibility: sdk?.compatibility,
    headers: sdk?.headers,
    cyberAccessPrograms: sdk?.cyberAccessPrograms,
  };
}

export function startProxy(
  completionsUrl: string,
  modelId: string,
  debug = false,
  contextWindow?: number,
  sdk?: SingleModelProxyOptions,
  apiKey?: string,
): Promise<ProxyHandle> {
  const route = singleModelProxyRoute(completionsUrl, modelId, contextWindow, sdk, apiKey);
  return startProxyCatalog([route], route.aliasId, debug);
}
