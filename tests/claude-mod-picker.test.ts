// The `/model` picker rows a proxy-mode launch passes Claude Code: which bridge routes become rows,
// how the user's own `modelPicker` is carried in ahead of them, and when nothing is passed at all.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeRead, BridgeRouteEntry } from '../claude-mod/hooks/tag.js';
import { proxyLaunchPickerArg } from '../src/claude-mod-launch.js';
import {
  MAX_PICKER_SETTINGS_LENGTH,
  mergeModelPicker,
  modelPickerSettings,
  quotedArgLength,
  pickerRowsFromBridge,
  readUserModelPicker,
  userSettingsPath,
  type ModelPickerRow,
} from '../src/claude-mod-picker.js';

let root: string;
let configDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-mod-picker-'));
  configDir = join(root, 'claude-config');
  mkdirSync(configDir, { recursive: true });
  env = { CLAUDE_CONFIG_DIR: configDir, HOME: join(root, 'home') };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function bridgeOf(routes: Array<[string, BridgeRouteEntry]>): BridgeRead {
  return { mode: 'proxy', lookup: 'route-id', port: 4242, pid: process.pid, baseWindow: 500_000, routes: new Map(routes) };
}

const served = (label: string, window: number, advertise = true): BridgeRouteEntry =>
  ({ label, window, advertise, identity: `id:${label}` });

/** A bridge as a proxy-mode gateway publishes it: two aliases, a favourite, a hidden alias target, a refusal. */
const BRIDGE = bridgeOf([
  ['sol', served('GPT-6.2 Sol (OpenAI (ChatGPT))', 500_000)],
  ['luna', served('GPT-6 Luna (OpenAI (ChatGPT))', 272_000)],
  ['clodex:openai-oauth:gpt-6.2-sol', served('GPT-6.2 Sol (OpenAI (ChatGPT))', 500_000, false)],
  ['clodex:opencode-go:kimi', served('Kimi K3 (OpenCode Go)', 1_050_000)],
  ['astra', { label: 'astra', unavailable: 'its route is unavailable in this launch' }],
]);

const SOL: ModelPickerRow = { model: 'sol', label: 'GPT-6.2 Sol (OpenAI (ChatGPT))', description: 'via clodex · 500K context' };
const LUNA: ModelPickerRow = { model: 'luna', label: 'GPT-6 Luna (OpenAI (ChatGPT))', description: 'via clodex · 272K context' };
const KIMI: ModelPickerRow = { model: 'clodex:opencode-go:kimi', label: 'Kimi K3 (OpenCode Go)', description: 'via clodex · 1.05M context' };

function writeUserSettings(value: unknown): string {
  const path = join(configDir, 'settings.json');
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return path;
}

const settingsOf = (value: string | undefined): unknown => (value === undefined ? undefined : JSON.parse(value));

describe('pickerRowsFromBridge', () => {
  it('gives one row per advertised route, in the bridge\'s order, and none for a hidden or refused key', () => {
    expect(pickerRowsFromBridge(BRIDGE)).toEqual([SOL, LUNA, KIMI]);
  });

  it('keys a row by the bridge key, `__proto__` included', () => {
    const rows = pickerRowsFromBridge(bridgeOf([['__proto__', served('Proto (Custom)', 128_000)]]));
    expect(rows).toEqual([{ model: '__proto__', label: 'Proto (Custom)', description: 'via clodex · 128K context' }]);
    expect(JSON.parse(JSON.stringify({ options: rows })).options[0].model).toBe('__proto__');
  });

  it('gives no row the behavesAs key', () => {
    for (const row of pickerRowsFromBridge(BRIDGE)) expect(Object.keys(row).sort()).toEqual(['description', 'label', 'model']);
  });
});

