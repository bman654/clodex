# Provider registry and the gateway server

<!-- Read when changing src/registry/, src/server/, provider templates, or model/alias resolution. -->

## Provider registry

`src/registry/`. The shipped registry has five provider templates in `src/provider-templates.ts`:
`openai` (API key), `chatgpt`, `openai-oauth`, `opencode-go`, and `ollama-cloud`.

Two templates sign in to a ChatGPT plan, and they never share a record or a credential lineage:

- **`chatgpt` — Sign in with ChatGPT** (`clodex providers auth chatgpt`, `src/oauth/chatgpt-siwc.ts`),
  OpenAI's flow for open-source apps and the recommended one. Browser PKCE only, on a
  `http://127.0.0.1:<port>/auth/callback` redirect (1455, else any free port). A first sign-in
  *registers* a client (`client_id=dynamic_agent_client`, `agent_name_hint=clodex`) and the callback
  carries the issued id (`oaiapp_…`), which is saved in the credential's `providerData.clientId` and
  used for the exchange, every refresh and revocation; a sign-in into a slot that already holds one
  re-authorizes that slot's issued client instead — measured to work even after clodex was disabled
  in ChatGPT's settings — unless `--new-registration` asks for a new registration (when
  re-authorization keeps failing, e.g. for another ChatGPT account; a failed re-authorization and an
  `invalid_client` refresh point there, other refused refreshes do not). A disabled clodex shows up
  as the usage-limit plan error below, whose hint names the setting. A per-host `ext_agent_host_id` lives in
  `CLODEX_HOME/chatgpt-host-id`. A grant without `chatgpt.tokens.use.direct` is refused before
  anything is saved; when that sign-in was a new registration whose client the slot does not
  already hold, the grant is revoked best effort. Its record is `{id: 'chatgpt', templateId:
  'chatgpt'}`.
- **`openai-oauth` — the Codex-client sign-in** (`clodex providers auth openai`), deprecated but
  unchanged: device code by default, browser PKCE via `--browser`. Its record keeps
  `templateId: 'openai'`.

`registry/provider-kind.ts` holds the predicates: `isChatGptOAuthProvider` (Codex),
`isChatGptSiwcProvider`, and `chatGptBackendOf`, which materialization stamps on every
`LocalProvider` as `chatGptBackend: 'codex' | 'siwc'` and every route builder carries
(`localModelToRoute`, `singleModelSdkRoute`, `localProvidersToServerModels`) to the provider
factory and the Terms boundary below. Behaviour shared by both — streaming, service tier, Daybreak —
keys on `isOpenAiOAuthRoute` (`@ai-sdk/openai` + OAuth); behaviour that differs keys on
`chatGptBackend`, never on the provider id or `useResponsesLite`.

