// src/claude-identities.ts — the identities clodex presents to Claude Code.
//
// Joins saved favourites with validated aliases, display labels, effective context
// windows and native effort ladders into one entry per `clodex:<provider>:<model>` id.
// `clodex patch` bakes this into the binary; `clodex models --json` reports it.
// Disk-only: preferences + registry models cache, no network, no credentials.

import { loadPreferences } from './config.js';
import {
  contextLimitsFrom,
  readContextStop,
  resolveContextStop,
  selectContextStop,
  type ContextStop,
} from './context-modes.js';
import { lookupKnownContextWindow } from './context-window.js';
import { loadRegistry } from './registry/io.js';
import { projectProviderCachedModels } from './registry/materialize.js';
import { isRetainedOpenCodeGoProvider } from './registry/resolve-template.js';
import { findModelsDevModel } from './registry/models-dev.js';
import { httpProxyDisplayName, httpProxyModelId } from './http-proxy/routes.js';
import { stripOneMContextSuffix } from './context-model-id.js';
import { getPatchReasoningCapabilities } from './provider-factory.js';
import {
  normalizeModelAliases,
  type ModelAliasRejection,
  type StoredModelAlias,
} from './model-aliases.js';
import { projectNativeEffort, type PatchScriptModelConfig } from './native-effort.js';

export interface DesiredPatchConfig {
  config: PatchScriptModelConfig;
  /** Full metadata per patched id, for surfaces that need more than the patch bakes in. */
  metaById: Record<string, PatchModelMeta>;
  /** Model ids whose context window is unknown (defaulting to Claude Code's 200k). */
  unknownWindows: string[];
  /** Saved aliases excluded from the patch while remaining in configuration. */
  rejectedAliases: StoredModelAlias[];
  rejectedAliasRejections: ModelAliasRejection[];
}

/**
 * Resolved per-model metadata. The patch bakes in a subset; the rest describes how
 * the window was arrived at, which `models --json` reports and diagnostics rely on.
 */
export interface PatchModelMeta {
  providerId?: string;
  modelId?: string;
  /** Effective window, after the model's headroom percentage. */
  contextWindow?: number;
  /** Window before headroom was applied. */
  rawContextWindow?: number;
  /** Highest raw window the model accepts. */
  maxContextWindow?: number;
  effectiveContextPercent?: number;
  /** Which stop produced these numbers. */
  contextStop?: ContextStop;
  /** Largest output the model accepts, independent of the input window. */
  maxOutputTokens?: number;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  /** Canonical label, e.g. `GPT-5.6 Sol (OpenAI (ChatGPT))`. */
  displayName?: string;
  effort?: {
    levels: string[];
    defaultLevel: string;
  };
}

/**
 * Build the patch model config from favorites + aliases.
 * Keys are the bare `clodex:<provider>:<model>` ids (no [1m] suffix — the
 * context patch and the suffix are mutually exclusive). Each saved alias of a
 * model becomes one of its identities inside the patched binary: the first
 * saved is the entry's `alias`, any others are `moreAliases`.
 */
export function buildPatchModelConfig(
  favorites: Array<{ providerId: string; modelId: string }>,
  aliases: unknown,
  modelMetaFor: (providerId: string, modelId: string) => PatchModelMeta | undefined,
): DesiredPatchConfig {
  const config: PatchScriptModelConfig = {};
  const metaById: Record<string, PatchModelMeta> = {};
  const unknownWindows: string[] = [];
  const normalizedAliases = normalizeModelAliases(aliases);
  const favoriteTargets = new Set(
    favorites.map(favorite => `${favorite.providerId}:${favorite.modelId}`),
  );
  const targetRejections: ModelAliasRejection[] = normalizedAliases.accepted
    .filter(({ alias }) => (
      !favoriteTargets.has(`${alias.providerId}:${alias.modelId}`)
    ))
    .flatMap(({ sources }) => sources.map(source => ({
      alias: source,
      reason: 'target-not-favorite',
    })));
  // Several saved aliases can name one model (a follow-latest name and a pin that
  // currently agree). Each must be patched: a Map keyed by target kept only the last,
  // so the others got no context window and Claude Code fell back to its 200K default.
  const aliasesByFavorite = new Map<string, string[]>();
  for (const alias of normalizedAliases.aliases) {
    const key = `${alias.providerId}:${alias.modelId}`;
    if (!favoriteTargets.has(key)) continue;
    const names = aliasesByFavorite.get(key) ?? [];
    names.push(alias.name);
    aliasesByFavorite.set(key, names);
  }

  for (const favorite of favorites) {
    const id = stripOneMContextSuffix(httpProxyModelId(favorite.providerId, favorite.modelId));
    if (config[id]) continue;
    const meta = modelMetaFor(favorite.providerId, favorite.modelId);
    const context = meta?.contextWindow;
    const [alias, ...moreAliases] = aliasesByFavorite.get(`${favorite.providerId}:${favorite.modelId}`) ?? [];
    const entry: PatchScriptModelConfig[string] = {};
    if (alias) entry.alias = alias;
    if (moreAliases.length > 0) entry.moreAliases = moreAliases;
    // An absent window and an explicit 200_000 must keep producing the SAME entry: both
    // omit `context`, so `computePatchConfigHash` cannot tell them apart. That equality is
    // what lets a model stop persisting the invented default without marking every patched
    // install stale. Distinguishing them here forces a re-patch for every user.
    if (context === undefined || context <= 0) unknownWindows.push(id);
    else if (context !== 200_000) entry.context = context;
    const display = meta?.displayName?.trim();
    if (display) entry.display = display;
    const effort = projectNativeEffort(meta?.effort);
    if (effort) entry.effort = effort;
    config[id] = entry;
    if (meta) metaById[id] = meta;
  }
  return {
    config,
    metaById,
    unknownWindows,
    rejectedAliases: [
      ...normalizedAliases.rejected,
      ...targetRejections.map(rejection => rejection.alias),
    ],
    rejectedAliasRejections: [
      ...normalizedAliases.rejections,
      ...targetRejections,
    ],
  };
}

