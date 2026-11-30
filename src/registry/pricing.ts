// src/registry/pricing.ts — async pricing enrich from ai-model-pricing.com + bundled fallback
//
// Schema mapping:
//   ai-model-pricing.com entries use dollars per 1M tokens (input_per_1m_tokens, output_per_1m_tokens).
//   CachedModel.cost stores the same units as OpenCode models.json ({ input, output } per 1M tokens).
//   Multi-tier rows: prefer tier=standard + modality=text for the provider platform; else first text row.
//
// Model ID normalization (lookup order):
//   1. Exact id / upstreamModelId
//   2. Platform alias from pricing entry (aliases[platform])
//   3. Lowercase id, strip openrouter/ and provider/ prefixes

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import bundledPricing from '../data/pricing-cache.json';
import { getAppHome } from '../paths.js';
import { cancelOnExit } from '../process-exit.js';
import { getTemplateById } from '../provider-templates.js';
import { isRetainedOpenCodeGoProvider, retainedOpenCodeGoTemplate } from './resolve-template.js';
import type { CachedModel, RegistryModelsCache, RegistryProvider } from './types.js';
import { loadRegistryStrict, saveRegistry } from './io.js';
import { withRegistryWriteLock, withRegistryWriteLockSync } from './lock.js';
import { classifyFreeStatus, isFreeStatus } from '../free-models.js';

export const PRICING_API_URL = 'https://ai-model-pricing.com/api/v1/pricing.json';
const FETCH_TIMEOUT_MS = 15_000;
const FILE_MODE = 0o600;

export interface PricingTierRow {
  platform?: string;
  tier?: string;
  modality?: string;
  input_per_1m_tokens?: number;
  output_per_1m_tokens?: number;
  cached_input_per_1m_tokens?: number;
}

export interface PricingModelEntry {
  provider?: string;
  model_id?: string;
  aliases?: Record<string, string>;
  pricing?: PricingTierRow[];
}

export interface PricingCacheFile {
  schema_version?: string;
  generated_at?: string;
  models?: PricingModelEntry[];
}

/** Registry template id → ai-model-pricing platform slug */
export const TEMPLATE_TO_PRICING_PLATFORM: Record<string, string> = {
  groq: 'groq',
  mistral: 'mistral',
  togetherai: 'together',
  cerebras: 'cerebras',
  deepinfra: 'deepinfra',
  xai: 'xai',
  'xai-oauth': 'xai',
  perplexity: 'perplexity',
  cohere: 'cohere',
  openai: 'openai',
  // Sign in with ChatGPT prices like the Codex sign-in, whose records carry templateId `openai`.
  chatgpt: 'openai',
  google: 'google_ai_studio',
  alibaba: 'alibaba',
  openrouter: 'openrouter',
  anthropic: 'anthropic',
  nvidia: 'nvidia',
  venice: 'openrouter',
};

/**
 * Whether provider-supplied prices must survive the global pricing cache.
 *
 * Falls back to the TEMPLATE when the provider record does not carry the flag.
 * An older clodex that parses and re-saves `providers.json` drops fields it
 * does not know, so without this the setting is lost permanently on the next
 * write and a curated price is silently replaced by a cache guess. The
 * consequence is cost display only, which is exactly why it would go
 * unnoticed; reading through to the template makes the flag idempotent.
 *
 * The fallback resolves the retained OpenCode built-in by its COMPLETE
 * identity, not by `templateId` alone. A record that keeps the canonical id
 * while naming another template is still that built-in — same credential
 * lineage, same curated catalog — but `getTemplateById` would answer for a
 * provider that never asked to keep its prices, and the curated costs would be
 * overwritten by a cache guess.
 *
 * An explicit persisted value always wins, in both directions: this decides
 * only what an ABSENT flag means, so a user who deliberately opted a retained
 * record back into cache pricing keeps that choice.
 */
