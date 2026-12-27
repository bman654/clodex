// src/wrapper-claude-mod.ts — clodex's Claude Code mod for launches through the `clodex-claude`
// wrapper (T3 Code, Agent SDK hosts, VS Code, the Windows launcher).
//
// The wrapper runs for every spawned agent process, so this costs a few small file reads, a
// `--version` probe (25-70 ms) only the first time a binary is seen (`claude-version-cache.ts`),
// and a full hash only for a binary the size of the recorded patched one.

import { existsSync, statSync } from 'node:fs';
import { launchTakesBashEnvFile, releaseInheritedBashEnv, withBashEnvFile } from './bash-env-file.js';
import { bridgeFilePath, bridgeSeed, readLiveBridge } from './claude-mod-bridge.js';
import {
  claudeModSetupFailed,
  claudeModSwitchedOff,
  claudeModSwitchedOffAdvice,
  isQueryOnlyLaunch,
  planClaudeMod,
  reachesClaudeModFloor,
  readClaudeModSwitch,
  scrubInheritedModEnv,
  withClaudeModEnv,
  withPluginDirArg,
  type ClaudeModPlan,
} from './claude-mod-inject.js';
import { materialiseClaudeMod, readShippedClaudeMod } from './claude-mod-package.js';
import { modelPickerSettings, type PickerLaunch } from './claude-mod-picker.js';
import { planClaudeSpawn } from './claude-spawn.js';
import { cachedClaudeVersion, claudeVersionForLaunch } from './claude-version-cache.js';
import { loadPreferences } from './config.js';
import { managedModNotice, readManagedModPolicy, type ManagedModPolicy } from './managed-mod-policy.js';
import { getConfigPath } from './paths.js';
import { sha256File } from './patch-backup.js';
import { readPatchManifest } from './patch-manifest.js';
import type { ServerRuntimeState } from './server-runtime.js';
import { WRAPPER_FALLBACK_PATCH_ADVICE, type WrapperTargetReason } from './wrapper-target.js';

export const SERVER_PREDATES_MOD_NOTICE = 'clodex-claude: the running clodex server predates this clodex; '
  + 'restart it to use clodex models in agents';

/** The wording `clodex claude` reports for the same failure (`prepareClaudeModLaunch`). */
export const MOD_SETUP_FAILED_NOTICE = 'clodex-claude: could not set up clodex\'s Claude Code mod, so agents in '
  + 'this session cannot use clodex models';

/**
 * Substitution verdicts that settle the question without reading the file again: the selector
 * verified the bytes it launches as the patched install, or found the handed-in bytes to be neither
 * the patched nor the pristine ones (`handed-in-not-recorded-pristine`), or hashed them as the
 * pristine source before the patched install failed verification. Every other verdict — the
 * handed-in file being the manifest's own target, a missing or unreadable manifest or install, a
 * change mid-check — says nothing about the bytes being launched, which may still be the patched
 * install, so those fall through to the size and hash check.
 */
const SETTLED: ReadonlyMap<WrapperTargetReason, boolean> = new Map([
  ['verified-patched-install', true],
  ['handed-in-already-patched', true],
  ['handed-in-not-recorded-pristine', false],
  ['patched-install-verification-failed', false],
]);

/**
 * Whether the binary carries clodex's patch: the VS Code selector's verdict where it settled that,
 * else the file the launch actually starts — on Windows the `.exe` behind npm's `.cmd` launcher —
 * compared with the recorded patched install by size, and by hash only when the size matches.
 */
export function wrapperBinaryIsPatched(path: string, substitution: WrapperTargetReason | undefined): boolean {
  const settled = substitution === undefined ? undefined : SETTLED.get(substitution);
  if (settled !== undefined) return settled;
  try {
    const manifest = readPatchManifest();
    if (!manifest?.patchedSha256) return false;
    const started = planClaudeSpawn(process.platform, path, false).file;
    if (statSync(started).size !== manifest.patchedSize) return false;
    return sha256File(started) === manifest.patchedSha256;
  } catch {
    return false;
  }
}

export interface WrapperLaunch {
  env: NodeJS.ProcessEnv;
  args: string[];
  plan: ClaudeModPlan;
  /** The mod was put in place and this launch loads it; false when the plan left it out or it failed. */
  modLoaded: boolean;
  /** The launch wanted the mod but goes on without it (`claudeModSetupFailed`). */
  modSetupFailed: boolean;
  /** The mod is loaded but the server it connects to published no bridge file. */
  serverPredatesMod: boolean;
  /** The launch's Bash commands get the user's own environment back (`bash-env-file.ts`). */
  bashEnvFile: boolean;
  /**
   * Why a proxy-mode launch's `/model` picker rows were passed without the user's own, or not passed
   * at all (`claude-mod-picker.ts`); `null` when nothing needs saying.
   */
  pickerNote: string | null;
  /** The binary's version, as the plan read it; `null` when unknown or not read. */
  version: string | null;
  /**
   * Why Claude Code will not run the loaded mod: managed settings allow only managed mods and do not
   * enable this build (`managed-mod-policy.ts`). `null` when the mod is not loaded, or nothing stops
   * it. Reads the managed settings when called, so a launch that will not print it reads nothing.
   */
  managedModNotice: () => string | null;
}

/**
 * The environment and arguments the wrapper starts Claude Code with: whatever an earlier clodex
 * launcher passed down removed, then the mod's own when this launch carries it. A launch the mod
 * cannot be set up for goes on without it.
 */
