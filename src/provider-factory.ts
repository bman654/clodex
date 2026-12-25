// Maps an OpenCode provider's `npm` package (the field providers.ts already
// reads) to a Vercel AI SDK LanguageModel instance. The SDK owns wire format,
// endpoint selection, and provider quirks.
import type { LanguageModel } from 'ai';
import { wrapLanguageModel, extractReasoningMiddleware } from 'ai';
import {
  VERTEX_ANTHROPIC_NPM,
  CODEX_RESPONSES_LITE_VERSION,
  CODEX_RESPONSES_LITE_WS_URL,
  CHATGPT_SIWC_API_BASE_URL,
  CHATGPT_SIWC_RESPONSES_WS_URL,
} from './constants.js';
import { extractOpenAiAccountId } from './oauth/openai.js';
import {
  createResponsesWebSocketFetch,
  type ResponsesWebSocketDiagnosticEvent,
} from './oauth/responses-websocket.js';
import {
  CLAUDE_CODE_USER_AGENT,
  injectClaudeIdentity,
} from './oauth/claude-identity.js';
import { isCredentialBearingHeader } from './credential-headers.js';
import { withAccessPrograms, type AccessPrograms } from './daybreak.js';
import { OLLAMA_CLOUD_PROVIDER_ID } from './data/ollama-cloud-models.js';
import type { ChatGptBackend } from './registry/provider-kind.js';
import { siwcAccountPartition } from './oauth/chatgpt-siwc.js';
import { asNonRetryableChatGptPlanError } from './chatgpt-plan-errors.js';
import {
  transformOpenAiCompatibleRequestBody,
  type ModelRuntimeCompatibility,
} from './model-runtime-compatibility.js';

/** Models that must use /v1/responses instead of /v1/chat/completions. */
const RESPONSES_ONLY_PREFIXES = [
  'gpt-5-codex',
  'gpt-5-pro',
  'gpt-5.2-pro',
  'o3',
  'o4',
];

type SdkProviderFactory = (options: {
  apiKey: string;
  baseURL?: string;
  name?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}) => {
  (modelId: string): LanguageModel;
  chat: (modelId: string) => LanguageModel;
  responses: (modelId: string) => LanguageModel;
};

const factoryCache = new Map<string, Promise<SdkProviderFactory>>();

const fetchWithoutCredentialHeaders: typeof fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  for (const name of [...headers.keys()]) {
    if (isCredentialBearingHeader(name)) headers.delete(name);
  }
  return fetch(input, { ...init, headers });
};

/**
 * True when a model id must use the OpenAI/xAI Responses API instead of
 * chat/completions. The SDK reflects this by selecting `provider.responses(id)`.
 */
export function modelPrefersResponsesApi(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (RESPONSES_ONLY_PREFIXES.some(prefix => lower === prefix || lower.startsWith(`${prefix}-`))) {
    return true;
  }
  // gpt-5.4 and later minor versions require the Responses API (e.g. gpt-5.4, gpt-5.5, gpt-5.6, gpt-5.6-fast).
  const gpt5Minor = lower.match(/^gpt-5\.(\d+)(?:-|$)/);
  if (gpt5Minor && Number(gpt5Minor[1]) >= 4) return true;
  // Versioned Codex IDs (e.g. gpt-5.3-codex) don't match the gpt-5-codex prefix.
  if (lower.startsWith('gpt-') && lower.includes('-codex')) return true;
  // xAI multiagent models (e.g. grok-4.20-multi-agent, grok-4.2-multiagent).
  if (lower.startsWith('grok-') && (lower.includes('multi-agent') || lower.includes('multiagent'))) return true;
  return false;
}

/**
 * OpenAI's Responses API is a strict superset of Chat Completions for every
 * current model — there is no OpenAI model that Chat Completions can serve
 * that Responses cannot. So route every OpenAI model through Responses by
 * default, except pre-chat legacy completion models that predate both APIs
 * and are not agentic chat models at all.
 */
const OPENAI_CHAT_COMPLETIONS_ONLY = [
  'davinci-002',
  'babbage-002',
  'gpt-3.5-turbo-instruct',
];

export function shouldUseOpenAiResponsesEndpoint(modelId: string): boolean {
  return !OPENAI_CHAT_COMPLETIONS_ONLY.includes(modelId.toLowerCase());
}

export interface VertexProviderConfig {
  project: string;
  location: string;
}

export interface ProviderModelSpec {
  /** OpenCode `api.npm` package, e.g. `@ai-sdk/xai`. */
  npm: string;
  modelId: string;
  apiKey: string;
  /** Base URL for openai-compatible / openrouter providers (no trailing path). */
  baseURL?: string;
  /** Provider id for naming openai-compatible instances (diagnostics only). */
  providerId?: string;
  /**
   * Registry authentication mode. OpenAI OAuth reaches a ChatGPT-plan backend: the Codex
   * backend unless `chatGptBackend` says Sign in with ChatGPT.
   */
  authType?: 'api' | 'oauth' | 'none';
  /** ChatGPT-plan backend for an OpenAI OAuth route; absent means the Codex backend. */
  chatGptBackend?: ChatGptBackend;
  oauthAccountId?: string;
  providerData?: Record<string, unknown>;
  /** Google Vertex AI — uses Application Default Credentials, not apiKey. */
  vertex?: VertexProviderConfig;
  /** Static headers sent on every upstream request (e.g. a plan/auth-tracking header a custom endpoint requires). */
  headers?: Record<string, string>;
  /** Backend capability: model requires the Responses-Lite request shape (x-openai-internal-codex-responses-lite). */
  useResponsesLite?: boolean;
  /** Backend capability: model must use the WebSocket Responses transport instead of HTTP. */
  preferWebSockets?: boolean;
  /** Provider-neutral per-model wire quirks. */
  compatibility?: ModelRuntimeCompatibility;
  /** Responses `access_programs` for ChatGPT/Codex OAuth requests (a Daybreak alias). */
  accessPrograms?: AccessPrograms;
  refuseRedirects?: boolean;
  /** Optional debug logger (wired to the proxy trace log) for transport-level diagnostics. */
  onDebug?: (msg: string) => void;
  /** Optional privacy-safe structured WebSocket diagnostics. */
  onWebSocketDiagnostic?: (event: ResponsesWebSocketDiagnosticEvent) => void;
}

