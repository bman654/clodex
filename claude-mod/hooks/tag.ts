// The one definition of clodex's model routing tag and of the model-id classes.
//
// The gateway imports this file, and Claude Code will load it as part of clodex's mod, so it must
// stay self-contained: no imports, no Node APIs, nothing but string handling. Everything that
// decides whether an id is clodex's, Anthropic's, or nobody's lives here, so the gateway's
// refusals and the mod's hooks cannot drift apart.

// ── The tag ─────────────────────────────────────────────────────────

/**
 * What may come before a tag: an optional byte-order mark, then any number of blank lines. A blank
 * line is empty or holds only spaces, tabs and `\r`, and ends in `\n`. The line after them must
 * start with the bracket: a line that starts with a space or a tab is prompt text.
 */
const LEAD = String.raw`^\uFEFF?(?:[ \t\r]*\n)*`;
/**
 * `[model: <key>]` alone on the first non-blank line of an agent prompt, starting at its first
 * column. A line that starts with a space or a tab is not a tag at all (an indented Markdown code
 * line such as `    [model: string]` is prompt text), even after blank lines. The tag is one
 * physical line: the only whitespace inside it is spaces and tabs, so no line terminator (`\n`,
 * `\r`, `\u2028`, `\u2029`, `\u0085`, or any other) can sit in a key.
 */
const TAG = new RegExp(String.raw`${LEAD}\[model:[ \t]*((?:[^\]\s\u0085]|[ \t])*?)[ \t]*\][ \t]*(?:\r?\n|$)`);
/** A first non-blank line that opens like a tag. One that does not parse is refused, never ignored. */
const TAG_OPENER = new RegExp(String.raw`${LEAD}\[model:`, 'i');
/**
 * The key a malformed tag appears to name: the run after `[model:` up to the first `]` or
 * whitespace. Nothing after that bracket is part of it, so prompt text is never quoted.
 */
const MALFORMED_KEY = new RegExp(String.raw`${LEAD}\[model:[ \t]*([^\]\s]+)`, 'i');

export type ParsedTag =
  | { kind: 'none' }
  | { kind: 'tag'; key: string; rest: string }
  | { kind: 'malformed'; key: string | undefined };

/**
 * Read the routing tag at the start of `prompt`, on its first non-blank line. `malformed` is such
 * a line that opens with `[model:` in any case but is not exactly a tag: `[model: sol[1m]]`,
 * `[model: sol] please`, `[Model: sol]`, `[model: ]`, `[model:\nsol]`. It carries only the key the
 * line appears to name, up to its first `]`, never the rest of the line, which is prompt text.
 */
export function parseTag(prompt: string): ParsedTag {
  const match = TAG.exec(prompt);
  if (match && match[1] !== '') return { kind: 'tag', key: match[1]!, rest: prompt.slice(match[0].length) };
  if (TAG_OPENER.test(prompt)) return { kind: 'malformed', key: MALFORMED_KEY.exec(prompt)?.[1] };
  return { kind: 'none' };
}

/**
 * The only writer of a tag. Returns the tagged prompt only when `parseTag` reads back exactly
 * `key`; `undefined` for a key the grammar cannot carry (`so]l`, any line terminator, surrounding
 * spaces).
 */
export function writeTag(key: string, prompt: string): string | undefined {
  const tagged = `[model: ${key}]\n${prompt}`;
  const parsed = parseTag(tagged);
  return parsed.kind === 'tag' && parsed.key === key ? tagged : undefined;
}

// ── Model-id classes ────────────────────────────────────────────────

/**
 * Claude Code's context-size decorations. It removes them, anywhere in the id and in any case,
 * before it sends a request: `e.replace(/\[(1|2)m\]/gi,"")` in 2.1.324, 2.1.335 and 2.1.340.
 */
const DECORATION = /\[(?:1|2)m\]/gi;

/**
 * `id` without Claude Code's context-size decorations, exactly as Claude Code sends it. The one
 * copy of that rule: route lookups (`normalizeRouteLookupId`) use it too.
 */
