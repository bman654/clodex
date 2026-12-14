// How `clodex claude` and the `clodex-claude` wrapper start Claude Code on Windows.
//
// Everything here runs on every platform. The resolver reads real npm launcher text from disk, and
// the two call sites are driven with `process.platform` reporting win32 and `spawn` intercepted, so
// a call site that goes back to a shell string fails here and not only on the Windows CI job. What
// these tests cannot show is how Node and cmd.exe treat the arguments on a real Windows host; that
// is tests/claude-launch.windows.test.ts.

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';
import { buildClaudeMod } from '../scripts/build-claude-mod.mjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forwardsInterruptToChild,
  planClaudeSpawn,
  resolveNativeClaudeExecutable,
} from '../src/claude-spawn.js';
import {
  LEGACY_LAUNCHERS,
  NATIVE_LAUNCHERS,
  V9_LEGACY_LAUNCHERS,
  V9_NATIVE_LAUNCHERS,
} from './helpers/npm-launchers.js';

const spawned = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[]; shell: unknown }>,
  kills: [] as unknown[],
  failWith: null as Error | null,
  throwWith: null as Error | null,
}));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (file: string, args: string[], options: { shell?: unknown }) => {
      spawned.calls.push({ file, args: [...args], shell: options.shell });
      if (spawned.throwWith) throw spawned.throwWith;
      const child = new EventEmitter() as EventEmitter & { kill: (signal?: unknown) => boolean };
      child.kill = (signal?: unknown) => {
        spawned.kills.push(signal);
        return true;
      };
      const failure = spawned.failWith;
      setImmediate(() => (failure ? child.emit('error', failure) : child.emit('exit', 0, null)));
      return child;
    },
  };
});

const { launchClaude } = await import('../src/launch.js');
const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Arguments that a cmd.exe command line would corrupt; they must reach Claude Code unchanged. */
const HOSTILE_ARGS = [
  '--settings',
  '{"env":{"A":"b c"},"q":"say \\"hi\\""}',
  'quoted "words" here',
  '',
  'C:\\path with space\\',
  '%CLODEX_ARGV_MARK%',
  'a&b|c<d>e^f',
];

let root: string;

/** An npm global prefix: the three launchers plus the native binary they start. */
function npmPrefix(name: string, launchers: { sh: string; cmd: string; ps1: string }): string {
  const prefix = join(root, name);
  mkdirSync(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
  writeFileSync(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), 'MZ');
  writeFileSync(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), '');
  writeFileSync(join(prefix, 'claude'), launchers.sh);
  writeFileSync(join(prefix, 'claude.cmd'), launchers.cmd);
  writeFileSync(join(prefix, 'claude.ps1'), launchers.ps1);
  return prefix;
}

function installedExe(prefix: string): string {
  return join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
}

