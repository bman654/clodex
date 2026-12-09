// The Claude Code version a launcher decides the mod on: probed once per binary and remembered by
// the identity of the file started, run against fake `claude` executables that count their probes.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeClaudeVersion, TASKKILL_TIMEOUT_MS } from '../src/claude-binary.js';
import {
  claudeVersionCachePath,
  claudeVersionForLaunch,
  isNativeClaudeCodeBinary,
  readClaudeVersionForLaunch,
} from '../src/claude-version-cache.js';
import { buildBunBlob } from './bun-blob-fixture.js';

// What the launcher's exit would cut off: every canceller registered, and whether it was withdrawn.
const { exitCancellers } = vi.hoisted(() => ({
  exitCancellers: [] as Array<{ cancel: () => void; released: boolean }>,
}));
vi.mock('../src/process-exit.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/process-exit.js')>(),
  cancelOnExit: (cancel: () => void) => {
    const entry = { cancel, released: false };
    exitCancellers.push(entry);
    return () => {
      entry.released = true;
    };
  },
}));

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'clodex-version-cache-')));
  env = { CLODEX_HOME: join(root, 'home') };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const HOOKS_WORKER = 'src/plugins/functionHooks/hooks-worker/hooks-worker.js';

/**
 * A fake native `claude`: a script that answers `--version` and logs one line per run to
 * `<path>.runs`, followed by a Bun module table whose entry is Claude Code's, beside the hooks
 * worker under the same root, as a real build's is. `sh` exits before it reaches the table.
 */
function fakeClaude(
  name: string,
  version: string,
  padding = '',
  entry = '/$bunfs/root/cli',
  worker: string | null = entry.slice(0, entry.lastIndexOf('/') + 1) + HOOKS_WORKER,
): string {
  const path = join(root, name);
  writeFileSync(path, Buffer.concat([Buffer.from([
    '#!/bin/sh',
    `# ${padding}`,
    `echo run >> ${JSON.stringify(`${path}.runs`)}`,
    `echo "${version} (Claude Code)"`,
    'exit 0',
    '',
  ].join('\n')), buildBunBlob([
    { name: entry, contents: '' },
    { name: '/$bunfs/root/chunk-1.js', contents: '' },
    ...(worker === null ? [] : [{ name: worker, contents: '' }]),
  ])]), { mode: 0o755 });
  return path;
}

