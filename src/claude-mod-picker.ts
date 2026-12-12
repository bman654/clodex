// src/claude-mod-picker.ts — `/model` picker rows for the models a proxy-mode launch can route.
//
// `clodex patch` put a row for each saved alias and favourite in Claude Code's `/model` picker. On
// the releases the mod covers, a proxy-mode launch gives Claude Code the same rows through its own
// `modelPicker` setting instead: an inline `--settings` value beside `--plugin-dir`
// (`withPluginDirArg`). Endpoint switch-menu launches already get rows through Claude Code's gateway
// model discovery, and a patched binary does not load the mod, so neither gets these.
//
// Claude Code takes `modelPicker` whole from the highest of managed settings, `--settings` and user
// settings that defines it, with no merging across them. A `--settings` value would therefore hide
// the rows a user keeps in their own settings, so the user's rows are read (never written) and go
// first. A managed `modelPicker` still wins over both, as the admin who set it intends.
//
// The wrapper imports this, so it stays on node built-ins and small local modules.

import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { BridgeRead } from '../claude-mod/hooks/tag.js';
import { formatContextWindow } from './context-window.js';
import { inspectJson, MAX_SETTINGS_BYTES } from './managed-mod-policy.js';
import { getClaudeConfigDir } from './paths.js';

/** One `modelPicker.options` row, as Claude Code's settings schema spells it. */
export interface ModelPickerRow {
  /** The id Claude Code sends: the bridge key, which is what the gateway routes. */
  model: string;
  label: string;
  description: string;
}

/**
 * The user's own `modelPicker`, from their user settings file:
 *  - `none`: no file, or a file that sets no `modelPicker`;
 *  - `picker`: one with an `options` list, carried whole;
 *  - `unusable`: a file that cannot be read as JSON, or a `modelPicker` that has no `options` list,
 *    which Claude Code ignores too. `reason` says which, for the trace log.
 */
export type UserModelPicker =
  | { kind: 'none' }
  | { kind: 'picker'; picker: UserPicker }
  | { kind: 'unusable'; reason: string };

/** A user's `modelPicker` that Claude Code would apply: an object with an `options` list. */
export type UserPicker = Readonly<Record<string, unknown>> & { options: readonly unknown[] };

/**
 * The `--settings` value a launch passes, and a trace note when the user's rows could not be merged
 * or nothing could be passed.
 */
export interface ModelPickerSettings {
  value: string | undefined;
  note: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * One row per route the gateway serves and advertises (saved aliases and favourites), in the
 * bridge's order. The label is the route's own (`GPT-6.2 Sol (OpenAI (ChatGPT))`, which already
 * names the provider). No `behavesAs`: it changes more than the window, and the mod already moves
 * the window to the route's when the model is switched.
 */
export function pickerRowsFromBridge(bridge: BridgeRead): ModelPickerRow[] {
  const rows: ModelPickerRow[] = [];
  for (const [key, route] of bridge.routes) {
    if ('unavailable' in route || !route.advertise) continue;
    rows.push({ model: key, label: route.label, description: `via clodex · ${formatContextWindow(route.window)} context` });
  }
  return rows;
}

/**
 * The longest `--settings` argument a launch passes, measured as Windows receives it: Node quotes an
 * argument there by escaping each `"` and the backslashes before it (`quotedArgLength`), and a whole
 * command line is capped at 32,767 characters. Half of that is left for the rest of the launch. A
 * user's own picker past it is left to apply from their settings alone.
 */
export const MAX_PICKER_SETTINGS_LENGTH = 16 * 1024;

/** Windows' limit on a whole command line, in UTF-16 units, the terminating NUL included. */
const WINDOWS_COMMAND_LINE = 32_767;
/** Room kept on a Windows command line for the program path, its wrapping quotes included. */
const PROGRAM_PATH_ROOM = 1_024;

/**
 * What a launch tells the settings source: whether the session loads user settings, and the length,
 * quoted as Windows would and with a separating space each, of every other argument it passes, plus
 * the space before the value itself.
 */
export interface PickerLaunch {
  userSettings: boolean;
  argsLength: number;
}

/**
 * An upper bound on `value`'s length once quoted for a Windows command line: wrapped in quotes, each
 * `"` escaped, each backslash at most doubled. Elsewhere the argument passes as it is, so this only
 * over-counts.
 */
export function quotedArgLength(value: string): number {
  let extra = 2;
  for (const char of value) if (char === '"' || char === '\\') extra++;
  return value.length + extra;
}

/**
 * Claude Code's reading of a boolean variable: `1`, `true`, `yes` or `on`, in any case (as
 * `bash-env-file.ts` reads one; not imported from there, which imports `claude-mod-inject.ts`).
 */
function isTruthy(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** `env[name]`, and on Windows the same name in any case, as Claude Code's runtime reads it there. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name] !== undefined || platform !== 'win32') return env[name];
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name && env[candidate] !== undefined);
  return key === undefined ? undefined : env[key];
}

/**
 * The user settings file Claude Code reads: `settings.json` in its config folder, or
 * `cowork_settings.json` under a truthy `CLAUDE_CODE_USE_COWORK_PLUGINS`. An empty home variable counts
 * as unset, as Claude Code's runtime falls back to the account's home (on POSIX its passwd entry:
 * `os.homedir()` would read the empty `HOME` back). On Windows, names are matched
 * in any case and the home folder is `USERPROFILE` before `HOME`, as that runtime takes them there; a
 * spawn env built by spreading `process.env` keeps the user's spelling.
 */
