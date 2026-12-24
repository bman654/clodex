// src/registry/load.ts — materialize registry into runtime LocalProvider[]

import {
  resolveProviderCredentialOverrideState,
  resolveProviderCredentialWithSource,
  resolveProviderOAuthAccountId,
  resolveProviderOAuthProviderData,
} from '../env.js';
import type { CompatibilityAgent } from '../model-compatibility.js';
import type { LocalProvider } from '../types.js';
import { applySelectedOAuthAccounts, availableProviderModels, isAnonymousProvider, materializeRegistry } from './materialize.js';
import type { ProviderRegistry } from './types.js';
import { loadRegistry } from './io.js';

export type LoadedRegistryProviders = LocalProvider[] & {
  readonly blockedProviders: ReadonlyMap<string, string>;
};

function overrideRefusal(providerId: string, variable: string): string {
  return `${variable} is a process-scoped credential with no isolated model catalog `
    + `for provider "${providerId}". Save that credential as a provider or account and refresh its models, `
    + 'or unset the variable.';
}

// Even reading a legacy key can write its journal. Defer that until the selected route is allowed.
export function previewDirectProviders(registry: ProviderRegistry): LoadedRegistryProviders {
  const blockedProviders = new Map<string, string>();
  const providers: LocalProvider[] = [];
  for (const provider of registry.providers) {
    const override = isAnonymousProvider(provider) ? null : resolveProviderCredentialOverrideState(provider.id);
    if (override) {
      blockedProviders.set(provider.id, overrideRefusal(provider.id, override.variable));
      continue;
    }
    providers.push({
      id: provider.id, name: provider.name, authType: provider.authType, apiKey: '',
      models: availableProviderModels(provider, 'claude'),
    });
  }
  return Object.assign(providers, { blockedProviders });
}

/** Load enabled providers from ~/.clodex/providers.json with resolved credentials. */
export async function loadRegistryProviders(
  diag?: (msg: string) => void,
  opts?: { agent?: CompatibilityAgent; warn?: (msg: string) => void; registry?: ProviderRegistry },
): Promise<LoadedRegistryProviders> {
  const registry = opts?.registry ?? loadRegistry(undefined, diag);
  const selection = applySelectedOAuthAccounts(registry.providers, undefined, opts?.warn);
  const providers = selection.providers;
  const selectedRegistry = { ...registry, providers };
  const keys = new Map<string, string>();
  const oauthAccountIds = new Map<string, string>();
  const oauthProviderData = new Map<string, Record<string, unknown>>();
  const blockedProviders = new Map<string, string>(selection.excluded);
  await Promise.all(providers.map(async provider => {
    // Left out of this launch by the account selection: never read its credential.
    if (selection.excluded.has(provider.id)) return;
    if (
      isAnonymousProvider(provider)
      || provider.authType === 'none'
      || provider.authRef === 'none:anonymous'
    ) return;
    let resolved;
    try {
      resolved = await resolveProviderCredentialWithSource(provider.id, provider.authRef, diag);
    } catch (err) {
      diag?.(`${provider.id}: credential unavailable — ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const credentialOverride = resolved.credentialOverride !== undefined;
    if (provider.enabled && resolved.credentialOverride) {
      blockedProviders.set(provider.id, overrideRefusal(provider.id, resolved.credentialOverride.variable));
      return;
    }
    const credentialAvailable = Boolean(resolved.credential);
    if (resolved.credential) keys.set(provider.id, resolved.credential);
    if (provider.authType === 'oauth' && credentialAvailable && !credentialOverride) {
      try {
        const accountId = await resolveProviderOAuthAccountId(provider.authRef, diag);
        if (accountId) oauthAccountIds.set(provider.id, accountId);
        const pd = await resolveProviderOAuthProviderData(provider.authRef, diag);
        if (pd) oauthProviderData.set(provider.id, pd);
      } catch {
        // OAuth metadata is best-effort; credential failure already logged above.
      }
    }
  }));
  const materialized = materializeRegistry(selectedRegistry, provider => keys.get(provider.id) ?? null, opts)
    .map(provider => ({
      ...provider,
      oauthAccountId: oauthAccountIds.get(provider.id),
      providerData: oauthProviderData.get(provider.id),
    }));
  Object.defineProperty(materialized, 'blockedProviders', {
    value: blockedProviders,
    enumerable: false,
  });
  return materialized as LoadedRegistryProviders;
}

/** Sync variant when credentials are already resolved (tests). */
export function loadRegistryProvidersSync(
  resolveKey: (providerId: string, authRef: string) => string | null,
  opts?: { agent?: CompatibilityAgent },
): LocalProvider[] {
  const registry = loadRegistry();
  const selectedRegistry = {
    ...registry,
    providers: applySelectedOAuthAccounts(registry.providers).providers,
  };
  return materializeRegistry(
    selectedRegistry,
    provider => isAnonymousProvider(provider) ? null : resolveKey(provider.id, provider.authRef),
    opts,
  );
}