export function stripContextDecorations(id: string): string {
  return id.replace(DECORATION, '');
}

/** The id a request goes out with, and the key every route lookup uses. */
export function routeKey(id: string): string {
  return stripContextDecorations(id).trim();
}

/** Claude Code's own model words: names a clodex alias may never take. */
export const CLAUDE_MODEL_WORDS: readonly string[] = [
  'sonnet', 'opus', 'haiku', 'fable', 'best', 'default', 'opusplan', 'inherit',
];
const CLAUDE_MODEL_WORD_SET = new Set(CLAUDE_MODEL_WORDS);

/**
 * Anthropic model families, from the model tables of Claude Code 2.1.324 – 2.1.340. A new family
 * is refused on endpoint launches until it is added here.
 */
const STOCK_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos', 'instant'];
/**
 * `claude-` and a digit (`claude-3-5-sonnet-20241022`, `claude-2.1`), or `claude-<family>-` and a
 * digit or `preview` (`claude-opus-5-5`, `claude-mythos-preview`). Product names such as
 * `claude-code`, and aliases a user might pick such as `claude-review`, do not match.
 */
const STOCK_CLAUDE_ID = new RegExp(
  `^claude-(?:\\d|(?:${STOCK_FAMILIES.join('|')})-(?:\\d|preview(?![a-z0-9])))[a-z0-9.@-]*$`,
);

const classKey = (id: string): string => routeKey(id).toLowerCase();

/** An Anthropic model id, as Claude Code itself sends them. */
export function isStockClaudeId(id: string): boolean {
  return STOCK_CLAUDE_ID.test(classKey(id));
}

/** A Claude model word (`opus`) or a stock Claude id (`claude-opus-5-5`). */
export function isClaudeName(id: string): boolean {
  const key = classKey(id);
  return CLAUDE_MODEL_WORD_SET.has(key) || STOCK_CLAUDE_ID.test(key);
}

export type GatewayMode = 'proxy' | 'endpoint';

/**
 * Whether a gateway of this mode passes `id` on when it is not one of its routes. Proxy mode
 * forwards any `claude-` id to Anthropic, which answers or refuses it itself and never with
 * another model. An endpoint answers a stock Claude id with its launch model, because it has no
 * path to Anthropic, and so it takes only ids that are certainly Anthropic's.
 */
export function passesWithoutRoute(mode: GatewayMode, id: string): boolean {
  if (mode === 'endpoint') return isClaudeName(id);
  const key = classKey(id);
  return CLAUDE_MODEL_WORD_SET.has(key) || key.startsWith('claude-');
}

// ── Refusal texts ───────────────────────────────────────────────────
//
// A refusal is a 400 whose message Claude Code reads back, and Claude Code classifies such messages
// by substring: "prompt is too long" in any case makes it compact the conversation and retry. A
// refusal must therefore never echo prompt text, and every caller-supplied value it quotes (a model
// id, a tag key) is cut down by `quote` and checked against the phrases below.

/**
 * Every substring Claude Code 2.1.337 tests an API error message for, lower-cased, from its error
 * classifiers: the 400 classifier (the one that tags `prompt_too_long`), the context-overflow
 * fallback list that also triggers compaction, and the auth, billing, overload, media, tool-history,
 * fast-mode, thread, advisor and fallback checks. Matched in any case, which is stricter than most
 * of them. A refusal holding one would be handled as that error instead of shown.
 */
