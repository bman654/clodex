import { lstatSync, readFileSync, statSync } from 'node:fs';
import { isStockClaudeId, stripContextDecorations } from '../claude-mod/hooks/tag.js';
import { normalizeRouteLookupId } from './context-model-id.js';
import { getConfigPath, getWebToolsPath } from './paths.js';
import { isValidProviderId } from './registry/validate.js';
import type { FavoriteModel, UserPreferences } from './types.js';

export class WebToolsConfigError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// JSON.parse drops duplicate fields. Count separators outside quoted strings before and after parsing.
function memberCount(json: string): number {
  return json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
}

function readOptionalObject(path: string): { value: Record<string, unknown>; text: string } | undefined {
  let bytes: Buffer;
  try {
    // A dangling symlink is a broken configuration, not an opt-out.
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return;
    if (!(entry.isSymbolicLink() ? statSync(path) : entry).isFile()) throw new Error();
    bytes = readFileSync(path);
  } catch {
    throw new WebToolsConfigError(`${path}: cannot read file. Check the file and its permissions.`);
  }
  let value: unknown;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new WebToolsConfigError(`${path}: invalid JSON. Repair the file and try again.`);
  }
  if (!isObject(value)) throw new WebToolsConfigError(`${path}: root: use a JSON object.`);
  return { value, text };
}

function invalid(field: string, reason: string): never {
  throw new WebToolsConfigError(`${getWebToolsPath()}: ${field}: ${reason}`);
}

function fields(value: unknown, field: string, allowed: string[]): Record<string, unknown> {
  if (!isObject(value)) invalid(field, 'Use a JSON object.');
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    invalid(field, `Unexpected field. Use only ${allowed.join(', ')}.`);
  }
  return value;
}

function modelPair(value: unknown, field: string): FavoriteModel {
  const { providerId, modelId } = fields(value, field, ['providerId', 'modelId']);
  if (typeof providerId !== 'string' || !isValidProviderId(providerId)) {
    invalid(`${field}.providerId`, 'Specify a provider ID, not a URL.');
  }
  const id = typeof modelId === 'string' ? modelId : '';
  const bare = stripContextDecorations(id);
  if (!bare || /[\s\p{Cc}]|:\/|^\/\/|^(?:https?|wss?|ftp):/iu.test(bare)) {
    invalid(`${field}.modelId`, 'Specify a catalog model ID, not a URL.');
  }
  return { providerId, modelId: id };
}

export type WebFetchSource = FavoriteModel | { anthropicModelId: string };

function sourceKey(source: WebFetchSource): string {
  if ('anthropicModelId' in source) return normalizeRouteLookupId(source.anthropicModelId).toLowerCase();
  // A catalog ID can contain a literal models/ after the provider prefix.
  return `${source.providerId}:${stripContextDecorations(source.modelId)}`;
}

function readSourceKey(value: unknown, field: string): string {
  if (!isObject(value) || !('anthropicModelId' in value)) return sourceKey(modelPair(value, field));
  const { anthropicModelId } = fields(value, field, ['anthropicModelId']);
  const id = typeof anthropicModelId === 'string' ? sourceKey({ anthropicModelId }) : '';
  if (!isStockClaudeId(id) || id.trim() !== id) {
    invalid(`${field}.anthropicModelId`, 'Specify a direct Claude model ID.');
  }
  return id;
}

export interface WebFetchRules {
  targetFor(source: WebFetchSource): FavoriteModel | undefined;
  fallback?: FavoriteModel;
}

function validateRules(config: Record<string, unknown>): WebFetchRules | undefined {
  const { rules = [], unknownSource } = fields(config, 'root', ['rules', 'unknownSource']);
  if (!Array.isArray(rules)) invalid('rules', 'Use an array of WebFetch rules.');
  const targets = new Map<string, FavoriteModel>();
  for (const [index, rule] of rules.entries()) {
    const field = `rules[${index}]`;
    const { source, webFetch } = fields(rule, field, ['source', 'webFetch']);
    const key = readSourceKey(source, `${field}.source`);
    if (targets.has(key)) invalid(`${field}.source`, 'Duplicate source. Keep one rule per model.');
    targets.set(key, modelPair(webFetch, `${field}.webFetch`));
  }
  let fallback: FavoriteModel | undefined;
  if (unknownSource !== undefined) {
    const { webFetch } = fields(unknownSource, 'unknownSource', ['webFetch']);
    fallback = modelPair(webFetch, 'unknownSource.webFetch');
    if (!targets.size) invalid('unknownSource.webFetch', 'Add a model rule first or remove unknownSource.');
  }
  if (targets.size) return { targetFor: source => targets.get(sourceKey(source)), fallback };
}

export function checkedLaunchPreferences(prefs: UserPreferences, providerId: string): UserPreferences {
  const recent = prefs.recentModelsByProvider;
  if (recent === undefined) return prefs;
  const ids = Object.hasOwn(recent ?? {}, providerId) ? recent[providerId] : [];
  if (!isObject(recent) || !Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
    throw new WebToolsConfigError(`${getConfigPath()}: recentModelsByProvider: check the saved model list.`);
  }
  return { ...prefs, recentModelsByProvider: { ...recent, [providerId]: ids } };
}

export function readWebFetchPreferences(path: string, providerId?: string): UserPreferences {
  const prefs = readOptionalObject(path)?.value ?? {};
  return providerId === undefined ? prefs : checkedLaunchPreferences(prefs, providerId);
}

export function readWebFetchRules(): WebFetchRules | undefined {
  const config = readOptionalObject(getWebToolsPath());
  if (!config) return;
  const rules = validateRules(config.value);
  if (memberCount(config.text) !== memberCount(JSON.stringify(config.value))) {
    invalid('root', 'Duplicate JSON fields. Keep each field only once.');
  }
  if (rules) readOptionalObject(getConfigPath());
  return rules;
}

function ruleLocation(rules: WebFetchRules): string {
  return `${getWebToolsPath()}: ${rules.fallback ? 'unknownSource.webFetch' : 'rules'}`;
}

export function unsupportedWebToolsLaunch(rules: WebFetchRules): string {
  return `${ruleLocation(rules)}: WebFetch routing is not supported by this launch. Remove the rules to use the original routes.`;
}

export function directWebFetchError(rules: WebFetchRules, args: readonly string[], source?: FavoriteModel): string | undefined {
  if (!rules.fallback) {
    if (!source) return;
    const matches = (modelId: string) => rules.targetFor({ providerId: source.providerId, modelId }) !== undefined;
    let applies = matches(source.modelId);
    // The client can receive additional --model options after clodex's own launch flags.
    for (let i = 0; !applies && i < args.length && args[i] !== '--'; i++) {
      const arg = args[i]!;
      if (arg === '--model') applies = matches(args[i + 1] ?? '');
      if (arg.startsWith('--model=')) applies = matches(arg.slice('--model='.length));
    }
    if (!applies) return;
  }
  return `${ruleLocation(rules)}: A direct connection bypasses WebFetch rules. Launch with --endpoint and choose the Favorites Catalog to use the gateway.`;
}
