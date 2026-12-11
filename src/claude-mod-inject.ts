// src/claude-mod-inject.ts — load clodex's Claude Code mod into the Claude Code a launcher starts.
//
// Every launcher (`clodex claude`, the `clodex-claude` wrapper) injects the mod from its own
// package on every launch of Claude Code 2.1.324 or later: `--plugin-dir <folder>` in front of the
// arguments, and the folder, the build id and the bridge path in the environment. The argument is
// what survives a caller's `--settings` or `settings.json` replacing `CLAUDE_CODE_PLUGIN_DIRS`; the
// environment is what reaches the shapes that take no argument (`--bg` workers take their plugins
// from the launcher's environment).
//
// The wrapper imports this, so it stays on node built-ins and small local modules.

import { readFileSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readModSwitch } from '../claude-mod/hooks/tag.js';
import { getClaudeModHome, type ShippedClaudeMod } from './claude-mod-package.js';
import { type PickerLaunch, quotedArgLength } from './claude-mod-picker.js';

/** The first Claude Code release whose hooks the mod needs (agent, workflow and resumed spawns). */
export const CLAUDE_MOD_FLOOR = '2.1.324';

/**
 * A bare first word Claude Code runs as a command. With `--plugin-dir` in front, several of these
 * turn into a model prompt instead, so they get no argument. The `claude --help` command lists of
 * 2.1.324 – 2.1.340, plus the hidden first words its entry code dispatches on.
 */
export const CLAUDE_COMMAND_WORDS: ReadonlySet<string> = new Set([
  'accept-program', 'agents', 'attach', 'auth', 'auto-mode', 'doctor', 'gateway', 'import', 'install',
  'logs', 'mcp', 'plugin', 'plugins', 'purge', 'respawn', 'rm', 'setup-token', 'stop', 'kill',
  'ultrareview', 'update', 'upgrade',
  'remote-control', 'rc', 'remote', 'sync', 'bridge', 'daemon', 'self-hosted-runner', 'project',
  'sandbox', 'workspace-trust', 'worktree-hook', 'design-login', 'import-conversations',
]);

/** A first argument Claude Code reads before any option parsing; anything in front breaks it. */
export const CLAUDE_ENTRY_FLAGS: ReadonlySet<string> = new Set([
  '-v', '-V', '--version', '-h', '--help', '--update', '--upgrade', '--gh-standin',
  '--eval-mock-server', '--claude-in-chrome-mcp', '--chrome-native-host', '--computer-use-mcp',
  '--daemon-worker', '--bg-pty-host', '--bg-spare', '--preload',
]);

/**
 * A first argument that only asks Claude Code for its version or its help: it answers and exits,
 * so nothing the mod adds can change what it does, and the launch's own version probe is not worth
 * running. Such a launch is decided as for an unknown version (the mod is added, as it is for every
 * supported release).
 */
const QUERY_FLAGS: ReadonlySet<string> = new Set(['--version', '-v', '-V', '--help', '-h']);

export const isQueryOnlyLaunch = (args: readonly string[]): boolean =>
  args[0] !== undefined && QUERY_FLAGS.has(args[0]);

export const CLAUDE_MOD_SWITCH_ENV = 'CLODEX_CLAUDE_MOD';
export const PLUGIN_DIRS_ENV = 'CLAUDE_CODE_PLUGIN_DIRS';
export const MOD_ID_ENV = 'CLODEX_MOD_ID';
export const MOD_DATA_ENV = 'CLODEX_MOD_DATA';
export const MOD_SEED_ENV = 'CLODEX_MOD_SEED';
/** The mod's in-process roll call: each loaded clodex mod build adds itself at session start. */
export const MOD_LOADED_ENV = 'CLODEX_MOD_LOADED';
export const WINDOW_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';

/**
 * Why a launch carries no mod. A switched-off launch carries the launched binary's version as far
 * as the launcher read it (null when unknown), so its advice follows the binary it starts.
 */
export type ClaudeModSkip =
  | { reason: 'switch-off'; version: string | null }
  | { reason: 'below-floor'; version: string }
  | { reason: 'patched'; patchState: 'current' | 'stale-config' }
  | { reason: 'no-mod' };

export type ClaudeModPlan =
  | { kind: 'inject'; mod: ShippedClaudeMod }
  | ({ kind: 'skip' } & ClaudeModSkip);