describe('readUserModelPicker', () => {
  it('reads settings.json in CLAUDE_CONFIG_DIR, else in ~/.claude', () => {
    expect(userSettingsPath(env)).toBe(join(configDir, 'settings.json'));
    expect(userSettingsPath({ HOME: join(root, 'home') })).toBe(join(root, 'home', '.claude', 'settings.json'));
  });

  it('finds CLAUDE_CONFIG_DIR in any case on Windows only, as Claude Code\'s runtime does there', () => {
    const lower = { claude_config_dir: configDir, HOME: join(root, 'home') };
    expect(userSettingsPath(lower, 'win32')).toBe(join(configDir, 'settings.json'));
    expect(userSettingsPath(lower, 'linux')).toBe(join(root, 'home', '.claude', 'settings.json'));
    expect(userSettingsPath({ ...lower, CLAUDE_CONFIG_DIR: join(root, 'exact') }, 'win32')).toBe(join(root, 'exact', 'settings.json'));
  });

  it('reads cowork_settings.json under a truthy CLAUDE_CODE_USE_COWORK_PLUGINS, as Claude Code does', () => {
    expect(userSettingsPath({ ...env, CLAUDE_CODE_USE_COWORK_PLUGINS: '1' })).toBe(join(configDir, 'cowork_settings.json'));
    expect(userSettingsPath({ ...env, CLAUDE_CODE_USE_COWORK_PLUGINS: '0' })).toBe(join(configDir, 'settings.json'));
    writeUserSettings({ modelPicker: { options: [{ model: 'from-settings' }] } });
    writeFileSync(join(configDir, 'cowork_settings.json'), JSON.stringify({ modelPicker: { options: [{ model: 'from-cowork' }] } }));
    expect(readUserModelPicker({ ...env, CLAUDE_CODE_USE_COWORK_PLUGINS: 'true' }))
      .toEqual({ kind: 'picker', picker: { options: [{ model: 'from-cowork' }] } });
  });

  it('counts an empty home variable as unset', () => {
    // As in a process whose own HOME is empty, where os.homedir() reads that empty value back.
    const own = process.env.HOME;
    process.env.HOME = '';
    try {
      expect(userSettingsPath({ HOME: '' }, 'linux')).toBe(join(userInfo().homedir, '.claude', 'settings.json'));
    } finally {
      if (own === undefined) delete process.env.HOME;
      else process.env.HOME = own;
    }
    expect(userSettingsPath({ USERPROFILE: '', HOME: join(root, 'posix-home') }, 'win32')).toBe(join(root, 'posix-home', '.claude', 'settings.json'));
    expect(userSettingsPath({ home: join(root, 'posix-home') }, 'win32')).toBe(join(root, 'posix-home', '.claude', 'settings.json'));
  });

  it('takes the Windows home folder from USERPROFILE before HOME, as Claude Code\'s runtime does there', () => {
    const homes = { HOME: join(root, 'posix-home'), userprofile: join(root, 'profile') };
    expect(userSettingsPath(homes, 'win32')).toBe(join(root, 'profile', '.claude', 'settings.json'));
    expect(userSettingsPath(homes, 'linux')).toBe(join(root, 'posix-home', '.claude', 'settings.json'));
    expect(userSettingsPath({ HOME: join(root, 'posix-home') }, 'win32')).toBe(join(root, 'posix-home', '.claude', 'settings.json'));
  });

  it('finds none without a file, or in a file that sets no modelPicker', () => {
    expect(readUserModelPicker(env)).toEqual({ kind: 'none' });
    writeUserSettings({ model: 'opus' });
    expect(readUserModelPicker(env)).toEqual({ kind: 'none' });
  });

  it('carries a modelPicker with an options list whole', () => {
    const picker = { options: [{ model: 'mine' }], replaceBuiltInOptions: true };
    writeUserSettings({ modelPicker: picker });
    expect(readUserModelPicker(env)).toEqual({ kind: 'picker', picker });
  });

  it('finds a file it cannot read as JSON, or a modelPicker with no options list, unusable', () => {
    const path = writeUserSettings('{ "modelPicker": ');
    expect(readUserModelPicker(env)).toEqual({ kind: 'unusable', reason: `could not read ${path} as JSON` });
    writeUserSettings({ modelPicker: { replaceBuiltInOptions: true } });
    expect(readUserModelPicker(env)).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('no options list') });
    writeUserSettings({ modelPicker: null });
    expect(readUserModelPicker(env).kind).toBe('unusable');
    writeUserSettings('[]');
    expect(readUserModelPicker(env).kind).toBe('unusable');
    mkdirSync(join(root, 'dir-config', 'settings.json'), { recursive: true });
    expect(readUserModelPicker({ CLAUDE_CONFIG_DIR: join(root, 'dir-config') }).kind).toBe('unusable');
  });

  it('never writes the file', () => {
    const path = writeUserSettings({ modelPicker: { options: [{ model: 'mine' }] } });
    const before = { text: readFileSync(path, 'utf8'), mtime: statSync(path).mtimeMs };
    readUserModelPicker(env);
    modelPickerSettings(BRIDGE, env);
    expect({ text: readFileSync(path, 'utf8'), mtime: statSync(path).mtimeMs }).toEqual(before);
  });
});

