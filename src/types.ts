// src/types.ts

import type { FreeStatus } from './free-models.js';
import type { ModelRuntimeCompatibility } from './model-runtime-compatibility.js';
import type { CyberAccessProgram } from './daybreak.js';
import type { ChatGptBackend } from './registry/provider-kind.js';

export type ModelFormat = 'anthropic' | 'openai' | 'unsupported';

export type StarterCommand = 'root' | 'claude' | 'server' | 'models' | 'providers' | 'patch' | 'install-vscode-launcher';

export interface ModelCost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}


export interface LocalProviderModel {
  id: string;
  name: string;
  family: string;
  brand: string;
  modelFormat: 'anthropic' | 'openai';
  /** Wire id sent to the upstream API (OpenCode api.id); may differ from catalog id, e.g. gpt-5.5-fast → gpt-5.5. */
  upstreamModelId: string;
  baseUrl?: string;        // set for anthropic-format models
  completionsUrl?: string; // set for openai-format models
  npm?: string;            // OpenCode api.npm package, e.g. @ai-sdk/xai (SDK routing)
  apiBaseUrl?: string;     // raw api.url, for openai-compatible/openrouter SDK base URL
  cost?: ModelCost;
  /** Window to report to clients, after the selected context stop and its headroom. */
  contextWindow?: number;
  /** Raw window behind `contextWindow`, set only when headroom made them differ. */
  rawContextWindow?: number;
  /** Selected stop, omitted while the model is on its standard window. */
  contextStop?: 'standard' | 'max' | number;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  /** Largest output the model accepts, independent of the input window. */
  maxOutputTokens?: number;
  /** Provider-reported request parameters, e.g. OpenRouter supported_parameters. */
  supportedParameters?: string[];
  /** Broad model metadata: model can produce reasoning/thinking output. */
  reasoning?: boolean;
  /** Streaming/interleaved reasoning field name from metadata, e.g. reasoning_content. */
  interleavedReasoningField?: string;
  /** Backend capability: model requires the Responses-Lite request shape (x-openai-internal-codex-responses-lite). */
  useResponsesLite?: boolean;
  /** Backend capability: model must use the WebSocket Responses transport instead of HTTP. */
  preferWebSockets?: boolean;
  /** Access programs the ChatGPT Codex catalog offers this account for the model. */
  cyberAccessPrograms?: CyberAccessProgram[];
  /** OpenCode Zen free-tier models only. */
  isFree?: boolean;
  freeStatus?: FreeStatus;
  modalities?: ('text' | 'image')[];
  /** Provider-neutral per-model wire quirks. */
  compatibility?: ModelRuntimeCompatibility;
}

export interface LocalProvider {
  id: string;
  name: string;
  apiKey: string;
  authRef?: string;
  authType?: 'api' | 'oauth' | 'none';
  oauthAccountId?: string;
  providerData?: Record<string, unknown>;
  /** ChatGPT-plan backend (Codex sign-in or Sign in with ChatGPT); undefined for other providers. */
  chatGptBackend?: ChatGptBackend;
  /** Static headers sent on every upstream request (e.g. a plan/auth-tracking header a custom endpoint requires). */
  headers?: Record<string, string>;
  models: LocalProviderModel[];
}

export interface FavoriteModel {
  providerId: string;
  modelId: string;
}

/** Short model name accepted by Claude HTTP-proxy mode for a saved favorite. */
export interface ModelAlias extends FavoriteModel {
  name: string;
  /** Send a Daybreak access program, chosen from the model's catalog entry. */
  daybreak?: true;
}

export type BridgeMode = 'endpoint' | 'proxy';