/**
 * The mod switch and what set it. `off` names every setting that says off, as the user wrote it:
 * `env` decided, but `config` is listed too when config.json also says off, because unsetting the
 * environment variable alone would leave the mod off.
 */
export type ClaudeModSwitch =
  | { kind: 'on' }
  | { kind: 'off'; env: string | null; config: unknown };

/**
 * The mod switch: `CLODEX_CLAUDE_MOD` for one process, `claudeMod` in config.json for all, the
 * variable first. `0`, `false`, `no` and `off` in any case turn the mod off (`readModSwitch`, the
 * mod's own reading of the variable); a value that is neither on nor off is ignored.
 */
export function readClaudeModSwitch(env: NodeJS.ProcessEnv, configured: unknown): ClaudeModSwitch {
  const raw = env[CLAUDE_MOD_SWITCH_ENV];
  const fromEnv = readModSwitch(raw);
  const configOff = readModSwitch(configured) === 'off';
  if (fromEnv === 'on') return { kind: 'on' };
  if (fromEnv === 'off') return { kind: 'off', env: raw!, config: configOff ? configured : undefined };
  return configOff ? { kind: 'off', env: null, config: configured } : { kind: 'on' };
}

export function claudeModSwitchedOff(env: NodeJS.ProcessEnv, configured: unknown): boolean {
  return readClaudeModSwitch(env, configured).kind === 'off';
}

function configSetting(value: unknown): string {
  return `\`"claudeMod": ${JSON.stringify(value)}\``;
}

/** How to switch the mod back on, one step per setting that holds it off. */
export function claudeModSwitchOnSteps(
  modSwitch: Extract<ClaudeModSwitch, { kind: 'off' }>,
  configPath: string,
): string[] {
  return [
    ...(modSwitch.env !== null
      ? [`unset ${CLAUDE_MOD_SWITCH_ENV} (it is \`${modSwitch.env.trim()}\` here) wherever it is set, `
        + 'or set it to `on`']
      : []),
    ...(modSwitch.config !== undefined ? [`remove ${configSetting(modSwitch.config)} from ${configPath}`] : []),
  ];
}

/**
 * One line for a launcher that would otherwise advise `clodex patch` on Claude Code
 * ${CLAUDE_MOD_FLOOR} or newer with the mod switched off: the mod replaces the patch there, so the
 * remedy is switching it back on.
 */
export function claudeModSwitchedOffAdvice(
  modSwitch: Extract<ClaudeModSwitch, { kind: 'off' }>,
  configPath: string,
): string {
  return `from Claude Code ${CLAUDE_MOD_FLOOR}, clodex's Claude Code mod replaces \`clodex patch\` so `
    + 'agents can use clodex models, but the mod is switched off. To switch it back on, '
    + `${claudeModSwitchOnSteps(modSwitch, configPath).join(', and ')}.`;
}

function versionParts(version: string): number[] {
  return version.split('.').map(part => Number.parseInt(part, 10) || 0);
}

/** Whether `version` is at or above the mod's floor. An unknown version is given the mod. */
export function reachesClaudeModFloor(version: string | null): boolean {
  if (version === null) return true;
  const have = versionParts(version);
  const floor = versionParts(CLAUDE_MOD_FLOOR);
  for (let index = 0; index < floor.length; index++) {
    const difference = (have[index] ?? 0) - floor[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/** Decide one launch. `patchState` is the launched binary's, as the caller can tell it. */
export function planClaudeMod(facts: {
  switchedOff: boolean;
  version: string | null;
  patchState: 'current' | 'stale-config' | 'not-patched';
  shipped: ShippedClaudeMod | null;
}): ClaudeModPlan {
  if (facts.switchedOff) return { kind: 'skip', reason: 'switch-off', version: facts.version };
  if (facts.version !== null && !reachesClaudeModFloor(facts.version)) return { kind: 'skip', reason: 'below-floor', version: facts.version };
  if (facts.patchState !== 'not-patched') return { kind: 'skip', reason: 'patched', patchState: facts.patchState };
  if (facts.shipped === null) return { kind: 'skip', reason: 'no-mod' };
  return { kind: 'inject', mod: facts.shipped };
}

/**
 * Whether a launch that did not get the mod wanted it: the plan injected it (and it could not be
 * written), or the package carries no usable mod to inject.
 */
export function claudeModSetupFailed(plan: ClaudeModPlan): boolean {
  return plan.kind === 'inject' || plan.reason === 'no-mod';
}

/**
 * `path` with every symlink resolved, as far as it exists: a folder that is gone (an inherited one
 * from a removed build) is still compared through its parent's real path, so `/var/...` and
 * `/private/var/...` on macOS name the same place.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

/** A plugin folder a clodex launcher put there: under this clodex home, or carrying a clodex build. */
export function isClodexModFolder(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const fromHome = relative(canonicalPath(getClaudeModHome(env)), canonicalPath(folder));
  if (fromHome !== '' && !fromHome.startsWith('..') && !isAbsolute(fromHome)) return true;
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(folder, '.claude-plugin', 'plugin.json'), 'utf8'));
    return typeof manifest === 'object' && manifest !== null && 'name' in manifest
      && typeof manifest.name === 'string' && /^clodex-[0-9a-f]{12}$/.test(manifest.name);
  } catch {
    return false;
  }
}