export const CLASSIFIER_PHRASES: readonly string[] = [
  'prompt is too long',
  'input is too long',
  'capability_rejected',
  'prompt_too_long',
  'context window',
  'input length and `max_tokens` exceed context limit',
  'max_tokens_context_overflow',
  'maximum context length',
  'context_length_exceeded',
  'exceeds the context window',
  'contextwindowexceedederror',
  'longer than the maximum model length',
  "longer than the model's context length",
  'exceeds the available context size',
  'exceeds the maximum number of tokens allowed',
  'exceeded model token limit',
  'input token length too long',
  'input tokens exceed the configured limit',
  'maximum context limit',
  'maximum prompt length',
  'prompt exceeds max length',
  'tokens in request more than max tokens allowed',
  'range of input length should be',
  'context window exceeds limit',
  'but model only supports up to',
  'reduce the length of the messages',
  '`inputs` tokens + `max_new_tokens` must be',
  'context exceeds your deployment',
  'policy_blocked',
  'dlp_request_denied',
  'string too long. expected a string with maximum length',
  'expected maxlength',
  'request_too_large',
  'too many total text bytes',
  'request rejected as unprocessable by the model',
  'output blocked by content filtering policy',
  'which is the maximum allowed number of output tokens',
  'mid-conversation-system',
  'unexpected role',
  'input message role',
  'cache_control',
  'not permitted',
  'cannot be set',
  'unknown name',
  'unknown field',
  'unrecognized',
  'additional propert',
  'signature in thinking block',
  'invalid data in redacted_thinking block',
  'thinking.signature',
  'thinking block',
  'redacted_thinking',
  'thinking.type',
  'adaptive thinking is not supported',
  'is deprecated for this model',
  'output_config',
  'effort parameter',
  'invalid effort level',
  'is not supported when thinking is disabled',
  'requires a model that supports',
  'too much media',
  'media_type',
  'could not process image',
  'image exceeds',
  'image dimensions exceed',
  'image does not match the provided media type',
  'image cannot be empty',
  'exceeds api limit',
  'images exceed the api limit',
  'unable to resize image',
  'unable to compress image',
  'image file is empty',
  'could not process pdf',
  'pdf pages',
  'the pdf specified',
  'pdf cannot be empty',
  'does not support pdf',
  'many-image',
  'anthropic-beta',
  'anthropic_beta',
  'invalid beta flag',
  'long context beta',
  'context_management',
  'evict_on_complete',
  'resumption: extra inputs',
  'extra inputs are not permitted',
  'credit balance is too low',
  'x-api-key',
  'organization has been disabled',
  'not a valid api key',
  'overloaded_error',
  'overloaded',
  'rate_limit_error',
  'extra usage is required',
  'usage credits are required',
  'service_spend_limit_reached',
  'exceeded_limit',
  'oauth token has been revoked',
  'oauth access token has been revoked',
  'oauth authentication is currently not allowed',
  'api key authentication is disabled',
  'not logged in',
  'failed to authenticate',
  'invalid api key',
  'invalid auth token',
  '/login',
  'repeated 529',
  'is experiencing high load',
  '`tool_use` ids',
  '`tool_use_id`',
  'tool_result',
  'fast mode',
  '`speed` parameter',
  'speed: extra inputs',
  'differing field',
  'already been continued',
  'previous_message_id',
  'encrypted_content',
  'encrypted_index',
  'failed to decrypt web search result',
  'encrypted_stdout',
  'advisor',
  'fallback',
  'data_flow',
  'the requested features are not available for hipaa',
];

/** The longest value a refusal quotes. */
const QUOTE_LIMIT = 64;
/** What a refusal shows in place of a value it cannot quote. */
const UNQUOTABLE = '(unprintable)';

/** The regular expressions among those classifiers, for shapes no fixed phrase covers. */
const CLASSIFIER_PATTERNS: readonly RegExp[] = [
  /system messages?\b|role .{0,2}system/i,
  /\bsystem\.\d+\./,
  /\bttl\b/i,
  /\bspeed\b/i,
  /\bthread\b.{0,3}(?:param|field|request|type|:)/i,
  /messages[.[]\d+[\].]+content/i,
  /tools\.\d+\./,
  /maximum of \d+ pdf pages/i,
  /size \(\d+ bytes\) exceeds/i,
  /max_tokens: \d+ >/i,
  /tokens? > \d+/i,
];

