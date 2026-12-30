// src/claude-mod-launch.ts — clodex's Claude Code mod for `clodex claude` launches.

import { releaseInheritedBashEnv, withBashEnvFile } from './bash-env-file.js';
import { bridgeSeed } from './claude-mod-bridge.js';
import { modelPickerSettings, type PickerLaunch } from './claude-mod-picker.js';
import type { BridgeRead } from '../claude-mod/hooks/tag.js';
import {
  claudeModSetupFailed,
  claudeModSwitchedOff,
  isQueryOnlyLaunch,
  planClaudeMod,
  reachesClaudeModFloor,
  scrubInheritedModEnv,
  withClaudeModEnv,
  type ClaudeModPlan,
} from './claude-mod-inject.js';
import {
  materialiseClaudeMod,
  readShippedClaudeMod,
  type MaterialisedClaudeMod,
} from './claude-mod-package.js';
import { readClaudeVersionForLaunch } from './claude-version-cache.js';
import { loadPreferences } from './config.js';
import { managedModNotice, readManagedModPolicy, type ManagedModPolicy } from './managed-mod-policy.js';
import { launchBinaryPatchState } from './patcher.js';

/**
 * Decide whether this launch of `claudePath` carries the mod, from the switch, the binary's version
 * and patch state, and the shipped mod. The version comes from the cache when the binary is the one
 * it records, and a probe's answer is recorded there, except on a dry run, which writes nothing. A
 * launch that only asks for the version or the help is not probed.
 *
 * `version` is the binary's version as read (null when unknown or not read). `versionFile` is the
 * real path of the file the version was read from (null when none was read,
 * or the file changed while it was asked), for the patch check to pair with that version.
 */
export async function planClaudeModLaunch(
  claudePath: string,
  options: { dryRun?: boolean; args?: readonly string[] } = {},
): Promise<{ plan: ClaudeModPlan; version: string | null; versionFile: string | null }> {
  // Read before the switch: a switched-off launch's advice depends on the version it starts.
  const { version, file: versionFile } = isQueryOnlyLaunch(options.args ?? [])
    ? { version: null, file: null }
    : await readClaudeVersionForLaunch(claudePath, { write: options.dryRun !== true });
  if (claudeModSwitchedOff(process.env, loadPreferences().claudeMod)) {
    return { plan: { kind: 'skip', reason: 'switch-off', version }, version, versionFile };
  }
  // Below the floor nothing is injected, so the patch state (a full hash of a patched binary) is
  // never read there.
  if (version !== null && !reachesClaudeModFloor(version)) {
    return { plan: { kind: 'skip', reason: 'below-floor', version }, version, versionFile };
  }
  const plan = planClaudeMod({
    switchedOff: false,
    version,
    patchState: launchBinaryPatchState(claudePath, version),
    shipped: readShippedClaudeMod(),
  });
  return { plan, version, versionFile };
}

/**
 * Put the planned mod in place for a real launch. `null` when the plan leaves it out, or when it
 * could not be written; the launch goes on without it. A package that carries no usable mod
 * (`no-mod`) is reported as the same failure: the launch wanted it and goes on without it. A mod
 * that is in place but that managed settings will keep Claude Code from running is reported too
 * (`managed-mod-policy.ts`).
 *
 * @param policy the managed settings' policy; read from this machine unless given (tests)
 */
export function prepareClaudeModLaunch(
  plan: ClaudeModPlan,
  report: (message: string) => void,
  policy: () => ManagedModPolicy = readManagedModPolicy,
): MaterialisedClaudeMod | null {
  const mod = plan.kind === 'inject' ? materialiseClaudeMod(plan.mod) : null;
  if (!mod && claudeModSetupFailed(plan)) {
    report('clodex: could not set up clodex\'s Claude Code mod, so agents in this session cannot use '
      + 'clodex models');
  }
  if (mod && plan.kind === 'inject') {
    const notice = managedModNotice(policy(), mod.id, plan.mod.marketplaceDir);
    if (notice !== null) report(`clodex: ${notice}`);
  }
  return mod;
}