export async function wrapperClaudeModLaunch(options: {
  claudePath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  inherited: NodeJS.ProcessEnv;
  state: ServerRuntimeState | null;
  substitution: WrapperTargetReason | undefined;
  /** The managed settings' policy; read from this machine unless given (tests). */
  managedPolicy?: () => ManagedModPolicy;
}): Promise<WrapperLaunch> {
  const env = releaseInheritedBashEnv(scrubInheritedModEnv(options.env, options.inherited), options.inherited);
  const { plan, version } = await decide(options);
  const mod = plan.kind === 'inject' ? materialiseClaudeMod(plan.mod) : null;
  if (!mod) {
    return {
      env,
      args: [...options.args],
      plan,
      modLoaded: false,
      modSetupFailed: claudeModSetupFailed(plan),
      serverPredatesMod: false,
      bashEnvFile: false,
      pickerNote: null,
      version,
      managedModNotice: () => null,
    };
  }
  const bridgePath = options.state ? bridgeFilePath(options.state.mode, options.state.port, options.inherited) : undefined;
  const bridge = bridgePath === undefined ? undefined : readLiveBridge(bridgePath, env);
  const seed = bridge === undefined ? undefined : bridgeSeed(bridge);
  const withMod = withClaudeModEnv(env, {
    folder: mod.folder,
    id: mod.id,
    ...(bridgePath === undefined ? {} : { bridgePath }),
    ...(seed === undefined ? {} : { seed }),
  });
  // A proxy-mode launch's Bash commands get the user's own network settings back. The mod replaces
  // the patch, which did that itself.
  const bashEnvFile = options.state?.mode === 'proxy' && launchTakesBashEnvFile(withMod);
  // A proxy-mode launch's `/model` picker gets a row for each advertised route, as the patch gave it.
  // They travel with `--plugin-dir`, so a launch that gets no argument gets no rows.
  let pickerNote: string | null = null;
  const pickerArg = options.state?.mode === 'proxy'
    ? (launch: PickerLaunch) => {
      const picker = modelPickerSettings(bridge, env, launch, options.state?.webFetch);
      pickerNote = picker.note;
      return picker.value;
    }
    : undefined;
  // A binary that did not answer as Claude Code (an unknown version) gets the mod through the
  // environment only: its argv is never edited, since `--plugin-dir` in front of another program's
  // arguments (a `node` running a script, say) breaks it.
  const args = version === null ? [...options.args] : withPluginDirArg(options.args, mod.folder, pickerArg);
  return {
    env: bashEnvFile ? withBashEnvFile(withMod, env, mod.folder) : withMod,
    args,
    plan,
    modLoaded: true,
    modSetupFailed: false,
    serverPredatesMod: bridgePath !== undefined && !existsSync(bridgePath),
    bashEnvFile,
    pickerNote,
    version,
    managedModNotice: () => (plan.kind === 'inject'
      ? managedModNotice((options.managedPolicy ?? readManagedModPolicy)(), mod.id, plan.mod.marketplaceDir)
      : null),
  };
}

function configuredSwitch(): unknown {
  try {
    return loadPreferences().claudeMod;
  } catch {
    return undefined;
  }
}

/**
 * The remedy the VS Code fallback notice gives a launch the mod is not loaded into. The patch is
 * the answer only below the mod's floor. From the floor:
 *  - with the mod switched off, the remedy is switching it back on;
 *  - with it on but not set up (`inject` not loaded, `no-mod`), `MOD_SETUP_FAILED_NOTICE` speaks,
 *    and with it left out of a patched binary there is no patch to advise either: no remedy.
 * A version that cannot be read is taken as at the floor, as the plan takes it: patch advice is
 * wrong on every release the mod covers, and with the switch on this launch would carry the mod.
 * A switched-off plan's version comes from the version cache alone, never a probe, so this advice
 * never holds up the chat; a cache miss is an unknown version.
 */
export function wrapperFallbackAdvice(
  launch: Pick<WrapperLaunch, 'plan'>,
  inherited: NodeJS.ProcessEnv,
): string | null {
  const { plan } = launch;
  if (plan.kind === 'skip' && plan.reason === 'below-floor') return WRAPPER_FALLBACK_PATCH_ADVICE;
  if (plan.kind !== 'skip' || plan.reason !== 'switch-off') return null;
  if (!reachesClaudeModFloor(plan.version)) return WRAPPER_FALLBACK_PATCH_ADVICE;
  const modSwitch = readClaudeModSwitch(inherited, configuredSwitch());
  return modSwitch.kind === 'off' ? claudeModSwitchedOffAdvice(modSwitch, getConfigPath(inherited)) : null;
}

async function decide(options: {
  claudePath: string;
  args: readonly string[];
  inherited: NodeJS.ProcessEnv;
  substitution: WrapperTargetReason | undefined;
}): Promise<{ plan: ClaudeModPlan; version: string | null }> {
  // Switched off, the version only picks the fallback notice's advice: read from the cache, never
  // probed, so a stalling `--version` cannot hold up the launch (`wrapperFallbackAdvice`). The
  // launch reports the same cached version; the substitution gate never reads it here, since a
  // switched-off launch does not load the mod.
  if (claudeModSwitchedOff(options.inherited, configuredSwitch())) {
    const version = cachedClaudeVersion(options.claudePath);
    return { plan: { kind: 'skip', reason: 'switch-off', version }, version };
  }
  const version = isQueryOnlyLaunch(options.args) ? null : await claudeVersionForLaunch(options.claudePath);
  if (version !== null && !reachesClaudeModFloor(version)) return { plan: { kind: 'skip', reason: 'below-floor', version }, version };
  const plan = planClaudeMod({
    switchedOff: false,
    version,
    patchState: wrapperBinaryIsPatched(options.claudePath, options.substitution) ? 'current' : 'not-patched',
    shipped: readShippedClaudeMod(),
  });
  return { plan, version };
}
