# Translation layer

<!-- Read when changing src/sdk-adapter.ts, src/provider-factory.ts, or src/openai-adapter.ts. -->

## Translation layer

`src/sdk-adapter.ts` + `src/provider-factory.ts`: Anthropic `/v1/messages` ↔ Vercel AI SDK, one turn
per request (Claude Code owns the tool loop). This is the **single** translation path — no
hand-rolled per-provider translation. Preserved hard-won behavior:

- Inline `role:'system'` messages stay in their original conversation positions, so volatile
  reminders do not invalidate the stable prompt prefix.
- On public-API OpenAI GPT-5.6+ routes, Anthropic `cache_control` blocks become explicit OpenAI
  cache breakpoints. ChatGPT/Codex OAuth sends a hashed Claude session-derived `prompt_cache_key`
  and strips Claude Code's volatile billing-attribution header from instructions, but omits
  `prompt_cache_options` and explicit breakpoints — those produced successful-but-empty OAuth
  responses in testing.
- **ChatGPT/Codex OAuth also sends that key as the WebSocket handshake's `session-id` header**,
  as a root native Codex session does (Codex subagents send their own session id; clodex keeps one
  key per Claude session). The body field alone did not keep fresh sockets on a warm cache.
  Measured 2026-10-13 on one account, each resend byte-identical and on a new socket: on
  Responses-Lite models 3 of 22 hit the cache without the header and 21 of 22 with it; through a
  built endpoint server on gpt-6.1-sol, 0 of 10 versus 10 of 10 (99.5% cached). A stable value
  other than the key also hit; a new value per request mostly missed. Non-Lite gpt-5.5 hit 5 of 6
  even without the header. Fresh sockets are common: subagents, Claude Code's agent-summary forks,
  and conversations whose socket expired open one and resend their history.
- Cache reads and GPT-5.6 cache writes map to Anthropic
  `cache_read_input_tokens`/`cache_creation_input_tokens`.
- **On OpenRouter routes, translated requests carry an `x-session-id` header** so OpenRouter can
  keep a conversation on one upstream provider; its prompt-caching guide names the header as its
  sticky routing key. The value is Claude Code's session UUID put through
  `claudeSessionPromptCacheKey` — the same opaque key the OpenAI route sends as
  `prompt_cache_key` — or the system+tools prompt cache key when the client sends no session
  identity. Stickiness is per provider, not per backend node, and subject to OpenRouter's
  eligibility rules, fallback and 10-minute idle expiry; no cache-hit improvement has been
  measured for it.
  The route is recognised by `isOpenRouterRoute`, which in practice matches a base URL containing
  `openrouter.ai`: its other two clauses, the `@openrouter/ai-sdk-provider` package and an
  `openrouter` provider id, name nothing clodex ships. **Keep it endpoint-derived.** A custom
  provider's id comes from the display name the user typed and a gateway can list `openrouter/*`
  model ids, so neither is evidence of the upstream — and the same predicate decides reasoning
  capabilities and effort, where a false positive silently changes what a provider is asked to do.
