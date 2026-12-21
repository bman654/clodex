# Claude Code internals we have verified

<!-- Read before asserting anything about how Claude Code itself behaves, and before re-deriving
     something in this list. -->

Everything here was read out of a real Claude Code bundle. **Each section states the version it was
verified against wherever that was recorded** — Claude Code is minified and reshaped between
releases, so treat an entry older than the version you care about as a lead, not a fact, and
re-verify before relying on it. Where a stamp is missing or open-ended (`2.1.223+` means "first seen
in .223 and not re-checked since"), treat the entry as *less* trustworthy, not more, and stamp it
properly the next time you confirm it.

Nothing in this file is a clodex invariant. It is what the *client* does, which is why our
invariants are shaped the way they are.

## How to read the bundle

Raw byte greps **do not work** — the JS is compressed inside the native binary. Extract it:

```bash
node scripts/extract-cc-bundles.mjs           # → <tmpdir>/cc-bundles, or $REVIEW_BUNDLE_DIR
export REVIEW_BUNDLE_DIR=<that directory>     # the real-bundle harnesses read this
```

That script walks every pristine `*.orig` backup in `~/.tweakcc` (override with
`TWEAKCC_CONFIG_DIR`) and writes one `.js` per version (~23 MB before 2.1.242, ~36 MB after),
skipping any it has already extracted. It uses clodex's own tweakcc dependency for detection, and
`readClaudeBundle` for the JavaScript, which is why it has to run from inside this repo, where
`node_modules` resolves.

**The file it writes is a JOIN of every JavaScript module**, separated by
``/*clodex:module-boundary`;{}"]*/`` lines — the same document `clodex patch` matches its anchors
against. That is true of every version, not only the split ones: a pre-2.1.242 binary carries the
bundle plus five ~2 KB helper modules, so its extract is a six-module join. Since 2.1.242 it is
roughly 1,380. Do not go back to tweakcc's `readContent` for this: it returns only the module it
recognizes by name, which since 2.1.242 is a ~20 KB stub holding none of Claude Code's behaviour.

Extract from a **pristine** `.orig` backup, never a patched live binary: a patched claude reports
its version perfectly well, so the only thing distinguishing them is the patch marker.

Then **enumerate every branch of the function yourself.** Shipped bugs have come from reading the two
gates that happened to be visible, and from grepping one syntactic form of a comparison — grep the
*value*, then trace every hit.

## The bundle was code-split in 2.1.242

Through 2.1.241 the whole ~28 MB bundle was ONE Bun module. 2.1.242 split it: the entry module is
now a ~20 KB ESM stub whose body is `import{…}from"/$bunfs/root/chunk-<hash>.js"` plus a `main()`
call, and the code lives in ~1,374 sibling `chunk-*.js` modules — 1,391 modules in the blob, against
15 before. Chunk names are content-hashed, so they differ between releases AND between platform
builds of the same release.

| Version | Modules in the blob | Entry module payload |
| --- | --- | --- |
| 2.1.232 | 15 | 26,504,651 bytes — the whole bundle |
| 2.1.241 | 15 | 28,252,504 bytes — the whole bundle |
| 2.1.242, 2.1.243 | 1,391 | ~19,950 bytes — an import stub |
| 2.1.245 | 1,393 | 19,949 bytes — an import stub |
| 2.1.246 | 1,582 | 20,605 bytes — an import stub |

(Measured on darwin-arm64. 2.1.242 and 2.1.243 have the same module count and differ only in their
chunk hashes and version string. 2.1.246 adds 189 modules over 2.1.245: 25 more JavaScript chunks
and 164 embedded text files — 118 `.md` and 46 `.txt`, carrying a loader id, 13, that no earlier
release used, and which Bun does not execute as JavaScript.)

Consequences worth knowing before you touch any of this:

- **The anchors did not move; the reader did.** Every clodex patch site still occurs exactly once
  across the bundle — they are just in six different chunks on 2.1.243, none of them the entry.
- **Bun executed the chunk SOURCE, not the chunk bytecode — through 2.1.245 only.** Verified on
  2.1.243 darwin-arm64 by overwriting eleven bytes of one chunk's payload in place (`Your prompt` →
  `YOUR_PROMPT`), re-signing, and running `claude --help`: the edited string is what printed. **On
  2.1.246 this is no longer true** — see the Bun 1.4.1 section below. The reason it changed is that
  the source hash JSC keys its code cache on used to be computed from the source that is actually
  there; since Bun 1.4.1 it is read out of the blob.
- **A module's payload can be repointed without moving it.** `{ offset, length }` in the module
  struct is the only thing that says where a module's source is, so several modules can be patched
  in ONE repack by appending their new sources past the end of the blob and pointing each module at
  its own slice. That is what `src/bun-bundle.ts` does.

## The blob carries more than the module structs describe (Bun 1.4.1, 2.1.246)

Claude Code 2.1.245 ships Bun 1.4.0; 2.1.246 ships **Bun 1.4.1**, and 1.4.1 writes three structures
after the module table that no module struct points at. Which of them are present is announced by
the blob's `flags` word — 15 on 2.1.245, 255 on 2.1.246 — and every one of them is addressed by an
offset relative to the start of the blob:

| Flag | Bit | What follows the module table |
| --- | --- | --- |
| `SOURCE_TEXT_CONTIGUOUS` | 4 | nothing; it asserts every module's source lies in one run |
| `HAS_SOURCE_HASHES` | 5 | `[u32; modules]`, each module's WTF source hash (`0` = not recorded) |
| `HAS_BUILTIN_BYTECODE` | 6 | `u32 count`, then `count` x `{ u32 id, u32 offset, u32 length }` |
| `HAS_BYTECODE_STRING_TABLE` | 7 | one `{ u32 offset, u32 length }` for the shared string table |

On a real 2.1.246 darwin-arm64 that is 6,328 bytes of source hashes, a builtin-bytecode table with a
count of zero, and a pointer to a **9,878,164-byte shared bytecode string table** every chunk's
compiled form references by ordinal — 6,341 bytes of tail plus ~9.9 MB of payload, none of it
reachable from a module struct. Read the layout precisely: only the tail records follow the module
table. The string table PAYLOAD is written among the other payloads, well before it (offset
103,812,984 of 164,222,846 on that build, with the module table at 164,134,241); it is the 8-byte
`{offset, length}` record pointing at it that comes after. Two more invariants come with it, from Bun's own source
(`src/standalone_graph/StandaloneModuleGraph.rs`, `append_bytecode_aligned`):

- **Cached bytecode must start 128-byte aligned once mapped**, because JSC decodes it in place. The
  blob's section base is aligned to at least 512 bytes in every container Bun emits and its data
  begins 8 bytes in, so every bytecode offset is `120 mod 128` blob-relative and `0 mod 128` once
  mapped — checked and true on 2.1.245 and on all six 2.1.246 builds.
- **A source hash vouches for the bytecode beside it, and on 2.1.246 the bytecode WINS.** The hash
  exists so a module loaded from bytecode never has to page in its source text to hash it — so a
  module whose source is replaced while its recorded hash and bytecode are left alone runs its
  PRE-PATCH compiled form. Measured, on a pristine 2.1.246 darwin-arm64: rewriting all 1,659
  occurrences of `2.1.246` in the JavaScript source to the same-length `2.1.XXX`, leaving every
  bytecode range and source hash alone, re-signing, then `claude --version` → prints **`2.1.246`**.
  The identical edit with each touched module's bytecode, module info and source hash cleared →
  prints **`2.1.XXX`**. That matched pair is why `clodex patch` clears them.
  The bound on the risk is that JSC's cache key also carries the source LENGTH, so an edit that
  changes a module's length is rejected regardless. Every built-in clodex patch site clears that
  bar: the transforms change six chunks on a real 2.1.246 bundle and all six GROW, at every model
  count measured (1, 2 and 3 favourites). Do not quote the individual byte deltas — they scale with
  the configured model count. A SAME-LENGTH edit, which is exactly what a local patch may be, is the
  reachable case.

Rebuilding the blob from the module structs — which is what tweakcc's repack does — keeps the flags
and drops all of it. That is what broke `clodex patch` on 2.1.246 on every platform: see
`patcher.md`.