describe('mergeModelPicker', () => {
  it('passes clodex\'s rows alone when the user has no modelPicker, or one that cannot be merged', () => {
    expect(mergeModelPicker([SOL, LUNA], { kind: 'none' })).toEqual({ options: [SOL, LUNA] });
    expect(mergeModelPicker([SOL, LUNA], { kind: 'unusable', reason: 'x' })).toEqual({ options: [SOL, LUNA] });
  });

  it('puts the user\'s rows first and keeps every key of theirs, replaceBuiltInOptions included', () => {
    for (const replaceBuiltInOptions of [true, false]) {
      const picker = { options: [{ model: 'mine', label: 'Mine' }], replaceBuiltInOptions };
      expect(mergeModelPicker([SOL], { kind: 'picker', picker })).toEqual({
        options: [{ model: 'mine', label: 'Mine' }, SOL],
        replaceBuiltInOptions,
      });
    }
  });

  it('leaves out a clodex row whose model the user already lists, in any case, keeping the user\'s row', () => {
    const theirs = { model: 'SOL', label: 'My Sol', description: 'mine' };
    expect(mergeModelPicker([SOL, LUNA], { kind: 'picker', picker: { options: [theirs] } }))
      .toEqual({ options: [theirs, LUNA] });
  });

  it('carries a user row it cannot read as it is, and compares only rows with a model', () => {
    const odd = [{ label: 'no model' }, 'not a row', { model: 7 }];
    expect(mergeModelPicker([SOL], { kind: 'picker', picker: { options: odd } })).toEqual({ options: [...odd, SOL] });
  });

  it('adds nothing, and so passes nothing, when every clodex row is already the user\'s', () => {
    expect(mergeModelPicker([SOL], { kind: 'picker', picker: { options: [{ model: 'sol' }] } })).toBeUndefined();
    expect(mergeModelPicker([], { kind: 'none' })).toBeUndefined();
  });

  it('keeps clodex rows whose models differ only in case: they are two routes', () => {
    const upper = { ...SOL, model: 'Sol' };
    expect(mergeModelPicker([SOL, upper], { kind: 'none' })).toEqual({ options: [SOL, upper] });
  });
});