/** A batch launcher naming its program through a variable — readable by cmd.exe, not by clodex. */
function unfollowableCmd(): string {
  const dir = join(root, 'odd-launcher');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'claude.cmd');
  writeFileSync(path, '@echo off\r\n"%FAKE_CLAUDE_EXE%" %*\r\n');
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-claude-spawn-'));
  spawned.calls.length = 0;
  spawned.kills.length = 0;
  spawned.failWith = null;
  spawned.throwWith = null;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveNativeClaudeExecutable', () => {
  it('returns a native path as given, in any case, without reading it', () => {
    expect(resolveNativeClaudeExecutable('C:\\Program Files\\Claude\\claude.exe'))
      .toBe('C:\\Program Files\\Claude\\claude.exe');
    expect(resolveNativeClaudeExecutable('C:\\Tools\\CLAUDE.EXE')).toBe('C:\\Tools\\CLAUDE.EXE');
  });

  it('follows npm\'s .cmd launcher for a native bin to the .exe it starts (cmd-shim 8 and 9)', () => {
    for (const [name, launchers] of [['npm prefix', NATIVE_LAUNCHERS], ['npm 12', V9_NATIVE_LAUNCHERS]] as const) {
      const prefix = npmPrefix(name, launchers);
      expect(resolveNativeClaudeExecutable(join(prefix, 'claude.cmd'))).toBe(installedExe(prefix));
      writeFileSync(join(prefix, 'Upper.CMD'), launchers.cmd);
      expect(resolveNativeClaudeExecutable(join(prefix, 'Upper.CMD'))).toBe(installedExe(prefix));
    }
  });

  it('leaves a bare launcher name to cmd.exe, even when the working directory holds npm\'s launcher', () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(prefix);
    try {
      expect(resolve('claude.cmd')).toBe(join(prefix, 'claude.cmd'));
      expect(resolveNativeClaudeExecutable('claude.cmd')).toBeNull();
      expect(planClaudeSpawn('win32', 'claude.cmd', true)).toEqual({ file: 'claude.cmd', shell: true });
    } finally {
      cwd.mockRestore();
    }
  });

  it('follows a drive-relative launcher name, which names a directory', () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    // POSIX resolves `C:claude.cmd` as a file name in the working directory, which stands in for
    // Windows resolving it against drive C's current directory.
    writeFileSync(join(prefix, 'C:claude.cmd'), readFileSync(join(prefix, 'claude.cmd'), 'utf8'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(prefix);
    try {
      expect(resolveNativeClaudeExecutable('C:claude.cmd')).toBe(installedExe(prefix));
    } finally {
      cwd.mockRestore();
    }
  });

  it('reads a symlinked launcher where it was invoked, as cmd.exe\'s %~dp0 does', () => {
    const linked = npmPrefix('linked', NATIVE_LAUNCHERS);
    const real = npmPrefix('real', NATIVE_LAUNCHERS);
    rmSync(join(linked, 'claude.cmd'));
    symlinkSync(join(real, 'claude.cmd'), join(linked, 'claude.cmd'));
    expect(resolveNativeClaudeExecutable(join(linked, 'claude.cmd'))).toBe(installedExe(linked));
  });

  it('starts the .exe the launcher names by that name, even when it links elsewhere', () => {
    const prefix = npmPrefix('linked exe', NATIVE_LAUNCHERS);
    const bin = dirname(installedExe(prefix));
    writeFileSync(join(bin, 'claude-native'), 'MZ');
    rmSync(installedExe(prefix));
    symlinkSync(join(bin, 'claude-native'), installedExe(prefix));
    expect(resolveNativeClaudeExecutable(join(prefix, 'claude.cmd'))).toBe(installedExe(prefix));
  });

  it('runs a hand-written .cmd as written even when it contains npm\'s forwarding line', () => {
    const prefix = npmPrefix('custom', NATIVE_LAUNCHERS);
    const forward = '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*';
    const edits: Array<[string, string]> = [
      ['an early exit with a code', NATIVE_LAUNCHERS.cmd.replace(forward, `exit /b 27\r\n${forward}`)],
      ['a bare early exit', NATIVE_LAUNCHERS.cmd.replace(forward, `EXIT /b\r\n${forward}`)],
      ['a variable', NATIVE_LAUNCHERS.cmd.replace(forward, `set CLAUDE_CONFIG_DIR=D:\\claude\r\n${forward}`)],
      ['a call', NATIVE_LAUNCHERS.cmd.replace(forward, `call setup.cmd\r\n${forward}`)],
      ['a second forward', `${NATIVE_LAUNCHERS.cmd}${forward}\r\n`],
      ['reordered lines', NATIVE_LAUNCHERS.cmd.replace('GOTO start\r\n', '').replace(':start\r\n', ':start\r\nGOTO start\r\n')],
      ['no preamble', `${forward}\r\n`],
      ['a forward through %~dp0', NATIVE_LAUNCHERS.cmd.replace('%dp0%', '%~dp0')],
      ['a trailing space cmd.exe keeps in an assignment', NATIVE_LAUNCHERS.cmd.replace('SET dp0=%~dp0', 'SET dp0=%~dp0 ')],
      ['echo left on', NATIVE_LAUNCHERS.cmd.replace('@ECHO off', '@ECHO on')],
    ];
    for (const [label, text] of edits) {
      expect(text, label).not.toBe(NATIVE_LAUNCHERS.cmd);
      writeFileSync(join(prefix, 'claude.cmd'), text);
      expect(resolveNativeClaudeExecutable(join(prefix, 'claude.cmd')), label).toBeNull();
    }
  });

  it('does not follow npm\'s .ps1 or extensionless shims', () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    expect(resolveNativeClaudeExecutable(join(prefix, 'claude.ps1'))).toBeNull();
    expect(resolveNativeClaudeExecutable(join(prefix, 'claude'))).toBeNull();
  });

  it('declines a legacy cli.js launcher, which hands the script to a Node of its own choosing', () => {
    for (const [name, launchers] of [['legacy', LEGACY_LAUNCHERS], ['legacy 12', V9_LEGACY_LAUNCHERS]] as const) {
      const prefix = npmPrefix(name, launchers);
      expect(resolveNativeClaudeExecutable(join(prefix, 'claude.cmd'))).toBeNull();
    }
  });

  it('declines a launcher it cannot read, one whose program is missing, and a missing file', () => {
    expect(resolveNativeClaudeExecutable(unfollowableCmd())).toBeNull();
    const prefix = npmPrefix('dangling', NATIVE_LAUNCHERS);
    rmSync(join(prefix, 'node_modules'), { recursive: true });
    expect(resolveNativeClaudeExecutable(join(prefix, 'claude.cmd'))).toBeNull();
    expect(resolveNativeClaudeExecutable(join(root, 'absent.cmd'))).toBeNull();
  });

  it('declines a batch file that is not an npm launcher', () => {
    const script = join(root, 'claude.bat');
    writeFileSync(script, '@echo off\r\nclaude-real %*\r\n');
    expect(resolveNativeClaudeExecutable(script)).toBeNull();
  });
});

