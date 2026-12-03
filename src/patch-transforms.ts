// src/patch-transforms.ts — clodex patch transforms, applied in-process.
//
// Ported from the relay-ai scripts/patch-custom-models wrapper, originally run
// as a tweakcc `adhoc-patch --script` inside tweakcc's sandbox (with the Claude
// Code source as global `js`). Now a pure function: patcher.ts reads every
// JavaScript module out of the binary, calls `applyClodexPatches`, and publishes
// the result itself (`bun-bundle.ts`); tweakcc's `writeContent` is used only to
// resize the binary's Bun section. The patch sites and
// their regex/replacement logic are unchanged — they are hard-won; do not
// "improve" them.
//
// Inspired by https://github.com/East-rayyy/claude-alias-patch (MIT); this is a
// from-scratch reimplementation with a different patch mechanism and an added
// per-model context window patch.
//
// The ALIAS is the model's identity inside the binary: for any entry that
// defines one, the alias (not the canonical `clodex:<provider>:<model>` id) is
// what lands in the Agent-tool enum, the known-alias validator, the /model
// picker, and the context-window table — so `model: sol` in agent/skill
// frontmatter validates. Entries with no alias fall back to their canonical id
// as the identity (they still join the enum, validator, and context table, but
// skip the resolver and /model picker patches).

import { isReservedModelAlias } from './model-aliases.js';
import {
  CHILD_NETWORK_ENV_VARS,
  NETWORK_ENV_CONTRACT_VAR,
} from './network-env.js';

/**
 * Version of the transform set below — NOT of the patch-state manifest, whose
 * shape is unrelated. It is folded into `computePatchConfigHash`, so bumping it
 * is what makes an existing install read as `stale-config` and repatch.
 *
 * IMPORTANT: bump this whenever the transform set changes materially — adding or
 * removing a PATCH site, or changing a site's regex, replacement, or ordering —
 * and whenever a binary an older clodex produced has to be replaced rather than
 * left alone. Without a bump, users whose favorites are unchanged keep the OLD
 * patch forever and never receive the new transforms, silently.
 * `tests/patcher.test.ts` pins a hash of the transform inputs to force that
 * decision to be made rather than forgotten.
 *
 * 10 — the transforms are unchanged, but the way the patched bundle is written
 * back into the binary is not: clodex 2.8.1 and earlier let tweakcc rebuild the
 * Bun blob, dropping structures Bun 1.4.1 needs and leaving a patched module's
 * stale bytecode in place. Any binary written by that mechanism has to be
 * replaced rather than read as current.
 *
 * Note what the bump does NOT do: it cannot rescue an install whose patched binary
 * no longer STARTS, because `clodex patch` resolves the version by executing the
 * binary and then fails at `version-unknown` long before the staleness check.
 * Those users need `clodex patch --restore`, which reads the version from the
 * manifest instead, and then a fresh `clodex patch`. Measured, that is the two
 * arm64 Linux builds of 2.1.246, the only ones any leg here executes; macOS
 * refused rather than publishing, so it left nothing broken, and what a
 * 2.8.1-patched Windows binary does is not measured. The bump is for every install
 * that still starts: a patch written the old way carries stale bytecode beside
 * patched source, and on 2.1.246 that stale bytecode runs.
 *
 * 11 — two sites stopped recognising Claude Code 2.1.257, each on all eight
 * published builds. PATCH 7's anchor hardcoded the context-window resolver's
 * parameter NAMES, and 2.1.257 minified the same function as `(e,n)` instead of
 * `(e,t)`. PATCH 10 required the child-env builder to spell every one of five
 * scrubbed environment variable names, and 2.1.257 replaced a run of per-name
 * reads with a set-membership test that spells `CLAUDE_BG_PTY_AUTH` nowhere.
 * An install patched by an older clodex is not wrong, but it was produced by a
 * transform set whose anchors are narrower, so it re-reads as stale rather than
 * current.
 *
 * 12 — PATCH 10 stopped recognising Claude Code 2.1.260 on all eight published
 * builds. Its head anchor spelled the remote-mode check as a call wrapping a
 * `process.env` read, `<fn>(process.env.CLAUDE_CODE_REMOTE)?`; 2.1.260 reads the
 * flag off the typed env accessor and compares it directly
 * (`i=a.CLAUDE_CODE_REMOTE===!0`), so neither the call nor the `process.env.`
 * prefix survives. The head now also accepts `getAgentProxyEnv` — the agent-proxy
 * env the builder folds into the child's environment — and tolerates that name
 * being destructured. The old ternary is kept as the alternative, because the
 * 2.1.238 builder reaches the same env through a helper and spells the name
 * nowhere.
 *
 * Unlike 10 and 11, this bump rescues nobody by itself: on all 19 measured
 * pre-2.1.260 bundles the version-12 output is byte-identical to version 11's, so
 * the repatch it forces reproduces the same bytes; and an install already on
 * 2.1.260 was never patched at all (`applyClodexPatches` throws before anything is
 * written) and re-reads as stale from the version comparison regardless. It is
 * bumped because the rule above says a changed anchor is bumped — an install
 * patched by an older clodex is not wrong, but it was produced by a transform set
 * whose anchors are narrower, so it re-reads as stale rather than current.
 *
 * 14 — PATCH 11 is new, and it is the first site added since the /model picker
 * gained a second builder. Claude Code assembles the picker from a served model
 * catalog when the account is served one, and only falls back to the hardcoded
 * builder PATCH 5 patches when it is not; on a served account every row PATCH 5
 * injects is unreachable and /model shows no clodex model at all. Existing
 * installs have to repatch to receive the new site, which is exactly what the
 * bump is for.
 *
 * 15 — PATCH 10 stopped recognising Claude Code 2.1.290 on all eight published
 * builds. Its tail was tied by back-reference to the FIRST variable declared after
 * the passthrough early-out, which through 2.1.289 was always the merged copy the
 * builder returns. 2.1.290 lays the settings env for children over a base copy
 * before the early-out and then declares an overlay first and the returned copy
 * second (`let Z={...r,...m},E={...i};…return E}`), so the tail looked for
 * `return Z}` and found none. The tail may now bind any declarator of that same
 * statement, the first preferred. Like 12, this bump rescues nobody by itself: on
 * every measured pre-2.1.290 bundle the output is byte-identical to version 14's,
 * and a 2.1.290 install was never patched. It is bumped because the anchor changed.
 *
 * 16 — PATCH 10 stopped recognising Claude Code 2.1.304. The child-env builder
 * gained an optional parameter (`function is(e){`), a base env that the parent's
 * `process.env` is spread over (`i={...e,...process.env}`), so the head, which
 * admitted only a zero-arg `function X(){`, and the `{...process.env` body check
 * both refused it. The head now admits one plain parameter and the body check
 * asks only that the body spread `...process.env`. The restored env is spread over
 * the parameter, so a key the restore removes shows the base's value through. On
 * 2.1.304 the Bash tool passes such a base whose values reach the child: the
 * shell snapshot's exports, collected under the desktop host. On the clodex-only
 * path they cannot recover clodex's values, because the snapshot shell is spawned
 * with this builder's restored env and its exports keep only names the builder
 * leaves unset when they are parsed. That is a property of Claude Code's callers,
 * not something this transform enforces. Every measured bundle without the
 * parameter matches exactly as under version 15.
 *
 * 17 — PATCH 1 stopped recognising Claude Code 2.1.314 on all eight published
 * builds. The Agent tool's model enum no longer carries its array inline: the
 * array is a constant exported from another module and the schema passes it by
 * name (`model:F(dmi)`), so the anchor, which required a literal
 * `["sonnet","opus","haiku"…]` inside the call, matched nothing. The bare-name
 * form is now rewritten to spread the constant. Like 15 and 16, this bump
 * rescues nobody by itself: on all 81 measured bundles from 2.1.238 to 2.1.304
 * the output is byte-identical to version 16's, and a 2.1.314 install was
 * never patched. It is bumped because the anchor changed.
 *
 * 18 — PATCH 10 stopped recognising Claude Code 2.1.321 on all eight published
 * builds. The child-env builder's three env sources moved into a helper that
 * returns `{proxyEnv,settingsEnvForChildren,ownEnv:process.env}`, and the builder
 * destructures them, so it spells neither `getAgentProxyEnv` (the head's pin) nor
 * `...process.env` (the body check), and its returned copy is chosen by a
 * condition rather than opened with `{` (the tail). The head now also accepts the
 * destructured `proxyEnv:` key, the tail accepts a conditional initializer, and the
 * destructured `ownEnv` binding is redirected to the restored env, because the
 * parent env now reaches the copy through it rather than through a `process.env`
 * read. On all 88 distinct measured bundles from 2.1.208 to 2.1.314 the output is
 * byte-identical to version 17's, and a 2.1.321 install was never patched. It is
 * bumped because the anchor and the replacement changed.
 *
 * 19 — PATCH 8a stopped recognising Claude Code 2.1.323 on all eight published
 * builds, and because it is a required effort patch `clodex patch` refused the
 * install. The plain effort gate now accepts a `{model,capabilities}` entry as
 * well as an id, so it binds the id first (`let n=hge(e);if(Gqr(n))return!1;`),
 * and the anchor required the denylist check to open the body. The three effort
 * anchors now also accept that leading binding when its normalizer returns the id,
 * and the injected lookup reads the binding, because `String(entry)` would miss
 * the table. On all 96 distinct measured bundles from 2.1.208 to 2.1.321 the
 * output is byte-identical to version 18's, and a 2.1.323 install was never
 * patched. It is bumped because the anchor and the replacement changed.
 *
 * 20 — PATCH 7 stopped recognising Claude Code 2.1.325 on all eight published
 * builds, and because it is required `clodex patch` refused the install. The
 * context-window resolver was split: the inner function now reads the env
 * override itself, and the function every consumer calls became a
 * three-parameter wrapper whose defaulted options object feeds the
 * long-context-credits clamp. The anchor now also accepts that wrapper and
 * injects at its top, which keeps the lookup ahead of both the env override and
 * the clamp, as before. The clamp's second application, which used to re-run the
 * unpatched inner resolver, now reads the window stored in the model-facts
 * record, and both the compaction window and the hard blocking limit go through
 * it; beside the wrapper, PATCH 7 now also exempts table models there. On all 104 distinct measured
 * bundles from 2.1.208 to 2.1.323 the output is byte-identical to version 19's,
 * and a 2.1.325 install was never patched. It is bumped because the anchor and
 * the replacement changed.
 *
 * 21 — PATCH 7 and PATCH 10 both stopped recognising Claude Code 2.1.335 on all
 * eight published builds, and because both are required `clodex patch` refused
 * the install. PATCH 7's wrapper lost the default on its options object and
 * reads it through optional chaining
 * (`function jh(e,n,r){let g=sB(e,n,r?.context1mBeta??qft(e));…}`), so the
 * anchor, which required the `={context1mBeta:…,longContextCredits:…}` default,
 * matched nothing; the default is now optional and the body may read the object
 * either way. PATCH 10's child-env builder now calls a token-registration
 * helper before its opening `let` (`function qs(e){b();let{proxyEnv:n,…`), and
 * the head required the `let` first; zero-argument calls are now admitted there.
 * On all 115 measured bundle files of 42 releases from 2.1.208 to 2.1.325, and
 * on the darwin-arm64, linux-x64 and win32-x64 builds of 2.1.334, the output is
 * byte-identical to version 20's, and a 2.1.335 install was never patched. It
 * is bumped because the anchors changed.
 */
