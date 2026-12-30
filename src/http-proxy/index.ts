import pc from 'picocolors';
import * as p from '@clack/prompts';
import { materialiseShippedClaudeMod } from '../claude-mod-package.js';
import { loadPreferences } from '../config.js';
import { DEFAULT_SERVER_PORT } from '../constants.js';
import { formatContextWindow } from '../context-window.js';
import { fetchProviderCatalog, resolveLocalProviderApiKey } from '../provider-catalog.js';
import { providersForTarget } from '../target-compatibility.js';
import type { ProxyRoute } from '../proxy.js';
import type { WebFetchRules } from '../web-tools.js';
import { buildHttpProxyRoutes, type HttpProxyRouteResult } from './routes.js';
import { daybreakProgramLabel, type AliasDaybreak } from '../daybreak.js';
import type { FavoriteModel, LocalProvider, ModelAlias } from '../types.js';
import { startHttpProxy, type HttpProxyHandle, type HttpProxyOptions } from './server.js';
import { ensureHttpProxyCaBundle } from './ca.js';
import { registerServerRuntimeState, unregisterServerRuntimeState } from '../server-runtime.js';
import {
  getInferenceRequestLogPath,
  getSessionLogPath,
  writeProxyLifecycleLog,
} from '../trace-log.js';
import { removeAnthropicProxyBypass } from '../wrapper-env.js';
import {
  canonicalModelAliasName,
  describeModelAliasRejection,
  normalizeModelAliases,
} from '../model-aliases.js';

export interface LoadedHttpProxyRoutes extends HttpProxyRouteResult {
  favoriteCount: number;
}

export async function loadHttpProxyRoutes(): Promise<LoadedHttpProxyRoutes> {
  const prefs = loadPreferences();
  const favorites = prefs.favoriteModels ?? [];
  const normalizedAliases = normalizeModelAliases(prefs.modelAliases);
  if (favorites.length === 0) {
    return {
      routes: [],
      unavailable: [],
      unsupported: [],
      aliases: [],
      unavailableAliases: [
        ...normalizedAliases.rejected,
        ...normalizedAliases.accepted.flatMap(({ sources }) => sources),
      ],
      favoriteCount: 0,
    };
  }
  return {
    ...buildHttpProxyRoutes(await loadHttpProxyProviders(), favorites, prefs.modelAliases),
    favoriteCount: favorites.length,
  };
}

async function loadHttpProxyProviders(): Promise<LocalProvider[]> {
  const rawCatalog = providersForTarget(await fetchProviderCatalog({ agent: 'claude' }), 'claude');
  return Promise.all(rawCatalog.map(async provider => ({
    ...provider,
    apiKey: (await resolveLocalProviderApiKey(provider)) ?? '',
  })));
}

/**
 * What a Daybreak alias about to be saved would send, resolved exactly as the
 * proxy resolves it at startup, so `--daybreak` accepts only what will work.
 */
export async function resolveDaybreakAliasCandidate(
  alias: ModelAlias,
): Promise<AliasDaybreak | { kind: 'no-route' }> {
  const target: FavoriteModel = { providerId: alias.providerId, modelId: alias.modelId };
  const resolved = buildHttpProxyRoutes(await loadHttpProxyProviders(), [target], [alias]).aliases[0];
  if (!resolved) return { kind: 'no-route' };
  if (resolved.unavailableReason !== undefined) return { kind: 'unavailable', reason: resolved.unavailableReason };
  return resolved.accessPrograms ? { kind: 'on', accessPrograms: resolved.accessPrograms } : { kind: 'off' };
}

export function formatHttpProxyModelLines(
  routes: ProxyRoute[],
  aliases: LoadedHttpProxyRoutes['aliases'] = [],
): string[] {
  if (routes.length === 0) return ['  (no compatible favorite models)'];
  const routesById = new Map(routes.map(route => [route.aliasId, route]));
  const contextLabel = (contextWindow: number | undefined): string => {
    if (!contextWindow || contextWindow <= 0) return '';
    return ` (${formatContextWindow(contextWindow)} context)`;
  };
  return [
    ...aliases.map(alias => {
      const route = routesById.get(alias.routeId);
      const program = alias.accessPrograms ? ` · ${daybreakProgramLabel(alias.accessPrograms.cyber)}` : '';
      const inactive = alias.unavailableReason ? ` ${pc.yellow(`(inactive: ${alias.unavailableReason})`)}` : '';
      return `  ${alias.name}  ${pc.dim(`${alias.displayName}${contextLabel(route?.contextWindow)}${program} → ${alias.routeId}`)}${inactive}`;
    }),
    ...routes.map(route => `  ${route.aliasId}  ${pc.dim(`${route.displayName}${contextLabel(route.contextWindow)}`)}`),
  ];
}

