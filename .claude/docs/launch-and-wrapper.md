# Launch, bridge modes, and the clodex-claude wrapper

<!-- Read when changing src/launch.ts, src/env.ts, src/proxy.ts, src/http-proxy/,
     src/server-runtime.ts, src/claude-wrapper.ts, src/parent-notice.ts, or src/outbound-proxy.ts. -->

## Two bridge modes

Both `clodex claude` and `clodex server` support:

- **endpoint** — local Anthropic-format gateway (`src/proxy.ts` for the claude launch path,
  `src/server/` for the standalone gateway); the child gets `ANTHROPIC_BASE_URL` via
  `buildChildEnv()` (`src/env.ts`). With favorites, `startProxyCatalog()` serves a multi-route
  catalog and Claude Code's `/model` menu lists starting model + favorites.
- **proxy** — selective MITM of `api.anthropic.com` (`src/http-proxy/`): Claude Code keeps its
  normal Anthropic auth; request model ids matching `clodex:{provider}:{model}`
  (`HTTP_PROXY_MODEL_PREFIX` in `src/http-proxy/routes.ts`) or saved aliases
  (`src/model-aliases.ts`) route to OpenAI; any other `claude-…` id or Claude model word passes
  through untouched, and any other id is refused locally (below). Routed
  requests go to the same per-launch gateway (`startProxyCatalog`) endpoint mode uses, and the MITM
  forwards the client's `User-Agent` with them: that gateway serves Sign in with ChatGPT (`chatgpt`)
  models to Claude Code only (`src/chatgpt-terms.ts`; see `registry-and-server.md`).

### Refusals before any upstream

All three Anthropic-format ingress points — `startProxyCatalog`, the MITM, and `clodex server`'s
`/anthropic/v1/messages` — refuse two things with a 400 before choosing passthrough or
translation. The texts and the id classes come from `claude-mod/hooks/tag.ts`, which Claude Code
will also load as part of clodex's mod, so it imports nothing; the request-aware wording is
`src/model-refusals.ts`.

- **A model id nothing serves.** A route always wins. Without one, each gateway passes on only
  what `passesWithoutRoute(mode, id)` allows. The MITM forwards any `claude-` id: Anthropic answers,
  or refuses a removed `claude-…` alias with its own 404, never with another model. The private
  endpoint answers only a *stock* Claude id (`isStockClaudeId`: `claude-<digit>…` or
  `claude-<family>-<digit|preview>…`) with its launch model, because it has no path to Anthropic;
  a removed alias, `claude-review` included, is refused rather than answered by a different model.
  `clodex server --endpoint` has no fallback and refuses every unknown id. The asymmetry between
  the MITM and the private endpoint is deliberate and pinned by tests.
- **The tag backstop.** An agent request (`x-claude-code-agent-id`) whose own directive opens with a
  `[model: …]` tag, well-formed or not, was routed by nothing, so it would run on whatever model it
  names. "Opens with" means the first column of the first non-blank line, with only a byte-order
  mark and blank lines (empty, or only spaces, tabs and `\r`) before it; a model that opens a prompt
  with a newline still means its tag. An indented line (a Markdown code sample) is prompt text,
  after blank lines or not. The same rule reads near misses and later messages. The directive is a
  fork's Agent-call `prompt` (found by structure: a `tool_result` paired with an `Agent` `tool_use`
  in the nearest earlier assistant message, directly followed by a `<fork-boilerplate>` text block),
  otherwise the first non-reminder text of `messages[0]`. It never reads quoted text or unwraps a
  workflow frame, so a tagged workflow agent with no mod is outside its reach. Later messages to an
  existing agent (SendMessage, a resume, the user typing to it) are read too: every text block of
  the latest user message, tool results never. A block that is exactly one of Claude Code's delivery
  frames or wrappers (`deliveredMessage` in `tag.ts`, which the mod also applies to a resumed
  agent's message: the coordinator's `ous()`, the user's `trr()`, the peer frame `jMn()` another
  agent's SendMessage arrives in and the `<agent-message from="…">` wrapper inside it, each matched
  by its full opening and ending, bare or inside a `<system-reminder>` / `<system-reminder id="…">`
  wrapper) gives the message it carries; any other reminder is skipped; plain text is read as it is.
  A later message is refused only when its tag names a model other than the request's wire model,
  compared by the gateway's own lookup (`RouteIdentity`: same route and same route options, so a
  Daybreak alias differs from its plain target). On the private endpoint that is the route each id
  is actually served on, the launch-model fallback included, so a native `haiku` agent on a
  one-model Qwen launch runs on, and may be told `[model: qwen]`. Not covered: a queued message
  Claude Code folds into a tool result's content, and any frame Claude Code adds later.
  `tests/tag-backstop-corpus.test.ts` scores it against hand-labelled captures from Claude Code
  2.1.324 and 2.1.340.
- **Refusals never echo prompt text.** Claude Code classifies an API error by substring
  ("prompt is too long" in any case triggers compaction). A malformed tag's refusal quotes only
  the key it appears to name; every quoted value is cut to id characters and 64 characters, and
  `refusal()` in `tag.ts` drops the values (or falls back to a plain text) if the result still
  holds a phrase from `CLASSIFIER_PHRASES`, which lists the phrases Claude Code 2.1.337's error
  classifiers test. Re-derive that list when a new release changes them.
- **A one-model endpoint launch** (`singleModelAliases`) serves every saved alias whose target is
  the launched model, and refuses an alias for another model as "configured, but this launch
  serves only …", never as an unknown id. Translated and Anthropic-format launches both start their
  gateway through `startSingleModelGateway` in `src/cli.ts`, so neither can start without the
  aliases. `tests/launch-alias-wiring.test.ts` drives every gateway-starting launch path.

A refusal of a subagent's `messages` request ends "The agent was NOT started. Do not retry it on a
different model; tell the user." Main-loop requests, token counts and OpenAI-format clients get the
plain text.

**Defaults:** `resolveBridgeMode(command, explicit, {persist})` in `src/config.ts` —
`claudeBridgeMode`/`serverBridgeMode` prefs. An explicit `--endpoint`/`--proxy` applies to that run
only and is **never auto-persisted**; persisting requires `--save-mode` alongside a mode flag
(`--save-mode` alone is an arg-parse error). With no flag and nothing saved, both commands default
to **proxy** (works with existing Claude auth; non-TTY gets the same default without prompting).
`--dry-run` never persists. `--proxy` is the only spelling; the former `--http-proxy` alias is gone.

## clodex's Claude Code mod

`claude-mod/` (the hooks module `hooks/register.ts`, the tag grammar `hooks/tag.ts`), launch side in
`src/claude-mod-*.ts`, `src/wrapper-claude-mod.ts` and `src/gateway-bridge.ts`.

From Claude Code 2.1.339 the binary is AOT-compiled and `clodex patch` has nothing to edit. Agents
reach clodex models through a mod instead: a subagent's prompt opens with `[model: <alias>]`, the
mod's `agent.spawn` hook strips that line and sets the agent's model, and its `tool.call` hook turns
a leftover Agent `model: "sol"` (a session created under the patch) into the tag first. Whatever
the mod cannot route it refuses with a reason; it never lets a tagged agent run on another model.