/** True when this provider routes through the SDK adapter (local providers + Zen/Go openai-format). */
export function isSdkMigratedNpm(npm: string | undefined): boolean {
  return !!npm && npm !== '@ai-sdk/anthropic';
}

export function maxToolsForNpm(npm: string | undefined): number | undefined {
  return npm === '@ai-sdk/groq' ? 128 : undefined;
}

function findCreateFactory(mod: Record<string, unknown>): SdkProviderFactory {
  for (const value of Object.values(mod)) {
    if (typeof value === 'function' && value.name.startsWith('create')) {
      return value as SdkProviderFactory;
    }
  }
  throw new Error('No create* factory export found in provider package');
}

async function loadSdkProviderFactory(npm: string): Promise<SdkProviderFactory> {
  let cached = factoryCache.get(npm);
  if (!cached) {
    cached = (async () => {
      try {
        const mod = await import(npm);
        return findCreateFactory(mod as Record<string, unknown>);
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code === 'ERR_MODULE_NOT_FOUND') {
          throw new Error(`SDK provider package not installed: ${npm}. Run: npm install ${npm}`);
        }
        throw err;
      }
    })();
    factoryCache.set(npm, cached);
    cached.catch(() => factoryCache.delete(npm));
  }
  return cached;
}

/**
 * Sign in with ChatGPT: the user's ChatGPT plan on the public API host.
 *
 * Differs from the Codex route below in exactly these ways, each verified live:
 * - `api.openai.com/v1` over `wss://api.openai.com/v1/responses`, bearer token only —
 *   no `ChatGPT-Account-Id` (the token carries no account id), no `originator`, and no
 *   Responses-Lite `version`/`x-openai-internal-codex-responses-lite` headers, so the
 *   WebSocket transport never applies the Lite request shape either;
 * - every model is a Responses model (Chat Completions answers 401), whatever its id;
 * - every model is a reasoning model. The SDK re-derives that from its own id list,
 *   which has no gpt-6*, and when it guesses "no" it forwards `temperature`/`top_p` and
 *   sends inline instructions as `role: "system"` — all three rejected on this route.
 *   `forceReasoning` states the answer, exactly as the effort path already does. The SDK
 *   still keeps `temperature`/`top_p` for an effort of `none` on models it lists as
 *   supporting them (gpt-5.1–5.6), so both are also dropped outright: this route rejects
 *   them whatever the effort;
 * - a plan error OpenAI documents as final (`chatgpt-plan-errors.ts`) is not retried.
 * Everything else — the WebSocket continuation, prompt cache key, encrypted reasoning
 * replay, service tier and Daybreak programs — is the shared OAuth behaviour.
 */
async function createChatGptSiwcLanguageModel(
  createOpenAI: typeof import('@ai-sdk/openai').createOpenAI,
  spec: ProviderModelSpec,
): Promise<LanguageModel> {
  const openai = createOpenAI({
    apiKey: spec.apiKey,
    baseURL: CHATGPT_SIWC_API_BASE_URL,
    ...(spec.headers ? { headers: spec.headers } : {}),
    fetch: withAccessPrograms(
      createResponsesWebSocketFetch(CHATGPT_SIWC_RESPONSES_WS_URL, spec.onDebug, {
        providerId: spec.providerId ?? 'chatgpt',
        accountId: siwcAccountPartition(spec.apiKey),
        onDiagnostic: spec.onWebSocketDiagnostic,
        chatGptSiwc: true,
      }),
      spec.accessPrograms,
    ),
  });
  return wrapLanguageModel({
    model: openai.responses(spec.modelId) as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: {
      transformParams: async ({ params }) => {
        const { temperature: _temperature, topP: _topP, ...rest } = params;
        return {
          ...rest,
          providerOptions: {
            ...params.providerOptions,
            openai: { ...params.providerOptions?.openai, forceReasoning: true },
          },
        };
      },
      // A plan error OpenAI documents as final (usage limit, eligibility) must not be
      // resent by the AI SDK's retry; see chatgpt-plan-errors.ts.
      wrapGenerate: async ({ doGenerate }) => {
        try {
          return await doGenerate();
        } catch (error) {
          throw asNonRetryableChatGptPlanError(error);
        }
      },
      wrapStream: async ({ doStream }) => {
        try {
          return await doStream();
        } catch (error) {
          throw asNonRetryableChatGptPlanError(error);
        }
      },
    },
  }) as unknown as LanguageModel;
}

