import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isAuthorized } from './auth.js';
import {
  capWebFetchOutput, webFetchAddressAllowed, webFetchCredentialError, webFetchFailure,
  webFetchRefreshReason, WebFetchRouting, webFetchUnavailable,
} from '../web-fetch.js';
import type { FavoriteModel } from '../types.js';
import type { WebFetchRules } from '../web-tools.js';
import {
  gatewayAliasTarget,
  formatGatewayAnthropicModels,
  formatOpenAIModels,
  gatewayDisplayName,
  gatewayProviderId,
  supportsDirectOpenAIChatCompletions,
  type GatewayModelOptions,
  type ModelCatalog,
  type ServerModelInfo,
  upstreamModelId,
} from './models.js';
import {
  translateOpenAiRequest,
  generateOpenAiResponse,
  streamOpenAiResponse,
  type OpenAiRequest,
} from '../openai-adapter.js';
import { sendJson, readBody, watchClientDisconnect, clientDisconnected } from '../http-utils.js';
import { relayAnthropicMessages, resolveOAuthRetryReplacement } from '../upstream-forward.js';
import {
  anthropicPromptTooLongMessage,
  estimateAnthropicInputTokens,
} from '../anthropic-endpoints.js';
import { resolveProviderCredential } from '../env.js';
import { oauthRefreshFailureMessage } from '../oauth/refresh-http.js';
import { chatGptPlanTerminalCode, withChatGptPlanErrorHint } from '../chatgpt-plan-errors.js';
import { reportPricingBoundaryCrossing } from '../pricing-boundary.js';
import { routeUnavailableMessage } from '../route-unavailable.js';
import { routeIdentityKey, routeUnavailableRefusal, tagBackstopRefusal, unservedModelMessage } from '../model-refusals.js';
import { unservedModelText } from '../../claude-mod/hooks/tag.js';
import type { AnthropicMessagesEndpoint } from '../anthropic-endpoints.js';
import {
  injectClaudeCodeBillingSystemLine,
  injectClaudeIdentity,
  selectBetaFlags,
} from '../oauth/claude-identity.js';
import {
  getLatestMessagePreview,
  writeInferenceRequestLog,
  writeInferenceResponseErrorLog,
  writeSecureLogLine,
  resetTraceLog,
  writeWebSocketDiagnosticLog,
  writeWebSocketDiagnosticRequestLog,
  type InferenceRequestLogEntry,
} from '../trace-log.js';
import type { LanguageModel } from 'ai';
import { createLanguageModel, isSdkMigratedNpm, maxToolsForNpm } from '../provider-factory.js';
import {
  anthropicErrorType,
  formatUpstreamError,
  isContextLengthExceededError,
  sdkUpstreamErrorDetails,
  upstreamHttpStatus,
} from '../upstream-error.js';
import { resolveContextWindow } from '../context-window.js';
import {
  translateRequest as sdkTranslateRequest,
  streamAnthropicResponse,
  generateAnthropicResponse,
  silenceSdkWarnings,
  anthropicEffortFromRequest,
  extractClaudeAgentIds,
  extractClaudeSessionId,
  isOpenAiOAuthRoute,
  oauthServiceTier,
  type AnthropicRequest,
} from '../sdk-adapter.js';
import { claudeCodeCompactionKind, claudeCodeRequestClass } from '../claude-code-compact-prompt.js';
import { loadContextGuard, refuseOverWindow, type ContextGuard, type ContextGuardVerdict } from '../context-guard-request.js';
import { requiredServerTool, serverToolRefusal } from '../server-tool-refusal.js';
import { withResponsesWebSocketDiagnosticContext } from '../oauth/responses-websocket.js';
import { openCodeGoSessionHeaders } from '../data/opencode-go-models.js';
import { listenTcpServer, tcpListenerUrlHost } from '../listener-ready.js';
import {
  CHATGPT_SIWC_OPENAI_GATEWAY_REFUSAL,
  chatGptSiwcClientRefusal,
  isChatGptSiwcRoute,
} from '../chatgpt-terms.js';

export interface ServerOptions {
  host: string;
  port: number;
  apiKey: string;
  serverPassword: string | null;
  catalog: ModelCatalog;
  webFetch?: WebFetchRules;
  gateway?: GatewayModelOptions;
  /**
   * Saved short alias names (clodex models --alias) accepted as request model
   * ids. Used only to preserve the response `model` echo: an aliased request
   * must be echoed back with the exact id the client sent (see CLAUDE.md's
   * auto-compaction/context-window echo invariant).
   */
  aliasNames?: ReadonlySet<string>;
  /**
   * The same for the OpenAI-format endpoint, whose aliases can differ: one that collides
   * only with a Sign in with ChatGPT id is active there. Defaults to `aliasNames`.
   */
  openAiAliasNames?: ReadonlySet<string>;
  /** When set, append structured debug lines to this file path. */
  debugLogPath?: string;
  /** When set, append privacy-minimal inference routing records as JSONL. */
  inferenceLogPath?: string;
  /** Opt-in request-envelope and WebSocket head-decision diagnostics. */
  webSocketDiagnosticsLogPath?: string;
}

export interface ServerHandle {
  host: string;
  port: number;
  url: string;
  server: Server;
  inferenceLogPath?: string;
  close: () => Promise<void>;
}

type JsonBody = Record<string, any>;

type PLog = (msg: string | (() => string)) => void;
type LanguageModelCache = Map<string, { apiKey: string; languageModel: LanguageModel }>;