## Every module's bytecode range overlaps the next (linked payload, 2.1.310)

Claude Code 2.1.310 still reports `Bun v1.4.4`, but a different build of it (`2c2ae6246`;
2.1.309 is `d8f3d26b0`), and it sets one more `flags` bit: on darwin-arm64 the word is 16,383 on
2.1.310 and 8,191 on 2.1.309. (linux-x64 and win32-x64 2.1.310 read 15,359: bit 10, cross-compiled
bytecode, is clear there.) Bits 8–12 (startup module count, module-info string table,
cross-compiled bytecode, pre-resolved module graph, runtime options) were already set on
darwin-arm64 2.1.309 and change nothing clodex reads. Bit 13 — set on all eight 2.1.310 builds —
is `HAS_LINKED_BYTECODE_PAYLOAD` (Bun's `src/standalone_graph/StandaloneModuleGraph.rs`):

- Every module's cached bytecode is an entry in ONE payload, and its `bytecode` `{ offset, length }`
  runs from that entry **to the end of the payload**. The ranges overlap by design.
- After the runtime-options record comes one `{ offset, length }` for the payload, then six `u32`
  region ends; Bun only accepts the payload when they are sorted and the last equals its length.

Measured on darwin-arm64: 2,565 of 2,819 modules carry bytecode and every one of their ranges ends
at blob offset 122,249,136 — a 100,596,152-byte payload starting at 21,652,984. Summed, those
ranges come to ~230 GB, which is what tweakcc's repack would copy (see `patcher.md`).

Clearing a patched module's range still works: Bun gives a module with an empty range no bytecode
and compiles its source, and the payload bytes stay put for every other module. Measured on a
pristine 2.1.310 darwin-arm64, publishing through `clodex patch`'s own write path: changing only
the `--help` text in one chunk prints the new text, and changing it only in the entry module
changes what `--version` prints. A real `clodex patch` of the same build, run against a
stand-in endpoint, sends every clodex alias in the `Agent` tool's `model` enum where a pristine
copy sends four.

## The Agent tool's model enum is a shared constant (verified 2.1.314, all eight builds)

Through 2.1.312 the Agent tool's schema carried its model list inline:
`model:N(["sonnet","opus","haiku","fable"]).optional().describe(…)`. 2.1.314 moved the strings
into a module of their own, `export`ed beside the tool's other description strings:
`…,lmi="A short (3-5 word) description of the task",dmi=["sonnet","opus","haiku","fable"],nQo="Name
for the spawned agent.",…` on darwin-arm64. The schema module imports it and passes it by name,
`model:F(dmi).optional().describe(\`Optional model override for this agent…` on darwin-arm64. Both
names are minified per build — `F(dmi)` on both darwin builds, `F(Tpi)` on linux-x64 and
linux-x64-musl, `U(Tpi)` on linux-arm64, `U(Tfi)` on linux-arm64-musl, `U(Ppi)` on win32-arm64 and
`H(Ppi)` on win32-x64. On every build the constant holds the same four names. On darwin-arm64 the
constant has exactly one importer, the schema.

Agent and skill frontmatter `model:` is not validated against this enum in 2.1.314: the agent
markdown parser and the skill parser accept any non-empty string (normalizing `inherit`) on all
eight builds, so clodex identities in frontmatter do not depend on PATCH 1.

The other model-name lists PATCH 3 and friends key on are still inline literals in 2.1.314.
PATCH 1 now rewrites the call to spread the constant, `F([...dmi,"sol",…])`. Measured on a
patched darwin-arm64 run against a stand-in endpoint: the request's `Agent` tool carries
every clodex identity in `input_schema.properties.model.enum`, and a pristine copy carries
the four built-ins.

## The entry module's name is not stable (renamed in 2.1.229)

The bundle lived in a Bun data blob as one module among ~15 (see the code-split section above for
what changed in 2.1.242), and tweakcc finds it **by name**:
`/claude`, `claude`, `/claude.exe`, `claude.exe`, `/src/entrypoints/cli.js`,
`src/entrypoints/cli.js`, `/cli`, `cli` (tweakcc 4.3.3).

| Version | Entry module |
| --- | --- |
| 2.1.224, 2.1.226, 2.1.228 | `/$bunfs/root/src/entrypoints/cli.js` |
| 2.1.229, 2.1.231–2.1.234, 2.1.241–2.1.243 | `/$bunfs/root/cli` |

(2.1.228 was the last release recognized by the earlier tweakcc 4.3.0, and 2.1.230 was
never published for any platform package, so 2.1.229 is where the rename actually landed.
Confirmed on linux-x64 and darwin-arm64.) Under tweakcc 4.3.0–4.3.2 without clodex's former
entry-module rename, 2.1.229+ failed extraction with "Failed to extract JavaScript from native
installation". clodex's rename kept those releases patchable. tweakcc 4.3.3 recognizes `/cli`
directly, so clodex no longer renames the entry module before reading or writing the binary. Future
unknown names have no shim fallback; tweakcc must add recognition upstream.

Two things that are easy to assume wrongly about the blob:

- **Every JavaScript module also carries Bun bytecode** (`// @bun @bytecode`) — ~190 MB on the
  single-module releases, a few hundred KB per chunk since the split — and the write preserves it
  verbatim for every module clodex did not patch. (A module clodex DOES patch has its bytecode
  range cleared, because since Bun 1.4.1 the recorded source hash would otherwise vouch for it.)
  It does **not** win over the patched source — a canary injected
  into the JS prints at startup on a repacked 2.1.231 (verified twice on macOS arm64 — once by
  hand and once through clodex's own local-patches feature, both printing the canary on stderr
  ahead of `--version`). Bytecode has been present since at least 2.1.226, so this was never the
  thing standing between clodex and a working patch.
- The blob's own 32-byte offsets record where it starts, and it ends with a fixed `---- Bun! ----`
  trailer, so it can be located by scanning back from EOF with no Mach-O/ELF/PE parsing at all.
  `entryPointId` names the entry module directly and survives renames; the *name* is only how
  tweakcc happens to look it up.

## Unknown-model context-window enforcement (verified 2.1.223+, re-verified 2.1.261)

In 2.1.261 the minified names are `RV` (gate) and `GS` (resolver); the pre-2.1.261 names below are
`KJe` and `Q9` respectively. Names change every build — find these by behaviour, not by symbol.

Enforcement hangs off a single gate: `KJe(e,t)` returns `Q9(e,t).source !== "auto"`. `Q9` returns
`{window, configured, source}`; the enforcement branch and the fallthrough return the **identical**
`{window, configured}` and differ only in the source string.

`KJe`'s five call sites gate the blocking branch in the query path, the autocompact check, and the
status line. **Only `"auto"` turns enforcement off** — every other source value (`unknown-model`,
`model-default`, `settings`, `clientdata`, `experiment`) leaves it on. The companion `cCe()` is true
for normal local use and false only under `CLAUDE_CODE_REMOTE`.

Scope: only models that fall through to the `unknown-model` branch are affected — that is exactly
clodex identities. Recognized Anthropic models hit earlier branches.

**Three consumers read the source string, not one.** Besides `KJe`, `eOv` gates the unrecognized-model
startup notice (`if (n !== "unknown-model") return null`) and the auto-compact setup wizard both
labels the source and seeds its initial value differently. Both are **cosmetic**, so `KJe` remains the
only behavioural gate — but the bundle already renders `model-default` as a first-class label.

## Where the context window and the compaction point come from (verified 2.1.261, darwin-arm64)

Names are from 2.1.261 and will change; the constants will not.

**Window** — `vp(model, betas)`, in order:
1. the `/*ccpatch:ctx*/` table `clodex patch` injects (PATCH 7 anchors here, ahead of everything else)
2. `JL()` — `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, but **only when `DISABLE_COMPACT` is truthy**. `Ie()`
   accepts exactly `1`/`true`/`yes`/`on`, so `DISABLE_COMPACT=0` does not arm it.
3. `ivn()` — clamp to 200,000 when the account's long-context credits are blocked
4. `QL()`: `[1m]` suffix → 1e6 (via `tc`, itself gated on `KN()`) · 1m-beta header → 1e6 · served
   model catalog (`svn`/`Ya`, clamped to 200,000 unless native-1M) — a per-model experiment `sCt`
   is consulted *inside* this branch and outranks the catalog value · `_g()` native-1M → 1e6 ·
   `sCt` again · **`CLAUDE_CODE_MAX_CONTEXT_TOKENS` when `XL(e)`** — no `DISABLE_COMPACT` needed;
   this is the branch endpoint mode relies on, set by `src/env.ts`. `XL` is roughly "not an id the
   baked catalog recognises", not literally "does not start with `claude-`" · else 200,000

Getting step 2 and the `XL` branch confused is an easy mistake and has been made in this repo: the
env var is read in **three** places with different preconditions — those two, plus `XS`, which
gates the unrecognized-model startup notice on `eor()`, the deliberate union of both. Only the
first two decide a window; `XS` is cosmetic.

`GS()` then layers overrides. **No branch can exceed `vp`:** every override is `Math.min`'d against
it, and the remaining branches return it unchanged. Order:
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` (validated 100,000–1,000,000, `source:"env"`) → settings →
clientdata → experiment → model-default clamps → unknown-model → `auto`.

**Compaction point** — `threshold = GS().window − min(maxOutputTokens, 20,000) − 13,000`. A flat
reserve, 33,000 for every current model; there is **no percentage on the default path**.
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is a percent in `(0, 100]` — `parseFloat`, and anything outside
that range, including `0`, is ignored silently applied as `Math.min(floor(effective × pct/100), effective − 13,000)` — it can only
**lower** the threshold, and it multiplies the window *after* the 20,000 reserve, not the raw
window. Identical in every cached bundle from 2.1.238 to 2.1.261. The one genuine
percentage-of-window nearby (`0.2`) belongs to the speculative precompute arm, not the trigger.

Because the reserve is flat, headroom as a *fraction* varies with window size: 16.5% at 200,000,
12.1% at 272,000, 3.3% at 1,000,000.

**The response body is not a source for the window.** A few consumers do read a model id off a
response — one even calls `vp()` on it — but only to stamp a context window onto a cost record.
None of them reach `GS`/`QF`/`MTe`/`RXo`, so nothing on the compaction path depends on the echo.
The models-list fetch validates only `{id, display_name, description}`. The served-catalog lookup
`Ya()` does prefer `runtime.max_input_tokens` over `context_window`, but in endpoint mode that
lookup is unreachable anyway: it is gated on the Anthropic base URL being `api.anthropic.com`, and
`src/env.ts` points the child at `127.0.0.1`.

### The resolver split in two (verified 2.1.325, all eight builds)

Through 2.1.323 the window came from one two-parameter function (`rg(e,n)` in 2.1.321): env
override, then the long-context-credits clamp, then an inner resolver. 2.1.325 split it
(darwin-arm64 names):

```js
function Bg(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){
  let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}
function qYs(e,n=XDe()){return n&&IC()===void 0&&e>cD}   // the clamp, now on a NUMBER
function T1(e,n,r){let s=IC();if(s!==void 0)return s; …}  // env override moved in here
```

Every consumer calls `Bg` (29 calls per build; other modules import it). `T1` is not exported and
its only reference in its module besides its declaration is `Bg`'s call. PATCH 7 injects at the top
of `Bg`, which keeps the lookup ahead of the env override and the clamp, as it was in `rg`. A lookup
in `T1` would land behind the clamp.

**2.1.335 dropped the options object's default** (verified all eight builds; darwin-arm64 names):

```js
function jh(e,n,r){let g=sB(e,n,r?.context1mBeta??qft(e));return mVa(g,r?.longContextCredits)?Bx:g}
function mVa(e,n=Lgt()){return n&&Nk()===void 0&&e>Bx}
```

Behaviour is unchanged: a consumer that passes no options object — most of them; the model-facts
record still passes explicit flags — gets the beta flag from `qft(e)`, as the old default did, and
`r?.longContextCredits` is `undefined`, so the clamp's own default reads the same latch (now after
the inner call rather than before it). The inner resolver is still reachable only through the
wrapper, and the adapter trio below is the same shape (`Zzn`/`jw`/`LXt`).

