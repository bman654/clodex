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
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { allowManagedModsOnlyOf, limitsModsToManaged } from '../claude-mod/hooks/tag.js';
import { getClaudeConfigDir } from './paths.js';

/** A clodex mod build in an `enabledPlugins` key: `clodex-<id>@<marketplace>`. */
const CLODEX_PLUGIN_KEY = /^clodex-([0-9a-f]{12})@(.+)$/;
const PLIST_DOMAIN = 'com.anthropic.claudecode';
/** Claude Code reads at most this much of a managed settings file or a plist's conversion. */
export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
/** And this much of its server-managed settings cache (`Tt`, 2.1.337). */
const MAX_REMOTE_BYTES = 8 * 1024 * 1024;
/** The marketplace `dist/claude-mod/` declares (`scripts/build-claude-mod.mjs`). */
const SHIPPED_MARKETPLACE = 'clodex';
/** At most this many other enabled builds are named in a notice. */
const NAMED_BUILDS = 3;

export interface ManagedModPolicy {
  /** The managed settings Claude Code uses turn on `allowManagedModsOnly`. */
  modsLimited: boolean;
  /** The ids of the clodex builds those settings turn on, from a marketplace that holds them. */
  enabled: readonly string[];
  /** Ids turned on only in a managed source Claude Code does not use here (a lower one). */
  enabledUnused: readonly string[];
  /**
   * Builds those settings turn on that Claude Code cannot load: their marketplace is certainly the
   * local `folder`, and it plainly lacks the build.
   */
  stranded: ReadonlyArray<{ id: string; marketplace: string; folder: string }>;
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

/** A JSON file as read: missing, present but not readable as JSON within the limit, or its value. */
export type Inspection = { kind: 'absent' } | { kind: 'unreadable' } | { kind: 'read'; value: unknown };

/**
 * A regular file of JSON within `limit` bytes, opened without blocking (a FIFO returns at once).
 * Also how a launch reads the user's own settings for their `/model` rows (`claude-mod-picker.ts`).
 */
export function inspectJson(path: string, limit: number): Inspection {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return { kind: 'unreadable' };
    // No more than the size it had when opened, so a file that grows cannot stall the launch.
    const bytes = Buffer.alloc(stat.size);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return { kind: 'read', value: decodeJson(bytes.subarray(0, read)) };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable' };
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } catch {
      // nothing more to do with it
    }
  }
}

/** A regular file of settings JSON within `limit` bytes; `undefined` for anything else. */
function readJson(path: string, limit = MAX_SETTINGS_BYTES): unknown {
  const inspection = inspectJson(path, limit);
  return inspection.kind === 'read' ? inspection.value : undefined;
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
  const remote = readJson(sources.remoteFile, MAX_REMOTE_BYTES);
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
/**
 * A map whose values are all such maps, all the way down: no setting at all (`xOo`). Walked without
 * recursion, so a deeply nested document cannot overflow the stack.
 */
function isEmptyMap(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const map = record(pending.pop());
    if (map === undefined) return false;
    for (const child of Object.values(map)) pending.push(child);
  }
  return true;
}

/** A version list or a boolean: what Claude Code keeps of an `enabledPlugins` entry (`Xi`). */
function validEntry(value: unknown): boolean {
  return typeof value === 'boolean' || (Array.isArray(value) && value.every(item => typeof item === 'string'));
}

/**
 * A document with the values clodex models but Claude Code's schema drops taken out, as Claude Code
 * takes them out before choosing a source: malformed `enabledPlugins` entries (the whole key when
 * none is left) and a `managedSourcesBehavior` other than `"merge"` or `"first-wins"`.
 */
