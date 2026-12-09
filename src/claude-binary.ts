// src/claude-binary.ts
//
// Claude Code binary discovery and version probing, kept OUT of launch.ts so the
// `clodex-claude` wrapper can import discovery without pulling in launchClaude
// and everything the launch path needs. The wrapper runs for every spawned agent
// process, so its import graph is an invariant (see CLAUDE.md), and tsup places
// anything both entry points touch in the shared chunk they both load.
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getAppPathOverride } from './config.js';
import { findBinaryOnPath } from './binary-lookup.js';
import { planClaudeSpawn } from './claude-spawn.js';
import { cancelOnExit } from './process-exit.js';

const isWindows = process.platform === 'win32';

const FALLBACK_PATHS = isWindows
  ? [
      join(process.env['APPDATA'] ?? homedir(), 'npm', 'claude.cmd'),
      join(process.env['APPDATA'] ?? homedir(), 'npm', 'claude'),
      join(homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd'),
    ]
  : [
      join(homedir(), '.local', 'bin', 'claude'),
      join(homedir(), '.npm', 'bin', 'claude'),
      '/usr/local/bin/claude',
      '/opt/homebrew/bin/claude',
    ];

export function findClaudeBinary(): string | null {
  const environmentOverride = process.env['CLODEX_CLAUDE_PATH'];
  if (environmentOverride?.trim()) {
    return existsSync(environmentOverride) ? environmentOverride : null;
  }

  const override = getAppPathOverride('claude');
  if (override) return existsSync(override) ? override : null;

  return findBinaryOnPath('claude', FALLBACK_PATHS);
}

/** Version reported when the installed claude cannot be probed. */
const FALLBACK_CLAUDE_VERSION = '2.1.183';

const VERSION_PROBE_TIMEOUT_MS = 15_000;

/**
 * Probe `--version` of ONE SPECIFIC claude binary, returning null when it cannot
 * be executed or prints nothing version-shaped.
 *
 * Callers that key destructive state on the answer — the patcher names its
 * pristine backups after this version and restores them over the live install —
 * MUST use this and fail loudly on null. A guessed version tags a backup with
 * bytes it does not contain, and restoring it downgrades the user's Claude Code.
 */
export function getClaudeVersionForBinary(
  binaryPath: string,
  probe: { timeoutMs?: number; killSignal?: NodeJS.Signals } = {},
): string | null {
  const timeout = probe.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS;
  const killSignal = probe.killSignal ?? 'SIGTERM';
  try {
    // A JavaScript entry point — an npm install's `cli.js` — is not an
    // executable. POSIX ran it anyway via its `#!` line, but only while the file
    // kept its executable bit, and Windows cannot run it at all (cmd would hand
    // a `.js` to the Windows Script Host). Run it with the Node already running
    // clodex instead; the version still comes from THIS exact file, which is the
    // invariant that matters.
    // POSIX: exec the file directly so a path containing spaces still works.
    // Windows: `claude` is often a .cmd shim, which needs a shell — keep the
    // quoted shell invocation there.
    const result = /\.[cm]?js$/i.test(binaryPath)
      ? execFileSync(process.execPath, [binaryPath, '--version'], {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout,
          killSignal,
        })
      : isWindows
      ? execSync(`"${binaryPath}" --version`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout,
          killSignal,
        })
      : execFileSync(binaryPath, ['--version'], {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout,
          killSignal,
        });
    return result.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Claude Code's answer to `--version`: the version, then `(Claude Code)`. */
const CLAUDE_CODE_VERSION_LINE = /(\d+\.\d+\.\d+)\s*\(Claude Code\)/;

/**
 * Run `<claudePath> --version` and read the version it prints; null when it prints none, fails to
 * start, exits other than 0 (as `getClaudeVersionForBinary` does), or has not answered after
 * `timeoutMs`. Then the whole process tree is killed, not only the file started: a launcher script's
 * own children would outlive it. POSIX: the probe leads a process group of its own and the group is
 * killed. Windows: `taskkill /T` ends the tree while its root is still alive; it runs in the
 * background, so the answer never waits for it.
 *
 * Run as `getClaudeVersionForBinary` runs it: a `.js` entry point with the running Node, on Windows
 * through the shell unless the spawn resolves a native `.exe`, elsewhere the file itself.
 */
export function probeClaudeVersion(
  claudePath: string,
  options: { timeoutMs: number; platform?: NodeJS.Platform },
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs;
  const command = /\.[cm]?js$/i.test(claudePath)
    ? { file: process.execPath, args: [claudePath, '--version'], shell: false }
    : platform === 'win32'
      ? windowsCommand(claudePath)
      : { file: claudePath, args: ['--version'], shell: false };
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    const finish = (version: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(version);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.file, command.args, {
        shell: command.shell,
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      killTree(child.pid, platform);
      child.stdout?.destroy();
      child.unref();
      finish(null);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.on('error', () => finish(null));
    // Only Claude Code's own answer counts (`2.1.340 (Claude Code)`): another program's version,
    // such as `node`'s `v24.22.3`, is no Claude Code version at all.
    child.on('close', code => finish(code === 0 ? CLAUDE_CODE_VERSION_LINE.exec(stdout)?.[1] ?? null : null));
  });
}

/** Windows: a native `.exe` started directly, anything else through the shell, quoted. */
function windowsCommand(claudePath: string): { file: string; args: string[]; shell: boolean } {
  const plan = planClaudeSpawn('win32', claudePath, true);
  return plan.shell
    ? { file: `"${claudePath}" --version`, args: [], shell: true }
    : { file: plan.file, args: ['--version'], shell: false };
}

/** How long `taskkill` may take before it is stopped in turn. */
export const TASKKILL_TIMEOUT_MS = 5_000;

/**
 * Kill a probe and everything it started. Best effort: the probe's answer is already lost. Nothing
 * here holds the event loop or waits: `taskkill` runs unreferenced, and is itself killed after
 * `TASKKILL_TIMEOUT_MS`, or when the launcher asks to exit first (`cancelOnExit`), since an
 * unreferenced timer ends with the process and would leave a stuck `taskkill` behind.
 */
function killTree(pid: number | undefined, platform: NodeJS.Platform): void {
  if (pid === undefined) return;
  try {
    if (platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const stop = (): void => {
        killer.kill('SIGKILL');
      };
      const timer = setTimeout(stop, TASKKILL_TIMEOUT_MS);
      timer.unref();
      const release = cancelOnExit(stop);
      const settle = (): void => {
        clearTimeout(timer);
        release();
      };
      killer.on('error', settle);
      killer.on('exit', settle);
      killer.unref();
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // already gone
  }
}

/**
 * Version of the claude found on PATH (or via the configured overrides), with a
 * known-good fallback. This is a best-effort string for request metadata — it is
 * NOT the version of any particular file, because `findClaudeBinary()` can
 * return a wrapper shim that differs from the real installation.
 */
export function getInstalledClaudeVersion(): string {
  const claudePath = findClaudeBinary();
  if (!claudePath) return FALLBACK_CLAUDE_VERSION;
  return getClaudeVersionForBinary(claudePath) ?? FALLBACK_CLAUDE_VERSION;
}
