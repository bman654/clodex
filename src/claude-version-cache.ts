// src/claude-version-cache.ts — the Claude Code version a launcher decides the mod on, without
// running `claude --version` on every launch.
//
// The `clodex-claude` wrapper runs for every process Claude Code spawns, and a `--version` probe
// costs tens of milliseconds each time. The answer only changes when the binary does, so it is kept
// in `$CLODEX_HOME/claude-versions.json`, keyed by the identity of the file that is actually
// started: its real path, device, inode, size and modification and change times. An update, a
// reinstall or a `clodex patch` replaces the file (a new inode) or rewrites it (new times), so any
// of them is a miss.
//
// Only a file that is verifiably a native Claude Code binary is remembered: a Bun executable whose
// module table starts at Claude Code's entry. Anything else — a version manager's shim (asdf's
// script, mise's native shim), a hand-written forwarder, a `.cmd` the spawn cannot follow to its
// `.exe` — picks the program it runs each time it runs, per project or per setting, behind one
// unchanging file, so it is asked on every launch. The wrapper imports this, so it stays on node
// built-ins and small local modules.

import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readBunModuleTable } from './bun-module-table.js';
import { probeClaudeVersion } from './claude-binary.js';
import { planClaudeSpawn } from './claude-spawn.js';
import { getAppHome } from './paths.js';

/** A probe that has not answered by now is killed; the launch goes on as for an unknown version. */
export const LAUNCH_VERSION_PROBE_TIMEOUT_MS = 5_000;
/** Binaries remembered at once: the VS Code bundle, a global install, a few versions of either. */
const MAX_ENTRIES = 8;
const VERSION = /^\d+\.\d+\.\d+$/;

interface CachedVersion {
  path: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  version: string;
}

type Identity = Omit<CachedVersion, 'version'>;

export function claudeVersionCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getAppHome(env), 'claude-versions.json');
}

/** The module Claude Code's mod hooks run in, under its module root, beside the `cli` entry. */
const HOOKS_WORKER_MODULE = 'src/plugins/functionHooks/hooks-worker/hooks-worker.js';

/**
 * Whether `path` is a native Claude Code binary: a Bun standalone executable whose entry module is
 * `<root>cli` and which also carries `<root>src/plugins/functionHooks/hooks-worker/hooks-worker.js`,
 * the worker Claude Code's mod hooks run in. An entry named `cli` alone is any Bun program compiled
 * from a file of that name. Both were read from the module table of 2.1.324, 2.1.329, 2.1.333,
 * 2.1.334, 2.1.335 (all eight platform builds; the root is `B:/~BUN/root/` on Windows), 2.1.337,
 * and the AOT 2.1.339 and 2.1.340. Reads the module table near the end of the file, not the whole
 * file (4–95 ms measured on 2.1.286, 2.1.337, 2.1.339 and 2.1.340), and only on a cache miss.
 */
export function isNativeClaudeCodeBinary(path: string): boolean {
  try {
    const table = readBunModuleTable(path);
    const entry = table?.names[table.entryPointId];
    if (table === null || entry === undefined || !entry.endsWith('/cli')) return false;
    return table.names.includes(entry.slice(0, -'cli'.length) + HOOKS_WORKER_MODULE);
  } catch {
    return false;
  }
}

/**
 * The identity of the file `claudePath` starts: on Windows the `.exe` behind npm's `.cmd`
 * launcher, as the spawn resolves it, everywhere by real path. Null when it cannot be read.
 */
function identityOf(claudePath: string, platform: NodeJS.Platform): Identity | null {
  try {
    const path = realpathSync(planClaudeSpawn(platform, claudePath, false).file);
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return null;
    return {
      path,
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    };
  } catch {
    return null;
  }
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function isEntry(value: unknown): value is CachedVersion {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return ['path', 'dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'version'].every(key => typeof entry[key] === 'string')
    && VERSION.test(entry['version'] as string);
}

/** The remembered entries; anything unreadable or malformed reads as none. */
function readEntries(file: string): CachedVersion[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { entries?: unknown }).entries)) return [];
    return ((parsed as { entries: unknown[] }).entries).filter(isEntry);
  } catch {
    return [];
  }
}

/** Replace the cache as a whole (temp file + rename), so a reader never sees half of it. */
function writeEntries(file: string, entries: CachedVersion[]): void {
  const temp = `${file}.${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ entries })}\n`);
    renameSync(temp, file);
  } catch {
    // A cache that cannot be written only costs the next launch a probe.
    try {
      rmSync(temp, { force: true });
    } catch {
      // best effort
    }
  }
}

// Only native binaries are ever recorded, so an identity found here is one: no need to read it.
function cacheHit(entries: CachedVersion[], identity: Identity | null): string | null {
  if (identity === null) return null;
  return entries.find(entry => sameIdentity(entry, identity))?.version ?? null;
}

/**
 * The version the cache records for the file `claudePath` starts, without ever running it: null on
 * a miss. For advice that must not hold up a launch, where an unknown version has a safe reading.
 */
export function cachedClaudeVersion(
  claudePath: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): string | null {
  const identity = identityOf(claudePath, options.platform ?? process.platform);
  return identity === null ? null : cacheHit(readEntries(claudeVersionCachePath(options.env)), identity);
}

/**
 * The version of `claudePath`, from the cache when the file it starts is a native Claude Code
 * binary recorded there, else from `probeClaudeVersion` (whose process tree is killed after
 * `LAUNCH_VERSION_PROBE_TIMEOUT_MS`), recorded only for a native Claude Code binary. Null when the
 * probe gives no version; that is never recorded, so the next launch asks again.
 *
 * @param options.write false to read the cache but never write it (`--dry-run`)
 */
export async function claudeVersionForLaunch(
  claudePath: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; write?: boolean; timeoutMs?: number } = {},
): Promise<string | null> {
  return (await readClaudeVersionForLaunch(claudePath, options)).version;
}

/**
 * `claudeVersionForLaunch`, with the real path of the file whose version it is (`file`): the one
 * `claudePath` started while it was asked. Null when that file changed while it was asked (a
 * symlink repointed by an update, say), or could not be read. A later step that must know which
 * file this version belongs to uses `file`, never `claudePath` resolved again, which by then may
 * start another one.
 */
export async function readClaudeVersionForLaunch(
  claudePath: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; write?: boolean; timeoutMs?: number } = {},
): Promise<{ version: string | null; file: string | null }> {
  const platform = options.platform ?? process.platform;
  const file = claudeVersionCachePath(options.env);
  const before = identityOf(claudePath, platform);
  const entries = before === null ? [] : readEntries(file);
  const hit = cacheHit(entries, before);
  if (hit !== null) return { version: hit, file: before!.path };

  const version = await probeClaudeVersion(claudePath, {
    platform,
    timeoutMs: options.timeoutMs ?? LAUNCH_VERSION_PROBE_TIMEOUT_MS,
  });
  if (version === null || before === null) return { version, file: null };
  const after = identityOf(claudePath, platform);
  const unchanged = after !== null && sameIdentity(before, after);
  const answered = { version, file: unchanged ? before.path : null };
  if (options.write === false || !VERSION.test(version)) return answered;
  if (!isNativeClaudeCodeBinary(before.path)) return answered;
  // Recorded only if the file did not change while it was being asked.
  if (!unchanged) return answered;
  writeEntries(file, [
    { ...before, version },
    ...entries.filter(entry => entry.path !== before.path),
  ].slice(0, MAX_ENTRIES));
  return answered;
}