- Consecutive OpenAI Responses reasoning summaries/items stream into **one Anthropic thinking
  block** until text, a tool, or successful completion closes it. A thinking-only WebSocket drop
  leaves that block open, so an earlier summary cannot disable Claude Code's mid-stream retry.
  `src/openai-thinking.ts` carries a versioned, self-contained signature envelope: original SDK
  item IDs, original summary text, and encrypted content. On the next request it restores separate
  SDK reasoning parts; the SDK rebuilds the original summary groups. Display-only paragraph breaks
  never enter the upstream summaries. Original text lives inside the opaque signature rather than
  being recovered from the display text, so client-side text edits or Unicode sanitization cannot
  change what goes back to OpenAI. This duplicates summary text in client requests and transcripts
  and retains any intermediate ciphertext the SDK exposes; only each item's final ciphertext goes
  upstream. The envelope itself is never sent upstream. No process-local registry or provider
  ciphertext rewriting is involved. An unknown or malformed envelope is omitted, never forwarded as
  ciphertext; switching a valid envelope to another translated provider retains only the display
  text. Older clodex builds cannot decode these new signatures and would forward the envelope as
  provider ciphertext, which can cause upstream errors.
  Resume such transcripts with an envelope-aware build rather than downgrading the bridge. This does not
  change the transport's prohibition on replaying already-emitted model output. The guarantee
  covers SDK-visible summary text, grouping and encrypted content, not output-only fields the SDK
  omits (such as `status`).

  **On `@ai-sdk/openai`, a thinking block whose signature is not a clodex envelope is dropped
  whole** — text and signature. Claude Code (2.1.281; not 2.1.276), under a server-side flag, keeps
  Claude's own signed thinking in the history when the user switches model (Opus then an OpenAI
  model, or `opusplan`) — see `claude-code-internals.md`. OpenAI answers a request carrying that
  signature as `encrypted_content` with 400 "could not be verified", and every later OpenAI turn in
  the session failed (#274). Sending the text without the signature is not an
  alternative: the SDK skips a reasoning part that has neither an item id nor encrypted content.
  The discriminator is provenance clodex controls — its own envelope — not the ciphertext's
  format, which neither provider documents. The cost: clodex <= 2.11.3 stored OpenAI's raw
  ciphertext as the signature, and those old turns' hidden reasoning is no longer replayed. Visible
  text and tool calls are unaffected, and a live WebSocket chain still continues (its
  `omitted_reasoning` match). `@ai-sdk/openai-compatible` reads no `openai` part options, so a
  foreign block's text still goes up as `reasoning_content` there and its signature never did.
- **A non-streaming response carries the turn's reasoning, as the stream does.** Claude Code
  asks for one once its mid-stream retries are spent (see `claude-code-internals.md`), and it
  keeps whatever that response holds. A turn returned without thinking lost its reasoning from
  every later request in the session: the encrypted reasoning item on OpenAI routes, and the
  `reasoning_content` DeepSeek's thinking mode requires back on every request that carries tools.
  `src/non-stream-content.ts` builds the content in arrival order with `writeAnthropicStream`'s
  thinking-block rules, and `tests/non-stream-reasoning.test.ts` holds the two to the same blocks
  and the same replayed upstream request for the shapes it covers. Two differences are
  deliberate: an empty text block is dropped, and in a `generateText` result, reasoning without an
  OpenAI item id that follows the text moves to the front, because `@ai-sdk/openai-compatible`
  appends it after the text although the model reasoned first. Parity is not complete: the SDK's
  `<think>` extraction middleware (installed for compatible model ids that name a reasoning model)
  splits text differently when generating and streaming — text before the tag, several sections,
  an unclosed tag — and a Responses message with several `output_text` parts becomes several text
  blocks. The reasoning itself is kept in each case.
- **A tool schema's regexes are dropped when they hit a known Python incompatibility**, on every
  route but Anthropic-format ones (`src/tool-schema-sanitize.ts`). OpenAI rejects the same
  constructs python-jsonschema does — its 400 reads `'<pattern>' is not a 'regex'`, that library's
  format-checker wording — while Claude Code's built-ins are written in ECMAScript. (That is
  behaviour observed from outside, not knowledge of what OpenAI runs.) Artifact's `field` constraint
  uses `\p{Cc}`, Python answers `bad escape \p`, and since Artifact ships on every request, every
  request 400d and the session was dead from `hello` onward (#194).
  Two positions are regex-valued and both are checked: the `pattern` keyword, and every **key** of
  `patternProperties` (the 2020-12 applicator vocabulary gives `patternProperties.propertyNames`
  `format: "regex"`; a bad key returns the same 400). An incompatible `patternProperties` key is
  dropped with its subschema, since the key *is* the constraint. What goes: `\p{}`/`\P{}`,
  `\u{}`/`\x{}`, JS named groups and `\k<>` backreferences.

  **What a dropped constraint costs depends on the tool.** Claude Code runs `inputSchema.safeParse`
  before executing, but only a built-in whose Zod schema carries the same constraint is still
  guarded — Artifact's `field` is. A registered tool's `inputSchema` is `c({}).passthrough()` with
  the real schema parked in `inputJSONSchema`, and the MCP path checks only that `required` keys are
  present. So for an MCP or plugin tool the regex is a genuinely lost guard, not a lost hint. It is
  still the better trade — the alternative is a 400 that kills the session — but it is why nothing
  is dropped that does not have to be. (Verified in the 2.1.266 bundle, not inferred.)

  **Sanitizing only ever loosens**, and `patternProperties` is the one place that needed care to
  keep it that way. A dropped entry was the only thing *admitting* its keys, so with a sibling
  `additionalProperties` or `unevaluatedProperties` the removal would turn those keys from permitted
  into forbidden and the tool would stop accepting input it used to — verified with Ajv, not
  reasoned about. So dropping an entry drops the sibling closure keyword too (`true` is already the
  permissive default and is left alone). Nothing else in the walk can narrow: removing `pattern`
  only widens, and no other keyword is edited.

  The walk follows only **declared schema positions**. `const`, `enum`, `default` and `examples`
  hold instance *data*, not rules, so they are opaque: inside `const` or `enum` a `pattern` member
  is a value the schema requires and deleting it changes which instances validate, while `default`
  and `examples` are annotations that simply must not be rewritten as schemas. This is also why a tool
  parameter *named* `pattern` (Grep has one) needs no special case: it lives under `properties`,
  whose keys the walk never inspects.

  The walked keyword set is the **union across every draft**, not one of them: OpenAI's validator
  compiled regexes under `$defs` (2019+), `prefixItems` (2020) and array-form `items` (<=2019) in
  the same session, so a keyword left out is a regex that reaches the far side and 400s. That is not
  hypothetical — an earlier revision of this walk omitted `dependencies` and `contentSchema`, and
  both were confirmed live as 400s.

  Known limits, all deliberate. **Variable-width lookbehind** — alternated (`(?<=a|bb)`) or
  quantified (`(?<=a+)`) — is legal in ECMAScript and rejected by Python (`look-behind requires
  fixed-width pattern`); recognising it needs a real regex parser, so it is not detected and would
  still 400. The scanner is narrower than Python in a few other spots too (`[\w-.]`, the JS `[^]`
  idiom, bare `\pL`, backreferences to a group that does not exist). Only 14 distinct `pattern`
  values reach a built-in tool schema in 2.1.266 and none hits any of these — Artifact's `field` is
  the sole Python-incompatible one — so they are reachable only from a hand-written MCP or plugin
  schema. And OpenAI **does** reject lookaround outright on its strict
  structured-output path (`vercel/ai#16021`, `SmartBear/smartbear-mcp#491` — reports, not verified
  here; the vercel maintainers could not reproduce it synthetically). clodex does not meet that
  path: `translateTools` sends `strict: false` on `@ai-sdk/openai`, covering both OpenAI routes, and
  `@ai-sdk/openai-compatible` (OpenCode Go) goes to Chat Completions, non-strict by default. The
  explicit opt-out is load-bearing for keeping Artifact's `collection` lookahead in the payload — if
  it is ever removed, lookaround must be stripped here too.
- **A translated route never offers Anthropic's server-side tools to its provider.** A tool with a
  `type` and no `input_schema` (`web_search_20250305`, `advisor_20260301`) runs only on Anthropic's
  API, so
  `translateTools` drops it (`isTranslatableTool`). Dropped from an ordinary turn, it only costs the
  model a tool it was free not to call. A request that cannot do without one is refused instead,
  before any credential or provider work (`requiredServerTool` in `src/server-tool-refusal.ts`,
  wired in both `src/proxy.ts` and `src/server/router.ts`): a choice forcing a server tool, or a
  request whose every tool is a server tool, one of them web search, unless its choice is `none`.
  The second is Claude Code's WebSearch request as it arrives, its forced choice demoted to `auto`
  — see `.claude/docs/claude-code-internals.md`. Sent on, the provider got no tools and answered
  in plain text, which Claude Code reported as search results. A `CLAUDE_CODE_EXTRA_BODY` that
  replaces every request's tools with only web search is refused on every request too: none of
  them can be served as asked.
- **Images in `tool_result` are lifted out of the text-only function-output channel** and delivered
  as real image parts on the following user message. Inline, a JSON.stringify'd base64 screenshot
  tokenizes at ~1.5 chars/token — 200k+ tokens per screenshot, killing agents with "Prompt is too
  long" while the local bytes/4 estimate showed half the real count.
  `estimateAnthropicInputTokens` likewise counts each image block at a flat vision estimate.
- **A compaction turn is forced to plain text with `toolChoice: 'none'`.** Claude Code forks that
  turn — automatic and manual `/compact` alike — with the forking session's full tool list and
  relies only on the prompt to stop the model calling them, while denying tool *execution* and
  allowing one turn. So an emitted call buys nothing: it burns the turn and returns no summary. The
  reactive path gets no retry; the manual path retries once outside the fork with a reduced tool
  set, then gives up as well. Three consecutive failures open a circuit breaker that skips later
  automatic compaction with no API
  call, until a successful compaction or a fresh query invocation resets it — which never happens
  inside one headless or subagent run, so the context grows until "Prompt is too long".
  **Claude Code's own marks come first.** Since 2.1.273 it sends `x-claude-code-compaction: auto |
  manual | reactive` on every compaction request, main loop and subagent; `translateRequest` takes
  a request carrying one of those values (`claudeCodeCompactionKind`, `compactionKind`) as a
  compaction whatever its text says. It is a gateway hint header: on by default when the base URL
  is Anthropic's own, and sent to a custom base URL only with `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`,
  which clodex sets — unless the user already set it — for every child it points at its own
  endpoint gateway (`buildChildEnv` with a gateway port, and `computeWrapperEnv` for an
  endpoint-mode server; see `launch-and-wrapper.md`). Measured on 2.1.286 and 2.1.340 against
  stubs: proxy-shaped requests carry it by default; a `0` in a user or project settings file turns
  it off and beats the process env. Two more headers back it up:
  - **`x-cc-compaction-request`** carries the same value; the bundle sets both in one function
    (2.1.337's `A1o`), this one whenever the base URL is first-party, hint headers on or off. So it
    still marks a proxy-mode compaction under a user's `0`; it never reaches a custom base URL. It
    counts as the compaction header (the hint header wins if both are present and differ).
  - **`x-claude-code-request-class`** (`claudeCodeRequestClass`, `requestClass`: `main`,
    `subagent`, `auxiliary`, `compaction`, `workflow`) rides on every request while hint headers
    are on: in captures from 2.1.208 to 2.1.340, all 7,862 requests of the 950 sessions with hint
    headers on carried it, and all 474 compaction requests carried `compaction` beside the
    compaction header. `compaction` marks a compaction too; any other class means hint headers are
    on and Claude Code left the compaction header off, so the request is **not** a compaction and
    the text rule is not consulted — a pasted prompt after a request for a tool keeps its tools.
  `forwardToAdapter` passes exactly these three headers, each value checked, across proxy mode's
  otherwise allow-listed hop to the gateway. With none of them — such a `0` outside proxy mode,
  Claude Code before 2.1.273, a hand-configured endpoint launch, other clients — the text rule
  below decides alone.
  `isClaudeCodeCompactRequest` is that text rule and keys on the envelope text and nothing else.
  Two rules it must keep:
  **do not re-narrow it to a particular tool** (`StructuredOutput` was the old precondition and
  missed every session without a schema — 15 of 173 real translated compact requests in the local
  ledgers), and **keep the header match anchored to the start of a text block**, because clodex's
  own sources, agent reports and pasted prompts quote the envelope and an unanchored match strips
  their tools. Tool *definitions* stay in the request so the cached prompt prefix still matches.
  It accepts two shapes. The original: no `diagnostics` key, and the final message is the user turn
  whose text block opens with the START marker and contains the END marker. Claude Code 2.1.286+
  sends `diagnostics` on every request to a first-party base URL — every proxy-mode request,
  compaction included — and often appends a `system` message after the compaction turn, so the
  second shape ignores `diagnostics` and skips trailing `system` messages. In exchange the envelope
  must be the final turn's **last content block** — save for one exception below — and must end
  with its **whole closing line** followed only by paragraphs Claude Code itself appends there
  (`endsWithCompactPromptClosing` in `src/claude-code-compact-prompt.ts`): the note that tool
  results were left out, the retry paragraph, the three summary-part instructions, and two marker
  lines, verbatim from the 2.1.314–2.1.337 bundles, plus 2.1.340's longer third part (its binary's
  strings add "All else that the summary is asked to hold stays as asked, in full." to that part's
  scope; it has no bundle, so the string's boundaries are read from the 2.1.337 template). The
  exception: 2.1.337's full and partial compaction (`kyo`) append the conversation's carried marker
  lines after the prompt message as a reminder of their own — `<system-reminder>\n` + one or both
  marker lines, each once + `\n</system-reminder>`, optionally one trailing newline — so text
  blocks of exactly that shape may follow the envelope (`isCarriedMarkerReminder`). Captured on
  2.1.337 and 2.1.340 against a stub (`reminder-*` fixtures), it never did: the cache-sharing fork
  sent the bare marker as a trailing `system` message, and the fallback folded the wrapped form
  into the turn's tool result or put it first as a block of its own. Where it lands is decided by
  rendering flags clodex cannot see, so the trailing form stays accepted. A pasted prompt followed
  by a question — same block, same line, or next block — keeps its tools. Blocks *before* the envelope are not checked: real captures put tool
  results, reminders, slash-command output and the user's just-submitted prompt there. The closing
  line's reply-shape phrase is a parameter (two values by 2.1.335), so it is matched as one line
  without a full stop. If Claude Code appends a new paragraph, the second shape stops matching and
  those requests keep their tools, as on `main` before this rule; the release probe does not check
  these paragraphs.
  **The drift warning** (`reportClaudeCodeCompactPromptDrift`) never changes tool choice, and
  fires, once per `cc_version`, in three cases. Best: the headers mark a compaction the text rule
  missed — tools are disabled anyway, but a setup without the headers would fail. It is silent when
  the request class says hint headers are on and nothing marks a compaction. Without any header:
  a final-turn text block opens with START and holds the whole closing line, so only what follows
  it is unknown (a person pasting the whole prompt and adding a question trips this too). And
  the older recognizer below. None of them bails on `diagnostics` any more, which used to keep the
  warning silent for every proxy-mode request.
  If the strict header changes, a deliberately bounded warning-only recognizer can report one
  subset of drift without changing tool choice: after an optional known severity label, the new
  header must still start with `respond`, `return`, `answer`, `output`, `write`, or `provide`, then
  say text only and prohibit tools on one short line; the rejected-tool/only-turn anchor must remain
  at line start. It is not a general drift detector. The reverse shape — strict header
  intact, reminder changed — is deliberately invisible at runtime because it is indistinguishable
  from a pasted header. The per-build probe checks both strict markers in every extracted bundle;
  that catches their removal or in-place rewording, not a new third builder that leaves both old
  strings present. A warning is diagnostic only: tools stay enabled and compaction can still fail
  until clodex updates its markers. Terminal notices are capped at three `cc_version` signatures per
  process (plus one suppression line), while every sighting remains in the trace log.
- **A compaction Claude Code marked with its headers has its output capped at 20,000 tokens on every
  SDK route** (`CLAUDE_CODE_SUMMARY_OUTPUT_TOKENS`), or at the request's `max_tokens` when that is
  lower. The number is clodex's choice: it is the output Claude Code's compaction point leaves room
  for (window − min(max output, 20,000) − 13,000). Claude Code 2.1.348 asks for its full max output
  (32,000) on a compaction request as on any other, and ChatGPT OAuth routes send no limit
  otherwise. Uncapped, a gpt-6.3-astra summary was still streaming when Claude Code's 600s request
  timeout cut it off: the compaction failed and the turn ended with "Prompt is too long". The three
  summaries before it had taken 12.0k, 19.0k and 27.0k output tokens at ~50 a second.
  - **A reply stopped at the limit is continued.** Claude Code sends the prompt turn, the cut-off
    reply and a generic reminder ("Output token limit hit. Resume directly…", 2.1.348), and joins a
    finished continuation into one summary. Against a stub that stops every reply at the limit, it
    sends three follow-ups and then fails the compaction (2.1.348); the 2.1.337 bundle makes the
    third ask for the whole summary again in at most about 2,000 words. Live through proxy mode on
    gpt-6.3-astra, with the cap lowered to 2,500 for the test, the compaction and its three
    follow-ups were all marked and capped, and the compaction succeeded.
  - **A follow-up is a compaction.** Claude Code marks it as it marks the first request (both
    headers in proxy mode; the hint header in endpoint mode when clodex launched it). Without the
    marks, the text rule recognises it too (`isClaudeCodeCompactContinuation`): working back from
    the end, Claude Code's requests to go on (turns opening "Output token limit hit", in a
    reminder or bare, as the second one is in 2.1.337), the reply before them, and then a turn the
    text rule recognises as a compaction prompt on its own, as the final turn of the request it
    was. Anything else in between — a tool call, a person's words, another reminder — rules it
    out. So a follow-up has tools disabled, is never refused by the context guard and is not
    reported as prompt drift. Before, an unmarked follow-up past the guard's threshold was refused,
    which failed the compaction.
  - **Only a marked compaction is capped**, and not Claude Code's direct summary request (a system
    block that is exactly `CLAUDE_CODE_DIRECT_SUMMARY_SYSTEM`), which has no follow-ups; it sends that one when a
    server-side switch turns its usual compaction request off (2.1.337 also on a failed one;
    2.1.348 ended the compaction instead, against a stub). A compaction recognised by its text
    alone keeps its old limit: recognising its follow-ups relies on the wording of Claude Code's
    requests to go on, which clodex cannot check across releases.
  - **The cap counts reasoning and bounds tokens, not time.** A reply that spends all of it on
    reasoning has no text to continue from, and Claude Code fails the compaction after its
    follow-ups (stub, 2.1.348). On the four real gpt-6.3-astra compactions at xhigh effort behind
    this change, the reply was already streaming text 30s in.
  - **Both ChatGPT backends honour the cap** (`max_output_tokens` on the wire,
    `tests/chatgpt-siwc-wire.test.ts`): they stopped at exactly the requested 300 tokens with a
    `max_tokens` stop reason when measured on 2026-12-17. A 60-token cap came back with no text,
    because reasoning used it all; that is likely the empty reply `src/openai-adapter.ts` records
    for an explicit limit on these routes (inferred). Ordinary OAuth requests still send no limit:
    the 2.1.337 bundle also sends side requests capped as low as 5 tokens.
- **A non-streamed reply cut off at the output limit reports `max_tokens`**, as the stream does,
  so Claude Code asks for the rest instead of keeping cut-off text, a compaction summary included.
- Anthropic- and OpenAI-format `streamText` calls abort after the configured idle window without an
  event (120s by default) or the configured total provider-call window (10m by default). True
  `generateText` calls enforce only the total window because they expose no event that can reset an
  idle clock.
- **Sign in with ChatGPT routes (`chatGptBackend: 'siwc'`) state that every model reasons.** The
  provider factory wraps them with `forceReasoning: true`, the option the effort path already sets.
  Without it, a request with no `output_config.effort` left the SDK to guess from its own id list,
  which has no gpt-6*: it guessed "not a reasoning model", forwarded `temperature`, and sent inline
  system messages as `role: "system"` — all rejected on that route (captured in
  `tests/chatgpt-siwc-wire.test.ts`). The Codex route is unchanged and still forwards both in that
  case; whether the Codex backend rejects them has not been measured. Every Sign in with ChatGPT
  model also goes through `provider.responses()`, whatever its id.
- `modelPrefersResponsesApi()` selects `provider.responses(id)` for models requiring the Responses
  API (GPT-5.4+, GPT-5.5, `*-codex`, o-series); `provider.chat(id)` otherwise. Originator string is
  `clodex`.