function makeServerLog(debugLogPath: string | undefined): PLog {
  if (!debugLogPath) return () => {};
  resetTraceLog(debugLogPath);
  return (msg) => writeSecureLogLine(debugLogPath, typeof msg === 'function' ? msg() : msg);
}

function auditInference(options: ServerOptions, entry: InferenceRequestLogEntry): void {
  if (options.inferenceLogPath) writeInferenceRequestLog(options.inferenceLogPath, entry);
}

function inferenceProvider(model: ServerModelInfo): string {
  return model.providerId ?? String(model.sourceBackend);
}

async function resolveModelApiKey(
  model: ServerModelInfo,
  fallback: string,
  rejectedAccessToken?: string,
): Promise<string> {
  if (model.authType === 'oauth' && model.providerId && model.authRef) {
    let current: string | null;
    try {
      current = rejectedAccessToken === undefined
        ? await resolveProviderCredential(model.providerId, model.authRef)
        : await resolveProviderCredential(
            model.providerId,
            model.authRef,
            undefined,
            { rejectedAccessToken },
          );
    } catch (cause) {
      // A token-endpoint refusal carries a bounded reason and the command that fixes it.
      const reason = oauthRefreshFailureMessage(cause);
      throw new Error(
        `OAuth credential is unavailable for ${model.providerId}${reason ? `: ${reason}` : ''}`,
        { cause },
      );
    }
    if (!current) {
      throw new Error(`OAuth credential is unavailable for ${model.providerId}`);
    }
    model.apiKey = current;
    return current;
  }
  return model.apiKey ?? fallback;
}

function auditSdkError(
  options: ServerOptions,
  requestedModelId: string,
  model: ServerModelInfo,
  err: unknown,
  message: string,
  pageFailure?: ReturnType<typeof webFetchFailure>,
): { statusCode: number; retryAfterSeconds?: number } {
  const details = sdkUpstreamErrorDetails(err);
  const statusCode = details?.statusCode ?? upstreamHttpStatus(err, message);
  if (options.inferenceLogPath && (statusCode >= 400 || pageFailure?.blockedRedirect)) {
    writeInferenceResponseErrorLog(options.inferenceLogPath, {
      modelId: requestedModelId,
      provider: inferenceProvider(model),
      route: 'translated',
      statusCode,
      errorContent: pageFailure?.safeError ?? details?.errorContent ?? message,
      isRetryable: details?.isRetryable,
      attemptCount: details?.attemptCount,
    });
  }
  return { statusCode, retryAfterSeconds: details?.retryAfterSeconds };
}

function openAiEffort(body: JsonBody): string | undefined {
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim()) {
    return body.reasoning_effort.trim();
  }
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === 'object' && typeof reasoning.effort === 'string' && reasoning.effort.trim()) {
    return reasoning.effort.trim();
  }
  return undefined;
}

function webFetchModel(catalog: ModelCatalog, target: FavoriteModel): ServerModelInfo | undefined {
  const model = gatewayAliasTarget(catalog.list(), target);
  return model?.modelFormat === 'openai' && webFetchAddressAllowed(model.apiBaseUrl) ? model : undefined;
}

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  silenceSdkWarnings();
  const languageModelCache: LanguageModelCache = new Map();
  const plog = makeServerLog(options.debugLogPath);
  const contextGuard = loadContextGuard(message => plog(message));

  const webFetch = options.webFetch && new WebFetchRouting(options.webFetch);
  webFetch?.warnUnavailable(target => !!webFetchModel(options.catalog, target));
  const server = createServer((req, res) => {
    void routeRequest(req, res, options, languageModelCache, plog, contextGuard, webFetch);
  });
  if (webFetch) server.once('close', () => webFetch.close());

  const address = await listenTcpServer(server, options.port, options.host);

  return {
    host: options.host,
    port: address.port,
    url: `http://${tcpListenerUrlHost(address.address)}:${address.port}`,
    server,
    inferenceLogPath: options.inferenceLogPath,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    }),
  };
}