export function printHttpProxyModels(
  routes: ProxyRoute[],
  aliases: LoadedHttpProxyRoutes['aliases'] = [],
): void {
  console.log(pc.bold('HTTP proxy model names:'));
  for (const line of formatHttpProxyModelLines(routes, aliases)) console.log(line);
}

export function reportSkippedHttpProxyFavorites(loaded: LoadedHttpProxyRoutes): void {
  if (loaded.unavailable.length > 0) {
    p.log.warn(`${loaded.unavailable.length} favorite${loaded.unavailable.length === 1 ? '' : 's'} unavailable or missing credentials.`);
  }
  if (loaded.unsupported.length > 0) {
    p.log.warn(
      `${loaded.unsupported.length} favorite${loaded.unsupported.length === 1 ? '' : 's'} skipped — `
      + 'HTTP proxy mode supports non-Anthropic AI SDK routes only.',
    );
  }
  if (loaded.unavailableAliases.length > 0) {
    const normalizedAliases = normalizeModelAliases(loaded.unavailableAliases);
    const reasonByAlias = new Map(
      normalizedAliases.rejections.map(rejection => [
        rejection.alias,
        describeModelAliasRejection(rejection.reason),
      ]),
    );
    p.log.warn(
      `${loaded.unavailableAliases.length} model alias${loaded.unavailableAliases.length === 1 ? '' : 'es'} skipped. `
      + 'Saved entries were preserved.\n'
      + loaded.unavailableAliases
        .map(alias => `  ${JSON.stringify(alias.name)} — ${reasonByAlias.get(alias) ?? 'target unavailable'}`)
        .join('\n'),
    );
  }
  const inactiveAliases = loaded.aliases.filter(alias => alias.unavailableReason !== undefined);
  if (inactiveAliases.length > 0) {
    p.log.warn(
      `${inactiveAliases.length} model alias${inactiveAliases.length === 1 ? '' : 'es'} inactive; `
      + 'requests to them are refused.\n'
      + inactiveAliases.map(alias => `  ${JSON.stringify(alias.name)} — ${alias.unavailableReason}`).join('\n'),
    );
  }
}

export function buildConfiguredHttpProxyOptions(
  loaded: LoadedHttpProxyRoutes,
  port: number,
  debug = false,
  inferenceLogPath = getInferenceRequestLogPath(),
  debugLogPath?: string,
  webSocketDiagnosticsLogPath?: string,
): HttpProxyOptions {
  return {
    host: '127.0.0.1',
    port,
    routes: loaded.routes,
    modelAliases: loaded.aliases,
    reservedModelIds: [...new Set([
      ...loaded.aliases.flatMap(alias => alias.sourceNames ?? []),
      ...loaded.unavailableAliases.map(alias => alias.name),
    ].flatMap(name => {
      const trimmedName = name.trim();
      const canonicalName = canonicalModelAliasName(name);
      return [name, trimmedName, canonicalName].filter(Boolean);
    }))],
    debug,
    debugLogPath,
    inferenceLogPath,
    webSocketDiagnosticsLogPath,
  };
}

export function formatHttpProxyEnvironmentLines(
  handle: Pick<HttpProxyHandle, 'port' | 'caCertPath'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  webFetch = false,
): string[] {
  const env = { ...baseEnv };
  const hadNoProxy = env['NO_PROXY'] !== undefined || env['no_proxy'] !== undefined;
  removeAnthropicProxyBypass(env);
  return [
    `  HTTPS_PROXY=http://127.0.0.1:${handle.port}`,
    `  HTTP_PROXY=http://127.0.0.1:${handle.port}`,
    `  NODE_EXTRA_CA_CERTS=${handle.caCertPath}`,
    ...(hadNoProxy
      ? [`  NO_PROXY=${env['NO_PROXY'] ?? ''}`, `  no_proxy=${env['no_proxy'] ?? ''}`]
      : []),
    ...(webFetch ? ['  CLAUDE_CODE_WEB_FETCH_AGENT=0'] : []),
  ];
}

