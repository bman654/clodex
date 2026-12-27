// The `/model` picker rows a proxy-mode launch passes Claude Code: which bridge routes become rows,
// how the user's own `modelPicker` is carried in ahead of them, and when nothing is passed at all.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

const SOL: ModelPickerRow = { model: 'sol', label: 'GPT-6.2 Sol (OpenAI (ChatGPT))', description: 'sol · via clodex · 500K context' };
const LUNA: ModelPickerRow = { model: 'luna', label: 'GPT-6 Luna (OpenAI (ChatGPT))', description: 'luna · via clodex · 272K context' };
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
    expect(rows).toEqual([{ model: '__proto__', label: 'Proto (Custom)', description: '__proto__ · via clodex · 128K context' }]);
    expect(JSON.parse(JSON.stringify({ options: rows })).options[0].model).toBe('__proto__');
  });

  it('names a saved alias in its description, so two aliases of one model can be told apart', () => {
    const target = served('GPT-6.2 Sol (OpenAI (ChatGPT))', 500_000);
    expect(pickerRowsFromBridge(bridgeOf([['sol', target], ['sol62', target]])).map(row => row.description))
      .toEqual(['sol · via clodex · 500K context', 'sol62 · via clodex · 500K context']);
  });

  it('gives no row the behavesAs key', () => {
    for (const row of pickerRowsFromBridge(BRIDGE)) expect(Object.keys(row).sort()).toEqual(['description', 'label', 'model']);
  });
});

describe('readUserModelPicker', () => {
  it('reads settings.json in CLAUDE_CONFIG_DIR, else in ~/.claude, counting an empty CLAUDE_CONFIG_DIR as unset', () => {
    writeUserSettings({ modelPicker: { options: [{ model: 'from-config-dir' }] } });
    const homeClaude = join(root, 'home', '.claude');
    mkdirSync(homeClaude, { recursive: true });
    writeFileSync(join(homeClaude, 'settings.json'), JSON.stringify({ modelPicker: { options: [{ model: 'from-home' }] } }));
    const fromHome = { kind: 'picker', picker: { options: [{ model: 'from-home' }] } };
    expect(readUserModelPicker(env)).toEqual({ kind: 'picker', picker: { options: [{ model: 'from-config-dir' }] } });
    expect(readUserModelPicker({ HOME: join(root, 'home') })).toEqual(fromHome);
    expect(readUserModelPicker({ CLAUDE_CONFIG_DIR: '', HOME: join(root, 'home') })).toEqual(fromHome);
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

  it('leaves out a clodex row whose model the user already lists, keeping the user\'s row', () => {
    const theirs = { model: 'sol', label: 'My Sol', description: 'mine' };
    expect(mergeModelPicker([SOL, LUNA], { kind: 'picker', picker: { options: [theirs] } }))
      .toEqual({ options: [theirs, LUNA] });
  });

  it('compares ids exactly: a row in another case is another model, on either side', () => {
    const upperTheirs = { model: 'SOL', label: 'My Sol' };
    expect(mergeModelPicker([SOL], { kind: 'picker', picker: { options: [upperTheirs] } }))
      .toEqual({ options: [upperTheirs, SOL] });
    const upperOurs = { ...SOL, model: 'Sol' };
    expect(mergeModelPicker([upperOurs], { kind: 'picker', picker: { options: [{ model: 'sol' }] } }))
      .toEqual({ options: [{ model: 'sol' }, upperOurs] });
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
      modelPicker: { options: [{ model: 'mine' }, { model: 'Luna' }, SOL, LUNA, KIMI], replaceBuiltInOptions: true },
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
    expect(settingsOf(modelPickerSettings(BRIDGE, env, { userSettings: false }).value))
      .toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
    writeUserSettings('not json');
    expect(modelPickerSettings(BRIDGE, env, { userSettings: false }).note).toBeNull();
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
    expect(note).toBe(`/model picker: the rows came to ${quotedArgLength(passed)} characters quoted, over the ${MAX_PICKER_SETTINGS_LENGTH} clodex passes on a command line, so no clodex rows were added`);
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
    writeFileSync(join(configDir, 'settings.json'), '\uFEFF' + text, 'utf8');
    expect(settingsOf(modelPickerSettings(BRIDGE, env).value)).toEqual(merged);
    writeFileSync(join(configDir, 'settings.json'), Buffer.from('\uFEFF' + text, 'utf16le'));
    expect(settingsOf(modelPickerSettings(BRIDGE, env).value)).toEqual(merged);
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
    writeUserSettings({ modelPicker: { options: [{ model: 'sol' }, { model: 'luna' }, { model: 'clodex:opencode-go:kimi' }] } });
    expect(modelPickerSettings(BRIDGE, env)).toEqual({ value: undefined, note: null });
  });

  it('keeps the WebFetch setting when there are no new rows or the picker is too large', () => {
    const settings = proxyLaunchPickerArg(BRIDGE, env, undefined, true);
    const onlyDeny = { permissions: { deny: ['Agent(web-fetch)'] } };
    const launch = { userSettings: true };
    expect(settingsOf(proxyLaunchPickerArg(bridgeOf([]), env, undefined, true)(launch))).toEqual(onlyDeny);
    writeUserSettings({ modelPicker: { options: [SOL, LUNA, KIMI] } });
    expect(settingsOf(settings(launch))).toEqual(onlyDeny);
    writeUserSettings({ modelPicker: { options: [{ model: 'x'.repeat(MAX_PICKER_SETTINGS_LENGTH) }] } });
    expect(settingsOf(settings(launch))).toEqual(onlyDeny);
  });

  it('never lets a trace log that cannot be written stop the launch', () => {
    writeUserSettings('not json');
    const picker = proxyLaunchPickerArg(BRIDGE, env, () => { throw new Error('EACCES'); });
    expect(settingsOf(picker({ userSettings: true }))).toEqual({ modelPicker: { options: [SOL, LUNA, KIMI] } });
  });

  it('reads no user settings, nor any variable, when there are no rows to merge', () => {
    writeUserSettings('not json');
    const read: PropertyKey[] = [];
    const watched = new Proxy(env, { get: (target, name) => { read.push(name); return Reflect.get(target, name); } });
    expect(modelPickerSettings(bridgeOf([]), watched)).toEqual({ value: undefined, note: null });
    expect(read).toEqual([]);
  });
});