- **Build and identity.** `pnpm build` (tsup's `onSuccess`, `scripts/build-claude-mod.mjs`) copies
  `claude-mod/` into `dist/claude-mod/clodex-<id>/` and stamps a build id, a hash of the mod's files
  alone, into the plugin name `clodex-<id>` and the mod's `OWN_ID`. The clodex version is not part of
  it: a release that leaves the mod's files alone keeps its id, so a managed install (below) lasts
  until the mod changes. `dist/claude-mod/` is a directory marketplace, `clodex`, with that one plugin
  and a README for administrators. The launcher reads the id back from the marketplace and the
  plugin's own manifest and sets `CLODEX_MOD_ID`; while that build is loaded, a mod of any other
  build is inert in that session.
- **The packed gate** (`scripts/packed-gate.sh`, run before a release is approved; how to run it is
  in `RELEASING.md`) checks all of this on the installed tarball rather than the working tree: the
  shipped folder, one build id across `plugin.json`, `OWN_ID`, a re-hash of the shipped files and
  what both launchers set, and, given real Claude Code binaries, the marker, a routed tag, the mod
  switch as rollback, and a skewed previous-release server. CI's `packed` job runs the structural
  part on every pull request. Its stub upstream, launch helpers (`lib.sh`) and real-launch legs
  (`legs.sh`) live in `scripts/packed-gate/`; new mod-leg assertions go in `mod_leg` as
  `check NAME DETAIL -- COMMAND`, and must require an exit status and exact output. Run
  `scripts/packed-gate.sh --self-test` after changing the gate.
- **Roll call.** A warm `claude --bg` process keeps the environment of the launch that started it,
  while the launch that claims it brings its own plugin folders, so after an upgrade the environment
  can name a build that is not loaded at all. Claude Code gives a mod no list of the other loaded
  mods, and a mod loaded after the session started runs its hooks before its own late
  `session.start`, which nothing awaits (2.1.337 bundle), so no build can tell "the named build is
  absent" from "not seen yet". Every build adds `<id>@<contract>` to `CLODEX_MOD_LOADED` (process
  env, shared by every plugin) on entry to every hook; a build the environment does not name never
  routes: until the named build shows up there it refuses tags with the restart command
  (`claude daemon stop --any`), and after that it stays inert. Where managed settings allow only
  managed mods, the refusal adds the administrator's remedy (below). When the environment names no build
  at all, the refusal also names a pane teammate (below) and the `in-process` setting, since the
  restart does nothing for one. One build routes, or none does and
  tags are refused, in any interleaving. `CLODEX_CLAUDE_MOD` set to `0`/`false`/`no`/`off` (any
  case) in the session's environment makes every build inert. Launchers scrub an inherited roll
  call with the other mod variables.
  Builds before the id stopped hashing the clodex version (2.23.0) skip a roll-call entry without an
  `@`, so every build keeps writing one.