async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  modelCache: LanguageModelCache,
  plog: PLog,
  contextGuard: ContextGuard,
  webFetch?: WebFetchRouting,
): Promise<void> {
  try {
    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    plog(`${req.method} ${pathname}`);

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!isAuthorized(toRequest(req), options.serverPassword)) {
      sendJson(res, 401, { error: { message: 'Unauthorized' } });
      return;
    }

    if (req.method === 'GET' && pathname === '/models') {
      sendJson(res, 200, {
        models: options.catalog.list().map(({
          apiKey: _apiKey,
          authRef: _authRef,
          headers: _headers,
          oauthAccountId: _oauthAccountId,
          providerData: _providerData,
          ...rest
        }) => rest),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/anthropic/v1/models') {
      sendJson(res, 200, formatGatewayAnthropicModels(options.catalog.list(), options.gateway));
      return;
    }

    if (req.method === 'GET' && pathname === '/openai/v1/models') {
      // Sign in with ChatGPT models are never offered on the OpenAI-format endpoint.
      sendJson(res, 200, formatOpenAIModels(options.catalog.list().filter(model => !isChatGptSiwcRoute(model))));
      return;
    }

    if (req.method === 'POST' && pathname === '/anthropic/v1/messages') {
      await handleAnthropicMessages(req, res, options, modelCache, plog, contextGuard, webFetch);
      return;
    }

    if (req.method === 'POST' && pathname === '/anthropic/v1/messages/count_tokens') {
      await handleAnthropicCountTokens(req, res, options, plog);
      return;
    }

    if (req.method === 'POST' && pathname === '/openai/v1/chat/completions') {
      await handleOpenAIChatCompletions(req, res, options, modelCache, plog);
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found' } });
  } catch (err) {
    sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
  }
}

/**
 * Whether every client is on this machine, so this machine's managed settings can explain a
 * refusal (`managedPolicyCause`). A network server's clients may be elsewhere.
 */
export function servesOnlyThisMachine(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

async function handleAnthropicMessages(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  modelCache: LanguageModelCache,
  plog: PLog,
  contextGuard: ContextGuard,
  webFetch?: WebFetchRouting,
): Promise<void> {
  const clientAbort = watchClientDisconnect(res);
  const body = await readJson(req);
  if (!body) {
    sendJson(res, 400, { error: { message: 'Invalid JSON body' } });
    return;
  }

  const observation = webFetch?.observe(body as AnthropicRequest, req.headers);
  const target = observation?.target;
  const page = observation?.page;
  // An agent whose prompt still opens with a model tag was routed by nothing; refuse it before
  // the passthrough/translated split.
  const backstop = tagBackstopRefusal(body, 'messages', req.headers, id => {
    // The catalog's own lookup: a Daybreak alias resolves to a copy carrying its program.
    const model = options.catalog.get(id);
    return model && routeIdentityKey(`${gatewayProviderId(model)}:${model.id}`, model.accessPrograms);
  }, servesOnlyThisMachine(options.host) ? undefined : () => null);
  if (backstop) {
    plog(`tagged agent request refused: model=${body.model}`);
    sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: backstop } });
    return;
  }

  const requested = lookupModel(res, options.catalog, body.model, { endpoint: 'messages', headers: req.headers });
  if (!requested) {
    plog(`model not found: ${body.model}`);
    return;
  }
  const model = target ? webFetchModel(options.catalog, target) : requested;
  if (!model) {
    sendJson(res, 400, { error: { message: webFetchUnavailable(target!, 'published') } });
    return;
  }
  if (refuseNonClaudeCodeSiwc(req, res, model, plog)) return;
  const requestId = randomUUID();
  const claudeSessionIdHeader = Array.isArray(req.headers['x-claude-code-session-id'])
    ? req.headers['x-claude-code-session-id'][0]
    : req.headers['x-claude-code-session-id'];
  const claudeSessionId = extractClaudeSessionId(body as AnthropicRequest, claudeSessionIdHeader);
  const claudeAgentIds = extractClaudeAgentIds(req.headers);
  if (options.webSocketDiagnosticsLogPath) {
    writeWebSocketDiagnosticRequestLog(options.webSocketDiagnosticsLogPath, {
      requestId,
      claudeSessionId,
      provider: inferenceProvider(model),
      route: model.modelFormat === 'anthropic' ? 'passthrough' : 'translated',
      headers: req.headers,
      body,
    });
  }

  plog(() => `anthropic-messages model=${body.model} format=${model.modelFormat} npm=${model.npm ?? 'none'} stream=${body.stream}`);

  if (model.modelFormat === 'anthropic') {
    if (model.baseUrl && !/^https?:\/\//i.test(model.baseUrl)) {
      sendJson(res, 400, { error: { message: `Invalid provider baseUrl: must be http:// or https://` } });
      return;
    }
    if (!model.baseUrl) {
      sendJson(res, 400, { error: { message: `Model ${model.id} has no Anthropic baseUrl configured` } });
      return;
    }
    const messagesUrl = `${model.baseUrl}/v1/messages`;
    let apiKey: string;
    try {
      apiKey = await resolveModelApiKey(model, options.apiKey);
    } catch (err) {
      sendJson(res, 401, {
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    const betaHeaderRaw = req.headers['anthropic-beta'];
    const inboundBeta = Array.isArray(betaHeaderRaw) ? betaHeaderRaw.join(',') : betaHeaderRaw;
    const clientWantsStream = Boolean(body.stream);
    const forwardBody: Record<string, unknown> = { ...body, model: upstreamModelId(model) };
    const authType = model.authType ?? 'api';
    const isOAuth = authType === 'oauth';
    const goSessionHeaders = openCodeGoSessionHeaders(model, claudeSessionId);

    observation?.bind?.(model.accessPrograms ? null : { providerId: gatewayProviderId(model), modelId: model.id });
    auditInference(options, {
      requestId,
      modelId: body.model,
      effort: anthropicEffortFromRequest(body as AnthropicRequest) ?? model.defaultEffort,
      claudeSessionId,
      provider: inferenceProvider(model),
      route: 'passthrough',
      requestPreview: page ? undefined : getLatestMessagePreview(body.messages, body.system),
    });

    let effectiveBeta = inboundBeta;
    let claudeCodeSessionId: string | undefined;
    if (isOAuth) {
      const seed = model.providerId ?? upstreamModelId(model);
      const identity = injectClaudeIdentity(forwardBody, model.providerData, seed);
      if (model.providerId === 'claude-code') injectClaudeCodeBillingSystemLine(forwardBody);
      claudeCodeSessionId = identity.sessionId;
      effectiveBeta = selectBetaFlags(forwardBody, upstreamModelId(model), inboundBeta);
    }

    const refreshToken = isOAuth && model.providerId && model.authRef
      ? (rejectedAccessToken: string) => resolveModelApiKey(
          model,
          options.apiKey,
          rejectedAccessToken,
        )
      : undefined;

    plog(() => `anthropic-passthrough → ${messagesUrl} oauth=${isOAuth} stream=${clientWantsStream}`);
    try {
      await relayAnthropicMessages(res, messagesUrl, forwardBody, apiKey, clientWantsStream, {
        inboundBeta: effectiveBeta,
        authType,
        log: page ? undefined : message => plog(message),
        claudeCodeSessionId,
        extraHeaders: { ...model.headers, ...goSessionHeaders },
        refreshToken,
        onTokenRefreshed: refreshed => { model.apiKey = refreshed; },
        signal: clientAbort.signal,
        // Echo the exact requested id when it differs from the upstream id, so
        // clients that key context windows on the response model still resolve.
        responseModelOverride:
          typeof body.model === 'string' && body.model !== upstreamModelId(model)
            ? body.model
            : undefined,
        onUpstreamError: options.inferenceLogPath
          ? (statusCode, errorContent) => writeInferenceResponseErrorLog(options.inferenceLogPath!, {
              requestId,
              modelId: body.model,
              provider: inferenceProvider(model),
              route: 'passthrough',
              statusCode,
              errorContent: page ? undefined : errorContent,
            })
          : undefined,
      });
    } catch (err) {
      // Cancellation is not a failure to report: the client that would read the
      // error is the one that left. Proxy mode makes the same choice.
      if (clientDisconnected(clientAbort.signal)) return;
      throw err;
    }
    return;
  }

  if (model.modelFormat === 'openai') {
    if (!isSdkMigratedNpm(model.npm)) {
      sendJson(res, 400, { error: { message: `No SDK provider for model: ${model.id}` } });
      return;
    }
    // The context-window guard, on by default. Checked first, so with it off nothing else here
    // runs; in `enforce` it decides before any credential or provider work.
    const guardVerdict: ContextGuardVerdict = contextGuard.mode === 'enforce'
      ? refuseOverWindow({
        req,
        res,
        body,
        window: () => resolveContextWindow(upstreamModelId(model), model.contextWindow),
        requestId,
        route: model.id,
        anchors: contextGuard.anchors,
        log: message => plog(message),
      })
      : { refused: false };
    if (guardVerdict.refused) return;
    const serverTool = requiredServerTool(body);
    if (serverTool) {
      plog(`server tool refused: model=${body.model} tool=${serverTool.name}`);
      sendJson(res, 400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: serverToolRefusal(String(body.model), serverTool) },
        request_id: requestId,
      });
      return;
    }
    const recordPromptTokens = guardVerdict.recordPromptTokens;
    const onPromptTokens = (total: number) => {
      reportPricingBoundaryCrossing({
        modelKey: model.id,
        modelLabel: model.name || model.id,
        pricingBoundary: model.pricingBoundary,
        inputTokens: total,
      });
      recordPromptTokens?.(total);
    };
    let apiKey: string;
    try {
      apiKey = await resolveModelApiKey(model, options.apiKey);
    } catch (err) {
      const message = target ? webFetchCredentialError(target, webFetchRefreshReason(err))
        : err instanceof Error ? err.message : String(err);
      sendJson(res, target ? 400 : 401, { error: { message } });
      return;
    }
    if (observation && clientDisconnected(clientAbort.signal)) return;
    observation?.bind?.(model.accessPrograms ? null : { providerId: gatewayProviderId(model), modelId: model.id });
    auditInference(options, {
      requestId,
      modelId: body.model,
      effort: anthropicEffortFromRequest(body as AnthropicRequest) ?? model.defaultEffort,
      claudeSessionId,
      // Use the adapter's route predicate and resolver so this records the same
      // pre-dispatch request intent. It does not prove SDK serialization.
      serviceTier: isOpenAiOAuthRoute(model) ? oauthServiceTier() : undefined,
      provider: inferenceProvider(model),
      route: 'translated',
      requestPreview: page ? undefined : getLatestMessagePreview(body.messages, body.system),
    });
    const npmMaxTools = maxToolsForNpm(model.npm);
    const toolCount = Array.isArray((body as Record<string, unknown>).tools) ? ((body as Record<string, unknown>).tools as unknown[]).length : 0;
    if (npmMaxTools !== undefined && toolCount > npmMaxTools) {
      plog(`tools truncated: ${toolCount} → ${npmMaxTools} (provider limit)`);
    }
    const openAiOAuth = isOpenAiOAuthRoute(model);
    const params = sdkTranslateRequest(body as unknown as AnthropicRequest, model.npm!, {
      defaultEffort: anthropicEffortFromRequest(body as AnthropicRequest) ? undefined : model.defaultEffort,
      openAiOAuth,
      claudeSessionId,
      compactionKind: claudeCodeCompactionKind(req.headers),
      requestClass: claudeCodeRequestClass(req.headers),
      reasoningMetadata: {
        providerId: model.providerId,
        apiBaseUrl: model.apiBaseUrl,
        supportedParameters: model.supportedParameters,
        reasoning: model.reasoning,
        interleavedReasoningField: model.interleavedReasoningField,
        compatibility: model.compatibility,
        upstreamModelId: upstreamModelId(model),
      },
      maxTools: npmMaxTools,
      log: page ? undefined : plog,
    });
    if (target) capWebFetchOutput(params);
    const goSdkSessionHeaders = openCodeGoSessionHeaders(model, claudeSessionId);
    if (goSdkSessionHeaders) params.headers = { ...params.headers, ...goSdkSessionHeaders };
    const clientWantsStream = Boolean(body.stream);
    // Use the display name in the response model field when masking is on — Claude
    // Desktop shows the response model field in its status bar chip, so this surfaces
    // human-readable names ("Grok 4.3 (xAI)") instead of the reversed gateway IDs.
    const responseModelId = target ? body.model : getResponseModelId(body.model, model, options);

    plog(() => `sdk npm=${model.npm} upstream=${upstreamModelId(model)} responseModel=${responseModelId} stream=${clientWantsStream}`);

    let sdkAttempt = 0;
    for (;;) {
      try {
        const languageModel = await getOrInitLanguageModel(
          modelCache,
          model,
          model.npm!,
          model.apiBaseUrl,
          apiKey,
          options.webSocketDiagnosticsLogPath,
          Boolean(target),
        );
        if (clientWantsStream) {
          const writeStreamChunk = (chunk: string) => {
            if (!res.headersSent) {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
              });
            }
            res.write(chunk);
          };
          await withResponsesWebSocketDiagnosticContext(
            { requestId, claudeSessionId, ...claudeAgentIds },
            () => streamAnthropicResponse(languageModel, params, responseModelId, writeStreamChunk, undefined, {
              abortSignal: clientAbort.signal,
              initialInputTokens: estimateAnthropicInputTokens(body),
              onPromptTokens,
            }),
          );
          if (!res.headersSent) writeStreamChunk('');
          res.end();
        } else {
          // ChatGPT/Codex OAuth routes only ever answer as SSE (the WebSocket fetch
          // returns text/event-stream unconditionally), so stream internally and
          // collect the result instead of issuing a non-streaming SDK request.
          const anthropicResponse = await withResponsesWebSocketDiagnosticContext(
            { requestId, claudeSessionId, ...claudeAgentIds },
            () => generateAnthropicResponse(languageModel, params, responseModelId, {
              forceStream: openAiOAuth,
              abortSignal: clientAbort.signal,
              onPromptTokens,
            }),
          );
          sendJson(res, 200, anthropicResponse);
        }
        break;
      } catch (err) {
        // A cancelled request has no client left to answer, and the abort is
        // not an upstream failure worth recording as one.
        if (clientDisconnected(clientAbort.signal)) break;
        const message = formatUpstreamError(err);
        const details = sdkUpstreamErrorDetails(err);
        const candidateStatus = details?.statusCode ?? upstreamHttpStatus(err, message);
        // A plan error OpenAI documents as final: no resend here, none by the client.
        const planErrorCode = chatGptPlanTerminalCode(err);
        let refreshFailure: string | undefined;
        const replacement = await resolveOAuthRetryReplacement(
          openAiOAuth && planErrorCode === undefined,
          candidateStatus,
          sdkAttempt,
          res.headersSent,
          apiKey,
          rejectedAccessToken => resolveModelApiKey(model, options.apiKey, rejectedAccessToken),
          error => { refreshFailure = target ? webFetchRefreshReason(error) : oauthRefreshFailureMessage(error); },
        );
        if (replacement) {
          apiKey = replacement;
          sdkAttempt += 1;
          plog('sdk oauth credential replaced after 401; retrying once');
          continue;
        }
        const failure = page ? webFetchFailure(err, candidateStatus, target, {
          oauth: model.authType === 'oauth', refreshFailure, planErrorCode, transportCode: details?.transportCode,
        }) : undefined;
        const safeError = failure?.safeError;
        const { retryAfterSeconds } = auditSdkError(options, body.model, model, err, message, failure);
        const status = failure?.clientStatus ?? candidateStatus;
        const contextLengthExceeded = candidateStatus === 400
          && isContextLengthExceededError(err, message);
        const reason = failure?.clientMessage ?? message;
        const clientMessage = planErrorCode !== undefined
          ? withChatGptPlanErrorHint(reason)
          : refreshFailure && !target
            ? `${message} — OAuth credential is unavailable: ${refreshFailure}`
            : contextLengthExceeded
              ? anthropicPromptTooLongMessage(
                  body,
                  resolveContextWindow(upstreamModelId(model), model.contextWindow),
                ) + (target ? ` (WebFetch target ${target.providerId}:${target.modelId})` : '')
              : reason;
        plog(safeError ?? `sdk error npm=${model.npm} upstream=${upstreamModelId(model)}: ${message}`);
        if (!res.headersSent) {
          if (contextLengthExceeded) {
            sendJson(res, 400, {
              type: 'error',
              error: { type: 'invalid_request_error', message: clientMessage },
              request_id: requestId,
            });
          } else {
            if (planErrorCode !== undefined) res.setHeader('x-should-retry', 'false');
            else if (retryAfterSeconds !== undefined) res.setHeader('retry-after', String(retryAfterSeconds));
            sendJson(res, status === 500 || failure?.blockedRedirect ? 502 : status, { error: { message: clientMessage } });
          }
        } else {
          const errorType = anthropicErrorType(status, details?.transportCode);
          res.write(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: errorType, message: clientMessage },
            ...(contextLengthExceeded ? { request_id: requestId } : {}),
          })}\n\n`);
          res.end();
        }
        break;
      }
    }
    return;
  }

  sendJson(res, 400, { error: { message: `Unsupported model format: ${model.modelFormat}` } });
}

/**
 * `POST /anthropic/v1/messages/count_tokens`.
 *
 * Claude Code preflights its token accounting here, so the gateway has to
 * answer it on every launch mode that points ANTHROPIC_BASE_URL at this server
 * (`clodex server --endpoint`, the clodex-claude wrapper's endpoint gateway).
 * The routing rule is the one the adapter proxy already applies in
 * `src/proxy.ts`: speaking the Messages API is not the same question as
 * implementing count_tokens. A translated (SDK) model has no such endpoint at
 * all, and an Anthropic-format model whose upstream documents none is marked
 * with an explicit `supportsCountTokens: false`. Both answer from the shared
 * local estimator. An unset or `true` capability keeps forwarding, so a custom
 * Anthropic-compatible endpoint that does implement it is unaffected.
 */
async function handleAnthropicCountTokens(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  plog: PLog,
): Promise<void> {
  const clientAbort = watchClientDisconnect(res);
  const body = await readJson(req);
  if (!body) {
    sendJson(res, 400, { error: { message: 'Invalid JSON body' } });
    return;
  }

  const model = lookupModel(res, options.catalog, body.model, { endpoint: 'count_tokens', headers: req.headers });
  if (!model) {
    plog(`model not found: ${body.model}`);
    return;
  }
  if (refuseNonClaudeCodeSiwc(req, res, model, plog)) return;

  // Keep the sibling messages route's format contract: a catalog entry this
  // server cannot serve must not be answered with a token count either.
  if (model.modelFormat !== 'anthropic' && model.modelFormat !== 'openai') {
    sendJson(res, 400, { error: { message: `Unsupported model format: ${model.modelFormat}` } });
    return;
  }

  if (model.modelFormat !== 'anthropic' || model.compatibility?.supportsCountTokens === false) {
    const inputTokens = estimateAnthropicInputTokens(body);
    plog(() => `token-count: local estimate model=${body.model} input_tokens=${inputTokens}`);
    res.setHeader('x-relay-token-count-source', 'local-estimate');
    sendJson(res, 200, { input_tokens: inputTokens });
    return;
  }

  if (model.baseUrl && !/^https?:\/\//i.test(model.baseUrl)) {
    sendJson(res, 400, { error: { message: `Invalid provider baseUrl: must be http:// or https://` } });
    return;
  }
  if (!model.baseUrl) {
    sendJson(res, 400, { error: { message: `Model ${model.id} has no Anthropic baseUrl configured` } });
    return;
  }

  let apiKey: string;
  try {
    apiKey = await resolveModelApiKey(model, options.apiKey);
  } catch (err) {
    sendJson(res, 401, {
      error: { message: err instanceof Error ? err.message : String(err) },
    });
    return;
  }

  const betaHeaderRaw = req.headers['anthropic-beta'];
  const inboundBeta = Array.isArray(betaHeaderRaw) ? betaHeaderRaw.join(',') : betaHeaderRaw;
  const authType = model.authType ?? 'api';
  const isOAuth = authType === 'oauth';
  const forwardBody: Record<string, unknown> = { ...body, model: upstreamModelId(model) };
  const refreshToken = isOAuth && model.providerId && model.authRef
    ? (rejectedAccessToken: string) => resolveModelApiKey(
        model,
        options.apiKey,
        rejectedAccessToken,
      )
    : undefined;

  const countTokensUrl = `${model.baseUrl}/v1/messages/count_tokens`;
  plog(() => `anthropic-count-tokens → ${countTokensUrl} oauth=${isOAuth}`);
  try {
    await relayAnthropicMessages(res, countTokensUrl, forwardBody, apiKey, false, {
      inboundBeta,
      authType,
      log: message => plog(message),
      extraHeaders: model.headers,
      refreshToken,
      onTokenRefreshed: refreshed => { model.apiKey = refreshed; },
      signal: clientAbort.signal,
    });
  } catch (err) {
    if (clientDisconnected(clientAbort.signal)) return;
    throw err;
  }
}