export function userSettingsPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const file = isTruthy(envValue(env, 'CLAUDE_CODE_USE_COWORK_PLUGINS', platform)) ? 'cowork_settings.json' : 'settings.json';
  const configDir = envValue(env, 'CLAUDE_CONFIG_DIR', platform);
  if (configDir !== undefined) return join(getClaudeConfigDir({ CLAUDE_CONFIG_DIR: configDir }), file);
  // The home folder is looked up only when CLAUDE_CONFIG_DIR does not name the config folder.
  const nonEmpty = (value: string | undefined): string | undefined => (value === '' ? undefined : value);
  const home = platform === 'win32'
    ? nonEmpty(envValue(env, 'USERPROFILE', platform)) ?? nonEmpty(envValue(env, 'HOME', platform))
    : nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? nonEmpty(userInfo().homedir);
  return join(getClaudeConfigDir({ HOME: home }), file);
}

/** The `modelPicker` in the user's own settings file, read without writing it. Never throws. */
export function readUserModelPicker(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): UserModelPicker {
  let path: string;
  try {
    path = userSettingsPath(env, platform);
  } catch {
    return { kind: 'unusable', reason: 'could not find your Claude Code config folder' };
  }
  const inspection = inspectJson(path, MAX_SETTINGS_BYTES);
  if (inspection.kind === 'absent') return { kind: 'none' };
  if (inspection.kind === 'unreadable') return { kind: 'unusable', reason: `could not read ${path} as JSON` };
  const settings = inspection.value;
  if (!isRecord(settings)) return { kind: 'unusable', reason: `${path} does not hold a settings object` };
  if (!Object.hasOwn(settings, 'modelPicker')) return { kind: 'none' };
  const picker = settings['modelPicker'];
  if (!isRecord(picker) || !Array.isArray(picker['options'])) {
    return { kind: 'unusable', reason: `the modelPicker in ${path} has no options list` };
  }
  return { kind: 'picker', picker: picker as UserPicker };
}

/**
 * The `modelPicker` a launch passes: the user's own, every key kept (`replaceBuiltInOptions`
 * included) and its rows first, then each clodex row whose `model` none of the user's rows has,
 * compared without regard to case. clodex's own rows are all kept: two routes whose ids differ only
 * in case are two routes. `undefined` when it would add no clodex row: then the user's own settings
 * already say everything it would.
 */
export function mergeModelPicker(
  rows: readonly ModelPickerRow[],
  user: UserModelPicker,
): Record<string, unknown> | undefined {
  const base = user.kind === 'picker' ? user.picker : undefined;
  const options: unknown[] = base === undefined ? [] : [...base.options];
  const seen = new Set<string>();
  for (const row of options) {
    if (isRecord(row) && typeof row['model'] === 'string') seen.add(row['model'].toLowerCase());
  }
  let added = 0;
  for (const row of rows) {
    if (seen.has(row.model.toLowerCase())) continue;
    options.push(row);
    added++;
  }
  return added === 0 ? undefined : { ...base, options };
}

/**
 * The inline `--settings` value for a proxy-mode launch whose gateway published `bridge`:
 * `{"modelPicker": …}`, or no value when the gateway advertises nothing or every row is already the
 * user's own. User settings the session will not load are not carried in: `launch.userSettings` is
 * false for a launch whose argv leaves them out (`--setting-sources` without `user`, `--restricted`),
 * and a truthy `CLAUDE_CODE_RESTRICTED` does the same. A user
 * settings file that cannot be merged leaves clodex's rows to go alone, and a value too large to pass
 * (`MAX_PICKER_SETTINGS_LENGTH`, or on Windows the room the rest of the command line leaves) or one
 * that cannot be written as JSON passes nothing, so the user's
 * own picker still applies; each says why in a note for the trace log. Never throws.
 */
export function modelPickerSettings(
  bridge: BridgeRead | undefined,
  env: NodeJS.ProcessEnv,
  launch: PickerLaunch = { userSettings: true, argsLength: 0 },
  platform: NodeJS.Platform = process.platform,
): ModelPickerSettings {
  if (bridge === undefined) return { value: undefined, note: null };
  const rows = pickerRowsFromBridge(bridge);
  if (rows.length === 0) return { value: undefined, note: null };
  const loadsUser = launch.userSettings && !isTruthy(envValue(env, 'CLAUDE_CODE_RESTRICTED', platform));
  const user: UserModelPicker = loadsUser ? readUserModelPicker(env, platform) : { kind: 'none' };
  const picker = mergeModelPicker(rows, user);
  if (picker === undefined) return { value: undefined, note: null };
  let value: string;
  try {
    value = JSON.stringify({ modelPicker: picker });
  } catch {
    return { value: undefined, note: '/model picker: your own modelPicker could not be written out, so no clodex rows were added' };
  }
  const length = quotedArgLength(value);
  const room = platform === 'win32'
    ? Math.min(MAX_PICKER_SETTINGS_LENGTH, WINDOWS_COMMAND_LINE - 1 - PROGRAM_PATH_ROOM - launch.argsLength)
    : MAX_PICKER_SETTINGS_LENGTH;
  if (length > room) {
    return {
      value: undefined,
      note: `/model picker: the rows came to ${length} characters quoted, over the ${Math.max(room, 0)} there is room for, so no clodex rows were added`,
    };
  }
  return {
    value,
    note: user.kind === 'unusable'
      ? `/model picker: ${user.reason}, so clodex's rows were added without your own`
      : null,
  };
}
