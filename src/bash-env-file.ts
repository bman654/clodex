// src/bash-env-file.ts — give the commands Claude Code's Bash tool runs the user's own environment.
//
// A proxy-mode launch points Claude Code at clodex's MITM proxy through `HTTPS_PROXY` and friends,
// and those reach every command the Bash tool runs: a `curl` or `npm` would go through the proxy, a
// nested plain `claude` would inherit clodex's mod. `clodex patch` used to rewrite Claude Code's
// child-environment builder to undo that (PATCH 10); a Claude Code that cannot be patched gets the
// same undoing from `CLAUDE_ENV_FILE`, a shell file Claude Code sources before each Bash command.
//
// The file is `env.sh` in the materialised mod folder, the same text for every launch: Claude Code
// copies its text into each Bash command line, where any local user can read it, so it holds no
// values. What a launch changed travels in Claude Code's environment instead, under clodex-private
// names the file reads and then unsets: `CLODEX_BASH_SET_<NAME>` holds the value clodex launched
// with and `CLODEX_BASH_WAS_<NAME>` the one it replaced, each present only when that value is set.
// The file puts a value back only while Bash still sees the launched one (compare-before-revert,
// as PATCH 10), so a value a settings file changed stays theirs; it then sources the user's own env
// file, whose values win. Shell tracing is off while it works, so `set -x` prints none of the
// values it reverts; with tracing on, the shell still prints the user's env-file path as it sources
// that file, and the user's file runs with their tracing restored.
//
// A settings-level `CLAUDE_ENV_FILE` (or a settings-level `CLAUDE_CODE_USE_POWERSHELL_TOOL`)
// replaces this one: Claude Code applies settings `env` blocks after launch, before it reads the
// variable. Such a session's Bash commands keep clodex's proxy and CA, as hooks and MCP servers do,
// from either launcher. clodex does not try to reproduce Claude Code's settings resolution; the fix
// is the user's — drop the setting, or chain their file through the `CLAUDE_ENV_FILE` environment
// variable instead.
//
// Not on Windows: Claude Code also reads the env file as plain `NAME=value` lines for its
// PowerShell tool, a shell file with conditionals fails that reading, and the failure drops every
// variable the user's hooks export for PowerShell. The PowerShell tool can be turned on there
// without any setting clodex sees, so Windows launches get no file. Elsewhere the tool is on only
// when `CLAUDE_CODE_USE_POWERSHELL_TOOL` is truthy, and such a launch gets none either.
//
// The wrapper imports this, so it stays on node built-ins and small local modules.

import { basename, dirname, join, resolve } from 'node:path';
import { isClodexModFolder, MOD_DATA_ENV, MOD_ID_ENV, PLUGIN_DIRS_ENV } from './claude-mod-inject.js';
import { CHILD_NETWORK_ENV_VARS, recordedNetworkEnvChanges } from './network-env.js';

export const CLAUDE_ENV_FILE_ENV = 'CLAUDE_ENV_FILE';
/** The script's name in the mod folder (`claude-mod/env.sh`). */
export const BASH_ENV_SCRIPT = 'env.sh';
export const BASH_SET_PREFIX = 'CLODEX_BASH_SET_';
export const BASH_WAS_PREFIX = 'CLODEX_BASH_WAS_';
const POWERSHELL_TOOL_ENV = 'CLAUDE_CODE_USE_POWERSHELL_TOOL';

/** Variables the launcher set for the mod, and puts back for Bash as they were before it. */
const MOD_VARIABLES = [PLUGIN_DIRS_ENV, MOD_ID_ENV, MOD_DATA_ENV] as const;

/** Every variable the script can put back, in its order. A name outside it is never passed. */
export const BASH_RESTORED_VARIABLES: readonly string[] = [...CHILD_NETWORK_ENV_VARS, ...MOD_VARIABLES, CLAUDE_ENV_FILE_ENV];

/**
 * One variable the script puts back: to `restore` (unset when `null`), only while Bash still sees
 * `launched`, the value the launch gave it (unset when `null`).
 */
export interface BashEnvRevert {
  name: string;
  launched: string | null;
  restore: string | null;
}