/** Read favorites + aliases + registry model metadata from disk (no network, no credentials). */
export interface DesiredPatchConfigOptions {
  /**
   * Honour a launch-scoped `--context` as well as the saved stop. Off for the patch
   * config, which describes a binary that outlives the process; on for read-only
   * surfaces that report what this run is actually using.
   */
  sessionStops?: boolean;
}

export function buildDesiredPatchConfig(
  options: DesiredPatchConfigOptions = {},
): DesiredPatchConfig {
  const prefs = loadPreferences();
  const favorites = prefs.favoriteModels ?? [];
  const aliases = prefs.modelAliases;
  const registry = loadRegistry();

  const providerById = new Map(registry.providers.map(provider => [provider.id, provider]));
  const projectedModelsByProvider = new Map<string, ReturnType<typeof projectProviderCachedModels>>();
  const meta = new Map<string, PatchModelMeta>();
  for (const provider of registry.providers) {
    const projectedModels = projectProviderCachedModels(provider);
    projectedModelsByProvider.set(provider.id, projectedModels);
    for (const model of projectedModels) {
      const npm = model.npm ?? provider.api.npm ?? '';
      const upstreamModelId = model.upstreamModelId ?? model.id;
      const modelsDev = findModelsDevModel(provider.id, model.id);
      const effort = getPatchReasoningCapabilities(npm, upstreamModelId, {
        providerId: provider.id,
        apiBaseUrl: model.apiUrl ?? provider.api.url,
        supportedParameters: model.supportedParameters,
        reasoning: model.reasoning ?? modelsDev?.reasoning,
        interleavedReasoningField:
          model.interleavedReasoningField ?? modelsDev?.interleaved?.field,
        compatibility: model.compatibility,
        upstreamModelId,
      });
      // A patched binary outlives the process that wrote it, so the patch config
      // reads saved stops only: folding a launch-scoped `--context` in would bake a
      // one-off choice and report every later launch as stale.
      const limits = contextLimitsFrom(model, lookupKnownContextWindow(model.id));
      const stop = resolveContextStop(
        limits,
        options.sessionStops
          ? selectContextStop(provider.id, model.id, prefs.modelContextModes)
          : readContextStop(prefs.modelContextModes, provider.id, model.id) ?? 'standard',
      );
      meta.set(`${provider.id}:${model.id}`, {
        providerId: provider.id,
        modelId: model.id,
        contextWindow: stop.effective > 0 ? stop.effective : undefined,
        rawContextWindow: stop.raw > 0 ? stop.raw : undefined,
        maxContextWindow: limits.maxContextWindow,
        effectiveContextPercent: limits.effectiveContextPercent,
        contextStop: stop.stop,
        maxOutputTokens: model.maxOutputTokens,
        pricingBoundary: limits.pricingBoundary,
        // Same label `clodex server` prints at startup and `models --list` shows.
        displayName: httpProxyDisplayName(model, provider.name),
        effort: effort.mode === 'controllable'
          ? { levels: effort.levels, defaultLevel: effort.defaultLevel }
          : undefined,
      });
    }
  }

  const projectedFavorites = favorites.filter(favorite => {
    const provider = providerById.get(favorite.providerId);
    if (!provider || !isRetainedOpenCodeGoProvider(provider)) return true;
    return projectedModelsByProvider.get(provider.id)?.some(model => model.id === favorite.modelId) ?? false;
  });

  return buildPatchModelConfig(
    projectedFavorites,
    aliases,
    (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
  );
}
