// src/managed-mod-policy.ts — what Claude Code's managed settings say about clodex's mod.
//
// An organization can let Claude Code run only the mods its managed settings enable
// (`allowManagedModsOnly`, an option of the built-in `cc-plugin-sec-default` plugin). Claude Code
// then leaves out the hooks of the mod clodex passes with `--plugin-dir`, and says so only in its
// debug log, so agents fail to use clodex models with no visible reason. This reads the managed
// settings clodex can read cheaply, so a launch can say why and what to install.
//
// Approximate by design; it only ever decides whether to print a warning. Claude Code (2.1.337) uses
// the highest managed source that has settings (server-managed, then MDM, then the managed folder)
// unless `managedSourcesBehavior` merges them, and ignores a managed file this account could change.
// clodex reads every source below and combines them, so a lower source can make it warn about a
// setting a higher one overrides. It never starts a process unless a macOS managed-preferences file
// exists, and it reads no Windows registry source, which would cost a process on every launch.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { allowManagedModsOnlyOf, limitsModsToManaged } from '../claude-mod/hooks/tag.js';
import { getClaudeConfigDir } from './paths.js';

/** A clodex mod build in an `enabledPlugins` key: `clodex-<id>@<marketplace>`. */
const CLODEX_PLUGIN_KEY = /^clodex-([0-9a-f]{12})@(.+)$/;
const PLIST_DOMAIN = 'com.anthropic.claudecode';

export interface ManagedModPolicy {
  /** Managed settings turn on `allowManagedModsOnly`. */
  modsLimited: boolean;
  /** The clodex builds managed `enabledPlugins` turns on, each with the marketplace it names. */
  enabled: ReadonlyArray<{ id: string; marketplace: string }>;
}

export interface ManagedSettingsSources {
  /** The managed folder: `managed-settings.json` and the `managed-settings.d/*.json` drop-ins. */
  managedDir: string;
  /** Server-managed settings, as Claude Code caches them. */
  remoteFile: string;
  /** macOS managed-preferences files, most specific first. */
  plists: readonly string[];
}

/** Where Claude Code looks for managed settings on this platform (2.1.337; the paths are fixed). */
export function managedSettingsSources(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ManagedSettingsSources {
  const remoteFile = join(getClaudeConfigDir(env), 'remote-settings.json');
  if (platform === 'darwin') {
    const preferences = '/Library/Managed Preferences';
    const user = currentUser();
    return {
      managedDir: '/Library/Application Support/ClaudeCode',
      remoteFile,
      plists: [
        ...(user === undefined ? [] : [`${preferences}/${user}/${PLIST_DOMAIN}.plist`]),
        `${preferences}/${PLIST_DOMAIN}.plist`,
      ],
    };
  }
  if (platform === 'win32') return { managedDir: 'C:\\Program Files\\ClaudeCode', remoteFile, plists: [] };
  return { managedDir: '/etc/claude-code', remoteFile, plists: [] };
}

function currentUser(): string | undefined {
  try {
    const name = userInfo().username;
    // Claude Code skips a name that cannot be one path segment.
    return name === '' || name === '.' || name === '..' || /[/\x00-\x1f\x7f]/.test(name) ? undefined : name;
  } catch {
    return undefined;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** A managed-preferences file as JSON, converted the way Claude Code converts it. */
function readPlist(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', path], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    return result.status === 0 ? JSON.parse(result.stdout) : undefined;
  } catch {
    return undefined;
  }
}

/** The managed folder's documents in the order they apply: the file, then the drop-ins by name. */
function managedFolderDocuments(dir: string): unknown[] {
  let dropIns: string[];
  try {
    dropIns = readdirSync(join(dir, 'managed-settings.d'))
      .filter(name => name.endsWith('.json') && !name.startsWith('.'))
      .sort();
  } catch {
    dropIns = [];
  }
  return [
    readJson(join(dir, 'managed-settings.json')),
    ...dropIns.map(name => readJson(join(dir, 'managed-settings.d', name))),
  ].filter(document => document !== undefined);
}

/** Every managed settings document clodex can read, lowest precedence first. */
export function readManagedSettingsDocuments(
  sources: ManagedSettingsSources = managedSettingsSources(),
  plist: (path: string) => unknown = readPlist,
): unknown[] {
  const mdm = sources.plists.map(plist).find(document => document !== undefined);
  return [
    ...managedFolderDocuments(sources.managedDir),
    ...(mdm === undefined ? [] : [mdm]),
    readJson(sources.remoteFile),
  ].filter(document => document !== undefined);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * The policy those documents set. A later document's value for a key replaces an earlier one's, as
 * drop-ins do in Claude Code. Claude Code treats any `allowManagedModsOnly` other than `false` as on,
 * and turns a marketplace plugin on only for `true`.
 */
export function managedModPolicy(documents: readonly unknown[]): ManagedModPolicy {
  let limit: unknown;
  const plugins = new Map<string, unknown>();
  for (const document of documents) {
    const settings = record(document);
    if (settings === undefined) continue;
    const value = allowManagedModsOnlyOf(settings);
    if (value !== undefined) limit = value;
    for (const [key, enabled] of Object.entries(record(settings['enabledPlugins']) ?? {})) plugins.set(key, enabled);
  }
  const enabled = [...plugins].flatMap(([key, value]) => {
    const match = value === true ? CLODEX_PLUGIN_KEY.exec(key) : null;
    return match ? [{ id: match[1]!, marketplace: match[2]! }] : [];
  });
  return { modsLimited: limitsModsToManaged(limit), enabled };
}

/** The policy this machine's managed settings set, as far as clodex can read them. */
export function readManagedModPolicy(): ManagedModPolicy {
  return managedModPolicy(readManagedSettingsDocuments());
}

/**
 * What a launch carrying mod build `id` says about the policy, or `null` when it leaves the mod
 * alone: the policy is off, or managed settings enable this very build. Claude Code then loads the
 * managed copy and keeps the launch's own copy of the same name out.
 *
 * @param marketplaceDir the folder this clodex ships the mod in, which an administrator copies
 */
export function managedModNotice(policy: ManagedModPolicy, id: string, marketplaceDir: string): string | null {
  if (!policy.modsLimited || policy.enabled.some(build => build.id === id)) return null;
  const marketplace = policy.enabled[0]?.marketplace ?? 'clodex';
  const entry = `"clodex-${id}@${marketplace}": true`;
  const older = policy.enabled.map(build => `clodex-${build.id}`).join(', ');
  return (older === ''
    ? 'Claude Code here runs only mods your organization\'s managed settings enable (allowManagedModsOnly), '
      + 'and they do not enable clodex\'s mod, so agents in this session cannot use clodex models.'
    : `Claude Code here runs only mods your organization's managed settings enable (allowManagedModsOnly), `
      + `and they enable ${older}, not this clodex's mod build ${id}, so agents in this session cannot use `
      + 'clodex models.')
    + ` An administrator can install it from ${marketplaceDir} (README.md there) and enable ${entry} in `
    + 'managed settings.';
}
