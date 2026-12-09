// src/patch-deprecation.ts — what `clodex patch` tells the user on Claude Code versions its
// replacement, clodex's Claude Code mod, covers.
//
// From Claude Code 2.1.324 every clodex launcher loads the mod instead, except into a binary that
// carries a clodex patch, and from 2.1.339 the builds are AOT-compiled and hold no JavaScript to
// patch at all (issue #356). Every line here follows the mod switch, so none of them says the mod
// is loaded when the user has switched it off.

import * as p from '@clack/prompts';
import {
  CLAUDE_MOD_FLOOR,
  claudeModSwitchedOffAdvice,
  readClaudeModSwitch,
  reachesClaudeModFloor,
} from './claude-mod-inject.js';
import { loadPreferences } from './config.js';
import { getConfigPath } from './paths.js';

export const PATCH_DEPRECATED_NOTICE =
  '`clodex patch` is deprecated and will be removed in a future release.';

type ClaudeModSwitchNotice = { kind: 'on' } | { kind: 'off'; advice: string };

/** The mod switch, and with it off, how to switch it back on (`claudeModSwitchedOffAdvice`). */
function currentClaudeModSwitch(): ClaudeModSwitchNotice {
  const modSwitch = readClaudeModSwitch(process.env, loadPreferences().claudeMod);
  if (modSwitch.kind === 'on') return modSwitch;
  const advice = claudeModSwitchedOffAdvice(modSwitch, getConfigPath());
  return { kind: 'off', advice: `${advice.charAt(0).toUpperCase()}${advice.slice(1)}` };
}

/**
 * The whole answer to `clodex patch` on an AOT-compiled build; nothing is written. `version` is
 * null when the build did not answer `--version`, and the file is named instead.
 *
 * The mod is promised only for what the launcher actually decides at each launch — the binary it
 * starts and its version — never for this patch target, which a launcher may not be the one to run.
 */
export function reportAotPatchTarget(target: { version: string | null; binaryPath: string }): void {
  const subject = target.version === null
    ? `The Claude Code at ${target.binaryPath}`
    : `Claude Code ${target.version}`;
  p.log.info(`${subject} is compiled ahead of time and contains no JavaScript to patch.`);
  const modSwitch = currentClaudeModSwitch();
  if (modSwitch.kind === 'on') {
    p.log.info(
      'No patch is needed: clodex loads its Claude Code mod automatically when `clodex claude` or '
      + `\`clodex-claude\` launches Claude Code ${CLAUDE_MOD_FLOOR} or newer, and warns at launch if `
      + `it cannot. If a \`clodex server\` `
      + 'started before you updated clodex is still running, restart it once so agents can use '
      + 'clodex models.',
    );
  } else {
    p.log.warn(modSwitch.advice);
  }
  p.log.warn(PATCH_DEPRECATED_NOTICE);
}

/** Said after `clodex patch` leaves a binary patched that the mod would otherwise cover. */
export function warnPatchDeprecatedForVersion(version: string): void {
  if (!reachesClaudeModFloor(version)) return;
  const modSwitch = currentClaudeModSwitch();
  if (modSwitch.kind === 'on') {
    p.log.warn(
      'clodex loads its Claude Code mod automatically when `clodex claude` or `clodex-claude` '
      + `launches Claude Code ${CLAUDE_MOD_FLOOR} or newer, and warns at launch if it cannot, but it `
      + 'never loads the mod into a binary that carries a clodex patch, as this one now does. Run `clodex patch --restore` to return Claude Code to '
      + 'stock so the mod can load instead.',
    );
  } else {
    p.log.warn(modSwitch.advice);
  }
  p.log.warn(PATCH_DEPRECATED_NOTICE);
}
