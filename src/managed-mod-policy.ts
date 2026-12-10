// src/managed-mod-policy.ts — what Claude Code's managed settings say about clodex's mod.
//
// An organization can let Claude Code run only the mods its managed settings enable
// (`allowManagedModsOnly`, an option of the built-in `cc-plugin-sec-default` plugin). Claude Code
// then leaves out the hooks of the mod clodex passes with `--plugin-dir`, and says so only in its
// debug log, so agents fail to use clodex models with no visible reason. This reads the managed
// settings clodex can read cheaply, so a launch can say why and what to install.
//
// Approximate by design; it only ever decides whether to print a warning. Like Claude Code (2.1.337,
// `xU` and `en`), it uses the highest managed source that has settings (server-managed, then MDM,
// then the managed folder), or all of them when that source sets `managedSourcesBehavior` to
// `"merge"`. Unlike Claude Code it does not check that a source is trusted (a managed file this
// account could change, an unconfirmed server-managed cache), and it reads no Windows registry
// source, which would cost a process on every launch. It starts a process only when a macOS
// managed-preferences file exists.

import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { allowManagedModsOnlyOf, limitsModsToManaged } from '../claude-mod/hooks/tag.js';
import { getClaudeConfigDir } from './paths.js';

/** A clodex mod build in an `enabledPlugins` key: `clodex-<id>@<marketplace>`. */
const CLODEX_PLUGIN_KEY = /^clodex-([0-9a-f]{12})@.+$/;
const PLIST_DOMAIN = 'com.anthropic.claudecode';
/** Claude Code reads at most this much of a managed settings file or a plist's conversion. */
const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
/** The marketplace `dist/claude-mod/` declares (`scripts/build-claude-mod.mjs`). */
const SHIPPED_MARKETPLACE = 'clodex';
/** At most this many other enabled builds are named in a notice. */
const NAMED_BUILDS = 3;

export interface ManagedModPolicy {
  /** The managed settings Claude Code uses turn on `allowManagedModsOnly`. */
  modsLimited: boolean;
  /** The ids of the clodex builds those settings turn on. */
  enabled: readonly string[];
  /** Ids turned on only in a managed source Claude Code does not use here (a lower one). */
  enabledUnused: readonly string[];
}

export interface ManagedSettingsSources {
  /** The managed folder: `managed-settings.json` and the `managed-settings.d/*.json` drop-ins. */
  managedDir: string;
  /** Server-managed settings, as Claude Code caches them. */
  remoteFile: string;
  /** macOS managed-preferences files, most specific first. */
  plists: readonly string[];
}

/**
 * The managed settings documents of each source, highest precedence first. A source holds one
 * document, except the managed folder: its file, then its drop-ins by name, a later one's value for
 * a key replacing an earlier one's.
 */