export async function createLanguageModel(spec: ProviderModelSpec): Promise<LanguageModel> {
  const { npm, modelId, apiKey, baseURL } = spec;
  const httpOptions: { fetch?: typeof fetch } = spec.authType === 'none' ? { fetch: fetchWithoutCredentialHeaders } : {};
  if (spec.refuseRedirects) {
    const send = httpOptions.fetch ?? fetch;
    httpOptions.fetch = (input, init) => send(input, { ...init, redirect: 'manual' });
  }

  if (npm === '@ai-sdk/openai') {
    const { createOpenAI } = await import('@ai-sdk/openai');
    if (spec.authType === 'oauth' && spec.chatGptBackend === 'siwc') {
      return createChatGptSiwcLanguageModel(createOpenAI, spec);
    }
    const useResponsesEndpoint = shouldUseOpenAiResponsesEndpoint(modelId);
    const tokenAccountId = spec.authType === 'oauth'
      ? extractOpenAiAccountId({ access_token: apiKey })?.trim()
      : undefined;
    const accountId = spec.authType === 'oauth'
      ? tokenAccountId || spec.oauthAccountId
      : undefined;
    const oauthOptions = spec.authType === 'oauth'
      ? {
          apiKey,
          baseURL: 'https://chatgpt.com/backend-api/codex',
          headers: {
            ...spec.headers,
            ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
            originator: 'clodex',
            // Responses-Lite models (backend prefer_websockets/use_responses_lite,
            // e.g. gpt-5.6-luna) require these on the request.
            ...(spec.useResponsesLite
              ? { version: CODEX_RESPONSES_LITE_VERSION, 'x-openai-internal-codex-responses-lite': 'true' }
              : {}),
          },
          // Keep every ChatGPT/Codex OAuth Responses conversation on the
          // persistent WebSocket transport. Models flagged prefer_websockets
          // require it; the remaining OAuth Responses models benefit from the
          // same connection-local previous_response_id continuation cache.
          ...(useResponsesEndpoint
            ? {
                fetch: withAccessPrograms(
                  createResponsesWebSocketFetch(CODEX_RESPONSES_LITE_WS_URL, spec.onDebug, {
                    providerId: spec.providerId ?? 'openai',
                    accountId,
                    onDiagnostic: spec.onWebSocketDiagnostic,
                  }),
                  spec.accessPrograms,
                ),
              }
            : {}),
        }
      : spec.authType === 'none'
        ? {
            apiKey: '',
            ...(spec.headers ? { headers: spec.headers } : {}),
          }
        // An API-key route to a third-party Responses host (OpenCode Go serves
        // Muse Spark and GPT-6 Luna on /v1/responses) must reach THAT host.
        // Without the base URL the SDK defaults to api.openai.com and sends
        // the provider's key there.
        : { apiKey, ...(baseURL ? { baseURL } : {}), ...(spec.headers ? { headers: spec.headers } : {}) };
    const openai = createOpenAI({ ...httpOptions, ...oauthOptions });
    return useResponsesEndpoint ? openai.responses(modelId) : openai.chat(modelId);
  }
  // Registry stores root URL (no /v1) for GET /v1/models discovery — passing it here
  // makes the SDK call https://api.anthropic.com/messages → 404.
  if (npm === '@ai-sdk/anthropic') {
    const { createAnthropic } = await import('@ai-sdk/anthropic');
    const root = baseURL?.replace(/\/v1\/?$/, '').replace(/\/$/, '');
    const anthropicOptions: Parameters<typeof createAnthropic>[0] = spec.authType === 'oauth'
      ? {
          authToken: apiKey,
          ...(spec.providerId === 'claude-code'
            ? {
                headers: {
                  'User-Agent': CLAUDE_CODE_USER_AGENT,
                  'x-app': 'cli',
                  'X-Claude-Code-Session-Id': injectClaudeIdentity(
                    {},
                    spec.providerData,
                    spec.oauthAccountId ?? apiKey,
                  ).sessionId,
                },
              }
            : {}),
        }
      : spec.authType === 'none'
        ? { apiKey: '', fetch: fetchWithoutCredentialHeaders }
        : { apiKey };
    if (spec.headers) {
      anthropicOptions.headers = { ...anthropicOptions.headers, ...spec.headers };
    }
    if (!root || root === 'https://api.anthropic.com') {
      return createAnthropic(anthropicOptions)(modelId);
    }
    const sdkBase = baseURL!.endsWith('/v1') ? baseURL : `${root}/v1`;
    return createAnthropic({ ...anthropicOptions, baseURL: sdkBase })(modelId);
  }
  let model: LanguageModel;

  if (npm === '@ai-sdk/openai-compatible') {
    const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
    const options = {
      name: spec.providerId ?? 'openai-compatible',
      baseURL: baseURL ?? '',
      ...(spec.authType !== 'none' && apiKey.trim() ? { apiKey } : {}),
      ...httpOptions,
      ...(spec.headers ? { headers: spec.headers } : {}),
      // ollama.com sends a streamed usage chunk only when the request carries
      // stream_options.include_usage (observed 2026-10-13); without it every
      // streamed turn reports output_tokens 0. Scoped to this provider only.
      ...(spec.providerId === OLLAMA_CLOUD_PROVIDER_ID ? { includeUsage: true } : {}),
      ...(spec.compatibility
        ? {
            transformRequestBody: (body: Record<string, unknown>) =>
              transformOpenAiCompatibleRequestBody(body, spec.compatibility!),
          }
        : {}),
    };
    model = createOpenAICompatible({
      ...options,
    })(modelId);
  } else {
    const create = await loadSdkProviderFactory(npm);
    const provider = create({
      apiKey: spec.authType === 'none' ? '' : apiKey,
      ...httpOptions,
      ...(baseURL ? { baseURL } : {}),
      ...(spec.headers ? { headers: spec.headers } : {}),
    });
    model = provider(modelId);
  }

  const isReasoning = modelId.toLowerCase().match(/deepseek-r1|think|reasoning|qwq/);
  if (isReasoning) {
    return wrapLanguageModel({
      model: model as Parameters<typeof wrapLanguageModel>[0]['model'],
      middleware: [extractReasoningMiddleware({ tagName: 'think' })],
    }) as unknown as LanguageModel;
  }

  return model;
}

export type ReasoningMode = 'none' | 'internal-only' | 'controllable';
export type ReasoningSource = 'provider-metadata' | 'provider-rule' | 'model-metadata' | 'none';
export type ReasoningConfidence = 'verified' | 'documented' | 'inferred';
export type ReasoningWireFormat =
  | { kind: 'openrouter-reasoning' }
  | { kind: 'openai-reasoning-effort' }
  | { kind: 'anthropic-thinking' }
  | { kind: 'google-thinking-config' }
  | { kind: 'mistral-reasoning-effort' }
  | { kind: 'deepseek-thinking' };

export interface ReasoningMetadata {
  providerId?: string;
  apiBaseUrl?: string;
  supportedParameters?: string[];
  reasoning?: boolean;
  interleavedReasoningField?: string;
  /** Provider-neutral per-model wire quirks. */
  compatibility?: ModelRuntimeCompatibility;
  /**
   * Bare upstream model id (e.g. 'grok-4.5'), distinct from the request's `model`
   * field which may be a gateway alias or catalog slug (e.g. 'xai-oauth__grok-4.5').
   * Reasoning-capability id-pattern checks must match against this, not body.model.
   */
  upstreamModelId?: string;
}

