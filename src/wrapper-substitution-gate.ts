// src/wrapper-substitution-gate.ts — when VS Code's own Claude Code runs instead of clodex's
// patched copy.
//
// In proxy mode the wrapper used to swap the extension's bundled Claude Code for the copy
// `clodex patch` produced from the same bytes (`wrapper-target.ts`). The patched copy does two
// things: it routes agents to clodex models, and it gives the commands Claude Code runs the user's
// own network settings (PATCH 10). Once a launch of the extension's own binary does both — the mod
// loaded, with a bridge it will route by, and the Bash env file (`bash-env-file.ts`) — that launch
// runs instead. Anything less keeps the patched copy, where there is one.
//
// The gate checks only what clodex controls. Claude Code settings that set CLAUDE_ENV_FILE or turn
// on the PowerShell tool replace the script after launch, here as from `clodex claude`; that is a
// documented limitation (`.claude/docs/launch-and-wrapper.md`), not something this gate re-derives.

import { statSync } from 'node:fs';
import { CLAUDE_ENV_FILE_ENV } from './bash-env-file.js';
import { MOD_DATA_ENV } from './claude-mod-inject.js';
import { readBridgeFile } from './claude-mod-bridge.js';
import type { ServerRuntimeState } from './server-runtime.js';
import type { WrapperLaunch } from './wrapper-claude-mod.js';

/**
 * Whether `launch`, prepared for the handed-in binary as it is, replaces the patched copy: the
 * binary reports its version, and the launch loads the mod, gives Bash the env file as a
 * regular file, and names this proxy server's bridge file, which the mod's own reading accepts.
 *
 * A server from before the mod publishes no bridge file, and there the patched copy is what routes
 * agents to clodex models. A Windows launch never gets the env file (`launchTakesBashEnvFile`), so
 * there the patched copy keeps restoring the user's settings for Bash and PowerShell commands.
 */
export function modReplacesPatchedCopy(
  launch: WrapperLaunch,
  state: ServerRuntimeState | null,
): boolean {
  if (state?.mode !== 'proxy' || !launch.modLoaded || !launch.bashEnvFile) return false;
  // The plan gives the mod to a binary of unknown version; the patched copy is the surer route there.
  if (launch.version === null) return false;
  const script = launch.env[CLAUDE_ENV_FILE_ENV];
  if (script === undefined || !isRegularFile(script)) return false;
  const path = launch.env[MOD_DATA_ENV];
  const bridge = path === undefined ? undefined : readBridgeFile(path);
  return bridge?.mode === 'proxy' && bridge.port === state.port && bridge.pid === state.pid;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
