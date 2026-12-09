// Resolved model metadata for saved favourites, as JSON: the machine-readable twin
// of `models --list`. It reports clodex's own resolved state rather than any one
// consumer's config schema, so a wrapper maps it to whatever shape it needs.

import { projectNativeEffort } from './native-effort.js';
import { buildDesiredPatchConfig, type PatchModelMeta } from './claude-identities.js';
import { loadRegistry } from './registry/io.js';
import { applySelectedOAuthAccounts } from './registry/materialize.js';

export interface ModelContextMetadata {
  /** Which stop produced these numbers: `standard`, `max`, or an explicit count. */
  stop: 'standard' | 'max' | number;
  /** Window before the model's headroom percentage. */
  raw?: number;
  /** Window a client should actually fill. */
  effective?: number;
  effectivePercent?: number;
  /** Highest raw window the model accepts, when one is known. */
  max?: number;
}

export interface ModelEffortMetadata {
  /**
   * Levels a patched Claude Code accepts. Providers advertise values it rejects
   * outright, such as `none`, so consumers get the projected ladder and the raw
   * provider list separately rather than having to know which is safe.
   */
  levels: string[];
  default: string;
  providerLevels?: string[];
}

export interface ModelMetadata {
  id: string;
  providerId?: string;
  modelId?: string;
  /**
   * The model's first saved alias — the same name as `aliases[0]`. Kept for consumers that read
   * one name; it cannot represent a model saved under several.
   */
  alias?: string;
  /**
   * Every saved alias of the model, in the order they were saved; each one selects this model.
   * Present only when the model has at least one alias.
   */
  aliases?: string[];
  displayName?: string;
  context: ModelContextMetadata;
  maxOutputTokens?: number;
  /** Input size above which the provider bills the whole request at a higher rate. */
  pricingBoundary?: number;
  effort?: ModelEffortMetadata;
}

function positive(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function effortFor(meta: PatchModelMeta): ModelEffortMetadata | undefined {
  const projected = projectNativeEffort(meta.effort);
  if (!projected) return undefined;
  const declared = meta.effort?.defaultLevel;
  return {
    levels: projected.levels,
    default: declared !== undefined && projected.levels.includes(declared)
      ? declared
      : projected.defaultLevel,
    ...(meta.effort ? { providerLevels: meta.effort.levels } : {}),
  };
}

function metadataFor(id: string, meta: PatchModelMeta, aliases: string[]): ModelMetadata {
  const effective = positive(meta.contextWindow);
  const effort = effortFor(meta);
  return {
    id,
    ...(meta.providerId ? { providerId: meta.providerId } : {}),
    ...(meta.modelId ? { modelId: meta.modelId } : {}),
    ...(aliases.length > 0 ? { alias: aliases[0], aliases } : {}),
    ...(meta.displayName?.trim() ? { displayName: meta.displayName.trim() } : {}),
    context: {
      stop: meta.contextStop ?? 'standard',
      ...(positive(meta.rawContextWindow) === undefined
        ? {}
        : { raw: meta.rawContextWindow }),
      ...(effective === undefined ? {} : { effective }),
      ...(positive(meta.effectiveContextPercent) === undefined
        ? {}
        : { effectivePercent: meta.effectiveContextPercent }),
      ...(positive(meta.maxContextWindow) === undefined ? {} : { max: meta.maxContextWindow }),
    },
    ...(positive(meta.maxOutputTokens) === undefined
      ? {}
      : { maxOutputTokens: meta.maxOutputTokens }),
    ...(positive(meta.pricingBoundary) === undefined
      ? {}
      : { pricingBoundary: meta.pricingBoundary }),
    ...(effort ? { effort } : {}),
  };
}

/**
 * Resolved metadata for every saved favourite, in the same order `--list` prints.
 *
 * Session-aware: a launch-scoped `--context` is reported here, because this surface
 * describes what the current run resolves to rather than what is baked into a binary —
 * including the providers this session's account selection leaves out.
 */
export function buildModelMetadata(): ModelMetadata[] {
  const desired = buildDesiredPatchConfig({ sessionStops: true });
  const excluded = providersExcludedThisSession();
  return Object.entries(desired.config)
    .filter(([id]) => !excluded.has(desired.metaById[id]?.providerId ?? /^clodex:([^:]+):/.exec(id)?.[1] ?? ''))
    .map(([id, entry]) =>
      metadataFor(
        id,
        desired.metaById[id] ?? {},
        entry.alias === undefined ? [] : [entry.alias, ...(entry.moreAliases ?? [])],
      ),
    );
}

/**
 * Providers this session's `CLODEX_OAUTH_ACCOUNT` leaves out of a launch (one ChatGPT
 * sign-in has the named account, the other does not), so their models are not reported as
 * usable. A selection no provider can satisfy fails the launch itself; that is reported
 * there, and this listing stays as it was.
 */
function providersExcludedThisSession(): ReadonlySet<string> {
  try {
    return new Set(applySelectedOAuthAccounts(loadRegistry().providers).excluded.keys());
  } catch {
    return new Set();
  }
}

/** One line, so a shell can capture it straight into a variable. */
export function formatModelMetadata(entries: readonly ModelMetadata[]): string {
  return JSON.stringify(entries);
}
