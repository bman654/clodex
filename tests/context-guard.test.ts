// The window guard's rule as a pure function of one request's sizes, and how its mode is read. The
// cases are the measured sequences of the stateless-guard runs (W = 272k) and the small-window
// matrix (W = 73k – 272k), restated as sizes only.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  contextGuardLimits,
  decideContextGuard,
  evaluateContextGuard,
  compactableHistory,
  resolveContextGuardMode,
} from '../src/context-guard.js';
import { ContextAnchors } from '../src/context-guard-anchor.js';
import { loadContextGuardMode, refuseOverWindow } from '../src/context-guard-request.js';
import { estimateAnthropicInputTokens } from '../src/anthropic-endpoints.js';
import { getConfigPath } from '../src/paths.js';

const decide = (window: number, requestTokens: number, prefixTokens: number) =>
  decideContextGuard({ window, requestTokens, prefixTokens }).refuse ? 'refuse' : 'send';

describe('limits', () => {
  it.each([
    // W, T, Pmin — the small-window matrix's rows
    [73_000, 40_000, 20_000],
    [113_000, 80_000, 40_000],
    [153_000, 120_000, 60_000],
    [200_000, 167_000, 83_500],
    [272_000, 239_000, 100_000],
    [500_000, 467_000, 100_000],
    // T never falls below half the window
    [60_000, 30_000, 15_000],
    [66_000, 33_000, 16_500],
    [67_001, 34_001, 17_001],
  ])('W %i → T %i, Pmin %i', (window, threshold, prefixMin) => {
    expect(contextGuardLimits(window)).toEqual({ window, threshold, prefixMin });
  });
});

describe('decision table at W = 272k (T 239k, Pmin 100k)', () => {
  it.each([
    ['a gradual crossing: the first request over T with long history', 239_884, 228_645, 'refuse'],
    ['the last ordinary request under T', 238_000, 228_000, 'send'],
    ['one token under T', 238_999, 200_000, 'send'],
    ['exactly T', 239_000, 200_000, 'refuse'],
    ['a first round above the window, with no history before it', 301_000, 0, 'send'],
    ['the first request after compaction: summary plus one huge round', 255_405, 374, 'send'],
    ['after compaction with a padded 32k summary', 287_000, 32_000, 'send'],
    ['summary, a big round and a newer round kept (reactive compaction)', 300_000, 279_000, 'refuse'],
    ['history exactly Pmin', 250_000, 100_000, 'send'],
    ['history one token over Pmin', 250_000, 100_001, 'refuse'],
    ['a small history plus one giant round, sent once', 300_000, 99_000, 'send'],
  ] as const)('%s', (_label, requestTokens, prefixTokens, verdict) => {
    expect(decide(272_000, requestTokens, prefixTokens)).toBe(verdict);
  });
});

describe('small windows', () => {
  it.each([
    // Below 113k nothing is refused: at 73k a recovery after a long summary would be.
    ['73k: the first recovery after a long summary', 73_000, 75_700, 47_900, 'send'],
    ['73k: a later recovery', 73_000, 60_200, 32_400, 'send'],
    ['73k: a recovery whose history is under Pmin', 73_000, 60_000, 19_000, 'send'],
    ['one token under 113k: past T, with history past Pmin', 112_999, 81_000, 66_000, 'send'],
    ['113k: a crossing with history', 113_000, 81_000, 66_000, 'refuse'],
    ['113k: summary plus newest round', 113_000, 90_000, 32_000, 'send'],
    ['153k: under T', 153_000, 119_000, 100_000, 'send'],
    ['200k: Pmin boundary', 200_000, 170_000, 83_500, 'send'],
    ['200k: Pmin boundary + 1', 200_000, 170_000, 83_501, 'refuse'],
  ] as const)('%s', (_label, window, requestTokens, prefixTokens, verdict) => {
    expect(decide(window, requestTokens, prefixTokens)).toBe(verdict);
  });
});

