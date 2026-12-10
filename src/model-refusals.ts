// Request-aware refusals the gateways share: an agent request carrying a model tag that nothing
// routed (the backstop), and a model id the gateway does not serve. The grammar and the texts come
// from the mod's tag module, so the gateway and the mod refuse the same things the same way.
import {
  AGENT_NOT_STARTED,
  followUpTagText,
  malformedFollowUpText,
  malformedTagText,
  parseTag,
  routeKey,
  unconsumedTagText,
  unservedModelText,
} from '../claude-mod/hooks/tag.js';
import type { AnthropicMessagesEndpoint } from './anthropic-endpoints.js';
import { normalizeRouteLookupId } from './context-model-id.js';
import { routeUnavailableMessage } from './route-unavailable.js';
import { extractClaudeAgentIds } from './sdk-adapter.js';

type Headers = Record<string, string | string[] | undefined>;

/** Claude Code marks every subagent request with this header; the main loop never sends it. */
function isAgentRequest(headers: Headers): boolean {
  return extractClaudeAgentIds(headers).claudeAgentId !== undefined;
}

/**
 * Whether a refusal of this request may say the agent was not started. Only a subagent's
 * `messages` request starts an agent; main-loop requests and token counts get the plain text.
 */
function speaksToAgent(endpoint: AnthropicMessagesEndpoint, headers: Headers): boolean {
  return endpoint === 'messages' && isAgentRequest(headers);
}

function withAgentNotice(message: string, endpoint: AnthropicMessagesEndpoint, headers: Headers): string {
  return speaksToAgent(endpoint, headers) ? `${message} ${AGENT_NOT_STARTED}` : message;
}

/** The 400 text for a model id this gateway has no route for and does not pass on. */
export function unservedModelMessage(id: string, endpoint: AnthropicMessagesEndpoint, headers: Headers): string {
  return withAgentNotice(unservedModelText(id), endpoint, headers);
}

/** The 400 text for a configured clodex route that cannot be served right now. */
export function routeUnavailableRefusal(
  id: string,
  reason: string | undefined,
  endpoint: AnthropicMessagesEndpoint,
  headers: Headers,
): string {
  return withAgentNotice(routeUnavailableMessage(id, reason), endpoint, headers);
}

interface Block { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown }
interface Message { role?: unknown; content?: unknown }

function blocksOf(message: Message): Block[] {
  return Array.isArray(message.content)
    ? message.content.filter((b): b is Block => typeof b === 'object' && b !== null)
    : [];
}

function textsOf(message: Message): string[] {
  if (typeof message.content === 'string') return [message.content];
  return blocksOf(message)
    .filter(block => block.type === 'text')
    .map(block => (typeof block.text === 'string' ? block.text : ''));
}

const FORK_FRAME_OPENER = '<fork-boilerplate>';
/** Every reminder Claude Code writes opens with this, with or without an id. */
const SYSTEM_REMINDER_PREFIX = '<system-reminder';

/**
 * The prompt of the Agent call that started this request's fork, if it is a fork.
 *
 * A fork is recognised by structure, never by quoted text: a user message holds the `tool_result`
 * of an `Agent` call from the nearest earlier assistant message, directly followed by a text block
 * opening with the fork frame. The directive is that call's `prompt` argument. A prompt that merely
 * quotes a fork block therefore changes nothing in either direction.
 */
function forkDirective(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    const blocks = blocksOf(message);
    for (let j = 0; j < blocks.length - 1; j++) {
      const result = blocks[j]!;
      const next = blocks[j + 1]!;
      if (result.type !== 'tool_result') continue;
      if (next.type !== 'text' || typeof next.text !== 'string' || !next.text.startsWith(FORK_FRAME_OPENER)) continue;
      const parent = messages.slice(0, i).reverse().find(m => m.role === 'assistant');
      if (!parent) continue;
      const call = blocksOf(parent).find(block => (
        block.type === 'tool_use' && block.name === 'Agent' && block.id === result.tool_use_id
      ));
      if (!call) continue;
      const input = call.input as { prompt?: unknown } | undefined;
      return typeof input?.prompt === 'string' ? input.prompt : '';
    }
  }
  return undefined;
}