describe('modelPickerSettings', () => {
  it('is an inline settings value holding only modelPicker', () => {
    const { value, note } = modelPickerSettings(BRIDGE, env);
    expect(settingsOf(value)).toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
    expect(note).toBeNull();
  });

  it('merges the user\'s own picker from their settings file', () => {
    writeUserSettings({ model: 'opus', modelPicker: { options: [{ model: 'mine' }, { model: 'Luna' }], replaceBuiltInOptions: true } });
    expect(settingsOf(modelPickerSettings(BRIDGE, env).value)).toEqual({
      modelPicker: { options: [{ model: 'mine' }, { model: 'Luna' }, SOL, KIMI], replaceBuiltInOptions: true },
    });
  });

  it('passes clodex\'s rows with a note when the user\'s file cannot be merged', () => {
    const path = writeUserSettings('not json');
    const { value, note } = modelPickerSettings(BRIDGE, env);
    expect(settingsOf(value)).toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
    expect(note).toBe(`/model picker: could not read ${path} as JSON, so clodex's rows were added without your own`);
  });

  it('passes nothing without a live bridge, or when the gateway advertises nothing', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'mine' }] } });
    expect(modelPickerSettings(undefined, env)).toEqual({ value: undefined, note: null });
    const hidden = bridgeOf([['clodex:openai-oauth:gpt-6.2-sol', served('GPT-6.2 Sol', 500_000, false)]]);
    expect(modelPickerSettings(hidden, env)).toEqual({ value: undefined, note: null });
  });

  it('leaves the user\'s picker out of a launch that does not load user settings', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'mine' }], replaceBuiltInOptions: true } });
    expect(settingsOf(modelPickerSettings(BRIDGE, env, { userSettings: false, argsLength: 0 }).value))
      .toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
    writeUserSettings('not json');
    expect(modelPickerSettings(BRIDGE, env, { userSettings: false, argsLength: 0 }).note).toBeNull();
  });

  it('measures an argument as Windows quotes it: each quote and backslash escaped, plus the wrapping quotes', () => {
    expect(quotedArgLength('abc')).toBe(5);
    expect(quotedArgLength('{"a":"b\\\\c"}')).toBe(12 + 2 + 4 + 2);
  });

  it('passes nothing, with a note, when the quoted rows would be too long for a command line', () => {
    // Labels full of quotes: within the cap as raw JSON, over it once each escaped quote is escaped again.
    const label = '"'.repeat(60);
    const rows = Array.from({ length: 70 }, (_, index) => ({ model: `mine-${index}`, label }));
    writeUserSettings({ modelPicker: { options: rows } });
    const passed = JSON.stringify({ modelPicker: { options: [...rows, SOL, LUNA, KIMI] } });
    expect(passed.length).toBeLessThanOrEqual(MAX_PICKER_SETTINGS_LENGTH);
    expect(quotedArgLength(passed)).toBeGreaterThan(MAX_PICKER_SETTINGS_LENGTH);
    const { value, note } = modelPickerSettings(BRIDGE, env);
    expect(value).toBeUndefined();
    expect(note).toBe(`/model picker: the rows came to ${quotedArgLength(passed)} characters quoted, over the ${MAX_PICKER_SETTINGS_LENGTH} there is room for, so no clodex rows were added`);
  });

  it('on Windows, passes nothing when the rest of the command line leaves too little room', () => {
    const value = modelPickerSettings(BRIDGE, env).value!;
    const fits = 32_767 - 1 - 1_024 - quotedArgLength(value);
    expect(modelPickerSettings(BRIDGE, env, { userSettings: true, argsLength: fits }, 'win32').value).toBe(value);
    const over = modelPickerSettings(BRIDGE, env, { userSettings: true, argsLength: fits + 1 }, 'win32');
    expect(over.value).toBeUndefined();
    expect(over.note).toBe(`/model picker: the rows came to ${quotedArgLength(value)} characters quoted, over the ${quotedArgLength(value) - 1} there is room for, so no clodex rows were added`);
    expect(modelPickerSettings(BRIDGE, env, { userSettings: true, argsLength: 40_000 }, 'linux').value).toBe(value);
    expect(modelPickerSettings(BRIDGE, env, { userSettings: true, argsLength: 40_000 }, 'win32').note)
      .toBe(`/model picker: the rows came to ${quotedArgLength(value)} characters quoted, over the 0 there is room for, so no clodex rows were added`);
  });

  it('keeps the 16 KiB cap on Windows when the command line has room to spare', () => {
    const rows = Array.from({ length: 70 }, (_, index) => ({ model: `mine-${index}`, label: '"'.repeat(60) }));
    writeUserSettings({ modelPicker: { options: rows } });
    const { value, note } = modelPickerSettings(BRIDGE, env, { userSettings: true, argsLength: 0 }, 'win32');
    expect(value).toBeUndefined();
    expect(note).toMatch(new RegExp(`over the ${MAX_PICKER_SETTINGS_LENGTH} there is room for`));
  });

  it('passes rows that fit once quoted', () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ model: `mine-${index}`, label: '"'.repeat(60) }));
    writeUserSettings({ modelPicker: { options: rows } });
    const { value } = modelPickerSettings(BRIDGE, env);
    expect(quotedArgLength(value!)).toBeLessThanOrEqual(MAX_PICKER_SETTINGS_LENGTH);
    expect(settingsOf(value)).toEqual({ modelPicker: { options: [...rows, SOL, LUNA, KIMI] } });
  });

  it('reads a user file with a UTF-8 BOM, or in UTF-16 LE, as Claude Code 2.1.341 does', () => {
    const merged = { modelPicker: { options: [{ model: 'mine' }, SOL, LUNA, KIMI] } };
    const text = JSON.stringify({ modelPicker: { options: [{ model: 'mine' }] } });
    writeFileSync(userSettingsPath(env), '\uFEFF' + text, 'utf8');
    expect(settingsOf(modelPickerSettings(BRIDGE, env).value)).toEqual(merged);
    writeFileSync(userSettingsPath(env), Buffer.from('\uFEFF' + text, 'utf16le'));
    expect(settingsOf(modelPickerSettings(BRIDGE, env).value)).toEqual(merged);
  });

  it('finds the user\'s file through a Windows-cased CLAUDE_CONFIG_DIR when merging', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'mine' }] } });
    const lower = { claude_config_dir: configDir, HOME: join(root, 'elsewhere') };
    expect(settingsOf(modelPickerSettings(BRIDGE, lower, undefined, 'win32').value))
      .toEqual({ modelPicker: { options: [{ model: 'mine' }, SOL, LUNA, KIMI] } });
  });

  it('leaves the user\'s picker out under a truthy CLAUDE_CODE_RESTRICTED, in any case of the name on Windows', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'mine' }] } });
    const clodexOnly = { modelPicker: { options: [SOL, LUNA, KIMI] } };
    const merged = { modelPicker: { options: [{ model: 'mine' }, SOL, LUNA, KIMI] } };
    for (const on of ['True', 'yes', ' ON ']) {
      expect(settingsOf(modelPickerSettings(BRIDGE, { ...env, CLAUDE_CODE_RESTRICTED: on }).value)).toEqual(clodexOnly);
    }
    for (const off of ['enabled', '2', 'false']) {
      expect(settingsOf(modelPickerSettings(BRIDGE, { ...env, CLAUDE_CODE_RESTRICTED: off }).value)).toEqual(merged);
    }
    expect(settingsOf(modelPickerSettings(BRIDGE, { ...env, CLAUDE_CODE_RESTRICTED: '0' }).value)).toEqual(merged);
    const lower = { ...env, claude_code_restricted: '1' };
    expect(settingsOf(modelPickerSettings(BRIDGE, lower, undefined, 'win32').value)).toEqual(clodexOnly);
    expect(settingsOf(modelPickerSettings(BRIDGE, lower, undefined, 'linux').value)).toEqual(merged);
  });

  it('passes nothing, with a note, when the user\'s picker cannot be written back out', () => {
    let nested = '0';
    for (let depth = 0; depth < 20_000; depth++) nested = `[${nested}]`;
    writeUserSettings(`{"modelPicker":{"options":[{"model":"mine"}],"deep":${nested}}}`);
    expect(modelPickerSettings(BRIDGE, env)).toEqual({
      value: undefined,
      note: '/model picker: your own modelPicker could not be written out, so no clodex rows were added',
    });
  });

  it('passes no value, and says nothing, when the user already lists every clodex row', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'SOL' }, { model: 'luna' }, { model: 'CLODEX:opencode-go:KIMI' }] } });
    expect(modelPickerSettings(BRIDGE, env)).toEqual({ value: undefined, note: null });
  });

  it('never lets a trace log that cannot be written stop the launch', () => {
    writeUserSettings('not json');
    const picker = proxyLaunchPickerArg(BRIDGE, env, () => { throw new Error('EACCES'); });
    expect(settingsOf(picker({ userSettings: true, argsLength: 0 }))).toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
  });

  it('reads no user settings, nor any variable, when there are no rows to merge', () => {
    writeUserSettings('not json');
    const read: PropertyKey[] = [];
    const watched = new Proxy(env, { get: (target, name) => { read.push(name); return Reflect.get(target, name); } });
    expect(modelPickerSettings(bridgeOf([]), watched)).toEqual({ value: undefined, note: null });
    expect(read).toEqual([]);
  });

  it('never looks up the home folder when CLAUDE_CONFIG_DIR names the config folder', () => {
    const read: PropertyKey[] = [];
    const watched = new Proxy({ CLAUDE_CONFIG_DIR: configDir }, { get: (target, name) => { read.push(name); return Reflect.get(target, name); } });
    expect(userSettingsPath(watched, 'linux')).toBe(join(configDir, 'settings.json'));
    expect(read).not.toContain('HOME');
    expect(read).not.toContain('USERPROFILE');
  });
});
