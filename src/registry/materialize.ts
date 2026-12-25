// src/registry/materialize.ts — registry entries → LocalProvider runtime shape

import { shouldHideModel, type CompatibilityAgent } from '../model-compatibility.js';
import { deriveBrand } from '../models.js';
import { requiresNewerCodexClient } from '../codex-client-version.js';
import {
  contextLimitsFrom,
  resolveContextStop,
  selectContextStop,
} from '../context-modes.js';
import { applyOAuthSeedContextMetadata, openAiPricingMetadata } from '../data/openai-oauth-models.js';
import {
  chatGptBackendOf,
  isChatGptOAuthProvider,
  isChatGptSiwcProvider,
  providerAuthCommand,
} from './provider-kind.js';
import { lookupKnownContextWindow } from '../context-window.js';
import { cyberAccessProgramList } from '../daybreak.js';
import type { LocalProvider, LocalProviderModel } from '../types.js';
import { normalizeGoogleDisplayName, normalizeGoogleModelId } from './google-model-id.js';
import { findModelsDevModel } from './models-dev.js';
import { applyTemplateModelMetadata } from './fetch-template-models.js';
import type { CachedModel, ProviderRegistry, RegistryProvider } from './types.js';
import { isValidProviderId } from './validate.js';
import {
  isRetainedOpenCodeGoProvider,
  openCodeGoPinnedModelApiUrl,
  retainedOpenCodeGoTemplate,
} from './resolve-template.js';
import { classifyFreeStatus, isFreeStatus } from '../free-models.js';
import { OAUTH_ACCOUNT_ENV } from '../oauth-account-selection.js';

export { OAUTH_ACCOUNT_ENV } from '../oauth-account-selection.js';

export type CredentialResolver = (provider: RegistryProvider) => string | null;

/** Map an AI SDK npm package + API URL to the endpoint shape clodex should use. */
export function resolveEndpoint(
  npm: string,
  apiUrl: string,
): { format: 'anthropic' | 'openai'; baseUrl?: string; completionsUrl?: string } | null {
  if (!npm) return null;
  if (npm === '@ai-sdk/anthropic') {
    return {
      format: 'anthropic',
      baseUrl: (apiUrl || 'https://api.anthropic.com').replace(/\/v1\/?$/, ''),
    };
  }
  if (npm === '@ai-sdk/openai-compatible') {
    if (!apiUrl) return null;
    return {
      format: 'openai',
      completionsUrl: apiUrl.replace(/\/$/, '') + '/chat/completions',
    };
  }
  // Any other npm — SDK adapter owns endpoints.
  return { format: 'openai' };
}

export interface MaterializeOptions {
  agent?: CompatibilityAgent;
}

export { openCodeGoPinnedApiUrl } from './resolve-template.js';

/**
 * Project persisted model caches onto the authority that owns their provider identity.
 * OpenAI API-key caches gain missing pricing metadata without requiring a refresh;
 * retained OpenCode identities are fail-closed against the committed template catalog.
 */
export function projectProviderCachedModels(provider: RegistryProvider): CachedModel[] {
  const cached = provider.modelsCache?.models ?? [];
  if (isChatGptSiwcProvider(provider)) {
    // Sign in with ChatGPT has no Codex client-version gate and no Responses-Lite
    // request shape, so the catalog's Lite/version fields describe nothing this route
    // sends. Drop them after the seed backfill: a route must never carry
    // `useResponsesLite`, and no model may be hidden for a Codex version.
    return applyOAuthSeedContextMetadata(cached).map(model => {
      const {
        useResponsesLite: _lite,
        minimalClientVersion: _minimum,
        withheldAtClientVersion: _withheld,
        ...rest
      } = model;
      return rest;
    });
  }
  if (isChatGptOAuthProvider(provider)) {
    // Preserve unavailable entries in storage so a newer clodex pin restores them
    // without another refresh. All picker, patch and runtime catalogs use this view.
    return applyOAuthSeedContextMetadata(cached).filter(model => !requiresNewerCodexClient(model));
  }
  if (!isRetainedOpenCodeGoProvider(provider)) {
    if (!cached.some(model => (model.npm ?? provider.api.npm) === '@ai-sdk/openai')) return cached;
    return cached.map(model => {
      // A compatible endpoint can use the same ids without OpenAI's prices.
      // Match the effective SDK just as runtime routing does, not the id alone.
      if ((model.npm ?? provider.api.npm) !== '@ai-sdk/openai') return model;
      const pricing = openAiPricingMetadata(model.upstreamModelId ?? model.id);
      return {
        ...model,
        pricingBoundary: model.pricingBoundary ?? pricing.pricingBoundary,
        pricingBoundaryNote: model.pricingBoundaryNote ?? pricing.pricingBoundaryNote,
      };
    });
  }
  const template = retainedOpenCodeGoTemplate();
  return template ? applyTemplateModelMetadata(template, cached) : [];
}