**The clamp has a second application, on the stored window.** The model-facts record (`kl()`)
stores `Bg(…,{longContextCredits:!1})`, unclamped, and is then read through one adapter in another
module, which imports the clamp from `Bg`'s module under the same name:

```js
function pTn(e){return oat(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}
function Cj(e){return SFt(e)?cD:pTn(e)}
function SFt(e){return qYs(pTn(e))}
```

`Cj` feeds both the auto-compact window (`YS`/`$Es`, before any env or settings window override)
and the hard blocking limit (`u_t` → `X8` → `Clt`, blocked at `Cj − min(maxOutputTokens, 20,000) −
3,000`). Unpatched, a latched session therefore compacts at 167,000 and stops with "Prompt is too
long" at 177,000 for any window over 200,000, a 1M one included. PATCH 7 also exempts every table
model in `SFt` (`/*ccpatch:ctx-credits*/`), so on a patched 2.1.325 neither application of this
clamp reaches a clodex model. The custom statusline JSON calls `Bg` with the default options, so it
is clamped for unbaked models and, through the lookup, not for table models. A separate 200,000
threshold applies to a first-party Claude.ai subscriber with extra usage disabled, which proxy mode
can be (the "context room" check, `zd`); it predates
2.1.325, PATCH 7 does not touch it, and its effect on a clodex model has not been examined.

How the clodex window fared under that clamp before 2.1.325, by release:

