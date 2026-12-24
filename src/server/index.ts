import pc from 'picocolors';
import { networkInterfaces } from 'node:os';
import * as p from '@clack/prompts';
import { relayIntro } from '../ui.js';
import {
  getSavedServerPassword,
  getServerExposedProviders,
  getServerFavoritesOnly,
  getServerListenMode,
  getServerMaskGatewayIds,
  loadPreferences,
  saveEndpointServerLaunch,
  setSavedServerPassword,
  setServerExposedProviders,
  setServerFavoritesOnly,
  setServerListenMode,
  setServerMaskGatewayIds,
} from '../config.js';
import { MAX_MODEL_CATALOG, DEFAULT_SERVER_PORT } from '../constants.js';
import { getConfigPath } from '../paths.js';
import {
  fetchProviderCatalog,
  localProvidersToServerModels,
} from '../provider-catalog.js';
import { providersForTarget } from '../target-compatibility.js';
import { loadRegistry } from '../registry/io.js';
import type { ServerModelInfo, GatewayModelOptions } from './models.js';
import {
  upstreamModelId,
  gatewayAliasDaybreak,
  gatewayAliasTarget,
  gatewayProviderId,
  gatewayProviderLabel,
  buildDedupedModelRows,
} from './models.js';
import { getReasoningCapabilities } from '../provider-factory.js';
import {
  askFavoritesOnly,
  askListenMode,
  askMaskGatewayIds,
  askSaveServerPassword,
  askServerPassword,
  askServerStartMode,
  askUseSavedServerPassword,
} from './prompts.js';
import { createGatewayModelCatalog } from './models.js';
import { startServer } from './router.js';
import { materialiseShippedClaudeMod } from '../claude-mod-package.js';
import { publishGatewayBridge, standaloneBridgeRoutes } from '../gateway-bridge.js';
import {
  filterServerModelsByFavorites,
  filterServerModelsByProviders,
  summarizeServerProviders,
} from './catalog-filter.js';
import { selectServerProviders, type ServerProviderOption } from './provider-select.js';
import { runHttpProxyServerCommand } from '../http-proxy/index.js';
import { readWebFetchPreferences, WebToolsConfigError, type WebFetchRules } from '../web-tools.js';
import {
  isDiscoveryDisabled,
  registerServerRuntimeState,
  unregisterServerRuntimeState,
} from '../server-runtime.js';
import { getInferenceRequestLogPath, getSessionLogPath } from '../trace-log.js';
import {
  describeModelAliasRejection,
  normalizeModelAliases,
} from '../model-aliases.js';

export interface ServerRunConfig {
  exposedProviders: string[] | null;
  maskGatewayIds: boolean;
  favoritesOnly: boolean;
  listenMode: 'local' | 'network';
}

export interface ServerCommandOptions {
  httpProxy?: boolean;
  webFetch?: WebFetchRules;
  saveEndpointMode?: boolean;
  quick?: boolean;
  listenMode?: 'local' | 'network';
  providersMode?: 'all' | 'favorites' | 'specific';
  providerIds?: string[];
  maskGatewayIds?: boolean;
  password?: string;
  wsDiagnostics?: boolean;
  /** TCP port override; defaults to DEFAULT_SERVER_PORT (17645). Applies to gateway and http-proxy modes. */
  port?: number;
  /** Skip server-runtime.json discovery registration (--no-discovery / CLODEX_NO_DISCOVERY=1). Both modes. */
  noDiscovery?: boolean;
}

export function getLocalIps(): Array<{ name: string; address: string }> {
  const ifaces = networkInterfaces();
  const result: Array<{ name: string; address: string }> = [];
  for (const [name, iface] of Object.entries(ifaces)) {
    for (const addr of iface ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        result.push({ name, address: addr.address });
      }
    }
  }
  return result;
}

function cappedWidth(values: string[], label: string, cap: number): number {
  return Math.max(label.length, ...values.map(value => Math.min(value.length, cap)));
}

