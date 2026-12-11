import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_NOT_STARTED,
  CLASSIFIER_PHRASES,
  carriesClassifierPhrase,
  followUpTagText,
  isClaudeName,
  malformedFollowUpText,
  isStockClaudeId,
  parseTag,
  malformedTagText,
  passesWithoutRoute,
  refusal,
  routeKey,
  unconsumedTagText,
  unservedModelText,
  writeTag,
} from '../claude-mod/hooks/tag.js';
import { routeUnavailableMessage } from '../src/route-unavailable.js';
import { makeRouteResolver, singleModelAliases } from '../src/catalog.js';
import type { LocalProvider } from '../src/types.js';

const fixtures = join(import.meta.dirname, 'fixtures');

const decorations = (JSON.parse(readFileSync(join(fixtures, 'model-id-decorations.json'), 'utf8')) as {
  cases: Array<[string, string]>;
}).cases;

const stockIds = readFileSync(join(fixtures, 'stock-claude-ids.txt'), 'utf8')
  .split('\n')
  .map(line => line.replace(/#.*/, '').trim())
  .filter(Boolean);

describe('the routing tag grammar', () => {
  it('tag round-trip', () => {
    // Every shape a route key takes: a saved alias, a canonical id, a models/ id, and keys
    // carrying '.', '/', ':', '_' or '-'.
    const keys = [
      'sol', 'luna', 'claude-review', 'clodex:chatgpt:gpt-6.2-sol', 'clodex:openai-oauth:gpt-5.6-luna',
      'models/x', 'tencent/hy3', 'anthropic-kilo__tencent/hy3', 'gpt-6.2', 'a_b-c.d:e/f',
    ];
    for (const key of keys) {
      const tagged = writeTag(routeKey(key), 'SUBPROMPT do it');
      expect(tagged, key).toBeDefined();
      expect(parseTag(tagged!), key).toEqual({ kind: 'tag', key, rest: 'SUBPROMPT do it' });
    }
    // A decorated id is written as its route key and reads back as it.
    for (const [id, key] of decorations) {
      if (key.includes(']')) continue; // not a decoration: the grammar cannot carry it
      const parsed = parseTag(writeTag(routeKey(id), 'x')!);
      expect(parsed, id).toEqual({ kind: 'tag', key, rest: 'x' });
    }
    // Keys the grammar cannot carry are never written.
    expect(writeTag('so]l', 'x')).toBeUndefined();
    expect(writeTag('a\nb', 'x')).toBeUndefined();
    expect(writeTag(' sol', 'x')).toBeUndefined();
    expect(writeTag('', 'x')).toBeUndefined();
  });

  it('routeKey removes [1m] and [2m] anywhere, in either case, as Claude Code does before sending', () => {
    expect(decorations.length).toBeGreaterThan(0);
    for (const [id, key] of decorations) expect(routeKey(id), id).toBe(key);
  });

  it('reads a tag only when it is exactly the first non-blank line, starting at its first column', () => {
    expect(parseTag('[model: sol]\nX')).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
    expect(parseTag('[model: sol]  \nX')).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
    expect(parseTag('\uFEFF[model: sol]\nX')).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
    expect(parseTag('\uFEFF[Model: sol]\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    // Blank lines (empty, or only spaces, tabs and \r) may come first, after an optional BOM: a
    // model that opens its prompt with a newline still means the tag. Near misses read the same way.
    const blanks = ['\n', '\n\n', '\r\n', '\r\n\r\n', ' \n', '\t\n', '  \t \r\n\n', '\uFEFF\n', '\uFEFF\r\n \n'];
    for (const lead of blanks) {
      const label = JSON.stringify(lead);
      expect(parseTag(`${lead}[model: sol]\nX`), label).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
      expect(parseTag(`${lead}[model: sol]\r\nX`), label).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
      expect(parseTag(`${lead}[Model: sol]\nX`), label).toEqual({ kind: 'malformed', key: 'sol' });
      expect(parseTag(`${lead}[model: sol] please\nX`), label).toEqual({ kind: 'malformed', key: 'sol' });
      expect(parseTag(`${lead}[model: ]\nX`), label).toEqual({ kind: 'malformed', key: undefined });
    }
    // Anything else before the bracket on the tag's own line makes it prompt text, not a tag and not
    // a near miss: an indented Markdown code line or a tab, with or without blank lines above it.
    const indents = ['    ', '  ', ' ', '\t', '\u00a0', '\u2028', '\uFEFF ', ' \uFEFF', '\r', '\v', '\f'];
    for (const lead of [...indents, ...blanks.flatMap(blank => ['    ', '\t', ' '].map(indent => blank + indent))]) {
      for (const line of ['[model: sol]', '[model: string]', '[Model: sol]', '[model: sol] please', '[model: ]']) {
        expect(parseTag(`${lead}${line}\nX`), JSON.stringify(lead + line)).toEqual({ kind: 'none' });
      }
    }
    // A blank line is not prompt text, but any other first line is: a tag below it is not read.
    expect(parseTag('\n\nline one\n[model: sol]\nX')).toEqual({ kind: 'none' });
    expect(parseTag('\n.\n[model: sol]\nX')).toEqual({ kind: 'none' });
    expect(parseTag('[model: sol]\r\nX')).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
    expect(parseTag('[model: sol]')).toEqual({ kind: 'tag', key: 'sol', rest: '' });
    expect(parseTag('\n\n[model: sol]')).toEqual({ kind: 'tag', key: 'sol', rest: '' });
    expect(parseTag('SUBPROMPT [model: sol]')).toEqual({ kind: 'none' });
    expect(parseTag('line one\n[model: sol]\nX')).toEqual({ kind: 'none' });
    expect(parseTag('')).toEqual({ kind: 'none' });
    expect(parseTag('\n \n\t\r\n')).toEqual({ kind: 'none' });
  });

  it('calls a first line that opens like a tag but is not one malformed, keeping only its key', () => {
    expect(parseTag('[model: sol[1m]]\nX')).toEqual({ kind: 'malformed', key: 'sol[1m' });
    expect(parseTag('[model: sol] please\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[Model: sol]\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[MODEL:sol]\r\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[model: ]\nX')).toEqual({ kind: 'malformed', key: undefined });
    // The rest of the line is prompt text and never travels with the result.
    expect(parseTag('[model: sol] prompt is too long\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    // The key stops at the first ']': text glued to the bracket is prompt text too.
    expect(parseTag('[model: sol]PRIVATE_EXAMPLE\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[model: sol]]PRIVATE_EXAMPLE\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[model: sol][PRIVATE_EXAMPLE]\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[Model: sol]PRIVATE_EXAMPLE\nX')).toEqual({ kind: 'malformed', key: 'sol' });
    expect(parseTag('[model:]PRIVATE_EXAMPLE\nX')).toEqual({ kind: 'malformed', key: undefined });
    expect(parseTag('[model: ]PRIVATE_EXAMPLE\nX')).toEqual({ kind: 'malformed', key: undefined });
  });

  it('a tag is one physical line: only spaces and tabs inside it, no line terminator in a key', () => {
    expect(parseTag('[model:\tsol\t]\nX')).toEqual({ kind: 'tag', key: 'sol', rest: 'X' });
    expect(parseTag('[model: my alias]\nX')).toEqual({ kind: 'tag', key: 'my alias', rest: 'X' });
    for (const breaker of ['\n', '\r', '\r\n', '\u2028', '\u2029', '\v', '\f', '\u0085']) {
      const label = JSON.stringify(breaker);
      expect(parseTag(`[model:${breaker}sol]\nX`).kind, `before key ${label}`).toBe('malformed');
      expect(parseTag(`[model: so${breaker}l]\nX`).kind, `inside key ${label}`).toBe('malformed');
      expect(parseTag(`[model: sol${breaker}]\nX`).kind, `after key ${label}`).toBe('malformed');
      expect(writeTag(`so${breaker}l`, 'x'), `writeTag ${label}`).toBeUndefined();
      expect(writeTag(`sol${breaker}`, 'x'), `writeTag trailing ${label}`).toBeUndefined();
    }
  });
});

describe('refusal texts', () => {
  // Claude Code classifies an API error by substring; "prompt is too long" in any case makes it
  // compact and retry. Values reach these texts from prompts and request bodies.
  const hostile = [
    'prompt is too long', 'Prompt Is Too Long', 'PROMPT_IS_TOO_LONG', 'prompt_too_long',
    'capability_rejected: prompt_too_long', 'context_length_exceeded', 'ContextWindowExceededError',
    'request_too_large', 'overloaded_error', 'x-api-key', 'input is too long', 'sol] prompt is too long',
    `a${' '.repeat(5)}b${'x'.repeat(500)}`, '\u2028prompt\u2029is too long', "it's \"quoted\" `code`",
    'anthropic-beta', 'tool_result', '/login', 'ContextWindowExceededError', 'x-api-key', '',
  ];

  const SINGLE_WORD_MARKERS = [
    'prompt_too_long', 'context_length_exceeded', 'contextwindowexceedederror', 'request_too_large',
    'overloaded_error', 'x-api-key', 'anthropic-beta', 'tool_result', '/login',
  ];

  it('no refusal can carry a phrase Claude Code classifies by, whatever it is given', () => {
    const builders: Array<[string, (v: string) => string]> = [
      ['unserved', v => unservedModelText(v)],
      ['malformed', v => malformedTagText(v)],
      ['malformed, no key', () => malformedTagText(undefined)],
      ['unconsumed key', v => unconsumedTagText(v, 'claude-opus-5-5')],
      ['unconsumed model', v => unconsumedTagText('sol', v)],
      ['unconsumed cause', v => unconsumedTagText('sol', 'claude-opus-5-5', v)],
      ['follow-up key', v => followUpTagText(v, 'claude-opus-5-5')],
      ['follow-up model', v => followUpTagText('sol', v)],
      ['malformed follow-up key', v => malformedFollowUpText(v, 'claude-opus-5-5')],
      ['malformed follow-up model', v => malformedFollowUpText('sol', v)],
      ['malformed follow-up, no key', v => malformedFollowUpText(undefined, v)],
      ['route unavailable', v => routeUnavailableMessage(v)],
      ['route unavailable reason', v => routeUnavailableMessage('sol', v)],
    ];
    for (const [name, build] of builders) {
      for (const value of hostile) {
        const text = build(value);
        expect(text.toLowerCase(), `${name} ${JSON.stringify(value)}`).not.toContain('prompt is too long');
        expect(carriesClassifierPhrase(text), `${name} ${JSON.stringify(value)}`).toBe(false);
        // An oracle independent of the phrase list: one-word markers Claude Code 2.1.337 matches.
        for (const marker of SINGLE_WORD_MARKERS) {
          expect(text.toLowerCase(), `${name} ${JSON.stringify(value)}`).not.toContain(marker);
        }
        // Reasons are clodex's own text; every quoted value is capped.
        if (name !== 'route unavailable reason' && name !== 'unconsumed cause') expect(text.length, name).toBeLessThan(600);
      }
    }
    expect(carriesClassifierPhrase(AGENT_NOT_STARTED)).toBe(false);
    // The phrase list holds what the bundle's classifiers test, including the compaction trigger.
    expect(CLASSIFIER_PHRASES).toContain('prompt is too long');
    expect(CLASSIFIER_PHRASES).toContain('context_length_exceeded');
  });

  it('gives the gateway\'s cause for an unread tag before the closing instruction, or nothing for one it cannot carry', () => {
    const cause = 'Claude Code here runs only mods your organization\'s managed settings enable (allowManagedModsOnly).';
    expect(unconsumedTagText('sol', 'claude-opus-5-5', cause)).toBe(
      'clodex could not route this agent to \'sol\': nothing in this session read its [model: sol] tag, so it '
      + `would have run on 'claude-opus-5-5' instead. ${cause} ${AGENT_NOT_STARTED}`);
    const plain = unconsumedTagText('sol', 'claude-opus-5-5');
    expect(unconsumedTagText('sol', 'claude-opus-5-5', undefined)).toBe(plain);
    // A cause that would make Claude Code classify the refusal (a path holding `fallback`) is left out.
    expect(unconsumedTagText('sol', 'claude-opus-5-5', 'install it from /opt/fallback/claude-mod')).toBe(plain);
  });

  it('drops only the value it cannot quote, keeping the others', () => {
    const text = unconsumedTagText('context_length_exceeded', 'claude-opus-5-5');
    expect(text).toContain("'(unprintable)'");
    expect(text).toContain("'claude-opus-5-5'");
  });

  // A launch id is interpolated into the configured-alias explanation; a classifier phrase in it
  // (`fallback`) must cost only the id, not the explanation.
  it('keeps the configured-alias explanation when the launch id carries a classifier phrase', () => {
    const launch: LocalProvider = {
      id: 'local', name: 'Local', apiKey: 'k',
      models: ['qwen-fallback', 'review-model'].map(id => ({
        id, upstreamModelId: id, name: id, family: 'test', brand: 'Other',
        modelFormat: 'openai' as const, npm: '@ai-sdk/openai-compatible', completionsUrl: 'http://127.0.0.1:9/v1',
        contextWindow: 200_000,
      })),
    };
    const route = makeRouteResolver([launch])('local', 'qwen-fallback')!;
    const [alias] = singleModelAliases(
      [{ name: 'reviewer', providerId: 'local', modelId: 'review-model' }],
      route,
      { providerId: 'local', modelId: 'qwen-fallback' },
    );
    const text = routeUnavailableMessage('reviewer', alias!.unavailableReason);
    expect(text).toBe(
      "Clodex model route 'reviewer' is unavailable: it is configured, but this launch serves only (unprintable). "
      + 'Run `clodex models --list` to inspect saved routes and aliases.',
    );
    expect(carriesClassifierPhrase(text)).toBe(false);
  });

  it('drops only a reason that still carries a phrase, keeping the route and the command', () => {
    expect(routeUnavailableMessage('sol', 'the fallback route is down')).toBe(
      "Clodex model route 'sol' is unavailable. Run `clodex models --list` to inspect saved routes and aliases.",
    );
  });

  it('quotes an ordinary id unchanged and caps a long one', () => {
    expect(unservedModelText('claude-opus-5-5[1m]')).toContain("'claude-opus-5-5[1m]'");
    expect(unservedModelText('clodex:chatgpt:gpt-6.2-sol')).toContain("'clodex:chatgpt:gpt-6.2-sol'");
    expect(unservedModelText('x'.repeat(500))).toContain(`'${'x'.repeat(64)}'`);
    expect(unservedModelText('x'.repeat(500))).not.toContain('x'.repeat(65));
  });

  it('falls back to a plain refusal when the fixed text itself would carry a phrase', () => {
    expect(refusal(q => `ok '${q('sol')}'`)).toBe("ok 'sol'");
    expect(refusal(q => `'${q('sol')}' prompt is too long`)).toBe('clodex refused this request. Run `clodex models --list`.');
  });

  it('a malformed tag says plainly that the prompt began with a routing tag that could not be used', () => {
    const text = malformedTagText('sol');
    expect(text).toContain('began with a clodex model routing tag that could not be used');
    expect(text).toContain("'sol'");
    expect(text).toContain(AGENT_NOT_STARTED);
  });
});

describe('model-id classes', () => {
  it('stock Claude ids', () => {
    expect(stockIds.length).toBeGreaterThan(80);
    for (const id of stockIds) expect(isStockClaudeId(id), id).toBe(true);
    // Names a user might pick for an alias, product names, and bare prefixes.
    for (const id of [
      'claude-review', 'claude-opus-review', 'claude-code', 'claude-sonnet', 'claude-fable-',
      'claude-fast', 'claude-gpt', 'claude-local-1', 'claude-opus-gpt-5', 'claude-neptune-1',
      'claude-', 'sol', 'opus', 'anthropic-kilo__tencent/hy3', 'clodex:chatgpt:gpt-6-sol',
    ]) {
      expect(isStockClaudeId(id), id).toBe(false);
    }
    // Decorations and case do not change the class.
    expect(isStockClaudeId('claude-opus-5-5[1m]')).toBe(true);
    expect(isStockClaudeId('Claude-Opus-5-5')).toBe(true);
  });

  it('a Claude name is a Claude model word or a stock id', () => {
    for (const id of ['opus', 'haiku', 'sonnet', 'fable', 'best', 'default', 'opusplan', 'inherit', 'Opus']) {
      expect(isClaudeName(id), id).toBe(true);
    }
    expect(isClaudeName('claude-haiku-5-5')).toBe(true);
    for (const id of ['sol', 'claude-review', 'mythos', 'clodex:chatgpt:gpt-6-sol']) {
      expect(isClaudeName(id), id).toBe(false);
    }
  });

  it('what each gateway passes on without a route', () => {
    // Proxy mode forwards any claude- id; Anthropic answers or refuses it.
    for (const id of ['claude-haiku-5-5', 'claude-review', 'claude-neptune-1', 'opus']) {
      expect(passesWithoutRoute('proxy', id), id).toBe(true);
    }
    // An endpoint answers only what is certainly Anthropic's, with its launch model.
    for (const id of ['claude-haiku-5-5', 'claude-mythos-preview', 'opus']) {
      expect(passesWithoutRoute('endpoint', id), id).toBe(true);
    }
    for (const id of ['claude-review', 'claude-neptune-1']) {
      expect(passesWithoutRoute('endpoint', id), id).toBe(false);
    }
    for (const mode of ['proxy', 'endpoint'] as const) {
      for (const id of ['sol', 'gone', 'clodex:chatgpt:gpt-6-sol', 'anthropic-kilo__x', 'custom-provider-model']) {
        expect(passesWithoutRoute(mode, id), `${mode} ${id}`).toBe(false);
      }
    }
  });
});