Interactive entry points that don't take flags — the providers hub, the provider detail menu,
`providers add`, and the first-run wizard — offer Sign in with ChatGPT first and sign in by browser
with no method question; each sign-in is offered while its own provider is unconfigured. For the
Codex sign-in they ask through `promptOAuthMethod` (`providers-command.ts`), a device-code/browser
picker whose Enter default is device code. `refresh-models.ts` fetches the model list: the 3-tier
Codex catalog and Sign in with ChatGPT's catalog both live in `openai-oauth-catalog.ts`. Sign in
with ChatGPT reads `GET https://api.openai.com/v1/models` once with the plan token — the same JSON
shape, the same parser and seed overlay, and no client-version query, second fetch, withheld marks
or general-picker fallback, because it has no Codex client-version gate. Unlike the Codex catalog it
drops rows marked `visibility: "hide"` (internal models); a row with no `visibility` is kept. Removing a
`chatgpt` provider revokes each removed sign-in's refresh token (best effort, after the removal
commits and the provider lock is released). `remoteSignOut` is `confirmed` only when every sign-in
was read and revoked, `none` when no sign-in held a refresh token, and `unconfirmed` otherwise — a
sign-in that could not be read or has no issued client id may still hold a live grant.
Revocation, in full (`captureSiwcSignOuts` in `crud.ts`): removal revokes every sign-in;
`--new-registration` revokes the sign-in its save displaced (read under the lock that publishes the
new one, so overlapping runs each retire their own), after the new one is saved, when the client id
changed; a new registration refused for its plan scope is revoked, except when the returned client
is one the slot already holds; a re-authorization never revokes, because it signs in as the client
the slot already holds. The rule throughout: never revoke a token of a client the slot still holds. Measured live: revoking a refresh token through the
discovered endpoint returned success, and both that refresh token (then `invalid_grant` /
`refresh_token_invalidated`) and its access token (then 401 on `/v1/models`) stopped working.
Whether it also ends other sign-ins of the same registration is unmeasured.
Materialization (`materialize.ts`) turns registry providers into `LocalProvider`s with per-model
`npm`/`baseUrl`/`upstreamModelId`. For Sign in with ChatGPT, projection fills absent minimums from
seeds and then drops `useResponsesLite`, `minimalClientVersion` and `withheldAtClientVersion`, so no
route carries the Lite flag and no model is hidden for a Codex version. The rest of this paragraph
is the Codex sign-in. For it, projection fills absent minimums from seeds
and hides Responses-Lite models whose `minimalClientVersion` exceeds the bundled request version.
The published minimum can understate the real gate (#298), so discovery fetches the Codex catalog a
second time at the bundled request version and records `withheldAtClientVersion` on every row that
answer omits; projection also hides Responses-Lite rows whose recorded version the bundled one does
not exceed. Only the Codex tier is compared. The second answer is used only when every row carries a
non-blank string id; a failed, empty or even partly malformed answer, and the general-catalog
fallback, keep the marks this account's previous cache held for the rows still discovered, so a
transient failure does not re-offer a model last seen withheld. Refresh warns about hidden models;
their cache entries remain intact so a later version increase can restore availability without a
refresh. The check uses the cached `useResponsesLite` flag, which discovery resolves from the live
catalog with seed fallback. Explicit `false` overrides a seed. Non-Lite models are not restricted
because their requests omit the version header. Missing or malformed versions are not evidence of
incompatibility.

A custom OpenAI-compatible server is not a template. `providers add` → *Custom OpenAI-compatible
server* (`src/providers-custom-add.ts`) calls `addCustomEndpointProvider`
(`src/registry/custom-endpoint.ts`), which runs the base-URL checks in `url-security.ts`, lists the
server's models, stores the key, and saves a `templateId: 'custom-openai'` provider — with
`authRef: 'none:anonymous'` when the key is empty; `refresh-models` treats such a provider as
key-optional and lists its models without sending one. The same function accepts
`kind: 'anthropic'`, but no command offers it. The server chooses the model ids, names and error text. Both list
fetchers (`fetchTemplateModels`, `fetchAnthropicModels`) skip a model whose trimmed id or name
contains a control character, so neither an add nor `refresh-models` stores one, and the flow prints
the server's error text with control characters replaced by spaces (`server-text.ts`). The ChatGPT
OAuth catalog parser (`parseOpenAiModelEntries` in `openai-oauth-catalog.ts`) has no such check; its host
is fixed. Custom providers are read by the same materialization and refresh code as template
providers (`materialize.ts`, `model-source.ts`, `refresh-models.ts`).

The base-URL checks are not an SSRF boundary. No network-facing clodex route supplies or stores
the URL: it is typed into `providers add`, or read back from the local `providers.json` by a
refresh, and launches use the stored URL without re-checking it. When a provider is added or
refreshed the checks require every address its host resolves to be non-public — loopback, private,
unique-local or carrier-grade-NAT, the last two being where Tailscale addresses live — before
user-approved plain HTTP is accepted, accept `https://` on those networks too, and refuse
link-local addresses and the listed cloud-metadata addresses. They say nothing about later hops: an
`HTTP_PROXY` without a matching `NO_PROXY` still carries a private `http://` request through the
proxy. `refresh-models` re-checks a custom provider's stored URL and treats its `http://` as
approved when the provider was added.

Provider templates can declare reusable controls for non-default behavior:

- **`verifyCredential`** runs an optional template-owned probe before a credential is persisted. It
  receives only the key: a caller-provided base URL must never redirect a live credential.
- **`staticModelPolicy` / `preserveModelPricing`** let a template restrict live discovery to its
  committed allowlist and retain provider-supplied prices. Read pricing preservation through
  `providerPreservesModelPricing()`, which falls back to the template when persisted state predates
  the flag.

`ModelRuntimeCompatibility` (`src/model-runtime-compatibility.ts`) holds provider-neutral per-model
wire quirks consumed by runtime adapters, including reasoning/request-shape controls and whether an
Anthropic-format upstream supports token counting. An explicit `supportsCountTokens: false` selects
clodex's local estimate; an unset value preserves forwarding for custom compatible endpoints. The
local estimate (`estimateAnthropicInputTokens`), which also answers `count_tokens` for translated
routes, leaves out the signatures on assistant thinking blocks.

Registry writes use atomic hard-link lock publication, so the filesystem containing `CLODEX_HOME`
must support hard links. **A parseable lock owned by a live PID is never reclaimed based on age;**
contenders wait a bounded interval and fail with the owner PID. Malformed locks and locks owned by
dead PIDs remain reclaimable. This live-owner rule is what makes the final ownership check before
`providers.json` publication meaningful — a concurrent process cannot invalidate a live writer
between its check and its rename.

**Named OAuth account slots:** `clodex providers auth chatgpt --account <name>` (or `openai` for the
Codex sign-in) stores an additional ChatGPT account under a named slot with its own credential-store
lineage — on `chatgpt`, also its own app registration; the default sign-in is untouched. `CLODEX_OAUTH_ACCOUNT=<name>` selects a slot at launch — the swap happens once at
registry materialization (`applySelectedOAuthAccount`), so credential resolution, OAuth metadata,
and refresh-token rotation transparently use the selected account, and the WebSocket cache partition
(keyed on the token's account id; on `chatgpt`, its `client_id` claim) stays per-account. The
variable covers both ChatGPT sign-ins (`applySelectedOAuthAccounts`): when at least one provider has
the slot, a provider with slots that lacks it is left out of the launch (disabled, listed in
`blockedProviders`, its credential never read) with one warning naming it and the account; a
provider with no slots keeps its default identity. When providers have slots but none has this
one, it is a hard error. When no provider has any named slot, the variable is ignored (with a
warning) and every provider uses its default sign-in. A provider with slots never falls back
silently to its default identity. The provider list and account menus report a left-out provider
as left out, not as a failed launch (`leftOut` on `resolveActiveAccount`), and `clodex models
--json` omits its models. Removing the provider queues
every slot credential for deletion.

## Sign in with ChatGPT is Claude Code only

OpenAI's Sign in with ChatGPT terms let clodex spend the plan inside its app — Claude Code — and do
not allow offering it to other tools as general-purpose API access. `src/chatgpt-terms.ts` holds the
boundary; every check runs on the **resolved** route or model (raw, canonical `clodex:`, masked and
alias ids alike, plus the per-launch gateway's default-route fallback) and before any credential is
read or upstream contacted:

- `clodex server`'s OpenAI-format gateway refuses `chatgpt` models on `/openai/v1/chat/completions`
  (403) and omits them from `/openai/v1/models`. It resolves ids against the catalog's `openAi`
  view, which leaves those models out, so a bare id both sign-ins publish reaches the Codex one. The upstream `/chat/completions` answering 401 does
  not enforce this, because the gateway translates Chat Completions to upstream Responses.
- The Anthropic-format routes — `clodex server`'s `/anthropic/v1/messages` and `…/count_tokens`, and
  the per-launch gateway in `src/proxy.ts`, which also serves the proxy-mode MITM (the MITM forwards
  the client's `User-Agent` to it) — serve `chatgpt` models only to a request whose `User-Agent`
  starts with `claude-cli/` (case-insensitive). Every Claude Code API request carries it, Agent-SDK
  runs included (2.1.325 bundle). It is a good-faith client check, not security. Claude Desktop and
  other Anthropic-format clients of the gateway therefore cannot use `chatgpt` models.

**Plan errors that no retry can change.** `src/chatgpt-plan-errors.ts` lists OpenAI's final
Subscription Sharing codes (`subscription_sharing_usage_limit_exceeded`, `…_user_not_eligible`,
`…_route_not_supported`, `…_unsupported_capability`, `…_invalid_user`, and the two
`chatpass_v2_*` codes). The WebSocket transport forwards such a code as the synthetic frame's
`code`, with OpenAI's bounded message instead of the usual summary — from an in-band frame, or (on
this backend only) from the first 4 KB of a failed upgrade's body; this backend also does not apply
the Codex host's "every upgrade 403 is an edge throttle" rule. The SIWC model wrapper marks
the resulting `APICallError` not retryable, so the AI SDK sends it once. The gateways skip the OAuth
401 refresh-and-resend for it, answer with its documented status plus `x-should-retry: false` (Claude
Code's retry predicate honours that on a 429, but retries a 401 for a Claude.ai login before reading
it; see `claude-code-internals.md`), and append a hint to
check https://chatgpt.com/settings/usage and that clodex is enabled in ChatGPT's settings. A
disabled clodex was measured to surface as the usage-limit code. The retryable
`…_usage_unavailable` and `…_user_unavailable` (503) and the Codex sign-in's `usage_limit_reached`
are unchanged.

The Codex sign-in and every other provider are untouched by this section.

## Server

`src/server/`: `index.ts` loads models from the registry (`loadServerModels`); `router.ts` handles
`/anthropic` (passthrough for `modelFormat:'anthropic'` with `baseUrl`, SDK adapter for `'openai'`)
and `/openai/v1` (via `src/openai-adapter.ts`). Wizard/quick-start settings persist to config;
network mode requires a password; default port 17645 (`--port` overrides).

With active WebFetch rules, both local and network endpoint servers check access before
observing the session and agent. These client-supplied IDs separate turns, not users. The
server resolves the incoming name as usual, then selects a reader by exact provider and model
from the filtered catalog. Only translated models outside `api.anthropic.com` can be selected.
Assigned requests echo the incoming name even under masking and do not follow redirects;
the server caches their SDK clients separately. The wizard defers its settings until the
listen mode is known. Settings writes, password migration and password saves recheck
preferences under the config lock.

Every inference and count_tokens request builds a client-disconnect controller (`watchClientDisconnect`
in `src/http-utils.ts`, shared with `src/proxy.ts`) and passes its signal to the upstream call — the
raw relays' `fetch`, and the SDK adapters' `abortSignal`. The controller is aborted at end of life on
every path, so consumer abort listeners run at a deterministic point rather than at the garbage
collector's convenience; the abort reason says which path it was. A response `close` before the
response finished writing is a real disconnect (mid-stream as well as before any output) and aborts
with `Client disconnected`; a response that finished writing aborts with `ResponseCompleted` after its
last byte. Ask `clientDisconnected(signal)`, never `signal.aborted`, when deciding whether an error is
worth reporting — a cancelled request writes no error response, because the client that would read it
is the one that left, while non-abort failures still answer the client.

Endpoint-mode request model resolution (`createGatewayModelCatalog` in `server/models.ts`) accepts,
in precedence order: exact catalog id (and its gateway-discovery id) → unmasked gateway id when
`--mask-gateway-ids` is on (`vendor-mask.ts`) → canonical `clodex:{provider}:{model}` id → saved
short aliases from `clodex models --alias` — **the same alias table the proxy-mode MITM resolves**,
so endpoint and proxy routing must never evolve separate alias semantics → 400. Saved alias names
are canonicalized to lowercase, and **requests must use that stored spelling**: resolution is an
exact `Map.get`, so a wrong-case endpoint alias does not resolve.
Invalid, reserved, conflicting, unavailable, or catalog-colliding aliases remain preserved in config
but are reported and kept out of routing. **Aliases and canonical ids are accepted INPUT only** —
`/models` listings advertise exactly the canonical/masked ids. **Echo invariant:** an aliased
request's response `model` field echoes the alias verbatim (even under masking), so the id a client
sees back is the one it sent (`aliasNames` in `ServerOptions`). Note the window lookup itself does
not read the response body — see `.claude/docs/claude-code-internals.md`.

**Daybreak aliases (`daybreak: true`, `src/daybreak.ts`).** The ChatGPT-plan catalog's (Codex or
Sign in with ChatGPT) per-account `available_access_programs.cyber` is stored as `cyberAccessPrograms` on the cached
model and carried onto routes and server models; `resolveAliasDaybreak` turns an alias's opt-in into
the program to send (Blue before Red, as Codex chooses) or a reason it cannot be met. Every alias
resolver calls it — `buildHttpProxyRoutes` (proxy mode), `resolveCatalogModelAliases` (endpoint
switch menu), `singleModelAliases` (explicit/print-mode endpoint launch, which serves aliases of its one
model, refuses aliases of any other, and answers a stock Claude id it has no route for with its
one model) and `createGatewayModelCatalog` (endpoint server). An alias
that opts in never sends its target without the program: an unmet opt-in is refused with its reason
(the gateway's `ModelCatalog.refusal`). A name the endpoint server answers as one of its own model
ids is different — exact ids win over aliases there, so that name reaches the model that owns (and
advertises) it, and the alias is reported inactive at startup like any catalog-colliding alias.
`models --alias … --daybreak` refuses such names at save time; a provider added or refreshed later
can still introduce one, and then that general rule applies. Do not make a Daybreak alias override
or reserve an exact id: the name is advertised in `/openai/v1/models`.
The program travels on a **copy** of the target route or server model, never the shared one, and
the server's language-model cache key includes it; without that, whichever of an alias and its plain
target is asked for first decides what both send.

