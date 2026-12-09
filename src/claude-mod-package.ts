// src/claude-mod-package.ts — put this clodex's Claude Code mod where Claude Code can load it.
//
// The mod ships in `dist/claude-mod/`, but Claude Code writes type definitions into the plugin
// folder it loads, so the npm copy is never loaded. Every launcher instead makes sure
// `$CLODEX_HOME/claude-mod/<id>/` holds its own build. The folder is content-addressed by the build
// id, published by rename and never rewritten in place, so concurrent launchers and running
// sessions of different clodex versions can share one home.
//
// The `clodex-claude` wrapper imports this, so it stays on node built-ins and small local modules.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppHome } from './paths.js';
import {
  publishFolderByRename,
  removeFileIfSame,
  removeFolderIfUnused,
  type RemovalPoint,
} from './publish-folder.js';

/** The plugin name the build stamps: `clodex-` and the 12-hex-digit build id. */
const PLUGIN_NAME = /^clodex-([0-9a-f]{12})$/;
/** Materialised folders: `<id>`, or `<id>-<n>` beside a copy that no longer matches its package. */
const MOD_FOLDER = /^([0-9a-f]{12})(?:-(\d+))?$/;
/** How many repaired copies of one build are tried before the launch goes without the mod. */
const MAX_REPAIRS = 9;
/** How often one copy is published again when a sweep removes it under the launcher's feet. */
const MAX_REPUBLISH = 3;
/** Folders a sweep may remove only by `removeFolderIfUnused`'s rename aside: those launchers reuse. */
const LEFTOVER_FOLDER = /^[0-9a-f]{12}(?:-\d+)?\.tmp-/;
/** Mod folders and their temporaries that no launch has used for this long are removed. */
export const CLAUDE_MOD_FOLDER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Bridge temporaries (`<name>.json.tmp-…`, from a gateway killed between its write and its rename)
 * and asides (`<name>.json.aside-…`, from a removal killed mid-way) older than this are removed.
 * Each lives for milliseconds when nothing goes wrong, so an hour old is certainly abandoned.
 */
export const BRIDGE_LEFTOVER_TTL_MS = 60 * 60 * 1000;
const BRIDGE_LEFTOVER = /\.json\.(?:tmp|aside)-/;

/** Called at each point a sweep's removal can be overtaken; tests make other writers act there. */
export type SweepSeam = (path: string, point: RemovalPoint) => void;

/**
 * Every file the mod ships (`scripts/build-claude-mod.mjs`, `CLAUDE_MOD_FILES`, which a test keeps
 * equal). A package missing any of them carries no usable mod: a launch would otherwise load a mod
 * without its hooks, or point Claude Code's Bash env file at a script that is not there.
 */
export const CLAUDE_MOD_REQUIRED_FILES: readonly string[] = [
  '.claude-plugin/plugin.json',
  'env.sh',
  'hooks/hooks.json',
  'hooks/register.ts',
  'hooks/tag.ts',
];

export interface ShippedClaudeMod {
  id: string;
  /** Every file of the shipped mod, by its path relative to the mod folder. */
  files: ReadonlyMap<string, Buffer>;
}

export interface MaterialisedClaudeMod {
  id: string;
  folder: string;
}

/** `$CLODEX_HOME/claude-mod`: materialised mod folders, and the gateways' bridge files. */
export function getClaudeModHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(getAppHome(env), 'claude-mod');
}

/** The mod this package ships: `dist/claude-mod/`, beside the bundle that is running. */
export function shippedClaudeModDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'claude-mod');
}

function listFiles(root: string, relative = ''): string[] {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) return listFiles(root, path);
    return entry.isFile() ? [path] : [];
  });
}

/**
 * Read the shipped mod and its build id, from the plugin name the build stamped. `null` when the
 * package carries no usable mod — no stamped name, or a required file missing; a launch then goes
 * on without one.
 */
export function readShippedClaudeMod(dir: string = shippedClaudeModDir()): ShippedClaudeMod | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
    const name = typeof manifest === 'object' && manifest !== null && 'name' in manifest ? manifest.name : undefined;
    const id = typeof name === 'string' ? PLUGIN_NAME.exec(name)?.[1] : undefined;
    if (id === undefined) return null;
    const files = new Map(listFiles(dir).map(file => [file, readFileSync(join(dir, file))] as const));
    if (!CLAUDE_MOD_REQUIRED_FILES.every(file => files.has(file))) return null;
    return { id, files };
  } catch {
    return null;
  }
}