function sanitized(document: unknown): unknown {
  const settings = record(document);
  if (settings === undefined) return document;
  const copy: Record<string, unknown> = { ...settings };
  const plugins = record(settings['enabledPlugins']);
  if (plugins !== undefined) {
    const kept = Object.entries(plugins).filter(([, value]) => validEntry(value));
    if (kept.length === 0 && Object.keys(plugins).length > 0) delete copy['enabledPlugins'];
    else copy['enabledPlugins'] = Object.fromEntries(kept);
  }
  const behavior = settings['managedSourcesBehavior'];
  if (behavior !== undefined && behavior !== 'merge' && behavior !== 'first-wins') delete copy['managedSourcesBehavior'];
  return copy;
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

/** The source's `managedSourcesBehavior`, a later document's replacing an earlier one's. */
function behaviorOf(documents: readonly unknown[]): unknown {
  let behavior: unknown;
  for (const document of documents) {
    const value = record(document)?.['managedSourcesBehavior'];
    if (value !== undefined) behavior = value;
  }
  return behavior;
}

/**
 * Which sources Claude Code uses: the highest source with settings, or every one with settings when
 * the first source at or above it to set `managedSourcesBehavior` sets `"merge"`. `used` lists the
 * sources lowest precedence first; `unused` lists the others.
 */
function chooseSources(tiers: ManagedSettingsTiers): {
  used: ReadonlyArray<readonly unknown[]>;
  unused: ReadonlyArray<readonly unknown[]>;
} {
  const ordered = [tiers.remote, tiers.mdm, tiers.file].map(tier => tier.map(sanitized));
  const highest = ordered.findIndex(holdsSettings);
  if (highest === -1) return { used: [], unused: ordered };
  const behavior = ordered.slice(0, highest + 1).map(behaviorOf).find(value => value !== undefined);
  if (behavior === 'merge') {
    return { used: ordered.filter(holdsSettings).reverse(), unused: ordered.filter(tier => !holdsSettings(tier)) };
  }
  return { used: [ordered[highest]!], unused: ordered.filter((_, index) => index !== highest) };
}

interface Entry {
  id: string;
  marketplace: string;
}

/** The clodex builds these documents turn on, a later document's entry replacing an earlier one's. */
function enabledBuilds(documents: readonly unknown[]): Entry[] {
  const entries = new Map<string, unknown>();
  for (const document of documents) {
    for (const [key, value] of Object.entries(record(record(document)?.['enabledPlugins']) ?? {})) {
      entries.set(key, value);
    }
  }
  // Only true turns a marketplace plugin on; a list of versions leaves it off.
  return [...entries].flatMap(([key, value]) => {
    const match = value === true ? CLODEX_PLUGIN_KEY.exec(key) : null;
    return match ? [{ id: match[1]!, marketplace: match[2]! }] : [];
  });
}

/** A source's marketplace declarations: `extraKnownMarketplaces`, or its older name. */
function declarationsOf(document: unknown): Record<string, unknown> {
  const settings = record(document);
  return record(settings?.['extraKnownMarketplaces']) ?? record(settings?.['additionalMarketplaces']) ?? {};
}

/**
 * The folder `marketplace` is declared as, when that is certain: every source in use that declares
 * it declares the same local directory, at an absolute path once a leading `~` is expanded as
 * Claude Code expands it. Anything else (no declaration, which a strict allowlist and a registered
 * marketplace can stand in for; another kind of source; sources that disagree, which Claude Code
 * resolves in ways clodex does not model; a relative path) is `undefined`.
 */
function declaredFolder(used: ReadonlyArray<readonly unknown[]>, marketplace: string): string | undefined {
  const folders = new Set<string>();
  for (const source of used) {
    let declared: unknown;
    for (const document of source) {
      const declaration = declarationsOf(document)[marketplace];
      if (declaration !== undefined) declared = declaration;
    }
    if (declared === undefined) continue;
    const kind = record(record(declared)?.['source']);
    const path = kind?.['source'] === 'directory' ? kind['path'] : undefined;
    if (typeof path !== 'string') return undefined;
    folders.add(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
  }
  const [folder, ...others] = folders;
  return folder !== undefined && others.length === 0 && isAbsolute(folder) ? folder : undefined;
}

/**
 * How much of a marketplace manifest clodex reads. Claude Code sets no limit of its own; one this
 * large is far past any real marketplace, and one past it counts as present, not missing.
 */
const MAX_MARKETPLACE_BYTES = 64 * 1024 * 1024;

/**
 * Whether the directory marketplace at `dir` plainly lacks the plugin `name`: no manifest file, a
 * manifest listing named plugins none of which is `name`, or nothing at all where its entry points.
 * Anything it cannot settle (a manifest it cannot read or parse, a plugin list of another shape,
 * an entry whose source is not a path in the marketplace, something other than a folder at that
 * path) counts as present.
 */
export function marketplaceLacksPlugin(dir: string, name: string): boolean {
  const inspection = inspectJson(join(dir, '.claude-plugin', 'marketplace.json'), MAX_MARKETPLACE_BYTES);
  if (inspection.kind === 'absent') return true;
  const manifest = inspection.kind === 'read' ? record(inspection.value) : undefined;
  if (manifest === undefined || !Array.isArray(manifest['plugins'])) return false;
  const plugins = manifest['plugins'].map(record);
  if (plugins.some(plugin => typeof plugin?.['name'] !== 'string')) return false;
  const entry = plugins.find(plugin => plugin?.['name'] === name);
  if (entry === undefined) return true;
  const source = entry['source'];
  if (typeof source !== 'string') return false;
  const root = source.startsWith('./') ? '' : record(manifest['metadata'])?.['pluginRoot'];
  try {
    statSync(join(dir, typeof root === 'string' ? root : '', source));
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * The policy the managed settings Claude Code uses set: `allowManagedModsOnly` from the last
 * document that sets it, and the clodex builds turned on, as Claude Code merges drop-ins. A build
 * turned on from a marketplace those settings certainly declare as a local folder that plainly lacks
 * it is `stranded` (`lacks`); every other entry is taken on trust, since a warning that says agents
 * cannot use clodex models when they can is worse than none.
 */
export function managedModPolicy(
  tiers: ManagedSettingsTiers,
  lacks: (dir: string, name: string) => boolean = marketplaceLacksPlugin,
): ManagedModPolicy {
  const { used, unused } = chooseSources(tiers);
  const documents = used.flat();
  let limit: unknown;
  for (const document of documents) {
    const value = allowManagedModsOnlyOf(document);
    if (value !== undefined) limit = value;
  }
  const enabled: string[] = [];
  const stranded: Array<{ id: string; marketplace: string; folder: string }> = [];
  for (const entry of enabledBuilds(documents)) {
    const folder = declaredFolder(used, entry.marketplace);
    if (folder !== undefined && lacks(folder, `clodex-${entry.id}`)) stranded.push({ ...entry, folder });
    else enabled.push(entry.id);
  }
  // Each unused source read on its own, as it would apply were it the one in use.
  const elsewhere = new Set(unused.flatMap(enabledBuilds).map(entry => entry.id));
  return {
    modsLimited: limitsModsToManaged(limit),
    enabled,
    enabledUnused: [...elsewhere].filter(id => !enabled.includes(id)),
    stranded,
  };
}

/**
 * The policy this machine's managed settings set, as far as clodex can read them. It only ever
 * decides a warning, so anything that goes wrong reading them counts as no policy, never a failed
 * launch.
 */
export function readManagedModPolicy(): ManagedModPolicy {
  try {
    return managedModPolicy(readManagedSettingsTiers());
  } catch {
    return { modsLimited: false, enabled: [], enabledUnused: [], stranded: [] };
  }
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
  const stranded = policy.stranded.find(entry => entry.id === id);
  const others = policy.enabled.filter(other => other !== id);
  const named = others.slice(0, NAMED_BUILDS).map(other => `clodex-${other}`).join(', ')
    + (others.length > NAMED_BUILDS ? ` and ${others.length - NAMED_BUILDS} more` : '');
  let what: string;
  if (stranded !== undefined) {
    what = `they enable "clodex-${id}@${stranded.marketplace}", but marketplace "${stranded.marketplace}" `
      + `(${stranded.folder}) does not hold that build`;
  } else if (policy.enabledUnused.includes(id)) {
    what = `they enable this clodex's mod build ${id} only in a managed source Claude Code does not use `
      + 'here (it uses only the highest one that has settings, unless that one sets '
      + '"managedSourcesBehavior": "merge")';
  } else {
    what = `they enable ${named === '' ? 'no build of clodex\'s mod' : named}, not this clodex's mod build ${id}`;
  }
  // The entry to enable comes before the folder, whose path can be long enough for a launcher to
  // cut the end of the line off.
  return 'On this machine Claude Code runs only the mods your organization\'s managed settings enable '
    + `(allowManagedModsOnly), and ${what}, so agents cannot use clodex models. An administrator can `
    + `enable "clodex-${id}@${SHIPPED_MARKETPLACE}": true in the managed settings Claude Code uses, `
    + `after copying ${marketplaceDir} (README.md there).`;
}