- **Managed mods only.** With `allowManagedModsOnly` in the options of Claude Code's built-in
  `cc-plugin-sec-default` plugin, read from the policy source only, Claude Code leaves out the
  hooks module of every mod that managed settings do not enable, ours from `--plugin-dir` included,
  and logs why only to its debug log (2.1.337 bundle; the strings are in 2.1.341). Managed settings
  enable a plugin by `name@marketplace: true`, exactly, with no wildcard; a `--plugin-dir` copy whose
  name a managed entry names is locked out ("blocked by managed settings"). So an administrator
  copies `dist/claude-mod/` and enables `clodex-<id>@clodex`; Claude Code then runs that copy and
  keeps the launch's same-named one out. The policy changes nothing about how a launcher passes the
  mod, so it never acts on its approximate reading of managed settings beyond the warning.
  - `src/managed-mod-policy.ts` reads the managed folder (`managed-settings.json`, then the
    `managed-settings.d/*.json` drop-ins by name), the macOS managed-preferences files (through
    `plutil`, only when one exists) and the server-managed cache (`remote-settings.json` in Claude
    Code's config folder). Like Claude Code (`xU`, `en`) it uses only the highest of those that has
    settings, unless the first one at or above it to set `managedSourcesBehavior` says `"merge"`.
    It reads `allowManagedModsOnly` only under the full plugin name, as Claude Code's check (`ict`)
    does. Approximate on purpose, since it only decides a warning: it does not check that a source
    is trusted (a managed file this account can write, an unconfirmed server-managed cache) and does
    not read the Windows registry.
  - Both launchers warn at launch when the policy is on and the settings in use do not enable this
    build (`managedModNotice`), naming the folder to copy and the entry to enable, and saying so when
    the entry sits in a lower source that has no effect. `clodex claude` reports it with its other
    launch problems (`reportLaunchProblem`); `clodex-claude` prints it for an SDK chat launch or a
    terminal stderr, like its other notices.
  - The gateways' refusal of an unread tag adds the same sentence as "the likely cause"
    (`managedPolicyCause` in `src/model-refusals.ts`), read only when it refuses, and dropped when it
    carries a classifier phrase (a path holding `fallback`, say). An Agent call that names `model:
    "sol"` instead fails Claude Code's own schema check before any gateway sees it. It describes the
    gateway's machine and package, not the session's, so `clodex server --listen network`, whose
    clients may be elsewhere, leaves it out.
  - A managed copy of another build, in a session whose environment names a different one, refuses
    tags with both remedies (`managedStaleText`): the administrator installs the named build, or,
    for a warm background process from before an upgrade, the restart. A build id cannot say which
    is newer. It reads the policy with `$.settings.read({ source: 'policy' })`, and under it a build
    whose hooks run is a managed one.
  - Measured for this change on Linux with Claude Code 2.1.341, in a container against a stub
    upstream: a root-owned managed copy the user cannot write loads in place and routes a tagged
    agent, with nothing written into it. (#372's reporter saw a managed copy admitted and its hook
    run, but drove no routed request.)
  - A managed `enabledPlugins` entry for this build silences the warning unless clodex is certain
    Claude Code cannot load it: the settings in use all declare its marketplace (under
    `extraKnownMarketplaces` or the older `additionalMarketplaces`) as the same local folder, at an
    absolute path once `~` is expanded, and that folder plainly lacks the build
    (`marketplaceLacksPlugin`: no manifest file, a manifest listing named plugins but not it, or
    nothing at all where its entry points; a manifest it cannot read or parse, a plugin list of
    another shape, or a file where the folder belongs counts as holding it). Anything
    else is taken on trust, because Claude Code can also admit a plugin through a strict allowlist
    and a registered marketplace, resolves disagreeing sources under merge, and loads a plugin folder
    without its own manifest; a warning that says agents cannot use clodex models when they can is
    worse than none.
- **Pane teammates.** With `teammateMode` `tmux`, Claude Code starts each agent-team teammate as a
  new `claude` process in a split pane: tmux's environment, plus what Claude Code forwards from the
  lead. Observed on 2.1.341 (darwin-arm64), 2026-12-10:
  - **What the process gets:** `--plugin-dir`, `--model <name>` and `--settings` from the lead, plus
    the proxy variables, `NODE_EXTRA_CA_CERTS`, `CLAUDE_CONFIG_DIR` and `ANTHROPIC_BASE_URL`.
  - **What it lacks:** every `CLODEX_*` variable, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`,
    `CLAUDE_ENV_FILE` and `ANTHROPIC_API_KEY`.
  - **What works:** the lead's mod routes the teammate's own spawn, so the teammate runs on its
    clodex model (proxy mode, and a `--listen local` endpoint gateway).
  - **What doesn't:**
    - Its own Agent calls that name a clodex model (a tag, or `model`) are refused: with no
      `CLODEX_MOD_ID` the mod there is unnamed (see the roll call above). Its Agent description
      gains no clodex text either, and once a luna teammate told to use `sol` sent
      `model: "sonnet"` instead, so nothing refused it.
    - Read from the code, not measured: an untagged bare alias (a Workflow `{ model }`, an agent
      definition's `model`) is not refused there and can reach the gateway, which serves it only if
      that alias's target route exists.
    - Claude Code assumes a 1M window for a clodex model it doesn't recognise, so auto-compaction
      may come too late for a smaller window (the window was observed; compaction was not).
  - **Endpoint launches:** the teammate had no `ANTHROPIC_API_KEY`, and its header showed the
    claude.ai plan. A `--listen local` gateway served it; one that needs its password is unverified.
  - **Not measured:** `iterm2` and `auto`.
  - **In-process teammates** (`teammateMode` `in-process`, set in the lead's settings, then restart
    the lead; per the 2.1.337 bundle a `--teammate-mode` launch flag overrides the setting) share
    the lead's process and environment. A luna in-process teammate's own `sol` agent was routed.
- **Materialised, never loaded from npm.** Claude Code writes type definitions into the plugin
  folder it loads, so every launcher (and `clodex server`) publishes its build to
  `$CLODEX_HOME/claude-mod/<id>/` by fresh sibling + rename, never rewriting a populated folder. A
  folder whose files no longer match the package is left alone and the build goes to `<id>-<n>`.
  Folders unused for 30 days, bridge files whose `pid` is dead, and bridge temporaries older than an
  hour are swept at the same moment. Every deletion is conditional on identity: the sweep renames
  a folder or bridge aside, checks that it is still the one it judged (a folder's age, a bridge's
  `instance` nonce), and only then deletes it, otherwise it puts it back
  (`removeFileIfSame`, `src/publish-folder.ts`), so a launcher reusing a folder or a gateway
  restarting on the same port never loses its file. Where `link` is unavailable (FAT, exFAT, some
  network shares) a file that is not the target goes back as a copy created with `O_EXCL`, so a
  newer file at the name is never overwritten; a reader can then see it empty for one read.
- **The bridge file.** Every gateway — `startProxyCatalog` (every private endpoint launch,
  `startProxy` included), the proxy-mode MITM (for its own port, from its inner adapter's map) and
  the standalone endpoint server — writes `$CLODEX_HOME/claude-mod/bridges/<mode>-<port>.json`
  atomically at start and removes its own at close (only while its `instance` nonce is still the
  file's): `contract`, `pid`, `instance`, `mode`, `port`, `lookup`, `baseWindow`, and `routes`
  keyed as that gateway's map is keyed, built from the map that serves requests. A served key
  carries `label`, `window`, `advertise` and `identity` (`routeIdentityKey` of the route serving it,
  so an alias and its target compare equal and a Daybreak copy does not); a refused key carries
  `unavailable`. `lookup` is how the gateway finds a key for an id, and the mod looks up the same
  way through `routeLookupKey` (`tag.ts`): `route-id` (`startProxyCatalog`, the MITM) drops
  `[1m]`/`[2m]` and a Google `models/` prefix; `exact` (the standalone server) drops only the
  decorations Claude Code itself removes before sending. The mod reads it on every hook and
  judges it alone: this session's port (`HTTPS_PROXY` or `ANTHROPIC_BASE_URL`), a contract it
  knows, a writer still alive (`kill -0`; skipped where it cannot run, on Windows). The launcher
  names the path in `CLODEX_MOD_DATA` and seeds the window from the same file, judged by the same
  function (`judgeBridge`, `tag.ts`: contract, whole file, the port the launched session sends to)
  plus a live writer (`isPidAlive`), so a file the mod would not route by seeds nothing. An endpoint
  launch's private gateway seeds the window the launch already wrote for its own model without
  reading the file: that value is the launch's either way, and the mod moves it only while it
  routes by a live bridge.
- **Injection** (`planClaudeMod`, `withPluginDirArg`, `withClaudeModEnv`): on Claude Code 2.1.324
  or later (`--version` of the binary about to start, exit 0 only; after 5 s its whole process tree
  is killed — a process group on POSIX, a background `taskkill /T` on Windows that the answer never
  waits for; an unreadable version gets the mod). The answer
  is cached in `$CLODEX_HOME/claude-versions.json` by the identity of the file actually started
  (real path, device, inode, size, mtime, ctime; on Windows the `.exe` behind npm's `.cmd`), and
  only for a native Claude Code binary — a Bun executable whose entry module is `<root>cli` and
  which carries `<root>src/plugins/functionHooks/hooks-worker/hooks-worker.js`, the worker mod
  hooks run in (`isNativeClaudeCodeBinary`, read once per cache miss; both present in every build
  read from 2.1.324 to the AOT 2.1.340, all eight platforms of 2.1.335). A version manager's shim (asdf's script,
  mise's native shim) or a forwarder picks its binary per project behind one file, so it is asked
  on every launch. Never written on `--dry-run`; a launch whose first argument is
  `--version`/`-v`/`-V`/`--help`/`-h` is not probed at all, by the mod planner or the launch-time
  patch check, and is decided as for an unknown version. Then `--plugin-dir <folder>` goes in front of the argv — never appended — unless `argv[0]` is a
  command word or an entry flag (`CLAUDE_COMMAND_WORDS`, `CLAUDE_ENTRY_FLAGS`) or the argv already
  names the folder, or (wrapper only) the binary gave no Claude Code version: an unknown binary's
  argv is never edited, since `--plugin-dir` in front of another program's arguments (a `node`
  running a script) breaks it; the environment gains `CLAUDE_CODE_PLUGIN_DIRS`, `CLODEX_MOD_ID`,
  `CLODEX_MOD_DATA` and the window seed. The argument is what survives a caller's `--settings`
  replacing `CLAUDE_CODE_PLUGIN_DIRS`. A proxy-mode launch (`clodex claude --proxy`, or the wrapper
  with a proxy server) follows it with `--settings <json>`: one `modelPicker.options` row per route
  the bridge advertises (`model` = the bridge key, `label` = the route label, `description` =
  `via clodex · <window> context`, no `behavesAs`), from the same live-bridge read as the window
  seed (`readLiveBridge`). Claude Code 2.1.341 takes `modelPicker` whole from the highest of
  managed, `--settings` and user settings that defines it, so the user's own `modelPicker` is read
  from `$CLAUDE_CONFIG_DIR/settings.json`, else `.claude/settings.json` in the home folder
  (`cowork_settings.json` under a truthy `CLAUDE_CODE_USE_COWORK_PLUGINS`; an empty home variable
  counts as unset; on
  Windows, names in any case and `USERPROFILE` before `HOME`, as Claude Code's runtime takes them
  there; never written) and its
  rows and keys go first, with each clodex row whose `model` none of the user's rows has (compared
  ignoring case) appended. clodex's own rows are never merged with each other: two routes whose ids
  differ only in case are two rows. A launch that does not load user settings (`--setting-sources`
  without `user`, `--restricted`, or a truthy `CLAUDE_CODE_RESTRICTED`) does not have their picker
  carried in. A user file that cannot be read or merged
  leaves clodex's rows alone; a value over `MAX_PICKER_SETTINGS_LENGTH` (16 KiB, measured as Windows
  quotes it, escapes included; on Windows also no more than the 32,767-character command line has
  left after the other arguments and 1,024 characters for the program path) or one `JSON.stringify`
  cannot write passes nothing, so
  the user's own picker still applies. Each says why on the trace log (`clodex claude --trace`'s
  proxy debug log, or stderr before exec under `CLODEX_TRACE=1` for the wrapper). Nothing is passed
  when the bridge advertises nothing, when every row is already the user's, when the argv carries a
  `--settings` of its own before `--` or names `settings` in `--initialize-fields` (2.1.341 refuses
  that next to `--settings`: "--initialize-fields=settings cannot be used with --settings"), or (`clodex claude` as the wrapper) when the binary gave no
  Claude Code version. `withPluginDirArg` asks for the value only where it would place it, after
  its one argv walk (which also sums the argv's quoted length), and the answer may still be none. The wrapper decides between exec and a spawn only after it has asked: a Windows launch
  through a `.cmd` it cannot follow to the native binary spawns through `cmd.exe`, which drops the
  value (and the trace note about it), and a VS Code launch that weighs a patched copy may ask twice.
  The argv walk knows no option's arity: a value that looks like an option, or a bare `--` given as
  a value, is read as one, as for `--plugin-dir`. The value is inline JSON: 2.1.341 reads a `--settings` value that parses as JSON as
  settings and writes no file for it, and reads anything else as a path, so a malformed value would
  fail the launch. A shell spawn carries no clodex argument, so it gets no rows.
  `src/claude-mod-picker.ts`. Every launch first removes what an earlier clodex launcher
  passed down (`scrubInheritedModEnv`; `clodex claude` does it before `buildChildEnv` writes the
  launch's own window, `claudeModLaunchBase`, so a fresh window equal to an inherited seed is
  kept). Nothing is injected below the floor, with the switch off (`CLODEX_CLAUDE_MOD` or
  `claudeMod` in config.json set to `0`, `false`, `no` or `off`, any case; the variable wins), or
  into a binary that carries a clodex patch (`clodex claude`: the manifest's binary by real path,
  version, size and hash, and a manifest without a hash is not patched; the
  wrapper: the VS Code selector's verdict where it settled the bytes, else size then hash of the
  file the spawn starts).
- **A forced subagent model.** While `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is true (`1`/`true`/`yes`/
  `on`), Claude Code drops every agent's own model — the Agent tool's, a definition's, the one a
  hook sets, a Workflow `agent()`'s (that one before any hook sees it) — and runs the agent on
  `CLAUDE_CODE_SUBAGENT_MODEL`, or its parent's model when that is unset or `inherit` (2.1.337
  bundle; the same strings in 2.1.340). Model mix writes both variables. The mod routes a tag only
  when it is exactly `CLAUDE_CODE_SUBAGENT_MODEL`'s value, and refuses every tag while the agent
  would run on its parent's model, naming the variable; its Agent description says the choice is
  off instead of listing models. A Workflow `{ model }` cannot be refused: Claude Code clears it first and logs
  `Workflow agent model "<id>" ignored`.