export function formatModelCatalogLines(models: ServerModelInfo[], gateway?: GatewayModelOptions): string[] {
  if (models.length === 0) return [];

  const groups = new Map<string, ServerModelInfo[]>();
  for (const model of models) {
    const label = gatewayProviderLabel(model);
    let list = groups.get(label);
    if (!list) {
      list = [];
      groups.set(label, list);
    }
    list.push(model);
  }

  const lines: string[] = ['Model catalog:', ''];
  const sortedGroups = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [label, groupModels] of sortedGroups) {
    const rows = buildDedupedModelRows(groupModels, gateway);
    const hiddenDuplicates = groupModels.length - rows.length;
    const duplicateNote = hiddenDuplicates > 0 ? `, ${hiddenDuplicates} duplicate${hiddenDuplicates !== 1 ? 's' : ''} hidden` : '';
    const nameWidth = cappedWidth(rows.map(row => row.name), 'Model', 28);
    const anthropicWidth = cappedWidth(rows.map(row => row.anthropicId), 'Anthropic ID', 46);
    const indexWidth = Math.max(String(rows.length).length, 1);

    lines.push(`  ${label} (${rows.length}${duplicateNote})`);
    lines.push(`  ${'#'.padStart(indexWidth)}  ${'Model'.padEnd(nameWidth)}  ${'Anthropic ID'.padEnd(anthropicWidth)}  OpenAI ID`);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      lines.push(`  ${String(i + 1).padStart(indexWidth)}  ${row.name.padEnd(nameWidth)}  ${row.anthropicId.padEnd(anthropicWidth)}  ${row.openaiId}`);
    }
    lines.push('');
  }
  return lines;
}