function resolveMaterializedApiUrl(
  cached: CachedModel,
  provider: RegistryProvider,
  npm: string,
): string | null {
  if (!isRetainedOpenCodeGoProvider(provider)) {
    return cached.apiUrl ?? provider.api.url ?? '';
  }
  return openCodeGoPinnedModelApiUrl(npm);
}

/**
 * Apply the selected context stop. `contextWindow` stays the number every consumer
 * already reads, so it carries the effective window rather than the raw one; the raw
 * value is kept alongside for surfaces that explain the choice.
 */
function projectContextStop(
  cached: CachedModel,
  providerId: string,
  modelId: string,
): Pick<
  LocalProviderModel,
  'contextWindow' | 'rawContextWindow' | 'contextStop' | 'pricingBoundary'
> {
  const limits = contextLimitsFrom(cached, lookupKnownContextWindow(modelId));
  const stop = selectContextStop(providerId, modelId);
  const resolved = resolveContextStop(limits, stop);
  return {
    contextWindow: resolved.effective,
    ...(resolved.raw === resolved.effective ? {} : { rawContextWindow: resolved.raw }),
    ...(stop === 'standard' ? {} : { contextStop: stop }),
    ...(limits.pricingBoundary === undefined ? {} : { pricingBoundary: limits.pricingBoundary }),
  };
}

export function cachedModelToLocal(
  cached: CachedModel,
  provider: RegistryProvider,
): LocalProviderModel | null {
  const freeStatus = classifyFreeStatus({
    model: cached,
    providerId: provider.id,
    templateId: provider.templateId,
  });

  const npm = cached.npm ?? provider.api.npm ?? '';
  const apiUrl = resolveMaterializedApiUrl(cached, provider, npm);
  if (apiUrl === null) return null;
  const endpoint = resolveEndpoint(npm, apiUrl);
  if (endpoint === null) return null;

  const modelsDev = findModelsDevModel(provider.id, cached.id);
  const { id, upstreamModelId } = normalizeGoogleModelId(cached.id, npm);
  const normalizedUpstream = normalizeGoogleModelId(cached.upstreamModelId ?? cached.id, npm).upstreamModelId;
  const family = npm === '@ai-sdk/google' ? (id.split(/[-/:]/)[0] ?? id) : (cached.family ?? '');

  return {
    id,
    name: npm === '@ai-sdk/google' ? normalizeGoogleDisplayName(cached.name, id) : cached.name,
    family,
    brand: npm === '@ai-sdk/google' ? deriveBrand(family) : (cached.brand ?? deriveBrand(cached.family ?? '')),
    modelFormat: (cached.modelFormat === 'anthropic' || cached.modelFormat === 'openai' ? cached.modelFormat : undefined) ?? endpoint.format,
    upstreamModelId: normalizedUpstream,
    baseUrl: endpoint.baseUrl,
    completionsUrl: endpoint.completionsUrl,
    npm: npm || undefined,
    apiBaseUrl: apiUrl || undefined,
    cost: cached.cost,
    isFree: isFreeStatus(freeStatus),
    freeStatus,
    ...projectContextStop(cached, provider.id, id),
    maxOutputTokens: cached.maxOutputTokens,
    supportedParameters: cached.supportedParameters,
    reasoning: cached.reasoning ?? modelsDev?.reasoning,
    interleavedReasoningField: cached.interleavedReasoningField ?? modelsDev?.interleaved?.field,
    useResponsesLite: cached.useResponsesLite,
    preferWebSockets: cached.preferWebSockets,
    cyberAccessPrograms: cyberAccessProgramList(cached.cyberAccessPrograms),
    modalities: cached.modalities,
    compatibility: cached.compatibility,
  };
}

export function isAnonymousProvider(
  provider: Pick<RegistryProvider, 'authRef' | 'authType'>,
): boolean {
  return provider.authType === 'none' && provider.authRef === 'none:anonymous';
}

export function hasLegacyCustomAuth(provider: RegistryProvider): boolean {
  return provider.authType === undefined
    && (provider.templateId === 'custom-openai' || provider.templateId === 'custom-anthropic')
    && provider.authRef === `keyring:provider:${provider.id}`;
}

export function isLegacyAnonymousCustomEndpoint(
  provider: RegistryProvider,
  credential: string | null,
): boolean {
  return hasLegacyCustomAuth(provider) && credential === 'local';
}

/**
 * Resolve the selected OAuth account slot for a provider, highest precedence
 * first: CLODEX_OAUTH_ACCOUNT, then the provider's stored `activeAuthAccount`,
 * then its own default credential. The winner swaps the provider's authRef for
 * that slot's, so every downstream consumer — credential resolution, OAuth
 * metadata, token refresh persistence — transparently uses that account.
 * Providers without slots ignore the selector (it only chooses among slots
 * where slots exist); naming a missing slot on a provider that has slots is
 * a hard error, because silently falling back to the default account would
 * run the session as the wrong identity.
 */
