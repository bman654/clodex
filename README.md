# clodex

[![npm version](https://img.shields.io/npm/v/%40bman654%2Fclodex.svg)](https://www.npmjs.com/package/@bman654/clodex)

**clodex** lets you use your ChatGPT plan, OpenAI API models, OpenCode Go or Ollama Cloud models, or models from a custom OpenAI-compatible server with Claude Code as first-class model choices.
You can use them anywhere you use Anthropic models like Opus and Sonnet — as the main session model, and in subagents, workflows, and agent teams. Clodex integrates them directly into Claude Code, using Claude Code's system prompt.
It works with your existing Claude Code plan WITHOUT violating Anthropic's ToS, and it signs in to your ChatGPT plan through OpenAI's official [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) flow for open-source apps.
No messing with CMUX or child codex processes or any of that stuff.
You can finally have Fable and Sol work together to solve the hardest problems.

![Model picker](./docs/model-picker.png)

You can also run clodex as a local OpenAI-compatible endpoint in front of an OpenAI API key or another configured provider, so any OpenAI-compatible client can use it. Models from your ChatGPT plan are the exception: OpenAI's terms let clodex offer them to Claude Code only (see [ChatGPT plan: Claude Code only](#chatgpt-plan-claude-code-only)).

> clodex is derived from the original [relay-ai](https://github.com/jacob-bd/relay-ai) project, heavily modified and streamlined for this one use case, with the full commit history preserved.

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for how to scope a PR and what the quality bar is.

## Quick Start (ChatGPT plan)

```bash
npm install -g @bman654/clodex          # 1. install the CLI (Node 22+)
clodex providers auth chatgpt  # 2. sign in with your ChatGPT plan (Sign in with ChatGPT)
clodex models                  # 3. pick favorite models and aliases
clodex models --alias sol=clodex:chatgpt:gpt-6.2-sol
clodex models --alias luna=clodex:chatgpt:gpt-6-luna
clodex models --alias terra=clodex:chatgpt:gpt-5.6-terra
clodex patch                   # 4. (Claude Code below 2.1.324 only) make those models first-class
clodex claude                  # 5. launch Claude Code on an OpenAI model
```

1. **Install** — puts the `clodex` command on your PATH.
2. **Sign in** — opens ChatGPT in your browser and asks you to approve **clodex** as a connected app. clodex registers as its own app (not as the Codex CLI), so it shows up in your ChatGPT settings, where you can review its usage and disconnect it at any time. The token is stored in your OS credential store. The sign-in needs a browser on the same machine, because ChatGPT redirects back to `127.0.0.1`. (API-key users: `clodex providers add` instead. Already signed in with the older Codex sign-in? See [Moving from the Codex sign-in](#moving-from-the-codex-sign-in).)
3. **Pick models** — an interactive manager for favorites (max 20) and short aliases like `sol` so you do not need to type the long names. Favorites drive the `/model` switch menu, the proxy-mode `/model` picker and routing, and the patcher.
4. **Patch** *(Claude Code below 2.1.324 only; deprecated)* — on Claude Code 2.1.324 and later, skip this step: `clodex claude` and `clodex-claude` load [clodex's Claude Code mod](#clodexs-claude-code-mod), which lets agents use clodex models without changing the binary. On older versions, `clodex patch` bakes your favorites and aliases into the Claude Code binary so they pass model validation, appear in `/model`, and report their real context windows; it is required there if you want to use clodex-routed models as subagents via the Agent tool. Re-run after each `claude` update; `clodex patch --restore` undoes it.
5. **Launch** — starts Claude Code bridged to the model you choose.

## Supported providers

| Provider | Auth | Support |
|---|---|---|
| OpenAI | API key | Fully supported by the clodex maintainer |
| ChatGPT plan (Sign in with ChatGPT, `chatgpt`) | OAuth | Fully supported by the clodex maintainer — **recommended** for ChatGPT plans |
| ChatGPT plan through the Codex sign-in (`openai-oauth`) | OAuth | **Deprecated** — still works; use `chatgpt` for new setups |
| OpenCode Go | API key | Community-supported — maintained by its contributor |
| Custom OpenAI-compatible server (OpenRouter, vLLM, …) | API key, or none | Community-supported — maintained by its contributor |
| Ollama Cloud | API key | Community-supported — maintained by its contributor |

**Community-supported** means the maintainer holds no account for that service,
so it cannot be exercised against the live API here or debugged when the vendor
changes something. Such an integration is reviewed and tested like everything
else and shipped gladly — it just depends on its contributor when upstream
moves. New providers land under this tier by default.

## Difference between Clodex and other solutions

| Feature | Clodex | relay-ai | CLIProxyAPI | Various process-based solutions |
|--------|--------|----------|-------------|----|
| url       | https://github.com/bman654/clodex |  https://github.com/jacob-bd/relay-ai | https://help.router-for.me/ |    |
| Works with Claude Code Plans without violating Anthropic TOS | ✅ | ✅ | ❌ | ✅ |
| Can use all claude models + All Codex models together? | ✅ | ✅ | ❌ | ✅ |
| Claude Code aware of true model context window size | ✅ | ❌ | ❌ | n/a |
| Supports Agent tool | ✅ | ❌ | ✅ | ❌ |
| Supports use in Dynamic Workflows | ✅ | ✅ | ✅ | ❌ |
| Routed models use Claude Code skills/tools | ✅ | ✅ | ✅ | ❌ |
| Routed models use Claude Code system prompt | ✅ | ✅ | ✅ | ❌ |
| Supports use in skill/agent frontmatter | ✅ | ❌ | ✅ | ❌ |
| Supports OpenAI prompt caching | ✅ | ❌ | ? | ✅ |
| Uses Websockets to talk to OpenAI API | ✅ | ❌ | ? | ✅ |

### Claude Code Plans and ToS

It's important to understand that any tool that duplicates Claude Code's OAuth login flow violates Anthropic's Terms of Service
and risks getting your account banned.  Any tool that initiates a Claude Code OAuth flow from outside of the Claude Code app falls
into this category.

Another way to tell: if a tool needs you to set `ANTHROPIC_BASE_URL` to a custom value, Claude Code can't run on your plan credentials — so the only way that tool can use your plan is by duplicating Claude Code's OAuth flow, which is against the ToS.

Clodex avoids this. In proxy mode it uses an HTTP proxy to intercept requests bound for `api.anthropic.com`: by default, requests for an Anthropic model pass through unmodified, still carrying Claude Code's own auth token untouched — your plan credentials are never duplicated or replaced.

### ChatGPT plans and OpenAI's terms

`clodex providers auth chatgpt` uses OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) flow for open-source apps. clodex registers itself as a connected app under its own name, you approve it in the browser, and its requests go to the public OpenAI API (`api.openai.com`) and count against your ChatGPT plan's usage. You can review that usage at [chatgpt.com/settings/usage](https://chatgpt.com/settings/usage), and clodex is listed in your ChatGPT settings, where you can disable it. While it is disabled, signing in and token renewal still work, but every model request is refused with a usage-limit message; enabling it again restores access. The access token lasts an hour and clodex renews it automatically; according to OpenAI's documentation, the sign-in stays valid as long as clodex is used at least once every 30 days.

`clodex providers remove chatgpt` deletes the local token and asks OpenAI to revoke it, and tells you if OpenAI did not confirm the revocation. The "clodex" entry stays listed in your ChatGPT settings, where it can be disabled but not deleted. Signing in again after a removal registers clodex anew, so you may see more than one "clodex" entry there.

#### ChatGPT plan: Claude Code only

OpenAI's [Sign in with ChatGPT terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) don't allow a connected app to offer general-purpose API access to other tools. clodex therefore serves `chatgpt` models to Claude Code only:

- `clodex claude` works as usual, in proxy and endpoint mode.
- `clodex server`'s OpenAI-compatible endpoint (`/openai/v1/…`) doesn't list `chatgpt` models and refuses requests for them.
- The Anthropic-format endpoint (`/anthropic/v1/…`) serves `chatgpt` models only to requests from Claude Code, recognized by its `claude-cli/` user agent. Other clients get a 403 for these models. This is a good-faith check to honor the terms, not access control.

Other providers, including the deprecated `openai-oauth` sign-in, are not affected.

#### Moving from the Codex sign-in

The older `openai-oauth` provider signs in with the Codex CLI's identity and talks to ChatGPT's Codex backend. It still works but is deprecated. To move to `chatgpt`:

```bash
clodex providers auth chatgpt                           # sign in once
clodex models                                           # add the "ChatGPT" models you use as favorites
clodex models --alias sol=clodex:chatgpt:gpt-6.2-sol    # re-point each alias you use
clodex patch                                            # if you patch Claude Code below 2.1.324, re-run it
clodex providers remove openai-oauth                    # optional, once you no longer need it
```

An alias can only point at a favorite, which is why the favorites come first.

Both providers can stay configured side by side; their models differ only in the provider part of the name (`clodex:openai-oauth:…` versus `clodex:chatgpt:…`). Additional ChatGPT accounts work the same way as before: `clodex providers auth chatgpt --account work`, selected at launch with `CLODEX_OAUTH_ACCOUNT=work`. That variable applies to both ChatGPT providers:

- A provider with an account by that name uses it.
- A provider with no named accounts at all ignores the variable (with a warning) and keeps its own sign-in.
- A provider that has named accounts, but not that one, is left out of the launch with a warning when the other provider has the name; launching it explicitly (for example `--provider chatgpt`) is refused. When no provider has the name, the launch is refused.

## Bridge modes

Both `clodex claude` and `clodex server` support two bridge modes. A mode flag applies to **that run only**; to change a command's default, add `--save-mode` (e.g. `clodex claude --endpoint --save-mode`). With no flag and nothing saved, both commands default to **proxy** mode, which works with your existing Claude auth.

- **`--proxy`** (the default): a selective man-in-the-middle proxy for `api.anthropic.com`. Claude Code keeps its normal Anthropic login while models named `clodex:<provider-id>:<model-id>` (or their saved aliases) route to the selected configured provider. Switch with `/model clodex:chatgpt:gpt-6-sol` or `/model sol` after patching.
- **`--endpoint`**: `clodex server` runs a local Anthropic-format gateway. `clodex claude` sets `ANTHROPIC_BASE_URL` to its own gateway or, for some single-model launches, [directly to the provider](#webfetch-rules-and-safe-startup). When you use the interactive picker with favorites, the gateway serves your starting model plus favorites for live switching in `/model`.

> [!TIP]
> Sign in to Claude Code as usual to keep using your plan. The proxy leaves Anthropic requests untouched unless you opt into [WebFetch rules](#webfetch-rules-and-safe-startup) for separate page processing. The diagram shows the default behavior.

```mermaid
flowchart LR
    CC["Claude Code<br/>(own Anthropic login)"] -->|"HTTPS via HTTPS_PROXY,<br/>trusts the clodex CA"| MITM["clodex MITM proxy"]
    MITM --> DEC{"model is clodex:...<br/>or a saved alias?"}
    DEC -->|"yes — routed request,<br/>clodex-managed provider credentials"| UP["Configured provider<br/>(OpenAI / OpenCode Go)"]
    DEC -->|"no — passed through untouched,<br/>Claude Code's Anthropic credentials ride along"| ANT["api.anthropic.com"]
```

When endpoint mode uses the local gateway, Claude Code connects with a local API key rather than Anthropic account credentials. Its startup `/v1/models` fetch powers the `/model` menu:

```mermaid
flowchart LR
    CC["Claude Code<br/>(ANTHROPIC_BASE_URL + local API key,<br/>no Anthropic account credentials)"] -->|"Anthropic-format /v1/messages<br/>+ local API key"| GW["clodex gateway<br/>(:17645/anthropic)"]
    CC -->|"GET /v1/models at startup"| GW
    GW -->|"model catalog with context windows<br/>(feeds the /model menu)"| CC
    GW -->|"routed request,<br/>clodex-managed provider credentials"| UP["Configured provider"]
```

> [!TIP]
> Using Claude Code's agents view or background agents? Ask your Claude Code agent to read [docs/background-agents.md](docs/background-agents.md) and set it up for you — one global `clodex server --proxy` plus the `clodex-claude` wrapper bin bridges every claude process automatically.

> [!TIP]
> Using the Claude Code VS Code extension? Point it at `clodex-claude`; follow the [VS Code setup](docs/background-agents.md#vs-code-model-picker). On Claude Code 2.1.324 or later, `clodex-claude` loads clodex's Claude Code mod into the extension's own Claude Code, so agents can use clodex models and `/model <alias>` works. It also passes clodex's `/model` rows, but whether the extension's own model picker lists them is untested. If you have a verified clodex-patched install of the same build, it launches that instead, with clodex rows in the picker, when the extension's Claude Code is below 2.1.324, the mod is switched off or cannot be set up for that launch (for example without a running `clodex server --proxy`, or with Claude Code's PowerShell tool on), or you are on Windows. On Windows, `clodex install-vscode-launcher` first builds the `.exe` the extension needs to launch Claude Code through `clodex-claude`; see [docs/windows-setup.md](docs/windows-setup.md).

## CLI reference

### `clodex claude [options] [claude-flags]`

Launch Claude Code bridged to configured model providers. Unrecognized flags (and everything after `--`) pass through to Claude Code (`-c`, `--resume`, `--print`, …).

| Flag | Effect |
| --- | --- |
| `--endpoint` | Set `ANTHROPIC_BASE_URL` to a local gateway or, for some single-model launches, the provider directly |
| `--proxy` | Proxy bridge mode for this run: keep Claude Code's Anthropic auth; `clodex:` models route to configured providers (default when nothing is saved) |
| `--save-mode` | With `--endpoint`/`--proxy`: save that mode as the `claude` default |
| `--dry-run` | Run the wizard but print a launch preview instead of launching (never persists anything) |
| `--trace` | Write debug logs to `~/.clodex/logs/` and show errors on exit |
| `--fast` | Request fast mode (`service_tier=priority`) on ChatGPT-plan routes (`chatgpt` or `openai-oauth`); equivalent to `CLODEX_SERVICE_TIER=fast` |
| `--provider <id>` | Endpoint mode only: boot provider id of a configured provider (e.g. `chatgpt`, `openai`, `openai-oauth`, `opencode-go`, `ollama-cloud`, or `custom-<name>`); with `--model`, skips the wizard |
| `--model <id>` | Endpoint mode only: boot model id; with `--provider`, skips the wizard |
| `--context <model=stop>` | Use a different share of a model's context window for this launch only; never saved. Reaches Claude Code through the exported catalog, so a binary patched by `clodex patch` keeps its baked window: below Claude Code 2.1.324, save the stop and re-run the patch; from 2.1.324, run `clodex patch --restore` so the mod loads instead |
| `--help`, `--version` | Help / version |

Notes:

- Claude Code may save the launched model to `~/.claude/settings.json`, so bare `claude` later can still show a clodex model name. Reset with `claude --model sonnet`.
- Non-interactive stdin reuses your last provider/model instead of showing the wizard.

### `clodex server [options]`

Foreground gateway, same two bridge modes, no Claude Code launch — point any Anthropic-format (or OpenAI-format) client at it.

Common options (both modes):

| Flag | Effect |
| --- | --- |
| `--endpoint` | Endpoint mode for this run: Anthropic-format HTTP gateway |
| `--proxy` | Proxy mode for this run: selective `api.anthropic.com` MITM proxy (default when nothing is saved; local only) |
| `--save-mode` | With `--endpoint`/`--proxy`: save that mode as the `server` default |
| `--port <1-65535>` | Listen port (default 17645) |
| `--no-discovery` | Don't advertise this server in `~/.clodex/server-runtime.json` (`CLODEX_NO_DISCOVERY=1` also works). Use it for a standalone endpoint the `clodex-claude` wrapper should ignore. |
| `--ws-diagnostics` | Log sanitized request envelopes and WebSocket head decisions, plus the usage-limit reports the OpenAI socket sends, verbatim (they include account state such as credits) |
| `--help`, `--version` | Help / version |

Endpoint mode only (an error if combined with `--proxy`):

| Flag | Effect |
| --- | --- |
| `--quick`, `--saved` | Start immediately from saved/default settings, skipping the wizard |
| `--listen local\|network` | One-run listen mode override |
| `--providers all\|favorites\|id1,id2` | One-run provider catalog override |
| `--mask-gateway-ids` / `--no-mask-gateway-ids` | Mask or expose vendor names in discovery model ids (see below) |
| `--password <value>` | One-run network-mode server password |

Proxy mode has no extra options — it takes only the common options.

Bare `clodex server` uses the saved default mode (proxy if none saved). Proxy mode starts immediately. Endpoint mode on a TTY opens a short wizard — start from saved settings, or configure: favorites-only catalog?, which providers to expose, discovery-id masking, and listen local/network (network asks for a password). Without a TTY (or with `--quick`/any endpoint-mode option) it skips all prompts and starts from saved settings; network mode then needs a saved password or `--password`.

**`--mask-gateway-ids`:** endpoint-mode discovery ids look like `anthropic-openai-oauth__gpt-5.6`. Some Claude clients validate model names (Claude Desktop / Cowork pickers, Claude Code skill/agent `model:` frontmatter) and reject or filter ids containing non-Anthropic vendor names. Masking reverses the provider and model segments (`anthropic-htuao-ianepo__6.5-tpg`) so vendor strings never appear literally; display names stay readable (`GPT 5.6 (OpenAI)`). As the request `model`, the gateway accepts the masked id, the unmasked id, the canonical `clodex:<provider>:<model>` id, or a saved alias (e.g. `luna`) — and the response echoes back whichever id you sent. Tradeoff: masked ids are unreadable — copy them exactly from the printed catalog. Masking is on by default; use `--no-mask-gateway-ids` for clients that don't need it.

Endpoint-mode endpoints (default port 17645):

```
ANTHROPIC_BASE_URL=http://127.0.0.1:17645/anthropic
OPENAI_BASE_URL=http://127.0.0.1:17645/openai/v1
```

Use any API key locally; network mode requires the server password. Proxy mode prints `HTTPS_PROXY`, `HTTP_PROXY`, `NODE_EXTRA_CA_CERTS`, and adjusted `NO_PROXY` / `no_proxy` values to export. The adjusted bypass lists preserve unrelated hosts while ensuring `api.anthropic.com` reaches the selective proxy. Do **not** set `ANTHROPIC_BASE_URL` in that mode.

If you start Claude Code yourself with [WebFetch rules](#webfetch-rules-and-safe-startup) active, set `CLAUDE_CODE_WEB_FETCH_AGENT=0` along with the other proxy variables printed by `clodex server --proxy`.

Several `clodex server` instances can run at once — each advertises itself in `~/.clodex/server-runtime.json`, and `clodex-claude` prefers a proxy-mode server (newest first) when bridging (see [docs/background-agents.md](docs/background-agents.md)). Pass `--no-discovery` to keep a server out of that file, e.g. a dedicated endpoint you point another tool at.

Examples:

```bash
# Endpoint gateway serving only your favorites, no prompts, for a local client
clodex server --endpoint --quick --providers favorites

# Proxy mode for an existing-auth Claude Code (export the env it prints)
clodex server --proxy
```

### clodex's Claude Code mod

On Claude Code 2.1.324 and later, `clodex claude` and the `clodex-claude` wrapper load a Claude Code mod that ships inside the clodex package, so agents can use clodex models without `clodex patch` and without any change to the Claude Code binary. Both warn at launch if they cannot load it (for example, when something else occupies `~/.clodex/claude-mod/`). Nothing is installed into `~/.claude`: a launch passes the mod to Claude Code with `--plugin-dir` and environment variables, and clodex keeps its copy under `~/.clodex/claude-mod/`. Two kinds of launch get the environment variables only, with no `--plugin-dir` argument: one whose first argument is a Claude Code command word (such as `claude mcp` or `claude doctor`) or an entry flag such as `--version`, and, on Windows, one clodex has to start through a shell.

- **Agents.** Claude Code's main model picks a clodex model for a subagent by opening the agent's prompt with a line such as `[model: sol]`; the Agent tool's description tells it which models this session can use. An agent call that still names `model: "sol"`, as a session created on a patched binary does, is routed the same way. An agent the mod cannot route is refused with the reason, never run on a different model.
- **`/model sol` and `--model sol`** work as before.
- **`/model` picker.** In proxy mode (`clodex claude`, or `clodex-claude` with `clodex server --proxy` running), the `/model` picker lists your saved aliases (each row's description starts with the alias) and favourites after Claude Code's own models (in their place, if your own `modelPicker` sets `replaceBuiltInOptions`); an `availableModels` list still filters them. clodex passes them with Claude Code's `modelPicker` setting, as a `--settings` argument beside `--plugin-dir`. That setting is taken whole from one place, so if your own Claude Code user settings define `modelPicker`, your rows are listed first and clodex adds only the models they do not already list. A launch that passes its own `--settings`, or whose SDK host delivers settings (`--initialize-fields settings`), gets no clodex rows, and a `modelPicker` in managed settings replaces them. Endpoint switch-menu launches get their rows from Claude Code's model discovery instead.
- **Context windows.** The main model's window is set when the session starts and when you switch models. A subagent compacts at the session's window rather than its own; for an agent on a ChatGPT or other OpenAI-format model with a smaller window, [the context guard](#the-context-guard), on by default, answers its requests past that model's own compaction point with "prompt is too long", which prompts Claude Code to compact it (for windows of 113,000 tokens and up).
- **Resume through clodex.** A session created through clodex and resumed with plain `claude` has no mod, so its tagged agents run on the parent's model.
- **Agent teams.** Teammates that run inside the lead's session (`"teammateMode": "in-process"` in Claude Code's settings) can start agents on clodex models as the lead can. A teammate Claude Code opens in its own tmux pane gets only part of the lead's settings (iTerm2 panes are untested). It runs on the model it was given (tested in proxy mode and with a local endpoint gateway), but it cannot name a clodex model for its own agents: its Agent tool does not list them, so its model may pick a Claude model instead, and a clodex model it names is refused with a reason that says so. It also assumes a 1M-token window for a clodex model, so it may compact too late for a model with a smaller one. Use in-process teammates with clodex models.
- **A server started before you updated clodex** cannot tell the mod which models it serves; restart it once. `clodex-claude` says so when it finds one.
- **Organizations that allow only managed mods.** If your organization's managed settings turn on Claude Code's `allowManagedModsOnly`, Claude Code leaves clodex's mod out, and agents cannot use clodex models. A launch that loads the mod warns about it: `clodex claude` with its other launch warnings, and `clodex-claude` for an editor or SDK chat or when its errors go to a terminal. An agent refused because its `[model: …]` line went unread names the policy as the likely cause. clodex reads the managed settings files it can (not the Windows registry), so the warning is a strong hint rather than a certainty. An administrator can install the mod: the clodex package ships it ready to copy as a Claude Code plugin marketplace in `dist/claude-mod/` (its README lists the managed settings that enable it, which go in the same managed settings that turn the policy on). The mod's build id, which is in the plugin's name, changes only when the mod itself changes, not with every clodex release; when users move to a clodex whose mod is a new build, those warnings name the new folder and the setting to change. A managed copy installed from clodex 2.23.0 predates this: once users upgrade, and while it is the only clodex copy the managed settings enable, it refuses agents that ask for a clodex model with advice to restart background sessions (`claude daemon stop --any`), which does not help. Install the new folder and change the `enabledPlugins` entry to its name instead.
- **Turning it off.** Set `"claudeMod": "off"` in `~/.clodex/config.json`, or `CLODEX_CLAUDE_MOD=off` for one process. With the mod off, agents on Claude Code 2.1.324 and later cannot use clodex models unless the binary is patched, and from 2.1.339 not at all.
- **A patched binary** gets no mod: clodex leaves it out of a binary that carries a clodex patch. Run `clodex patch --restore` to return Claude Code to stock and use the mod. It restores the Claude Code `clodex patch` targets; if `CLODEX_CLAUDE_PATH` launches a different one, set `TWEAKCC_CC_INSTALLATION_PATH` to that binary for the restore (the launch-time notice about an out-of-date patch prints the exact command).
- **What you give up by dropping the patch.** The patch also gave the commands Claude Code runs for you — the Bash tool, hooks, MCP servers — your own network settings (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`) in place of the ones clodex sets so Claude Code reaches its proxy. Without the patch, hooks and MCP servers inherit clodex's values. The Bash tool gets yours back in a proxy-mode launch outside Windows, from an env file the mod carries ([details](docs/background-agents.md#setup-steps)); elsewhere its commands inherit clodex's values too. Proxy-mode launches get clodex's `/model` rows back (see `/model` picker above); whether an editor extension's own model picker lists them is untested.

### `clodex patch`

> [!WARNING]
> `clodex patch` is deprecated and will be removed in a future release. From Claude Code 2.1.324, [clodex's Claude Code mod](#clodexs-claude-code-mod) does this without patching. After patching Claude Code 2.1.324 or later, `clodex patch` says so. From 2.1.339, Claude Code is compiled ahead of time and contains no JavaScript to patch: `clodex patch` explains that, changes nothing, and exits successfully.

Patch the installed Claude Code binary so clodex favorites and aliases are first-class: accepted by the Agent tool's model field, listed in `/model`, resolved to their real ids, and reporting the correct context window.

| Flag | Effect |
| --- | --- |
| `--restore` | Restore the pristine (unpatched) Claude Code binary |
| `--trace` | Show per-site `OK`/`SKIP`/`FAIL` results |
| `--enable-local-patches` | Persistently enable the fixed local patch module |
| `--disable-local-patches` | Disable local patches and rebuild from pristine bytes without them |
| `--help` | Help |

On Windows, when Claude Code was installed with `npm install -g`, the `claude` on your PATH is a small launcher script (`claude.cmd`, `claude.ps1`, and an extensionless one) rather than the program itself; `clodex patch` follows it to the program and patches that. (On macOS and Linux npm makes a symlink instead, which always worked.) If the launcher cannot be followed — its program moved or removed, or it names two different programs — `clodex patch` stops without touching anything and tells you to set `TWEAKCC_CC_INSTALLATION_PATH` to the program directly.

The patch map is built from your favorites and aliases; context windows come from provider metadata. A pristine per-version backup is kept — recorded against the install it was made for, so a machine with two installs of one Claude Code version restores each from its own bytes — and a manifest (`~/.clodex/patch-state.json`) makes re-runs no-ops until your config or Claude Code version changes — then the binary is restored first and re-patched fresh. Below Claude Code 2.1.324, `clodex claude` checks patch freshness at launch and offers to re-patch (a non-blocking notice when not interactive); from 2.1.324 it never offers the patch, and with the mod switched off it says how to switch it back on. Below Claude Code 2.1.324, re-run `clodex patch` after every `claude` update.

If an editor has the Claude Code extension below 2.1.324 installed at a different version from the Claude Code `clodex patch` just patched — the extension and the CLI update independently, so they can end up on different versions — `clodex patch` warns and prints the commands that align them (for example `npm install -g @anthropic-ai/claude-code@2.1.276` then `clodex patch` for a global npm install, or `claude install 2.1.276` for a native install; any other install, such as Claude Code's own `~/.claude/local` install or a project's `node_modules`, is named with its path so you can update it with the tool that installed it). An editor launching Claude Code through `clodex-claude` runs the patched install only when the two builds match, so until then its model picker drops the clodex models. The editors checked are VS Code, VS Code Insiders, the VS Code remote server (`~/.vscode-server`), VSCodium, Cursor and Windsurf, each in its default extensions directory under your home; nothing is printed when none of them has the extension. From 2.1.324, with the mod switched on, an extension gets no warning: `clodex-claude` loads the mod into the extension's own Claude Code, and moving the CLI to the extension's version would only trade the mod for a patched binary. With the mod switched off, the warning for such an extension tells you to switch it back on, never to install and patch its version, which from 2.1.339 cannot be patched. The check compares version numbers only, so no warning does not prove the builds match, and it never modifies the extension directory.

#### Local patches (trusted code)

Local patches are an explicitly enabled extension layer for private transforms that do not belong in clodex itself. They are part of `clodex patch`, so like it they are for Claude Code below 2.1.324. Put one self-contained ES module at `~/.clodex/local-patches.mjs` (or `$CLODEX_HOME/local-patches.mjs`) and opt in with `clodex patch --enable-local-patches`. It must be a regular UTF-8 file no larger than 1 MiB. File presence alone never loads it.

Enabling this feature executes that JavaScript with your full user permissions; it is not sandboxed. Only use code you trust. Clodex never searches the current project, its installation, dependencies, or `node_modules` for patches.

The module must default-export an array. Each site has a unique lowercase `id` and an `apply` function that returns the complete source and emits the generated `marker` exactly once when it applies:

The `source` your `apply` receives is every JavaScript module in the binary joined together, with a ``/*clodex:module-boundary`;{}"]*/`` line between them. This is true of every Claude Code version — a pre-2.1.242 binary carries the bundle plus five small helper modules; a 2.1.242-or-later one carries the bundle split across roughly 1,370. Match and replace as you always have; just do not add or remove one of those lines, or the whole patch is refused. (The punctuation in the marker is there so that a wildcard bounded by a character class cannot run across a module boundary.)

If your transform works by **position** rather than by matching an anchor, mind where it lands: text prepended to `source` goes into the first module and text appended to it goes into the last, and neither is necessarily the module that runs at startup. Anchor your edit to text you match, the way the examples below do.

```js
export default [
  {
    id: 'example-site',
    apply(source, { marker }) {
      const anchor = 'exampleAnchor()';
      if (!source.includes(anchor)) return source;
      return source.replace(anchor, `${marker}${anchor}`);
    },
  },
];
```

Clodex hashes the captured module bytes into patch freshness, so editing the file triggers a pristine rebuild. The module is then applied after all built-in routing sites as one transaction: if any local site fails, every local change is discarded, the complete built-in patch still publishes, and `--trace` reports the failure. Local sites receive markers in the separate `/*clodex-local:...*/` namespace and cannot add, remove, or replace built-in `/*ccpatch:...*/` markers. Before publishing local output, Clodex compares exact postconditions captured from every successful built-in site and reruns the built-in verifier. Keep the module deterministic and self-contained; imported helper files are not part of its freshness identity.

### `clodex models` / `clodex favorites`

Manage favorite models (max 20) and short aliases. Favorites feed the endpoint-mode `/model` switch menu, the proxy-mode `/model` picker and routing, and the patcher. Saved to `~/.clodex/config.json`.

| Flag | Effect |
| --- | --- |
| *(none)* | Interactive manager: search all providers or browse one at a time |
| `--list` | Print the exact `clodex:<provider-id>:<model-id>` names (and aliases) without opening the manager |
| `--alias <name=target>` | Save a short name for a favorite, e.g. `--alias sol=clodex:chatgpt:gpt-6-sol` (the `clodex:` prefix is optional in the target) |
| `--daybreak` | With `--alias`: send that alias's requests under OpenAI's Daybreak cybersecurity access program. See [Daybreak aliases](#daybreak-aliases) |
| `--unalias <name>` | Remove a saved short name |
| `--context <model=stop>` | Choose how much of a model's context window to use: `standard`, `max`, `default` to clear, or a token count such as `500k`. Applies to this run unless `--save` is given |
| `--save` | With `--context`: store the stop as that model's default |
| `--json` | Print resolved metadata for saved favorites as JSON (ids, aliases, context stop and windows, output limit, pricing boundary, effort levels). A model saved under several aliases lists them all in `aliases`, in saved order; `alias` is the first. Diagnostics go to stderr so stdout stays parseable |
| `--help`, `--version` | Help / version |

Alias names may not be Claude's own model words (`opus`, `haiku`, …) or look like an Anthropic
model id (`claude-opus-9`); a name like `claude-review` is fine. An alias saved before this rule
keeps working.

If you remove an alias that a session or agent still uses, clodex refuses requests for it with
"clodex does not serve '…'" instead of answering them with another model. In the default proxy
mode a removed name that starts with `claude-` goes to Anthropic, which refuses it. A
single-model `clodex claude --endpoint` gateway serves aliases for that model and refuses aliases
for other models. A direct connection bypasses the gateway, so clodex cannot resolve aliases there.

clodex also refuses an agent whose prompt begins with a `[model: …]` routing tag that nothing in
the session acted on, including a near miss such as `[Model: sol]` or `[model: sol] please`,
rather than run it on another model. If you typed such a line by accident, reword it. The tag is
the first line that is not blank, and it counts only when it starts in the first column: an indented
code sample such as `    [model: string]` is ordinary prompt text.

#### Daybreak aliases

OpenAI's [Daybreak](https://developers.openai.com/api/docs/guides/daybreak) cybersecurity access
programs are selected request by request. On a ChatGPT-plan sign-in (`chatgpt`, or the deprecated
`openai-oauth`), an alias saved with `--daybreak` selects one on every request it sends:

```bash
clodex models --alias luna-blue=clodex:chatgpt:gpt-6-luna --daybreak
```

Requests through `luna-blue` then carry the Daybreak program; the same model under its `clodex:` id
or another alias is unchanged. You don't choose the program: your account's model catalog lists the
programs each model accepts, and clodex picks Daybreak Blue, or Daybreak Red when that is the only
one offered — the same choice Codex makes.

Eligibility depends on the model and your account, as recorded in your saved model catalog:

- `--daybreak` refuses to save the alias if the catalog doesn't offer Daybreak for the model, or if
  the alias name is one the endpoint server already answers as a model id (such as `gpt-6-luna`).
  If a provider you add later has a model with exactly that id, `clodex server --endpoint` serves
  that model under the name instead and reports the alias inactive at startup.
- A catalog saved by an older clodex has no Daybreak information until you run
  `clodex providers refresh-models`.
- If a refresh later shows the model no longer offers Daybreak, the alias becomes inactive.
  `clodex models --list` and server startup say why, and its requests are refused with that reason
  rather than sent without Daybreak. Machine-readable `clodex claude` launches skip the startup
  report, so check `clodex models --list`.
- Until you refresh, a model whose Daybreak access was withdrawn fails with OpenAI's HTTP 403, which
  Claude Code shows as an authentication error.

`clodex models --list` shows which aliases send Daybreak. To turn it off, save the alias again
without `--daybreak`.

The dedicated Daybreak model (`gpt-daybreak-blue-latest`) needs no flag; OpenAI applies Daybreak
Blue to it already.

#### Context stops and the pricing boundary

A context window is a cost dial as much as a capacity number. OpenAI prices GPT-5.5
and later prompts above **272,000 input tokens at 2x input and 1.5x output for the
full request**, which is why the Codex catalog reports a 272,000 window rather than
the model's ceiling. Newer families inherit the same boundary, so a model released
after this was written is covered without a clodex update. For ChatGPT-plan
models whose catalog reports that window, the default `standard` stop stays at the
line and a larger window is something you ask for. GPT-6.1 Sol through a ChatGPT-plan
sign-in is the exception: its catalog reports a 500,000 window and OpenAI charges ChatGPT
plans no long-context fee up to it, so clodex puts its boundary at 500,000 and warns only
for a larger stop such as `max`. Through an API key it keeps the 272,000 boundary.
**OpenAI API-key models retain their full API context window by default**, so their
`standard` stop can already exceed the pricing boundary. Choose a smaller numeric stop
if you want to limit exposure to the higher rate, for example
`clodex models --context clodex:openai:gpt-6-sol=250k --save`.

```sh
clodex models --context sol=max --save     # this model's default, with a cost warning
clodex claude --context sol=max            # this launch only, nothing saved
clodex models --context sol=default --save # back to the provider's tuned window
```

Each stop is reported with the numbers behind it: the raw window, the effective
window a client should fill, and the account ceiling a larger stop can reach. A stop
above the ceiling is clamped and says so. When a request's own reported token count
crosses the boundary, clodex warns once per model for the life of the process,
because the client's token count and the provider's differ after translation and only
the provider's settles it. This warning covers both OpenAI API keys and ChatGPT
plans, including model lists saved before pricing warnings were supported; no manual
model refresh is needed.

Two things worth knowing about the numbers:

- **Clodex reports the window the provider actually gives, and holds nothing back.**
  Deciding how much of a window to leave free is the client's job — Claude Code
  already reserves a fixed amount below whatever window it is told, and shrinking the
  number first only costs usable context. A provider that declares a share of its own
  is still honoured; clodex just never invents one. Use `--context` if you want a
  smaller window than the provider offers.
- **A window nobody published is not a ceiling.** Some servers list their models
  without saying how much context each one takes. Clodex reports the 200,000 Claude
  Code assumes anyway, but that number is a guess, not a measurement — so
  `clodex models --context <model>=1m --save` raises it instead of being clamped back
  down to the guess. Clamping still applies in full wherever a window *is* published,
  by the provider or by clodex's own catalog. If the model is already baked into a
  patched binary below Claude Code 2.1.324, re-run `clodex patch` so it picks the new window up
  (from 2.1.324, run `clodex patch --restore` so the mod loads instead). Set this model up
  before this version? Run `clodex providers refresh-models <provider>` once — an older
  clodex stored the guess as if the server had published it, and until you refresh it is
  indistinguishable from a real limit and still clamps.
- **The account ceiling moves.** It is server-side and per-account, and it has
  changed by more than 2x within a single day in the past. `max` reads whatever the
  catalog reports now and clamps to it, so a stale ceiling shrinks the stop rather
  than overshooting it.

#### The context guard

Claude Code compacts a conversation when it nears the window it was told about. A clodex
model's window is often a pricing stop rather than a hard limit — a ChatGPT 272,000 window
sits well below what the provider accepts — and Claude Code does not always know it: a
subagent compacts at the session's window, not its own model's: for an agent on a 272,000-token
ChatGPT model in a session with a 500,000-token window, Claude Code's default settings compact
it near 467,000.
The context guard answers that, and **it is on by default**.

Turn it off with `CLODEX_CONTEXT_GUARD=off`, or `"contextGuard": "off"` in
`~/.clodex/config.json`; the environment variable wins in either direction. Restart the gateway
after changing it.

| Mode | What it does |
| --- | --- |
| `enforce` (default) | Sizes each Claude Code request to a model clodex serves in OpenAI format (ChatGPT, the OpenAI API and other OpenAI-compatible providers) before sending it. Once a request reaches the point where Claude Code would auto-compact for that model — the window minus 33,000 tokens — the gateway answers with Claude Code's own `prompt is too long` error instead of sending it, which prompts Claude Code to compact near that model's own window |
| `off` | Does nothing. Any value other than `enforce` or `off` also means `off` |

What `enforce` does not do:

- **The size is partly an estimate.** Once the model has answered in a conversation, the guard
  starts from the provider's own count for the longest earlier request the new one still begins
  with, and estimates only what was added since. With no such count — the conversation's first
  request, or after the gateway restarts, a compaction, or a change to earlier messages that no
  older count predates — it estimates the whole request from its bytes rather than the provider's
  tokenizer, so it can act somewhat early or late. Thinking signatures, which for OpenAI models
  hold the encrypted reasoning clodex sends back, are left out of the estimate. If the size cannot
  be measured, the request is sent as if the guard were off.
- **It is not a hard cap.** A compaction request is always sent, and so is a request that
  compacting cannot shrink: a prompt whose first round of tool calls is larger than the window
  on its own, or a request that is already a summary plus the newest round. A provider that accepts more than
  the stop serves and bills those.
- **It does nothing for windows below 113,000 tokens.** There a summary plus a round or two
  can already fill the window, a refusal can end the turn, and the guard has not been shown
  to do as well as Claude Code compacting on its own.
- **It cannot raise a window.** An agent whose model has a larger window than the session's
  still compacts at the session's point.
- **It uses the window clodex reports.** When nothing gives a model's window (not the server,
  clodex's catalog or a saved stop), that is clodex's fallback of 200,000. Raise it with
  `clodex models --context <model>=<size> --save`.
- **A request just after a compaction can itself be refused** when the summary plus the
  rounds Claude Code kept exceed `min(threshold / 2, 100,000)` tokens. Claude Code then
  compacts again.
- **With auto-compact turned off in Claude Code, a refusal ends the turn**, in a main session
  too, and before Claude Code's own stop for that window, while the provider may still have
  room. If you work with auto-compact off, set the guard to `off`.

Refusals are noted in the `--trace` debug log only.

#### WebFetch rules and safe startup

Choose which model processes a page without switching the conversation. Leave `web-tools.json`
absent or use `{}` or `{"rules":[]}` for the usual behavior, including on OpenAI models.
Clodex reads the file only when `clodex claude` or `clodex server` starts. After editing it,
restart that command. Reconnecting `clodex-claude` to a running server does not reload rules.

**Proxy (`clodex claude --proxy` and `clodex server --proxy`).** Both native Claude and
Clodex models can have rules. The proxy chooses an available favorite based on the model
that requested WebFetch, even when the separate page request names Haiku. Only that request
is redirected. Other requests for Claude still go to Anthropic with their original bytes and
Claude Code credentials. A rule does not prevent other traffic to Anthropic.

With active rules, `clodex claude --proxy` and `clodex-claude` using `clodex server --proxy`
set `CLAUDE_CODE_WEB_FETCH_AGENT=0` for the Claude Code process they start, even without the
clodex mod. This asks Claude Code to turn off the built-in `web-fetch` agent for the whole
launch, even for models without a rule. It does not disable WebFetch. The agent can otherwise
handle the page itself, leaving no separate request for clodex to route.

The variable may not work in every version. Rather than rely on it alone, clodex also includes
`Agent(web-fetch)` in `permissions.deny` when it supplies `--settings`. If you or your editor
(such as T3 Code) supply `--settings`, clodex leaves it alone and does not add a second one.
You can append `Agent(web-fetch)` to your existing `permissions.deny` in those settings or in
`~/.claude/settings.json`. Clodex never writes that file. Keep your other settings and denials;
for example, if you already deny `Read(./.env)`:

```json
{ "permissions": { "deny": ["Read(./.env)", "Agent(web-fetch)"] } }
```

**Private gateway (`clodex claude --endpoint`).** For a different target, save both models
as favorites and select the Favorites Catalog at launch. An explicit single-model launch
serves only that model, even with other favorites.

**Server (`clodex server --endpoint`, local or network).** For `/anthropic/v1/messages`,
use the connection and model IDs from the server's catalog, not a masked name or alias in
`web-tools.json`. Clients can still use those names. Provider and favorites filters apply to
both the conversation and the page reader, including the fallback. Rules never publish extra
models.

With `--listen network`, the server checks its usual password before a request can select
or change a page reader. The same agent ID in different sessions can use different readers.
Session and agent IDs come from clients, not from authentication: clients sharing the password
and the same IDs can change each other's reader. Share the server only with trusted clients.

Targets must be available translated models, not Anthropic passthrough routes or connections
to `api.anthropic.com`. At startup the gateway checks each target, including the fallback,
against its catalog without probing them or blocking launch. It warns about unavailable targets
(fallback first) and groups any beyond the first three on one line. Long lists are truncated.
A missing, denied or failing target returns an error instead of sending the page elsewhere.
For assigned pages, clodex caps the requested reply at 32,000 tokens where the provider
accepts an output limit. It leaves smaller limits and the conversation unchanged. When a
reader request fails, clodex names the connection and model. When the cause is available,
it distinguishes DNS failures, timeouts, payment required (402) and missing resources (404).
If clodex cannot reach the provider to refresh OAuth credentials, check your connection
first. If OpenAI returns 429 or 503 while refreshing a Codex sign-in, try again later.
If the provider rejects the credentials, check that connection in clodex rather than
signing back into Claude Code.

Clodex uses the last recognized conversation turn for each session and agent, including
agents started by Workflow, not the model named by a background probe. The same rule applies
to recognized parts of a long page requested with `offset`. Ordinary aliases use the same
rule; Daybreak aliases do not.
A known model without a rule keeps its usual route. Missing session or agent history, or a
subagent detected without its own ID, uses `unknownSource.webFetch` if set, otherwise the
usual route. History is bounded and expires after 24 hours of session inactivity. Overlapping
turns from the same agent cannot be matched to individual calls, and unrecognized page
requests follow the usual route.

If an `agent` hook runs inside a subagent before WebFetch, it can replace the model clodex
remembers for that subagent. The page may then follow the hook model's rule instead.
If an `agent` hook runs in the main conversation, later pages in that session stop following
model rules and use `unknownSource.webFetch` if set, otherwise the usual route.

**Direct connections.** Some single-model `clodex claude --endpoint` launches send requests
straight to an Anthropic-compatible provider. Clodex cannot see the page processing request
there. A rule for the selected connection and model or a fallback target (`unknownSource.webFetch`)
stops the launch. Rules for other models alone leave the direct address, model and credentials
unchanged. Clodex never inserts a gateway automatically.

To set rules, create `web-tools.json` by hand next to `config.json` in `~/.clodex`
(or `$CLODEX_HOME`). Clodex never creates it. Move both files together when moving your
settings. For example, using illustrative catalog IDs:

```json
{
  "rules": [
    {
      "source": { "providerId": "source-provider", "modelId": "model-a" },
      "webFetch": { "providerId": "target-provider", "modelId": "model-b" }
    }
  ],
  "unknownSource": { "webFetch": { "providerId": "target-provider", "modelId": "model-c" } }
}
```

Use one rule per source model. Use `providerId` and `modelId` for a catalog model, even on a
**direct connection** with a Claude model name. Only a native Claude model passed through
by `--proxy` uses `"source": { "anthropicModelId": "claude-haiku-5-5" }` instead.
Use connection and model IDs, never URLs or credentials.

`unknownSource.webFetch` is optional and requires at least one model rule. It names a target
only for cases where the source model cannot be identified, not for a known model without a
rule or a failed target. WebFetch covers only separate processing of an already downloaded
page, not WebSearch.

Fix an unreadable or invalid rules file before launching. Help, provider management and
restore remain available. To check whether an explicit single-model launch would bypass
a rule without starting a session, use
`clodex claude --endpoint --provider <provider> --model <model> --dry-run`.
On a normal launch, `--save-mode` can save the mode before this check.

### `clodex providers [subcommand]`

| Subcommand | Effect |
| --- | --- |
| *(none)* | Provider hub wizard |
| `add` | Add OpenAI, OpenCode Go or Ollama Cloud with an API key, add a custom OpenAI-compatible server by base URL, or sign in with ChatGPT |
| `auth chatgpt` | Sign in with your ChatGPT plan through Sign in with ChatGPT (browser; `--account <name>` for an additional account; `--new-registration` to register clodex anew if signing in again keeps failing, or to move a sign-in to another ChatGPT account. clodex may then appear twice in ChatGPT's settings; the old entry can be disabled there) |
| `auth openai` | **Deprecated.** The older Codex sign-in for ChatGPT plans (device code; `--browser` for workspaces that disable device codes). Use `auth chatgpt` for new setups |
| `list` | Show configured providers |
| `remove <id>` | Remove a provider by id |
| `refresh-models [id]` | Update cached model lists |

For models of the deprecated `openai-oauth` provider that use Responses-Lite (the catalog's `use_responses_lite` flag), refresh
warns when the catalog requires a newer Codex client version than clodex sends, including a
model the catalog does not offer to clodex's version even though its published minimum is
lower. Those models stay cached but are hidden from clodex's selectable catalog to avoid
version rejections. Update clodex to a release supporting the required version to make them
available again. Saved favorites and aliases are preserved but unavailable while their models
are hidden: a patched model picker can still list them, and choosing one gets an error from
clodex instead of reaching OpenAI ("model route … is unavailable" in the default proxy mode,
"clodex does not serve …" from `clodex server --endpoint`). Older caches without this metadata need a refresh for newly
discovered models. Known built-in models use their seeded minimums when absent from the cache
and their seeded flags when discovery omits them. Models not using Responses-Lite do not send
this version header and are not hidden by this check. This check does not establish your
account's model entitlement. The `chatgpt` provider has no client-version gate, so none of this
applies to it.

Providers supported: `chatgpt` (ChatGPT plan, Sign in with ChatGPT), `openai` (API key, platform.openai.com), `openai-oauth` (ChatGPT plan through the deprecated Codex sign-in), `opencode-go` (OpenCode Go API key), and `ollama-cloud` (Ollama Cloud API key). OpenCode Go exposes its Anthropic Messages, Chat Completions, and Responses models; only entries whose transport has been verified, live or against OpenCode's per-model endpoint table, are included. See [OpenCode Go provider](docs/opencode-go.md).

Ollama Cloud exposes a curated set of four Chat Completions models from `https://ollama.com/v1`; other models Ollama Cloud lists are hidden. See [Ollama Cloud provider](docs/ollama-cloud.md).

A **custom OpenAI-compatible server** is any OpenAI-style API, given by its base URL (the part before `/chat/completions`), such as `https://openrouter.ai/api/v1`. `providers add` asks for a name, the base URL and an API key (leave it empty for a local server without auth), lists the server's models to check the connection, and saves the provider as `custom-<name>`. Its models then appear in `clodex models`; once saved as favorites they are addressed as `clodex:custom-<name>:<model>` and can be given a short alias with `clodex models --alias`. The base URL is checked before anything is saved and again when its models are refreshed: plain `http://` is accepted only after you confirm it, and only if every address the host resolves to is on this machine, your LAN or a private network such as Tailscale (loopback, private, unique-local IPv6 or carrier-grade-NAT `100.64.0.0/10` addresses); `https://` is accepted on any of those networks as well as the public internet; and a link-local (`169.254.0.0/16`, `fe80::/10`) or well-known cloud-metadata address is refused whether or not HTTP was approved. A server on another machine in your tailnet can be added by its `100.x` address, its MagicDNS name, or the HTTPS name `tailscale serve` gives it. A model's id and name are stored with surrounding whitespace trimmed, and a model whose trimmed id or name still contains a control character is skipped, whether the list is fetched by `providers add` or by `providers refresh-models`, and error text from the server is shown with control characters replaced by spaces. Only the OpenAI-compatible kind is offered in the menu.

### `clodex install-vscode-launcher`

Windows only. Builds `%USERPROFILE%\.clodex\bin\clodex-claude.exe`, the executable the Claude Code VS Code extension can use as its `claudeCode.claudeProcessWrapper`, so chats in the editor launch Claude Code through `clodex-claude` (on Windows npm installs that wrapper as three script shims — extensionless, `.cmd`, `.ps1` — and no executable the extension can spawn). It compiles a short C# source shipped in the package with the compiler already inside the .NET Framework — nothing is downloaded — and prints the setting to paste; it never edits VS Code or Claude settings. The paths to `node.exe` and the clodex install are compiled in, so re-run it after switching Node versions or moving clodex. Like `clodex patch`, it warns when an installed Claude Code extension is a different version from the Claude Code clodex last patched (on any platform). Setup guide: [docs/windows-setup.md](docs/windows-setup.md).

### Root

```
clodex --help       # overview of all commands
clodex --version    # version
```

## Configuration

- Config home: `~/.clodex` (override with `CLODEX_HOME`). A legacy `~/.relay-ai` directory is never read or modified — automatic migration from it was removed in 2.0.0.
- The config-home filesystem and the native account home must support hard
  links because registry and credential locks are published atomically. Keep
  `CLODEX_HOME` and `~/.clodex/credential-locks` on local filesystems rather
  than FAT, exFAT, or a network mount that rejects hard links. An abrupt process
  kill during lock publication can leave a `*.lock.*.tmp` file; it does not
  block later lock acquisition and can be removed when no Clodex process is
  running. A canonical `providers.json.lock` whose recorded PID is no longer
  running is reclaimed automatically on the next lock acquisition. If it
  remains while that PID is active, stop every Clodex process and verify the
  recorded PID before removing the lock manually. Never remove the canonical
  lock while a Clodex process is active.
- Credentials live in the OS credential store (Keychain / Windows Credential
  Manager / Secret Service). The `clodex` service holds the main value or
  published marker; `clodex-chunks` holds current long-credential chunks;
  `clodex-journal` holds crash-recovery metadata and a deletion marker; and
  `clodex-deleted` holds a redundant non-secret deletion guard. A
  `clodex-state-key` entry protects each account's recovery metadata. Use
  Clodex provider removal instead of deleting these entries individually.
  Authenticated encrypted per-account managed-state markers live under the
  native OS account home at `~/.clodex/keyring-state`; before each journal
  write they record the exact recovery intent so a retry can replay and verify
  it. The encryption key remains in the OS credential store, so the filesystem
  marker alone cannot be used to test credential guesses. The marker also
  prevents a temporarily unavailable keyring journal from being mistaken for
  an absent one. If the OS credential store was completely reset, Clodex
  permits direct reauthorization only after sentinel checks prove the main and
  chunk namespaces are empty. Hidden, locked, or partially restored state
  remains fail-closed. Credential mutation locks live beside that state at
  `~/.clodex/credential-locks`. Both paths are independent of `CLODEX_HOME` and
  runtime or temporary-directory environment overrides. This keeps concurrent
  processes serialized when they use different config homes. Set
  `CLODEX_CREDENTIAL_HELPER` to an absolute executable path to use an external
  secure store instead; see [credential helpers](docs/credential-helpers.md).
- Proxied routes forward configured provider headers for API-key and OAuth authentication. Anonymous routes preserve non-credential headers while removing authorization, API-key, cookie, token, secret, and credential-bearing header names before dispatch.
- `CLODEX_CLAUDE_PATH` overrides which Claude Code gets **launched**. It does not choose what
  `clodex patch` writes to — set `TWEAKCC_CC_INSTALLATION_PATH` for that, and `clodex patch`
  says so when `CLODEX_CLAUDE_PATH` points somewhere else. The two are separate because a
  `CLODEX_CLAUDE_PATH` aimed at a wrapper script is right for launching and wrong for patching.
- **ChatGPT-plan service tier:** `CLODEX_SERVICE_TIER` accepts `fast` (normalized to
  `priority`), `priority`, `flex`, `auto`, or `default`. Clodex requests the
  resolved value only after selecting a ChatGPT-plan route (`chatgpt` or `openai-oauth`); OpenAI
  API-key and non-OpenAI routes are unaffected. `clodex claude --fast` sets the
  value to `fast` for that invocation, overriding an ambient value, and composes
  the same environment before a dry-run preview. Request diagnostics record
  this pre-dispatch intent, not proof of wire serialization. If the provider
  SDK reports that it omitted the tier for a model, clodex warns once and the
  backend default remains in use.
- **Outbound proxy:** when `HTTP_PROXY`/`HTTPS_PROXY` (and optionally `NO_PROXY`) are set in clodex's environment, all clodex-originated network calls honor them — OAuth sign-in and token refresh, model-list and models.dev refreshes, upstream OpenAI API calls, and the ChatGPT-plan WebSocket transport (tunneled via HTTP CONNECT). In proxy mode this also covers the web traffic Claude Code itself makes through the clodex proxy, so web fetches and searches work behind a corporate proxy instead of failing on a blocked direct connection. clodex's CONNECT requests for passthrough tunnels and WebSockets to that proxy carry an `x-clodex-proxy-hop` header with a random per-process ID to detect proxy loops, and the header is never sent to the destination.
- **Provider timeouts:** `CLODEX_UPSTREAM_IDLE_TIMEOUT_MS` controls how long an
  SDK-backed translated stream may produce no event (default `120000`; range
  `10000`–`3600000` ms). `CLODEX_UPSTREAM_TOTAL_TIMEOUT_MS` limits each call
  clodex makes to a configured provider, including non-streaming calls (default
  `600000`; range `60000`–`21600000` ms). An authentication refresh can start a
  new call with a fresh timer, so this is not an end-to-end route deadline. Set
  both variables on the process serving the request: the embedded server
  started by `clodex claude`, or a standalone `clodex server`. `clodex-claude`
  only connects to an existing server, so setting them on that wrapper does not
  reconfigure the server. Empty values use the defaults, malformed values are
  ignored, and integers outside the supported ranges clamp to the nearest
  bound. Clodex warns once for each malformed, clamped, or inconsistent setting
  when a request first resolves it; `clodex claude` displays that parent notice
  after Claude Code exits. The total timeout can never be shorter than the idle
  timeout: increasing only the idle timeout raises the default total to match,
  while an explicit shorter total lowers the idle timeout. The 10s/1m floors
  avoid near-immediate termination; the 1h/6h ceilings allow deliberately long
  calls without leaving stalls attached indefinitely. At either deadline,
  clodex aborts the SDK call; cancellation is cooperative, so a provider
  transport that ignores the abort signal can settle later. clodex also asks
  the provider to stop as soon as the client that made the request goes away —
  a Ctrl-C, a killed agent, or a closed browser — instead of waiting for a
  deadline, whether the answer had started arriving or not. The same
  cooperative limit applies: clodex stops relaying and requests cancellation,
  but cannot guarantee the provider stops generating. These are
  server-side limits, and callers may stop sooner. Claude Code currently
  defaults to about 180s of downstream byte silence in proxy mode and 300s in
  endpoint mode, with
  a 30m byte-watchdog ceiling. In Claude Code's environment, `API_TIMEOUT_MS`
  controls the pre-header deadline; `CLAUDE_STREAM_IDLE_TIMEOUT_MS` and
  `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS` control stream silence. Waits beyond 30m
  also require `CLAUDE_ENABLE_BYTE_WATCHDOG=false`. With a standalone server,
  set those client variables on the Claude Code process, not the server.
- **Upstream retries:** clodex retries retryable failures on SDK-backed
  provider calls up to `5` times by default. Set
  `CLODEX_UPSTREAM_MAX_RETRIES` to a non-negative integer to override it; `0`
  disables retries. The default and configuration ceiling
  are derived from the resolved idle timeout and the SDK's fallback 2s, 4s, 8s,
  … backoff, so a shorter idle timeout automatically lowers both. The ceiling
  is `5` at the default timeout and can rise to `10` at the maximum. Larger
  integers clamp with a one-time warning that names the active idle timeout.
  Without a retry hint, five retries can add roughly 62s of fallback
  backoff instead of the SDK default's roughly 6s, giving a transiently
  unavailable provider more time to recover. When OpenAI explicitly states an
  acceptable delay for a WebSocket throttle, clodex gives that value to the
  SDK instead of its fallback schedule. Clodex's existing 5s default remains a
  client-facing hint for upgrade 403s and WebSocket connection-limit errors
  that state no delay; it does not replace the SDK's fallback. Other hintless
  429s also retain the fallback schedule. Provider `retry-after` hints and time
  spent in failed attempts can mean fewer retries start before a streaming idle
  deadline; the shared abort signal still
  interrupts backoff when that deadline fires. If a deadline interrupts a
  retry delay, clodex preserves the provider failure that prompted the retry;
  if a currently active call is silent, clodex reports the timeout instead.
  Unset, empty, or malformed values preserve the clodex default. The SDK only
  retries before model output is exposed downstream; a stream that fails after
  partial output cannot be
  replayed safely and still terminates the request. The same
  retry setting also controls proxy mode's raw HTTP MITM path, which replays
  once by default and retains an independent ceiling of `5`. Only a request
  sent on a pooled connection the far end had already closed, with no response
  received, is replayed there; other direct raw relays add no transport-failure
  replay (an OAuth 401 refresh can still start a new authenticated call). The
  timeout settings add no timers to any raw relay. A valid
  `CLODEX_UPSTREAM_MAX_RETRIES` value takes precedence on the HTTP MITM path;
  otherwise, Claude Code's own `CLAUDE_CODE_MAX_RETRIES=0` disables that replay
  so telling the client never to resend a request is not quietly undone one
  layer down. On that path the retry setting controls only this pooled-connection
  replay. A separate outage hold, with its own setting, also runs there; see
  the next entry.
  Recovered requests appear in the inference log as `response_retried`.
- **Outage hold (proxy mode):** when a Claude Code request cannot reach
  `api.anthropic.com` at all, clodex keeps retrying it for a while instead of
  answering 502 at once, so a laptop waking from sleep, a Wi-Fi switch or a VPN
  reconnect does not end the turn. A failure qualifies when the name does not
  resolve, the connection is refused or has no route, or the connection is
  reset or times out before its TLS handshake completes. clodex sends the
  request only after the handshake, so none of these attempts sent anything
  and retrying cannot submit the request twice. A failure after the handshake,
  a certificate error, and a reset on a reused connection are not held. Retries
  wait 1, 2, 4 and 8 seconds, then 15 seconds between attempts. The hold is a
  deadline counted from when the request arrived: at the deadline clodex drops
  any attempt that has not finished its handshake and answers 502, with a
  message saying the outage hold expired and, if there was one, naming the last
  upstream error.
  If a reused connection is reset after the deadline and clodex replays the
  request, the replay gets a 502 at once unless it can go out on another
  reused connection.
  `CLODEX_PASSTHROUGH_OUTAGE_HOLD_MS` sets the deadline in milliseconds. The
  default is `120000` (2 minutes) and `0` turns the hold off. Values above
  `570000` clamp to it with a one-time warning; malformed values are reported
  once and ignored. Only messages generation (`/v1/messages`, including
  `/v1/messages?beta=true`) is held. `count_tokens`, OAuth, startup and
  telemetry calls still get their 502 at once. Each held retry appears in the
  inference log as `response_retried` with `outageHold: true`.
  Claude Code resends a 502 itself, so at its default of 10 retries a turn can
  last through roughly 25 minutes of outage at the default hold. That figure is a
  projection from Claude Code's retry schedule, not a measurement. Claude Code
  can also give up sooner than the hold. It waits 180 seconds plus 1 second per
  32 KiB of request body for a query's first response headers. After one
  request gets no response, later requests in the query get `API_TIMEOUT_MS`
  minus 1 second (599 seconds at its default), and a second request with no
  response ends the turn even with retries left. At Claude Code's defaults the
  default hold answers inside the first window, so a request still waiting for
  its connection gets its 502 before either limit. A hold above about
  180 seconds means the query's first held request is cut off by Claude Code
  instead, and the hold must then stay below the longer window; the `570000`
  ceiling does that at Claude Code's default `API_TIMEOUT_MS`. If you lower
  `API_TIMEOUT_MS` in Claude Code's environment so that `API_TIMEOUT_MS` minus
  1 second is shorter than the hold, every turn whose outage outlasts both
  windows ends on that second no-response after about min(180 s plus the body
  allowance, `API_TIMEOUT_MS` − 1 s) + (`API_TIMEOUT_MS` − 1 s); keep the hold
  below `API_TIMEOUT_MS` − 1 s, or set it to `0`. For
  `0 < API_TIMEOUT_MS < 11000`, Claude Code skips both of those waits for
  response headers, but its own request timeout still applies: if that is
  shorter than the hold, it aborts each held request before clodex can return
  its 502.
  The cost is a longer wait when the outage does not end: with the hold off,
  Claude Code gives up on a persistent fast-failing outage after about 3
  minutes, and at the default hold after about 25 (both projections).
  The hold has its own switch. `CLODEX_UPSTREAM_MAX_RETRIES=0` and
  `CLAUDE_CODE_MAX_RETRIES=0` do not turn it off, because a held request was
  never sent. If you want outages to fail fast, for example in a headless
  `claude -p` or CI run that would otherwise wait through each hold unless its
  caller sets a limit, also set `CLODEX_PASSTHROUGH_OUTAGE_HOLD_MS=0`. The
  server process reads the variable: with a standalone `clodex server`, set it
  when starting the server, because setting it on `clodex-claude` changes
  nothing. When clodex itself uses `HTTPS_PROXY`, the hold covers an
  unreachable proxy and a tunnel that fails before its TLS handshake completes.
  When the proxy is up but Anthropic is not, the proxy usually answers clodex's
  `CONNECT` with an error status, and that error response comes back at once,
  as it does with the hold off. If the proxy closes the connection before
  replying, clodex answers 502 at once; if it resets the connection instead,
  the request is held as for an unreachable proxy. A replay after the deadline
  that needs a new tunnel waits for the proxy's `CONNECT` reply and is not cut
  while it waits, so a proxy that never replies leaves that request with no
  response, and an error reply to it gets clodex's 502 instead of the proxy's.
- **Connection pacing (ChatGPT plans):** when many agents run at once,
  clodex spaces out the new connections it opens to OpenAI, which should make a
  burst of parallel work less likely to trip OpenAI's own rate limit. (In the
  traffic we sampled, the rejections clustered in the busiest minutes; that the
  rate is what triggers them is a reasonable reading of that, not something we
  can prove.) A follow-up turn that already has a connection it can reuse when
  it arrives is never delayed by this;
  what goes through the limiter is work that needs a *new* connection — a first
  turn, a conversation that branched, or several agents running at once. If a
  turn that is waiting its place in the queue finds, on being let through, that
  a connection has freed up and is carrying exactly the conversation it is
  continuing, it picks that one up instead of opening another. That is
  uncommon — it needs another turn to finish inside the few seconds this one
  spends waiting AND to have been on the same conversation history — so treat
  it as an edge taken when it appears, not as agents routinely sharing
  connections. The
  default is 60 new connections a minute, with an allowance of 10 opened back
  to back after a quiet spell.
  **This is a real throughput ceiling, not a brief pause.** One new connection
  per second means that if you run many agents at once and each needs its own
  connection, they end up sharing that budget: roughly 20 agents settle at
  about 20 seconds per turn instead of a few seconds. That is the trade — you
  wait longer, in exchange for a lower chance of losing turns to rate-limit
  errors. It reduces that risk rather than removing it: clodex cannot see
  OpenAI's actual limit, and under a heavy enough fan-out pacing can itself
  answer a turn with a rate-limit response. Work over the
  rate is queued for a few seconds, and anything still over is answered with
  the same "try again shortly" response OpenAI itself would return, which
  clodex retries for you with backoff. Set
  `CLODEX_WS_MAX_NEW_CONNECTIONS_PER_MIN` to another whole number between `1`
  and `600` to change the rate, or to `0` to turn pacing off. Higher values
  clamp to `600` with a one-time warning, and an unreadable value is reported
  once and ignored. If you have turned retries off with
  `CLODEX_UPSTREAM_MAX_RETRIES=0`, pacing never refuses a request — but it also
  stops limiting once its initial allowance is used up, because there would be
  nothing left to retry a refused request. The same applies at very low rates:
  if clodex cannot retry a turned-away request for long enough to reach the
  next free connection slot — which is the case around 1 or 2 connections a
  minute at the default timeouts — it admits the excess late rather than
  failing it, and says so once. Turning a rate that low into hard failures
  would manufacture the errors this feature exists to reduce.

## Known limitations

- Cost display inside Claude Code is inaccurate for routed third-party models (Claude Code applies its own pricing table).
- In the endpoint-mode switch menu, the displayed context window reflects the launch model and does not update on live `/model` switches (Claude Code fetches window metadata once at startup). Proxy mode with `clodex patch` (Claude Code below 2.1.324) reports correct per-model windows.
- ChatGPT-plan routes require `store:false` upstream; some OpenAI cache controls are intentionally omitted on them because they returned empty responses (Codex sign-in) or are rejected (`chatgpt`) during compatibility testing.
- `clodex providers auth chatgpt` needs a browser on the same machine as clodex, because ChatGPT redirects back to `127.0.0.1`; OpenAI offers no device-code sign-in for it. Over SSH, forward the callback port before signing in (`ssh -L 1455:127.0.0.1:1455 <host>`), then open the printed sign-in URL in your local browser; if port 1455 was busy on the remote machine, forward the port shown in the URL's `redirect_uri` instead.
- `chatgpt` models are served to Claude Code only (see [ChatGPT plan: Claude Code only](#chatgpt-plan-claude-code-only)).
- If you belong to more than one ChatGPT workspace, the workspace is chosen on OpenAI's consent screen when you sign in; clodex has not been tested with a multi-workspace account.

## License

MIT — see [LICENSE](LICENSE).