async function handleOpenAIChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  modelCache: LanguageModelCache,
  plog: PLog,
): Promise<void> {
  const clientAbort = watchClientDisconnect(res);
  const body = await readJson(req);
  if (!body) {
    sendJson(res, 400, { error: { message: 'Invalid JSON body' } });
    return;
  }

  // Resolved against the catalog without Sign in with ChatGPT models, so an id serves the
  // model /openai/v1/models advertises for it. An id that only a Sign in with ChatGPT model
  // answers to (raw, canonical, masked or alias) is refused, before any credential is read
  // or upstream contacted.
  const openAiCatalog = options.catalog.openAi ?? options.catalog;
  const fullMatch = typeof body.model === 'string' && !openAiCatalog.get(body.model)
    ? options.catalog.get(body.model)
    : undefined;
  if (isChatGptSiwcRoute(fullMatch)) {
    plog(`chatgpt model refused on the OpenAI-format endpoint: ${body.model}`);
    sendJson(res, 403, { error: { message: CHATGPT_SIWC_OPENAI_GATEWAY_REFUSAL, type: 'permission_error' } });
    return;
  }
  const model = lookupModel(res, openAiCatalog, body.model);
  if (!model) return;
  // Reached when the catalog has no OpenAI-side view (one built by createModelCatalog).
  if (isChatGptSiwcRoute(model)) {
    sendJson(res, 403, { error: { message: CHATGPT_SIWC_OPENAI_GATEWAY_REFUSAL, type: 'permission_error' } });
    return;
  }

  // An OpenAI-format body carries no Claude metadata block, so the session id can
  // only come from the header Claude Code sends. Absent one, openCodeGoSessionHeaders
  // falls back to its stable per-process id — Go rejects a request with no session
  // header at all, on this route exactly as on /v1/messages.
  const openAiSessionIdHeader = Array.isArray(req.headers['x-claude-code-session-id'])
    ? req.headers['x-claude-code-session-id'][0]
    : req.headers['x-claude-code-session-id'];
  const goSessionHeaders = openCodeGoSessionHeaders(model, openAiSessionIdHeader);

  if (supportsDirectOpenAIChatCompletions(model)) {
    if (model.completionsUrl && !/^https?:\/\//i.test(model.completionsUrl)) {
      sendJson(res, 400, { error: { message: `Invalid provider completionsUrl: must be http:// or https://` } });
      return;
    }
    if (!model.completionsUrl) {
      sendJson(res, 400, { error: { message: `Model ${model.id} has no completionsUrl configured` } });
      return;
    }
    const completionsUrl = model.completionsUrl;
    let apiKey: string;
    try {
      apiKey = await resolveModelApiKey(model, options.apiKey);
    } catch (err) {
      sendJson(res, 401, {
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    // The client may have addressed the model via a gateway alias or saved
    // short alias — the upstream API only knows its own wire id.
    const forwardBody = body.model === upstreamModelId(model) ? body : { ...body, model: upstreamModelId(model) };
    auditInference(options, {
      modelId: body.model,
      effort: openAiEffort(body),
      provider: inferenceProvider(model),
      route: 'passthrough',
      requestPreview: getLatestMessagePreview(body.messages, body.system),
    });
    const isOAuth = model.authType === 'oauth';
    const refreshToken = isOAuth && model.providerId && model.authRef
      ? (rejectedAccessToken: string) => resolveModelApiKey(
          model,
          options.apiKey,
          rejectedAccessToken,
        )
      : undefined;
    try {
      await relayAnthropicMessages(res, completionsUrl, forwardBody, apiKey, Boolean(body.stream), {
        authType: model.authType ?? 'api',
        extraHeaders: { ...model.headers, ...goSessionHeaders },
        refreshToken,
        onTokenRefreshed: refreshed => { model.apiKey = refreshed; },
        signal: clientAbort.signal,
        onUpstreamError: options.inferenceLogPath
          ? (statusCode, errorContent) => writeInferenceResponseErrorLog(options.inferenceLogPath!, {
              modelId: body.model,
              provider: inferenceProvider(model),
              route: 'passthrough',
              statusCode,
              errorContent,
            })
          : undefined,
      });
    } catch (err) {
      if (clientDisconnected(clientAbort.signal)) return;
      throw err;
    }
    return;
  }

  // SDK Translation Path
  const npm = model.npm || (model.modelFormat === 'anthropic' ? '@ai-sdk/anthropic' : undefined);
  if (!npm) {
    sendJson(res, 400, { error: { message: `No SDK provider for model: ${model.id}` } });
    return;
  }

  let apiKey: string;
  try {
    apiKey = await resolveModelApiKey(model, options.apiKey);
  } catch (err) {
    sendJson(res, 401, {
      error: { message: err instanceof Error ? err.message : String(err) },
    });
    return;
  }
  auditInference(options, {
    modelId: body.model,
    effort: openAiEffort(body),
    serviceTier: isOpenAiOAuthRoute(model) ? oauthServiceTier() : undefined,
    provider: inferenceProvider(model),
    route: 'translated',
    requestPreview: getLatestMessagePreview(body.messages, body.system),
  });
  const baseURL = model.modelFormat === 'anthropic' ? model.baseUrl : model.apiBaseUrl;
  const openAiOAuth = isOpenAiOAuthRoute(model);
  const params = translateOpenAiRequest(body as unknown as OpenAiRequest, { openAiOAuth });
  if (goSessionHeaders) params.headers = { ...params.headers, ...goSessionHeaders };
  const clientWantsStream = Boolean(body.stream);
  const responseModelId = getResponseModelId(
    body.model,
    model,
    options,
    options.openAiAliasNames ?? options.aliasNames,
  );

  plog(() => `sdk-openai npm=${npm} upstream=${upstreamModelId(model)} responseModel=${responseModelId} stream=${clientWantsStream}`);

  let sdkAttempt = 0;
  for (;;) {
    try {
      const languageModel = await getOrInitLanguageModel(
        modelCache,
        model,
        npm,
        baseURL,
        apiKey,
      );
      if (clientWantsStream) {
        const writeStreamChunk = (chunk: string) => {
          if (!res.headersSent) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Connection': 'keep-alive',
            });
          }
          res.write(chunk);
        };
        await streamOpenAiResponse(languageModel, params, responseModelId, writeStreamChunk, {
          abortSignal: clientAbort.signal,
        });
        if (!res.headersSent) writeStreamChunk('');
        res.end();
      } else {
        // ChatGPT/Codex OAuth routes only ever answer as SSE (the WebSocket fetch
        // returns text/event-stream unconditionally), so stream internally and
        // collect the result instead of issuing a non-streaming SDK request.
        const response = await generateOpenAiResponse(languageModel, params, responseModelId, {
          forceStream: openAiOAuth,
          abortSignal: clientAbort.signal,
        });
        sendJson(res, 200, response);
      }
      break;
    } catch (err) {
      if (clientDisconnected(clientAbort.signal)) break;
      const message = formatUpstreamError(err);
      const details = sdkUpstreamErrorDetails(err);
      const candidateStatus = details?.statusCode ?? upstreamHttpStatus(err, message);
      let refreshFailure: string | undefined;
      const replacement = await resolveOAuthRetryReplacement(
        openAiOAuth,
        candidateStatus,
        sdkAttempt,
        res.headersSent,
        apiKey,
        rejectedAccessToken => resolveModelApiKey(model, options.apiKey, rejectedAccessToken),
        error => { refreshFailure = oauthRefreshFailureMessage(error); },
      );
      if (replacement) {
        apiKey = replacement;
        sdkAttempt += 1;
        plog('sdk oauth credential replaced after 401; retrying once');
        continue;
      }
      const { statusCode: status, retryAfterSeconds } = auditSdkError(options, body.model, model, err, message);
      plog(`sdk error npm=${model.npm} upstream=${upstreamModelId(model)}: ${message}`);
      if (!res.headersSent) {
        if (retryAfterSeconds !== undefined) res.setHeader('retry-after', String(retryAfterSeconds));
        sendJson(res, status === 500 ? 502 : status, {
          error: { message: refreshFailure ? `${message} — OAuth credential is unavailable: ${refreshFailure}` : message },
        });
      } else {
        res.write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error', code: status } })}\n\n`);
        res.end();
      }
      break;
    }
  }
}

