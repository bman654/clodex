// The per-model config shape the patcher bakes into Claude Code, and the projection of a
// provider's reasoning levels onto Claude Code's native effort ladder.
//
// Kept as a leaf module with no imports: scripts/probe-patch-mechanism.mjs loads the
// transforms with Node's type stripping, so nothing reachable from patch-transforms.ts may
// pull in the config, registry or provider stack. tests/patcher.test.ts hashes this file
// alongside patch-transforms.ts, because projectNativeEffort shapes the patched bytes.

export interface PatchScriptModelEntry {
  alias?: string;
  /** Further saved aliases of the same model; each resolves exactly like `alias`. */
  moreAliases?: string[];
  context?: number;
  /** Human label for the /model picker, e.g. `GPT-5.6 Sol (OpenAI (ChatGPT))`. */
  display?: string;
  /** Provider reasoning levels projected onto Claude Code's native effort ladder. */
  effort?: PatchScriptEffort;
}

export interface PatchScriptEffort {
  levels: string[];
  defaultLevel: string;
}

/** Real model id (e.g. `clodex:openai-oauth:gpt-5.6-sol`) → alias/context. */
export type PatchScriptModelConfig = Record<string, PatchScriptModelEntry>;

const NATIVE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const BASE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

export function projectNativeEffort(
  effort: PatchScriptEffort | undefined,
): PatchScriptEffort | undefined {
  if (!effort || !Array.isArray(effort.levels) || typeof effort.defaultLevel !== 'string') return undefined;
  const declared = new Set(effort.levels);
  const levels = NATIVE_EFFORT_LEVELS.filter(level => declared.has(level));
  if (!BASE_EFFORT_LEVELS.every(level => declared.has(level))) return undefined;
  if (!levels.some(level => level === effort.defaultLevel)) return undefined;
  // The native client defaults custom identities to high; preserve that contract.
  return { levels, defaultLevel: 'high' };
}