/**
 * What a launch changed that Bash should not keep: the network values its contract records, and
 * the mod's variables as they were before the mod was added (`beforeMod`).
 */
export function bashEnvReverts(launchEnv: NodeJS.ProcessEnv, beforeMod: NodeJS.ProcessEnv): BashEnvRevert[] {
  const network = recordedNetworkEnvChanges(launchEnv)
    .map(({ name, injected, original }) => ({ name, launched: injected, restore: original }));
  const mod = MOD_VARIABLES
    .map(name => ({ name, launched: launchEnv[name] ?? null, restore: beforeMod[name] ?? null }))
    .filter(({ launched, restore }) => launched !== restore);
  return [...network, ...mod];
}

/** Claude Code's reading of a boolean variable: `1`, `true`, `yes` or `on`, in any case. */
function isTruthy(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Whether a launch with `env` can be given the script without breaking the PowerShell tool. */
export function launchTakesBashEnvFile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32' && !isTruthy(env[POWERSHELL_TOOL_ENV]);
}

/**
 * `launchEnv` pointed at the mod folder's script, with what it puts back, when the launch can take
 * it (`launchTakesBashEnvFile`); else `launchEnv` itself.
 *
 * @param launchEnv the environment Claude Code is about to get, the mod's variables included
 * @param beforeMod the same environment before the mod's variables were added
 */
export function withBashEnvFile(
  launchEnv: NodeJS.ProcessEnv,
  beforeMod: NodeJS.ProcessEnv,
  modFolder: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!launchTakesBashEnvFile(launchEnv, platform)) return launchEnv;
  const script = join(modFolder, BASH_ENV_SCRIPT);
  const own = launchEnv[CLAUDE_ENV_FILE_ENV];
  // Claude Code reads its env file from its own working directory, which is this one; Bash commands
  // may `cd` anywhere.
  const restore = own === undefined ? null : own === '' ? '' : resolve(own);
  const reverts = [...bashEnvReverts(launchEnv, beforeMod), { name: CLAUDE_ENV_FILE_ENV, launched: script, restore }];
  const next: NodeJS.ProcessEnv = { ...launchEnv, [CLAUDE_ENV_FILE_ENV]: script };
  for (const { name, launched, restore } of reverts) {
    if (launched !== null) next[`${BASH_SET_PREFIX}${name}`] = launched;
    if (restore !== null) next[`${BASH_WAS_PREFIX}${name}`] = restore;
  }
  return next;
}

/** Whether `path` names a clodex mod folder's env script. */
function isClodexEnvScript(path: string, env: NodeJS.ProcessEnv): boolean {
  return basename(path) === BASH_ENV_SCRIPT && isClodexModFolder(dirname(path), env);
}

/**
 * Remove what an earlier clodex launch passed down for its Bash env file, as `scrubInheritedModEnv`
 * does for the mod: its private variables, and `CLAUDE_ENV_FILE` while it still names a clodex
 * script, which goes back to the caller's own file behind it or away. Reached by a launch started
 * outside the Bash tool (a hook, an MCP server, a background session's wrapper), which never ran
 * the script. A launch never chains a clodex script: sourcing would undo another gateway's launch.
 */
export function releaseInheritedBashEnv(
  env: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(next)) {
    if (name.startsWith(BASH_SET_PREFIX) || name.startsWith(BASH_WAS_PREFIX)) delete next[name];
  }
  const value = inherited[CLAUDE_ENV_FILE_ENV];
  if (value === undefined || next[CLAUDE_ENV_FILE_ENV] !== value) return next;
  if (value !== inherited[`${BASH_SET_PREFIX}${CLAUDE_ENV_FILE_ENV}`] && !isClodexEnvScript(value, inherited)) return next;
  const own = inherited[`${BASH_WAS_PREFIX}${CLAUDE_ENV_FILE_ENV}`];
  if (own === undefined || isClodexEnvScript(own, inherited)) delete next[CLAUDE_ENV_FILE_ENV];
  else next[CLAUDE_ENV_FILE_ENV] = own;
  return next;
}