export function providerPreservesModelPricing(
  provider: Pick<RegistryProvider, 'preserveModelPricing' | 'templateId'>
    & Partial<Pick<RegistryProvider, 'id'>>,
): boolean {
  if (provider.preserveModelPricing !== undefined) return provider.preserveModelPricing;
  if (isRetainedOpenCodeGoProvider(provider)) {
    return retainedOpenCodeGoTemplate()?.preserveModelPricing ?? false;
  }
  return getTemplateById(provider.templateId)?.preserveModelPricing ?? false;
}

export function loadBundledPricingCache(): PricingCacheFile {
  return bundledPricing as unknown as PricingCacheFile;
}

function readPricingFile(path: string): PricingCacheFile | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PricingCacheFile;
  } catch {
    return null;
  }
}

function writePricingCache(path: string, data: PricingCacheFile): void {
  mkdirSafe(dirname(path));
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: FILE_MODE });
  try {
    chmodSync(path, FILE_MODE);
  } catch {
    // best-effort
  }
}

function mkdirSafe(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // ignore
  }
}

export function getUserPricingCachePath(): string {
  return join(getAppHome(), 'pricing-cache.json');
}

export function loadPricingCache(): PricingCacheFile {
  return readPricingFile(getUserPricingCachePath()) ?? loadBundledPricingCache();
}

export async function fetchPricingCache(signal?: AbortSignal): Promise<PricingCacheFile | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onCallerAbort, { once: true });
  try {
    const response = await fetch(PRICING_API_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as PricingCacheFile;
    if (!Array.isArray(data.models)) return null;
    writePricingCache(getUserPricingCachePath(), data);
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

function pickPricingRow(rows: PricingTierRow[], platform?: string): PricingTierRow | null {
  const textRows = rows.filter(r => !r.modality || r.modality === 'text');
  const pool = textRows.length > 0 ? textRows : rows;
  if (platform) {
    const platformStandard = pool.find(r => r.platform === platform && r.tier === 'standard');
    if (platformStandard) return platformStandard;
    const platformAny = pool.find(r => r.platform === platform);
    if (platformAny) return platformAny;
  }
  const standard = pool.find(r => r.tier === 'standard');
  if (standard) return standard;
  return pool[0] ?? null;
}

function rowToCost(row: PricingTierRow): CachedModel['cost'] | undefined {
  if (row.input_per_1m_tokens === undefined && row.output_per_1m_tokens === undefined) return undefined;
  return {
    input: row.input_per_1m_tokens ?? 0,
    output: row.output_per_1m_tokens ?? 0,
  };
}

export function normalizeModelIdCandidates(id: string): string[] {
  const trimmed = id.trim();
  const lower = trimmed.toLowerCase();
  const candidates = new Set<string>([trimmed, lower]);
  for (const prefix of ['openrouter/', 'moonshotai/', 'anthropic/', 'openai/']) {
    if (lower.startsWith(prefix)) {
      candidates.add(lower.slice(prefix.length));
      candidates.add(trimmed.slice(prefix.length));
    }
  }
  const slash = lower.indexOf('/');
  if (slash > 0) {
    candidates.add(lower.slice(slash + 1));
  }
  return [...candidates];
}

export interface PricingIndex {
  byId: Map<string, PricingModelEntry>;
}

export function buildPricingIndex(cache: PricingCacheFile): PricingIndex {
  const byId = new Map<string, PricingModelEntry>();
  for (const entry of cache.models ?? []) {
    if (!entry.model_id) continue;
    for (const candidate of normalizeModelIdCandidates(entry.model_id)) {
      byId.set(candidate, entry);
    }
    if (entry.aliases) {
      for (const alias of Object.values(entry.aliases)) {
        for (const candidate of normalizeModelIdCandidates(alias)) {
          byId.set(candidate, entry);
        }
      }
    }
  }
  return { byId };
}

export function lookupModelCost(
  index: PricingIndex,
  modelId: string,
  platform?: string,
): CachedModel['cost'] | undefined {
  for (const candidate of normalizeModelIdCandidates(modelId)) {
    const entry = index.byId.get(candidate);
    if (!entry?.pricing?.length) continue;
    const row = pickPricingRow(entry.pricing, platform);
    const cost = row ? rowToCost(row) : undefined;
    if (cost) return cost;
  }
  return undefined;
}

export function enrichModelsWithPricing(
  models: CachedModel[],
  index: PricingIndex,
  platform?: string,
): CachedModel[] {
  return models.map(model => {
    const cost =
      lookupModelCost(index, model.id, platform) ??
      lookupModelCost(index, model.upstreamModelId, platform);
    if (!cost) return model;
    const freeStatus = classifyFreeStatus({ model: { ...model, cost } });
    return { ...model, cost, isFree: isFreeStatus(freeStatus), freeStatus };
  });
}

export function applyPricingToRegistryProviders(
  registry: import('./types.js').ProviderRegistry,
  cache: PricingCacheFile,
): boolean {
  const index = buildPricingIndex(cache);
  let changed = false;
  for (const provider of registry.providers) {
    if (providerPreservesModelPricing(provider)) continue;
    const platform = TEMPLATE_TO_PRICING_PLATFORM[provider.templateId] ?? TEMPLATE_TO_PRICING_PLATFORM[provider.id];
    const enrichCache = (modelsCache: RegistryModelsCache | undefined) => {
      if (!modelsCache?.models.length) return modelsCache;
      const enriched = enrichModelsWithPricing(modelsCache.models, index, platform);
      if (JSON.stringify(enriched) === JSON.stringify(modelsCache.models)) return modelsCache;
      changed = true;
      return { ...modelsCache, models: enriched };
    };

    const topLevelCache = enrichCache(provider.modelsCache);
    if (topLevelCache !== provider.modelsCache) provider.modelsCache = topLevelCache;
    const defaultCache = enrichCache(provider.defaultModelsCache);
    if (defaultCache !== provider.defaultModelsCache) provider.defaultModelsCache = defaultCache;
    for (const [name, account] of Object.entries(provider.authAccounts ?? {})) {
      const accountCache = enrichCache(account.modelsCache);
      if (accountCache !== account.modelsCache) {
        provider.authAccounts![name] = { ...account, modelsCache: accountCache };
      }
    }
  }
  if (changed) {
    registry.pricingCacheAt = cache.generated_at ?? new Date().toISOString();
  }
  return changed;
}

/** Apply bundled or on-disk pricing cache synchronously (non-blocking enrich baseline). */
export function applyCachedPricing(): boolean {
  return withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    const cache = loadPricingCache();
    const changed = applyPricingToRegistryProviders(registry, cache);
    if (changed) saveRegistry(registry);
    return changed;
  });
}

