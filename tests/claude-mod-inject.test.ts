// How a launcher hands clodex's Claude Code mod to Claude Code: where `--plugin-dir` may go, what an
// earlier launcher passed down that must go, and the environment a launch with the mod carries.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PickerLaunch, quotedArgLength } from '../src/claude-mod-picker.js';
import {
  CLAUDE_COMMAND_WORDS,
  CLAUDE_ENTRY_FLAGS,
  claudeModSwitchedOff,
  planClaudeMod,
  reachesClaudeModFloor,
  scrubInheritedModEnv,
  withClaudeModEnv,
  withPluginDirArg,
} from '../src/claude-mod-inject.js';
import firstWords from './fixtures/claude-argv-first-words.json' with { type: 'json' };

let root: string;
let folder: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-mod-inject-'));
  process.env.CLODEX_HOME = join(root, 'home');
  folder = join(root, 'home', 'claude-mod', 'abcdefabcdef');
  mkdirSync(folder, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const flagged = (argv: string[]) => withPluginDirArg(argv, folder)[0] === '--plugin-dir';

describe('the argv rule over the measured first words', () => {
  it('gives no flag to a first word that would become a prompt or fail with one in front', () => {
    for (const argv of [...firstWords.becomesPromptWithFlag, ...firstWords.failsWithFlag]) {
      expect(withPluginDirArg(argv, folder), argv.join(' ')).toEqual(argv);
    }
  });

  it('gives no flag to commands that run the same either way, or that were never executed', () => {
    for (const argv of [...firstWords.sameEitherWay, ...firstWords.notExecutedReadFromStrings]) {
      expect(withPluginDirArg(argv, folder), argv.join(' ')).toEqual(argv);
    }
  });

  it('puts the flag in front of every prompt-first and flag-first launch', () => {
    for (const argv of firstWords.prompts) {
      expect(withPluginDirArg(argv, folder), argv.join(' ')).toEqual(['--plugin-dir', folder, ...argv]);
    }
    expect(withPluginDirArg([], folder)).toEqual(['--plugin-dir', folder]);
  });

  it('knows every command `claude --help` lists on the measured releases', () => {
    for (const [version, words] of Object.entries(firstWords.helpCommandsByVersion)) {
      for (const word of words) expect(CLAUDE_COMMAND_WORDS.has(word), `${version} ${word}`).toBe(true);
    }
  });

  it('reads only argv[0]: a command word later in the line is prompt text', () => {
    expect(flagged(['-p', 'mcp'])).toBe(true);
    expect(flagged(['--', 'mcp'])).toBe(true);
    for (const flag of CLAUDE_ENTRY_FLAGS) expect(flagged([flag]), flag).toBe(false);
  });

  it('leaves an argv that already loads the folder before `--` unchanged, by real path', () => {
    const link = join(root, 'link');
    symlinkSync(folder, link);
    for (const argv of [
      ['--plugin-dir', folder, '-p', 'hi'],
      ['-p', 'hi', '--plugin-dir', link],
      [`--plugin-dir=${folder}`, '-p', 'hi'],
    ]) {
      expect(withPluginDirArg(argv, folder)).toEqual(argv);
    }
    expect(flagged(['-p', '--', '--plugin-dir', folder])).toBe(true);
    expect(flagged(['--plugin-dir', join(root, 'other'), '-p', 'hi'])).toBe(true);
  });
});

describe('the /model picker settings beside the flag', () => {
  const ROWS = '{"modelPicker":{"options":[{"model":"sol","label":"Sol","description":"via clodex"}]}}';
  /** A settings source that records whether it was asked. */
  const source = (...given: [string | undefined] | []) => {
    const value = given.length === 0 ? ROWS : given[0];
    const asked = { count: 0 };
    return { asked, settings: () => { asked.count++; return value; } };
  };

  it('follows the flag as one inline --settings value', () => {
    const { asked, settings } = source();
    expect(withPluginDirArg(['-p', 'hi'], folder, settings)).toEqual(['--plugin-dir', folder, '--settings', ROWS, '-p', 'hi']);
    expect(withPluginDirArg([], folder, source().settings)).toEqual(['--plugin-dir', folder, '--settings', ROWS]);
    expect(asked.count).toBe(1);
  });

  it('is never asked for, and never placed, where the flag is not: a command word or an entry flag', () => {
    const { asked, settings } = source();
    for (const argv of [...firstWords.becomesPromptWithFlag, ...firstWords.failsWithFlag, ...firstWords.sameEitherWay]) {
      expect(withPluginDirArg(argv, folder, settings), argv.join(' ')).toEqual(argv);
    }
    for (const flag of CLAUDE_ENTRY_FLAGS) expect(withPluginDirArg([flag], folder, settings), flag).toEqual([flag]);
    expect(asked.count).toBe(0);
  });

  it('leaves a launch that passes its own --settings, in either spelling, before `--`, to it', () => {
    const { asked, settings } = source();
    for (const argv of [
      ['--settings', '/my/settings.json', '-p', 'hi'],
      ['-p', 'hi', '--settings', '{"model":"opus"}'],
      ['--settings={"model":"opus"}', '-p', 'hi'],
    ]) {
      expect(withPluginDirArg(argv, folder, settings), argv.join(' ')).toEqual(['--plugin-dir', folder, ...argv]);
    }
    expect(asked.count).toBe(0);
    expect(withPluginDirArg(['-p', '--', '--settings', 'x'], folder, settings))
      .toEqual(['--plugin-dir', folder, '--settings', ROWS, '-p', '--', '--settings', 'x']);
  });

  it('is not placed, nor asked for, when the argv already loads the folder itself', () => {
    const { asked, settings } = source();
    expect(withPluginDirArg(['--plugin-dir', folder, '-p', 'hi'], folder, settings)).toEqual(['--plugin-dir', folder, '-p', 'hi']);
    expect(asked.count).toBe(0);
  });

  it('tells the source whether the launch loads user settings, from its last --setting-sources', () => {
    const seen: boolean[] = [];
    const settings = (launch: PickerLaunch) => { seen.push(launch.userSettings); return ROWS; };
    for (const argv of [
      ['-p', 'hi'],
      ['--setting-sources', 'user,project', '-p', 'hi'],
      ['--setting-sources=project,local', '-p', 'hi'],
      ['--setting-sources', '', '-p', 'hi'],
      ['--setting-sources', 'project', '--setting-sources', 'user', '-p', 'hi'],
      ['--setting-sources', 'user', '--setting-sources', 'project', '-p', 'hi'],
      ['--setting-sources', 'project, user', '-p', 'hi'],
      ['-p', 'hi', '--', '--setting-sources', 'project'],
      ['--restricted', '-p', 'hi'],
      ['--setting-sources', 'user', '--restricted', '-p', 'hi'],
      ['--restricted', '--setting-sources', 'user', '-p', 'hi'],
      ['-p', 'hi', '--', '--restricted'],
    ]) withPluginDirArg(argv, folder, settings);
    expect(seen).toEqual([true, true, false, false, true, false, true, true, false, false, false, true]);
  });

  it('places nothing beside settings an SDK host delivers through --initialize-fields', () => {
    const settings = vi.fn(() => ROWS);
    for (const argv of [
      ['--initialize-fields', 'settings', '-p'],
      ['--initialize-fields=disallowedTools, settings', '-p'],
    ]) expect(withPluginDirArg(argv, folder, settings)).toEqual(['--plugin-dir', folder, ...argv]);
    expect(settings).not.toHaveBeenCalled();
    for (const argv of [
      ['--initialize-fields', 'disallowedTools', '-p'],
      ['-p', '--', '--initialize-fields=settings'],
    ]) expect(withPluginDirArg(argv, folder, settings)).toEqual(['--plugin-dir', folder, '--settings', ROWS, ...argv]);
  });

  it('tells the source how long the rest of the command line is, quoted as Windows would', () => {
    const seen: number[] = [];
    const settings = (launch: PickerLaunch) => { seen.push(launch.argsLength); return ROWS; };
    withPluginDirArg(['-p', 'say "hi"'], folder, settings);
    withPluginDirArg(['-p', '--', 'a prompt after the separator'], folder, settings);
    const quoted = (args: string[]) => args.reduce((length, arg) => length + 1 + quotedArgLength(arg), 0);
    // Plus 1 for the space before the value itself.
    expect(seen).toEqual([
      quoted(['--plugin-dir', folder, '--settings', '-p', 'say "hi"']) + 1,
      quoted(['--plugin-dir', folder, '--settings', '-p', '--', 'a prompt after the separator']) + 1,
    ]);
    expect(quoted(['say "hi"'])).toBe(1 + 8 + 2 + 2);
  });

  it('places nothing when the source has no value', () => {
    expect(withPluginDirArg(['-p', 'hi'], folder, source(undefined).settings)).toEqual(['--plugin-dir', folder, '-p', 'hi']);
  });
});

describe('scrubbing what an earlier launcher passed down', () => {
  const userFolder = () => {
    const dir = join(root, 'user-plugin');
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('removes the mod variables and clodex folders, and keeps a user folder', () => {
    const user = userFolder();
    const env = {
      CLODEX_MOD_ID: 'old',
      CLODEX_MOD_DATA: '/old/bridge.json',
      CLODEX_MOD_LOADED: 'abcdefabcdef',
      CLAUDE_CODE_PLUGIN_DIRS: [folder, user].join(delimiter),
      KEEP: 'yes',
    };
    expect(scrubInheritedModEnv(env)).toEqual({ CLAUDE_CODE_PLUGIN_DIRS: user, KEEP: 'yes' });
  });

  it('recognises a clodex build elsewhere by its plugin name', () => {
    const elsewhere = join(root, 'other-home', 'mod');
    mkdirSync(join(elsewhere, '.claude-plugin'), { recursive: true });
    writeFileSync(join(elsewhere, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'clodex-0123456789ab' }));
    expect(scrubInheritedModEnv({ CLAUDE_CODE_PLUGIN_DIRS: elsewhere })).toEqual({});
  });

  it('removes a window clodex seeded, and keeps a caller\'s', () => {
    expect(scrubInheritedModEnv({ CLODEX_MOD_SEED: '272000', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '272000' })).toEqual({});
    expect(scrubInheritedModEnv({ CLODEX_MOD_SEED: '272000', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' }))
      .toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });
    expect(scrubInheritedModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' }))
      .toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });
  });

  it('removes an inherited roll call only while it is still the inherited value', () => {
    const inherited = { CLODEX_MOD_LOADED: 'abcdefabcdef' };
    expect(scrubInheritedModEnv({ CLODEX_MOD_LOADED: 'abcdefabcdef' }, inherited)).toEqual({});
    expect(scrubInheritedModEnv({ CLODEX_MOD_LOADED: 'set-by-this-launch' }, inherited))
      .toEqual({ CLODEX_MOD_LOADED: 'set-by-this-launch' });
  });

  it('never removes what this launch set over an inherited value', () => {
    const inherited = { CLODEX_MOD_SEED: '200000', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' };
    // An endpoint launch sets the window for its own model before the scrub runs.
    expect(scrubInheritedModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' }, inherited))
      .toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' });
    expect(scrubInheritedModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000', CLODEX_MOD_SEED: '200000' }, inherited))
      .toEqual({});
  });
});

describe('the environment of a launch with the mod', () => {
  it('appends the folder once, and sets the id, the bridge and the seed', () => {
    const env = withClaudeModEnv({ CLAUDE_CODE_PLUGIN_DIRS: '/user/plugin' }, {
      folder, id: 'abcdefabcdef', bridgePath: '/b.json', seed: 500000,
    });
    expect(env).toEqual({
      CLAUDE_CODE_PLUGIN_DIRS: ['/user/plugin', folder].join(delimiter),
      CLODEX_MOD_ID: 'abcdefabcdef',
      CLODEX_MOD_DATA: '/b.json',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
      CLODEX_MOD_SEED: '500000',
    });
    expect(withClaudeModEnv(env, { folder, id: 'abcdefabcdef' }).CLAUDE_CODE_PLUGIN_DIRS).toBe(env.CLAUDE_CODE_PLUGIN_DIRS);
  });

  it('seeds nothing over a caller\'s window, even one equal to its seed', () => {
    expect(withClaudeModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' }, { folder, id: 'x', seed: 500000 }))
      .not.toHaveProperty('CLODEX_MOD_SEED');
    const equal = withClaudeModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' }, { folder, id: 'x', seed: 500000 }, 'darwin');
    expect(equal).not.toHaveProperty('CLODEX_MOD_SEED');
    expect(equal.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('500000');
  });

  it('keeps a caller\'s window equal to the seed through a nested clodex launch', () => {
    const outer = withClaudeModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' }, { folder, id: 'x', seed: 500000 }, 'linux');
    expect(outer).not.toHaveProperty('CLODEX_MOD_LOADED');
    // The nested launcher inherits `outer` with the mod's roll call added in session, scrubs what
    // clodex passed down, and injects again.
    const session = { ...outer, CLODEX_MOD_LOADED: 'x' };
    const scrubbed = scrubInheritedModEnv(session, session);
    expect(scrubbed.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('500000');
    expect(scrubbed).not.toHaveProperty('CLODEX_MOD_LOADED');
    const nested = withClaudeModEnv(scrubbed, { folder, id: 'x', seed: 400000 }, 'linux');
    expect(nested.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('500000');
    expect(nested).not.toHaveProperty('CLODEX_MOD_SEED');
    expect(nested).not.toHaveProperty('CLODEX_MOD_LOADED');
  });

  it('claims the window only where it is unset, in every spelling on Windows', () => {
    expect(withClaudeModEnv({}, { folder, id: 'x', seed: 500000 }, 'win32'))
      .toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000', CLODEX_MOD_SEED: '500000' });
    for (const name of ['claude_code_max_context_tokens', 'Claude_Code_Max_Context_Tokens']) {
      const env = withClaudeModEnv({ [name]: '500000' }, { folder, id: 'x', seed: 500000 }, 'win32');
      expect(env, name).toEqual(expect.objectContaining({ [name]: '500000' }));
      expect(env, name).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(env, name).not.toHaveProperty('CLODEX_MOD_SEED');
    }
    // Elsewhere names are case-sensitive: another spelling is another variable.
    expect(withClaudeModEnv({ claude_code_max_context_tokens: '1' }, { folder, id: 'x', seed: 500000 }, 'linux'))
      .toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000', CLODEX_MOD_SEED: '500000' });
  });

  it('claims a window the launch itself set for its model when it equals the seed', () => {
    expect(withClaudeModEnv({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '262144' }, {
      folder, id: 'x', seed: 262144, launchSetWindow: true,
    })).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '262144', CLODEX_MOD_SEED: '262144' });
  });

  it('names no bridge and no seed when the launch has none', () => {
    const env = withClaudeModEnv({}, { folder, id: 'x' });
    expect(env).not.toHaveProperty('CLODEX_MOD_DATA');
    expect(env).not.toHaveProperty('CLODEX_MOD_SEED');
  });
});

describe('the decision', () => {
  const shipped = { id: 'abcdefabcdef', files: new Map() };

  it('holds the floor at 2.1.324 and gives an unknown version the mod', () => {
    expect(reachesClaudeModFloor('2.1.323')).toBe(false);
    expect(reachesClaudeModFloor('2.1.324')).toBe(true);
    expect(reachesClaudeModFloor('2.2.0')).toBe(true);
    expect(reachesClaudeModFloor('3.0.0')).toBe(true);
    expect(reachesClaudeModFloor('2.0.999')).toBe(false);
    expect(reachesClaudeModFloor(null)).toBe(true);
  });

  it('decides in order: switch, floor, patch, a shipped mod', () => {
    const facts = { switchedOff: false, version: '2.1.340', patchState: 'not-patched' as const, shipped };
    expect(planClaudeMod(facts)).toEqual({ kind: 'inject', mod: shipped });
    expect(planClaudeMod({ ...facts, switchedOff: true })).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.340' });
    expect(planClaudeMod({ ...facts, version: '2.1.323' })).toEqual({ kind: 'skip', reason: 'below-floor', version: '2.1.323' });
    expect(planClaudeMod({ ...facts, patchState: 'stale-config' })).toEqual({ kind: 'skip', reason: 'patched', patchState: 'stale-config' });
    expect(planClaudeMod({ ...facts, shipped: null })).toEqual({ kind: 'skip', reason: 'no-mod' });
  });

  it('reads the switch from the environment first, then config.json', () => {
    expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: 'off' }, undefined)).toBe(true);
    expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: 'OFF' }, 'on')).toBe(true);
    expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: 'on' }, 'off')).toBe(false);
    expect(claudeModSwitchedOff({}, 'off')).toBe(true);
    expect(claudeModSwitchedOff({}, undefined)).toBe(false);
  });

  it('reads 0, false, no and off as off, in any case and with spaces, from the variable and the setting', () => {
    for (const value of ['0', 'false', 'no', 'off', 'FALSE', 'No', ' Off ']) {
      expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: value }, undefined), `env ${value}`).toBe(true);
      expect(claudeModSwitchedOff({}, value), `config ${value}`).toBe(true);
    }
    expect(claudeModSwitchedOff({}, false)).toBe(true);
  });

  it('reads 1, true, yes and on as on, and the variable wins over the setting either way', () => {
    for (const value of ['1', 'true', 'yes', 'on', 'TRUE', 'Yes']) {
      expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: value }, 'off'), `env ${value}`).toBe(false);
      expect(claudeModSwitchedOff({}, value), `config ${value}`).toBe(false);
    }
    expect(claudeModSwitchedOff({}, true)).toBe(false);
    expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: '0' }, true)).toBe(true);
  });

  it('ignores a value that is neither, so the other source decides', () => {
    for (const value of ['', 'maybe', 'disabled', '2']) {
      expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: value }, 'off'), `env ${value}`).toBe(true);
      expect(claudeModSwitchedOff({ CLODEX_CLAUDE_MOD: value }, undefined), `env ${value}`).toBe(false);
      expect(claudeModSwitchedOff({}, value), `config ${value}`).toBe(false);
    }
    expect(claudeModSwitchedOff({}, 0)).toBe(false);
  });
});