describe('planClaudeSpawn', () => {
  it('spawns a resolved native executable on Windows without a shell', () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    expect(planClaudeSpawn('win32', join(prefix, 'claude.cmd'), true))
      .toEqual({ file: installedExe(prefix), shell: false });
    expect(planClaudeSpawn('win32', 'C:\\x y\\claude.exe', true))
      .toEqual({ file: 'C:\\x y\\claude.exe', shell: false });
  });

  it('keeps the caller\'s spawn for an unresolvable Windows target', () => {
    const launcher = unfollowableCmd();
    expect(planClaudeSpawn('win32', launcher, true)).toEqual({ file: launcher, shell: true });
    expect(planClaudeSpawn('win32', launcher, false)).toEqual({ file: launcher, shell: false });
  });

  it('leaves other platforms alone: no resolution and no shell', () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    for (const platform of ['darwin', 'linux'] as const) {
      expect(planClaudeSpawn(platform, join(prefix, 'claude.cmd'), true))
        .toEqual({ file: join(prefix, 'claude.cmd'), shell: false });
    }
  });
});

/** Run `body` with `process.platform` reporting win32. */
async function asWindows<T>(body: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('launchClaude on Windows', () => {
  let previousClaudePath: string | undefined;

  beforeEach(() => {
    previousClaudePath = process.env.CLODEX_CLAUDE_PATH;
  });

  afterEach(() => {
    if (previousClaudePath === undefined) delete process.env.CLODEX_CLAUDE_PATH;
    else process.env.CLODEX_CLAUDE_PATH = previousClaudePath;
  });

  it('starts the .exe behind an npm launcher directly, with every argument intact', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    process.env.CLODEX_CLAUDE_PATH = join(prefix, 'claude.cmd');
    const code = await asWindows(() => launchClaude({}, 'sol', HOSTILE_ARGS));
    expect(code).toBe(0);
    expect(spawned.calls).toEqual([
      { file: installedExe(prefix), args: ['--model', 'sol', ...HOSTILE_ARGS], shell: false },
    ]);
  });

  it('keeps the shell for a launcher it cannot follow', async () => {
    const launcher = unfollowableCmd();
    process.env.CLODEX_CLAUDE_PATH = launcher;
    await asWindows(() => launchClaude({}, undefined, ['-p', 'hi']));
    expect(spawned.calls).toEqual([{ file: launcher, args: ['-p', 'hi'], shell: true }]);
  });

  it('puts clodex\'s mod folder in front of a direct spawn, path with spaces and all', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    process.env.CLODEX_CLAUDE_PATH = join(prefix, 'claude.cmd');
    const folder = join(root, 'clodex home', 'claude-mod', 'abcdefabcdef');
    await asWindows(() => launchClaude({}, 'sol', ['-p', 'hi'], { modFolder: folder }));
    expect(spawned.calls).toEqual([
      { file: installedExe(prefix), args: ['--plugin-dir', folder, '--model', 'sol', '-p', 'hi'], shell: false },
    ]);
  });

  it('adds no argument of clodex\'s to a spawn through cmd.exe', async () => {
    const launcher = unfollowableCmd();
    process.env.CLODEX_CLAUDE_PATH = launcher;
    await asWindows(() => launchClaude({}, undefined, ['-p', 'hi'], { modFolder: join(root, 'clodex home', 'mod') }));
    expect(spawned.calls).toEqual([{ file: launcher, args: ['-p', 'hi'], shell: true }]);
  });

  // The /model picker rows a proxy-mode launch passes as one inline `--settings` JSON value.
  const PICKER = '{"modelPicker":{"options":[{"model":"sol","label":"GPT-6.2 Sol (OpenAI (ChatGPT))","description":"via clodex · 500K context"}]}}';

  it('passes the picker settings after the mod folder as one argument, quotes and spaces intact', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    process.env.CLODEX_CLAUDE_PATH = join(prefix, 'claude.cmd');
    const folder = join(root, 'clodex home', 'claude-mod', 'abcdefabcdef');
    await asWindows(() => launchClaude({}, undefined, ['-p', 'hi'], { modFolder: folder, settings: () => PICKER }));
    expect(spawned.calls).toEqual([
      { file: installedExe(prefix), args: ['--plugin-dir', folder, '--settings', PICKER, '-p', 'hi'], shell: false },
    ]);
  });

  it('never asks for the picker settings for a spawn through cmd.exe', async () => {
    const launcher = unfollowableCmd();
    process.env.CLODEX_CLAUDE_PATH = launcher;
    let asked = false;
    await asWindows(() => launchClaude({}, undefined, ['-p', 'hi'], {
      modFolder: join(root, 'clodex home', 'mod'),
      settings: () => { asked = true; return PICKER; },
    }));
    expect(spawned.calls).toEqual([{ file: launcher, args: ['-p', 'hi'], shell: true }]);
    expect(asked).toBe(false);
  });

  /** Start a launch, deliver two Ctrl+Cs through the listener it installed, and let it exit. */
  async function interruptTwiceDuringLaunch(): Promise<{ kills: unknown[]; stillListening: boolean }> {
    process.env.CLODEX_CLAUDE_PATH = join(npmPrefix('npm prefix', NATIVE_LAUNCHERS), 'claude.cmd');
    const before = new Set(process.rawListeners('SIGINT'));
    const running = launchClaude({}, undefined, []);
    const installed = process.rawListeners('SIGINT').filter(listener => !before.has(listener));
    expect(installed).toHaveLength(1);
    const listener = installed[0] as () => void;
    listener();
    const stillListening = process.rawListeners('SIGINT').includes(listener);
    if (stillListening) listener();
    await running;
    expect(process.rawListeners('SIGINT')).not.toContain(listener);
    return { kills: [...spawned.kills], stillListening };
  }

  it('leaves every Ctrl+C to the child on Windows, and keeps clodex alive under it', async () => {
    await expect(asWindows(interruptTwiceDuringLaunch)).resolves.toEqual({ kills: [], stillListening: true });
  });

  it.skipIf(!forwardsInterruptToChild(process.platform))('forwards the first Ctrl+C off Windows, as before', async () => {
    await expect(interruptTwiceDuringLaunch()).resolves.toEqual({ kills: ['SIGINT'], stillListening: false });
  });

  /** Every process-wide thing launchClaude takes over, so a test can prove it was all handed back. */
  function processState() {
    return {
      stdoutWrite: process.stdout.write,
      stderrWrite: process.stderr.write,
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
      exit: process.listenerCount('exit'),
    };
  }

  async function launchCapturingStderr(): Promise<{ code: number; stderr: string }> {
    const written: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const before = processState();
      const code = await asWindows(() => launchClaude({}, undefined, []));
      expect(processState()).toEqual(before);
      // Notice routing is back to the terminal: a later notice is written, not queued.
      const { emitParentNotice } = await import('../src/parent-notice.js');
      emitParentNotice('after');
      expect(written.at(-1)).toBe('after\n');
      written.pop();
      return { code, stderr: written.join('') };
    } finally {
      write.mockRestore();
    }
  }

  it('says which program could not be started when spawn throws (EFTYPE, EINVAL)', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    process.env.CLODEX_CLAUDE_PATH = join(prefix, 'claude.cmd');
    spawned.throwWith = Object.assign(new Error(`spawn ${installedExe(prefix)} EFTYPE`), { code: 'EFTYPE' });
    await expect(launchCapturingStderr()).resolves.toEqual({
      code: 1,
      stderr: `clodex: could not start Claude Code (${installedExe(prefix)}): spawn ${installedExe(prefix)} EFTYPE\n`,
    });
  });

  it('says so, without taking over the terminal, when Claude Code has gone missing', async () => {
    process.env.CLODEX_CLAUDE_PATH = join(root, 'vanished', 'claude.exe');
    await expect(launchCapturingStderr()).resolves.toEqual({
      code: 1,
      stderr: 'clodex: could not find Claude Code (set CLODEX_CLAUDE_PATH)\n',
    });
    expect(spawned.calls).toEqual([]);
  });

  it('says which program could not be started when spawn reports an error', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    process.env.CLODEX_CLAUDE_PATH = join(prefix, 'claude.cmd');
    spawned.failWith = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
    await expect(launchCapturingStderr()).resolves.toEqual({
      code: 1,
      stderr: `clodex: could not start Claude Code (${installedExe(prefix)}): spawn UNKNOWN\n`,
    });
  });
});