function printModelCatalog(models: ServerModelInfo[], gateway?: GatewayModelOptions): void {
  if (models.length === 0) return;

  for (const line of formatModelCatalogLines(models, gateway)) {
    if (line === 'Model catalog:') {
      console.log(pc.bold(line));
    } else if (/^  [^#\d\s].+\(\d+/.test(line)) {
      console.log(pc.bold(line));
    } else if (/^  \s*#\s+Model\s+Anthropic ID\s+OpenAI ID/.test(line)) {
      console.log(pc.dim(line));
    } else {
      console.log(line);
    }
  }
}

export function providerOptionsFromCatalog(catalog: import('../types.js').LocalProvider[]): ServerProviderOption[] {
  const options: ServerProviderOption[] = [];
  for (const provider of providersForTarget(catalog, 'server')) {
    options.push({
      id: provider.id,
      name: provider.name,
      modelCount: provider.models.length,
    });
  }
  return options;
}

export async function loadServerModels(): Promise<ServerModelInfo[]> {
  const catalog = await fetchProviderCatalog({ agent: 'server' });
  const models: ServerModelInfo[] = [];

  const serverProviders = providersForTarget(catalog, 'server');
  if (serverProviders.length > 0) {
    models.push(...localProvidersToServerModels(serverProviders));
  }

  return models.map(enrichServerModelReasoning);
}

/**
 * Whether `clodex server --endpoint` answers this name as one of its own model
 * ids. Those win over saved aliases, so an alias with that name is never used
 * there.
 */
export async function endpointServerAnswersModelId(name: string): Promise<boolean> {
  return createGatewayModelCatalog(await loadServerModels(), { maskGatewayIds: true }).get(name) !== undefined;
}

export function enrichServerModelReasoning(model: ServerModelInfo): ServerModelInfo {
  if (!model.npm || model.modelFormat !== 'openai') return model;
  const caps = getReasoningCapabilities(model.npm, upstreamModelId(model), {
    providerId: model.providerId,
    apiBaseUrl: model.apiBaseUrl,
    supportedParameters: model.supportedParameters,
    reasoning: model.reasoning,
    interleavedReasoningField: model.interleavedReasoningField,
    compatibility: model.compatibility,
  });
  if (!caps.defaultLevel) return model;
  return { ...model, defaultEffort: caps.defaultLevel };
}

function waitForShutdown(): Promise<void> {
  return new Promise(resolve => {
    const cleanup = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };
    const onSignal = () => {
      cleanup();
      resolve();
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
}

async function getServerPasswordForMode(
  mode: 'local' | 'network',
  read?: typeof readWebFetchPreferences,
): Promise<{ password: string | null; wasSaved: boolean } | undefined> {
  if (mode === 'local') return { password: null, wasSaved: false };

  const savedPassword = await getSavedServerPassword(read);
  let serverPassword: string | null = null;
  let wasSaved = false;

  if (savedPassword) {
    const savedChoice = await askUseSavedServerPassword();
    if (!savedChoice) return undefined;
    if (savedChoice === 'use-saved') {
      serverPassword = savedPassword;
      wasSaved = true;
    } else {
      serverPassword = await askServerPassword();
    }
  } else {
    serverPassword = await askServerPassword();
  }

  if (!serverPassword) return undefined;

  if (serverPassword !== savedPassword) {
    const savePassword = await askSaveServerPassword();
    if (savePassword === null) return undefined;
    if (savePassword) {
      await setSavedServerPassword(serverPassword, read);
      wasSaved = true;
    }
  }

  return { password: serverPassword, wasSaved };
}

async function getServerPasswordForQuickMode(
  mode: 'local' | 'network',
  passwordOverride?: string,
  read?: typeof readWebFetchPreferences,
): Promise<{ password: string | null; wasSaved: boolean } | undefined> {
  if (mode === 'local') return { password: null, wasSaved: false };

  const trimmedOverride = passwordOverride?.trim();
  if (trimmedOverride) return { password: trimmedOverride, wasSaved: false };

  const savedPassword = await getSavedServerPassword(read);
  if (savedPassword) return { password: savedPassword, wasSaved: true };

  p.log.error('Network server quick-start needs a saved server password or `--password <value>`.');
  p.log.info('Run `clodex server` and choose Configure & start to save one, or pass a one-run password.');
  return undefined;
}

function savedServerRunConfig(prefs?: ReturnType<typeof loadPreferences>): ServerRunConfig {
  return {
    exposedProviders: getServerExposedProviders(prefs),
    maskGatewayIds: getServerMaskGatewayIds(prefs),
    favoritesOnly: getServerFavoritesOnly(prefs),
    listenMode: getServerListenMode(prefs),
  };
}

function hasServerRunOverrides(options: ServerCommandOptions): boolean {
  return options.listenMode !== undefined
    || options.providersMode !== undefined
    || options.maskGatewayIds !== undefined
    || options.password !== undefined;
}

function applyServerRunOverrides(config: ServerRunConfig, options: ServerCommandOptions): ServerRunConfig {
  const next: ServerRunConfig = { ...config };

  if (options.listenMode) next.listenMode = options.listenMode;
  if (options.maskGatewayIds !== undefined) next.maskGatewayIds = options.maskGatewayIds;

  if (options.providersMode === 'all') {
    next.favoritesOnly = false;
    next.exposedProviders = null;
  } else if (options.providersMode === 'favorites') {
    next.favoritesOnly = true;
    next.exposedProviders = null;
  } else if (options.providersMode === 'specific') {
    next.favoritesOnly = false;
    next.exposedProviders = options.providerIds ?? [];
  }

  return next;
}

function shouldUseQuickServerMode(options: ServerCommandOptions): boolean {
  return Boolean(options.quick || hasServerRunOverrides(options) || !process.stdin.isTTY);
}

async function configureExposedProviders(deferSave: boolean): Promise<string[] | null | undefined> {
  p.log.info('Add providers to expose. Listed providers are removed when selected — like favorites.');
  const spinner = p.spinner();
  spinner.start('Loading providers...');
  const catalog = await fetchProviderCatalog({ agent: 'server' });
  spinner.stop('');

  const available = providerOptionsFromCatalog(catalog);
  const picked = await selectServerProviders(available, getServerExposedProviders() ?? undefined);
  if (!picked) return undefined;
  if (!deferSave) {
    setServerExposedProviders(picked);
    p.log.success(`Saved ${picked.length} provider${picked.length !== 1 ? 's' : ''} for future server runs.`);
  }
  return picked;
}

async function runServerWizard(deferSave: boolean): Promise<ServerRunConfig | undefined> {
  const favoritesOnly = await askFavoritesOnly(getServerFavoritesOnly());
  if (favoritesOnly === null) return undefined;
  if (!deferSave) setServerFavoritesOnly(favoritesOnly);
  if (favoritesOnly) {
    p.log.info('Manage favorites with `clodex models`.');
  }

  let exposedProviders: string[] | null | undefined = null;
  if (!favoritesOnly) {
    exposedProviders = await configureExposedProviders(deferSave);
    if (exposedProviders === undefined) return undefined;
  }

  const maskGatewayIds = await askMaskGatewayIds(getServerMaskGatewayIds());
  if (maskGatewayIds === null) return undefined;
  if (!deferSave) setServerMaskGatewayIds(maskGatewayIds);

  const listenMode = await askListenMode();
  if (!listenMode) return undefined;
  if (!deferSave) setServerListenMode(listenMode);

  return { exposedProviders, maskGatewayIds, favoritesOnly, listenMode };
}

export async function resolveServerUpstreamApiKey(): Promise<string | null> {
  const catalog = await fetchProviderCatalog({ agent: 'server' });
  if (catalog.some(provider => provider.apiKey.trim() || provider.models.length > 0)) {
    return 'registry-local';
  }

  return null;
}

export async function runServerCommand(options: ServerCommandOptions = {}): Promise<number> {
  const noDiscovery = isDiscoveryDisabled(options.noDiscovery);
  if (options.httpProxy) {
    const hasGatewayOptions = options.quick
      || options.listenMode !== undefined
      || options.providersMode !== undefined
      || options.maskGatewayIds !== undefined
      || options.password !== undefined;
    if (hasGatewayOptions) {
      p.log.error('--proxy is a local-only server mode and cannot be combined with endpoint-mode server options.');
      return 1;
    }
    return runHttpProxyServerCommand(false, options.wsDiagnostics, options.port, noDiscovery, options.webFetch);
  }
  const apiKey = await resolveServerUpstreamApiKey();
  if (!apiKey) {
    p.log.error('No providers configured. Run `clodex providers` to add OpenAI.');
    return 1;
  }

  const quickMode = shouldUseQuickServerMode(options);
  if (!quickMode) relayIntro('Server');
  const startMode = quickMode ? 'quick' : await askServerStartMode();
  if (!startMode) return 0;
  const configure = startMode === 'configure';
  const setup = configure ? await runServerWizard(Boolean(options.webFetch)) : undefined;
  if (configure && !setup) return 0;

  let runConfig: ServerRunConfig;
  let checked: ReturnType<typeof loadPreferences> | undefined;
  let pwResult: Awaited<ReturnType<typeof getServerPasswordForMode>>;
  try {
    const read = options.webFetch ? readWebFetchPreferences : undefined;
    // A damaged file must not turn a restricted catalog into an unrestricted one.
    if (read && !setup) checked = read(getConfigPath());
    runConfig = setup ?? applyServerRunOverrides(savedServerRunConfig(checked), options);
    if (read && (setup || options.saveEndpointMode)) {
      const saved = saveEndpointServerLaunch(setup, Boolean(options.saveEndpointMode), read);
      checked ??= saved;
    }
    pwResult = configure
      ? await getServerPasswordForMode(runConfig.listenMode, read)
      : await getServerPasswordForQuickMode(runConfig.listenMode, options.password, read);
  } catch (error) {
    if (!(error instanceof WebToolsConfigError)) throw error;
    p.log.error(error.message);
    return 1;
  }
  if (pwResult === undefined) return configure ? 0 : 1;
  const { password: serverPassword, wasSaved: passwordWasSaved } = pwResult;

  const mode = runConfig.listenMode;
  const host = mode === 'network' ? '0.0.0.0' : '127.0.0.1';
  const spinner = p.spinner();
  spinner.start('Fetching available models...');

  let models: ServerModelInfo[];
  try {
    models = await loadServerModels();
    if (runConfig.exposedProviders) {
      models = filterServerModelsByProviders(models, runConfig.exposedProviders);
    }
    if (runConfig.favoritesOnly) {
      const favorites = (checked ?? loadPreferences()).favoriteModels ?? [];
      if (favorites.length === 0) {
        spinner.stop(pc.red('No favorite models configured'));
        p.log.error('Run `clodex models` to add favorites, or turn off favorites-only in the server wizard.');
        return 1;
      }
      models = filterServerModelsByFavorites(models, favorites).slice(0, MAX_MODEL_CATALOG);
      if (models.length === 0) {
        spinner.stop(pc.red('No favorite models matched the current provider filter'));
        p.log.error('Adjust favorites with `clodex models` or change exposed providers in the server wizard.');
        return 1;
      }
    }
    if (runConfig.favoritesOnly) {
      p.log.info(
        `Favorites-only mode active — GET /anthropic/v1/models returns ${models.length} favorites.`,
      );
      p.log.info('Desktop/Cowork picker will only show these. Edit with `clodex models`.');
    }
    if (models.length === 0) {
      spinner.stop(pc.red('No models to expose'));
      p.log.error('Add providers with `clodex providers add` or configure exposed providers in the server wizard.');
      return 1;
    }

    const localCount = models.filter(m => m.apiKey !== undefined).length;
    const summary = summarizeServerProviders(models);
    const filterNote = runConfig.exposedProviders
      ? ` — ${runConfig.exposedProviders.length} provider${runConfig.exposedProviders.length !== 1 ? 's' : ''}`
      : '';
    const favoritesNote = runConfig.favoritesOnly ? ' — favorites only' : '';
    const maskNote = runConfig.maskGatewayIds ? ' — discovery ids masked' : '';
    spinner.stop(`Loaded ${models.length} models (${localCount} from registry providers)${filterNote}${favoritesNote}${maskNote}`);
    if (summary) p.log.info(summary);
  } catch (err) {
    spinner.stop(pc.red('Failed to load models'));
    console.error(pc.red(String(err instanceof Error ? err.message : err)));
    return 1;
  }

  const gateway = runConfig.maskGatewayIds ? { maskGatewayIds: true as const } : undefined;
  // Saved short aliases (clodex models --alias) are accepted as request model
  // ids — the same alias table the proxy-mode MITM resolves — so a patched
  // Claude Code or a direct API client can send e.g. "luna". They are never
  // advertised in /models listings; see createGatewayModelCatalog.
  const normalizedAliases = normalizeModelAliases((checked ?? loadPreferences()).modelAliases);
  const baseCatalog = createGatewayModelCatalog(models, gateway);
  const unavailableAliases = normalizedAliases.accepted.filter(({ alias }) => (
    !models.some(model => (
      gatewayProviderId(model) === alias.providerId
      && model.id === alias.modelId
    ))
  ));
  const collidingAliases = normalizedAliases.accepted.filter(({ alias }) => (
    baseCatalog.get(alias.name) !== undefined
  ));
  const collidingAliasNames = new Set(collidingAliases.map(({ alias }) => alias.name));
  const targetUnavailableAliases = unavailableAliases.filter(({ alias }) => (
    !collidingAliasNames.has(alias.name)
  ));
  const daybreakUnavailableAliases = normalizedAliases.accepted.flatMap(entry => {
    if (collidingAliasNames.has(entry.alias.name)) return [];
    const target = gatewayAliasTarget(models, entry.alias);
    const daybreak = target ? gatewayAliasDaybreak(entry.alias, target) : undefined;
    return daybreak?.kind === 'unavailable' ? [{ ...entry, reason: daybreak.reason }] : [];
  });
  // A Daybreak alias that cannot be met stays in the catalog's alias table so its
  // requests are refused with the reason instead of as an unknown model.
  const inactiveAliasNames = new Set([
    ...targetUnavailableAliases.map(({ alias }) => alias.name),
    ...collidingAliasNames,
  ]);
  const modelAliases = normalizedAliases.aliases.filter(alias => !inactiveAliasNames.has(alias.name));
  // The OpenAI-format endpoint resolves against a view without Sign in with ChatGPT models,
  // so an alias that only collides with one of those ids stays valid there.
  const openAiBaseCatalog = baseCatalog.openAi ?? baseCatalog;
  const openAiInactiveAliasNames = new Set([
    ...targetUnavailableAliases.map(({ alias }) => alias.name),
    ...normalizedAliases.accepted
      .filter(({ alias }) => openAiBaseCatalog.get(alias.name) !== undefined)
      .map(({ alias }) => alias.name),
  ]);
  const openAiModelAliases = normalizedAliases.aliases.filter(alias => !openAiInactiveAliasNames.has(alias.name));
  // Whether the OpenAI-format endpoint actually resolves the alias: it is active there and
  // its target is a model that endpoint serves (never a Sign in with ChatGPT one).
  const openAiModels = openAiBaseCatalog.list();
  const resolvesOnOpenAi = (alias: { name: string; providerId: string; modelId: string }) => !openAiInactiveAliasNames.has(alias.name)
    && gatewayAliasTarget(openAiModels, alias) !== undefined;
  const aliasWarnings = [
    ...normalizedAliases.rejections.map(rejection => (
      `${JSON.stringify(rejection.alias.name)} — ${describeModelAliasRejection(rejection.reason)}`
    )),
    ...targetUnavailableAliases.flatMap(({ sources }) => sources.map(source => (
      `${JSON.stringify(source.name)} — target unavailable`
    ))),
    ...collidingAliases.flatMap(({ alias, sources }) => sources.map(source => (
      // Colliding only with a Sign in with ChatGPT id: inactive on the Anthropic side alone.
      resolvesOnOpenAi(alias)
        ? `${JSON.stringify(source.name)} — conflicts with a catalog model id on the Anthropic endpoint `
          + '(still active on the OpenAI endpoint)'
        : `${JSON.stringify(source.name)} — conflicts with a catalog model id`
    ))),
    ...daybreakUnavailableAliases.flatMap(({ sources, reason }) => sources.map(source => (
      `${JSON.stringify(source.name)} — ${reason}`
    ))),
  ];
  if (aliasWarnings.length > 0) {
    p.log.warn(
      `${aliasWarnings.length} saved model alias${aliasWarnings.length === 1 ? '' : 'es'} inactive. `
      + `Saved entries were preserved.\n  ${aliasWarnings.join('\n  ')}`,
    );
  }
  const inferenceLogPath = getInferenceRequestLogPath();
  const webSocketDiagnosticsLogPath = options.wsDiagnostics
    ? getSessionLogPath('server-websocket-diagnostics', 'jsonl')
    : undefined;
  const catalog = createGatewayModelCatalog(models, gateway, modelAliases, openAiModelAliases);
  const server = await startServer({
    host,
    port: options.port ?? DEFAULT_SERVER_PORT,
    apiKey,
    serverPassword,
    catalog,
    ...(options.webFetch ? { webFetch: options.webFetch } : {}),
    gateway,
    aliasNames: new Set(modelAliases.map(alias => alias.name)),
    openAiAliasNames: new Set(openAiModelAliases.map(alias => alias.name)),
    inferenceLogPath,
    webSocketDiagnosticsLogPath,
  });

  console.log('');
  console.log(pc.bold(pc.green('clodex server running')));
  console.log(`  Anthropic:  http://127.0.0.1:${server.port}/anthropic`);
  console.log(`  OpenAI:     http://127.0.0.1:${server.port}/openai/v1`);
  console.log(`  Request log: ${inferenceLogPath}`);
  if (webSocketDiagnosticsLogPath) {
    console.log(`  WebSocket diagnostics: ${webSocketDiagnosticsLogPath}`);
    console.log(pc.yellow('  Diagnostic mode records request headers and metadata; credential headers are redacted.'));
    console.log(pc.yellow('  It also records OpenAI usage-limit reports verbatim, including account credits and promotions.'));
  }
  if (mode === 'network') {
    for (const { name, address } of getLocalIps()) {
      console.log(`  Network (${name}):`);
      console.log(`    Anthropic:  http://${address}:${server.port}/anthropic`);
      console.log(`    OpenAI:     http://${address}:${server.port}/openai/v1`);
    }
    if (passwordWasSaved) {
      console.log('  API key:    saved, rotate with `clodex server --setup`');
    } else {
      console.log(`  API key:    ${serverPassword}`);
    }
  } else {
    console.log('  API key:    any non-empty value');
  }
  if (runConfig.exposedProviders) {
    console.log(pc.dim(`  Providers:  ${runConfig.exposedProviders.join(', ')}`));
  }
  if (runConfig.favoritesOnly) {
    console.log(pc.dim('  Catalog:    favorite models only'));
  }
  if (runConfig.maskGatewayIds) {
    console.log(pc.dim('  Discovery:  gateway ids masked for Claude Desktop / Cowork'));
  }
  console.log('');
  printModelCatalog(models, gateway);
  console.log(pc.dim('Press Ctrl+C to stop.'));

  // Advertise the running server for discovery (e.g. the clodex-claude
  // wrapper) unless --no-discovery / CLODEX_NO_DISCOVERY opted out.
  if (!noDiscovery) {
    registerServerRuntimeState({
      mode: 'endpoint',
      port: server.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
  }

  // Agents in Claude Code sessions bridged to this server choose its models through clodex's mod.
  materialiseShippedClaudeMod();
  const bridge = publishGatewayBridge('endpoint', server.port, 'exact', standaloneBridgeRoutes(catalog, modelAliases));

  await waitForShutdown();
  bridge?.remove();
  if (!noDiscovery) unregisterServerRuntimeState();
  await server.close();
  return 0;
}
