// src/claude-spawn.ts
//
// How `clodex claude` and the `clodex-claude` wrapper start Claude Code on Windows. Imported by
// the wrapper, so it must stay free of anything heavier than `node:fs`/`node:path`.

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { classifyNpmShimText } from './npm-shim.js';

export interface ClaudeSpawnPlan {
  /** The file handed to `child_process.spawn`. */
  file: string;
  /** Whether that spawn goes through `cmd.exe`. */
  shell: boolean;
}

const NATIVE_EXECUTABLE = /\.exe$/i;

/** cmd-shim's `.cmd` is about 300 bytes; anything this large is not one. */
const MAX_FORWARDER_BYTES = 4096;

/**
 * The complete text npm's cmd-shim (8 and 9 write the same) generates in a `.cmd` for a native
 * bin, matched byte for byte apart from the line endings and the run of spaces before `%*`.
 *
 * Nothing is normalized beyond that: cmd.exe keeps a trailing space in `SET dp0=%~dp0 `, so a
 * trimmed comparison would accept an edit that changes what the script does.
 */
const CMD_SHIM_FORWARDER =
  /^@ECHO off\r?\nGOTO start\r?\n:find_dp0\r?\nSET dp0=%~dp0\r?\nEXIT \/b\r?\n:start\r?\nSETLOCAL\r?\nCALL :find_dp0\r?\n"%dp0%\\[^"%$\r\n]+\.exe" +%\*\r?\n?$/;

function readForwarder(path: string): string | null {
  try {
    if (statSync(path).size > MAX_FORWARDER_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The native `.exe` that `target` starts on Windows, or null when there is none to start
 * directly: a native path is returned as given; npm's `.cmd` launcher for a native bin yields
 * the `.exe` it names, read with the patcher's own cmd-shim reader.
 *
 * Skipping a launcher is only safe when running it would have done nothing else, so the `.cmd`
 * must be exactly cmd-shim's text (`CMD_SHIM_FORWARDER`). The npm-shim reader alone finds a
 * forwarding line anywhere in a file, which is right for naming the program to patch but would
 * skip a hand-written `.cmd` that sets variables, exits or calls something around that line.
 *
 * Paths are kept as invoked, never canonicalized: cmd.exe's `%~dp0` is the directory of the path
 * it ran, so a symlinked launcher starts the `.exe` beside the link, and the `.exe` it names is
 * started by that name even if it is itself a link to a differently named file.
 *
 * Null for everything else: a bare launcher name (cmd.exe looks that up itself), any other `.cmd`,
 * npm's legacy `cli.js` launcher (it hands the script to a Node it picks itself), a launcher naming
 * a missing file, and any other file — npm's `.ps1` and extensionless shims included.
 */
export function resolveNativeClaudeExecutable(target: string): string | null {
  if (NATIVE_EXECUTABLE.test(target)) return target;
  // A bare name is cmd.exe's to look up (current directory, then PATH, per its own rules);
  // resolving it against the working directory here could pick a different install. A
  // drive-relative `C:claude.cmd` names a directory, so it is followed like any other path.
  if (!/[\\/]|^[A-Za-z]:/.test(target)) return null;
  const invoked = resolve(target);
  const text = readForwarder(invoked);
  if (text === null || !CMD_SHIM_FORWARDER.test(text)) return null;
  // The same bytes that passed the exact-text check, not a second read an update may have changed.
  const reading = classifyNpmShimText(invoked, text);
  if (reading.kind !== 'target' || !NATIVE_EXECUTABLE.test(reading.target)) return null;
  return isFile(reading.target) ? reading.target : null;
}

/**
 * Decide how to spawn `target` on `platform`.
 *
 * On Windows a native executable is spawned directly with an argv array. A shell would have
 * Node join the file and arguments with spaces into one `cmd.exe` command line with no quoting,
 * so a path containing a space is split, JSON and quoted arguments lose their quotes, an empty
 * argument vanishes, and `%VAR%` is expanded. Only a target that does not resolve to an `.exe`
 * keeps the caller's existing spawn, `unresolvedShell` deciding whether that goes through a
 * shell — Node refuses to spawn a `.cmd`/`.bat` without one.
 *
 * Other platforms spawn `target` as given, without a shell.
 */
export function planClaudeSpawn(
  platform: NodeJS.Platform,
  target: string,
  unresolvedShell: boolean,
): ClaudeSpawnPlan {
  if (platform !== 'win32') return { file: target, shell: false };
  const native = resolveNativeClaudeExecutable(target);
  return native ? { file: native, shell: false } : { file: target, shell: unresolvedShell };
}

/**
 * Whether a Ctrl+C that reached this process should be passed on to the Claude Code child.
 *
 * On Windows it should not. A console Ctrl+C is delivered to every process attached to the
 * console, so a child sharing clodex's console already has it, and libuv implements
 * `kill('SIGINT')` there with `TerminateProcess`: forwarding would kill Claude Code before its
 * own handler ran.
 */
export function forwardsInterruptToChild(platform: NodeJS.Platform): boolean {
  return platform !== 'win32';
}