describe('forwardsInterruptToChild', () => {
  it('forwards everywhere but Windows', () => {
    expect(forwardsInterruptToChild('win32')).toBe(false);
    expect(forwardsInterruptToChild('darwin')).toBe(true);
    expect(forwardsInterruptToChild('linux')).toBe(true);
  });
});

// The wrapper is a script with top-level side effects, so it runs as its own process: built from
// source like tests/claude-wrapper.test.ts builds it, with a preload that reports win32 and records
// the spawn instead of starting anything.
describe('the clodex-claude wrapper on Windows', () => {
  let buildRoot: string;
  let wrapperPath: string;
  let preloadPath: string;
  let modId: string;

  beforeAll(async () => {
    buildRoot = mkdtempSync(join(tmpdir(), 'clodex-claude-spawn-build-'));
    await build({
      entry: [join(projectRoot, 'src', 'claude-wrapper.ts')],
      format: ['esm'],
      target: 'node22',
      platform: 'node',
      outDir: buildRoot,
      outExtension: () => ({ js: '.mjs' }),
      clean: true,
      dts: false,
      minify: false,
      silent: true,
      sourcemap: false,
      splitting: false,
    });
    wrapperPath = join(buildRoot, 'claude-wrapper.mjs');
    // The mod ships beside the wrapper, as in the package.
    modId = buildClaudeMod({ outDir: join(buildRoot, 'claude-mod') });
    preloadPath = join(buildRoot, 'as-windows.mjs');
    writeFileSync(preloadPath, [
      "import childProcess from 'node:child_process';",
      "import { EventEmitter } from 'node:events';",
      "import { writeFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "Object.defineProperty(process, 'platform', { value: 'win32' });",
      "const before = new Set(process.rawListeners('SIGINT'));",
      'const realSpawn = childProcess.spawn;',
      'childProcess.spawn = (file, args, options) => {',
      "  // The launch's own version probe runs for real; only the spawn of Claude Code is recorded.",
      "  if ((args ?? []).includes('--version') || String(file).endsWith(' --version')) return realSpawn(file, args, options);",
      "  if (process.env.SPAWN_THROW) throw Object.assign(new Error(`spawn ${file} EFTYPE`), { code: 'EFTYPE' });",
      '  if (process.env.SPAWN_ERROR) {',
      '    const child = new EventEmitter();',
      '    child.kill = () => true;',
      "    setImmediate(() => child.emit('error', Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })));",
      '    return child;',
      '  }',
      '  if (process.env.SPAWN_HOLD) {',
      '    // A running child: two Ctrl+Cs through the listener the wrapper installed, then the child exits.',
      '    const child = new EventEmitter();',
      '    const kills = [];',
      '    child.kill = signal => { kills.push(signal); return true; };',
      '    setImmediate(() => {',
      "      const added = process.rawListeners('SIGINT').filter(l => !before.has(l));",
      '      const listener = added[0];',
      '      listener();',
      "      const stillListening = process.rawListeners('SIGINT').includes(listener);",
      '      if (stillListening) listener();',
      "      child.emit('exit', 0, null);",
      "      const afterExit = process.rawListeners('SIGINT').includes(listener);",
      '      writeFileSync(process.env.SPAWN_RECORD, JSON.stringify({ added: added.length, kills, stillListening, afterExit }));',
      '    });',
      '    return child;',
      '  }',
      '  writeFileSync(process.env.SPAWN_RECORD, JSON.stringify({ file, args, shell: options.shell }));',
      '  process.exit(0);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n'));
  });

  afterAll(() => {
    rmSync(buildRoot, { recursive: true, force: true });
  });

  async function runWrapperProcess(
    claudePath: string,
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number | null; stderr: string; record: string }> {
    const record = join(root, 'spawn.json');
    const home = join(root, 'clodex-home');
    mkdirSync(home, { recursive: true });
    const child = realSpawn(process.execPath, ['--import', preloadPath, wrapperPath, ...args], {
      env: { ...process.env, CLODEX_HOME: home, CLODEX_CLAUDE_PATH: claudePath, SPAWN_RECORD: record, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const code = await new Promise<number | null>(done => child.on('close', done));
    return { code, stderr, record };
  }

  async function runWrapperAsWindows(claudePath: string, args: string[]): Promise<unknown> {
    const run = await runWrapperProcess(claudePath, args);
    expect(run.code, run.stderr).toBe(0);
    return JSON.parse(readFileSync(run.record, 'utf8'));
  }

  it('starts the .exe behind an npm launcher directly, with every argument intact', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    await expect(runWrapperAsWindows(join(prefix, 'claude.cmd'), HOSTILE_ARGS)).resolves.toEqual({
      file: installedExe(prefix),
      // The version probe cannot run the fake, so its version is unknown: the launch gets clodex's
      // mod through the environment only, and every argument reaches the .exe untouched.
      args: HOSTILE_ARGS,
      shell: false,
    });
  });

  it('leaves every Ctrl+C to the child, stays alive under it, and lets go when it exits', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    const run = await runWrapperProcess(join(prefix, 'claude.cmd'), [], { SPAWN_HOLD: '1' });
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(readFileSync(run.record, 'utf8')))
      .toEqual({ added: 1, kills: [], stillListening: true, afterExit: false });
  });

  it('reports a spawn error event and exits 127', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    const launcher = join(prefix, 'claude.cmd');
    const run = await runWrapperProcess(launcher, ['-p', 'hi'], { SPAWN_ERROR: '1' });
    expect(run).toMatchObject({
      code: 127,
      stderr: `clodex-claude: failed to launch ${launcher}: spawn ${installedExe(prefix)} ENOENT\n`,
    });
  });

  it('reports a spawn that throws and exits 127 instead of crashing', async () => {
    const prefix = npmPrefix('npm prefix', NATIVE_LAUNCHERS);
    const launcher = join(prefix, 'claude.cmd');
    const run = await runWrapperProcess(launcher, ['-p', 'hi'], { SPAWN_THROW: '1' });
    expect(run).toMatchObject({
      code: 127,
      stderr: `clodex-claude: failed to launch ${launcher}: spawn ${installedExe(prefix)} EFTYPE\n`,
    });
  });

  it('keeps the shell for a .cmd it cannot follow, and adds no argument of clodex\'s to it', async () => {
    const launcher = unfollowableCmd();
    await expect(runWrapperAsWindows(launcher, ['-p', 'hi'])).resolves.toEqual({
      file: launcher,
      args: ['-p', 'hi'],
      shell: true,
    });
  });
});
