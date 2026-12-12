// src/data/openai-oauth-models.ts
//
// Static seed list of GPT models accessible via ChatGPT Plus / Pro OAuth.
//
// WHY STATIC: OAuth access tokens from auth.openai.com are NOT developer API keys
// (sk-...) and are rejected by api.openai.com/v1/models. The Codex backend exposes
// its own account-scoped catalog, which discovery reads when reachable; these seeds
// are the fallback and stay authoritative whenever that probe fails or returns
// nothing. Availability still varies by tier, so the full set is listed and the user
// discovers what their plan unlocks at inference time.

import { lookupKnownContextWindow } from '../context-window.js';
import { deriveBrand } from '../models.js';
import type { CachedModel } from '../registry/types.js';

interface OAuthModelSeed {
  id: string;
  name: string;
  /** ChatGPT Codex client input window, which may differ from the public API model. */
  contextWindow?: number;
  /** Highest input window the Codex catalog allows, reachable via the `max` stop. */
  maxContextWindow?: number;
  /** Share of the raw window a client fills; mirrors the Codex catalog field. */
  effectiveContextPercent?: number;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  pricingBoundaryNote?: string;
  /** Largest output the model accepts, independent of the input window. */
  maxOutputTokens?: number;
  reasoning?: boolean;
  /** Backend capability seed — mirrors the live use_responses_lite/prefer_websockets flags. */
  useResponsesLite?: boolean;
  preferWebSockets?: boolean;
  minimalClientVersion?: string;
}

/**
 * GPT-5.6 prices prompts above this input size at 2x input and 1.5x output for the
 * full request, not just the overage. That is why the Codex-reported window sits
 * here rather than at the model ceiling, except where a ChatGPT plan moves the band below.
 */
const GPT_HIGH_CONTEXT_PRICING_BOUNDARY = 272_000;
const GPT_HIGH_CONTEXT_PRICING_NOTE =
  'Above it, OpenAI prices the full request at 2x input and 1.5x output.';

// Models that the ChatGPT Codex backend (chatgpt.com/backend-api/codex) explicitly rejects
// for OAuth-authenticated ChatGPT accounts. The API returns HTTP 400 with:
//   "The '<model>' model is not supported when using Codex with a ChatGPT account."
// These models may be valid via OpenAI developer API keys (api.openai.com) — they are
// only excluded from the OAuth path. Update this set when OpenAI changes availability.
export const CHATGPT_CODEX_UNSUPPORTED_MODELS = new Set<string>([
  'gpt-5.5-fast',   // confirmed: rejected by chatgpt.com/backend-api/codex
]);