/** Anthropic-format half of the Claude-Code-only boundary; true when it answered. */
function refuseNonClaudeCodeSiwc(
  req: IncomingMessage,
  res: ServerResponse,
  model: ServerModelInfo,
  plog: PLog,
): boolean {
  const refusal = chatGptSiwcClientRefusal(model, req.headers['user-agent']);
  if (!refusal) return false;
  plog(`chatgpt model refused: ${model.id} client is not Claude Code`);
  sendJson(res, 403, { type: 'error', error: { type: 'permission_error', message: refusal } });
  return true;
}

/** The Anthropic-format request a refusal answers; absent for OpenAI-format clients. */
interface AnthropicRefusalContext {
  endpoint: AnthropicMessagesEndpoint;
  headers: IncomingMessage['headers'];
}

function lookupModel(
  res: ServerResponse,
  catalog: ModelCatalog,
  modelId: unknown,
  anthropic?: AnthropicRefusalContext,
): ServerModelInfo | null {
  if (typeof modelId !== 'string') {
    sendJson(res, 400, { error: { message: 'Request body must include a model string' } });
    return null;
  }

  const model = catalog.get(modelId);
  if (!model) {
    const refusal = catalog.refusal?.(modelId);
    let message: string;
    if (refusal) {
      message = anthropic
        ? routeUnavailableRefusal(modelId, refusal, anthropic.endpoint, anthropic.headers)
        : routeUnavailableMessage(modelId, refusal);
    } else {
      message = anthropic
        ? unservedModelMessage(modelId, anthropic.endpoint, anthropic.headers)
        : unservedModelText(modelId);
    }
    sendJson(res, 400, { error: { message } });
    return null;
  }

  return model;
}