/** Whether `message` holds a phrase Claude Code would classify it by. */
export function carriesClassifierPhrase(message: string): boolean {
  const lower = message.toLowerCase();
  return CLASSIFIER_PHRASES.some(phrase => lower.includes(phrase))
    || CLASSIFIER_PATTERNS.some(pattern => pattern.test(message));
}

/**
 * A caller-supplied value as a refusal may quote it: id characters only, no spaces, capped, and
 * replaced on its own by a placeholder when it carries a classifier phrase. Text that interpolates
 * an id outside `refusal()` (a route-unavailable reason) quotes it with this, so a phrase in that
 * id costs only the id, never the explanation around it.
 */
export function quote(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._:@/+[\]-]/g, '').slice(0, QUOTE_LIMIT);
  return safe === '' || carriesClassifierPhrase(safe) ? UNQUOTABLE : safe;
}

/** The text every refusal falls back to when its quoted values still form a classifier phrase. */
const PLAIN_REFUSAL = 'clodex refused this request. Run `clodex models --list`.';

/**
 * Build a refusal from fixed text and quoted values. If the result still carries a classifier
 * phrase (a quoted value meeting the fixed text), it is rebuilt without the values, and failing
 * that the plain refusal is returned. Tests hold the fixed texts and the plain refusal clean.
 */
export function refusal(build: (q: (value: string) => string) => string): string {
  const quoted = build(quote);
  if (!carriesClassifierPhrase(quoted)) return quoted;
  const bare = build(() => UNQUOTABLE);
  return carriesClassifierPhrase(bare) ? PLAIN_REFUSAL : bare;
}

/** Ends every refusal of an agent request: models obey it, and retry on another model without it. */
export const AGENT_NOT_STARTED = 'The agent was NOT started. Do not retry it on a different model; tell the user.';

/** A model id that is neither a route nor a configured alias. */
export function unservedModelText(id: string): string {
  return refusal(q => `clodex does not serve '${q(id)}': no model or alias by that name is configured `
    + '(the alias may have been removed). Run `clodex models --list`.');
}

/** A first non-blank line that opens like a tag but does not parse. */
export function malformedTagText(key: string | undefined): string {
  return refusal(q => 'This agent prompt began with a clodex model routing tag that could not be used'
    + `${key === undefined ? '' : ` (it names '${q(key)}')`}, so clodex refused it rather than run it on `
    + 'another model. A routing tag is a first non-blank line that is exactly [model: <alias>], with no '
    + `[1m] or [2m] and nothing else on the line. ${AGENT_NOT_STARTED}`);
}

/** A tag that reached a gateway: nothing in the session routed it, so it would run on `model`. */
export function unconsumedTagText(key: string, model: string): string {
  return refusal(q => `clodex could not route this agent to '${q(key)}': nothing in this session read `
    + `its [model: ${q(key)}] tag, so it would have run on '${q(model)}' instead. ${AGENT_NOT_STARTED}`);
}

/**
 * A later message to a running agent whose first non-blank line opens like a tag but does not parse.
 * The agent already exists, so nothing was started or stopped: only this message was not delivered.
 */
export function malformedFollowUpText(key: string | undefined, model: string): string {
  return refusal(q => `clodex did not deliver this message to an agent that runs on '${q(model)}': it began `
    + 'with a clodex model routing tag that could not be used'
    + `${key === undefined ? '' : ` (it names '${q(key)}')`}. A routing tag is a first non-blank line that `
    + 'is exactly [model: <alias>], with no [1m] or [2m] and nothing else on the line. The message was NOT '
    + `delivered, and the agent keeps running on '${q(model)}'. Send it again without that line, or tell the user.`);
}

/** A later message to a running agent that tags a model other than the one the agent runs on. */
export function followUpTagText(key: string, model: string): string {
  return refusal(q => `clodex refused this message to an agent that runs on '${q(model)}': it opens with `
    + `a [model: ${q(key)}] routing tag, and an agent that already exists cannot move to another `
    + 'model. The message was NOT processed. Do not retry it on a different model; tell the user.');
}