// Models available via ChatGPT Plus/Pro OAuth (chatgpt.com/backend-api/codex).
// Ordered from newest to oldest within each tier.
// Ceilings are what the Codex catalog reports, which is lower than the published
// model spec and varies by plan, so discovery overrides these whenever it answers.
// A model with no ceiling here has none above its default window.
// Minimum client versions and transport flags checked against the live catalog on 2026-09-24.
const OPENAI_OAUTH_MODEL_SEEDS: OAuthModelSeed[] = [
  // GPT-6.3 Astra. The window, ceiling and Responses-Lite flags are what the live Codex
  // catalog returned on 2026-12-11. The catalog publishes minimal_client_version
  // 0.177.0, but omitted the row at 0.177.0 and listed it at 0.177.1 (#376), so this
  // seed records that observed gate, as gpt-6.1-sol's does. It reports no output
  // limit, so none is seeded. CODEX_RESPONSES_LITE_VERSION must stay at or above this.
  { id: 'gpt-6.3-astra',        name: 'GPT-6.3 Astra',     contextWindow: 272_000, maxContextWindow: 872_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.177.1' },
  // GPT-6.2 family. The windows and Responses-Lite flags are what the live Codex
  // catalog returned on 2026-11-17. Both rows publish minimal_client_version 0.166.0
  // and were omitted at 0.159.0; the catalog reports no output limit for them, so
  // none is seeded rather than guessed. CODEX_RESPONSES_LITE_VERSION must stay at
  // or above 0.166.0.
  { id: 'gpt-6.2-sol',          name: 'GPT-6.2 Sol',       contextWindow: 500_000, maxContextWindow: 872_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.166.0' },
  { id: 'gpt-6.2-astra',        name: 'GPT-6.2 Astra',     contextWindow: 272_000, maxContextWindow: 872_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.166.0' },
  // GPT-6.1 Sol: the 500K window and 872K ceiling are what the live Codex catalog
  // returned on 2026-10-13 (the window was 272K until then); a request near 872K has
  // not been tried. The output limit
  // is the model card's. The catalog reports minimal_client_version 0.153.0, but on a
  // Plus account versions through 0.158.0 were refused and 0.159.0 worked (#298), so
  // this seed records that observed gate. A live refresh stores the catalog's value
  // instead. CODEX_RESPONSES_LITE_VERSION must stay at or above this.
  { id: 'gpt-6.1-sol',          name: 'GPT-6.1 Sol',       contextWindow: 500_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.159.0' },
  // GPT-6 family. The window, ceiling and Responses-Lite flags are what the live
  // Codex catalog returned (Astra on 2026-09-04, Sol and Luna on 2026-09-22) and are
  // deliberately NOT the published API numbers: the model cards list a 1,050,000
  // context window, but the Codex client is served a smaller one, and this path is
  // Codex-only. All three cards publish a 128,000 output limit and the same 272K
  // pricing boundary as the GPT-5.6 family.
  { id: 'gpt-6-astra',          name: 'GPT-6 Astra',       contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.153.0' },
  { id: 'gpt-6-sol',            name: 'GPT-6 Sol',         contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.155.0' },
  { id: 'gpt-6-luna',           name: 'GPT-6 Luna',        contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.155.0' },
  // "An alias for our flagship general-purpose models, with safeguards calibrated
  // for defensive cybersecurity work" — access is gated on a separate opt-in
  // program, so most installs will never see this id in their catalog.
  { id: 'gpt-daybreak-blue-latest', name: 'GPT Daybreak Blue', contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.144.0' },
  // GPT-5.6 family (Sol / Terra / Luna)
  { id: 'gpt-5.6-sol',          name: 'GPT-5.6 Sol',       contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.144.0' },
  { id: 'gpt-5.6-terra',        name: 'GPT-5.6 Terra',     contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.144.0' },
  { id: 'gpt-5.6-luna',         name: 'GPT-5.6 Luna',      contextWindow: 272_000, maxContextWindow: 872_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: true, preferWebSockets: true, minimalClientVersion: '0.144.0' },
  // GPT-5.5 family (Pro)
  { id: 'gpt-5.5',              name: 'GPT-5.5',           contextWindow: 272_000, maxContextWindow: 272_000, maxOutputTokens: 128_000, reasoning: true, useResponsesLite: false, preferWebSockets: true, minimalClientVersion: '0.124.0' },
  // GPT-5.4 family
  { id: 'gpt-5.4',              name: 'GPT-5.4',           contextWindow: 272_000, maxContextWindow: 1_000_000 },
  { id: 'gpt-5.4-mini',         name: 'GPT-5.4 Mini',      contextWindow: 272_000 },
  // GPT-5 base (Pro / Plus)
  { id: 'gpt-5',                name: 'GPT-5',             contextWindow: 272_000, reasoning: true },
  // o-series reasoning (Plus+)
  { id: 'o4-mini',              name: 'o4 Mini',           reasoning: true },
  { id: 'o3',                   name: 'o3',                contextWindow: 200_000, reasoning: true },
  { id: 'o3-mini',              name: 'o3 Mini',           reasoning: true },
  { id: 'o1',                   name: 'o1',                contextWindow: 200_000, reasoning: true },
  { id: 'o1-mini',              name: 'o1 Mini',           contextWindow: 128_000, reasoning: true },
];

/** Models priced with a higher-rate band above a documented input size. */
/**
 * Families that price the whole request at a higher rate above a documented input
 * size. Read the family version rather than listing ids, so a later family is
 * covered the day it ships: a boundary asserted where there is none costs the user
 * one notice, while a missing boundary means they cross into the higher rate with
 * no warning at all (see reportPricingBoundaryCrossing). gpt-5.4 and earlier are
 * deliberately excluded — no published boundary.
 */
function hasPricingBoundary(id: string): boolean {
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(id);
  if (version) {
    const major = Number(version[1]);
    const minor = version[2] ? Number(version[2]) : 0;
    if (major > 5 || (major === 5 && minor >= 5)) return true;
  }
  // Codenamed aliases carry no version to read; they track the current flagship.
  return /^gpt-daybreak(?:-|$)/i.test(id);
}

/**
 * Pricing-band metadata for OpenAI model ids at API-key rates; Codex-plan routes go
 * through openAiOAuthPricingMetadata, which applies the plan's own bands.
 * Applied to discovered models too so models outside the seed report their boundary.
 */
export function openAiPricingMetadata(
  id: string,
): { pricingBoundary?: number; pricingBoundaryNote?: string } {
  if (!hasPricingBoundary(id)) return {};
  return {
    pricingBoundary: GPT_HIGH_CONTEXT_PRICING_BOUNDARY,
    pricingBoundaryNote: GPT_HIGH_CONTEXT_PRICING_NOTE,
  };
}

/**
 * Bands a ChatGPT/Codex plan sets differently from API keys. OpenAI raised GPT-6.1
 * Sol's Codex default window to 500K on 2026-10-13 with no long-context fees for
 * usage from a ChatGPT subscription; API keys still pay the higher rate above 272K,
 * so this is OAuth-only. The waiver is read as covering the new 500K default and no
 * more, so the band moves to 500K rather than disappearing: a larger stop still
 * warns. Every other model keeps its band on both paths.
 */
const CHATGPT_PLAN_PRICING_BANDS: ReadonlyMap<string, ReturnType<typeof openAiPricingMetadata>> =
  new Map([
    ['gpt-6.1-sol', {
      pricingBoundary: 500_000,
      pricingBoundaryNote: 'Above it, ChatGPT plan usage may be charged long-context fees.',
    }],
  ]);

/** Pricing-band metadata for a model reached through a ChatGPT/Codex sign-in. */
export function openAiOAuthPricingMetadata(id: string): ReturnType<typeof openAiPricingMetadata> {
  return CHATGPT_PLAN_PRICING_BANDS.get(id) ?? openAiPricingMetadata(id);
}

/**
 * The share clodex used to impose on every ChatGPT OAuth window before reporting it.
 * Kept only to recognise and discard the value in caches written by those versions.
 */
const LEGACY_IMPOSED_CONTEXT_PERCENT = 95;

/**
 * Drop a context share that clodex imposed on itself rather than being told.
 *
 * The Codex catalog does not report `effective_context_window_percent` — it is null
 * for every model it returns — and no clodex command writes the field, so a cached
 * 95 can only be the default older versions injected at discovery. Reporting a
 * window 5% below the provider's real one made Claude Code compact early for no
 * benefit: it already holds back a flat 33,000 tokens of its own (a 20,000 response
 * reserve plus a 13,000 summary buffer) and applies no share of its own to the
 * number it is given, so the reduction was pure loss of usable context.
 *
 * Discarded at projection rather than at refresh so an install that never re-runs
 * `clodex providers refresh-models` still gets its window back. The cache file itself
 * is never rewritten by this, so the check has to stay for as long as those caches do.
 *
 * KNOWN LIMITATION: this keys on the value, and 95 is exactly the share the Codex
 * client uses, so it is the most plausible number the catalog would ever start
 * reporting. If it does, clodex will ignore it. That is a deliberate trade rather than
 * an oversight — 95 is a CLIENT-side convention, and clodex is not the client; Claude
 * Code is, and it does its own reserving. Revisit if the catalog ever populates this
 * field, which it does not today (null for all ten models it returns, 2026-09-05).
 */
function migratedEffectiveContextPercent(cached: number | undefined): number | undefined {
  return cached === LEGACY_IMPOSED_CONTEXT_PERCENT ? undefined : cached;
}

/**
 * Fill context metadata that a catalog cached before these fields existed is missing.
 * Only absent fields are filled, so live discovery always wins; without this a stale
 * cache reports no reachable ceiling, collapsing the larger stop onto the standard one.
 *
 * The pricing band is not read from the cache at all. The Codex catalog never reports
 * one, so a cached band is only what clodex derived when it last refreshed, and keeping
 * it would leave the old warnings on a model whose band has since moved until the
 * user happened to refresh again.
 *
 * `reasoning` is the other field a seed OVERRIDES rather than merely fills. The Codex
 * catalog has never reported it: a cached value was written by whatever id guess the
 * installed clodex made at refresh time, so a stale `false` is a stale guess, not
 * user data or a provider answer. Leaving it authoritative meant a user who had
 * refreshed under an older clodex kept the old verdict for a model this table now
 * knows — the effort selector stayed hidden until they happened to re-run
 * `clodex providers refresh-models`. Only seeded ids are affected; anything absent
 * from the seed keeps its cached value.
 *
 * `contextWindow`, `useResponsesLite` and `preferWebSockets` are backfilled, never
 * overridden: the Codex catalog does report them, so a cached value — `false`
 * included — is a provider answer. The flags go missing on a row an older clodex wrote
 * before it seeded the id, through a fallback catalog that does not carry them; left
 * absent, a Responses-Lite model (GPT-6, Daybreak Blue) is sent without the headers the
 * backend requires and every request is refused. The window goes missing only on rows
 * written after refresh stopped persisting an invented default window (earlier rows
 * carry an explicit 200,000, which is kept). For GPT-6 ids an absent window lets the
 * 1,050,000 heuristic clamp to the ceiling instead of the standard window.
 */
export function applyOAuthSeedContextMetadata(models: CachedModel[]): CachedModel[] {
  const seedById = new Map(buildOpenAiOAuthModels().map(model => [model.id, model]));
  return models.map(model => {
    const seed = seedById.get(model.id);
    const pricing = openAiOAuthPricingMetadata(model.id);
    return {
      ...model,
      contextWindow: model.contextWindow ?? seed?.contextWindow,
      maxContextWindow: model.maxContextWindow ?? seed?.maxContextWindow,
      effectiveContextPercent: migratedEffectiveContextPercent(model.effectiveContextPercent),
      pricingBoundary: seed?.pricingBoundary ?? pricing.pricingBoundary,
      pricingBoundaryNote: seed?.pricingBoundaryNote ?? pricing.pricingBoundaryNote,
      maxOutputTokens: model.maxOutputTokens ?? seed?.maxOutputTokens,
      reasoning: seed?.reasoning ?? model.reasoning,
      useResponsesLite: model.useResponsesLite ?? seed?.useResponsesLite,
      preferWebSockets: model.preferWebSockets ?? seed?.preferWebSockets,
      minimalClientVersion: model.minimalClientVersion ?? seed?.minimalClientVersion,
    };
  });
}

export function buildOpenAiOAuthModels(): CachedModel[] {
  return OPENAI_OAUTH_MODEL_SEEDS.map(seed => {
    const prefix = seed.id.split('-')[0] ?? seed.id;
    const pricing = openAiOAuthPricingMetadata(seed.id);
    return {
      id: seed.id,
      name: seed.name,
      upstreamModelId: seed.id,
      family: prefix,
      brand: deriveBrand(prefix),
      contextWindow: seed.contextWindow ?? lookupKnownContextWindow(seed.id),
      maxContextWindow: seed.maxContextWindow,
      effectiveContextPercent: seed.effectiveContextPercent,
      pricingBoundary: seed.pricingBoundary ?? pricing.pricingBoundary,
      pricingBoundaryNote: seed.pricingBoundaryNote ?? pricing.pricingBoundaryNote,
      maxOutputTokens: seed.maxOutputTokens,
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai',
      reasoning: seed.reasoning,
      useResponsesLite: seed.useResponsesLite,
      preferWebSockets: seed.preferWebSockets,
      minimalClientVersion: seed.minimalClientVersion,
    };
  });
}