async function getOrInitLanguageModel(
  modelCache: LanguageModelCache,
  model: ServerModelInfo,
  npm: string,
  baseURL: string | undefined,
  apiKey: string,
  webSocketDiagnosticsLogPath?: string,
  refuseRedirects = false,
): Promise<LanguageModel> {
  // A Daybreak alias and its plain target share every other field, so without
  // the program here whichever is asked for first decides what both send.
  const cacheKey = [
    model.providerId ?? model.sourceBackend,
    model.id,
    upstreamModelId(model),
    npm,
    baseURL ?? '',
    model.accessPrograms?.cyber ?? '',
    refuseRedirects,
  ].join('\x1f');
  let cached = modelCache.get(cacheKey);
  if (!cached || cached.apiKey !== apiKey) {
    const languageModel = await createLanguageModel({
      npm,
      modelId: upstreamModelId(model),
      apiKey,
      baseURL,
      providerId: model.providerId ?? model.sourceBackend,
      authType: model.authType,
      oauthAccountId: model.oauthAccountId,
      chatGptBackend: model.chatGptBackend,
      headers: model.headers,
      useResponsesLite: model.useResponsesLite,
      preferWebSockets: model.preferWebSockets,
      compatibility: model.compatibility,
      accessPrograms: model.accessPrograms,
      ...(refuseRedirects ? { refuseRedirects } : {}),
      onWebSocketDiagnostic: webSocketDiagnosticsLogPath
        ? event => writeWebSocketDiagnosticLog(webSocketDiagnosticsLogPath, event)
        : undefined,
    });
    cached = { apiKey, languageModel };
    modelCache.set(cacheKey, cached);
  }
  return cached.languageModel;
}

function getResponseModelId(
  bodyModel: unknown,
  model: ServerModelInfo,
  options: ServerOptions,
  aliasNames: ReadonlySet<string> | undefined = options.aliasNames,
): string {
  // Echo invariant: a saved short alias is echoed back verbatim even when masking
  // is on, so the id a client sees back is the id it sent. The window lookup itself
  // does not read the response body — see `.claude/docs/claude-code-internals.md`.
  if (typeof bodyModel === 'string' && aliasNames?.has(bodyModel)) return bodyModel;
  return options.gateway?.maskGatewayIds
    ? gatewayDisplayName(model, options.gateway)
    : (typeof bodyModel === 'string' ? bodyModel : model.id);
}

async function readJson(req: IncomingMessage): Promise<JsonBody | null> {
  try {
    const raw = await readBody(req);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, sanitizeIncomingHeaderValue(item));
    } else if (value !== undefined) {
      headers.set(name, sanitizeIncomingHeaderValue(value));
    }
  }

  return new Request('http://localhost/', { headers });
}

/** HTTP headers cannot contain CR/LF — common when a multi-line secret is pasted into a client. */
function sanitizeIncomingHeaderValue(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}