/** A forwarder that answers like Claude Code, as a version manager's shim does, with no table. */
function fakeShim(name: string, version: string): string {
  const path = join(root, name);
  writeFileSync(path, [
    '#!/bin/sh',
    `echo run >> ${JSON.stringify(`${path}.runs`)}`,
    `echo "${version} (Claude Code)"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return path;
}

const runs = (path: string): number =>
  existsSync(`${path}.runs`) ? readFileSync(`${path}.runs`, 'utf8').trim().split('\n').length : 0;

const version = (path: string, write = true): Promise<string | null> =>
  claudeVersionForLaunch(path, { env, write });

describe('claudeVersionForLaunch', () => {
  it('probes a binary once, then answers from the cache', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    expect(await version(claude)).toBe('2.1.340');
    expect(runs(claude)).toBe(1);
    expect(existsSync(claudeVersionCachePath(env))).toBe(true);
    expect(await version(claude)).toBe('2.1.340');
    expect(await version(claude)).toBe('2.1.340');
    expect(runs(claude)).toBe(1);
  });

  it('keys the entry on the file started, so a symlink to it is a hit', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await version(claude);
    const link = join(root, 'link');
    symlinkSync(claude, link);
    expect(await version(link)).toBe('2.1.340');
    expect(runs(claude)).toBe(1);
  });

  it('asks again when the binary changes size', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await version(claude);
    fakeClaude('claude', '2.1.341', 'longer');
    expect(await version(claude)).toBe('2.1.341');
    expect(runs(claude)).toBe(2);
  });

  it('asks again when the binary changes modification time only', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await version(claude);
    const { atime, mtime } = statSync(claude);
    utimesSync(claude, atime, new Date(mtime.getTime() + 5_000));
    expect(await version(claude)).toBe('2.1.340');
    expect(runs(claude)).toBe(2);
  });

  it('asks again when the binary is replaced by another file of the same size and times', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await version(claude);
    const { atime, mtime } = statSync(claude);
    // A new inode: written beside, given the same times, renamed over.
    const replacement = join(root, 'replacement');
    writeFileSync(replacement, readFileSync(claude, 'utf8').replace('2.1.340', '2.1.323'), { mode: 0o755 });
    utimesSync(replacement, atime, mtime);
    renameSync(replacement, claude);
    expect(await version(claude)).toBe('2.1.323');
  });

  it('treats a corrupt or malformed cache as a miss, and replaces it', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await version(claude);
    const cache = claudeVersionCachePath(env);
    for (const corrupt of ['{"entries": [', 'null', '{"entries": {}}', JSON.stringify({
      entries: [{ ...JSON.parse(readFileSync(cache, 'utf8')).entries[0], version: 'not a version' }],
    })]) {
      writeFileSync(cache, corrupt);
      const before = runs(claude);
      expect(await version(claude)).toBe('2.1.340');
      expect(runs(claude)).toBe(before + 1);
      expect(JSON.parse(readFileSync(cache, 'utf8'))).toMatchObject({ entries: [{ version: '2.1.340' }] });
    }
  });

  it('remembers several binaries, the latest first', async () => {
    const a = fakeClaude('a', '2.1.340');
    const b = fakeClaude('b', '2.1.330');
    await version(a);
    await version(b);
    expect(await version(a)).toBe('2.1.340');
    expect(await version(b)).toBe('2.1.330');
    expect(runs(a) + runs(b)).toBe(2);
    const entries = (JSON.parse(readFileSync(claudeVersionCachePath(env), 'utf8')) as { entries: Array<{ path: string }> }).entries;
    expect(entries.map(entry => entry.path)).toEqual([b, a]);
  });

  it('never records a probe that gave no version', async () => {
    const broken = join(root, 'broken');
    writeFileSync(broken, `#!/bin/sh\necho run >> ${JSON.stringify(`${broken}.runs`)}\nexit 1\n`, { mode: 0o755 });
    expect(await version(broken)).toBeNull();
    expect(await version(broken)).toBeNull();
    expect(runs(broken)).toBe(2);
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  it('takes no version from a probe that prints one but exits other than 0', async () => {
    const shim = join(root, 'unavailable');
    writeFileSync(shim, `#!/bin/sh\necho run >> ${JSON.stringify(`${shim}.runs`)}\necho "shim 2.1.323 unavailable"\nexit 1\n`, { mode: 0o755 });
    expect(await version(shim)).toBeNull();
    expect(runs(shim)).toBe(1);
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
    expect(await probeClaudeVersion(shim, { timeoutMs: 5_000 })).toBeNull();
  });

  it('takes no version from a program that is not Claude Code', async () => {
    const node = join(root, 'not-claude');
    writeFileSync(node, `#!/bin/sh\necho run >> ${JSON.stringify(`${node}.runs`)}\necho "v24.22.3"\nexit 0\n`, { mode: 0o755 });
    expect(await version(node)).toBeNull();
    expect(await probeClaudeVersion(node, { timeoutMs: 5_000 })).toBeNull();
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  describe('on Windows, where taskkill ends a stuck probe', () => {
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
      const until = Date.now() + ms;
      while (!check() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
      return check();
    };
    let killerPidFile: string;
    let killerArgs: string;
    let stuckPidFile: string;
    let path: string | undefined;

    /** A `taskkill` on PATH that never finishes unless `finishes`, and a probe that never answers. */
    const stage = (finishes = false): string => {
      const bin = join(root, 'bin');
      mkdirSync(bin);
      killerPidFile = join(root, 'taskkill.pid');
      killerArgs = join(root, 'taskkill.args');
      writeFileSync(join(bin, 'taskkill'), [
        '#!/bin/sh',
        `echo $$ > ${JSON.stringify(killerPidFile)}`,
        `echo "$@" > ${JSON.stringify(killerArgs)}`,
        finishes ? 'exit 0' : 'exec sleep 30',
        '',
      ].join('\n'), { mode: 0o755 });
      stuckPidFile = join(root, 'stuck.pid');
      const stuck = join(root, 'stuck');
      writeFileSync(stuck, `#!/bin/sh\necho $$ > ${JSON.stringify(stuckPidFile)}\nexec sleep 30\n`, { mode: 0o755 });
      path = process.env['PATH'];
      process.env['PATH'] = `${bin}:${path}`;
      exitCancellers.length = 0;
      return stuck;
    };
    const killerPid = async (): Promise<number> => {
      await waitFor(() => existsSync(killerPidFile) && readFileSync(killerPidFile, 'utf8').trim() !== '', 2_000);
      return Number(readFileSync(killerPidFile, 'utf8'));
    };

    afterEach(() => {
      process.env['PATH'] = path;
      // Cleanup only: every assertion about taskkill's end is made before this runs.
      for (const file of [killerPidFile, stuckPidFile]) {
        try {
          process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
        } catch {
          // gone, or never started
        }
      }
    });

    it('answers at its deadline without waiting for taskkill', async () => {
      const stuck = stage();
      const started = Date.now();
      expect(await probeClaudeVersion(stuck, { timeoutMs: 300, platform: 'win32' })).toBeNull();
      expect(Date.now() - started).toBeLessThan(3_000);
      await waitFor(() => existsSync(killerArgs), 2_000);
      expect(readFileSync(killerArgs, 'utf8').trim()).toMatch(/^\/PID \d+ \/T \/F$/);
    }, 30_000);

    it('stops a taskkill that never finishes at its own deadline', async () => {
      const stuck = stage();
      expect(await probeClaudeVersion(stuck, { timeoutMs: 300, platform: 'win32' })).toBeNull();
      const pid = await killerPid();
      const startedAt = Date.now();
      expect(isAlive(pid)).toBe(true);
      expect(await waitFor(() => !isAlive(pid), TASKKILL_TIMEOUT_MS + 3_000)).toBe(true);
      expect(Date.now() - startedAt).toBeGreaterThan(TASKKILL_TIMEOUT_MS - 1_500);
      expect(exitCancellers.map(entry => entry.released)).toEqual([true]);
    }, 30_000);

    it('stops a taskkill that never finishes when the launcher exits first', async () => {
      const stuck = stage();
      expect(await probeClaudeVersion(stuck, { timeoutMs: 300, platform: 'win32' })).toBeNull();
      const pid = await killerPid();
      expect(isAlive(pid)).toBe(true);
      expect(exitCancellers).toHaveLength(1);
      const startedAt = Date.now();
      exitCancellers[0]!.cancel();
      expect(await waitFor(() => !isAlive(pid), 2_000)).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(TASKKILL_TIMEOUT_MS - 2_000);
    }, 30_000);

    it('withdraws its exit hook once taskkill finishes on its own', async () => {
      const stuck = stage(true);
      expect(await probeClaudeVersion(stuck, { timeoutMs: 300, platform: 'win32' })).toBeNull();
      expect(await waitFor(() => exitCancellers[0]?.released === true, 3_000)).toBe(true);
      expect(exitCancellers).toHaveLength(1);
    }, 30_000);
  });

  it('reads but never writes when told not to (a dry run)', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    expect(await version(claude, false)).toBe('2.1.340');
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
    await version(claude);
    expect(await version(claude, false)).toBe('2.1.340');
    expect(runs(claude)).toBe(2);
  });

  it('kills a probe that ignores SIGTERM once its time is up', async () => {
    const stuck = join(root, 'stuck');
    // `exec` so the process killed is the one holding the output pipe.
    writeFileSync(stuck, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)"\n`, { mode: 0o755 });
    const started = Date.now();
    expect(await claudeVersionForLaunch(stuck, { env, timeoutMs: 500 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('kills the whole process tree a probe started, not only the file it ran', async () => {
    const launcher = join(root, 'launcher');
    const pidFile = join(root, 'child.pid');
    // A shell launcher whose child outlives it unless its whole process group is killed; the child
    // also holds the output pipe, so a probe that waited for the pipe to close would never return.
    writeFileSync(launcher, [
      '#!/bin/sh',
      `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync('${pidFile}', String(process.pid)); process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)" &`,
      'wait',
      '',
    ].join('\n'), { mode: 0o755 });
    expect(await claudeVersionForLaunch(launcher, { env, timeoutMs: 1_000 })).toBeNull();
    const child = Number(readFileSync(pidFile, 'utf8'));
    expect(child).toBeGreaterThan(0);
    const alive = (): boolean => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let tries = 0; tries < 50 && alive(); tries++) await new Promise(resolve => setTimeout(resolve, 20));
    try {
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(child, 'SIGKILL');
    }
  }, 30_000);

  it('probes a path that cannot be read without caching it', async () => {
    expect(await version(join(root, 'missing'))).toBeNull();
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  it('asks a version manager\'s shim on every launch: the binary it runs can change while it does not', async () => {
    const shim = fakeShim('shim', '2.1.340');
    expect(await version(shim)).toBe('2.1.340');
    expect(await version(shim)).toBe('2.1.340');
    expect(runs(shim)).toBe(2);
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  it('asks a Bun executable that is not Claude Code on every launch too', async () => {
    const other = fakeClaude('other', '2.1.340', '', '/$bunfs/root/forwarder');
    expect(await version(other)).toBe('2.1.340');
    expect(await version(other)).toBe('2.1.340');
    expect(runs(other)).toBe(2);
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  it('asks a Bun program compiled from a file named cli on every launch: the entry name is not enough', async () => {
    const other = fakeClaude('bun-cli', '2.1.340', '', '/$bunfs/root/cli', null);
    expect(await version(other)).toBe('2.1.340');
    expect(await version(other)).toBe('2.1.340');
    expect(runs(other)).toBe(2);
    expect(existsSync(claudeVersionCachePath(env))).toBe(false);
  });

  it('caches only a file whose Bun module table starts at Claude Code\'s entry, beside its hooks worker', () => {
    expect(isNativeClaudeCodeBinary(fakeClaude('bare-cli', '2.1.340', '', '/$bunfs/root/cli', null))).toBe(false);
    expect(isNativeClaudeCodeBinary(fakeClaude('other-root', '2.1.340', '', '/$bunfs/root/cli', `B:/~BUN/root/${HOOKS_WORKER}`))).toBe(false);
    expect(isNativeClaudeCodeBinary(fakeClaude('other-worker', '2.1.340', '', '/$bunfs/root/cli', '/$bunfs/root/hooks-worker.js'))).toBe(false);
    expect(isNativeClaudeCodeBinary(fakeClaude('native', '2.1.340'))).toBe(true);
    expect(isNativeClaudeCodeBinary(fakeClaude('win', '2.1.340', '', 'B:/~BUN/root/cli'))).toBe(true);
    expect(isNativeClaudeCodeBinary(fakeClaude('other', '2.1.340', '', '/$bunfs/root/forwarder'))).toBe(false);
    expect(isNativeClaudeCodeBinary(fakeShim('shim', '2.1.340'))).toBe(false);
    const forwarder = join(root, 'claude.cmd');
    writeFileSync(forwarder, '@echo off\r\n"C:\\tools\\claude\\2.1.340\\claude.exe" %*\r\n');
    expect(isNativeClaudeCodeBinary(forwarder)).toBe(false);
    expect(isNativeClaudeCodeBinary(join(root, 'missing'))).toBe(false);
  });
});

describe('readClaudeVersionForLaunch', () => {
  it('names the real file the version was read from, probed or cached', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    const link = join(root, 'link');
    symlinkSync(claude, link);
    expect(await readClaudeVersionForLaunch(link, { env })).toEqual({ version: '2.1.340', file: claude });
    expect(await readClaudeVersionForLaunch(link, { env })).toEqual({ version: '2.1.340', file: claude });
    expect(runs(claude)).toBe(1);
  });

  it('names no file when the symlink is repointed while the version is asked', async () => {
    const next = fakeClaude('next', '2.1.341');
    const link = join(root, 'link');
    const moving = join(root, 'moving');
    // Answers, and repoints the symlink it was started through, as an update landing then would.
    writeFileSync(moving, [
      '#!/bin/sh',
      `ln -sfn ${JSON.stringify(next)} ${JSON.stringify(link)}`,
      'echo "2.1.323 (Claude Code)"',
      '',
    ].join('\n'), { mode: 0o755 });
    symlinkSync(moving, link);
    expect(await readClaudeVersionForLaunch(link, { env })).toEqual({ version: '2.1.323', file: null });
  });
});