export interface ReasoningCapabilities {
  levels: string[];
  defaultLevel: string;
  supportsSummaries: boolean;
  mode: ReasoningMode;
  source: ReasoningSource;
  confidence: ReasoningConfidence;
  wireFormat?: ReasoningWireFormat;
}

const ANTHROPIC_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
const OPENAI_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;
/** Full Codex effort range. gpt-5.6 introduced it; later families inherit it. */
const CODEX_EXTENDED_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const GEMINI_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
const MISTRAL_EFFORT_LEVELS = ['high', 'off'] as const;
const XAI_EFFORT_LEVELS = ['none', 'low', 'medium', 'high'] as const;
const OPENROUTER_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
/** DeepSeek V4 wire values (low/medium map to high; xhigh maps to max). */
const DEEPSEEK_EFFORT_LEVELS = ['high', 'max', 'off'] as const;
/** GLM-5.2 published efforts (OpenRouter metadata): high and xhigh, default high. */
const GLM_52_EFFORT_LEVELS = ['high', 'xhigh'] as const;

const EMPTY_REASONING: ReasoningCapabilities = {
  levels: [],
  defaultLevel: '',
  supportsSummaries: false,
  mode: 'none',
  source: 'none',
  confidence: 'inferred',
};

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  off: 'Turn off extended reasoning',
  none: 'No reasoning',
  minimal: 'Minimal reasoning',
  low: 'Light reasoning',
  medium: 'Balanced reasoning',
  high: 'Deep reasoning',
  xhigh: 'Maximum reasoning',
  max: 'Maximum effort',
};

const GEMINI_25_BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 16384,
  minimal: 512,
  none: 0,
};

/** Claude adaptive-thinking models (opus/sonnet/haiku 4.6+, fable, mythos). */
function isClaudeReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (!lower.startsWith('claude-')) return false;
  if (lower.includes('fable') || lower.includes('mythos')) return true;
  const m = lower.match(/claude-(?:opus|sonnet|haiku)-(\d+)-(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 4 || (major === 4 && minor >= 6);
}

function isGeminiReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith('gemini-2.5-')
    || lower.startsWith('gemini-3')
    || lower.startsWith('gemini-3.');
}

function isGemini3Model(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith('gemini-3') || lower.startsWith('gemini-3.');
}

function isMistralReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith('mistral-')
    || lower.startsWith('magistral-')
    || lower.startsWith('ministral-')
    || lower.includes('reasoning');
}

/**
 * xAI models that accept `reasoning_effort` on the wire (per xAI docs).
 * models.dev `reasoning: true` is broader — e.g. grok-build-0.1 reasons internally
 * but rejects reasoningEffort (HTTP 400).
 */
function isXaiReasoningEffortModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (lower.includes('non-reasoning')) return false;
  if (lower.startsWith('grok-build')) return false;
  if (lower.startsWith('grok-imagine')) return false;
  if (modelPrefersResponsesApi(modelId)) return true;
  if (lower === 'grok-4.3' || lower.startsWith('grok-4.3-')) return true;
  if (lower === 'grok-4.5' || lower.startsWith('grok-4.5-')) return true;
  if (lower.includes('-reasoning')) return true;
  return false;
}

/**
 * xAI's own default reasoning_effort when the param is omitted (per xAI docs).
 * Varies by model — grok-4.3 defaults to 'low', grok-4.5 defaults to 'high'.
 */
function xaiDefaultReasoningEffort(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower === 'grok-4.5' || lower.startsWith('grok-4.5-')) return 'high';
  return 'low';
}

/** DeepSeek V4 models with thinking mode + reasoning_effort (direct API). */
function isDeepSeekReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower === 'deepseek-v4-flash'
    || lower === 'deepseek-v4-pro'
    || lower.startsWith('deepseek-v4-flash-')
    || lower.startsWith('deepseek-v4-pro-')
    || lower === 'deepseek-reasoner'
    || lower === 'deepseek-chat';
}

function isKimiReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith('kimi-');
}

// Keep exact matching. Kimi uses prefix matching, but switching GLM to prefix
// would newly classify vendor-aliased IDs as reasoning models. That is a
// behavior change, not duplication cleanup.
function isGlm52ReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower === 'glm-5.2'
    || lower === 'z-ai/glm-5.2'
    || lower === 'zai/glm-5.2'
    || lower === 'zai-org/glm-5.2'
    || lower === 'zai-org/glm5.2'
    || lower === 'glm5.2';
}

function toCamelCase(str: string): string {
  return str.replace(/[-_]([a-z])/g, (_, g) => g.toUpperCase());
}

function hasSupportedParameter(metadata: ReasoningMetadata | undefined, param: string): boolean {
  return (metadata?.supportedParameters ?? []).some(p => p === param);
}

/**
 * Whether a route is OpenRouter's. Recognition is endpoint-derived on purpose: a
 * custom provider id comes from the display name the user typed and a gateway can
 * list `openrouter/*` model ids, so neither is evidence of the upstream. This
 * predicate decides reasoning capabilities and effort mapping, where a false
 * positive silently changes what a provider is asked to do.
 *
 * Exported for the request-level session header, the one consumer outside this
 * module; it reuses this answer rather than growing a second OpenRouter test.
 */
export function isOpenRouterRoute(npm: string, metadata?: ReasoningMetadata): boolean {
  return npm === '@openrouter/ai-sdk-provider'
    || metadata?.providerId === 'openrouter'
    || metadata?.apiBaseUrl?.includes('openrouter.ai') === true;
}

function openRouterReasoningCapabilities(metadata?: ReasoningMetadata): ReasoningCapabilities {
  if (metadata?.supportedParameters && !hasSupportedParameter(metadata, 'reasoning')) {
    return {
      ...EMPTY_REASONING,
      source: 'provider-metadata',
      confidence: 'documented',
    };
  }
  if (hasSupportedParameter(metadata, 'reasoning')) {
    return {
      levels: [...OPENROUTER_EFFORT_LEVELS],
      defaultLevel: 'medium',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-metadata',
      confidence: 'documented',
      wireFormat: { kind: 'openrouter-reasoning' },
    };
  }
  if (metadata?.reasoning) {
    return {
      ...EMPTY_REASONING,
      mode: 'internal-only',
      source: 'model-metadata',
      confidence: 'inferred',
    };
  }
  return EMPTY_REASONING;
}