- **2.1.321:** the clamp check (`wSt`) re-ran the *unpatched* inner resolver, which answers 200,000
  for a clodex id in default proxy mode (no served-catalog or baked entry, no
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`: `oT` falls through to `SSt=200000`), so it never fired.
- **2.1.323:** the inner resolver's unknown-model fallback became 1M (`return!PM()&&KC(e)?Uz:bvt`,
  `Uz=1e6`), so the check fired for a clodex id once latched, and the default compaction window of
  a table model under 1M was capped at 200,000. An explicit window override returned before the
  check, and the hard limit (`Emt`) still read the unclamped `facts.contextWindow`. That release is
  not covered by any patch.

**The latch** (`XDe()`, `accountCreditLatches.longContext1mCreditsBlocked`) is set by exactly one
caller: an HTTP 429 `APIError` whose message contains `Extra usage is required for long context` or
`Usage credits are required for long context`, under Claude.ai OAuth or gateway auth. A 429 that an
earlier branch already handles as a unified rate limit returns before the setter. The setter does
not check the request's model, so an Anthropic `[1m]` request in proxy mode is the natural trigger.
It lives on the in-memory host: it survives `/clear` and in-process resume, the class has a
`reset()` with no caller, and a new process starts unset. Endpoint mode's launch auth (an API
key, no Claude.ai OAuth or gateway token) does not satisfy the auth precondition, so by reading the
gate it is not set there; that was not observed on a live session.

## The shared child-environment builder (verified 2.1.221, re-verified 2.1.239, 2.1.260, 2.1.290, 2.1.304, 2.1.321 and 2.1.335)

The shared child-env builder — `pH()` in 2.1.221, with 14 call sites there and 16 in every 2.1.239
build. The split that matters for bridge isolation:

**Its minified name, its declarator list and its statements change release to release, and the
name is not even stable across one release's eight platform builds** — `pH()` in 2.1.221,
`XH()` in 2.1.224, `$M()` in 2.1.226, `o1()` in 2.1.228, which also hoisted the settings-colour
env into its own binding (`r=<mod>.settingsColorEnv`) inside the opening `let`,
`YR()`/`JP()`/`YI()` across the builds of 2.1.238, and `nO()`/`nL()`/`rO()`/`nP()` across the
builds of 2.1.239, which moved the agent-proxy env behind a registry lookup
(`sUn.of(lr().host)`), turned the settings-colour binding into a **destructuring** declarator
(`{settingsColorEnv:n}=e`), added a second computed deny list, and **deleted** the GitHub-Actions
`INPUT_${…}` scrub from the tail entirely, and `Ai()`/`wi()`/`Es()`/`Rs()`/`Ti()` across the builds
of 2.1.260, which stopped asking `process.env` whether it is running remote and reads the flag off
the typed env accessor instead (`i=a.CLAUDE_CODE_REMOTE===!0`), and `us()` (darwin-arm64) in
2.1.290, which replaced the settings-colour env with the full settings env for children
(`{settingsEnvForChildren:s}=e`), laid it over a base copy before the passthrough
(`i=process.env;if(c){i={...process.env};for(…)i[Crt(i,p)]=A}`), and declared an overlay ahead of
the returned copy (`let Z={...r,...m},E={...i};…return E}`), and `is(e)` in all eight builds of
2.1.304, which took an optional base env the parent's env is spread over
(`if(_||e!==void 0){i={...e,...process.env};…}`) and passes through only when it is absent
(`if(e===void 0&&…)return process.env`), and `os(n)` (darwin-arm64) in 2.1.321, which reads its
three env sources from a helper returning
`{proxyEnv:…getAgentProxyEnv?.()??{},settingsEnvForChildren:…,ownEnv:process.env}` and destructures
them, spreads the destructured `ownEnv` where it used to spread `process.env`
(`c={...n,...s}`), and picks its returned copy with a condition
(`d=(N||a)&&x()!=="windows"?b:{...c}`), and `qs(e)` (darwin-arm64) in 2.1.335, which makes a call
before its opening `let` (`function qs(e){b();let{proxyEnv:n,…`; `b()` adds the session access
token, read through the typed env accessor, and the session ingress token to a redaction set unless
an early-out skips both, and writes no environment). That is why PATCH 10's anchor
identifies the function by landmarks inside its body that survive all of that — the agent-proxy env
it folds in (`getAgentProxyEnv`, spelled inline by every measured builder from 2.1.246 to 2.1.314,
and the destructured `proxyEnv:` key from 2.1.321, with the
`CLAUDE_CODE_REMOTE` ternary the measured 2.1.238 builder uses still accepted as the alternative),
the passthrough early-out `)return process.env;let <first>=…{` (counted across the
whole bundle), the `return <copy>}` tail back-referenced to a declarator of that statement, and the
required-literal, nested-function
and brace-balance checks — rather than by counting bindings or by naming a statement upstream is
free to delete.

**Two paths overlay the child env AFTER PATCH 10's restore from outside the builder.** (A third
overlay sits inside it: from 2.1.323 the helper also returns `personsValues`, which the builder lays
over the restored copy. It is always empty in 2.1.323 and 2.1.325; in 2.1.335 it is built from Claude
Code's hybrid-connection registry and a second imported source (`Ie()`: `aWn()` and `Bmn()`). A
review READ of the 2.1.335 bundle, not executed, found a key enters only when a settings source or a
host `env.set` call spells the value currently in `process.env`, and the child then gets Claude
Code's routed value; it found no path from clodex's launch env alone.)
The merge is `{...<restored>,...<settingsColour>,...<agentProxy>,...<remote>}` (from 2.1.290:
settings env for children laid over a copy of `<restored>`, then `{...<agentProxy>,...<remote>}`
assigned over that), so the agent-proxy helper wins over the reverted values. Its active branch returns Claude Code's own proxy and is
meant to be authoritative. Its **disabled fallback** is the one to know about: gated on ambient
`HTTPS_PROXY && SSL_CERT_FILE`, it copies the live ambient proxy variables forward — and under
clodex the ambient `HTTPS_PROXY` *is* the injection, so the bridge URL reaches the child. Verified
by executing the real helper against the patched builder on every 2.1.238 and 2.1.239 build.
Reachability is nil from clodex alone: the helper is only registered under `CLAUDE_CODE_REMOTE`, and
clodex sets neither that nor `SSL_CERT_FILE` (it sets only `HTTPS_PROXY`, `HTTP_PROXY` and
`NODE_EXTRA_CA_CERTS`), so both gates need the user's own environment. It is **not** fixable by
moving PATCH 10's anchor — the gate and the copy both read `process.env` outside the builder's
matched span — and would need its own patch site or a launch-side guard.

**A third overlay, also outside the builder: the forwarded and served hook env merge** (2.1.314
`ASt`, 2.1.321 `qOt`, darwin-arm64). `qOt({attached,beforeSettings,ownEnv,childrenSee})` takes each
key from `ownEnv` (the settings env here, not `process.env`) if present, else keeps `attached` (the
builder's restored env) only where it equals `beforeSettings`, a `{...process.env}` snapshot taken
before settings are applied — and otherwise takes the snapshot's value. Under clodex that snapshot
holds the injected proxy, so an external proxy the builder restored is swapped back for the bridge.
A review executed both releases' real merge over the real patched builder output and got the same
result from each, so this is not a regression of any PATCH 10 version. Reachability: only hooks run
for calls served to a cloud session and device-hook forwarding, both opt-in and gated, and only when
the user's launch env already had an external proxy (an injected key with no original is deleted
from `attached` and never re-enters the merge). Ordinary local hooks go through the builder alone.
Fixing it needs its own site; moving PATCH 10's anchor cannot reach it.

- **Shell-mediated** (reachable from a `.zshenv`-style user snippet): the Bash tool, hooks, subagent
  status line, the shell snapshot/env probe.
- **Direct binary spawns** (no shell, unreachable from any rc file): stdio MCP servers, LSP servers,
  sandboxed exec, `gh`.

That split is why a shell-rc workaround is a valid stopgap for bridge leakage but never a substitute
for PATCH 10.

**Claude Code snapshots the login shell** — `<shell> -c -l <script>` once into `shell-snapshots/`,
then reuses it. rc-derived state is captured at snapshot time and cached, and the snapshot itself is
built with `pH()` env.

**From 2.1.304 the snapshot's exports come back through the builder's parameter** (all eight builds,
where the builder is `is(e)`; snippets are darwin-arm64 spellings). The snapshot shell runs with
`{...process.env.CLAUDE_CODE_DONT_INHERIT_ENV?{}:is(),SHELL:e,GIT_EDITOR:"true",CLAUDECODE:"1"}`
and reports its whole environment. When the snapshot finishes, that report is parsed into
`shellExports`, keeping a name only when `is()[name]===void 0` at that moment, and the first report
is kept until `reset()` (`this.#r??=`). The report is collected only when the host entrypoint is
`claude-desktop` or `claude-desktop-3p` and the platform is not Windows (`RB()&&M()!=="windows"`).
Two calls pass `shellExports` as the parameter. `Object.keys(is(this.#r))` reads only the key set.
The Bash tool's spawn env, `{...is(w),SHELL:…}` with
`envDefaults:r==="bash"&&!q&&!ot?jP().shellExports:void 0`, carries the values into the command.
Every other use is a no-argument call (48, 18 of them spreads `...is()`), the dependency object
`{childEnv:is}` (invoked only as `s.childEnv()`), or an import or re-export. What this means for
PATCH 10 is in `patcher.md`.

**Settings-sourced env is applied AFTER any wrapper snapshot.** `S7()`/`mht()` do
`Object.assign(process.env, phr(<settings>.env, scope))` per scope, and the recorder keeps only
`NO_COLOR`/`FORCE_COLOR` — so settings-level proxy or CA values get no second chance inside `pH()`.
**2.1.290 changed the recorder** (`se()`, darwin-arm64): a key is held in `settingsEnvForChildren`
— and NOT assigned to `process.env` — when it is `NO_COLOR`/`FORCE_COLOR` or a gate `W(key, value)`
says so; every other key is still assigned to `process.env`. The gate itself was not enumerated.
Either way the builder lays `settingsEnvForChildren` over a copy of the RESTORED env, so a held
settings-level proxy still beats PATCH 10's revert — measured by executing the patched builder from
all eight 2.1.290 bundles (`.claude/harnesses/cc290-patch10-execute-real-builder`).

**The `utn()` allowlist branch is not a leak path.** Several Bash spawns use
`utn() ? {...KIs(), ...Qdt()} : pH()`, and `KIs()` copies only
`["HOME","LOGNAME","PATH","SHELL","TERM","USER"]`.

### Process-wrapper host markers (verified 2.1.273, darwin-arm64; extension 2.1.267/2.1.273)

The inspected VS Code extensions build their top-level Claude environment by setting
`CLAUDE_CODE_ENTRYPOINT=claude-vscode` after configured environment variables, then deleting
`CLAUDECODE` and `CLAUDE_CODE_CHILD_SESSION`. They invoke a configured
`claudeProcessWrapper` as the executable with the bundled Claude path prepended to the SDK
arguments. Main-chat wrapper stderr is logged to the **Claude VSCode** output channel with a
`From claude: ...` prefix. The chat SDK uses that sanitized environment directly. Extension helper
commands normally carry the same values but construct their environment as
`{...process.env, ...sanitizedEnv}`. A deletion from the sanitized copy therefore cannot remove an
ambient `CLAUDECODE` inherited by the extension host: in that unusual launch shape the chat remains
top-level while helpers retain the marker.

Nested CLI launch shapes differ. Tool, hook, and agent child environments set `CLAUDECODE` and/or
`CLAUDE_CODE_CHILD_SESSION`. Background pty-host launches delete those markers but also pass their
environment through the entrypoint scrubber, which removes `claude-vscode`, `claude-desktop`, and
`claude-desktop-3p`. A wrapper can therefore identify the top-level VS Code shape by requiring the
VS Code entrypoint and neither child marker; background pty hosts are excluded by the missing
entrypoint rather than by a marker.

## `CLAUDE_ENV_FILE` (verified 2.1.325 and 2.1.335, darwin-arm64 and win32-x64)

- Read and cached, including a miss (`nHn` in 2.1.335 `darwin-arm64.js:12586`): the file's text,
  trimmed, then each hook-written `*-hook-N.sh` in the session-env folder, joined by newlines.
  `ENOENT` is silent. The cache is **not** once per session: `Rae()` drops it after session-start
  hooks (`:14743`), hooks that leave the session env stale (`:14227`, `:17048`, `:58587`), working
  directory changes (`:16756`, `:58720`, `:58727`) and a clear (`:50539`).
- Read from `process.env` **after** settings are applied. `applyConfigEnvironmentVariables`
  (`:6126`) assigns the `env` map of the global config (`.claude.json`'s legacy `env`), then each
  enabled source in order `userSettings`, `projectSettings`, `localSettings`, `flagSettings`,
  `policySettings` (`it()`, `:991`, filtered by `--setting-sources`; flag and policy always on).
  The path resolver is `N7`/`Apn`
  (`:1860`), the managed folder `ju()` (`:1549`: `/Library/Application Support/ClaudeCode`,
  `/etc/claude-code`), the managed-preferences plists `sqd()` (`:1815`), the remote cache `c4()`
  (`:1567`).
- **Bash tool:** that joined text is pasted into the command's `bash -c` script, followed by `:`
  (`darwin-arm64.js:16746`), so it is in the shell's argv — visible to any local user in `ps`.
  Skipped when the call scrubs credential env (`scrubCredentialEnv`): in 2.1.335 that is set for
  Bash only through a tool constraint, from two places — the remote-tools serving profile (`uAl`,
  `interim_floor`, `:27722`: commands served to a remote session "without credential variables"),
  and the remote-tools dispatcher (`lr`, `:27860`), which overrides the constraints with
  `{sandbox:"required",scrubCredentialEnv:!0}` when the policy stance is unattended `own_record`
  and `C7t()` holds.
- **PowerShell tool:** the same text goes through an assignment parser (`VJl` darwin, `r7l`
  `win32-x64.js:12550`; used at `win32-x64.js:16711` only for `powershell`). Every line must be a
  comment, blank, or `[export |declare -x ]NAME=` with an unquoted-safe, `'…'` or `"…"` (no raw
  `$` or backtick) value; any other line discards the whole map, hook exports included. On Windows
  a value containing `/` or `\` is dropped from the map.
- **When the PowerShell tool is on** (`KI`, `win32-x64.js:9354`): off Windows only when
  `CLAUDE_CODE_USE_POWERSHELL_TOOL` is truthy (`1`/`true`/`yes`/`on`, trimmed, any case). On
  Windows: the variable's value when set; else on under the sandbox's MXC backend (2.1.335, not
  2.1.325) or with Git Bash missing; else the `tengu_cobalt_ridge` flag (default off).
- Hooks for `SessionStart`, `Setup`, `CwdChanged` and `FileChanged` get their own `CLAUDE_ENV_FILE`
  (the hook file to append to), not the session's.

clodex's use of it: `.claude/docs/launch-and-wrapper.md` ("The Bash env file").

## `NO_PROXY` cannot solve child-env isolation (verified 2.1.221)

It has **no process dimension** — parent and children read the same variables — and it is a denylist
with no allow-list spelling. Dead ends already checked, so don't re-check them:

- `CLAUDE_CODE_PROXY_*` is a proxy **auth-helper** plus DNS interface; `CLAUDE_CODE_PROXY_URL` is
  passed *to* a helper subprocess, not read as config.
- `fallbackProxy` in `yg()` is reachable only from the MCP agent-proxy fallback.
- `ANTHROPIC_UNIX_SOCKET` genuinely avoids the proxy variables and is stripped from child env by
  Claude Code itself — but it flips the session into host-managed auth and kills keychain OAuth.

Two matcher behaviors worth knowing before touching `src/outbound-proxy.ts`: `no_proxy || NO_PROXY`
means **lowercase wins outright — do not union the casings**, and `*` is bypass-all **only as the
entire value** (a list-member `*` matches nothing).

## Terminal ownership (verified against 2.1.226 under tmux)

Parent and child share one PTY with no render lock. A live write from clodex lands mid-frame or on
the prompt, where it reads as typed input. **Sanitizing the message cannot make a live write safe** —
this is why `src/parent-notice.ts` queues rather than paints. See
`.claude/docs/launch-and-wrapper.md`.

Background pty hosts are started `detached: true` and resized via
`process.kill(-process.pid, 'SIGWINCH')` to the process group — which is why the wrapper must `exec`
rather than spawn.

## Client-side stream deadlines (verified against 2.1.259)

Claude Code applies its own deadlines independently of any server-side clodex timeout. Before
response headers, proxy-mode requests default to the smaller of roughly 180s plus 1s per 32 KiB of
request body and the Anthropic SDK's roughly 599s deadline. A foreign `ANTHROPIC_BASE_URL` does not
use that custom first-byte watchdog, but the SDK still defaults to 600s.

After headers, the byte-idle fallback is 180s for the first-party URL used in proxy mode and 300s
for a foreign base URL used in endpoint mode. `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS` and
`CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS` are bounded to 10s–30m. The separate event watchdog defaults
to 300s and `CLAUDE_STREAM_IDLE_TIMEOUT_MS` can raise it beyond 30m, but the byte watchdog remains
the effective ceiling unless `CLAUDE_ENABLE_BYTE_WATCHDOG=false`. `API_TIMEOUT_MS` controls the SDK
request deadline. Raising a clodex server timeout alone never raises any of these client limits.

## Mid-stream error retry gate (verified 2.1.261, darwin-arm64)

What Claude Code does with an `event: error` frame that arrives after `message_start`, and why
clodex leaves a thinking block open on a WebSocket transport drop. Byte offsets are into the
extracted `claude-2.1.261-*.js` bundle.

- **The frame becomes a status-less APIError.** The Anthropic SDK's SSE reader (@83888) throws
  `new APIError(undefined, body, undefined, headers, body.error.type)`; `message` is the
  JSON-stringified body. No HTTP status is attached, so nothing that keys on `status >= 500` fires.
- **Retry keys on the type text, not the status.** `ED(e)` (@3409302) is
  `status === 529 || message.includes('"type":"overloaded_error"')`. A status-less `api_error`
  matches nothing; the request-level predicate (@7169742) has `if(!e.status)return!1` and the
  streaming catch has no branch for it. Neither path retries a status-less `api_error`.
- **A completed content block blocks the retry, whatever the type.** The streaming catch's outer gate
  (@9501970) is `if(Ac.some(block => block.type !== 'fallback') || Kn)`; both are set by
  `content_block_stop` (@9489300) for any non-fallback block, thinking included. Inside the gate,
  visible content (`Un`, set on `content_block_start` of a non-thinking block) finalizes a partial
  response; otherwise the gate's last statement (@9505233) throws with
  `fallback_cause:"partial_yield"`. Neither path retries. Replaying clodex's own bytes to `claude -p`
  gave one upstream request for a closed thinking block followed by `overloaded_error`, and one
  for `api_error`.
- **The retry lives past the gate.** `if(e instanceof APIError && ED(e))` (@9507262), log string
  "Mid-stream 529 before content", retries the stream up to `Rle=3` times (@7156910) while `Un` is
  false, then falls back to a non-streaming request. Eligible query sources (`$ve`, @2083457) are
  `undefined`, every `agent:*`, `sdk`, and the named auxiliary sources. With a fallback model
  configured, the switch happens only after the three retries are spent (@9508100). The same
  replay with the thinking block left open gave four upstream requests.
- **A subagent dies on its first API-error message** (`AgentApiErrorTerminationError`, @8197079,
  thrown at @8203646) with no agent-level retry; partial-output recovery (@8197191) applies only
  to `rate_limit`, `overloaded`, and `server_error` kinds.

So for a transport drop to be recoverable, clodex must (a) label the frame `overloaded_error`
(`anthropicErrorType` in `src/upstream-error.ts`) and (b) not emit `content_block_stop` for an
open thinking block first (`case 'error'` in `src/sdk-adapter.ts`). Either alone is inert. Text
and tool blocks are still closed: visible output already stops the retry, and a tool block's
buffered arguments must be flushed.

### Multiple thinking summaries (re-verified 2.1.263, darwin-arm64)

In the pristine `claude-2.1.263-ef5d2909c8af49f3.js` bundle, the parser sets `la` on the
start of a non-thinking, non-redacted-thinking, non-fallback block. A block stop pushes that
block's assistant-message envelope into `dc` and sets `mr`, including for thinking. The catch first tests
`dc.some(message => message.content.some(block => !isFallback(block))) || mr`.
Inside this completed-content gate, an SSE server/overload error finalizes partial output
only when `la` is true; its thinking-only case throws `Rb`, recording telemetry
`fallback_cause: "partial_yield"` instead.
The socket-error and watchdog branches have separate retry rules, but clodex's in-band
`websocket_transport_error` is an API error, not a socket error at the client.

The overload branch is still **after** that gate: `La instanceof Lt && AD(La)`, where
`AD` (@3409360) accepts status 529 or the literal `"type":"overloaded_error"` in the
message. With `la` false it increments `qp` and retries while `qp < Nle` (`Nle=3`,
@7157194), for eligible query sources, then takes the non-streaming fallback unless disabled.
Thus the ordinary exhausted path is three streaming attempts plus one non-streaming request,
not four streaming attempts. A fallback model or low-priority capacity-wait policy can alter
that path. The completed-content gate and overload branch are around @9502000–9509900.

Leaving only the **last** thinking block open is insufficient if earlier summaries already
closed blocks. Clodex now coalesces consecutive OpenAI Responses reasoning into one live
thinking block, retaining original item/summary boundaries in an opaque signature envelope.
The stream parser treats signatures as opaque strings (`sl.signature = hp.signature`) and appends
thinking text verbatim; it does not understand or decode that envelope. This is not a guarantee
of byte-exact request replay: immediately before sending a request, `oot`/`wZ` recursively scan
all string values and replace lone UTF-16 surrogates with U+FFFD (@211704–212238 and @9461968).
Clodex therefore keeps the original summary strings inside its JSON-encoded signature, whose
escaped surrogate code units survive that sanitizer, rather than depending on unchanged display
text or sanitizing individual deltas (which would break valid pairs split across deltas).

### Thinking from another model after a model switch (verified 2.1.281, darwin-arm64)

The request builder (`IMt`) passes the history through `JMt(messages, model, keepForeignThinking)`,
which removes signed `thinking` and all `redacted_thinking` blocks (`K5t`) from every assistant
message whose `message.model` is neither the request's model nor a model the server is known to
have served for it (`iue`) — unless the keep mode says otherwise. The mode (`oAt`/`Cfo`) is
`"none"` off first-party, else `CLAUDE_CODE_RUSTLING_PIXEL` if set, else the GrowthBook flag
`tengu_rustling_pixel`, default `"all"`. `"upgrade"` keeps only Claude-to-newer-Claude
(`CCo` parses both ids as Claude models, so a `clodex:` id never qualifies); **`"all"` keeps
every foreign block, so Claude's signed thinking reaches a `clodex:` model's request.** That is
what exposed #274. 2.1.273, 2.1.274 and 2.1.276 have only the upgrade mode
(`keepForeignThinkingOnUpgrade`), so on those builds a switch to a clodex model strips Claude's
thinking before clodex sees it. The flag is server-controlled: on this machine (2026-09-24) it
resolved to strip, while the reporters' clients evidently kept the thinking — their 400 quotes a
Claude signature. `CLAUDE_CODE_RUSTLING_PIXEL=all` forces the reporters' path.

The heal path does not help a translated route. When an error message matches `umr` —
`signature in thinking block`, `thinking.signature` + `field required`, or `thinking block` /
`redacted_thinking` with `invalid signature` / `cannot be modified` (Anthropic sends
``Invalid `signature` in `thinking` block``) — Claude Code strips all thinking,
retries, resets the keep mode to `"none"` for the process (`vG`), and persists a
`thinking_stripped` attachment (`scope: "all"`) so later requests in that transcript strip
everything before it. OpenAI's `The encrypted content ... could not be verified` matches none of
those, so nothing heals and every later turn fails the same way. The reverse switch does heal: a
clodex envelope sent to Anthropic costs one rejected request, then the retry succeeds without any
thinking — and the marker also drops the OpenAI reasoning from later OpenAI turns in that
transcript (observed live, 2.1.281, OpenAI -> haiku -> OpenAI).

## A corrupt body is not a dropped connection (observed 2.1.337–2.1.346, darwin-arm64)

Anthropic's streamed answers are usually compressed (`Content-Encoding: gzip`). Once a relay has
sent the headers, anything it writes into the body that the upstream did not send corrupts it.

- **What Claude Code does with it.** `claude -p` against a stub origin sending gzip SSE, then a few
  bytes of plain text and a clean end. With a finished text block and a tool call in progress, the
  result is `API Error: The response could not be read (ZlibError). Try again. ...`, exit 1, and no
  second request: on 2.1.337, 2.1.341 and 2.1.346 through a plain `ANTHROPIC_BASE_URL`, and on
  2.1.346 through clodex's proxy-mode passthrough. With nothing shown yet, or only a thinking or
  text block started, 2.1.346 recovered with a non-streaming request (2.1.337 checked for the
  nothing-shown case only).
- **What it does with a cut connection.** The same streams cut by closing the connection instead
  were re-sent as a streaming request and finished normally: all four on 2.1.346, the tool-call case
  on 2.1.337 and 2.1.341, and the tool-call case through the fixed proxy on 2.1.346.
- **Where the message comes from.** In the 2.1.337 bundle, a decode error is any of `ZlibError`,
  `BrotliDecompressionError`, `ZstdDecompressionError` and `InvalidHTTPResponse`, and is reported as
  "The response could not be read (…)" rather than "Connection to the API was lost". The 2.1.334
  bundle has the set and the message; the 2.1.325 bundle has neither (versions between were not
  checked). 2.1.339 and later are AOT builds, so the newer versions were observed, not read.

So after headers, a relay that forwards the upstream's own bytes may only signal a failure by
cutting the connection. (Translated routes generate their own SSE and send `event: error` frames on
purpose; see "Mid-stream error retry gate" above.) The relays in `src/http-proxy/server.ts` go
through `cutClientConnection`, which destroys the client's socket rather than the response: a
pipelined response still queued behind another has no socket yet, and on Node 24 and 26 destroying
it alone leaves the connection open. `relayAnthropicMessages` in `src/upstream-forward.ts` destroys
its response on a mid-stream error.

## `x-should-retry` on an HTTP error (verified 2.1.325, darwin-arm64)

Read, not executed, from the extracted 2.1.325 `darwin-arm64` bundle. It is why clodex answers a
final Sign in with ChatGPT plan error with `x-should-retry: false` (`src/chatgpt-plan-errors.ts`).
Two layers decide whether a failed request is resent:

- **The Anthropic SDK's `shouldRetry`** (the client class) is, in order: a 401 with a cached auth
  token not yet refreshed for this 401 invalidates the cache and retries; then
  `x-should-retry: "true"` retries and `"false"` does not; then 408, 409, 429 and `>= 500` retry.
- **Claude Code's own predicate** (`vns(e, n)`), in order, as far as the header is concerned:
  - `bgt(e)` (an `APIError` with status 429, or a sibling check) **and** `x-should-retry ===
    "false"` **and** status 429/529 (or 503 on first party) **and** (`qxe()`, the
    `CLAUDE_CODE_RETRY_WATCHDOG` env, or `n`, or `Egt(e)`, true whenever the header is
    `"false"`) **and** the `anthropic-ratelimit-unified-overage-disabled-reason` header is not
    `"fetch_error"`: **no retry**. A 429 carrying `x-should-retry: false` and no such header
    therefore stops here.
  - Next, `if(qxe()&&bgt(e))return!0` (the retry watchdog env), then `qP(e)`:
    `CLAUDE_CODE_REMOTE` set and status 401 or 403 retries — a **remote session retries a 403**
    before the header is read again.
  - **Before the header is read again:** `if(Fa()&&Wn()?.accessToken&&(e.status===401||vY(e)))
    return!0` — signed in with a Claude.ai account (the normal case in proxy mode), a **401 is
    retried whatever the header says**. In endpoint mode clodex sets `ANTHROPIC_API_KEY`, `Fa()` is
    false, and the 401 reaches the header check below.
  - `x-should-retry === "true"` retries (with conditions); then `if(Egt(e))return!1` — any other
    status carrying `"false"` stops.
  - The status rules follow: 408 and 409 retry, 401 retries (after `jCt()`), 429 retries outside
    subscriber limits, `>= 500` retries, everything else stops. A 403 or 400 is not retried with
    or without the header.

So for what clodex emits (no `anthropic-ratelimit-unified-overage-disabled-reason` header) in an
ordinary local session (no `CLAUDE_CODE_REMOTE`, no `CLAUDE_CODE_RETRY_WATCHDOG`): a final plan error
answered 429 (the usage limit) is tried once by the client, and so are 403 and 400 (not retried
anyway). Exceptions: a remote session retries the 403s; for `subscription_sharing_invalid_user` (401)
in proxy mode with a Claude.ai login, the client retries to its limit. clodex sends each of those
retries upstream exactly once.

## Voice dictation transport (verified 2.1.263, darwin-arm64)

How the dictation client reaches the network, read from the extracted `claude-2.1.263-*.js` bundle
while reviewing #188. This is why proxy mode must relay a WebSocket upgrade and endpoint mode does
not have to.

- **The voice URL never follows `ANTHROPIC_BASE_URL`.** The client dials
  `VOICE_STREAM_BASE_URL || <oauth-config>.BASE_API_URL` with `https://` rewritten to `wss://`
  (@27520823), path `/api/ws/speech_to_text/voice_stream`. That base is the OAuth-config module's
  hardcoded `https://api.anthropic.com`; `ANTHROPIC_BASE_URL` appears 77 times in the bundle and
  never in that module. So endpoint mode, which points `ANTHROPIC_BASE_URL` at the local gateway and
  strips `HTTP(S)_PROXY`, sends voice straight to Anthropic and needs no gateway support.
- **The socket is Bun's native WebSocket behind a `ws` shim, not npm `ws`.** The module imports
  `ws` bare and passes `{headers, proxy, tls}`; the shim forwards those to Bun's client. The
  `proxy` value comes from the same env resolver the HTTP client uses (the `HTTPS_PROXY` family,
  honouring `NO_PROXY`), with nothing platform-specific, so macOS and Windows both CONNECT through
  clodex in proxy mode. `tls.ca` is built explicitly from `NODE_EXTRA_CA_CERTS` plus bundled and
  system roots (@1604656, @1605611, @1609521); there is no `rejectUnauthorized:false` on the path,
  so a bad CA fails closed rather than silently.
- **Nothing is sent before the 101.** `send()` drops frames unless `readyState === OPEN`, audio
  captured while connecting is queued outside the socket, and the first frame (`KeepAlive`) is
  written from the `open` handler. The client's parser `head` on an upgrade is therefore always
  empty for this client; the relay's `head`/`upstreamHead` forwarding is hardening, not a
  production path.
- **Failure mapping.** An HTTP response instead of a 101 goes through the `unexpected-response`
  handler (@27524262) and renders as `Voice stream error: WebSocket upgrade rejected with HTTP
  <status>`; only 4xx is marked fatal, anything else is retried once after 250 ms. The friendly
  "Voice connection failed. Check your network and try again." comes from a recording-level selector
  (@27531209) that fires when a >2 s recording ends with audio but the socket never connected —
  which is exactly what a hung handshake produces. The handshake itself sits on Bun's native
  `BUN_CONFIG_WS_HANDSHAKE_TIMEOUT`, default 120 s.
- **Why main hung (Node, not Claude Code).** An `http(s).Server` with no `upgrade` listener does
  *not* close the connection on Node >= 22.11; it falls the request through to the ordinary request
  handler. clodex's passthrough then made an `https.request` with no `upgrade` listener of its own,
  so when the origin answered 101 Node destroyed that socket and `response` never fired, leaving
  the client waiting on the 120 s timeout above. Verified on 22.11.0, 22.14.0 and 24.14.1.

## Tool-call arguments are rewritten at ingest (verified 2.1.273; captured 2.1.267, 2.1.270, 2.1.273)

The arguments a tool call is *echoed* with are not the arguments the model emitted. When an assistant
message arrives from the API, the client rewrites every `tool_use.input` against the tool's schema
and stores the rewritten form; the next request sends that. This is what #214 (defaults filled) and
#225 (strings re-typed) reconcile in clodex. Line numbers are from
`claude-2.1.273-darwin-arm64.js`; the bundle's own functions were executed with its zod (4.4.3) and
the behaviour captured against a synthetic Anthropic-format server with each pristine binary in
`~/.tweakcc`, in bypass mode, under `--allowedTools` and under `acceptEdits`.

- **Where.** `Zq` (L12581) runs on every assistant message (call sites: four on L11543 and the
  streamed tool-use path on L9596). For each `tool_use` whose tool is in the current tool list it
  applies, inside one `try`:
  1. `qKe` → `OYs` (L12552), a generic per-property repair that runs on **every** tool: a string
     value is JSON-parsed and kept when the parse yields the kind the zod shape (or an MCP tool's
     JSON schema, resolved by `cMt` — `type` string or array, `$ref` into `$defs`/`definitions`,
     `anyOf`/`oneOf`, with array/object preferred, then string, then the first non-null scalar) declares
     for that top-level property — array, object, boolean (no print-back check, one BOM strip), or a
     finite number that prints back identically (`String(parsed) === raw`, integral for `integer`).
     `optional`/`nullable`/`default` wrappers are unwrapped; a `preprocess` pipe resolves to
     `"transform"` and is **skipped**, which is what limits coverage on built-ins. An annotation-only
     property (`{description}`) counts as `"any"` and is re-typed too.
  2. `rW` (L11539), per tool: **Read** re-types `offset` only through `UF` (`limit` stays a string —
     captured); **Bash** runs the whole input through its strict schema, whose `timeout` carries
     `_H` = `z.preprocess(UF)` (L9822: trim — which also strips U+FEFF — then
     `/^[-+]?\d+(\.\d+)?$/` and `Number()`) and whose `run_in_background` /
     `dangerouslyDisableSandbox` carry `sw` = `z.preprocess(k1)` (L7356: exactly `"true"`/`"false"`),
     then rebuilds the object (also stripping a `cd <cwd> &&` prefix and rewriting `\\;` → `\;` in
     `command`); **Edit** parses through its schema, filling `replace_all: false` and folding
     `old_str`/`new_str` aliases; **Write**, **TaskOutput** (fills `block ?? true`,
     `timeout ?? 30000`) and **ExitPlanMode** have their own cases.
  If `rW` throws, the catch at L12581 keeps the `qKe` result and skips the per-tool step wholesale.
  Bash's schema is a strict object, so **one uncoercible value or one unknown key means the
  per-tool step is skipped and the transcript keeps the generic repair's output** — the scalar
  strings untouched, unknown key included (captured: `foo:"bar"` echoed with every scalar
  untouched). It does not drop the key; it is not necessarily the exact model input either, since
  the generic repair (and its double-escaped-unicode pass) may already have changed another field.
- **Which tools are re-typed on the transcript.** Bash (`timeout` and its two booleans, via `rW`),
  Read (`offset` only), ToolSearch (`max_results`, plain schema → generic repair; captured `"5"`→`5`),
  Agent (`run_in_background`, plain), TaskOutput (filled), Monitor/ExitWorktree/LSP/REPL (plain
  scalars), and every MCP tool with a number/integer/boolean property. **Not** re-typed:
  PowerShell, Grep and CronCreate — all their scalars are `_H`/`sw` preprocess pipes, which the
  generic repair skips, and they have no `rW` case (captured: Grep `head_limit:"5"` echoed as a
  string). ScheduleWakeup's `delaySeconds` is a pipe too; only its plain `stop`/`noop` are re-typed.
- **The wire schema hides all of this.** Every pipe appears as plain `{type:"number"|"integer"|
  "boolean"}`; 11 of the 12 built-in schemas carry `additionalProperties:false`. A server cannot tell
  which client rule a property falls under.
- **Not the permission path.** Bypass mode and `--allowedTools` echo identical rewritten arguments
  (Bash and Edit, all three versions). The tool runner's `inputSchema.safeParse` (L10117,
  `He=De.data` L10119) feeds permission checks and `tool.call`; neither it nor a decision's
  `updatedInput` is written into `tool_use.input`.
- **The wire-echo flag.** The raw wire input is also kept (`aFe`, L9197, as `wireToolInputs` on the
  message). When `echoWireToolInputs` is on — `wI()` (L9197): env `CLAUDE_CODE_HUMBLE_HAMMOCK`, else
  GrowthBook `tengu_humble_hammock`, default `false` — **and** the request builder's consistency
  gate passes (L12575 → `sNr`, L12552; for Bash, `qYs` tolerates exactly the `UF`/`k1` coercions,
  the `\;` rewrite and the cwd strip), the builder sends the raw input instead; the flag alone is
  not sufficient. Captured with the env var set: Bash
  echoes `"5000"` / `"false"` and Edit echoes without `replace_all`. clodex therefore normalizes both
  sides rather than snapshotting one shape.

Captured pairs (bypass mode, 2.1.273; identical on 2.1.267 and 2.1.270 where marked):

| model emitted | echoed | |
| --- | --- | --- |
| Bash `{"command":"ls","timeout":"5000","run_in_background":"false"}` | `{"command":"ls","run_in_background":false,"timeout":5000}` | 267/270/273 |
| Bash `timeout` `"5000.0"`, `" 5000 "`, `"05"`, `"+5"` | `5000`, `5000`, `5`, `5` | 273 |
| Bash `{"command":"ls","timeout":"abc","run_in_background":"false"}` | unchanged | |
| Bash `{"command":"ls","timeout":"5000.0","run_in_background":"0"}` | unchanged (`"0"` fails, so nothing is re-typed) | |
| Bash `{...,"run_in_background":"False",...,"foo":"bar"}` | unchanged, `foo` kept | |
| Read `{"file_path":"/etc/hosts","offset":"5","limit":"10"}` | `{"file_path":"/etc/hosts","limit":"10","offset":5}` | 267/270/273 |
| Read `offset` `"5.5"`, `"05"`, `" 5 "` | `5.5`, `5`, `5` | 273 |
| ToolSearch `max_results:"5"` | `5` | 273 |
| Grep `head_limit:"5"` | unchanged | 273 |
| Edit `{file_path,old_string,new_string}` | `+ "replace_all":false` | 267/270/273 |

## WebSearch is a second request for a server tool (read 2.1.337; observed 2.1.352, darwin-arm64)

Claude Code has no search engine of its own. The model calls the client-side `WebSearch` tool
(`query`, `allowed_domains`, `blocked_domains`), and its `call` makes a separate `/v1/messages`
request: system prompt "You run a web search for another Claude model…", one user message
"Perform a web search for the query: <q>", thinking disabled, and one tool,
`{type: "web_search_20250305", name: "web_search", max_uses: 8}`. Anthropic runs the search; the
result is built from the `server_tool_use` and `web_search_tool_result` blocks streamed back.

**The choice on the wire is `auto`, not the forced one asked for (observed, 2.1.352).** The tool
asks for `tool_choice: {type: "tool", name: "web_search"}`; the request builder demotes a forced
choice to `{type: "auto"}` when it considers extended thinking active or the model's capabilities
say it refuses a forced choice. In 2.1.337 the first test is `$S` (the wire `thinking`) being
enabled or adaptive, or absent while the model rejects disabled thinking. Real 2.1.352, driven
against a scripted provider, logged `tool_choice {type:'tool', name:'web_search'} demoted to auto
… extended thinking is active` and sent `{type: "auto"}` with no `thinking` key, for a clodex id
and for `claude-sonnet-5-5` and `claude-haiku-5-5` alike, and with `MAX_THINKING_TOKENS=0` too. So
recognise this request by its tools, never by a forced choice.

The 2.1.337 bundle forces a tool in exactly two places, both this `web_search` (literal
`type:"tool"` appears twice), and never sends `{type: "any"}`. The second is an exported `searchWeb`
that runs a search for a model named in its input: it gives up unless this machine's model calls go
to Anthropic's first-party API, then posts the same request with `auth: "none"`, and after a 400 it
retries once with `tool_choice: {type: "auto"}`. What calls it was not traced.

- **Which model it asks.** `model: G ? nO() : I.loopModel()`, `G = tengu_plum_vx3` (a server-pushed
  gate, default `false`). Off, it is the session's own model, so a clodex-routed session sends it
  to its clodex route. On, it is the small fast model (`ANTHROPIC_SMALL_FAST_MODEL`, else the Haiku
  default), which proxy mode passes to Anthropic unless that id is itself a clodex route — so
  whether a user meets the routed path depends on a gate they cannot see. An endpoint launch answers that Haiku id with its launch model, so it
  meets the routed path either way.
- **An API error becomes a tool error.** An `isApiErrorMessage` from the side request is kept, and
  when nothing else was parsed into results — text counts as a result — the call throws it
  (`web-search-side-query-api-error`), so the model receives an error `tool_result` carrying the
  message. Observed on 2.1.352: through an endpoint launch the refused request was sent four times
  in all (`[betas] HTTP 400 or 422 that no handler took; sending the same request once more`, then
  `retry:replayed-thinking-probe-repeat`), through proxy mode once; either way the model then got
  `is_error: true` with `API Error: 400 <message>`. A reply that is only
  text is not an error: it is formatted as `Web search results for query: "<q>"` with the text as
  the result, which is how a provider's "I can't search" reached the model as a search result
  (#387).
- Earlier branches run instead of the side request when a session-provided search
  (`ro.peek(session)?.search`), a search service, or the remote-session search proxy is present.
  What enables them was not traced; #387's capture shows an ordinary CLI session (endpoint launch,
  2.1.353) taking the side-request path.
- The advisor is the other server tool on the wire: `{type: "advisor_20260301", name: "advisor",
  model}` is appended to a main request's tools when an advisor model is set and the request is
  eligible for it, never forced.
- `CLAUDE_CODE_EXTRA_BODY` is merged into request bodies, so a `tools` key in it replaces Claude
  Code's own tool list on every request it applies to. That is the one other way a request can
  carry nothing but server tools.

## Things that looked like clodex bugs and were not (not version-specific)

- **"Concurrent subagents died at turn 2" was not unknown-model classification.** The agents' first
  tool call injected ~230k tokens of bundled-skill content into a 272k-window model, exceeding any
  threshold. Enforcement was reporting a real problem. Check the actual prefix size before theorising
  about window plumbing.
- **A zero-usage symptom in the client is upstream's.** clodex floors `input_tokens` with
  `estimateAnthropicInputTokens` on both translation paths and retains it at `finish`; the client's
  usage merge is last-non-zero-wins and yields the assistant event once.