export function applySelectedOAuthAccount(
  provider: RegistryProvider,
  selected: string | undefined = process.env[OAUTH_ACCOUNT_ENV],
  warn?: (message: string) => void,
): RegistryProvider {
  const requested = selected?.trim().toLowerCase();
  // The environment wins so a single command can borrow another identity
  // without disturbing the stored choice every other launch depends on.
  const fromEnvironment = Boolean(requested);
  const name = requested || provider.activeAuthAccount?.trim();
  if (!name) return provider;
  // A disabled provider cannot participate in the launch, so a stale selector
  // aimed at it must not throw and take the whole catalog load down.
  if (!provider.enabled) return provider;
  if (provider.authType !== 'oauth') return provider;
  const slots = provider.authAccounts;
  const stored = provider.activeAuthAccount?.trim();
  // Keyed on whether a STORED selection exists, not on which selector won.
  //
  // An environment selector aimed at a provider with no slots at all is
  // ignored: it only ever chooses AMONG slots, and a stale variable must not
  // take down a catalog load. A stored selection is different — the registry
  // serializes selector-only state as valid, so a missing slot table means a
  // deliberate choice can no longer be honoured, and continuing would run
  // every launch as the wrong identity in silence.
  //
  // Gating on `fromEnvironment` conflated the two: exporting the variable for
  // ANY provider made every orphaned stored selection silently resolve to the
  // provider default, which is the exact substitution this branch exists to
  // refuse. The environment cannot rescue a broken stored selection, because
  // with no slot table it has nothing to select either.
  if (!slots || Object.keys(slots).length === 0) {
    if (stored === undefined || stored === '') {
      if (fromEnvironment) {
        warn?.(`${OAUTH_ACCOUNT_ENV}=${requested} ignored for provider "${provider.id}" because it has no named account slots.`);
      }
      return provider;
    }
    throw new Error(
      `Provider "${provider.id}" is set to use account "${stored}", but it has no named accounts. `
      + `Re-add the account with: ${providerAuthCommand(provider.id)} --account ` + stored
      + ', or clear the selection with: clodex providers',
    );
  }
  if (!Object.prototype.hasOwnProperty.call(slots, name)) {
    const available = Object.keys(slots).sort().join(', ');
    // The stored selector reaches here only once its slot is gone, so it needs
    // the repair path rather than the add-an-account one: the account was
    // chosen deliberately, and falling back to the default would run every
    // future launch as the wrong identity without ever saying so.
    throw new Error(
      fromEnvironment
        ? `CLODEX_OAUTH_ACCOUNT=${name}: provider "${provider.id}" has no account named "${name}" (available: ${available}). `
          + `Add it with: ${providerAuthCommand(provider.id)} --account ` + name
        : `Provider "${provider.id}" is set to use account "${name}", which no longer exists (available: ${available}). `
          + 'Choose another with: clodex providers',
    );
  }
  const account = slots[name]!;
  const projected = { ...provider, authRef: account.authRef };
  if (fromEnvironment && name !== stored) {
    // The top-level cache belongs to the persisted selection. A temporary
    // account must use only the catalog discovered with that slot; pairing its
    // credential with another account's entitlements can advertise inaccessible
    // models or hide models it owns. No slot cache means fail closed.
    if (account.modelsCache) projected.modelsCache = account.modelsCache;
    else delete projected.modelsCache;
  } else if (!projected.modelsCache && account.modelsCache) {
    // A slot-specific refresh may have populated the safe cache before this
    // account became the persisted selection.
    projected.modelsCache = account.modelsCache;
  }
  return projected;
}

export interface OAuthAccountSelectionResult {
  /** Every provider, the selected slot applied; an excluded provider is returned disabled. */
  providers: RegistryProvider[];
  /** Providers left out of this launch, with the warning that explains why. */
  excluded: Map<string, string>;
}

function hasOAuthSlot(provider: RegistryProvider, name: string): boolean {
  return provider.enabled
    && provider.authType === 'oauth'
    && Object.prototype.hasOwnProperty.call(provider.authAccounts ?? {}, name);
}

/**
 * Apply the account selection to every provider of a launch.
 *
 * `CLODEX_OAUTH_ACCOUNT` is one process-wide name, and two providers can now hold named
 * slots (the Codex sign-in and Sign in with ChatGPT). When at least one of them has the
 * named slot, a provider whose slot table lacks it is LEFT OUT of the launch — its
 * models are unavailable, with one warning naming provider and account — rather than
 * taking every other provider down with it. It is never run as its default identity
 * instead: that silent substitution is what the per-provider rule exists to refuse.
 * When no provider has the slot, `applySelectedOAuthAccount` decides exactly as before: a
 * provider with slots throws, and one with no slots at all ignores the variable (with a
 * warning) and keeps its default sign-in. Stored selections are unaffected: a broken one
 * is still a hard error.
 */
