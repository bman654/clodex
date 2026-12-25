import type { UserPreferences } from './types.js';
import type { ServerRunConfig } from './server/index.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { getConfigPath } from './paths.js';
import { syncParentDirectory, writeSecureFile } from './registry/io.js';
import {
  assertRegistryWriteOwnership,
  withRegistryWriteLock,
  withRegistryWriteLockSync,
} from './registry/lock.js';

function readJsonFile(path: string): UserPreferences | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed as UserPreferences : null;
  } catch {
    return null;
  }
}

function readConfig(env?: Parameters<typeof getConfigPath>[0]): UserPreferences {
  return readJsonFile(getConfigPath(env)) ?? {};
}

function writeConfig(config: UserPreferences): void {
  const configPath = getConfigPath();
  assertRegistryWriteOwnership(configPath);
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeSecureFile(tmp, payload);
    assertRegistryWriteOwnership(configPath);
    renameSync(tmp, configPath);
    syncParentDirectory(configPath);
  } finally {
    try {
      unlinkSync(tmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function updateConfig<T>(mutate: (config: UserPreferences) => T, read = readJsonFile): T {
  const configPath = getConfigPath();
  return withRegistryWriteLockSync(() => {
    const config = read(configPath) ?? {};
    const result = mutate(config);
    writeConfig(config);
    return result;
  }, { lockPath: `${configPath}.lock` });
}

interface AsyncConfigUpdate<T> {
  result: T;
  write: boolean;
}

async function updateConfigAsync<T>(
  mutate: (
    config: UserPreferences,
  ) => Promise<AsyncConfigUpdate<T>> | AsyncConfigUpdate<T>,
  read = readJsonFile,
): Promise<T> {
  const configPath = getConfigPath();
  return withRegistryWriteLock(async () => {
    const config = read(configPath) ?? {};
    const update = await mutate(config);
    if (update.write) writeConfig(config);
    return update.result;
  }, { lockPath: `${configPath}.lock` });
}

/** `env` chooses the clodex home (`CLODEX_HOME`); the process's own by default. */
export function loadPreferences(env?: Parameters<typeof getConfigPath>[0]): UserPreferences {
  const config = readConfig(env);
  return {
    lastModel: config.lastModel,
    lastProvider: config.lastProvider,
    recentModelsByProvider: config.recentModelsByProvider,
    favoriteModels: config.favoriteModels,
    modelAliases: config.modelAliases,
    modelContextModes: config.modelContextModes,
    claudeBridgeMode: config.claudeBridgeMode,
    serverBridgeMode: config.serverBridgeMode,
    appPathOverrides: config.appPathOverrides,
    localPatchesEnabled: config.localPatchesEnabled,
    recentLaunchFolders: config.recentLaunchFolders,
    contextGuard: config.contextGuard,
    claudeMod: config.claudeMod,
    baseWindow: config.baseWindow,
    server: config.server,
  };
}

export function savePreferences(prefs: Partial<Pick<UserPreferences, 'lastModel' | 'lastProvider' | 'recentModelsByProvider' | 'favoriteModels' | 'modelAliases' | 'modelContextModes' | 'claudeBridgeMode' | 'serverBridgeMode' | 'appPathOverrides' | 'localPatchesEnabled' | 'recentLaunchFolders'>>): void {
  updateConfig(config => {
    if (prefs.lastModel !== undefined) config.lastModel = prefs.lastModel;
    if (prefs.lastProvider !== undefined) config.lastProvider = prefs.lastProvider;
    if (prefs.recentModelsByProvider !== undefined) config.recentModelsByProvider = prefs.recentModelsByProvider;
    if (prefs.favoriteModels !== undefined) config.favoriteModels = prefs.favoriteModels;
    if (prefs.modelAliases !== undefined) config.modelAliases = prefs.modelAliases;
    if (prefs.modelContextModes !== undefined) config.modelContextModes = prefs.modelContextModes;
    if (prefs.claudeBridgeMode !== undefined) config.claudeBridgeMode = prefs.claudeBridgeMode;
    if (prefs.serverBridgeMode !== undefined) config.serverBridgeMode = prefs.serverBridgeMode;
    if (prefs.appPathOverrides !== undefined) config.appPathOverrides = prefs.appPathOverrides;
    if (prefs.localPatchesEnabled !== undefined) config.localPatchesEnabled = prefs.localPatchesEnabled;
    if (prefs.recentLaunchFolders !== undefined) config.recentLaunchFolders = prefs.recentLaunchFolders;
  });
}

export function getAppPathOverride(appId: string): string | undefined {
  const value = loadPreferences().appPathOverrides?.[appId];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function setAppPathOverride(appId: string, path: string | null): Record<string, string> {
  return updateConfig(config => {
    const next = { ...(config.appPathOverrides ?? {}) };
    const trimmed = path?.trim() ?? '';
    if (trimmed) next[appId] = trimmed;
    else delete next[appId];
    config.appPathOverrides = next;
    if (Object.keys(next).length === 0) delete config.appPathOverrides;
    return next;
  });
}

/**
 * Resolve the bridge mode for a command. An explicit flag applies to that run only —
 * it is persisted as the command's default ONLY when the caller opts in (--save-mode).
 * With no flag, the saved per-command default applies; with no saved default, proxy.
 */
export function resolveBridgeMode(
  command: 'claude' | 'server',
  explicit: import('./types.js').BridgeMode | undefined,
  opts: { persist?: boolean; read?: (path: string) => UserPreferences } = {},
): import('./types.js').BridgeMode {
  const key = command === 'claude' ? 'claudeBridgeMode' : 'serverBridgeMode';
  if (explicit) {
    if (opts.persist === true) updateConfig(config => { config[key] = explicit; }, opts.read);
    return explicit;
  }
  return loadPreferences()[key] ?? 'proxy';
}

const MAX_RECENT_MODELS = 3;
const MAX_RECENT_LAUNCH_FOLDERS = 6;

export function recordLaunchFolder(folder: string): string[] {
  const trimmed = folder.trim();
  if (!trimmed) return loadPreferences().recentLaunchFolders ?? [];
  return updateConfig(config => {
    const prev = config.recentLaunchFolders ?? [];
    const next = [trimmed, ...prev.filter(path => path !== trimmed)].slice(0, MAX_RECENT_LAUNCH_FOLDERS);
    config.recentLaunchFolders = next;
    return next;
  });
}

export function recordLaunchSelection(
  _agent: 'claude',
  providerId: string,
  modelId: string,
  prefs: UserPreferences,
  checked?: { read: (path: string) => UserPreferences; mode?: UserPreferences['claudeBridgeMode'] },
): void {
  updateConfig(config => {
    const recent = (checked ? config : prefs).recentModelsByProvider;
    const previous = recent?.[providerId] ?? [];
    const updated = [modelId, ...previous.filter(id => id !== modelId)].slice(0, MAX_RECENT_MODELS);
    config.lastProvider = providerId;
    config.lastModel = modelId;
    config.recentModelsByProvider = { ...recent, [providerId]: updated };
    if (checked?.mode) config.claudeBridgeMode = checked.mode;
  }, checked?.read);
}

const SERVER_PASSWORD_SERVICE = 'clodex-server-password';
const SERVER_PASSWORD_ACCOUNT = 'server-password';

async function getServerPasswordKeyring(): Promise<any | null> {
  try {
    const { Entry } = await import('@napi-rs/keyring');
    return new Entry(SERVER_PASSWORD_SERVICE, SERVER_PASSWORD_ACCOUNT);
  } catch {
    return null;
  }
}

export async function getSavedServerPassword(read = readJsonFile): Promise<string | null> {
  const keyring = await getServerPasswordKeyring();
  if (!keyring) return read(getConfigPath())?.server?.savedPassword ?? null;

  const savedPassword = await updateConfigAsync(async config => {
    const server = config.server;
    const password = server?.savedPassword;
    if (!password) return { result: null, write: false };
    try {
      await keyring.setPassword(password);
      delete server.savedPassword;
      if (Object.keys(server).length === 0) delete config.server;
      return { result: password, write: true };
    } catch {
      // Fallback: keep in config.json if keyring fails
      return { result: password, write: false };
    }
  }, read);
  if (savedPassword) return savedPassword;

  try {
    return await keyring.getPassword();
  } catch {
    return null;
  }
}

export async function setSavedServerPassword(password: string, read?: (path: string) => UserPreferences): Promise<void> {
  const keyring = await getServerPasswordKeyring();
  const saveToKeyring = async () => {
    if (!keyring) return false;
    try {
      await keyring.setPassword(password);
      return true;
    } catch {
      return false;
    }
  };
  // Only a checked launch needs the config lock before touching the keyring.
  if (!read && await saveToKeyring()) return;
  await updateConfigAsync(async config => {
    if (read && await saveToKeyring()) return { result: undefined, write: false };
    config.server = {
      ...(config.server ?? {}),
      savedPassword: password,
    };
    return { result: undefined, write: true };
  }, read);
}

export async function clearSavedServerPassword(): Promise<void> {
  const keyring = await getServerPasswordKeyring();
  if (keyring) {
    try {
      await keyring.deletePassword();
    } catch {
      // Ignore
    }
  }
  await updateConfigAsync(config => {
    if (!config.server) return { result: undefined, write: false };
    delete config.server.savedPassword;
    if (Object.keys(config.server).length === 0) delete config.server;
    return { result: undefined, write: true };
  });
}

export function saveEndpointServerLaunch(
  setup: ServerRunConfig | undefined,
  saveMode: boolean,
  read: (path: string) => UserPreferences,
): UserPreferences {
  return updateConfig(config => {
    if (setup) {
      const { exposedProviders, ...settings } = setup;
      config.server = { ...config.server, ...settings, ...(exposedProviders ? { exposedProviders } : {}) };
    }
    if (saveMode) config.serverBridgeMode = 'endpoint';
    return config;
  }, read);
}

export function getServerExposedProviders(prefs = readConfig()): string[] | null {
  const list = prefs.server?.exposedProviders;
  return list && list.length > 0 ? list : null;
}

export function setServerExposedProviders(providerIds: string[]): void {
  updateConfig(config => {
    config.server = {
      ...(config.server ?? {}),
      exposedProviders: providerIds,
    };
  });
}

export function getServerMaskGatewayIds(prefs = readConfig()): boolean {
  return prefs.server?.maskGatewayIds ?? true;
}

export function setServerMaskGatewayIds(mask: boolean): void {
  updateConfig(config => {
    config.server = {
      ...(config.server ?? {}),
      maskGatewayIds: mask,
    };
  });
}

export function getServerFavoritesOnly(prefs = readConfig()): boolean {
  return prefs.server?.favoritesOnly ?? false;
}

export function setServerFavoritesOnly(favoritesOnly: boolean): void {
  updateConfig(config => {
    config.server = {
      ...(config.server ?? {}),
      favoritesOnly,
    };
  });
}

export function getServerListenMode(prefs = readConfig()): 'local' | 'network' {
  return prefs.server?.listenMode === 'network' ? 'network' : 'local';
}

export function setServerListenMode(listenMode: 'local' | 'network'): void {
  updateConfig(config => {
    config.server = {
      ...(config.server ?? {}),
      listenMode,
    };
  });
}