/** The text whose first non-blank line carries an agent's routing tag. */
function agentDirective(messages: Message[]): string | undefined {
  const fork = forkDirective(messages);
  if (fork !== undefined) return fork;
  const first = messages[0];
  if (!first || first.role !== 'user') return undefined;
  return textsOf(first).find(text => !text.startsWith(SYSTEM_REMINDER_PREFIX));
}

/** A fixed text Claude Code puts around a message it delivers to an agent that already exists. */
interface DeliveryFrame { opening: string; ending: string }

/**
 * The delivery frames the follow-up rule unwraps, copied from Claude Code 2.1.337 and present
 * unchanged in 2.1.340. Claude Code picks one by the message's origin (`ice()`), and has an exact
 * inverse for each (`Fjd`, `M_d`). A frame unknown here is not unwrapped, so a tag inside one is
 * not read: this list must grow when Claude Code adds a frame.
 */
const DELIVERY_FRAMES: readonly DeliveryFrame[] = [
  // `ous()`: a SendMessage from the main session, to a running, stopped or evicted agent.
  {
    opening: 'The coordinator sent a message while you were working:\n',
    ending: '\n\nAddress this before completing your current task.',
  },
  // `trr()`: the user typing to an agent directly, running or stopped (a resume says it too).
  {
    opening: 'The user sent a new message while you were working:\n',
    ending: '\n\nThis is how Claude Code surfaces messages the user sends mid-turn \u2014 within the running '
      + 'turn, often alongside the next tool result, rather than as a separate conversation turn. Address the '
      + 'message above as you continue this turn.',
  },
];

/**
 * The message a framed text carries, or `undefined` when `text` is not exactly one known frame.
 * Both the opening and the ending must be present, so a pasted opening alone is not a frame.
 */
function unframe(text: string): string | undefined {
  for (const { opening, ending } of DELIVERY_FRAMES) {
    if (text.length >= opening.length + ending.length && text.startsWith(opening) && text.endsWith(ending)) {
      return text.slice(opening.length, text.length - ending.length);
    }
  }
  return undefined;
}

const REMINDER_WITH_ID = /^<system-reminder id="([0-9a-f]{16,32})">\n/;
const REMINDER_OPEN = '<system-reminder>\n';
const REMINDER_CLOSE = '\n</system-reminder>';

/**
 * What one of Claude Code's own reminder wrappers holds (`<system-reminder>` or, when Claude Code
 * assigns an id, `<system-reminder id="…">` closed by the same id), or `undefined` when `text` is
 * not exactly one. A queued message delivered mid-turn arrives wrapped this way.
 */
function unwrapReminder(text: string): string | undefined {
  const withId = REMINDER_WITH_ID.exec(text);
  const [opening, closing] = withId
    ? [withId[0], `\n</system-reminder id="${withId[1]}">`]
    : [REMINDER_OPEN, REMINDER_CLOSE];
  if (text.length < opening.length + closing.length || !text.startsWith(opening) || !text.endsWith(closing)) {
    return undefined;
  }
  return text.slice(opening.length, text.length - closing.length);
}

/**
 * Later messages to an existing agent (a SendMessage, a resume, the user typing to it): every text
 * block of the latest user message, when that is not the agent's first message. Tool results are
 * never read. A text that is exactly a known delivery frame, bare or inside one of Claude Code's
 * reminder wrappers, gives the message it carries; any other reminder is skipped; plain text is read
 * as it is, since a resume with no origin delivers the message unframed.
 */