/**
 * Remove what an earlier clodex launcher passed down, so this launch decides for itself: a nested
 * wrapper started from Bash inside a bridged session, or any launch with the switch now off.
 * Decided from `inherited` (the launcher's own environment) and applied to `env` (the one being
 * built for Claude Code), where a value is removed only while it is still the inherited one.
 *
 * The window is clodex's only while `CLODEX_MOD_SEED` equals it: the launcher seeds both and the mod
 * moves both. Then both go. A caller's own window is kept.
 */
export function scrubInheritedModEnv(
  env: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = env,
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = { ...env };
  const drop = (name: string): void => {
    if (inherited[name] !== undefined && scrubbed[name] === inherited[name]) delete scrubbed[name];
  };
  drop(MOD_ID_ENV);
  drop(MOD_DATA_ENV);
  drop(MOD_LOADED_ENV);
  const seed = inherited[MOD_SEED_ENV];
  if (seed !== undefined && seed === inherited[WINDOW_ENV]) drop(WINDOW_ENV);
  drop(MOD_SEED_ENV);
  const dirs = inherited[PLUGIN_DIRS_ENV];
  if (dirs !== undefined && scrubbed[PLUGIN_DIRS_ENV] === dirs) {
    const kept = dirs.split(delimiter).map(entry => entry.trim())
      .filter(entry => entry !== '' && !isClodexModFolder(entry));
    if (kept.length === 0) delete scrubbed[PLUGIN_DIRS_ENV];
    else scrubbed[PLUGIN_DIRS_ENV] = kept.join(delimiter);
  }
  return scrubbed;
}

/**
 * What `argv` already carries before the first `--`: a `--plugin-dir` that loads `folder`, settings of
 * its own (a `--settings`, or `settings` among its `--initialize-fields`, which Claude Code refuses to
 * combine with `--settings`), and whether the launch loads user settings: not under `--restricted`, nor
 * when its `--setting-sources` (either spelling; the last one counts) leaves out `user`. Without
 * either option Claude Code loads them. The same walk sums `argvLength`: every argument, `--` and
 * what follows it included, quoted as Windows would, with a separating space each.
 */
function launchArgsCarry(
  argv: readonly string[],
  folder: string,
): { folder: boolean; settings: boolean; userSettings: boolean; argvLength: number } {
  const target = canonicalPath(folder);
  const carries = { folder: false, settings: false, userSettings: true, argvLength: 0 };
  let restricted = false;
  let options = true;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    carries.argvLength += 1 + quotedArgLength(arg);
    if (arg === '--') options = false;
    if (!options) continue;
    if (arg === '--settings' || arg.startsWith('--settings=')) carries.settings = true;
    const fields = arg === '--initialize-fields' ? argv[index + 1] : arg.startsWith('--initialize-fields=') ? arg.slice('--initialize-fields='.length) : undefined;
    if (fields !== undefined && fields.split(',').some(field => field.trim() === 'settings')) carries.settings = true;
    const sources = arg === '--setting-sources' ? argv[index + 1] : arg.startsWith('--setting-sources=') ? arg.slice('--setting-sources='.length) : undefined;
    if (sources !== undefined) carries.userSettings = sources.split(',').some(source => source.trim() === 'user');
    if (arg === '--restricted') restricted = true;
    const value = arg === '--plugin-dir' ? argv[index + 1] : arg.startsWith('--plugin-dir=') ? arg.slice('--plugin-dir='.length) : undefined;
    if (value !== undefined && canonicalPath(value) === target) carries.folder = true;
  }
  return restricted ? { ...carries, userSettings: false } : carries;
}