/**
 * Fetch latest pricing in the background; updates registry when complete. Nothing awaits this,
 * so a requested exit abandons it, as process.exit() used to: the fetch, the wait for the registry
 * lock (another clodex process may hold it), and the registry update.
 */
export function enrichPricingAsync(onComplete?: (updated: boolean) => void): void {
  const controller = new AbortController();
  const { signal } = controller;
  const unregister = cancelOnExit(() => controller.abort());
  void (async () => {
    const fetched = await fetchPricingCache(signal);
    if (signal.aborted) return;
    const cache = fetched ?? loadPricingCache();
    const changed = await withRegistryWriteLock(() => {
      // The wait above already stops on abort; this keeps an update from starting under a lease
      // granted after the exit was requested, should acquiring ever yield before the operation.
      if (signal.aborted) return undefined;
      const registry = loadRegistryStrict();
      const updated = applyPricingToRegistryProviders(registry, cache);
      if (updated) saveRegistry(registry);
      return updated;
    }, { signal });
    if (changed !== undefined) onComplete?.(changed);
  })().catch(() => {
    if (!signal.aborted) onComplete?.(false);
  }).finally(unregister);
}

export function pricingPlatformForProvider(templateId: string, providerId: string): string | undefined {
  return TEMPLATE_TO_PRICING_PLATFORM[templateId] ?? TEMPLATE_TO_PRICING_PLATFORM[providerId];
}