- **Other models Claude Code picks after the hook** (2.1.337, the strings in 2.1.323 and 2.1.340).
  `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` (not empty or `inherit`) replaces the model of every agent
  inside a Workflow run — Workflow `agent()` spawns (the event carries `workflow`) and Agent calls
  their agents make — but not the main conversation's own agents. The hook cannot tell an Agent
  call inside a Workflow from one any other agent makes (both carry only `parentAgentId`), so the
  mod routes a tag on both only when it is exactly the variable's value, and the description says
  so. Claude Code's own check (`pr()` in 2.1.335) refuses a model managed `deniedModels` matches or
  `availableModels` does not admit, and the resolver then picks another model. The mod reads the
  merged settings and each source (`$.settings.read`, `{ source: "policy" }` included) and refuses a
  tag, or a new agent's clodex model, when a read fails, when any source reports `deniedModels`
  (Claude Code keeps it only from managed policy) or a non-empty `modelOverrides`, or when any
  `availableModels` does not hold the exact id the hook sets; it lists only admitted models in the
  description. `modelOverrides` reaches `pr()` through its entitlement check: a model that
  `modelOverrides` maps a Claude model the account is not entitled to onto is refused like that
  model (`EJ()`/`D0()`), which a mod cannot predict without the account's entitlements. The rules are literal,
  never a copy of Claude Code's prefix, case and decoration matching. Not handled: a runtime
  fallback model (`--fallback-model`/`fallbackModel`) can still move an agent after repeated
  overload or 404 errors, and managed settings that failed to load make Claude Code refuse every
  model and run agents on their parent's (`pW()`), which a mod cannot see.
- **A resumed agent.** Claude Code hands the hook the model the agent was started on. After the
  hook, 2.1.334 and 2.1.335 first drop that model, silently, when Claude Code reads it as a retired
  Claude model (`!S1(en(model))` in 2.1.335, `!AD(nn(model))` in 2.1.334; 2.1.323 and 2.1.325 keep
  it), and the agent resumes on its parent's model. That reading canonicalises by substring, so
  `clodex:requesty:anthropic/claude-sonnet-4-5` or an alias `my-claude-3-opus` is dropped; maps `4.1`
  to `4-1`; puts `claude-` in front of a bare name on a session that talks to Anthropic directly (proxy
  mode), so `sonnet-4-5` is dropped; and reverse-maps through `modelOverrides`. The retired list
  changes with each release, so the mod reads the shape (`resumeDropsModel`, `tag.ts`): it refuses
  to resume an agent on a clodex route whose key holds `claude` in any case, or that `claude-` in
  front makes a stock Claude id, saying to start a new agent. A new agent on such a route still
  routes, with a toast saying it cannot be resumed. A model Claude Code keeps goes through the
  resolver again, so every rule above applies to a resume of an agent on a clodex route: the force
  switch and the settings exactly as for a tag, and the Workflow model whenever it is set, because a
  resume event does not say whether the agent was started inside a Workflow run (stricter than
  2.1.335 needs: its resume never applies the Workflow model). A refused resume says which setting
  refused it and that the agent was not resumed. The version-proof alternative, not built: the
  gateway remembers the route each `x-claude-code-agent-id` was first served on and refuses that agent
  on any other. A tag in the resumed agent's message is read through `deliveredMessage`
  (`tag.ts`): another agent's SendMessage reaches the hook as `<agent-message from="…">`.
- **Names Claude Code reads as its own** (`resolverMeaning`, `tag.ts`). Set as an agent's model,
  `inherit` runs it on its parent's model, `sonnet`, `opus`, `haiku`, `fable`, `best` and `opusplan`
  (with `[1m]`) on a Claude model, and four retired Opus 4 ids on the current Opus (`hQn()`/`LH()`,
  the same lists in 2.1.323 – 2.1.335). The standalone endpoint serves a custom provider's model ids
  verbatim, so it can serve a key by such a name. The mod refuses a tag for one, naming another key
  of the same route (the canonical `clodex:<provider>:<model>` id, which that catalog also
  serves), never advertises or suggests one, and `tool.call` never turns one into a tag. The catalog
  keeps serving them: non-Claude-Code clients send the bare id as it is.