export interface ManagedSettingsTiers {
  remote: readonly unknown[];
  mdm: readonly unknown[];
  file: readonly unknown[];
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

/** JSON text as Claude Code decodes it: UTF-8, or UTF-16 LE behind its byte-order mark. */
function decodeJson(bytes: Buffer): unknown {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return JSON.parse(bytes.subarray(2).toString('utf16le'));
  const text = bytes.toString('utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** A regular file of settings JSON within Claude Code's size limit; `undefined` for anything else. */
function readJson(path: string): unknown {
  let fd: number | undefined;
  try {
    // Non-blocking, so opening a FIFO someone put there returns at once instead of waiting for a writer.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return undefined;
    // No more than the size it had when opened, so a file that grows cannot stall the launch.
    const bytes = Buffer.alloc(stat.size);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return decodeJson(bytes.subarray(0, read));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A managed-preferences file as JSON, converted the way Claude Code converts it. */
function readPlist(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', path], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: MAX_SETTINGS_BYTES,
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

/** Every managed settings source clodex can read, by tier. */
export function readManagedSettingsTiers(
  sources: ManagedSettingsSources = managedSettingsSources(),
  plist: (path: string) => unknown = readPlist,
): ManagedSettingsTiers {
  let mdm: unknown;
  for (const path of sources.plists) {
    mdm = plist(path);
    if (mdm !== undefined) break;
  }
  const remote = readJson(sources.remoteFile);
  return {
    remote: remote === undefined ? [] : [remote],
    mdm: mdm === undefined ? [] : [mdm],
    file: managedFolderDocuments(sources.managedDir),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Keys that only say how to combine sources, which do not make a source one with settings (`x7t`). */
const COMPOSITION_KEYS: ReadonlySet<string> = new Set(['managedSourcesBehavior', 'wslInheritsWindowsSettings']);

/** A map whose values are all such maps, all the way down: no setting at all (`xOo`). */
function isEmptyMap(value: unknown): boolean {
  const map = record(value);
  return map !== undefined && Object.values(map).every(isEmptyMap);
}

/**
 * Whether a source has settings, which is what makes it the one Claude Code uses: a key other than
 * a composition key whose value is not an empty map (`$wt`, 2.1.337). `{"enabledPlugins": {}}` alone
 * does not take over from a lower source.
 */
function holdsSettings(documents: readonly unknown[]): boolean {
  return documents.some(document => Object.entries(record(document) ?? {})
    .some(([key, value]) => !COMPOSITION_KEYS.has(key) && !isEmptyMap(value)));
}

/**
 * The source's `managedSourcesBehavior`, a later document's replacing an earlier one's. A value the
 * settings schema rejects counts as not set.
 */
function behaviorOf(documents: readonly unknown[]): unknown {
  let behavior: unknown;
  for (const document of documents) {
    const value = record(document)?.['managedSourcesBehavior'];
    if (value === 'merge' || value === 'first-wins') behavior = value;
  }
  return behavior;
}

/**
 * Which sources Claude Code uses: the highest source with settings, or every one with settings when
 * the first source at or above it to set `managedSourcesBehavior` sets `"merge"`. `used` lists the
 * documents lowest precedence first; `unused` lists the other sources, each on its own.
 */
function chooseSources(tiers: ManagedSettingsTiers): { used: readonly unknown[]; unused: ReadonlyArray<readonly unknown[]> } {
  const ordered = [tiers.remote, tiers.mdm, tiers.file];
  const highest = ordered.findIndex(holdsSettings);
  if (highest === -1) return { used: [], unused: ordered };
  const behavior = ordered.slice(0, highest + 1).map(behaviorOf).find(value => value !== undefined);
  if (behavior === 'merge') {
    return { used: ordered.filter(holdsSettings).reverse().flat(), unused: ordered.filter(tier => !holdsSettings(tier)) };
  }
  return { used: ordered[highest]!, unused: ordered.filter((_, index) => index !== highest) };
}

/** The clodex builds these documents turn on, a later document's entry replacing an earlier one's. */
function enabledBuilds(documents: readonly unknown[]): string[] {
  const entries = new Map<string, unknown>();
  for (const document of documents) {
    for (const [key, value] of Object.entries(record(record(document)?.['enabledPlugins']) ?? {})) {
      // Claude Code drops a malformed entry rather than let it replace an earlier one: an entry is
      // a boolean or a list of versions.
      const versions = Array.isArray(value) && value.every(item => typeof item === 'string');
      if (typeof value === 'boolean' || versions) entries.set(key, value);
    }
  }
  // Only true turns a marketplace plugin on; a list of versions leaves it off.
  return [...entries].flatMap(([key, value]) => {
    const id = value === true ? CLODEX_PLUGIN_KEY.exec(key)?.[1] : undefined;
    return id === undefined ? [] : [id];
  });
}

/**
 * The policy the managed settings Claude Code uses set: `allowManagedModsOnly` from the last
 * document that sets it, and the clodex builds turned on, as Claude Code merges drop-ins.
 */
export function managedModPolicy(tiers: ManagedSettingsTiers): ManagedModPolicy {
  const { used, unused } = chooseSources(tiers);
  let limit: unknown;
  for (const document of used) {
    const value = allowManagedModsOnlyOf(document);
    if (value !== undefined) limit = value;
  }
  const enabled = enabledBuilds(used);
  // Each unused source read on its own, as it would apply were it the one in use.
  const elsewhere = new Set(unused.flatMap(enabledBuilds));
  return {
    modsLimited: limitsModsToManaged(limit),
    enabled,
    enabledUnused: [...elsewhere].filter(id => !enabled.includes(id)),
  };
}

/** The policy this machine's managed settings set, as far as clodex can read them. */
export function readManagedModPolicy(): ManagedModPolicy {
  return managedModPolicy(readManagedSettingsTiers());
}

/**
 * What a launch carrying mod build `id` says about the policy, or `null` when it leaves the mod
 * alone: the policy is off, or managed settings enable this very build. Claude Code then loads the
 * managed copy and keeps the launch's own copy of the same name out.
 *
 * @param marketplaceDir the folder this clodex ships the mod in, which an administrator copies
 */
export function managedModNotice(policy: ManagedModPolicy, id: string, marketplaceDir: string): string | null {
  if (!policy.modsLimited || policy.enabled.includes(id)) return null;
  const others = policy.enabled.filter(other => other !== id);
  const named = others.slice(0, NAMED_BUILDS).map(other => `clodex-${other}`).join(', ')
    + (others.length > NAMED_BUILDS ? ` and ${others.length - NAMED_BUILDS} more` : '');
  const unused = policy.enabledUnused.includes(id)
    ? ' (they enable it only in a managed source Claude Code does not use here: it uses only the '
      + 'highest one that has settings, unless that one sets "managedSourcesBehavior": "merge")'
    : '';
  // The entry to enable comes before the folder, whose path can be long enough for a launcher to
  // cut the end of the line off.
  return 'On this machine Claude Code runs only the mods your organization\'s managed settings enable '
    + `(allowManagedModsOnly), and they enable ${named === '' ? 'no build of clodex\'s mod' : named}, `
    + `not this clodex's mod build ${id}${unused}, so agents cannot use clodex models. An administrator `
    + `can enable "clodex-${id}@${SHIPPED_MARKETPLACE}": true in the managed settings Claude Code uses, `
    + `after copying ${marketplaceDir} (README.md there).`;
}