describe('compactable history', () => {
  const pad = (tokens: number) => 'x'.repeat(tokens * 4);
  const user = (tokens: number) => ({ role: 'user', content: pad(tokens) });
  const toolUse = (id: string) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] });
  const toolResult = (id: string, tokens: number) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: pad(tokens) }] });

  it('is everything before the final round once that holds an assistant message', () => {
    const messages = [user(10), { role: 'assistant', content: 'a' }, user(20), toolUse('t1'), toolResult('t1', 30)];
    expect(compactableHistory(messages)).toEqual(messages.slice(0, 3));
    const turn = [user(10), toolUse('t1'), toolResult('t1', 20), toolUse('t2'), toolResult('t2', 30)];
    expect(compactableHistory(turn)).toEqual(turn.slice(0, 3));
  });

  it('is nothing for a prompt and its first round, which recovery has no earlier round to summarize', () => {
    expect(compactableHistory([user(10), toolUse('t1'), toolResult('t1', 20)])).toEqual([]);
    expect(compactableHistory([user(10), user(5), toolUse('t1'), toolResult('t1', 20)])).toEqual([]);
    expect(compactableHistory([user(10), user(20)])).toEqual([]);
    expect(compactableHistory([toolUse('t1'), toolResult('t1', 20)])).toEqual([]);
    expect(compactableHistory([])).toEqual([]);
  });

  it('measures P̂ from that history, and N̂ from the whole body', () => {
    const body = {
      model: 'm',
      system: pad(5_000),
      messages: [user(75_000), { role: 'assistant', content: 'ok' }, user(10), toolUse('t1'), toolResult('t1', 50_000)],
    };
    const evaluation = evaluateContextGuard(body, 133_000);
    expect(evaluation.estimate).toBe(estimateAnthropicInputTokens(body));
    expect(evaluation.prefixEstimate).toBe(estimateAnthropicInputTokens({ messages: body.messages.slice(0, 3) }));
    expect(evaluation).toMatchObject({ threshold: 100_000, prefixMin: 50_000, refuse: true });
  });

  it.each([
    ['a request with no assistant message', [user(150_000)]],
    ['a prompt and its first tool call (the review repro, scaled)', [user(65_000), toolUse('t1'), toolResult('t1', 50_000)]],
  ])('sends %s past T: no history at all', (_label, messages) => {
    const evaluation = evaluateContextGuard({ messages }, 133_000);
    expect(evaluation.estimate).toBeGreaterThanOrEqual(evaluation.threshold);
    expect(evaluation.prefixEstimate).toBe(0);
    expect(evaluation.refuse).toBe(false);
  });

  it('sends the review repro at 272k: a 105k prompt and its first tool call with a 136k result', () => {
    const evaluation = evaluateContextGuard({ messages: [user(105_000), toolUse('t1'), toolResult('t1', 136_000)] }, 272_000);
    expect(evaluation.estimate).toBeGreaterThanOrEqual(evaluation.threshold);
    expect(evaluation.refuse).toBe(false);
  });
});

describe('mode', () => {
  it('enforces when nothing is set, and a blank env var counts as unset', () => {
    expect(resolveContextGuardMode(undefined, undefined)).toEqual({ mode: 'enforce' });
    expect(resolveContextGuardMode(undefined, ' ')).toEqual({ mode: 'enforce' });
  });

  it('is off when off is set either way', () => {
    expect(resolveContextGuardMode('off', undefined)).toEqual({ mode: 'off' });
    expect(resolveContextGuardMode(undefined, 'OFF')).toEqual({ mode: 'off' });
  });

  it('lets the environment decide in either direction, and a blank one defer', () => {
    expect(resolveContextGuardMode('off', 'enforce').mode).toBe('enforce');
    expect(resolveContextGuardMode('enforce', 'off').mode).toBe('off');
    expect(resolveContextGuardMode('enforce', undefined).mode).toBe('enforce');
    expect(resolveContextGuardMode('enforce', '  ').mode).toBe('enforce');
    expect(resolveContextGuardMode(' Enforce ', undefined).mode).toBe('enforce');
  });

  it.each([
    ['a typo in the env', 'enforce', 'enforced', { source: 'env', value: 'enforced' }],
    ['a mode this release does not have', undefined, 'warn', { source: 'env', value: 'warn' }],
    ['a typo in the config', 'enforced', undefined, { source: 'config', value: 'enforced' }],
    ['a config value that is not a string', true, undefined, { source: 'config', value: 'boolean' }],
    ['an object', { toString: null }, undefined, { source: 'config', value: 'object' }],
    ['an explicit null', null, undefined, { source: 'config', value: 'null' }],
  ])('turns the guard off for %s, and says which', (_label, configured, env, unrecognised) => {
    expect(resolveContextGuardMode(configured, env)).toEqual({ mode: 'off', unrecognised });
  });
});

