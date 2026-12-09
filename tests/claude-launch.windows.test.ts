// How `clodex claude` and the `clodex-claude` wrapper start Claude Code on a real Windows host (the
// `windows-launcher` CI job, after `pnpm build`).
//
// A fake claude.exe (tests/fixtures/fake-claude.cs, compiled with the runner's own .NET Framework
// csc.exe) records the argv it received, split from its raw command line by CommandLineToArgvW. The built `dist/cli.js claude` and `dist/claude-wrapper.js`
// start it three ways:
//
// - a native claude.exe in a directory whose name has spaces;
// - npm's real `claude.cmd` launcher in such a directory, in front of the package's bin/claude.exe;
// - a hand-written `.cmd` clodex cannot follow, and one that contains npm's forwarding line but
//   also does setup of its own; both must keep the cmd.exe spawn.
//
// The first two must deliver JSON, quoted, empty, `%VAR%` and metacharacter arguments unchanged —
// which only a spawn without cmd.exe does. The last two prove the shell is still used where it has
// to be: cmd.exe expands `%CLODEX_ARGV_MARK%` on the way through.
//
// Off Windows the suite is skipped at collection. tests/claude-spawn.test.ts covers the same call
// sites on every platform with the spawn intercepted.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSC_ARGS, findCsc, runCsc } from '../src/vscode-launcher.js';
import { BOUNDED_NODE_CHILD } from './helpers/bounded-child.js';
import { NATIVE_LAUNCHERS } from './helpers/npm-launchers.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(projectRoot, 'dist', 'cli.js');
const wrapperPath = join(projectRoot, 'dist', 'claude-wrapper.js');
const onWindows = process.platform === 'win32';

const ARGV_MARK = 'expanded-by-cmd';

const HOSTILE_ARGS = [
  '--settings',
  '{"env":{"A":"b c"},"permissions":{"allow":["Bash(echo \\"hi\\")"]}}',
  '--plugin-dir',
  'C:\\Users\\Jane Doe\\.clodex\\claude mod\\',
  'embedded "quote" inside',
  '',
  '%CLODEX_ARGV_MARK%',
  '&|<>^',
  'Zoë → проект',
];

interface Received {
  argv: string[];
  commandLine: string;
}

let work: string;
let markerPath: string;
let nativeExe: string;
let npmLauncher: string;
let npmTarget: string;
let unfollowableDir: string;
let customDir: string;
let brokenExe: string;