function followUpDirectives(messages: Message[]): string[] {
  let index = messages.length - 1;
  while (index >= 0 && messages[index]!.role !== 'user') index--;
  if (index <= 0) return [];
  const directives: string[] = [];
  for (const text of textsOf(messages[index]!)) {
    const wrapped = unwrapReminder(text);
    if (wrapped !== undefined) {
      const message = unframe(wrapped);
      if (message !== undefined) directives.push(message);
      continue;
    }
    if (text.startsWith(SYSTEM_REMINDER_PREFIX)) continue;
    directives.push(unframe(text) ?? text);
  }
  return directives;
}

/**
 * How a gateway resolves a model id for the backstop: a key naming the route a request for `id`
 * would take AND the route options it would carry (a Daybreak alias's program hangs off the alias
 * entry, not the route), or `undefined` when the gateway has no route for it. Each gateway builds it
 * from its own lookup, so `models/sol`, `sol` and the id `sol` points to compare as that gateway
 * would route them.
 */
export type RouteIdentity = (id: string) => string | undefined;

/** A route identity key: the route plus the options a request for it carries. */
export function routeIdentityKey(route: string, accessPrograms: unknown): string {
  return `${route}\u0000${JSON.stringify(accessPrograms ?? null)}`;
}

/**
 * Whether a follow-up tagged `tagged` names the model an agent already runs on as `running`. Two ids
 * the gateway routes are the same model only when they resolve to the same route with the same
 * options. Two it does not route (a stock Claude id answered by fallback or passed to Anthropic) are
 * compared as ids, by the key every lookup uses. One routed and one not are different models.
 */
function sameModel(tagged: string, running: string, identify: RouteIdentity): boolean {
  const a = identify(tagged);
  const b = identify(running);
  if (a !== undefined || b !== undefined) return a === b;
  const key = (id: string) => normalizeRouteLookupId(routeKey(id)).toLowerCase();
  return key(tagged) === key(running);
}

/**
 * The tag backstop: the 400 text for an agent request whose prompt still opens with a model tag,
 * or `undefined` to let it through.
 *
 * A tag that reaches a gateway was not consumed by anything that routes it, so the request names
 * some other model and would run there. The rule reads only the agent's own directive (a fork's
 * Agent-call prompt, otherwise the first non-reminder text of the first message) and every later
 * message in the latest user message (`followUpDirectives`). A later message is refused only when
 * its tag names a model other than the one the agent runs on, as `identify` resolves both: an agent
 * the mod routed keeps the model its tag named, and a follow-up naming that model again is served.
 * Out of its reach: a tagged workflow agent with no mod in the session (it would have to unwrap the
 * workflow frame, which is what made an earlier text-searching rule reject routed agents); a
 * queued message Claude Code folds into a tool result's content, which is never read; and any
 * delivery frame not in `DELIVERY_FRAMES`.
 */
export function tagBackstopRefusal(
  body: { model?: unknown; messages?: unknown },
  endpoint: AnthropicMessagesEndpoint,
  headers: Headers,
  identify: RouteIdentity,
): string | undefined {
  if (endpoint !== 'messages' || !isAgentRequest(headers)) return undefined;
  if (!Array.isArray(body.messages)) return undefined;
  const messages = body.messages.filter((m): m is Message => typeof m === 'object' && m !== null);
  const model = typeof body.model === 'string' ? body.model : 'another model';

  const directive = agentDirective(messages);
  const tag = directive === undefined ? { kind: 'none' as const } : parseTag(directive);
  switch (tag.kind) {
    case 'none':
      break;
    case 'malformed':
      return malformedTagText(tag.key);
    case 'tag':
      return unconsumedTagText(tag.key, model);
    default: {
      const exhaustive: never = tag;
      return exhaustive;
    }
  }

  for (const followUp of followUpDirectives(messages)) {
    const later = parseTag(followUp);
    switch (later.kind) {
      case 'none':
        break;
      case 'malformed':
        return malformedFollowUpText(later.key, model);
      case 'tag':
        if (!sameModel(later.key, model, identify)) return followUpTagText(later.key, model);
        break;
      default: {
        const exhaustive: never = later;
        return exhaustive;
      }
    }
  }
  return undefined;
}