- **The window seed.** `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is clodex's only while `CLODEX_MOD_SEED`
  equals it; the launcher claims the variable only while it is unset, in any spelling on Windows
  (as `claimGatewayHintHeaders`), or when the launch itself wrote it for its launch model
  (`buildChildEnv`), and the mod's `session.start`/`PostModelSwitch` hooks move both to the main
  model's window. A caller's own value, even one equal to the seed, is never marked, so neither the
  mod nor a nested launch's scrub touches it. Subagents compact at the
  session's value.
- **Launch-time patch check** (`runLaunchPatchCheck`): silent when the mod is loaded; when the
  binary is patched, silent if current and one notice if made for an older configuration, telling
  the user to restore it. A bare `clodex patch --restore` restores the patch target
  (`TWEAKCC_CC_INSTALLATION_PATH`, then `~/.local/bin/claude`, then PATH), which `CLODEX_CLAUDE_PATH`
  can make a different file from the launched one, so the notice prefixes
  `TWEAKCC_CC_INSTALLATION_PATH=<quoted launched path>` when they differ (PowerShell syntax on
  Windows; `restoreCommandFor`). The launched binary's version decides everything: at 2.1.324 or
  later, or unknown, a planned mod that could not be set up (not materialised, or `no-mod`) has its
  own warning and the check adds nothing; with the mod switched off it says how to switch it back on
  (`claudeModSwitchedOffAdvice`). Below the floor, as before, except that a patch target at 2.1.324
  or later is never offered the patch and nothing is said about it. The launched binary's version is
  read once, by the plan; the check reuses it when the launched binary is the patch target, and
  reads nothing at all with stdout reserved for an agent. The `clodex-claude` VS Code fallback
  notice follows the same rule (`wrapperFallbackAdvice`).
- **`clodex patch` on versions the mod covers** (`src/patch-deprecation.ts`). On an AOT build
  (`isAotCompiledClaudeBinary`, the same predicate as the launch check) it explains that there is
  nothing to patch and exits 0, after target resolution and the `--restore` dispatch and before the
  local-patch preference, the lock, any backup or the manifest. After a patch, or the "already
  patched" no-op, on 2.1.324 or later it warns that the mod covers this version and leaves a patched
  binary out, and that `clodex patch` is deprecated. Every line follows the mod switch, so none says
  the mod loads when it is off.
- **Wrapper notices.** A server that answers but published no bridge file (it predates the mod)
  gets one stderr line on a chat launch. The VS Code fallback notice, which below 2.1.324 says to
  re-run `clodex patch`, is not shown when the mod is loaded, again only once it is materialised,
  nor when the mod was wanted but could not be set up (that launch's setup-failure warning is the
  only line).
- **The Bash env file** (`src/bash-env-file.ts`, `claude-mod/env.sh`). A proxy-mode launch that
  carries the mod — from `clodex claude --proxy` or the wrapper with a proxy server — sets
  `CLAUDE_ENV_FILE` to `env.sh` in the materialised mod folder, which Claude Code sources before
  each Bash-tool command. It replaces PATCH 10 for the Bash tool only: hooks, MCP and LSP servers
  and the status line still get the launch's environment. A nested plain `claude` started from
  Bash is therefore stock: the user's proxy, no mod.
  - **The file holds no values.** Claude Code copies the env file's text into every Bash `-c`
    argument (2.1.335 `darwin-arm64.js:16746`), which any local user can read in `ps`, and the
    user's original proxy URL can carry credentials. The script is the same text for every launch
    and part of the mod build; what a launch changed travels in Claude Code's environment as
    `CLODEX_BASH_SET_<NAME>` (the value clodex launched with) and `CLODEX_BASH_WAS_<NAME>` (the one
    it replaced), each present only when that value is set. The script reverts each name it lists
    compare-before-revert, then unsets the pair: the network values the contract records, then
    `CLAUDE_CODE_PLUGIN_DIRS`, `CLODEX_MOD_ID`, `CLODEX_MOD_DATA` and `CLAUDE_ENV_FILE` itself as
    they were before the mod. A value a settings layer changed stays.
    The window and its seed go only while they agree, the hint-header opt-in only while it is
    clodex's; `CLODEX_MOD_SEED`, `CLODEX_MOD_LOADED` and the contract always go. A name the script
    does not list is never passed (`BASH_RESTORED_VARIABLES`, tested against the script).
  - **Tracing is off while the script works.** With `set -x` already on, every shell (`sh`,
    `bash`, `zsh`, `dash`) would print `+ export HTTPS_PROXY=<the user's URL, credentials and all>`
    to the Bash tool's output. The script records `$-`, runs `set +xv`, and turns the caller's `x`
    and `v` back on before it chains the caller's file. That keeps clodex's values out of stderr,
    not everything: with `set -x` on, the shell still prints the caller's env-file path as it
    sources it (`+ . /path/to/theirs.sh`), and the caller's file runs with their tracing restored.
  - A caller's own `CLAUDE_ENV_FILE` is sourced **last**, at its absolute path, saved from
    `CLODEX_BASH_WAS_CLAUDE_ENV_FILE` before the reverts: it runs on the environment it would have
    seen without clodex, its values win, and a `set -x` in it cannot trace the reverts. Every
    launch, in either mode, releases what an earlier launch passed down outside Bash (a hook, an
    MCP server, a background session's wrapper): it drops every `CLODEX_BASH_*` variable and puts
    an inherited clodex script — the value its `CLODEX_BASH_SET_CLAUDE_ENV_FILE` names, or any
    `env.sh` in a clodex mod folder — back to the caller's file behind it, or removes it
    (`releaseInheritedBashEnv`). A clodex script is never chained.
  - The file lives and dies with the mod folder: published with it, verified with it, swept with it.
    A launch that loads the mod has it. It is as trusted as the mod's hooks in the same folder.
  - **Not on Windows, nor where the PowerShell tool is on.** Claude Code also parses the env file
    as plain `NAME=value` lines for its PowerShell tool (2.1.335 `win32-x64.js:12550`, `r7l`; the
    same in 2.1.325); one line that is not, and every variable the user's hooks export is dropped
    for PowerShell commands. On Windows that tool is on when `CLAUDE_CODE_USE_POWERSHELL_TOOL` is
    truthy, when Git Bash is missing, under the sandbox's MXC backend, or by a server-side flag
    (`tengu_cobalt_ridge`) clodex cannot see (`win32-x64.js:9354`, `KI`), so a Windows launch gets
    no file and its Bash commands keep clodex's network values, as hooks and MCP servers do.
    Elsewhere the tool is on only when the variable is truthy (`1`, `true`, `yes`, `on`, any case,
    trimmed), and such a launch gets none either.
  - **Limitation: a settings-level `CLAUDE_ENV_FILE` wins, from either launcher.** Claude Code
    applies the `env` blocks of its settings sources to `process.env` after launch (2.1.335
    `darwin-arm64.js:6126`) and before it reads `CLAUDE_ENV_FILE` (`:12586`), so a settings
    `env.CLAUDE_ENV_FILE` replaces the script: that session's Bash commands keep clodex's proxy,
    CA and mod variables, as hooks and MCP servers already do, and clodex does not warn. A settings
    `env.CLAUDE_CODE_USE_POWERSHELL_TOOL` instead turns the PowerShell tool on after clodex decided:
    Bash still sources the script and restores, but the PowerShell assignment parser (`r7l`)
    rejects the script and discards the hook exports it would have read. The
    fix is the user's: remove the setting, or chain their file through the `CLAUDE_ENV_FILE`
    environment variable instead, which the script sources last. clodex deliberately does not
    reproduce Claude Code's settings resolution to detect this — the VS Code wrapper included. An
    earlier draft did, and each review round found another source it missed (a FIFO at a settings
    path blocked the launch forever; a user-settings `env.CLAUDE_CONFIG_DIR` moves Claude Code to
    a second settings folder).
  - **Not every Bash call.** Claude Code skips the env file's text for a Bash call it runs with
    credential variables scrubbed (`scrubCredentialEnv`, `darwin-arm64.js:16746`). In 2.1.335 two
    things set it for Bash: the remote-tools serving profile, which runs commands served to a remote
    session "without credential variables" (`:27722`), and the remote-tools dispatcher, which
    forces `scrubCredentialEnv` (with a required sandbox) on calls whose policy stance is unattended
    `own_record` (`:27860`). Those calls keep the launch's environment.
  - Endpoint launches get none: their Bash children keep `ANTHROPIC_BASE_URL`, so a nested `claude`
    is still bridged to the gateway and keeps the mod.

## Server discovery and the `clodex-claude` wrapper

`src/server-runtime.ts`, `src/wrapper-env.ts`, `src/claude-wrapper.ts`.

`clodex server` (both modes) registers itself in `~/.clodex/server-runtime.json` — an **array** of
`{mode, port, pid, caPath (proxy only), startedAt}` records keyed by pid, so a proxy server and an
endpoint server can be advertised simultaneously. Each server removes only its own record on
SIGINT/SIGTERM. The legacy single-object file shape is tolerated on read, wrapped as a one-element
list.

- Read-modify-write is serialized by `~/.clodex/server-runtime.lock`, deliberately the **same pid +
  staleness + ESRCH-liveness pattern as the patcher's `patch.lock`** (10s staleness); after a bounded wait a writer proceeds lockless rather than losing its
  registration. The file is replaced atomically (temp + rename).
- **Stale detection is the reader's job:** readers reject malformed records and dead pids
  (`kill(pid,0)`, EPERM counts as alive); writers additionally prune dead pids under the lock.
- `clodex server --no-discovery` (or `CLODEX_NO_DISCOVERY=1`) opts a server out entirely — e.g. an
  endpoint server used only as a local OpenAI-compatible API that must never co-opt wrapper
  discovery. The per-session MITM spawned by `clodex claude --proxy` never registers either.
- Registration happens after `listenTcpServer` confirms reachability, so a loopback refusal needs no
  retry.

`clodex-claude` (`dist/claude-wrapper.js`) serves both the `CLAUDE_CODE_PROCESS_WRAPPER` contract
(executable first arg = claude binary path, remaining args passed through) and direct terminal use
(binary discovered the same way `clodex claude` discovers it, honoring `CLODEX_CLAUDE_PATH`). `orderWrapperServerCandidates`
prefers **proxy mode over endpoint** (bridging keeps Claude Code's own Anthropic auth), newest
`startedAt` breaking ties. One concurrent TCP probe round covers every candidate; the
highest-priority responder wins. When none answers, only timed-out probes retry under one shared
500ms deadline — definitive connection errors fail immediately.

The wrapper then launches claude with one of three environments (`src/wrapper-env.ts`), and the
branches are asymmetric:

- **proxy-mode server** — sets the proxy variables to `http://127.0.0.1:<port>`, deletes
  `ANTHROPIC_BASE_URL`, sets `NODE_EXTRA_CA_CERTS` when the record carries a CA path, and removes
  the Anthropic proxy bypass.
- **endpoint-mode server** — deletes the proxy variables and sets `ANTHROPIC_BASE_URL` to
  `http://127.0.0.1:<port>/anthropic` plus the local gateway API key, and
  `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` unless the user set it (below).
- **no live server** — an untouched env: **a down server must never break launching claude.**

Env computation is the pure `computeWrapperEnv`.

### VS Code's bundled binary

In the inspected VS Code extensions 2.1.267 and 2.1.273, macOS can point
`claudeCode.claudeProcessWrapper` at the spawnable `clodex-claude` executable; Linux follows the
same POSIX launch path, and Windows points it at the `.exe` from `clodex install-vscode-launcher`
(below), which starts the same wrapper. The Linux host path was not run for this change. The
extension invokes it as `clodex-claude <bundled-claude> <args...>`, sets
`CLAUDE_CODE_ENTRYPOINT=claude-vscode`, and clears the child-session markers. With a live
**proxy-mode** server, that exact host/shape enables one conservative target change:

- `CLODEX_HOME/patch-state.json` must contain the complete current manifest, including full
  `pristineSha256` and `patchedSha256` fingerprints;
- the handed-in file's full SHA-256 must equal `pristineSha256`; and
- the manifest's different `binaryPath` must still be an executable file whose full SHA-256 equals
  `patchedSha256`. The target is rechecked at the exec handoff.

"Executable" is `requireWrapperExecutable` in `src/wrapper-target.ts`: `access(X_OK)` on POSIX;
on Windows, where libuv's `access` ignores `X_OK` entirely, a `.exe` name — the shape the spawn
fallback starts directly. A `.cmd`/`.bat` (spawned through `cmd.exe`, naming any program) is
refused on either side. File identity around the hash-to-exec window is compared from
`statSync(path, { bigint: true })`: `dev`, `ino`, `size`, `mode`, `mtimeNs`, `ctimeNs`. Bigints
because NTFS file reference numbers are 64-bit (a 16-bit sequence over a 48-bit MFT record — NTFS
layout, and libuv reports the whole value; past sequence 32 a double rounds it, which
`tests/wrapper-target.test.ts` shows with a synthetic id), and nanoseconds because NTFS stamps are
100 ns units and the `*Ms` doubles round them. What the `windows-launcher` job measures
(`tests/wrapper-substitution.windows.test.ts`): `ino` is non-zero and stable across stats, an open
handle and a hard link; `dev` equals the volume serial; `ctime` moves on an in-place same-size
rewrite with `mtime` restored (it is the NTFS ChangeTime, and `birthtime` is the creation time);
`mode` changes with the read-only attribute; `access(X_OK)` passes for a text file; and the
selector declines exactly that rewrite between prepare and finalize. First run (2026-09-17,
`windows-latest`, Node 24.20): `ino` sequence 3, well under 2^53; `dev` 0xd6f2a281 = the C: serial;
`ctime` +80 ms across the rewrite with `mtime` and `birthtime` unchanged; mode 0o100666 → 0o100444;
SHA-256 of 200 MB 1180 ms then 348 ms on one run, 177 ms then 183 ms on the next — a few hundred
milliseconds per eligible spawn in steady state, with the occasional first-touch second.

Only then does the wrapper run the recorded patched install, preserving every original argument
following the handed-in path. A missing/legacy/invalid manifest, an already-patched or same-file
input, different bytes (even at the same size or version), a missing/changed target, or any read
failure keeps the handed-in path authoritative. It never falls through to ordinary Claude binary
discovery, runs a version subprocess, writes state, caches a decision, or patches at launch. Chat
and extension helper commands are both eligible for verified substitution. When verification fails,
the wrapper emits its one bounded stderr notice only for the persistent SDK chat spawn, identified
by `--output-format stream-json` or `--input-format stream-json` without
`--no-session-persistence`. Auth, MCP, plugin, edit-hook, and nonpersistent suggestions helpers stay
silent when refused so their own error text remains first. The inspected VS Code extension source
records main-chat stderr in the **Claude VSCode** output channel with a `From claude: ...` prefix.
This output-channel behavior
was not exercised in a running editor. Stdout remains the Agent SDK protocol channel. A fingerprint
mismatch still reads the full handed-in executable on each eligible spawn before refusing; selection
is deliberately not cached.

If VS Code itself inherits `CLAUDECODE=1` because it was launched from inside a Claude Code session,
the extension removes that marker from the chat environment but helper commands merge it back from
the extension host. The chat remains eligible for substitution while helpers keep the handed-in
binary; neither path selects an unverified executable.

**Substitution stops where the mod covers the extension's binary** (`modReplacesPatchedCopy`,
`src/wrapper-substitution-gate.ts`). The wrapper first prepares the launch of the handed-in binary
as it is, and runs it instead of the patched copy only when that prepared launch loads the mod,
gives Bash the env file as a regular file, knows the binary's version, and names this proxy server's
bridge file, which the mod's own reader (`parseBridgeText`, through `readBridgeFile`) accepts with
this server's port and pid. Then the selector (and its full hash) never runs. Otherwise — a server
from before the mod, a bridge without `lookup`, an unknown version, below the floor, the switch off,
a mod that could not be written, a script missing from it, Windows, the PowerShell tool on in the
launch environment — the launch is prepared again for the selector's choice, and substitution and
its notice are as above, so a VS Code session never has neither PATCH 10 nor the env file. The gate
checks only what clodex controls: Claude Code settings that set `CLAUDE_ENV_FILE` or
`CLAUDE_CODE_USE_POWERSHELL_TOOL` are the limitation above, the same here as from `clodex claude`.

This substitution does not apply to endpoint mode, no-server launches, `--check`, direct terminal
use, or ordinary/background `CLAUDE_CODE_PROCESS_WRAPPER` children. Tool, hook, and agent
children carry child-session markers; background pty wrappers instead lose the `claude-vscode`
entrypoint. Both shapes therefore keep their handed-in executable. The extension and installed CLI
update independently: while their source artifacts differ, the wrapper deliberately launches the
extension's bundled copy and the picker may omit clodex entries. After either channel updates,
below Claude Code 2.1.324, align the builds and re-run `clodex patch`; re-run it after favorites or
patch configuration changes as well. From 2.1.324 the wrapper loads the mod into the handed-in
binary instead, and its fallback notice never advises the patch (`wrapperFallbackAdvice`). Equal
version labels are not enough because supported same-version distributions have shipped different
bytes.

The wrapper stays silent about that drift beyond its one output-channel line, by design: it runs on
every spawn and must stay fast and fail-open. The loud warning lives in the two user-run commands
instead (#257): `clodex patch` (after a successful patch and on the "already patched" no-op, which
is the run a user makes after the extension self-updated) and `clodex install-vscode-launcher` (on
every platform, against the manifest's `claudeVersion`/`binaryPath`; no manifest, no check).
`src/editor-extension-version.ts` reads the installed version from each editor's default extensions
directory under `os.homedir()` — VS Code, Insiders, `.vscode-server`, VSCodium, Cursor, Windsurf —
preferring `extensions.json` (superseded version directories linger) and falling back to a numeric
version sort of `anthropic.claude-code-<version>[-<platform>]` directories minus `.obsolete`. It
only reads, prints nothing when no editor has the extension, and compares version labels only, so
its silence is not proof of equal bytes. The fix command follows the patched install: a global
npm install gets `npm install -g @anthropic-ai/claude-code@<v>` — decided by comparing the patched
path against `npm root -g` (spawned once, only when a warning is printed; a shell on Windows for
`npm.cmd`; any failure means the generic text), because a path-shape rule also matched Claude Code's
npm-local `~/.claude/local/node_modules`, project `node_modules`, and other Node versions' roots,
none of which `npm install -g` updates. The native installer (`.local/share/claude/versions/<v>`)
gets `claude install <v>`; anything else gets a generic instruction naming the path. Every variant
ends with `clodex patch` on its own line (Windows PowerShell 5.1 rejects `&&`).

**The wrapper must `exec` into claude (`process.execve`), never spawn it as a child.** Claude Code
starts each background pty host with `detached: true`, then delivers resizes to that process group
via `process.kill(-process.pid, 'SIGWINCH')`. A wrapper that parents claude keeps the group-leader
role,
claude's pid stops matching its group id, and the signal dies as ESRCH inside a silent catch —
background sessions freeze at their startup size. Interactive sessions hide this entirely, because
there the kernel delivers SIGWINCH through the controlling terminal. `execve` is POSIX-only and
needs Node 22.15, so Windows and older 22.x keep a spawn fallback (on Windows without a shell for
a native `.exe` or npm's plain `claude.cmd` forwarder, see below); it **aborts the process on
syscall failure instead of throwing**, which is why the binary is re-checked immediately before the
call rather than relied on to fall back. Any shell launcher in front of the wrapper must `exec` too.

### Spawning Claude Code on Windows

`planClaudeSpawn` (`src/claude-spawn.ts`) decides the spawn for both `launchClaude` and the
wrapper's fallback. **The arguments clodex hands to Claude Code must not cross a `cmd.exe` command
line**: with `shell: true` Node joins the file and arguments with spaces and hands the line to
`cmd.exe /d /s /c` unquoted, so a path with a space is split — the program's own path included,
so an npm install under a profile with a space should not start at all (inferred from Node's code
and cmd.exe's `/s` rule; the control case in `tests/claude-launch.windows.test.ts` logs what
actually happens) — JSON and quoted arguments lose their quotes, an empty argument vanishes and
`%VAR%` is expanded. This covers the hop from clodex to Claude Code only; whatever launched clodex
(npm's own `clodex.cmd` shim, a terminal) parsed its command line before clodex saw it. On
Windows:

- a native `.exe` target is spawned as given, `shell: false`, argv array;
- a `.cmd` whose text is exactly cmd-shim's for a native bin (`CMD_SHIM_FORWARDER`: the
  eight-line preamble and one `"%dp0%\…\x.exe" %*` line, byte for byte apart from line endings
  and the spaces before `%*`) yields the `.exe` it names, read with the patcher's cmd-shim reader
  (`readNpmShim`, `src/npm-shim.ts`), which is then spawned the same way. Nothing is trimmed —
  cmd.exe keeps a trailing space in `SET dp0=%~dp0 ` — and the reader alone is not enough: it
  finds a forwarding line anywhere in a file, which is right for naming the program to patch but
  would skip a hand-written `.cmd` that sets variables, exits or calls something around that line.
  No path is canonicalized: cmd.exe's `%~dp0` is the directory the launcher was invoked from, and
  the named `.exe` is started by that name even when it links to a differently named file;
- anything else keeps the caller's old spawn: a hand-written `.cmd`, the legacy `cli.js` bin
  (whose launcher picks its own Node), npm's `.ps1`/extensionless shims, a launcher naming a
  missing file. `launchClaude` uses a shell for everything there, the wrapper only for
  `.cmd`/`.bat` (`wrapperSpawnShell`, since Node refuses to spawn those without one).

Off Windows the target is spawned as given with no shell, as before. Consequences of the child now
being Claude Code rather than `cmd.exe`:

- **Ctrl+C is not forwarded on Windows** (`forwardsInterruptToChild`), in either caller. With
  processed console input a Ctrl+C reaches every process attached to the console, the child
  included, and libuv implements `kill('SIGINT')` there as `TerminateProcess`, which can kill
  Claude Code before its own handler runs. A no-op listener is installed before the spawn and
  removed when the child ends (`on`, not `once`), so no Ctrl+C takes the Node default exit under a
  running child. Claude Code's interactive TUI turns processed input off and reads Ctrl+C as a
  keystroke, so this matters for `-p` and startup. It applies to the shell fallback too: cmd.exe
  now gets the Ctrl+C itself (and may ask "Terminate batch job?") instead of being killed while
  Claude Code ran on unparented. Off Windows the first Ctrl+C is forwarded, as before.
- **Spawn failures are reported by clodex.** Node throws synchronously from `spawn()` for most
  codes — `EFTYPE` for a non-program named `claude.exe` such as npm's text placeholder, `EINVAL`
  for a `.cmd` without a shell — and emits `'error'` only for `EACCES`, `EAGAIN`, `EMFILE`,
  `ENFILE` and `ENOENT`. A shell that started printed its own diagnostic for the target; a direct
  spawn does not. `launchClaude` finds the binary and plans the spawn before it mutes the
  terminal, then routes both failure forms through the same cleanup as a child exit: it queues
  `clodex: could not start Claude Code (<file>): <error>`, restores the terminal and listeners and
  returns 1. The wrapper prints its `failed to launch` line and exits 127.

`getClaudeVersionForBinary` still runs `--version` through a quoted shell string on Windows (a
`.js` entry runs under `process.execPath` instead); it passes no caller arguments.
`tests/claude-spawn.test.ts` drives both call sites with `process.platform` reporting `win32` and
`spawn` intercepted; `tests/claude-launch.windows.test.ts` runs the built CLI and wrapper against
a compiled fake `claude.exe` on the `windows-launcher` job.

**Keep the wrapper tiny and its imports minimal** — it runs for every spawned agent process. Setup
doc: `docs/background-agents.md` (shipped via the `docs` entry in package.json `files`).

### The Windows VS Code launcher (`clodex install-vscode-launcher`)

`src/vscode-launcher.ts`, `launcher/clodex-claude-launcher.cs` (shipped via the `launcher` entry in
`files`; deliberately **not** a `bin` — a bin-link would put a `.cmd` shim in front again).

The Claude Code VS Code extension spawns `claudeCode.claudeProcessWrapper` with no shell and
`windowsHide`, as `<wrapper> <bundled claude.exe> <args...>`; the setting is one executable string
with no argument field. On Windows npm installs `clodex-claude` as three script shims
(extensionless POSIX shell, `.cmd`, `.ps1`) and no executable; the spawn rejects them with
`spawn EINVAL` (#196, #234). The command compiles a native `.exe` on the
user's machine with the C# compiler inside the .NET Framework (`%WINDIR%\Microsoft.NET\
Framework64\v4.*\csc.exe`, then `Framework\`), C# 5 language level, and publishes it to
`<CLODEX_HOME>\bin\clodex-claude.exe` by temp-and-rename (`publishFileByRename`). No prebuilt
binary ships (Defender/SmartScreen on unsigned Go/C executables) and no npm lifecycle script runs
it (pnpm 10 blocks them, npm runs them silently).

The launcher:

- forwards the **raw command line** from `GetCommandLineW` minus its first token (its own path,
  quoted or not, per the C runtime's argv[0] rule) rather than re-quoting `string[] args` — .NET
  Framework has no `ArgumentList`, and CRT re-quoting is lossy for JSON and empty arguments;
- runs `"<node.exe>" "<dist/claude-wrapper.js>" <tail>` with both paths **baked in as constants**
  at compile time (`process.execPath` and the installed package's `dist/claude-wrapper.js`);
  falls back to `node.exe` on `PATH` if the baked Node is gone, exits 127 with a re-run message if
  the wrapper script is gone;
- creates a job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, starts Node `CREATE_SUSPENDED`,
  assigns it, then resumes — so the extension killing the launcher takes Node and claude with it.
  The job handle is never closed on purpose; process exit closes it. Every Win32 return is checked:
  job creation/configuration/assignment failure prints one `warning: … cancellation cleanup is not
  guaranteed` line and continues; a failed resume or wait terminates the child and exits 1 with a
  one-line reason;
- returns `true` from its console control handler for Ctrl+C/Break so the child, which shares the
  console, handles them; exits with the child's exit code.

The launcher chooses no binary. It hands the wrapper the bundled `claude.exe` the extension named,
and the wrapper applies the substitution rules above unchanged (`wrapperSubstitutionEligible` has
no platform term); the selected `.exe` is then started by the wrapper's Windows spawn fallback
without a shell, with the fallback notice already written to the inherited stderr.

Every environmental input of the command (platform, env, node path, compiler runner, scratch root)
is an option, and `tests/vscode-launcher.test.ts` drives the whole path against a fake `csc.exe`
in a fake `%WINDIR%` tree, plus a tsup-built package layout for the default path resolution. The
real compile and the real executable are covered by **`tests/vscode-launcher.windows.test.ts` on the
`windows-launcher` CI job** (`windows-latest`): it runs the built `dist/cli.js` so the runner's own
Framework `csc.exe` compiles the shipped source, then spawns the `.exe` the way the extension does
(no shell, argv array) with node.exe + a probe script as the "bundled claude" — argument values
with spaces, quotes, JSON, `""`, `%PATH%`, `&|<>^` and non-ASCII arrive at the probe unchanged
through node and the wrapper, stdin/stdout/exit code pass through, killing the launcher takes node,
the probe and its grandchild down, and a stale baked wrapper path exits 127 with the re-run hint.
That job is also what proves the inner boundary: the wrapper's Windows spawn fallback starts a
native `.exe` directly (`planClaudeSpawn`, above), and the JSON/`%PATH%` assertions only hold on
that direct path. Off Windows the file is skipped at collection. The C# source can
also be compile-checked and its command-line splitting executed on macOS/Linux with the .NET SDK
(`LangVersion=5`).

The same job runs `tests/wrapper-substitution.windows.test.ts`, the Windows counterpart of the
patched-install selection tests in `tests/claude-wrapper.test.ts`: `tests/fixtures/fake-claude.cs`
is compiled with the runner's `csc.exe` into a stand-in `claude.exe` (answers `--version`, reports
which copy of itself ran by looking for clodex's `/*ccpatch:` marker in its own overlay bytes), the
fake bundle is appended after a sentinel, the REAL `runPatchCommand` patches it with tweakcc mocked
byte-for-byte (latin1, not utf8 — the head is a PE image), and the launcher built by the first
suite is spawned as the extension spawns it with a pristine copy as the handed-in path. It asserts
the patched copy runs for chat and helper spawns, that a same-size different-bytes copy runs as
handed in with one stderr line written before the binary's own output (both fds into one file),
that refused helper spawns stay silent, and that a dead server disables substitution. Its first
suite records the NTFS facts listed above and prints the SHA-256 time for a 200 MB file.


## Config and env isolation

`src/paths.ts`, `src/config.ts`, `src/env.ts`:

- Config home `~/.clodex`, override `CLODEX_HOME`. Keychain service `clodex` supports chunked
  entries for Windows credential size limits.
- Preferences: `lastModel`, `lastProvider`, `recentModelsByProvider`, `favoriteModels`,
  `modelAliases`, `claudeBridgeMode`, `serverBridgeMode`, `appPathOverrides`, `localPatchesEnabled`,
  `recentLaunchFolders`, `server*`. All writes skipped when `dryRun`.
- `CLODEX_CLAUDE_PATH` overrides Claude Code binary discovery (`src/claude-binary.ts`, re-exported
  by `src/launch.ts`; the wrapper imports it directly so `launchClaude` stays out of its chunk).
- `buildChildEnv()` copies `process.env`, deletes conflicting `ANTHROPIC_*`/related vars, and sets
  `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`/`ANTHROPIC_MODEL` **for the child only**. Claude Code may
  persist the model to `~/.claude/settings.json` itself; that is outside clodex's control (reset
  with `claude --model sonnet`).
- **`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` goes to every child pointed at a clodex endpoint gateway**
  — `buildChildEnv` with a gateway port, and the wrapper's endpoint-mode branch — and nowhere else
  (`GATEWAY_HINT_HEADERS_ENV`, `src/wrapper-env.ts`). It makes Claude Code send its gateway hint
  headers to a custom base URL; clodex needs one of them, `x-claude-code-compaction`, to send
  compaction requests with tool calls disabled (`translation.md`). The headers stay on this machine:
  neither gateway forwards inbound headers to a provider. A direct third-party base URL
  (`buildChildEnv` without a port) does not get it, because that provider would receive the headers.
  Proxy mode does not either: Claude Code sends them to Anthropic's own base URL by default.
  **clodex owns only a value it set.** A user's own value, `0` included, is never touched, even
  toward a clodex gateway. When clodex sets it, it also sets `CLAUDE_CODE_CLODEX_GATEWAY_HINT_HEADERS`
  to the same value (`GATEWAY_HINT_HEADERS_OWNER_ENV`), and every launch path — `buildChildEnv`,
  `buildHttpProxyChildEnv` and both wrapper branches with a live server — first undoes an inherited
  value that still matches its marker (`releaseGatewayHintHeaders`, compare-before-revert like the
  network contract). So an endpoint launch's Claude Code that runs clodex again toward proxy mode or
  a third-party URL does not pass the opt-in on. A plain `claude` started from inside an endpoint
  session (the Bash tool, say) still inherits it, along with `ANTHROPIC_BASE_URL`; no clodex code
  runs there. A `0` in a Claude Code settings file beats the process env (measured on 2.1.286 and
  2.1.340), and compaction then falls back to the prompt-text rule.
- `CLODEX_UPSTREAM_IDLE_TIMEOUT_MS` and `CLODEX_UPSTREAM_TOTAL_TIMEOUT_MS` are resolved by the
  process serving provider requests. `clodex claude` owns that server in-process. With a standalone
  `clodex server`, restart that server with the variables set; putting them only on a
  `clodex-claude` wrapper cannot reconfigure it. Request-time notices are immediate on standalone
  server stderr, while `clodex claude` queues them as described below.

## Parent diagnostics while Claude Code runs

`src/parent-notice.ts`. `launchClaude` mutes `process.stdout/stderr.write` for the child's whole
lifetime because the child inherits the terminal — but clodex's gateway runs in the same process and
produces the warnings documented above. Those sites call `emitParentNotice`, an **opt-in, enumerable
channel**; there is no prefix rule, since a prefix would silently enrol future writers.

Notices are **queued, not painted.** Parent and child share one PTY with no render lock, so a live
write lands mid-frame or on the prompt where it reads as typed input — both observed against real
Claude Code. Sanitizing the message cannot make a live write safe. The queue (bounded, overflow
counted) is flushed in `restore()` once the child has exited, with a synchronous `process.on('exit')`
backstop; the `--debug-file` `[parent] ...` copy stays immediate.

Every terminal write is guarded against an **asynchronous EPIPE** — a closed pipe
(`clodex claude 2>&1 | head -n 1`) reports through the stream's `error` event *after* `write()`
returns, so a synchronous try/catch cannot contain it, and an unhandled one would kill the gateway
out from under a running child.

## Outbound proxy

`src/outbound-proxy.ts`. `installOutboundDispatcher()` (called at the top of `main()`) always
installs the package undici dispatcher globally with HTTP/2 disabled. It uses `EnvHttpProxyAgent`
when `HTTP_PROXY`/`HTTPS_PROXY` are configured, so every fetch-based call (OAuth device flow/refresh,
model-list and models.dev refresh, AI-SDK upstream calls) honors those variables and `NO_PROXY`;
otherwise it uses a direct `Agent`. Pinning fetch to HTTP/1.1 prevents Node 26's bundled undici 8
from retaining a destroyed pooled HTTP/2 session and failing every later request to that origin.

Three transports do not use the undici dispatcher and share the same resolver instead:

- The `ws`-based OAuth Responses WebSocket gets an `https-proxy-agent` CONNECT tunnel via
  `outboundWsProxyAgent()`.
- The raw first-party Anthropic passthrough creates one keep-alive `outboundHttpProxyAgent()`
  synchronously after the local bridge binds and reuses it.
- Proxy mode's **pass-through CONNECT tunnels** — every `CONNECT` the MITM listener does not
  intercept, which in proxy mode is all of the child's non-Anthropic web traffic, since the child's
  `HTTPS_PROXY` points at that listener. `startHttpProxy` keeps a `Map` of
  `outboundHttpProxyAgent()` instances keyed by resolved proxy URL and calls `agent.connect()` per
  CONNECT (a fresh socket each time, so sharing is safe); the map is destroyed and cleared on close.
  Without the agent the handler falls back to the direct `net.connect()` it always used.

Each of the three resolves its proxy per target, so `NO_PROXY` still applies. The raw passthrough
and CONNECT handler guard against naming the local listener — by exact address, literal loopback
spellings (including `localhost.` and IPv4-mapped IPv6), or a local interface behind a wildcard
bind — and connect directly rather than recursively tunnelling through themselves. For other
aliases and A→B→A cycles, the CONNECTs from the raw passthrough, pass-through tunnels, and WebSocket
agents carry a per-process random `x-clodex-proxy-hop` header. The CONNECT handler refuses its own
marker with HTTP 508 only where it would otherwise re-dial through the outbound proxy, and emits a
diagnostic naming the proxy env var; a literal self-target instead tunnels direct. An unrecognized
marker is ignored. Undici fetch CONNECTs do not carry the marker: if a fetch enters a loop, the
listener's next CONNECT uses a marked agent and terminates it. Inbound marker values are removed
before forwarding to the real upstream, including raw Anthropic requests and upgrades. The plain
HTTP and intercepted TLS refusal sites are defence-in-depth for manually supplied markers, not
reachable loops from clodex's own CONNECT headers. With `NODE_USE_ENV_PROXY=1`, forwarded plain-HTTP
requests can still loop even when `HTTP_PROXY` uses literal `127.0.0.1` (see #285). A middle
proxy that removes the header, or that originates its own CONNECT instead of relaying ours
(including another clodex), defeats this guard;
only literal spellings remain protected in that case. The passthrough agent checks once at bind
time; the CONNECT handler must re-check per request and reads `proxyServer.address()` **inside the
handler rather than caching it at startup**, because `listenTcpServer` resolves `listen()` and only
then probes the port, so a CONNECT arriving during that probe would find an unset cache and disarm
the guard. Its warning is emitted once per server.

Malformed proxy URLs also warn and fall back to direct connections. All of these warnings go through
`emitParentNotice`, not `console.error`: the CONNECT paths fire while the spawned Claude Code owns
the terminal and `launchClaude` has muted the parent's stderr, so a bare write would never be seen.

Claude Code's own `NO_PROXY` matcher has two behaviors worth knowing before changing this area:
`no_proxy || NO_PROXY` means **lowercase wins outright — do not union the casings**, and `*` is
bypass-all **only as the entire value** (a list-member `*` matches nothing).

## WebSocket upgrade forwarding in proxy mode

WebSocket upgrade requests inside intercepted `api.anthropic.com:443` connections use
`forwardAnthropicUpgrade` (`src/http-proxy/server.ts`). It connects to the fixed Anthropic
origin with the ordinary passthrough agent and TLS settings, preserves the upgrade status and
headers from the upstream response, forwards any buffered head bytes, and pipes the sockets in
both directions. Upstream HTTP rejections remain HTTP responses with correct chunk framing. Client
disconnects and proxy shutdown cancel the upstream request and socket. This path does not
translate models or inspect audio. Voice workloads use it to stream over persistent WebSocket
connections.

---