function launchEnv(target: string): NodeJS.ProcessEnv {
  const home = join(work, `home-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    CLODEX_HOME: home,
    CLODEX_CLAUDE_PATH: target,
    CLODEX_FAKE_MARKER: markerPath,
    CLODEX_ARGV_MARK: ARGV_MARK,
    FAKE_CLAUDE_EXE: nativeExe,
  };
}

function runBin(bin: 'cli' | 'wrapper', target: string, args: string[], cwd?: string) {
  const argv = bin === 'cli' ? [cliPath, 'claude', '--', ...args] : [wrapperPath, ...args];
  const run = spawnSync(process.execPath, argv, {
    cwd,
    encoding: 'utf8',
    env: launchEnv(target),
    stdio: ['ignore', 'pipe', 'pipe'],
    ...BOUNDED_NODE_CHILD,
  });
  expect(run.error, run.stderr).toBeUndefined();
  return run;
}

/** Run a built bin and return what the fake claude.exe received. */
function launch(bin: 'cli' | 'wrapper', target: string, args: string[], cwd?: string): Received {
  const run = runBin(bin, target, args, cwd);
  const output = `status ${run.status}\n--- stdout\n${run.stdout}\n--- stderr\n${run.stderr}`;
  expect(existsSync(markerPath), `the fake claude.exe never ran\n${output}`).toBe(true);
  expect(run.status, output).toBe(0);
  const received = JSON.parse(readFileSync(markerPath, 'utf8')) as Received;
  console.log(`[${bin}] ${target}: ${received.commandLine}`);
  return received;
}

describe.skipIf(!onWindows)('launching Claude Code on Windows without a shell', () => {
  beforeAll(() => {
    expect(existsSync(cliPath), 'run `pnpm build` first — this suite drives the built dist/').toBe(true);
    work = join(process.env.CLODEX_HOME!, '..', 'claude-launch-work');
    mkdirSync(work, { recursive: true });
    markerPath = join(work, 'received.json');

    const csc = findCsc();
    expect(csc).not.toBeNull();
    const scratch = join(work, 'fake-claude-build');
    mkdirSync(scratch, { recursive: true });
    copyFileSync(join(projectRoot, 'tests', 'fixtures', 'fake-claude.cs'), join(scratch, 'fake-claude.cs'));
    const cscArgs = CSC_ARGS.map(arg => arg
      .replace('clodex-claude.exe', 'fake-claude.exe')
      .replace('clodex-claude-launcher.cs', 'fake-claude.cs'));
    const compiled = runCsc(csc!, cscArgs, scratch);
    expect(compiled.status, `${compiled.stdout}\n${compiled.stderr}`).toBe(0);
    const built = join(scratch, 'fake-claude.exe');

    const nativeDir = join(work, 'native install with spaces');
    mkdirSync(nativeDir, { recursive: true });
    nativeExe = join(nativeDir, 'claude.exe');
    copyFileSync(built, nativeExe);

    const prefix = join(work, 'npm prefix with spaces');
    const binDir = join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(binDir, { recursive: true });
    npmTarget = join(binDir, 'claude.exe');
    copyFileSync(built, npmTarget);
    npmLauncher = join(prefix, 'claude.cmd');
    writeFileSync(npmLauncher, NATIVE_LAUNCHERS.cmd);

    // The shell fallback joins the file name into the cmd.exe line unquoted, so this launcher is
    // named by a relative path from its own directory: a %TEMP% with a space cannot split it.
    unfollowableDir = join(work, 'odd launcher');
    mkdirSync(unfollowableDir, { recursive: true });
    writeFileSync(join(unfollowableDir, 'claude.cmd'), '@echo off\r\n"%FAKE_CLAUDE_EXE%" %*\r\n');

    // What an npm install can leave at bin\claude.exe when its postinstall never ran: text.
    const brokenDir = join(work, 'broken install');
    mkdirSync(brokenDir, { recursive: true });
    brokenExe = join(brokenDir, 'claude.exe');
    writeFileSync(brokenExe, 'placeholder: the native binary was never installed\r\n');

    // npm's own forwarding line, plus a line of the user's: clodex must run this as written.
    customDir = join(work, 'custom launcher');
    mkdirSync(customDir, { recursive: true });
    copyFileSync(built, join(customDir, 'claude.exe'));
    // npm's exact launcher text with one setup line of the user's inserted, so only the
    // exact-text check stands between it and being skipped.
    writeFileSync(join(customDir, 'claude.cmd'), [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
      'CALL :find_dp0', 'SET CLAUDE_CONFIG_DIR=%dp0%config', '"%dp0%\\claude.exe"   %*', '',
    ].join('\r\n'));
  });

  beforeEach(() => {
    rmSync(markerPath, { force: true });
  });

  it('control: the shell spawn this replaces does not deliver the arguments', () => {
    const run = spawnSync(npmLauncher, HOSTILE_ARGS, {
      encoding: 'utf8',
      env: launchEnv(npmLauncher),
      shell: true,
      timeout: 60_000,
    });
    expect(run.error, 'cmd.exe itself must start; the control measures what it does').toBeUndefined();
    const received = existsSync(markerPath)
      ? (JSON.parse(readFileSync(markerPath, 'utf8')) as Received).argv
      : null;
    console.log(`[control] shell spawn: status ${run.status}; received ${JSON.stringify(received)}; `
      + `stderr ${JSON.stringify(run.stderr)}`);
    expect(received).not.toEqual(HOSTILE_ARGS);
  });

  for (const bin of ['cli', 'wrapper'] as const) {
    describe(bin === 'cli' ? 'clodex claude (built dist/cli.js)' : 'clodex-claude (built dist/claude-wrapper.js)', () => {
      it('starts a native claude.exe from a path with spaces with every argument intact', () => {
        expect(launch(bin, nativeExe, HOSTILE_ARGS).argv).toEqual(HOSTILE_ARGS);
      }, 90_000);

      it('starts the claude.exe behind npm\'s claude.cmd with every argument intact', () => {
        expect(launch(bin, npmLauncher, HOSTILE_ARGS).argv).toEqual(HOSTILE_ARGS);
      }, 90_000);

      it('says which program it could not start when claude.exe is not a program', () => {
        const run = runBin(bin, brokenExe, ['-p', 'hi']);
        console.log(`[${bin}] broken install: status ${run.status}; stderr ${JSON.stringify(run.stderr)}`);
        if (bin === 'cli') {
          expect(run.status).toBe(1);
          expect(run.stderr).toContain(`clodex: could not start Claude Code (${brokenExe}): `);
        } else {
          expect(run.status).toBe(127);
          expect(run.stderr).toContain(`clodex-claude: failed to launch ${brokenExe}: `);
        }
      }, 90_000);

      it('keeps the cmd.exe spawn for a .cmd it cannot follow', () => {
        // `.\\claude.cmd`, not the full path: under the shell spawn cmd.exe would split an unquoted
        // path with spaces before the launcher ran.
        expect(launch(bin, '.\\claude.cmd', ['-p', '%CLODEX_ARGV_MARK%'], unfollowableDir).argv)
          .toEqual(['-p', ARGV_MARK]);
      }, 90_000);

      it('keeps the cmd.exe spawn for npm\'s launcher with one setup line added', () => {
        expect(launch(bin, '.\\claude.cmd', ['-p', '%CLODEX_ARGV_MARK%'], customDir).argv)
          .toEqual(['-p', ARGV_MARK]);
      }, 90_000);

      it('leaves a bare launcher name to cmd.exe\'s own lookup', () => {
        expect(launch(bin, 'claude.cmd', ['-p', '%CLODEX_ARGV_MARK%'], dirname(npmLauncher)).argv)
          .toEqual(['-p', ARGV_MARK]);
      }, 90_000);
    });
  }
});