function mapCodexEffortToDeepSeek(effort: string): 'high' | 'max' | 'off' | undefined {
  switch (effort) {
    case 'off':
    case 'none':
      return 'off';
    case 'low':
    case 'medium':
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
      return 'max';
    default:
      if (effort === 'high' || effort === 'max') return effort;
      return undefined;
  }
}

/** DeepSeek thinking toggle spreads via provider id keys on @ai-sdk/openai-compatible. */
function deepSeekEffortProviderOptions(
  effort: string,
): Record<string, Record<string, unknown>> | undefined {
  const mapped = mapCodexEffortToDeepSeek(effort);
  if (!mapped) return undefined;
  const thinking = { type: mapped === 'off' ? 'disabled' : 'enabled' };
  const spread = { thinking };
  if (mapped === 'off') {
    return {
      deepseek: spread,
      openaiCompatible: spread,
    };
  }
  return {
    openaiCompatible: { reasoningEffort: mapped, ...spread },
    deepseek: spread,
  };
}

function mapCodexEffortToAnthropic(effort: string): string | undefined {
  switch (effort) {
    case 'none':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
    case 'max':
      return effort === 'xhigh' ? 'high' : effort === 'max' ? 'max' : 'high';
    default:
      if (ANTHROPIC_EFFORT_LEVELS.includes(effort as typeof ANTHROPIC_EFFORT_LEVELS[number])) {
        return effort;
      }
      return undefined;
  }
}

/**
 * Families clodex is willing to send `reasoning.effort` to on the OpenAI wire,
 * beyond the ids modelPrefersResponsesApi already names.
 *
 * This deliberately does NOT trust `metadata.reasoning`. That flag comes from
 * models.dev on the API-key path, where it means "this model emits reasoning
 * tokens" — not "this model accepts reasoning.effort". The two sets differ:
 * models.dev marks gpt-5-chat-latest as reasoning, the AI SDK explicitly carves
 * `gpt-5-chat*` out of its own reasoning check, and OpenAI 400s the parameter.
 * Reading the family version keeps a later numbered family working with no code
 * change while admitting nothing that has not earned it.
 */
function isCodexReasoningFamily(modelId: string): boolean {
  return !isChatVariant(modelId) && supportsExtendedCodexEffort(modelId);
}

/**
 * The non-reasoning sibling of a reasoning family. The AI SDK carves these out of
 * its own reasoning check because OpenAI rejects reasoning parameters for them.
 * Applied to the whole effort decision rather than to one branch of it, so the
 * carve-out cannot be walked around by an id that some other rule already admits.
 */
function isChatVariant(modelId: string): boolean {
  return /-chat(?:-|$)/i.test(modelId);
}

/**
 * Codex families whose reasoning effort accepts the extended range ('xhigh',
 * 'max') on top of low/medium/high. gpt-5.6 introduced it and every later family
 * has kept it, so this reads the version rather than listing ids: a gpt-7 that
 * ships tomorrow gets the full range with no code change. Verified against the
 * live Codex backend on 2026-09-04 — gpt-6-astra and gpt-daybreak-blue-latest
 * both accept 'xhigh' and 'max'.
 *
 * A model that predates the range (gpt-5.5 and earlier) still has 'xhigh'
 * folded down to 'high' and 'max' dropped by the caller.
 */
function supportsExtendedCodexEffort(modelId: string): boolean {
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(modelId);
  if (version) {
    const major = Number(version[1]);
    const minor = version[2] ? Number(version[2]) : 0;
    if (major > 5 || (major === 5 && minor >= 6)) return true;
  }
  // Codenamed aliases carry no version to read; they track the current flagship.
  return /^gpt-daybreak(?:-|$)/i.test(modelId);
}

/**
 * 'none' is the one effort value that must NOT be assumed from the family. It is
 * a request to skip reasoning entirely, which a model that always reasons
 * rejects outright — gpt-6-astra answers:
 *   400 Unsupported value: 'none' is not supported with the 'gpt-6-astra' model.
 *   Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.
 * So it stays an explicit per-family opt-in instead of riding along with the
 * extended range above. GPT-5.6 Sol/Terra/Luna and Daybreak Blue were confirmed on
 * the Codex backend; GPT-6 Sol and Luna document `none` support in their API model
 * guides. Guessing wrong here is a hard 400, not a downgrade.
 */
function supportsNoneEffort(modelId: string): boolean {
  // Deliberately narrower than the extended-range rule above: only the colours
  // actually confirmed to accept it, not every gpt-daybreak-* alias.
  return /^gpt-5\.6(?:-|$)/i.test(modelId)
    || /^gpt-6-(?:sol|luna)(?:-|$)/i.test(modelId)
    || /^gpt-daybreak-blue(?:-|$)/i.test(modelId);
}

// gpt-5.3-codex-spark rejects `reasoning.summary` outright:
//   400 unsupported_parameter — "Unsupported parameter: 'reasoning.summary' is
//   not supported with the 'gpt-5.3-codex-spark' model." (param: reasoning.summary)
// The AI SDK derives `summary: 'detailed'` from any effort other than 'none'
// unless reasoningSummary is set explicitly, so every effort level that maps to
// a value would otherwise fail. Passing null suppresses the field while leaving
// effort control intact.
function isReasoningSummaryUnsupportedModel(modelId: string): boolean {
  return /codex-spark(?:-|$)/i.test(modelId);
}

function mapCodexEffortToOpenAI(effort: string, modelId?: string): string | undefined {
  if (effort === 'none') {
    return modelId && supportsNoneEffort(modelId) ? 'none' : undefined;
  }
  if (
    modelId
    && supportsExtendedCodexEffort(modelId)
    && CODEX_EXTENDED_EFFORT_LEVELS.includes(effort as typeof CODEX_EXTENDED_EFFORT_LEVELS[number])
  ) {
    return effort;
  }
  if (effort === 'xhigh') return 'high';
  const allowed = ['low', 'medium', 'high'];
  return allowed.includes(effort) ? effort : undefined;
}