export interface UserPreferences {
  lastModel?: string;
  lastProvider?: string;
  recentModelsByProvider?: Record<string, string[]>;
  favoriteModels?: FavoriteModel[];
  modelAliases?: ModelAlias[];
  /** Saved context stop per `<provider-id>:<model-id>`, set by `models --context`. */
  modelContextModes?: Record<string, 'standard' | 'max' | number>;
  /** Remembered bridge mode for `clodex claude` (set by --endpoint / --proxy). */
  claudeBridgeMode?: BridgeMode;
  /** Remembered bridge mode for `clodex server` (set by --endpoint / --proxy). */
  serverBridgeMode?: BridgeMode;
  /** Manual binary path overrides (e.g. the claude binary). */
  appPathOverrides?: Record<string, string>;
  /** Explicit opt-in to execute ~/.clodex/local-patches.mjs during patch runs. */
  localPatchesEnabled?: boolean;
  recentLaunchFolders?: string[];
  /**
   * The context-window guard: `enforce` (the default, when unset) refuses requests past the
   * window's compaction point, `off` does nothing. `CLODEX_CONTEXT_GUARD` overrides it. Read as
   * `unknown`: a hand-edited value is parsed, and any value but those two means `off`.
   */
  contextGuard?: unknown;
  /**
   * `"off"` (or `false`, `"0"`, `"no"`, any case) stops every launcher from loading clodex's Claude
   * Code mod; `CLODEX_CLAUDE_MOD` with the same values does it for one process and wins over this.
   * The rollback that needs no downgrade. Read by `readModSwitch`.
   */
  claudeMod?: string | boolean;
  /**
   * The context window a session gets when its main model is not a clodex model, and so the window
   * clodex subagents compact at. Defaults to the largest window the gateway serves.
   */
  baseWindow?: number;
  server?: {
    savedPassword?: string;
    /** Provider ids exposed by `clodex server`. */
    exposedProviders?: string[];
    /** Reverse gateway ids for model discovery. */
    maskGatewayIds?: boolean;
    /** Expose only models saved via `clodex models`. */
    favoritesOnly?: boolean;
    /** Saved listen mode for one-step `clodex server --quick` launches. */
    listenMode?: 'local' | 'network';
  };
}

export interface ParsedArgs {
  command: StarterCommand;
  showHelp: boolean;
  showVersion: boolean;
  dryRun: boolean;
  trace: boolean;
  claudeArgs: string[];
  /** clodex boot provider (claude); not passed to child CLI */
  launchProvider?: string;
  /** clodex boot model (claude); not passed to child CLI */
  launchModel?: string;
  /** --fast (claude): Codex fast mode — sets CLODEX_SERVICE_TIER=fast for this launch. */
  fast?: boolean;
  /** Explicit bridge mode from --endpoint / --proxy — applies to this run only. */
  bridgeMode?: BridgeMode;
  /** --save-mode: persist the explicit bridge mode as this command's default. */
  saveBridgeMode?: boolean;
  /** Start `clodex server` from saved/default settings without prompts. */
  serverQuick?: boolean;
  /** One-run listen override for `clodex server`. */
  serverListenMode?: 'local' | 'network';
  /** One-run provider exposure mode for `clodex server`. */
  serverProvidersMode?: 'all' | 'favorites' | 'specific';
  /** One-run provider ids when serverProvidersMode is `specific`. */
  serverProviderIds?: string[];
  /** One-run discovery id masking override. */
  serverMaskGatewayIds?: boolean;
  /** One-run network password for `clodex server`. */
  serverPassword?: string;
  /** One-run TCP port override for `clodex server` (endpoint and proxy modes). */
  serverPort?: number;
  /** Opt-in server request-envelope and WebSocket head diagnostics. */
  serverWsDiagnostics?: boolean;
  /** Skip registering this `clodex server` in ~/.clodex/server-runtime.json discovery. */
  serverNoDiscovery?: boolean;
  /** Print saved proxy-mode model names without opening the favorites manager. */
  favoritesList?: boolean;
  /** Save a short proxy-mode model alias (`name=clodex:provider:model`). */
  favoritesAlias?: string;
  /** Remove a saved short proxy-mode model alias. */
  favoritesUnalias?: string;
  /** With `models --alias`: send a Daybreak access program through that alias. */
  favoritesDaybreak?: boolean;
  /** Print resolved metadata for saved favorites as JSON. */
  favoritesJson?: boolean;
  /** Context stop assignments (`<model-ref>=standard|max|default|<tokens>`). */
  contextStops?: string[];
  /** With `models --context`: write the stop to preferences instead of this run only. */
  contextSave?: boolean;
  /** clodex patch: restore the pristine Claude Code binary. */
  patchRestore?: boolean;
  /** clodex patch: persistently enable or disable local patch execution. */
  patchLocalPatches?: boolean;
  error?: string;
}

export interface ConflictInfo {
  name: string;
  value: string;
}