describe('the mode a gateway reads at start', () => {
  afterEach(() => {
    writeFileSync(getConfigPath(), '{}\n');
  });

  function saveConfig(text: string): void {
    mkdirSync(join(getConfigPath(), '..'), { recursive: true });
    writeFileSync(getConfigPath(), text);
  }

  it('reads the saved setting, and the env var over it', () => {
    saveConfig(JSON.stringify({ contextGuard: 'enforce' }));
    expect(loadContextGuardMode(() => {}, {})).toBe('enforce');
    expect(loadContextGuardMode(() => {}, { CLODEX_CONTEXT_GUARD: 'off' })).toBe('off');
    saveConfig(JSON.stringify({ contextGuard: 'off' }));
    expect(loadContextGuardMode(() => {}, { CLODEX_CONTEXT_GUARD: 'enforce' })).toBe('enforce');
  });

  it('enforces with no config file, and turns off for a saved off', () => {
    rmSync(getConfigPath(), { force: true });
    expect(loadContextGuardMode(() => {}, {})).toBe('enforce');
    saveConfig(JSON.stringify({ contextGuard: 'off' }));
    expect(loadContextGuardMode(() => {}, {})).toBe('off');
  });

  // An unreadable config holds no settings, so the guard takes its default as every other
  // setting does; a setting that is there but not off or enforce turns it off.
  it.each([
    ['a config that is not JSON', '{"contextGuard": "off"', 'enforce'],
    ['a config that is an array', '["off"]', 'enforce'],
    ['a config that is a string', '"off"', 'enforce'],
    ['a config whose setting is an object', '{"contextGuard": {"toString": null}}', 'off'],
    ['a config whose setting is false', '{"contextGuard": false}', 'off'],
  ])('reads %s without throwing', (_label, text, mode) => {
    saveConfig(text);
    expect(loadContextGuardMode(() => {}, {})).toBe(mode);
  });

  it('enforces, without throwing, when the config path is a directory', () => {
    rmSync(getConfigPath(), { force: true });
    mkdirSync(getConfigPath(), { recursive: true });
    try {
      expect(loadContextGuardMode(() => {}, {})).toBe('enforce');
    } finally {
      rmSync(getConfigPath(), { recursive: true, force: true });
    }
  });

  it('says in the debug log that a saved null is not off or enforce', () => {
    saveConfig(JSON.stringify({ contextGuard: null }));
    const lines: string[] = [];
    expect(loadContextGuardMode(line => lines.push(line), {})).toBe('off');
    expect(lines).toEqual(['context guard: off; contextGuard is "null", not off or enforce']);
  });

  it('survives a debug log that throws', () => {
    saveConfig(JSON.stringify({ contextGuard: 'nonsense' }));
    expect(loadContextGuardMode(() => { throw new Error('log is broken'); }, {})).toBe('off');
  });
});

describe('refuseOverWindow', () => {
  function fakeResponse(): ServerResponse & { status?: number; body?: string } {
    const res = {
      writeHead(status: number) { res.status = status; return res; },
      end(body: string) { res.body = body; return res; },
    } as unknown as ServerResponse & { status?: number; body?: string };
    return res;
  }
  const req = { headers: { 'x-claude-code-session-id': 's' } } as unknown as IncomingMessage;
  // W = 133k: T 100k, Pmin 50k. About 125k tokens, 75k of them compactable history.
  const overT = {
    messages: [
      { role: 'user', content: 'x'.repeat(300_000) },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'x'.repeat(200_000) },
    ],
  };

  it('still refuses when the debug log throws', () => {
    const res = fakeResponse();
    const verdict = refuseOverWindow({
      req, res, body: overT, window: () => 133_000, requestId: 'r', route: 'route', anchors: new ContextAnchors(),
      log: () => { throw new Error('log is broken'); },
    });
    expect(verdict).toEqual({ refused: true });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body!)).toMatchObject({ error: { type: 'invalid_request_error' }, request_id: 'r' });
  });

  it('sends the request when the window lookup and the debug log both throw', () => {
    const res = fakeResponse();
    expect(refuseOverWindow({
      req, res, body: overT, window: () => { throw new Error('bad cache'); }, requestId: undefined, route: 'route',
      anchors: new ContextAnchors(), log: () => { throw new Error('log is broken'); },
    }).refused).toBe(false);
    expect(res.status).toBeUndefined();
  });

  it('sizes the tools the provider receives: a deferred tool once the conversation references it', () => {
    const lines: string[] = [];
    const anchors = new ContextAnchors();
    const deferred = { name: 'mcp__big', input_schema: { type: 'object', description: 'd'.repeat(80_000) }, defer_loading: true };
    const tools = [{ name: 'Read', input_schema: { type: 'object' } }, deferred];
    const send = (messages: unknown[]) => refuseOverWindow({
      req, res: fakeResponse(), body: { tools, messages }, window: () => 133_000, requestId: 'r', route: 'route',
      anchors, log: line => lines.push(line),
    });
    const sizeIn = (line: string | undefined) => Number(/estimate (\d+)/.exec(line ?? '')![1]);
    const opening = [{ role: 'user', content: 'find a tool' }];
    const verdict = send(opening);
    expect(verdict.refused).toBe(false);
    // Unreferenced, the deferred tool's 20k-token schema is not part of the request.
    expect(sizeIn(lines.at(-1))).toBeLessThan(1_000);
    if (!verdict.refused) verdict.recordPromptTokens?.(500);
    send([...opening, { role: 'assistant', content: 'searching' }, {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_reference', tool_name: 'mcp__big' }] }],
    }]);
    expect(lines.at(-1)).toContain('anchored estimate');
    expect(sizeIn(lines.at(-1))).toBeGreaterThan(20_500);
  });

  it('measures only Claude Code requests that carry messages', () => {
    const res = fakeResponse();
    const window = vi.fn(() => 133_000);
    const input = { res, window, requestId: 'r', route: 'route', anchors: new ContextAnchors(), log: () => {} };
    expect(refuseOverWindow({ ...input, req: { headers: {} } as IncomingMessage, body: overT })).toEqual({ refused: false });
    expect(refuseOverWindow({ ...input, req, body: { messages: 'not an array' } })).toEqual({ refused: false });
    expect(refuseOverWindow({ ...input, req, body: null })).toEqual({ refused: false });
    expect(window).not.toHaveBeenCalled();
  });
});