export function applySelectedOAuthAccounts(
  providers: RegistryProvider[],
  selected: string | undefined = process.env[OAUTH_ACCOUNT_ENV],
  warn?: (message: string) => void,
): OAuthAccountSelectionResult {
  const requested = selected?.trim().toLowerCase();
  const someProviderHasSlot = requested
    ? providers.some(provider => hasOAuthSlot(provider, requested))
    : false;
  const excluded = new Map<string, string>();
  const applied = providers.map(provider => {
    const slots = Object.keys(provider.authAccounts ?? {});
    if (
      requested
      && someProviderHasSlot
      && provider.enabled
      && provider.authType === 'oauth'
      && slots.length > 0
      && !hasOAuthSlot(provider, requested)
    ) {
      const reason = `${OAUTH_ACCOUNT_ENV}=${requested}: provider "${provider.id}" has no account named "${requested}" `
        + `(available: ${slots.sort().join(', ')}), so its models are unavailable for this launch. `
        + `Add it with: ${providerAuthCommand(provider.id)} --account ${requested}`;
      excluded.set(provider.id, reason);
      warn?.(reason);
      return { ...provider, enabled: false };
    }
    return applySelectedOAuthAccount(provider, selected, warn);
  });
  return { providers: applied, excluded };
}

/**
 * Project the OAuth identity a provider would use if enabled, while preserving
 * its current enabled flag. Display and explicit-refresh surfaces use this for
 * dormant providers: their catalog must describe the selected account that
 * will become active, not whichever account happened to populate the
 * top-level cache before the provider was disabled.
 */
export function projectSelectedOAuthAccount(
  provider: RegistryProvider,
  selected: string | undefined = process.env[OAUTH_ACCOUNT_ENV],
): RegistryProvider {
  const dormantOAuth = provider.authType === 'oauth' && !provider.enabled;
  const candidate = dormantOAuth ? { ...provider, enabled: true } : provider;
  const projected = applySelectedOAuthAccount(candidate, selected);
  return dormantOAuth ? { ...projected, enabled: false } : projected;
}

export function availableProviderModels(provider: RegistryProvider, agent: CompatibilityAgent): LocalProviderModel[] {
  const freeOnly = provider.subscriptionFilter === 'free';
  const models: LocalProviderModel[] = [];
  for (const cached of projectProviderCachedModels(provider)) {
    const freeStatus = classifyFreeStatus({
      model: cached,
      providerId: provider.id,
      templateId: provider.templateId,
    });
    if (freeOnly && !isFreeStatus(freeStatus)) continue;
    const model = cachedModelToLocal(cached, provider);
    if (!model) continue;
    if (shouldHideModel({ providerId: provider.id, modelId: model.id, agent })) continue;
    models.push(model);
  }
  return models;
}

function materializeOne(
  provider: RegistryProvider,
  resolveCredential: CredentialResolver,
  agent: CompatibilityAgent,
): LocalProvider | null {
  if (!provider.enabled) return null;
  if (!isValidProviderId(provider.id)) return null;

  const explicitAnonymous = isAnonymousProvider(provider);
  const credential = explicitAnonymous ? null : resolveCredential(provider);
  const legacyAnonymous = isLegacyAnonymousCustomEndpoint(provider, credential);
  if (provider.authType === undefined && credential === 'local' && !legacyAnonymous) return null;
  const anonymous = explicitAnonymous || legacyAnonymous;
  const apiKey = anonymous ? '' : credential ?? '';
  const models = availableProviderModels(provider, agent);
  if (models.length === 0) return null;

  if (!apiKey.trim() && !anonymous) return null;

  const chatGptBackend = anonymous ? undefined : chatGptBackendOf(provider);
  return {
    id: provider.id,
    name: provider.name,
    apiKey,
    authRef: anonymous ? 'none:anonymous' : provider.authRef,
    authType: anonymous ? 'none' : provider.authType,
    ...(chatGptBackend ? { chatGptBackend } : {}),
    headers: provider.api.headers,
    models,
  };
}

/** Convert enabled registry providers with credentials into launch-time LocalProvider[]. */
export function materializeRegistry(
  registry: ProviderRegistry,
  resolveCredential: CredentialResolver,
  opts?: MaterializeOptions,
): LocalProvider[] {
  const agent = opts?.agent ?? 'claude';
  const result: LocalProvider[] = [];
  for (const provider of registry.providers) {
    const local = materializeOne(provider, resolveCredential, agent);
    if (local) result.push(local);
  }
  return result;
}