/** The `--model` a launch's arguments name, if any. */
export function mainModelArgument(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--') return undefined;
    if (arg === '--model') return args[index + 1];
    if (arg.startsWith('--model=')) return arg.slice('--model='.length);
  }
  return undefined;
}

/**
 * The environment a `clodex claude` launch builds Claude Code's on: this process's own, with what
 * an earlier clodex launcher passed down removed. It is scrubbed BEFORE the launch writes its own
 * values, because afterwards a value the launch wrote (an endpoint launch's window for its launch
 * model) cannot be told from an inherited one it happens to equal.
 */
export function claudeModLaunchBase(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return releaseInheritedBashEnv(scrubInheritedModEnv(inherited), inherited);
}

/**
 * The environment Claude Code is launched with: `childEnv`, built on `claudeModLaunchBase()`, and,
 * when this launch carries the mod, the mod's own.
 *
 * @param bridge the gateway this launch connects the session to, if any: its bridge file, and the
 *   window to seed (the launch model's, which endpoint launches already set — `launchSetWindow`,
 *   claimed when it is still the value the launch wrote — or one read from the bridge file, seeded
 *   only where no caller set a window)
 * @param proxy a proxy-mode launch: one that carries the mod also gets the Bash env file
 *   (`bash-env-file.ts`), so the commands its Bash tool runs do not go through clodex's proxy. It
 *   replaces the patch's own, so a launch without the mod gets none.
 */
export function claudeModLaunchEnv(
  childEnv: NodeJS.ProcessEnv,
  mod: MaterialisedClaudeMod | null,
  bridge: { path?: string; seed: number | undefined; launchSetWindow?: boolean },
  proxy = false,
): NodeJS.ProcessEnv {
  if (!mod) return childEnv;
  const withMod = withClaudeModEnv(childEnv, {
    folder: mod.folder,
    id: mod.id,
    ...(bridge.path === undefined ? {} : { bridgePath: bridge.path }),
    ...(bridge.seed === undefined ? {} : { seed: bridge.seed }),
    ...(bridge.launchSetWindow === true ? { launchSetWindow: true } : {}),
  });
  return proxy ? withBashEnvFile(withMod, childEnv, mod.folder) : withMod;
}

/**
 * The window an endpoint launch already set for its launch model. It is seeded without reading the
 * bridge, and is right by construction: the launch writes `CLAUDE_CODE_MAX_CONTEXT_TOKENS` itself,
 * mod or no mod, so the seed only marks that value as clodex's. The mod moves it only while it
 * routes by the bridge, which it judges itself on every hook; with no live bridge on the session's
 * port (the gateway could not publish, or the direct Anthropic-format branch has none) it leaves the
 * launch's own value alone.
 */
export function launchWindowOf(env: NodeJS.ProcessEnv): number | undefined {
  const window = Number(env['CLAUDE_CODE_MAX_CONTEXT_TOKENS']);
  return Number.isInteger(window) && window > 0 ? window : undefined;
}

/**
 * The window a proxy-mode launch seeds: its `--model`'s route window, else the base window; none
 * unless the mod would route by the bridge in a session started with the child's environment
 * (`bridge` is `readLiveBridge`'s answer for it).
 */
export function proxyLaunchSeed(
  bridge: BridgeRead | undefined,
  claudeArgs: readonly string[],
): number | undefined {
  return bridge === undefined ? undefined : bridgeSeed(bridge, mainModelArgument(claudeArgs));
}

/**
 * A proxy-mode launch's `/model` picker rows (`claude-mod-picker.ts`), from the same bridge read as
 * its window seed, for `withPluginDirArg` to ask for where it places `--settings`. `trace` hears why
 * the user's own rows could not be merged, or why no rows were passed.
 */
export function proxyLaunchPickerArg(
  bridge: BridgeRead | undefined,
  childEnv: NodeJS.ProcessEnv,
  trace: (message: string) => void = () => {},
  webFetch = false,
): (launch: PickerLaunch) => string | undefined {
  return launch => {
    const picker = modelPickerSettings(bridge, childEnv, launch, webFetch);
    if (picker.note !== null) {
      try {
        trace(picker.note);
      } catch {
        // A trace log that cannot be written never stops the launch.
      }
    }
    return picker.value;
  };
}