function mapCodexEffortToGlm52(effort: string): 'high' | 'max' | undefined {
  switch (effort) {
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
      return 'max';
    default:
      return undefined;
  }
}

function mapCodexEffortToXai(effort: string): string | undefined {
  switch (effort) {
    case 'none':
    case 'minimal':
      return undefined;   // xAI SDK only accepts 'low'|'high'; omit param for 'none'
    case 'low':
    case 'medium':
      return 'low';       // 'medium' has no xAI equivalent — nearest valid value
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high';
    default:
      return undefined;
  }
}

function mapCodexEffortToGeminiLevel(effort: string): 'low' | 'medium' | 'high' | undefined {
  switch (effort) {
    case 'none':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high';
    default:
      return GEMINI_EFFORT_LEVELS.includes(effort as typeof GEMINI_EFFORT_LEVELS[number])
        ? effort as 'low' | 'medium' | 'high'
        : undefined;
  }
}

function mapCodexEffortToGeminiBudget(effort: string): number | undefined {
  const direct = GEMINI_25_BUDGETS[effort];
  if (direct !== undefined) return direct > 0 ? direct : undefined;
  const level = mapCodexEffortToGeminiLevel(effort);
  if (!level) return undefined;
  return GEMINI_25_BUDGETS[level];
}

function compatibilityReasoningCapabilities(
  metadata?: ReasoningMetadata,
): ReasoningCapabilities | undefined {
  const compatibility = metadata?.compatibility;
  if (!compatibility) return undefined;

  if (compatibility.supportsReasoningEffort === false) {
    return metadata?.reasoning === false
      ? EMPTY_REASONING
      : {
          ...EMPTY_REASONING,
          mode: 'internal-only',
          source: 'provider-metadata',
          confidence: 'documented',
        };
  }

  if (compatibility.reasoningEffortMap) {
    const levels = Object.entries(compatibility.reasoningEffortMap)
      .filter(([, mapped]) => mapped !== null)
      .map(([level]) => level);
    if (levels.length === 0) {
      return metadata?.reasoning === false
        ? EMPTY_REASONING
        : {
            ...EMPTY_REASONING,
            mode: 'internal-only',
            source: 'provider-metadata',
            confidence: 'documented',
          };
    }

    const preferredDefault = ['medium', 'high', 'max', 'low'].find(level => levels.includes(level));
    return {
      levels,
      defaultLevel: preferredDefault ?? levels[0]!,
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-metadata',
      confidence: 'documented',
      wireFormat: compatibility.thinkingFormat === 'deepseek'
        ? { kind: 'deepseek-thinking' }
        : { kind: 'openai-reasoning-effort' },
    };
  }

  if (
    compatibility.supportsReasoningEffort === true
    || compatibility.thinkingFormat !== undefined
  ) {
    if (metadata?.reasoning === false) return EMPTY_REASONING;
    return {
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'medium',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-metadata',
      confidence: 'documented',
      wireFormat: compatibility.thinkingFormat === 'deepseek'
        ? { kind: 'deepseek-thinking' }
        : { kind: 'openai-reasoning-effort' },
    };
  }

  return undefined;
}

function compatibilityReasoningEffort(
  effort: string,
  modelId: string,
  compatibility: ModelRuntimeCompatibility,
): string | undefined {
  if (compatibility.supportsReasoningEffort === false) return undefined;
  const map = compatibility.reasoningEffortMap;
  if (map) {
    if (!Object.prototype.hasOwnProperty.call(map, effort)) return undefined;
    return map[effort] ?? undefined;
  }
  if (compatibility.supportsReasoningEffort === true || compatibility.thinkingFormat !== undefined) {
    return mapCodexEffortToOpenAI(effort, modelId);
  }
  return undefined;
}