export const PATCH_TRANSFORMS_VERSION = 21;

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

export type PatchSiteStatus = 'OK' | 'SKIP' | 'FAIL';

export interface PatchSiteResult {
  status: PatchSiteStatus;
  name: string;
  extra?: string;
}

export interface ApplyPatchesOutcome {
  /** The patched Claude Code source. */
  content: string;
  /** Per-site outcome, in patch order. */
  results: PatchSiteResult[];
}

/**
 * Thrown when a required patch site fails (or the config is invalid). Carries
 * the per-site results collected up to the failure so `--trace` can report
 * exactly what the sandboxed script used to print.
 */
export class PatchApplyError extends Error {
  readonly results: PatchSiteResult[];
  constructor(message: string, results: PatchSiteResult[]) {
    super(message);
    this.name = 'PatchApplyError';
    this.results = results;
  }
}

/** One report line, same format the tweakcc-sandbox script wrote to stderr. */
export function formatPatchSiteLine(result: PatchSiteResult): string {
  return '  ' + result.status.padEnd(4) + ' ' + result.name + (result.extra ? ' — ' + result.extra : '');
}

/**
 * Apply the clodex patch sites (PATCH 1–11) to the Claude Code source.
 * Pure: source string in → patched string + per-site results out. Throws
 * `PatchApplyError` when the config is invalid or a required site fails —
 * nothing should be written to the binary in that case.
 */
