// src/claude-mod-picker.ts — `/model` picker rows for the models a proxy-mode launch can route.
//
// `clodex patch` put a row for each saved alias in Claude Code's `/model` picker. On the releases
// the mod covers, a proxy-mode launch gives Claude Code rows for its aliases and favourites through
// Claude Code's own `modelPicker` setting instead: an inline `--settings` value beside `--plugin-dir`
// (`withPluginDirArg`). Endpoint switch-menu launches already get rows through Claude Code's gateway
// model discovery, and a patched binary does not load the mod, so neither gets these.
//
// Claude Code takes `modelPicker` whole from the highest of managed settings, `--settings` and user
// settings that defines it, with no merging across them. A `--settings` value would therefore hide
// the rows a user keeps in their own settings, so the user's rows are read (never written) and go
// first. A managed `modelPicker` still wins over both, as the admin who set it intends.
//
// The wrapper imports this, so it stays on node built-ins and small local modules.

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

/** What a launch tells the settings source: whether the session loads user settings at all. */
export interface PickerLaunch {
  userSettings: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * One row per route the gateway serves and advertises (saved aliases and favourites), in the
 * bridge's order. The label is the route's own (`GPT-6.2 Sol (OpenAI (ChatGPT))`, which already
 * names the provider). A saved alias opens the description, since it is the name the user types for
 * `--model` or an agent and the only thing that tells two aliases of one model apart; a favourite's
 * `clodex:<provider>:<model>` key adds nothing the label does not say. No `behavesAs`: it changes
 * more than the window, and the mod already moves the window to the route's when the model is
 * switched.
 */
export function pickerRowsFromBridge(bridge: BridgeRead): ModelPickerRow[] {
  const rows: ModelPickerRow[] = [];
  for (const [key, route] of bridge.routes) {
    if ('unavailable' in route || !route.advertise) continue;
    const context = `via clodex · ${formatContextWindow(route.window)} context`;
    rows.push({ model: key, label: route.label, description: key.startsWith('clodex:') ? context : `${key} · ${context}` });
  }
  return rows;
}

/**
 * The longest `--settings` value a launch passes, measured as Windows receives it
 * (`quotedArgLength`). A whole Windows command line is capped at 32,767 characters, and half of that
 * is left for the rest of the launch. A user's own picker past it is left to apply from their
 * settings alone.
 */
export const MAX_PICKER_SETTINGS_LENGTH = 16 * 1024;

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

/** The `modelPicker` in the user's own settings file, read without writing it. Never throws. */
export function readUserModelPicker(env: NodeJS.ProcessEnv): UserModelPicker {
  let path: string;
  try {
    path = join(getClaudeConfigDir(env), 'settings.json');
  } catch {
    // os.homedir() throws when the account has no home folder.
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
 * included) and its rows first, then each clodex row whose `model` none of the user's rows has.
 * Ids are compared exactly, as Claude Code 2.1.341 compares its own rows and as the gateway routes
 * them: a user row `SOL` is not clodex's `sol`. `undefined` when it would add no clodex row: then
 * the user's own settings already say everything it would.
 */
export function mergeModelPicker(
  rows: readonly ModelPickerRow[],
  user: UserModelPicker,
): Record<string, unknown> | undefined {
  const base = user.kind === 'picker' ? user.picker : undefined;
  const options: unknown[] = base === undefined ? [] : [...base.options];
  const seen = new Set<string>();
  for (const row of options) {
    if (isRecord(row) && typeof row['model'] === 'string') seen.add(row['model']);
  }
  let added = 0;
  for (const row of rows) {
    if (seen.has(row.model)) continue;
    options.push(row);
    added++;
  }
  return added === 0 ? undefined : { ...base, options };
}

/**
 * The inline `--settings` value for a proxy-mode launch whose gateway published `bridge`:
 * `{"modelPicker": …}`, or no value when the gateway advertises nothing or every row is already the
 * user's own. A launch that does not load user settings (`launch.userSettings`: `--setting-sources`
 * without `user`, or `--restricted`) does not have them carried in. A user settings file that cannot
 * be merged leaves clodex's rows to go alone; a value too large to pass
 * (`MAX_PICKER_SETTINGS_LENGTH`), or one that cannot be written as JSON, passes nothing, so the
 * user's own picker still applies. Each says why in a note for the trace log. Never throws.
 */
export function modelPickerSettings(
  bridge: BridgeRead | undefined,
  env: NodeJS.ProcessEnv,
  launch: PickerLaunch = { userSettings: true },
): ModelPickerSettings {
  if (bridge === undefined) return { value: undefined, note: null };
  const rows = pickerRowsFromBridge(bridge);
  if (rows.length === 0) return { value: undefined, note: null };
  const user: UserModelPicker = launch.userSettings ? readUserModelPicker(env) : { kind: 'none' };
  const picker = mergeModelPicker(rows, user);
  if (picker === undefined) return { value: undefined, note: null };
  let value: string;
  try {
    value = JSON.stringify({ modelPicker: picker });
  } catch {
    // JSON.parse accepts nesting deep enough that JSON.stringify overflows the stack on the way out.
    return { value: undefined, note: '/model picker: your own modelPicker could not be written out, so no clodex rows were added' };
  }
  const length = quotedArgLength(value);
  if (length > MAX_PICKER_SETTINGS_LENGTH) {
    return {
      value: undefined,
      note: `/model picker: the rows came to ${length} characters quoted, over the ${MAX_PICKER_SETTINGS_LENGTH} clodex passes on a command line, so no clodex rows were added`,
    };
  }
  return {
    value,
    note: user.kind === 'unusable'
      ? `/model picker: ${user.reason}, so clodex's rows were added without your own`
      : null,
  };
}