/**
 * Put `--plugin-dir <folder>` in front of `argv`, unless `argv` starts with a command word or an
 * entry flag, or already names the folder. Never appended: after `--` it would be prompt text, and
 * after a subcommand an unknown option.
 *
 * `settings` (a proxy-mode launch's `/model` picker rows, `claude-mod-picker.ts`) follows it as
 * `--settings <value>` where this adds the flag, and not where `argv` carries settings of the
 * caller's own (a `--settings`, or `settings` in `--initialize-fields`), passed through untouched. It is asked for only where this places it, and
 * told whether the launch loads user settings and how long the rest of its command line is, quoted as
 * Windows would; it may answer `undefined` for none.
 */
export function withPluginDirArg(
  argv: readonly string[],
  folder: string,
  settings?: (launch: PickerLaunch) => string | undefined,
): string[] {
  const first = argv[0];
  if (first !== undefined && (CLAUDE_ENTRY_FLAGS.has(first) || CLAUDE_COMMAND_WORDS.has(first))) return [...argv];
  const carries = launchArgsCarry(argv, folder);
  const plugin = carries.folder ? [] : ['--plugin-dir', folder];
  // Starts at 1: the space before the value itself.
  const argsLength = [...plugin, '--settings'].reduce((length, arg) => length + 1 + quotedArgLength(arg), 1) + carries.argvLength;
  // Only beside a `--plugin-dir` this adds: a launch that names the folder itself is the caller's.
  const value = settings === undefined || carries.settings || carries.folder
    ? undefined
    : settings({ userSettings: carries.userSettings, argsLength });
  return [
    ...plugin,
    ...(value === undefined ? [] : ['--settings', value]),
    ...argv,
  ];
}

/**
 * Whether the window is free for clodex to seed: unset, in any spelling. Windows environment names
 * are case-insensitive, and when a spawn env holds two spellings Node keeps the one that sorts
 * first, so an uppercase seed would beat a caller's lowercase value. As `claimGatewayHintHeaders`
 * (src/wrapper-env.ts).
 */
function windowIsUnset(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (env[WINDOW_ENV] !== undefined) return false;
  if (platform !== 'win32') return true;
  return !Object.keys(env).some(name => name.toUpperCase() === WINDOW_ENV && env[name] !== undefined);
}

/**
 * The environment of a launch that carries the mod: its folder appended to the plugin folders, its
 * build id, the bridge of the gateway serving this launch, and the window seed. The mod then moves
 * the seed with the main model, so it is claimed (marked with `CLODEX_MOD_SEED`) only where the
 * window is unset: a caller's own value, even one equal to the seed, is never marked, so neither
 * the mod nor a nested launch's scrub ever touches it.
 *
 * `launchSetWindow`: the window in `env` is the launch's own, written by clodex for its launch
 * model (an endpoint launch's `buildChildEnv`), so it is claimed when it equals the seed.
 */
export function withClaudeModEnv(
  env: NodeJS.ProcessEnv,
  injection: { folder: string; id: string; bridgePath?: string; seed?: number; launchSetWindow?: boolean },
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const folders = (next[PLUGIN_DIRS_ENV] ?? '').split(delimiter).filter(entry => entry.trim() !== '');
  const target = canonicalPath(injection.folder);
  if (!folders.some(entry => canonicalPath(entry.trim()) === target)) folders.push(injection.folder);
  next[PLUGIN_DIRS_ENV] = folders.join(delimiter);
  next[MOD_ID_ENV] = injection.id;
  if (injection.bridgePath !== undefined) next[MOD_DATA_ENV] = injection.bridgePath;
  if (injection.seed !== undefined) {
    const seed = String(injection.seed);
    const claimable = injection.launchSetWindow === true ? next[WINDOW_ENV] === seed : windowIsUnset(next, platform);
    if (claimable) {
      next[WINDOW_ENV] = seed;
      next[MOD_SEED_ENV] = seed;
    }
  }
  return next;
}