export async function startConfiguredHttpProxy(
  port: number,
  debug = false,
  inferenceLogPath = getInferenceRequestLogPath(),
  debugLogPath?: string,
  webSocketDiagnosticsLogPath?: string,
  webFetch?: WebFetchRules,
): Promise<{
  handle: HttpProxyHandle;
  loaded: LoadedHttpProxyRoutes;
  /** Set when an inherited NODE_EXTRA_CA_CERTS had to be dropped; caller reports it. */
  caWarning?: string;
}> {
  const loaded = await loadHttpProxyRoutes();
  const options = buildConfiguredHttpProxyOptions(loaded, port, debug, inferenceLogPath, debugLogPath, webSocketDiagnosticsLogPath);
  if (webFetch) options.webFetch = webFetch;
  const handle = await startHttpProxy(options);
  let caWarning: string | undefined;
  handle.caCertPath = ensureHttpProxyCaBundle(
    handle.caCertPath,
    process.env['NODE_EXTRA_CA_CERTS'],
    message => { caWarning = message; },
  );
  return { handle, loaded, ...(caWarning ? { caWarning } : {}) };
}

function waitForShutdown(): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

export async function runHttpProxyServerCommand(
  debug = false,
  webSocketDiagnostics = false,
  port?: number,
  noDiscovery = false,
  webFetch?: WebFetchRules,
): Promise<number> {
  const webSocketDiagnosticsLogPath = webSocketDiagnostics
    ? getSessionLogPath('server-websocket-diagnostics', 'jsonl')
    : undefined;
  const inferenceLogPath = getInferenceRequestLogPath();
  let started: Awaited<ReturnType<typeof startConfiguredHttpProxy>>;
  try {
    started = await startConfiguredHttpProxy(
      port ?? DEFAULT_SERVER_PORT,
      debug,
      inferenceLogPath,
      undefined,
      webSocketDiagnosticsLogPath,
      webFetch,
    );
  } catch (err) {
    p.log.error(`Failed to start HTTP proxy: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const { handle, loaded, caWarning } = started;
  writeProxyLifecycleLog(inferenceLogPath, {
    event: 'proxy_started',
    pid: process.pid,
    parentPid: process.ppid,
    host: handle.host,
    port: handle.port,
  });
  console.log('');
  console.log(pc.bold(pc.green('clodex proxy-mode server running')));
  for (const line of formatHttpProxyEnvironmentLines(handle, process.env, !!webFetch)) console.log(line);
  console.log(`  Request log: ${handle.inferenceLogPath}`);
  if (caWarning) {
    console.log('');
    console.log(pc.yellow(`  clodex: ${caWarning}`));
  }
  if (handle.webSocketDiagnosticsLogPath) {
    console.log(`  WebSocket diagnostics: ${handle.webSocketDiagnosticsLogPath}`);
    console.log(pc.yellow('  Diagnostic mode records request headers and metadata; credential headers are redacted.'));
    console.log(pc.yellow('  It also records OpenAI usage-limit reports verbatim, including account credits and promotions.'));
  }
  console.log('');
  printHttpProxyModels(loaded.routes, loaded.aliases);
  reportSkippedHttpProxyFavorites(loaded);
  console.log('');
  console.log(pc.dim(webFetch
    ? 'WebFetch rules can route page processing separately. Other Anthropic requests keep Claude Code auth.'
    : 'Anthropic requests keep Claude Code auth and pass through unchanged.'));
  console.log(pc.dim('Use `/model <listed-name>` for a favorite or saved alias.'));
  console.log(pc.dim('Press Ctrl+C to stop.'));

  // Advertise the running server for discovery (e.g. the clodex-claude wrapper).
  // Only the standalone `clodex server` command writes this — the per-session
  // proxy spawned by `clodex claude --proxy` never does, and --no-discovery /
  // CLODEX_NO_DISCOVERY opts a standalone server out too.
  if (!noDiscovery) {
    registerServerRuntimeState({
      mode: 'proxy',
      port: handle.port,
      pid: process.pid,
      caPath: handle.caCertPath,
      ...(webFetch ? { webFetch: true } : {}),
      startedAt: new Date().toISOString(),
    });
  }

  // Agents in Claude Code sessions bridged to this server choose its models through clodex's mod.
  materialiseShippedClaudeMod();

  await waitForShutdown();
  writeProxyLifecycleLog(inferenceLogPath, {
    event: 'proxy_stopping',
    pid: process.pid,
    parentPid: process.ppid,
    host: handle.host,
    port: handle.port,
    reason: 'shutdown signal received',
  });
  if (!noDiscovery) unregisterServerRuntimeState();
  await handle.close();
  writeProxyLifecycleLog(inferenceLogPath, {
    event: 'proxy_stopped',
    pid: process.pid,
    parentPid: process.ppid,
    host: handle.host,
    port: handle.port,
  });
  return 0;
}