function holdsBuild(folder: string, mod: ShippedClaudeMod): boolean {
  try {
    for (const [file, bytes] of mod.files) {
      if (!readFileSync(join(folder, file)).equals(bytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function fill(folder: string, mod: ShippedClaudeMod): void {
  for (const [file, bytes] of mod.files) {
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), bytes);
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The pid a bridge file's text names, or `undefined` when it cannot be read as one. */
function bridgePid(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const pid = typeof parsed === 'object' && parsed !== null && 'pid' in parsed ? parsed.pid : undefined;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove mod folders (and leftover temporaries) no launch has used for 30 days, bridge files whose
 * gateway is no longer running, and bridge leftovers past an hour. Best effort: a launch never fails
 * over housekeeping.
 *
 * Every removal of something another process may reuse or replace is conditional on identity
 * (`removeFolderIfUnused`, `removeFileIfSame`), so a folder a launcher touched, or a bridge a new
 * gateway wrote on the same port, after the sweep judged the old one, survives.
 *
 * @param seam tests only: runs where another launcher or gateway could act
 */
export function sweepClaudeModHome(root: string, keep: string, now: number = Date.now(), seam?: SweepSeam): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  const unused = (mtimeMs: number): boolean => now - mtimeMs > CLAUDE_MOD_FOLDER_TTL_MS;
  for (const name of entries) {
    const path = join(root, name);
    if (path === keep || name === 'bridges') continue;
    const reusable = MOD_FOLDER.test(name);
    if (!reusable && !LEFTOVER_FOLDER.test(name)) continue;
    try {
      if (!unused(statSync(path).mtimeMs)) continue;
      // A temporary (a publisher's, or a sweep's aside) is never reused under its name.
      if (reusable) removeFolderIfUnused(path, unused, point => seam?.(path, point));
      else rmSync(path, { recursive: true, force: true });
    } catch {
      // another launcher removed or replaced it
    }
  }
  const bridges = join(root, 'bridges');
  let bridgeFiles: string[];
  try {
    bridgeFiles = readdirSync(bridges);
  } catch {
    return;
  }
  for (const name of bridgeFiles) {
    const path = join(bridges, name);
    if (BRIDGE_LEFTOVER.test(name)) {
      try {
        if (now - statSync(path).mtimeMs > BRIDGE_LEFTOVER_TTL_MS) rmSync(path, { force: true });
      } catch {
        // best effort
      }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const pid = bridgePid(text);
    if (pid !== undefined && pidIsAlive(pid)) continue;
    try {
      // Only the file judged dead, by its exact text: a gateway that has since started on the same
      // port keeps its new file.
      removeFileIfSame(path, current => current === text, point => seam?.(path, point));
    } catch {
      // best effort
    }
  }
}

/**
 * Whether `folder` holds `mod` and is now marked used, publishing it first when absent.
 *
 * The touch comes after the check and is what claims the folder from another launcher's sweep: a
 * sweep renames an unused folder aside before deleting it and keeps it if it was touched first
 * (`removeFolderIfUnused`). A folder that vanishes between the check and the touch was being swept,
 * so the touch fails with ENOENT and the copy is published again rather than given up on.
 */
function claimCopy(folder: string, mod: ShippedClaudeMod, now: number): boolean {
  for (let attempt = 0; attempt < MAX_REPUBLISH; attempt++) {
    try {
      if (!existsSync(folder)) publishFolderByRename(folder, temp => fill(temp, mod));
      if (!holdsBuild(folder, mod)) {
        if (existsSync(folder)) return false;
        continue;
      }
      const seconds = now / 1000;
      utimesSync(folder, seconds, seconds);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return false;
}

/**
 * Make sure `$CLODEX_HOME/claude-mod/<id>/` holds `mod`, and return that folder. A folder whose
 * files differ from the package (edited, truncated, half-deleted) is left alone and the build is
 * published again as `<id>-1`, `<id>-2`, … . `null` when nothing could be published: the launch
 * then goes on without the mod.
 */
export function materialiseClaudeMod(
  mod: ShippedClaudeMod,
  root: string = getClaudeModHome(),
  now: number = Date.now(),
): MaterialisedClaudeMod | null {
  try {
    mkdirSync(root, { recursive: true });
  } catch {
    return null;
  }
  for (let copy = 0; copy <= MAX_REPAIRS; copy++) {
    const folder = join(root, copy === 0 ? mod.id : `${mod.id}-${copy}`);
    if (claimCopy(folder, mod, now)) {
      sweepClaudeModHome(root, folder, now);
      return { id: mod.id, folder };
    }
  }
  return null;
}

/** Materialise the mod this package ships, if it ships one. */
export function materialiseShippedClaudeMod(): MaterialisedClaudeMod | null {
  const shipped = readShippedClaudeMod();
  return shipped ? materialiseClaudeMod(shipped) : null;
}