export function applyClodexPatches(source: string, config: PatchScriptModelConfig): ApplyPatchesOutcome {
  let js = source;
  const MODEL_CONFIG = config;

  // ---- derive helpers ------------------------------------------------------
  // alias -> model id (only for entries that define an alias)
  const ALIAS_TO_ID: Record<string, string> = Object.create(null);
  // The name Claude Code knows a model by: its alias when it has one, else its
  // canonical id. This single value is used for the Agent-tool enum, the
  // known-alias validator, the /model picker value, and the context-window table,
  // so the name the binary validates == the name it sends upstream == the name
  // the proxy echoes back == the key its context window is stored under.
  const IDENTITIES: string[] = [];
  // identity -> human label for the /model picker (falls back at use site)
  const DISPLAY_BY_IDENTITY: Record<string, string> = Object.create(null);
  // lowercased alias AND id -> context-window tokens (only for models that set it)
  const CONTEXT_BY_KEY: Record<string, number> = Object.create(null);
  // lowercased alias AND id for every configured model. Capability verdicts
  // must distinguish configured-false from an unknown identity that may use
  // the native fallback.
  const CONFIGURED_CAPABILITY_KEYS = new Set<string>();
  // lowercased alias AND id -> effort metadata for Claude Code's capability gates.
  const EFFORT_BY_KEY = Object.create(null) as Record<
    string,
    PatchScriptModelEntry['effort']
  >;

  const report: PatchSiteResult[] = [];
  const fail = (message: string): never => {
    throw new PatchApplyError(message, report);
  };
  const capabilityKeys = (value: string): string[] => {
    const normalized = value.trim().toLowerCase();
    const bare = normalized.replace(/\[1m\]$/i, '');
    return [...new Set([bare, `${bare}[1m]`])];
  };
  const registerCapabilityKeys = (value: string): void => {
    for (const key of capabilityKeys(value)) {
      CONFIGURED_CAPABILITY_KEYS.add(key);
    }
  };

  for (const [id, value] of Object.entries(MODEL_CONFIG)) {
    const spec: PatchScriptModelEntry = value && typeof value === 'object' ? value : { alias: value as unknown as string };
    const aliasNames = spec.alias === undefined
      ? []
      : [String(spec.alias), ...(spec.moreAliases ?? []).map(String)];
    for (const name of aliasNames) {
      const a = name.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]*(\[1m\])?$/.test(a)) {
        fail('clodex patch: alias "' + name + '" is not a safe lowercase alias');
      }
      if (isReservedModelAlias(a)) {
        fail('clodex patch: reserved alias "' + a + '" cannot be reassigned');
      }
      ALIAS_TO_ID[a] = String(id);
      IDENTITIES.push(a);
      if (spec.display) DISPLAY_BY_IDENTITY[a] = String(spec.display);
      registerCapabilityKeys(name);
    }
    if (aliasNames.length === 0) {
      IDENTITIES.push(String(id));
      if (spec.display) DISPLAY_BY_IDENTITY[String(id)] = String(spec.display);
    }
    registerCapabilityKeys(String(id));

    if (spec.context !== undefined) {
      const n = Number(spec.context);
      if (!Number.isInteger(n) || n <= 0) {
        fail('clodex patch: context for "' + id + '" must be a positive integer, got ' + spec.context);
      }
      // A [1m] suffix hard-codes 1M upstream (and sends the context-1m beta header
      // + raises the media cap). An explicit context on a [1m] model would win via
      // PATCH 7 while those side effects silently stayed on — so reject it.
      if (aliasNames.some(name => /\[1m\]/i.test(name)) || /\[1m\]/i.test(id)) {
        fail(
          'clodex patch: "' + id + '" sets context but keeps the [1m] suffix — drop the suffix from both the id and the alias'
        );
      }
      for (const name of aliasNames) CONTEXT_BY_KEY[name.trim().toLowerCase()] = n;
      CONTEXT_BY_KEY[String(id).trim().toLowerCase()] = n;
    }

    if (spec.effort) {
      const effort = projectNativeEffort(spec.effort);
      if (!effort) {
        fail(
          `clodex patch: effort for "${id}" must include low, medium, and high with a native default`,
        );
      }
      for (const name of aliasNames) {
        for (const key of capabilityKeys(name)) {
          EFFORT_BY_KEY[key] = effort;
        }
      }
      for (const key of capabilityKeys(String(id))) {
        EFFORT_BY_KEY[key] = effort;
      }
    }
  }
  const ALIASES = Object.keys(ALIAS_TO_ID);
  const MODELS = Object.keys(MODEL_CONFIG);
  if (MODELS.length === 0) fail('clodex patch: MODEL_CONFIG is empty');

  /** Picker/description label for an identity; falls back to the old wording. */
  function displayFor(identity: string, fallbackId: string): string {
    return DISPLAY_BY_IDENTITY[identity] || 'Custom model (' + fallbackId + ')';
  }

  const reEsc = (s: string) => s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
  const q = (s: string) => JSON.stringify(s); // safe JS string literal

  // ---- reporting -----------------------------------------------------------
  function log(status: PatchSiteStatus, name: string, extra?: string) {
    report.push(extra === undefined ? { status, name } : { status, name, extra });
  }

  /**
   * Apply exactly one regex replacement.
   *  - marker: if present in js, treat as already-patched -> SKIP.
   *  - expects exactly one match; 0 -> FAIL, >1 -> FAIL (ambiguous).
   *  - fn(match, ...groups) returns the replacement text.
   *  - required: on FAIL, throw (aborts the whole patch).
   */
  function applyOnce(
    name: string,
    regex: RegExp,
    fn: (match: string, ...groups: string[]) => string,
    { marker, required, noopIsSkip }: { marker?: string; required?: boolean; noopIsSkip?: boolean } = {},
  ): void {
    if (marker && js.includes(marker)) { log('SKIP', name, 'already patched'); return; }
    const g = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
    const matches = js.match(g);
    const count = matches ? matches.length : 0;
    if (count === 0) {
      log('FAIL', name, 'anchor not found');
      if (required) fail('clodex patch: required patch failed: ' + name);
      return;
    }
    if (count > 1) {
      log('FAIL', name, 'anchor matched ' + count + ' times (expected 1)');
      if (required) fail('clodex patch: ambiguous anchor: ' + name);
      return;
    }
    const before = js;
    js = js.replace(regex, fn as (substring: string, ...args: unknown[]) => string);
    if (js === before) {
      // For array-extend / append patches, "no change" means the aliases are
      // already present (anchor matched, but fn had nothing new to add) -> SKIP.
      if (noopIsSkip) { log('SKIP', name, 'already patched'); return; }
      log('FAIL', name, 'replacement made no change');
      if (required) fail(name);
      return;
    }
    log('OK', name);
  }

  /** Insert missing identities just before the closing bracket of a JS array literal string. */
  function extendAliasArray(arrLiteral: string): string {
    const toAdd = IDENTITIES.filter((a) => !new RegExp('"' + reEsc(a) + '"').test(arrLiteral));
    if (toAdd.length === 0) return arrLiteral; // idempotent
    return arrLiteral.replace(/\]\s*$/, ',' + toAdd.map(q).join(',') + ']');
  }

  // ---------------------------------------------------------------------------
  // PATCH 1 — Agent/subagent tool 'model' zod enum.
  // Anchor: the aliases array ["sonnet",...,"fable"] wrapped in an enum
  // constructor and immediately followed by .optional().describe(. Builds
  // through 2.1.223 spell the constructor `.enum(`; 2.1.224+ minifies it to a
  // bare helper call on the model property (`model:xr([...])`), so both are
  // accepted. We append our identities (alias when defined, else the canonical
  // id) inside the enum so the tool accepts them, and the short alias is the
  // value that lands here because it is the name the model is asked to send.
  // Subagent/skill 'model:' frontmatter is NOT validated against this enum on
  // 2.1.314: those parsers accept any non-empty string.
  // (This same .describe( is patched by PATCH 4 below.)
  //
  // 2.1.314 hoisted the array into a constant exported from the Agent tool's
  // strings chunk (`dmi=["sonnet","opus","haiku","fable"]`) and the schema now
  // passes it by name: `model:F(dmi).optional().describe(`. That name is
  // minified per build (dmi, Tpi, Tfi, Ppi) and its definition lives in another
  // module, so the call is rewritten to spread it — `F([...dmi,"sol"])` —
  // which keeps every built-in Claude Code ships there, whatever they are, and
  // leaves the constant itself alone. The bare-name form is pinned to the
  // Agent tool's own description, because an identifier says nothing about
  // which enum it is. The spread form is the patched shape of the same site,
  // matched so a rerun tops it up like an extended literal.
  // ---------------------------------------------------------------------------
  applyOnce(
    'PATCH 1: Agent tool model enum',
    /((?:\.enum|model:[A-Za-z_$][\w$]*)\()(\["sonnet","opus","haiku"(?:,"[^"]+")*\])\)(\.optional\(\)\.describe\()|(model:[A-Za-z_$][\w$]*\()([A-Za-z_$][\w$]*|\[\.\.\.[A-Za-z_$][\w$]*(?:,"[^"]+")*\])\)(\.optional\(\)\.describe\(`Optional model override for this agent)/,
    (_m, open, arr, tail, refOpen, ref, refTail) => arr !== undefined
      ? open! + extendAliasArray(arr) + ')' + tail!
      : refOpen! + extendAliasArray(ref!.startsWith('[') ? ref! : '[...' + ref! + ']') + ')' + refTail!,
    { required: true, noopIsSkip: true }
  );

  // ---------------------------------------------------------------------------
  // PATCH 3 — known-alias validator list (drives "is this a known alias?").
  // Anchor: the master list literal, matched loosely as
  // ["sonnet","opus","haiku","fable", ...anything... ,"opusplan"] so it
  // tolerates new built-ins being added in the middle. Appending our identities
  // makes them recognized as first-class aliases everywhere the gate runs.
  // ---------------------------------------------------------------------------
  applyOnce(
    'PATCH 3: known-alias validator list',
    /\["sonnet","opus","haiku","fable"(?:,"[^"]+")*,"opusplan"(?:,"[^"]+")*\]/,
    (m) => extendAliasArray(m),
    { required: true, noopIsSkip: true }
  );

  // ---------------------------------------------------------------------------
  // PATCH 6 — alias resolver switch (IDENTITY mapping).
  // Anchor: case"best":{ ... } (the case"best":{ is unique). We inject
  // case"<alias>":return"<alias>"; right after it (before the switch's
  // default:return null).
  //
  // The mapping is deliberately an identity, NOT alias -> canonical id: the alias
  // IS the model's identity everywhere else in the patched binary (enum,
  // validator, picker, context table), and the MITM proxy resolves short alias
  // names as request model ids and echoes request bodies unrewritten. Resolving
  // to the canonical id here would make Claude Code send one name and look its
  // context window up under another — the exact mismatch that stopped auto-compact
  // from firing and killed agents with "Prompt is too long". The case still has to
  // EXIST (rather than be skipped) so the resolver returns the name instead of
  // falling through to default:return null.
  // Only aliases not already present are inserted, so a rerun (or a config
  // edit) tops up cleanly rather than duplicating cases.
  // ---------------------------------------------------------------------------
  {
    // The injection site, and the region the presence test reads. `case"best":{`
    // is unique in the bundle; the region runs from it to the switch's own
    // `default:return`, which is where an injected case and any native sibling
    // case live. The cases BEFORE `case"best"` are the reserved tier names,
    // which an alias cannot take, so the region need not reach back past it.
    //
    // The size bound has to count the cases PATCH 6 itself injects, because
    // they land INSIDE the region. With a fixed bound, enough alias text (20
    // favorites at the 64-char alias maximum is 2900 bytes) pushed the
    // switch's `default:return` out of reach on a re-patch: the region stopped
    // matching, every alias read as missing, the cases went in a second time,
    // and the built-in verification, which requires a re-run over patched
    // output to be a no-op, rolled back the local patch set. The 2000 is
    // headroom for upstream drift; the added term is exactly the bytes of our
    // own `case"<a>":return "<a>";` entries.
    //
    // Growing the bound is only safe because the anchor is UNIQUE, and that is
    // the load-bearing property — do NOT relax the ambiguity check believing
    // the lazy quantifier is enough on its own. Laziness fixes the region's END
    // only once its START is fixed: raising the bound can make an EARLIER
    // `case"best":{` viable, and then the region starts and ends somewhere else
    // entirely. With two anchors — an early one whose `default:return` is far
    // away, and the real resolver later — budget 2000 selects the real
    // resolver and budget 4900 selects the decoy, which is precisely how an
    // alias would drop out of the region and be injected twice. What forecloses
    // that is that the region's prefix IS `RESOLVER_ANCHOR`, so a second viable
    // region start implies a second anchor match, and `applyOnce` with
    // `required: true` aborts the entire patch on `count > 1`. Every Claude
    // Code build we have checked carries exactly one `case"best":{`.
    const RESOLVER_ANCHOR = /(case"best":\{[^{}]*\})/;
    const RESOLVER_BUDGET = 2000 + ALIASES.reduce((n, a) => n + 2 * a.length + 17, 0);
    const RESOLVER_SWITCH = new RegExp(
      'case"best":\\{[^{}]*\\}[\\s\\S]{0,' + RESOLVER_BUDGET + '}?default:return',
    );
    // The presence test's job is RE-PATCH IDEMPOTENCY: a case this patch
    // already injected must be recognised, so a second run over patched
    // output is the no-op the built-in verification demands. (It would also
    // stop an injected duplicate shadowing a native non-reserved case placed
    // after `case"best"`; no build ships one today, since every native case
    // sits before it.) But `case"<word>":return` is not a rare string, and
    // the switch it sits in is what decides whether it means anything here:
    // zod's schema walker ships `case"union":return ...`, so an alias named
    // `union` read as natively resolved. Its case was dropped silently, its
    // built-in postcondition could then not be captured, and the whole LOCAL
    // PATCH SET was abandoned — one unlucky alias NAME cost every local patch.
    const resolver = js.match(RESOLVER_SWITCH)?.[0] ?? '';
    const missing = ALIASES.filter(
      (a) => !new RegExp('case' + reEsc(q(a)) + ':return').test(resolver),
    );
    const cases = missing.map((a) => 'case' + q(a) + ':return ' + q(a) + ';').join('');
    if (ALIASES.length === 0) {
      log('SKIP', 'PATCH 6: alias resolver switch', 'no aliases configured');
    } else {
      applyOnce(
        'PATCH 6: alias resolver switch',
        RESOLVER_ANCHOR,
        (m) => m + cases,
        { required: true, noopIsSkip: true }
      );
    }
  }

  /**
   * One picker row, as both picker patches spell it.
   * value = the alias (the name the user types and the binary sends);
   * description = the real model label, e.g. "GPT-5.6 Sol (OpenAI (ChatGPT))".
   * (tweakcc's writeContent round-trips utf8 faithfully — verified — so the
   * old adhoc-patch ASCII-only constraint no longer applies.)
   */
  const pickerRow = (a: string) =>
    '{value:' + q(a) + ',label:' + q(a.charAt(0).toUpperCase() + a.slice(1)) + ',description:' + q(displayFor(a, ALIAS_TO_ID[a]!)) + '}';

  // ---------------------------------------------------------------------------
  // PATCH 5 — interactive /model picker.
  // The picker is assembled through a single choke-point function; we insert,
  // right after its loop, a snippet that appends our custom
  // {value,label,description} entries — with a runtime .some() dedupe guard so
  // it is safe even if the function runs over the same array twice. Only
  // aliases not already injected are added, so reruns top up cleanly.
  //
  // Anchor: the choke-point's own code — its `"opus"`/`"sonnet"` selection, which
  // is what makes it the MODEL picker and not merely a loop that appends things,
  // followed by the loop and the per-item appender. Every minified identifier is
  // wildcarded and repeats are tied together with back-references rather than
  // spelled out. Claude Code 2.1.238 shipped per-platform builds whose minifier
  // handed this function different names — `(e,t,r){let n=...}` on five of the
  // eight published builds, but `(e,t,n){let r=...}` on linux-arm64,
  // linux-arm64-musl and win32-arm64 — so an anchor naming `r` literally stopped
  // matching on the other three, and their users silently lost every custom
  // picker entry.
  // Keep BOTH halves. The back-references alone only make the identifiers
  // internally consistent; they do not say the function is the picker, and a
  // review demonstrated that a same-shaped neighbour could then be patched
  // instead if the real site ever drifted out of the match. The model-name
  // comparison is the discriminator; the wildcards are what survive a rename.
  // The tolerated run between the comparison and the pair is bounded to
  // `[^;{}]` so it cannot reach out of the statement it starts in.
  // The appender's FIRST argument is captured and the append snippet is bound to
  // that name, so we push into the very array the built-in options were just
  // appended to, under whatever name this build gave it, instead of into a
  // variable we assumed was called `e`.
  // The anchor deliberately stops before the function's `return`: the snippet is
  // spliced in between, so consuming the tail would make a re-run of the patch
  // report a missing anchor instead of the SKIP that keeps re-patching clean.
  //
  // The selection is ALSO counted across the whole bundle, and that check is not
  // redundant. "The anchor matched once" only means one candidate survived, not
  // that it was the right one: a review built a second builder with its own
  // opus/sonnet selection and moved the real picker out of the match by turning
  // `for(` into `for (` — one space — and PATCH 5 reported OK while injecting
  // into the impostor, where no user would ever see the entries. The anchor
  // BEGINS with the selection, so at most one site in the bundle can match it,
  // and that composition becomes a refusal.
  // State the guarantee precisely, because it rests on an assumption nothing
  // here tests: the counted site is the picker only while the picker keeps
  // spelling its selection THIS way. Respelt upstream to the equivalent
  // `(x==="sonnet"||x==="opus")` with something else adopting this spelling, the
  // survivor would be the wrong function again. No published bundle contains a
  // second selection in any spelling, and that needs two coordinated upstream
  // changes rather than one, so it is calibrated as unreachable rather than
  // defended against — adding more discriminators is what broke this patch on
  // three platforms in the first place. If only the spelling drifts, the count
  // goes to ZERO and PATCH 5 fails loudly (it is `required:false`, so the rest
  // of the patch still applies) and the release canary reports it on all eight
  // platforms. Failing loud is the direction to bias toward here.
  // ---------------------------------------------------------------------------
  {
    const missing = ALIASES.filter((a) => !new RegExp('value:' + reEsc(q(a))).test(js));
    const entries = missing.map(pickerRow).join(',');
    /** The append snippet, bound to whatever this build named the options array. */
    const injectInto = (options: string) =>
      missing.length
        ? '[' + entries + '].forEach(function(_o){if(!' + options + '.some(function(_i){return _i.value===_o.value}))' + options + '.push(_o)});'
        : '';
    const pickerSite = 'PATCH 5: model picker options';
    // MUST stay a prefix of the anchor below — that is what makes the count mean
    // "the anchor can only match the picker". A harness asserts the relationship
    // and, on every real bundle, that the anchor binds at this very offset.
    const modelSelections = [...js.matchAll(/\(([\w$]+)==="opus"\|\|\1==="sonnet"\)/g)];
    if (ALIASES.length === 0) {
      log('SKIP', pickerSite, 'no aliases configured');
    } else if (modelSelections.length !== 1) {
      log('FAIL', pickerSite, 'model selection appears ' + modelSelections.length + ' times (expected 1)');
    } else {
      applyOnce(
        pickerSite,
        /\(([\w$]+)==="opus"\|\|\1==="sonnet"\)[^;{}]*\?\[\1,([\w$]+)\]:\[\2\];for\(let ([\w$]+) of [\w$]+\)[\w$]+\(([\w$]+),\3,[\w$]+\);/,
        (m, _selected, _requested, _item, options) => m + injectInto(options!),
        { required: false, noopIsSkip: true }
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 11 — the /model picker's served-catalog path.
  // PATCH 5 above patches the LEGACY option builder. Claude Code only reaches
  // that builder when no model catalog is served: the picker's entry point is
  //
  //     function Ij(e,n){let r=Cj(e,n),s=r??Rj(e),g=a.ANTHROPIC_CUSTOM_MODEL_OPTION;…}
  //
  // where `Cj` builds the whole list from the catalog the account is served and
  // `Rj` — PATCH 5's builder, and the only path that reaches its choke point —
  // is the `??` fallback. On an account that receives a catalog, `Cj` returns a
  // non-null array, `Rj` is never called, and every row PATCH 5 injected sits in
  // dead code: the aliases resolve, the Agent tool accepts them, `--model` works,
  // and they are missing from /model alone. That is measured, not inferred — on
  // Claude Code 2.1.282 with nine aliases patched OK, /model listed the served
  // catalog's fourteen rows and none of the nine.
  //
  // So inject at the entry point, where both builders' results converge, and
  // leave PATCH 5 in place for the builds and accounts that still take the
  // legacy path (it dedupes by value, so a row reaching the array twice is not a
  // second row). One side effect: the legacy builder's branch for Bedrock, Vertex,
  // Foundry and Mantle never reached PATCH 5's choke point, so those pickers now
  // list the aliases too.
  // That adds no routing — clodex does not serve those providers — and the same
  // names typed by hand were already accepted there.
  //
  // Anchor: the two-argument function whose FIRST statement binds one builder's
  // result and then `?? `s it with the other's — `let r=C(e,n),s=r??R(e)` — with
  // every identifier wildcarded and the repeats tied by back-reference, since
  // that is the shape the minifier renames freely. `ANTHROPIC_CUSTOM_MODEL_OPTION`
  // in a bounded lookahead is the discriminator: the env var by which Claude Code
  // itself appends a non-catalog row to this very array, so it names the model
  // picker and not any other two-builder merge. Measured against all fourteen
  // published bundles on this machine (2.1.260 … 2.1.282) the pair matches
  // exactly once. 2.1.270 and 2.1.272 bind a third declarator between the `??`
  // and the env read, which is why the lookahead is bounded at 400 characters
  // rather than requiring the env read to follow immediately.
  //
  // The rows are appended as one more DECLARATOR in the same `let` — a statement
  // spliced in would land in the middle of the declaration list and not parse —
  // and every measured build continues the list with a comma at exactly this
  // point. The `(?=[,;])` right after the fallback call is what makes that safe
  // to assume: a declarator can be appended before a `,` or a `;`, but a build
  // that chains onto the fallback (`opts(e).slice()`, `opts(e)?.filter(…)`) would
  // have the declarator split the chain, so the chained call would run on the
  // `forEach` result instead of the array. Such a build stops matching and this
  // site reports `anchor not found` rather than emitting code that throws or
  // silently drops the chained call.
  //
  // `required:false`, like PATCH 5: a picker that lost its anchor costs the user
  // the /model rows, not a working binary. The marker makes a re-patch idempotent
  // — unlike PATCH 5 this site cannot use "is this value already present?",
  // because PATCH 5 has put those very values in the source by the time it runs.
  //
  // For the same reason the anchor is counted against the ORIGINAL source first.
  // PATCH 5 has spliced the user's model display names into the buffer by now, and
  // a name that spells this anchor would otherwise be a candidate — on a build
  // with no matching entry point (2.1.252 and older) the ONLY one, and the rows
  // would be spliced into that name's string literal, breaking the bundle's syntax.
  // ---------------------------------------------------------------------------
  {
    const catalogSite = 'PATCH 11: catalog picker options';
    const catalogMarker = '/*ccpatch:picker*/';
    const catalogAnchor = /function [\w$]+\(([\w$]+),([\w$]+)\)\{let ([\w$]+)=[\w$]+\(\1,\2\),([\w$]+)=\3\?\?[\w$]+\(\1\)(?=[,;])(?=[\s\S]{0,400}ANTHROPIC_CUSTOM_MODEL_OPTION)/;
    const entryPoints = source.match(new RegExp(catalogAnchor.source, 'g'))?.length ?? 0;
    const rows = ALIASES.map(pickerRow).join(',');
    if (ALIASES.length === 0) {
      log('SKIP', catalogSite, 'no aliases configured');
    } else if (entryPoints !== 1 && !js.includes(catalogMarker)) {
      log('FAIL', catalogSite, entryPoints === 0
        ? 'anchor not found'
        : 'anchor matched ' + entryPoints + ' times (expected 1)');
    } else {
      applyOnce(
        catalogSite,
        catalogAnchor,
        (m, _first, _second, _catalog, options) =>
          m + ',_ccpick=' + catalogMarker + '[' + rows + '].forEach(function(_o){if(!'
          + options! + '.some(function(_i){return _i.value===_o.value}))' + options! + '.push(_o)})',
        { marker: catalogMarker, required: false },
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 4 — Agent tool 'model' parameter description text.
  // Append the available model names (with their real labels) before the closing
  // backtick so the model knows which extra names it may request and what they
  // actually are. Best-effort (cosmetic). The text is spliced into a backtick
  // template literal, so backticks and interpolation openers are stripped.
  //
  // The anchor ends at the template's own closing backtick and says nothing about
  // what follows it. Through 2.1.241 the call closed immediately (`` `) ``);
  // 2.1.242 started appending a conditional sentence to the same string
  // (`` `+(fn()?"...":"") ``), and an anchor that insisted on the `)` read that as
  // "not found" and silently dropped every custom model from the description the
  // Agent tool shows.
  //
  // The wildcard skips backslash pairs rather than stopping at the first backtick
  // BYTE, so it ends at the template's real close even if the description ever
  // contains an escaped backtick. A plain `[^`]*?` would stop mid-escape there and
  // splice the addition after the backslash, turning the once-escaped backtick into
  // a live terminator — a syntax error in a module Bun loads at startup. No shipped
  // release has one (checked on 2.1.208-2.1.232 and all eight 2.1.243 builds), and
  // this keeps that corner fail-closed instead of fail-open. Constraining what
  // FOLLOWS the template is what drifted in 2.1.242; this constrains nothing.
  // ---------------------------------------------------------------------------
  {
    const safe = (s: string) => String(s).replace(/`/g, "'").replace(/\$\{/g, '(');
    const listing = IDENTITIES.map(function (i) {
      const d = DISPLAY_BY_IDENTITY[i];
      return d ? safe(i) + ' = ' + safe(d) : safe(i);
    }).join('; ');
    applyOnce(
      'PATCH 4: Agent tool model description',
      /(describe\(`Optional model override for this agent(?:[^`\\]|\\.)*?)(`)/,
      (_m, body, close) =>
        body!.includes('Additional custom models')
          ? body! + close!
          : body! + ' Additional custom models: ' + listing + '.' + close!,
      { required: false, noopIsSkip: true }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH 7 — per-model context window.
  //
  // Claude Code funnels EVERY context-window consumer (autocompact threshold,
  // /context, the countdown, statusline, cost/usage records, subagent budgets)
  // through one resolver function. We inject a baked table lookup at the TOP of
  // that resolver, so it wins over the 200k clamp and the global
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS env override. Lookup is on the raw,
  // lowercased model string — alias and id are both in the table, so it hits
  // pre- or post-alias-resolution.
  //
  // Anchor: the resolver's exact body shape. EVERY identifier is wildcarded,
  // including the two PARAMETER names — the minifier renames those per build
  // too. Claude Code 2.1.252 spelled the resolver `(e,t)` and 2.1.257 spelled
  // the same function `(e,n)`, which is exactly how a hardcoded `(e,t)` came to
  // fail on all eight published builds at once. What still pins the site is the
  // shape, not the spelling: two parameters, both threaded unchanged into the
  // two calls, around a 3-statement body. That matches once per bundle.
  //
  // The injected lookup reads the model string out of the FIRST parameter, so
  // the snippet has to be built around whatever this build named it.
  //
  // Claude Code 2.1.325 split that resolver in two. The inner function now reads
  // the env override itself and takes a third argument, and the outer one — the
  // function every consumer calls — takes an options object with a default and
  // applies the long-context-credits clamp to the inner one's result:
  //   function Bg(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){
  //     let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}
  // The lookup goes at the top of that OUTER function, which is the old
  // resolver's place in the call graph: ahead of the env override and ahead of
  // the clamp, which a lookup in the inner function would land behind. The two
  // option keys are object properties, not minified names, and the body must
  // thread all three parameters and the bound result unchanged.
  //
  // Claude Code 2.1.335 dropped the options object's default and reads it
  // through optional chaining instead, the beta flag falling back to a call on
  // the model parameter and the credits flag to the clamp's own default:
  //   function jh(e,n,r){let g=sB(e,n,r?.context1mBeta??qft(e));
  //     return mVa(g,r?.longContextCredits)?Bx:g}
  // Same function, same place in the call graph, so the wrapper alternative
  // accepts either spelling: the default is optional, but when present it must
  // still spell both keys; and an optional-chained beta flag must fall back to a
  // call on the model parameter. Most consumers pass no options object; the
  // model-facts record passes explicit flags, as it did before.
  // ---------------------------------------------------------------------------
  if (Object.keys(CONTEXT_BY_KEY).length) {
    const MARKER = '/*ccpatch:ctx*/';
    const table = JSON.stringify(CONTEXT_BY_KEY);
    const snippetFor = (modelParam: string) =>
      MARKER + 'var _ccw=(' + table + ')[String(' + modelParam + '||"").trim().toLowerCase()];if(_ccw!==void 0)return _ccw;';

    // Claude Code applies the long-context-credits clamp a second time. Through
    // 2.1.323 that check re-ran the unpatched inner resolver; from 2.1.325 it
    // reads the window stored in a model-facts record — the table's window, once
    // patched — through one adapter:
    //   function SFt(e){return qYs(pTn(e))}
    // where pTn picks `e.modelContextWindow` or `…WithoutContext1m` off the
    // record and qYs is the clamp the wrapper calls. The compaction threshold and
    // the hard blocking limit both read the window through it, so once Anthropic
    // has refused a 1M-context request for credits, a table window over 200,000
    // would compact and block as if it were 200,000. The adapter is told that a
    // table model is never clamped. It exists only beside the 2.1.325 wrapper, so
    // it is patched only when the wrapper is, and is then required.
    const CREDITS_MARKER = '/*ccpatch:ctx-credits*/';
    const creditsSnippetFor = (factsParam: string) =>
      CREDITS_MARKER + 'if((' + table + ')[String(' + factsParam + '.model||"").trim().toLowerCase()]!==void 0)return!1;';
    const creditsRefresh = /\/\*ccpatch:ctx-credits\*\/if\(\(\{[^{}]*\}\)\[String\(([\w$]+)\.model\|\|""\)\.trim\(\)\.toLowerCase\(\)\]!==void 0\)return!1;/g;
    const creditsAdapterFor = (clamp: string): RegExp | string => {
      const selectors = [...js.matchAll(
        /function ([\w$]+)\(([\w$]+)\)\{return [\w$]+\(\2\.model\)\?\2\.modelContextWindowWithoutContext1m:\2\.modelContextWindow\}/g,
      )];
      if (selectors.length !== 1) return 'facts window selector matched ' + selectors.length + ' times (expected 1)';
      const adapter = new RegExp(
        '(function [\\w$]+\\(([\\w$]+)\\)\\{)(return ' + reEsc(clamp) + '\\(' + reEsc(selectors[0]![1]!) + '\\(\\2\\)\\)\\})',
        'g',
      );
      const count = (js.match(adapter) ?? []).length;
      return count === 1 ? adapter : 'credits clamp adapter matched ' + count + ' times (expected 1)';
    };

    if (js.includes(MARKER)) {
      // Re-patching an already-patched binary: refresh the baked table in place
      // so a MODEL_CONFIG edit takes effect without a restore first. The name in
      // the snippet already there is the one this binary's resolver declares —
      // reusing it is what keeps a refresh from rewriting `n` back to `e` and
      // leaving a lookup on an identifier that is not in scope. The adapter's
      // copy of the table is refreshed with it; a binary patched before the
      // resolver split carries none.
      const credits = (js.match(creditsRefresh) ?? []).length;
      if (credits > 1) {
        log('FAIL', 'PATCH 7: per-model context window (refresh)', 'credits clamp exemption found ' + credits + ' times (expected 0 or 1)');
        fail('clodex patch: ambiguous anchor: PATCH 7: per-model context window (refresh)');
      }
      js = js.replace(creditsRefresh, (_m, factsParam: string) => creditsSnippetFor(factsParam));
      applyOnce(
        'PATCH 7: per-model context window (refresh)',
        /\/\*ccpatch:ctx\*\/var _ccw=\(\{[^{}]*\}\)\[String\(([\w$]+)\|\|""\)\.trim\(\)\.toLowerCase\(\)\];if\(_ccw!==void 0\)return _ccw;/,
        (_m, modelParam) => snippetFor(modelParam!),
        { required: true, noopIsSkip: true }
      );
    } else {
      // One regex, two alternatives, so applyOnce's exactly-one count spans both
      // shapes: groups 1-4 are the pre-2.1.325 resolver, 5-11 the 2.1.325+ wrapper.
      const resolver = /(function [\w$]+\(([\w$]+),([\w$]+)\)\{)(let [\w$]+=[\w$]+\(\);if\([\w$]+!==void 0\)return [\w$]+;if\([\w$]+\(\2,\3\)\)return [\w$]+;return [\w$]+\(\2,\3\)\})|(function [\w$]+\(([\w$]+),([\w$]+),([\w$]+)(?:=\{context1mBeta:[^{}]*,longContextCredits:[^{}]*\})?\)\{)(let ([\w$]+)=[\w$]+\(\6,\7,\8(?:\.context1mBeta|\?\.context1mBeta\?\?[\w$]+\(\6\))\);return ([\w$]+)\(\10,\8\??\.longContextCredits\)\?[\w$]+:\10\})/g;
      // Settle the adapter first, so a split resolver without one is reported as a
      // PATCH 7 failure rather than a PATCH 7 success followed by a second entry.
      const shapes = [...js.matchAll(resolver)];
      const clamp = shapes.length === 1 ? shapes[0]![11] : undefined;
      const adapter = clamp === undefined ? undefined : creditsAdapterFor(clamp);
      if (typeof adapter === 'string') {
        log('FAIL', 'PATCH 7: per-model context window', adapter);
        fail('clodex patch: required patch failed: PATCH 7: per-model context window');
      }
      applyOnce(
        'PATCH 7: per-model context window',
        resolver,
        (_m, head, modelParam, _windowParam, body, wrapperHead, wrapperModel, _wrapperBetas, _wrapperOpts, wrapperBody) =>
          head !== undefined
            ? head + snippetFor(modelParam!) + body!
            : wrapperHead! + snippetFor(wrapperModel!) + wrapperBody!,
        { required: true }
      );
      if (adapter instanceof RegExp) {
        js = js.replace(adapter, (_m, head: string, factsParam: string, body: string) =>
          head + creditsSnippetFor(factsParam) + body);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 8 — per-model effort capability gates.
  //
  // Claude Code checks three separate resolvers before it exposes effort at all,
  // includes xhigh/max in the picker, and emits effort.level in status hooks.
  // Inject model-specific lookups after the native denylist, but before the
  // built-in metadata and provider-fallback checks.
  // ---------------------------------------------------------------------------
  function patchEffortCapability(
    capability: 'effort' | 'xhigh_effort' | 'max_effort',
    marker: string,
    name: string,
    anchor: RegExp,
  ): void {
    const verdicts = Object.fromEntries(
      [...CONFIGURED_CAPABILITY_KEYS].map(key => {
        const effort = EFFORT_BY_KEY[key];
        return [
          key,
          effort !== undefined && (
            capability === 'effort'
            || effort.levels.includes(capability === 'xhigh_effort' ? 'xhigh' : 'max')
          ),
        ];
      }),
    );
    const hasMarker = js.includes(marker);
    if (Object.keys(verdicts).length === 0 && !hasMarker) return;

    const snippet = (arg: string) =>
      marker
      + 'var _ccv=Object.assign(Object.create(null),' + JSON.stringify(verdicts)
      + ')[String(' + arg + '||"").trim().toLowerCase()];'
      + 'if(_ccv!==void 0)return _ccv;';

    if (hasMarker) {
      const markerPattern = reEsc(marker);
      applyOnce(
        name + ' (refresh)',
        new RegExp(
          markerPattern
          + 'var _ccv=Object\\.assign\\(Object\\.create\\(null\\),\\{[^{}]*\\}\\)'
          + '\\[String\\(([\\w$]+)\\|\\|""\\)\\.trim\\(\\)\\.toLowerCase\\(\\)\\];'
          + 'if\\(_ccv!==void 0\\)return _ccv;',
        ),
        (_m, arg) => snippet(arg!),
        { required: false, noopIsSkip: true },
      );
      return;
    }

    // The lookup keys on the binding as a string, so a normalizer that returned an
    // entry would patch "OK" and then never match. Refuse it loudly instead.
    const normalizer = anchor.exec(js)?.[5];
    if (normalizer !== undefined && !returnsModelId(normalizer)) {
      log('FAIL', name, `${normalizer} is not a model-id normalizer`);
      return;
    }

    applyOnce(
      name,
      anchor,
      (_m, open, param, normalizedGuard, normalizedId, _normalizer, normalizedBody, plainGuard, plainBody) =>
        open! + (normalizedGuard ?? plainGuard!) + snippet(normalizedId ?? param!)
        + (normalizedBody ?? plainBody!),
      { required: false },
    );
  }

  /** Whether the bundle defines `name` as 2.1.323's "an id, or an entry's model" helper. */
  function returnsModelId(name: string): boolean {
    return new RegExp(
      'function ' + reEsc(name) + '\\(([\\w$]+)\\)\\{return typeof \\1==="string"\\?\\1:\\1\\.model\\}',
    ).test(js);
  }

  // A gate opens with the native denylist check and then the capability-override
  // lookup, both on the model id. Claude Code 2.1.323 let the plain effort gate
  // accept a `{model,capabilities}` entry as well as an id string, so it first
  // binds the id (`let n=hge(e);`) and runs both checks on that binding. The
  // lookup has to read the binding too: `String(entry)` is "[object Object]",
  // which would miss the table and fall through without anything reporting it.
  // Requiring the denylist check and the override lookup to share the binding is
  // what keeps this from matching a function that merely starts with a call, and
  // the binding's normalizer (group 5) is checked by content before patching.
  function effortCapabilityAnchor(capability: string): RegExp {
    const lookup = (id: string) => `let [\\w$]+=[\\w$]+\\(${id},"${capability}"\\);`;
    return new RegExp(
      '(function [\\w$]+\\(([\\w$]+)\\)\\{)(?:'
      + '(let ([\\w$]+)=([\\w$]+)\\(\\2\\);if\\([\\w$]+\\(\\4\\)\\)return!1;)(' + lookup('\\4') + ')'
      + '|(if\\([\\w$]+\\(\\2\\)\\)return!1;)(' + lookup('\\2') + '))',
    );
  }

  patchEffortCapability(
    'effort',
    '/*ccpatch:effort*/',
    'PATCH 8a: effort capability',
    effortCapabilityAnchor('effort'),
  );
  patchEffortCapability(
    'xhigh_effort',
    '/*ccpatch:xhigh-effort*/',
    'PATCH 8b: xhigh effort capability',
    effortCapabilityAnchor('xhigh_effort'),
  );
  patchEffortCapability(
    'max_effort',
    '/*ccpatch:max-effort*/',
    'PATCH 8c: max effort capability',
    effortCapabilityAnchor('max_effort'),
  );

  // ---------------------------------------------------------------------------
  // PATCH 9 — per-model default effort.
  // ---------------------------------------------------------------------------
  const DEFAULT_EFFORT_MARKER = '/*ccpatch:default-effort*/';
  const defaults = Object.fromEntries(
    Object.entries(EFFORT_BY_KEY).map(([key, effort]) => [key, effort!.defaultLevel]),
  );
  if (Object.keys(defaults).length || js.includes(DEFAULT_EFFORT_MARKER)) {
    const snippet = (arg: string) =>
      DEFAULT_EFFORT_MARKER
      + 'var _cce=Object.assign(Object.create(null),' + JSON.stringify(defaults)
      + ')[String(' + arg + '||"").trim().toLowerCase()];'
      + 'if(_cce!==void 0)return _cce;';

    if (js.includes(DEFAULT_EFFORT_MARKER)) {
      applyOnce(
        'PATCH 9: default effort (refresh)',
        /\/\*ccpatch:default-effort\*\/var _cce=Object\.assign\(Object\.create\(null\),\{[^{}]*\}\)\[String\(([\w$]+)\|\|""\)\.trim\(\)\.toLowerCase\(\)\];if\(_cce!==void 0\)return _cce;/,
        (_m, arg) => snippet(arg!),
        { required: false, noopIsSkip: true },
      );
    } else {
      applyOnce(
        'PATCH 9: default effort',
        /(function [\w$]+\(([\w$]+)\)\{)(return [\w$]+\([\w$]+\(\2\)\)\?\.default_effort\?\?"high"\})/,
        (_m, head, arg, body) => head! + snippet(arg!) + body!,
        { required: false },
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 10 — child command network environment.
  //
  // The wrapper routes the parent client through a local bridge and records the
  // external and injected values. In the shared child-environment builder,
  // revert a key only while its live value still equals the Clodex injection.
  // Settings-level overrides therefore remain authoritative, and the builder's
  // existing filtering continues against the resulting copy.
  //
  // Both ends of the anchor are described by what the builder MEANS, because both
  // ends have drifted with upstream refactors:
  //
  //   * head — Claude Code 2.1.228 hoisted the settings-colour env into its own
  //     declarator, and 2.1.239 rewrote the whole opening `let` again: the agent
  //     proxy env moved behind `sUn.of(lr().host)` and the settings-colour env
  //     became a DESTRUCTURING declarator (`{settingsColorEnv:n}=e`). Spelling
  //     the declarators out, or forbidding braces in the run between them, read
  //     both of those as "anchor not found" — and because PATCH 10 is required,
  //     `clodex patch` then refused to patch the release at all, on every
  //     platform. So the head run is "anything up to the pinned name, containing
  //     no `;`": `[^;{}]` characters or a single balanced `{...}` group, and then
  //     optionally a single UNCLOSED `{…` so the pin may sit inside a
  //     destructuring pattern. The opening `let` may itself be `let{` or `let[` —
  //     a minifier drops the space when the first declarator is a pattern of
  //     either kind, and each measured DARWIN 2.1.260 bundle already carries 4784
  //     `let{` and 2246 `let[` occurrences, opening 84 and 17 zero-arg functions
  //     respectively (the Linux and Windows builds are within a few dozen of
  //     that). None of that lets
  //     the run leave the function: consuming the enclosing function's closing `}`
  //     would need an unmatched CLOSING brace, which the run never admits — that
  //     part is unconditional. Staying inside the opening `let` STATEMENT rests on
  //     excluding `;`, which is a property of minified output, not of JavaScript:
  //     a review reached a second statement across a newline through automatic
  //     semicolon insertion. No measured bundle relies on ASI here, and the
  //     function-level containment above holds either way.
  //     Both tolerances are there because upstream has made this exact move once
  //     already — 2.1.239 turned the settings-colour env, the SIBLING property on
  //     the same registry entry, into a destructuring declarator. Neither shape
  //     occurs in the 27 measured bundles; both were constructed against a real
  //     2.1.260 bundle, both refuse without the tolerances, and adding them
  //     changes nothing measurable on those 27.
  //
  //     What the run ends AT has drifted too, and for the same reason: a value
  //     the builder happens to COMPUTE is only as durable as the expression that
  //     computes it. Through 2.1.259 the only thing it could end at was the
  //     remote-mode ternary `<fn>(process.env.CLAUDE_CODE_REMOTE)?`; 2.1.260 reads
  //     that flag off the typed env accessor and compares it inline
  //     (`i=a.CLAUDE_CODE_REMOTE===!0`), keeping neither the call nor the
  //     `process.env.` prefix, and PATCH 10 refused all eight builds. So the run
  //     now ends at EITHER that ternary or `getAgentProxyEnv` — the agent-proxy
  //     env this builder folds into the child's environment, and the thing PATCH 10
  //     exists to correct rather than a flag check that can be rewritten again.
  //     `getAgentProxyEnv` is a cross-module property and export name — a class
  //     field assigned from outside the class (directly on the registry entry from
  //     2.1.246 on, through a setter method in 2.1.238) and re-exported under its
  //     own name — and it survived unminified, spelled identically,
  //     in all 27 bundles measured below. That is an observation, not a guarantee:
  //     nothing stops a future build renaming it, and — the likelier move — nothing
  //     stops the builder reaching it through a helper instead of spelling it, which
  //     is exactly what the 2.1.238 builder does (see below). A name is only as
  //     durable as the builder INLINING it.
  //
  //     The ternary is kept as the second alternative for that reason. The name
  //     `getAgentProxyEnv` is NOT new — it occurs 6 times in the real 2.1.238
  //     bundle, including its own `__export` map entry — but that builder reaches
  //     the agent-proxy env through a plain call, `function JP(){let e=NDt(),…`,
  //     where `NDt` is `return <mod>.getAgentProxyEnv?.()??{}`, so the name appears
  //     nowhere in the builder itself. Every measured builder from 2.1.246 to
  //     2.1.314 spells it inline. Dropping the ternary would therefore refuse
  //     2.1.238 and every measured release before it (2.1.208 to 2.1.232): each of
  //     those builders binds only through the ternary.
  //
  //     2.1.321 made exactly that move: a helper now reads `getAgentProxyEnv` and
  //     returns it beside the other two env sources,
  //     `return{proxyEnv:…,settingsEnvForChildren:…,ownEnv:process.env}`, and the
  //     builder opens by destructuring them, `let{proxyEnv:e,…}=re()`. So the run may
  //     also end at the destructured `proxyEnv:` key — the same env under the name
  //     the helper gives it, a property name a minifier keeps. The lookbehind stops
  //     it ending inside a longer name. On every 2.1.321 build that third
  //     alternative adds exactly one head candidate, the builder; on all 88 earlier
  //     bundles it adds none that changes the output.
  //
  //     2.1.335 put a statement in front of that `let`: the builder now opens
  //     `function qs(e){b();let{proxyEnv:n,…}=ge(),…`, where `b()` adds the
  //     session access token (read through the typed env accessor) and the
  //     session ingress token to a redaction set, unless an early-out skips both;
  //     it writes no environment. So the opening `let` may
  //     be preceded by statements made only of zero-argument calls — `b();`, or
  //     the `a(),b();` a minifier would make of two — kept in a group of their own
  //     so the brace walk still starts at the function's `{` and the body still
  //     opens with the `let` the `ownEnv` binding check reads. The restore only
  //     declares function-local bindings, so where it sits relative to those calls
  //     changes nothing they see; it goes after them so the builder's own
  //     statements keep their order.
  //
  //     The pair produced no extra candidates in the corpus. Over 27 real bundles
  //     (2.1.238, 2.1.246, 2.1.252, 2.1.257, 2.1.259 and all eight 2.1.260 builds)
  //     the head matches EXACTLY ONCE per bundle, as does the whole anchor; and on
  //     the 19 that predate 2.1.260 the WHOLE ANCHOR's matched span — not the head
  //     prefix, which now ends earlier — is byte-identical to what version 11
  //     matched, and so is the whole `applyClodexPatches` output. Relaxing instead
  //     to a bare `CLAUDE_CODE_REMOTE` was measured and is the worse trade: four
  //     head candidates on 2.1.238, five on each 2.1.246 build and six from 2.1.252
  //     on, leaving identity to rest entirely on the passthrough count below.
  //
  //   * tail — through 2.1.238 the builder ended by scrubbing GitHub Actions
  //     inputs (``delete p[`INPUT_${f}`]``); 2.1.239 dropped that entirely. The
  //     tail is now tied to the merged copy by BACK-REFERENCE: a variable the
  //     builder declares in the `let` statement right after the passthrough is the
  //     one it returns at the end. That survives a RENAME of the merged copy in a
  //     way a named statement does not — but it is not refactor-proof, and it does
  //     NOT prove we stopped at the function's own closing brace. It can stop short
  //     at a nested `return <copy>}`, and if the builder's own final return is ever
  //     minified to the comma form it runs long into a neighbour. The brace walk
  //     below is what rules out both.
  //
  //     Through 2.1.289 the copy was always the FIRST declarator of that statement
  //     (`let E={...process.env,...s,...r,...d},…`). 2.1.290 lays the settings env
  //     for children over a base copy before the passthrough, then declares an
  //     overlay first and the copy second — `let Z={...r,...m},E={...i};…return E}`
  //     — so a tail pinned to the first declarator looked for `return Z}`, found
  //     none, and PATCH 10 refused all eight builds. So the back-reference may now
  //     skip earlier declarators of the same statement, over the same run the head
  //     uses (`[^;{}]` or one balanced `{...}` group, so it cannot leave the
  //     statement or stop inside a `{...}` initializer). The skip is LAZY: the first
  //     declarator is tried first, which is why every measured pre-2.1.290 bundle
  //     (67 files, 2.1.208 through 2.1.289) patches byte-identically to before.
  //     The whole-bundle passthrough count below was widened by the SAME run, so
  //     every site the tail could bind is counted (exactly one in each of the 75
  //     measured bundle files, narrow or widened). Within the builder, whichever
  //     declarator the tail ties to, the brace walk still requires the match to end
  //     on the builder's own closing brace. The skip is tried lazily and never
  //     retried: a FIRST declarator that is itself returned from a nested block
  //     ends the match early and refuses loudly, even if a later one would bind.
  //
  //     2.1.321 picks the returned copy with a condition instead of opening it with
  //     `{` — `let M={...e,...v},d=(N||a)&&x()!=="windows"?b:{...c};…return d}` —
  //     so the declarator the tail ties to may now run up to its object literal
  //     over `[^;{},]`, staying inside that one declarator. The count is widened by
  //     the same run, and is still exactly one in all 96 measured bundle files.
  //
  // Identity is carried by the passthrough early-out — `)return process.env;let
  // <first>=…{` (the count also admits earlier declarators, the run the tail skips) —
  // which reads as nothing but the shared child-env builder ("nothing
  // to change, so hand the parent's own env straight through, otherwise start a
  // copy"). It is counted across the WHOLE bundle before the anchor runs, so a
  // second candidate fails loud instead of being silently preferred. It occurs
  // exactly once — over 29 real bundles (2.1.208 through every 2.1.239 build),
  // and again over the 27 re-measured for 2.1.260, where it sits inside the
  // builder and exactly one head candidate precedes it. Those two facts together
  // are what pin the head to the real builder.
  //
  // The nested-function and brace-balance checks below are the last line: they
  // reject a match that ends at a nested `return <copy>}` (which would truncate
  // the function) or that swallowed a neighbour. The literal checks are split by
  // what they are FOR — two the rewrite structurally depends on, and a quorum
  // over names Claude Code happens to scrub, which churn. See below.
  // ---------------------------------------------------------------------------
  {
    const patchName = 'PATCH 10: child network environment';
    const marker = '/*ccpatch:child-network-env*/';
    const contractVar = q(NETWORK_ENV_CONTRACT_VAR);
    const networkVars = JSON.stringify(CHILD_NETWORK_ENV_VARS);
    // What the REWRITE depends on: a spread of `process.env` is the merged copy every
    // `process.env` read is redirected away from (from 2.1.290 it is the base copy
    // the settings env is laid over, and the returned copy spreads that; from
    // 2.1.304 that base copy spreads the builder's optional parameter FIRST,
    // `{...e,...process.env}`, so the spread need not open the literal). Nothing
    // else is: the builder's remote-mode check used to read
    // `process.env.CLAUDE_CODE_REMOTE` and so was rewritten with everything else, but 2.1.260 reads that flag off the typed
    // env accessor instead and the rewrite no longer touches it. That is a change
    // in nothing that matters here — `CLAUDE_CODE_REMOTE` is not one of the
    // network variables clodex reverts, so which object it is read from cannot
    // change what the child sees.
    const requiredBodyLiterals = ['...process.env'];
    // From 2.1.321 the builder no longer reads `process.env` for its base copy at
    // all. A helper hands it the three envs it merges,
    // `return{proxyEnv:…getAgentProxyEnv?.()??{},settingsEnvForChildren:…,ownEnv:process.env}`,
    // and the builder destructures them (`let{proxyEnv:e,settingsEnvForChildren:r,ownEnv:s}=re()`)
    // and spreads `s` where it used to spread `process.env`. Rewriting `process.env`
    // in the body would leave that copy unrestored, so the binding is redirected too:
    // `ownEnv:s` becomes `_clodexOwnEnv:s=_clodexChildEnv`. The helper's object has
    // no `_clodexOwnEnv` key, so `s` always takes the default.
    //
    // That default stands in for the helper's own value, so two things are required.
    // The binding must be exactly the shape every 2.1.321 build has: the FIRST
    // declarator of the builder's opening `let`, a flat object pattern, destructuring
    // a zero-argument call. Anything looser also matched shapes where the rewrite
    // silently changes meaning — `{ownEnv:s}===x` parses as an object literal whose
    // value assigns to `s` — so a different position refuses instead. And a function
    // of the called name must spell `ownEnv:process.env` in its own body. That is a
    // lexical check, not a proof of the value returned, and minified names repeat
    // across modules, so it finds A function of that name, not provably the one the
    // builder calls. It refuses a helper that spells anything else for `ownEnv`.
    const ownEnvDestructure =
      /^(let\{[^;{}]*?)(?<![\w$])ownEnv:([\w$]+)(?=[,}])([^;{}]*\}=)([\w$]+)\(\)/;
    const ownEnvSource = /(?<![\w$])ownEnv:process\.env(?=[,}])/;
    // A lexical check over the function's own body (the brace walk below bounds it),
    // not a proof of what it returns.
    const helperReturnsProcessEnv = (name: string): boolean => {
      const head = 'function ' + name + '(){';
      for (let at = source.indexOf(head); at >= 0; at = source.indexOf(head, at + 1)) {
        const end = blockEndIndex(source, at + head.length - 1);
        if (end >= 0 && ownEnvSource.test(source.slice(at, end + 1))) return true;
      }
      return false;
    };
    // A smell test, NOT the identity proof. Identity is the whole-bundle count of
    // the passthrough early-out below, the name the head pins on, and the brace
    // walk proving the match spans exactly the function it started in.
    // Measured on all 27 real bundles above: with these names ignored entirely,
    // the full anchor still has exactly ONE candidate in each. They never choose among candidates,
    // so all they can do is reject one already identified.
    //
    // Which is what makes an aggressive threshold the wrong trade. These are names
    // Claude Code happens to scrub out of a child's environment, each only as
    // durable as the line that spells it: 2.1.252 wrote
    // `process.env.CLAUDE_BG_PTY_AUTH!==void 0` inline, and 2.1.257 replaced that
    // whole run of per-name reads with a set-membership test and stopped spelling
    // the name anywhere. Requiring EVERY name turned that refactor — which changed
    // nothing about what clodex rewrites — into `clodex patch` refusing 2.1.257 on
    // all eight published builds at once, and the same move on any other group
    // would do it again. Nor is a higher floor worth much: two of the five are the
    // OTEL pair, so "at least two" can be satisfied from a single category and
    // buys little over one.
    //
    // So the floor is ONE. It still refuses a body that spells none of them —
    // which is the only case where these names say something the anchor does not.
    // 2.1.252 spells five and 2.1.257 spells four. Note what the floor does NOT
    // buy: one refactor can still take it to zero, because "extract the remaining
    // literals into a shared table" is a single ordinary move and is exactly what
    // 2.1.257 already did to one of the five. The floor is cheap insurance
    // against a body that spells none of these names, not a durable identity signal.
    //
    // These are matched as SUBSTRINGS of the body. A builder that scrubs the same
    // names through a table declared elsewhere spells none of them here and is
    // refused; that is the conservative direction, and the message below says
    // "spells" rather than "scrubs" so the next reader is not sent looking for
    // deletion logic that is not there.
    const scrubbedEnvNames = [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_SUBSCRIPTION_TYPE',
      'CLAUDE_BG_PTY_AUTH',
      '"OTEL_"',
      'CLAUDE_CODE_OTEL_DIAG_STDERR',
    ];
    const MIN_SCRUBBED_ENV_NAMES = 1;
    /**
     * Index of the `}` closing the block opened at `open`, or -1 if the scan runs
     * off the end. Braces inside strings, template literals and comments do not
     * count — a plain `{`/`}` tally does, and a single `"}"` in a string is enough
     * to make it agree with a match that stopped in the middle of the function.
     *
     * A `/` is read as division, never as the start of a regex literal, because
     * telling those apart needs the grammar. That is a real limit, not a safe
     * approximation: a review built a builder ending
     * `…if(x){var re=/}/;return <copy>}…;return <copy>}` where the unbalanced `}`
     * inside the regex literal moved this walk's zero-crossing onto the NESTED
     * return, so a truncated match agreed with it and PATCH 10 reported OK with
     * a live `process.env` read stranded past the rewritten span. A later review
     * built a worse one: a decoy carrying `/[{]/` and an ARROW-function builder
     * carrying `/[}]/`, where the two phantom braces cancel, `bound` lands on 0,
     * the nested-`function` guard never fires because the builder is an arrow, and
     * the emitted builder READS `_clodexChildEnv` without declaring it — every
     * child command would throw. It reproduces identically on the pre-2.1.260
     * anchor, so it is a property of this walk, not of any one head.
     *
     * It is left as-is deliberately, but NOT for the reason once written here.
     * "A regex literal no minifier emits" is measurably false: `2.1.260`'s
     * darwin-arm64 bundle alone holds 90 regex literals with unbalanced unescaped
     * braces (`/[)`}]/`, `/[*?[{]/`, …), and walking every zero-arg function with
     * this routine disagrees with a real parser 3-4 times per bundle, in all 27
     * (counting the named `function X(){` bodies this anchor can open, which is
     * the population that matters — not arrows, methods or anonymous functions).
     * Version 16 also opens one-parameter `function X(e){` bodies; those were not counted.
     * (Escaped `\{`/`\}` are harmless — the `\\` branch skips them.)
     *
     * What actually makes it unreachable is narrower and stronger: a mis-tallied
     * function only matters if it can REACH the passthrough, and in all 27 bundles
     * the builder is immediately preceded by `}function `, which the body run
     * refuses to cross — a 0-byte window. None of the disagreeing functions is in
     * front of the builder in any measured bundle. Closing the limit properly
     * means parsing JavaScript; until the window stops being 0, every wrong bind
     * reachable from a shape a real build emits still fails LOUD.
     */
    const blockEndIndex = (text: string, open: number): number => {
      // Each entry is a brace depth; a new entry is pushed on entering `${`.
      const depths: number[] = [0];
      const templates: boolean[] = [false];
      for (let i = open; i < text.length; i++) {
        const ch = text[i];
        const inTemplate = templates[templates.length - 1]!;
        if (inTemplate) {
          if (ch === '\\') { i++; continue; }
          if (ch === '`') { templates.pop(); depths.pop(); continue; }
          if (ch === '$' && text[i + 1] === '{') { templates.push(false); depths.push(0); i++; }
          continue;
        }
        if (ch === '\\') { i++; continue; }
        if (ch === '"' || ch === "'") {
          const quote = ch;
          for (i++; i < text.length; i++) {
            if (text[i] === '\\') { i++; continue; }
            if (text[i] === quote) break;
          }
          continue;
        }
        if (ch === '`') { templates.push(true); depths.push(0); continue; }
        if (ch === '/' && text[i + 1] === '/') {
          while (i < text.length && text[i] !== '\n') i++;
          continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
          i = text.indexOf('*/', i + 2);
          if (i < 0) return -1;
          i++;
          continue;
        }
        if (ch === '{') { depths[depths.length - 1]!++; continue; }
        if (ch === '}') {
          if (depths[depths.length - 1] === 0 && templates.length > 1) {
            // Closes a `${…}` and hands control back to the template literal.
            templates.pop();
            depths.pop();
            continue;
          }
          depths[depths.length - 1]!--;
          if (depths.length === 1 && depths[0] === 0) return i;
        }
      }
      return -1;
    };
    // Count against the ORIGINAL source, not the partly-patched `js`: PATCH 4 and
    // PATCH 5 splice user-supplied model display text into the bundle, so counting
    // afterwards lets a model label that happens to contain this signal refuse a
    // patch that would otherwise succeed.
    //
    // Patching an already-patched bundle rewrites `return process.env` to
    // `return _clodexChildEnv`, so the count is only meaningful pre-patch —
    // applyOnce reports SKIP for that case and must still be allowed to.
    const passthroughSites = source.includes(marker)
      ? 1
      // The SAME declarator run the anchor's tail may skip, so every passthrough the
      // tail could bind is counted. A count narrower than the anchor would let a
      // second site the count never sees take the match while the real builder fails
      // to — a silent wrong bind a review constructed against 2.1.290.
      : (source.match(/\)return process\.env;let (?:(?:[^;{}]|\{[^;{}]*\})*?,)??[\w$]+=[^;{},]*?\{/g) ?? []).length;
    if (passthroughSites !== 1) {
      log('FAIL', patchName, 'child env passthrough appears ' + passthroughSites + ' times (expected 1)');
      fail('clodex patch: required patch failed: ' + patchName);
    }
    applyOnce(
      patchName,
      /(function [\w$]+\([\w$]*\)\{)((?:[\w$]+\(\)(?:,[\w$]+\(\))*;)*)(let[ {[](?:[^;{}]|\{[^;{}]*\})*?(?:\{[^;{}]*)?(?:getAgentProxyEnv|[\w$]+\(process\.env\.CLAUDE_CODE_REMOTE\)\?|(?<![\w$])proxyEnv:)(?:(?!\}\s*function )[\s\S])*?\)return process\.env;let (?:(?:[^;{}]|\{[^;{}]*\})*?,)??([\w$]+)=[^;{},]*?\{(?:(?!\}\s*function )[\s\S])*?return \4)(\})/,
      (match, head, lead, body, _copyVar, tail) => {
        // The tail is found lazily, so it can stop in the wrong place in EITHER
        // direction, and both are silent without this check:
        //   * short — a nested `return <copy>}` ends the match inside the
        //     function, so only part of it is rewritten and live `process.env`
        //     reads survive;
        //   * long — if the builder's own final `return <copy>}` is ever
        //     minified to the comma form `return f(),<copy>}` (400+ of those
        //     already exist elsewhere in 2.1.239), the tail runs past the true
        //     end into a neighbour and rewrites ITS `process.env` to a name
        //     that is out of scope there, which throws at runtime. The
        //     `}<space>function` guard does not stop this: a neighbour written
        //     `};var x=()=>{` never matches it.
        // Walking the real block from the function's own `{` rules out both:
        // the anchor's end must BE the function's end.
        const at = js.indexOf(match);
        const closingBrace = at < 0 ? -1 : blockEndIndex(js, at + head!.length - 1);
        // Distinct from "ended in the wrong place": -1 means the walk ran off the
        // end of the source without ever closing the block. Folding it into the
        // arithmetic below reports it as a bundle-sized negative distance, which
        // names nothing.
        const braceScanFailed = at < 0 || closingBrace < 0;
        const bound = braceScanFailed ? 0 : closingBrace - at - (match.length - 1);
        // Name the check that rejected it. "target validation failed" alone sends
        // the next person triaging a canary failure off to extract a 32 MB bundle
        // by hand to learn which of four unrelated conditions was the one.
        const ownEnvMentions = body!.split('ownEnv').length - 1;
        const ownEnvBinding = ownEnvMentions > 0 ? ownEnvDestructure.exec(body!) : null;
        const missingLiteral = ownEnvMentions > 0
          ? undefined
          : requiredBodyLiterals.find(literal => !body!.includes(literal));
        const scrubbedSeen = scrubbedEnvNames.filter(name => body!.includes(name));
        const why = missingLiteral !== undefined
          ? 'body does not contain ' + missingLiteral
          : ownEnvMentions > 0 && (ownEnvMentions !== 1 || ownEnvBinding === null)
            ? 'body reads ownEnv other than through one destructured binding opening the builder'
          : ownEnvBinding !== null && !helperReturnsProcessEnv(ownEnvBinding[4]!)
            ? 'body destructures ownEnv from ' + ownEnvBinding[4]
              + '(), which does not return ownEnv:process.env'
          : scrubbedSeen.length < MIN_SCRUBBED_ENV_NAMES
            ? 'body spells only ' + scrubbedSeen.length + ' of the '
              + scrubbedEnvNames.length + ' known child-env names (expected at least '
              + MIN_SCRUBBED_ENV_NAMES + ')'
            : /\bfunction\s*[\w$]*\(/.test(body!)
              ? 'body declares a nested function'
              : braceScanFailed
                ? "the brace walk never reached the function's closing brace"
                : bound !== 0
                  // Say which way it went. `bound` is the function's closing brace minus the
                  // match's last character, so a positive value means the match stopped SHORT
                  // (a nested `return <copy>}` ended it early, leaving live `process.env` reads
                  // unrewritten) and a negative one means it RAN PAST the function into a
                  // neighbour. Those are different bugs; a signed number in front of the word
                  // "from" reads as neither.
                  ? 'match ends ' + Math.abs(bound) + ' characters '
                    + (bound > 0 ? 'before' : 'after')
                    + ' the end of the function it started in'
                  : undefined;
        if (why !== undefined) {
          log('FAIL', patchName, 'target validation failed: ' + why);
          fail('clodex patch: child network environment target validation failed: ' + why);
        }
        const restoredBody = body!
          .replace(/process\.env/g, '_clodexChildEnv')
          .replace(ownEnvDestructure, (_m, open: string, binding: string, close: string, helper: string) =>
            open + '_clodexOwnEnv:' + binding + '=_clodexChildEnv' + close + helper + '()');
        const restore = marker
          + 'let _clodexChildEnv=process.env,_clodexNetworkRaw=_clodexChildEnv[' + contractVar + '];'
          + 'if(_clodexNetworkRaw!==void 0){_clodexChildEnv={..._clodexChildEnv};'
          + 'delete _clodexChildEnv[' + contractVar + '];try{'
          + 'let _clodexNetwork=JSON.parse(_clodexNetworkRaw);'
          + 'if(_clodexNetwork&&typeof _clodexNetwork==="object"&&!Array.isArray(_clodexNetwork)'
          + '&&_clodexNetwork.version===1&&_clodexNetwork.original'
          + '&&typeof _clodexNetwork.original==="object"&&!Array.isArray(_clodexNetwork.original)'
          + '&&_clodexNetwork.injected&&typeof _clodexNetwork.injected==="object"'
          + '&&!Array.isArray(_clodexNetwork.injected)'
          + '&&Object.keys(_clodexNetwork.original).every(_clodexKey=>'
          + networkVars + '.includes(_clodexKey)'
          + '&&(typeof _clodexNetwork.original[_clodexKey]==="string"'
          + '||_clodexNetwork.original[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey))'
          + '&&Object.keys(_clodexNetwork.injected).every(_clodexKey=>'
          + networkVars + '.includes(_clodexKey)'
          + '&&(typeof _clodexNetwork.injected[_clodexKey]==="string"'
          + '||_clodexNetwork.injected[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)))'
          + 'for(let _clodexKey of ' + networkVars + '){'
          + 'if(Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey)){'
          + 'let _clodexOriginal=_clodexNetwork.original[_clodexKey],'
          + '_clodexInjected=_clodexNetwork.injected[_clodexKey],'
          + '_clodexCurrent=_clodexChildEnv[_clodexKey]===void 0?null:_clodexChildEnv[_clodexKey];'
          + 'if((typeof _clodexOriginal==="string"||_clodexOriginal===null)'
          + '&&(typeof _clodexInjected==="string"||_clodexInjected===null)'
          + '&&_clodexCurrent===_clodexInjected){if(_clodexOriginal===null)'
          + 'delete _clodexChildEnv[_clodexKey];else '
          + '_clodexChildEnv[_clodexKey]=_clodexOriginal}}}}catch(_clodexError){}}';
        return head! + lead! + restore + restoredBody + tail!;
      },
      { marker, required: true },
    );
  }

  return { content: js, results: report };
}