/** Per-model reasoning UI + wire metadata for Codex catalog and adapters. */
export function getReasoningCapabilities(
  npm: string,
  modelId: string,
  metadata?: ReasoningMetadata,
): ReasoningCapabilities {
  const id = modelId.toLowerCase();
  const compatibilityCapabilities = compatibilityReasoningCapabilities(metadata);
  if (compatibilityCapabilities) return compatibilityCapabilities;

  if (isOpenRouterRoute(npm, metadata)) {
    return openRouterReasoningCapabilities(metadata);
  }

  if (npm === '@ai-sdk/anthropic' || id.startsWith('claude-')) {
    const isClaude = isClaudeReasoningModel(modelId);
    if (isClaude || metadata?.reasoning) {
      return {
        levels: [...ANTHROPIC_EFFORT_LEVELS],
        defaultLevel: 'high',
        supportsSummaries: true,
        mode: 'controllable',
        source: isClaude ? 'provider-rule' : 'model-metadata',
        confidence: isClaude ? 'documented' : 'inferred',
        wireFormat: { kind: 'anthropic-thinking' },
      };
    }
    return EMPTY_REASONING;
  }

  if (npm === '@ai-sdk/openai' || npm === '@ai-sdk/azure') {
    const prefersResponses = modelPrefersResponsesApi(modelId);
    // isCodexReasoningFamily mirrors what effortProviderOptions will actually send.
    // Without it the two disagree off the Codex route: an API-key user of a gpt-6
    // model has no models.dev entry to vouch for it, so the effort menu stays empty
    // while an explicitly chosen effort still goes on the wire.
    if (prefersResponses || isCodexReasoningFamily(modelId) || metadata?.reasoning) {
      return {
        levels: supportsExtendedCodexEffort(modelId)
          ? CODEX_EXTENDED_EFFORT_LEVELS.filter(level => level !== 'none' || supportsNoneEffort(modelId))
          : [...OPENAI_EFFORT_LEVELS],
        defaultLevel: 'medium',
        supportsSummaries: true,
        mode: 'controllable',
        source: prefersResponses ? 'provider-rule' : 'model-metadata',
        confidence: prefersResponses ? 'documented' : 'inferred',
        wireFormat: { kind: 'openai-reasoning-effort' },
      };
    }
    return EMPTY_REASONING;
  }

  if (npm === '@ai-sdk/google' || id.startsWith('gemini-')) {
    if (isGeminiReasoningModel(modelId)) {
      return {
        levels: [...GEMINI_EFFORT_LEVELS],
        defaultLevel: 'medium',
        supportsSummaries: true,
        mode: 'controllable',
        source: 'provider-rule',
        confidence: 'documented',
        wireFormat: { kind: 'google-thinking-config' },
      };
    }
    return EMPTY_REASONING;
  }

  if (npm === '@ai-sdk/mistral') {
    if (isMistralReasoningModel(modelId)) {
      return {
        levels: [...MISTRAL_EFFORT_LEVELS],
        defaultLevel: 'high',
        supportsSummaries: false,
        mode: 'controllable',
        source: 'provider-rule',
        confidence: 'documented',
        wireFormat: { kind: 'mistral-reasoning-effort' },
      };
    }
    return EMPTY_REASONING;
  }

  if (npm === '@ai-sdk/xai') {
    if (isXaiReasoningEffortModel(modelId)) {
      const levels = modelPrefersResponsesApi(modelId)
        ? ['low', 'medium', 'high', 'xhigh']
        : [...XAI_EFFORT_LEVELS];
      return {
        levels,
        defaultLevel: xaiDefaultReasoningEffort(modelId),
        supportsSummaries: true,
        mode: 'controllable',
        source: 'provider-rule',
        confidence: 'documented',
        wireFormat: { kind: 'openai-reasoning-effort' },
      };
    }
    return EMPTY_REASONING;
  }

  if (isDeepSeekReasoningModel(modelId)) {
    return {
      levels: [...DEEPSEEK_EFFORT_LEVELS],
      defaultLevel: 'high',
      supportsSummaries: true,
      mode: 'controllable',
      source: 'provider-rule',
      confidence: 'documented',
      wireFormat: { kind: 'deepseek-thinking' },
    };
  }

  if (isKimiReasoningModel(modelId)) {
    return {
      levels: [...OPENAI_EFFORT_LEVELS],
      defaultLevel: 'high',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-rule',
      confidence: 'documented',
      wireFormat: { kind: 'openai-reasoning-effort' },
    };
  }

  if (isGlm52ReasoningModel(modelId)) {
    return {
      levels: [...GLM_52_EFFORT_LEVELS],
      defaultLevel: 'high',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-rule',
      confidence: 'documented',
      wireFormat: { kind: 'openai-reasoning-effort' },
    };
  }

  if (hasSupportedParameter(metadata, 'reasoning_effort')) {
    return {
      levels: ['low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'medium',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-metadata',
      confidence: 'documented',
      wireFormat: { kind: 'openai-reasoning-effort' },
    };
  }

  if (hasSupportedParameter(metadata, 'reasoning')) {
    return {
      levels: [...OPENROUTER_EFFORT_LEVELS],
      defaultLevel: 'medium',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'provider-metadata',
      confidence: 'documented',
      wireFormat: { kind: 'openrouter-reasoning' },
    };
  }

  if (metadata?.reasoning) {
    return {
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'medium',
      supportsSummaries: false,
      mode: 'controllable',
      source: 'model-metadata',
      confidence: 'inferred',
      wireFormat: { kind: 'openai-reasoning-effort' },
    };
  }

  return EMPTY_REASONING;
}

/**
 * Capabilities safe to advertise through the patched client's native effort UI.
 *
 * Provider capabilities describe accepted Clodex inputs, including values that
 * a provider adapter may approximate on the wire. Native client metadata must
 * be stricter: every advertised level must emit a distinct provider option so
 * the selected effort cannot silently collapse onto another choice.
 */
export function getPatchReasoningCapabilities(
  npm: string,
  modelId: string,
  metadata?: ReasoningMetadata,
): ReasoningCapabilities {
  if (metadata?.compatibility?.supportsReasoningEffort === false) {
    return compatibilityReasoningCapabilities(metadata) ?? EMPTY_REASONING;
  }
  if (
    metadata?.reasoning === false
    && !metadata?.compatibility?.reasoningEffortMap
    && !hasSupportedParameter(metadata, 'reasoning_effort')
    && !hasSupportedParameter(metadata, 'reasoning')
  ) {
    return EMPTY_REASONING;
  }

  const capabilities = getReasoningCapabilities(npm, modelId, metadata);
  const seenProviderOptions = new Set<string>();

  return {
    ...capabilities,
    levels: capabilities.levels.filter(level => {
      const providerOptions = effortProviderOptions(npm, level, modelId, metadata);
      if (!providerOptions) return false;
      const fingerprint = JSON.stringify(providerOptions);
      if (seenProviderOptions.has(fingerprint)) return false;
      seenProviderOptions.add(fingerprint);
      return true;
    }),
  };
}

export function buildCodexReasoningLevels(
  capabilities: Pick<ReasoningCapabilities, 'levels'>,
): Array<{ effort: string; description: string }> {
  return capabilities.levels.map(effort => ({
    effort,
    description: EFFORT_DESCRIPTIONS[effort] ?? effort,
  }));
}

/** Per-provider providerOptions for user-selected reasoning effort. */
export function effortProviderOptions(
  npm: string,
  effort?: string,
  modelId?: string,
  metadata?: ReasoningMetadata,
): Record<string, Record<string, unknown>> | undefined {
  if (!effort) return undefined;

  if (npm === '@ai-sdk/openai-compatible' && modelId && metadata?.compatibility) {
    const reasoningEffort = compatibilityReasoningEffort(
      effort,
      modelId,
      metadata.compatibility,
    );
    if (!reasoningEffort) return undefined;
    const key = metadata.providerId ? toCamelCase(metadata.providerId) : 'openaiCompatible';
    return { [key]: { reasoningEffort } };
  }

  if (isOpenRouterRoute(npm, metadata)) {
    const caps = openRouterReasoningCapabilities(metadata);
    if (caps.mode !== 'controllable') return undefined;
    const allowed = new Set(OPENROUTER_EFFORT_LEVELS);
    const candidate = effort;
    const mapped = allowed.has(candidate as typeof OPENROUTER_EFFORT_LEVELS[number])
      ? candidate
      : candidate === 'max'
        ? 'xhigh'
        : undefined;
    return mapped
      ? { openrouter: { reasoning: { effort: mapped, exclude: false } } }
      : undefined;
  }

  if (npm === '@ai-sdk/openai' || npm === '@ai-sdk/azure') {
    // The id pattern list predates gpt-6 and the codenamed aliases, so on its own it
    // silently dropped the user's effort for both. Widen it by FAMILY rather than by
    // trusting metadata.reasoning — see isCodexReasoningFamily for why that flag is
    // the wrong question to ask here.
    if (!modelId || isChatVariant(modelId)) return undefined;
    if (!(modelPrefersResponsesApi(modelId) || isCodexReasoningFamily(modelId))) {
      return undefined;
    }
    const reasoningEffort = mapCodexEffortToOpenAI(effort, modelId);
    if (!reasoningEffort) return undefined;
    // The AI SDK re-derives "is this a reasoning model" from its OWN id list
    // (o1/o3/o4-mini/gpt-5*) and drops reasoningEffort with an "unsupported"
    // warning for anything it does not recognise. clodex has already decided the
    // question above, so state the answer rather than letting the SDK re-guess a
    // narrower one. This also selects the developer-role system message and lets
    // the SDK strip temperature/top_p, which reasoning models reject.
    const openaiOptions = { reasoningEffort, forceReasoning: true };
    return isReasoningSummaryUnsupportedModel(modelId)
      ? { openai: { ...openaiOptions, reasoningSummary: null } }
      : { openai: openaiOptions };
  }

  if (npm === '@ai-sdk/xai') {
    if (!modelId || !isXaiReasoningEffortModel(modelId)) return undefined;
    const reasoningEffort = mapCodexEffortToXai(effort);
    return reasoningEffort ? { xai: { reasoningEffort } } : undefined;
  }

  if (npm === '@ai-sdk/anthropic' || npm === VERTEX_ANTHROPIC_NPM) {
    if (!modelId || !isClaudeReasoningModel(modelId)) return undefined;
    const mapped = mapCodexEffortToAnthropic(effort);
    return mapped
      ? { anthropic: { thinking: { type: 'adaptive', effort: mapped } } }
      : undefined;
  }

  if (npm === '@ai-sdk/google') {
    const id = modelId ?? '';
    if (isGemini3Model(id)) {
      const thinkingLevel = mapCodexEffortToGeminiLevel(effort);
      return thinkingLevel
        ? { google: { thinkingConfig: { thinkingLevel, includeThoughts: true } } }
        : undefined;
    }
    const thinkingBudget = mapCodexEffortToGeminiBudget(effort);
    return thinkingBudget
      ? { google: { thinkingConfig: { thinkingBudget, includeThoughts: true } } }
      : undefined;
  }

  if (npm === '@ai-sdk/mistral') {
    if (!modelId || !isMistralReasoningModel(modelId)) return undefined;
    const reasoningEffort = effort === 'off' || effort === 'none' ? 'none' : 'high';
    return { mistral: { reasoningEffort } };
  }

  if (npm === '@ai-sdk/openai-compatible' || npm === '@ai-sdk/openai') {
    if (!modelId) return undefined;
    if (isDeepSeekReasoningModel(modelId)) {
      return deepSeekEffortProviderOptions(effort);
    }
    if (isKimiReasoningModel(modelId)) {
      const reasoningEffort = mapCodexEffortToOpenAI(effort);
      if (reasoningEffort) {
        const key = metadata?.providerId ? toCamelCase(metadata.providerId) : 'openaiCompatible';
        return { [key]: { reasoningEffort } };
      }
      return undefined;
    }
    if (isGlm52ReasoningModel(modelId)) {
      const reasoningEffort = mapCodexEffortToGlm52(effort);
      if (reasoningEffort) {
        const key = metadata?.providerId ? toCamelCase(metadata.providerId) : 'openaiCompatible';
        return { [key]: { reasoningEffort } };
      }
      return undefined;
    }
    if (hasSupportedParameter(metadata, 'reasoning_effort')) {
      const reasoningEffort = mapCodexEffortToOpenAI(effort);
      return reasoningEffort
        ? { openai: { reasoningEffort }, openaiCompatible: { reasoningEffort } }
        : undefined;
    }
    if (hasSupportedParameter(metadata, 'reasoning')) {
      const allowed = new Set(OPENROUTER_EFFORT_LEVELS);
      const candidate = effort;
      const mapped = allowed.has(candidate as typeof OPENROUTER_EFFORT_LEVELS[number])
        ? candidate
        : candidate === 'max' ? 'xhigh' : undefined;
      return mapped
        ? { openrouter: { reasoning: { effort: mapped, exclude: false } } }
        : undefined;
    }
    return undefined;
  }

  return undefined;
}

export function deepMergeProviderOptions(
  a?: Record<string, Record<string, unknown>>,
  b?: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> | undefined {
  if (!a && !b) return undefined;
  if (!a) return b;
  if (!b) return a;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: Record<string, Record<string, unknown>> = {};
  for (const key of keys) {
    out[key] = { ...(a[key] ?? {}), ...(b[key] ?? {}) };
  }
  return out;
}

/** Per-provider providerOptions to request reasoning/thinking output. */
export function thinkingProviderOptions(npm: string): Record<string, Record<string, unknown>> | undefined {
  if (npm === '@ai-sdk/google') {
    return { google: { thinkingConfig: { includeThoughts: true } } };
  }
  // Responses API: request encrypted reasoning blobs for multi-turn round-trip
  // (proxy owns conversation state — store:false + echo via thinking.signature).
  if (npm === '@ai-sdk/openai') {
    return {
      openai: {
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    };
  }
  return undefined;
}
