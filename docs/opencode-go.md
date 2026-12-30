# OpenCode Go provider

Clodex can expose OpenCode Go models alongside Claude and OpenAI/Codex models in the same Claude Code session.

## Setup

Run:

```bash
clodex providers add
```

Choose **OpenCode Go API key**, paste an API key from OpenCode, then use `clodex models` to add the desired models to favorites. The pasted key is checked against the authenticated chat-completions endpoint before it is saved — `/models` alone cannot validate a credential (see below). The pre-save probe rejects only definite, recognized authentication failures; timeout, network, and unrecognized responses are inconclusive, so a bad key may still be saved and surface an authentication failure on first inference. Favorites can be assigned short aliases and patched into Claude Code in the same way as OpenAI models.

The provider uses one credential with three upstream wire protocols:

- Anthropic Messages models are passed through to `https://opencode.ai/zen/go/v1/messages`.
- OpenAI Chat Completions models are translated through the OpenAI-compatible SDK at `https://opencode.ai/zen/go/v1/chat/completions`. Every DeepSeek model rides this endpoint, DeepSeek V4.1 Flash included: OpenCode's Go docs list it here, and clodex's earlier Messages route for it was reported failing every request with `422 Endpoint is unavailable` (#308).
- OpenAI Responses models are translated through the OpenAI SDK at `https://opencode.ai/zen/go/v1/responses`. Go serves GPT-6 Luna and the Muse Spark contributor models on this endpoint only; GPT-6 Luna returns `ModelProtocolUnsupported` on Chat Completions and Messages.

The selective proxy normally routes to Go by `clodex:opencode-go:...` model id or saved alias. [WebFetch rules](../README.md#webfetch-rules-and-safe-startup) can also send separate page processing to a translated Go favorite. Ordinary Claude model traffic remains on Claude Code's native Anthropic connection.

The Messages and Chat Completions endpoints require an `x-opencode-session` header and answer `MissingSessionID` without one; the Responses endpoint has not been probed without it. Clodex sends Claude Code's own session id on every Go request — proxy mode, the API server's `/anthropic/v1/messages`, and both branches of its `/openai/v1/chat/completions` — so Go can keep a conversation on one backend. A request with no client session id gets one stable per-process id instead. Note what that fallback means for a shared `clodex server`: every session-less client of one server process presents the same id to Go, which lets Go correlate those requests with each other. It discloses no content, and a header is required either way, so the alternative would be a fresh id per request and no prefix-cache locality at all.

## Supported transport scope

A model reaches the catalog only once its transport has been verified — against the live endpoint, or, for DeepSeek V4.1 Flash, against OpenCode's own per-model Go endpoint table (no live probe was available for #308); any id the updater cannot map is reported and left out. Grok and GPT models other than GPT-5.6 Luna and GPT-6 Luna are still absent on that basis. Responses-API models are no longer excluded as a class — a catalog entry says so by carrying the `@ai-sdk/openai` package, which is what routes it to `/v1/responses`. The provider record itself still names `@ai-sdk/openai-compatible`, and model discovery and refresh continue to refuse any other package for it.

Live `/models` results are treated as availability data. Clodex layers its committed catalog over those results to supply the correct protocol, endpoint, context window, modalities, pricing, and compatibility behavior per model. Models absent from the committed allowlist are hidden even when the live endpoint advertises them.

## Updating the catalog

The committed catalog is generated directly from OpenCode's own catalog service (`models.dev/api.json`, provider `opencode-go`):

```bash
pnpm update:opencode-go
```

The updater takes per-model metadata (name, context window, base cost, modalities) from models.dev and merges it with the transport map and compatibility patches maintained in `scripts/update-opencode-go-models.mjs` — models.dev publishes no per-model endpoint (for some models only an SDK-package override), so per-model routing is clodex knowledge, validated against the live endpoint or OpenCode's Go endpoint table. Where the two disagree, prefer the table: DeepSeek V4.1 Flash answered a live probe on Messages, which its docs never listed, and that route was later reported failing every request (#308). Higher-rate pricing boundaries, such as GPT-6 Luna's at 272,000 tokens, are curated from OpenCode Go's own pricing table; models.dev publishes the same tier, but the updater does not read pricing tiers from the feed. Only transport-mapped ids enter the catalog; new models on models.dev are reported as unmapped so their transport can be verified against the live endpoint before they ship. The script records the fetch time in `OPENCODE_GO_SOURCE_FETCHED_AT`.

Review catalog, pricing, endpoint, and compatibility changes before committing generated output. In particular, a model changing between Anthropic Messages, Chat Completions, and Responses is a routing change rather than a cosmetic catalog refresh.
