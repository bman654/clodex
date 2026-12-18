// The context-window guard in each gateway a translated Claude Code request can reach: the
// `clodex claude --endpoint` gateway (src/proxy.ts), proxy mode (the MITM, then that gateway) and
// `clodex server` (src/server/router.ts). Requests are built the way Claude Code sends them; the
// provider is a scripted upstream.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_CODE_COMPACTION_HEADER } from '../src/claude-code-compact-prompt.js';
import { refuseOverWindow } from '../src/context-guard-request.js';
import { CONTEXT_GUARD_ENV, evaluateContextGuard } from '../src/context-guard.js';
import { buildContextWindowIndex, resolveContextWindow } from '../src/context-window.js';
import { resolveProviderCredential } from '../src/env.js';
import { getConfigPath } from '../src/paths.js';
import { startScriptedOpenAiUpstream, type ScriptedOpenAiUpstream } from './helpers/scripted-openai-upstream.js';
import {
  GATEWAY_KINDS,
  normalizeReply,
  startTranslatedGateway,
  type Gateway,
  type GatewayKind,
  type GatewayLogs,
  type Reply,
} from './helpers/translated-gateways.js';

vi.mock('../src/context-guard.js', async original => {
  const actual = await original<typeof import('../src/context-guard.js')>();
  return { ...actual, evaluateContextGuard: vi.fn(actual.evaluateContextGuard) };
});
vi.mock('../src/context-guard-request.js', async original => {
  const actual = await original<typeof import('../src/context-guard-request.js')>();
  return { ...actual, refuseOverWindow: vi.fn(actual.refuseOverWindow) };
});
vi.mock('../src/context-window.js', async original => {
  const actual = await original<typeof import('../src/context-window.js')>();
  return { ...actual, resolveContextWindow: vi.fn(actual.resolveContextWindow) };
});
vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredential: vi.fn(async () => 'provider-key'),
}));

/**
 * What origin/main answers to a request in each gateway, captured from it with ids normalized. The
 * scripted upstream gives every request the same reply, so these hold for any request body.
 */
const MAIN_REPLIES = JSON.parse(readFileSync(
  new URL('./fixtures/translated-gateway-replies.main.json', import.meta.url),
  'utf8',
)) as Record<string, Reply>;

const SESSION = '11111111-2222-4333-8444-555555555555';
const WINDOW = 133_000; // T = 100,000, Pmin = 50,000
const pad = (tokens: number) => 'x'.repeat(tokens * 4);

const toolUse = (id: string) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] });
const toolResult = (id: string, tokens: number) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: pad(tokens) }] });

/**
 * A finished earlier turn, then a new prompt and its first tool call: about 115k tokens, 65k of them
 * history Claude Code's recovery can summarize (everything before the final round, which holds an
 * assistant message).
 */
const OVER_T = {
  messages: [
    { role: 'user', content: pad(65_000) },
    { role: 'assistant', content: 'Done.' },
    { role: 'user', content: 'Now list the files.' },
    toolUse('toolu_1'),
    toolResult('toolu_1', 50_000),
  ],
};
const UNDER_T = { messages: [{ role: 'user', content: 'Run the tests.' }] };
const CLAUDE_CODE = { 'x-claude-code-session-id': SESSION, 'x-claude-code-agent-id': 'agent-7' };

/**
 * A compaction request recognised by its text alone: the closing messages of one Claude Code really
 * sent without a compaction header (its prompt and the line after it), behind OVER_T's history.
 */
type CapturedMessage = { role: string; content: string | Array<{ type: string }> };
const capturedCompaction = (JSON.parse(readFileSync(
  new URL('./fixtures/claude-code-compaction-requests.json', import.meta.url),
  'utf8',
)) as { compaction: Array<{ body: { messages: CapturedMessage[] }; compactionHeader?: unknown }> })
  .compaction.find(request => !request.compactionHeader)!.body.messages;
const [, promptTurn, closing] = capturedCompaction as [CapturedMessage, CapturedMessage & { content: Array<{ type: string }> }, CapturedMessage];
const TEXT_COMPACTION_OVER_T = {
  messages: [
    ...OVER_T.messages,
    { role: 'assistant', content: 'done' },
    { role: 'user', content: promptTurn.content.filter(block => block.type === 'text') },
    closing,
  ],
};

const actualWindow = (await vi.importActual<typeof import('../src/context-window.js')>('../src/context-window.js')).resolveContextWindow;
/** The window lookup as it behaves with a malformed OpenCode cache: it throws on every call. */
function breakOpenCodeCache(): void {
  vi.mocked(resolveContextWindow).mockImplementation(() => {
    buildContextWindowIndex({ opencode: { models: { m: null as never } } });
    return WINDOW;
  });
}

const scratch = mkdtempSync(join(tmpdir(), 'clodex-context-guard-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

let counter = 0;
function freshLogs(): Required<GatewayLogs> {
  const dir = join(scratch, `logs-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return { inferenceLogPath: join(dir, 'inference.jsonl'), debugLogPath: join(dir, 'debug.log') };
}
/** Log paths under a regular file, so no log can be written there. */
function brokenLogs(): Required<GatewayLogs> {
  const file = join(scratch, `not-a-dir-${counter++}`);
  writeFileSync(file, '');
  return { inferenceLogPath: join(file, 'inference.jsonl'), debugLogPath: join(file, 'debug.log') };
}
const readLog = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

function saveConfig(config: object): void {
  mkdirSync(join(getConfigPath(), '..'), { recursive: true });
  writeFileSync(getConfigPath(), JSON.stringify(config));
}

describe.each(GATEWAY_KINDS)('the %s gateway', (kind: GatewayKind) => {
  let upstream: ScriptedOpenAiUpstream;
  let gateway: Gateway | undefined;
  const refreshToken = vi.fn(async () => 'provider-key');
  const credentialCalls = () => (kind === 'server'
    ? vi.mocked(resolveProviderCredential).mock.calls.length
    : refreshToken.mock.calls.length);

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(resolveContextWindow).mockImplementation(actualWindow);
    delete process.env[CONTEXT_GUARD_ENV];
    saveConfig({});
    upstream = await startScriptedOpenAiUpstream();
  });
  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    await upstream.close();
    delete process.env[CONTEXT_GUARD_ENV];
  });

  async function start(mode: string | undefined, logs: GatewayLogs = {}, window = WINDOW): Promise<Gateway> {
    if (mode === undefined) delete process.env[CONTEXT_GUARD_ENV];
    else process.env[CONTEXT_GUARD_ENV] = mode;
    gateway = await startTranslatedGateway(kind, upstream, refreshToken, window, logs);
    return gateway;
  }

  /** OVER_T, streamed and not, answered exactly as origin/main answers it, with no guard code run. */
  async function expectMainReplies(g: Gateway): Promise<void> {
    expect(normalizeReply(await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE))).toEqual(MAIN_REPLIES[`${kind}/stream`]);
    expect(normalizeReply(await g.send({ ...OVER_T, stream: false }, CLAUDE_CODE))).toEqual(MAIN_REPLIES[`${kind}/json`]);
    expect(upstream.received).toHaveLength(2);
    expect(vi.mocked(refuseOverWindow)).not.toHaveBeenCalled();
    expect(vi.mocked(evaluateContextGuard)).not.toHaveBeenCalled();
  }

  describe('off', () => {
    it('is what CLODEX_CONTEXT_GUARD=off runs, and answers byte for byte as origin/main', async () => {
      await expectMainReplies(await start('off', freshLogs()));
    });

    it('is what a saved off runs', async () => {
      saveConfig({ contextGuard: 'off' });
      await expectMainReplies(await start(undefined, freshLogs()));
    });

    it('never looks the window up, so a malformed OpenCode cache changes nothing', async () => {
      const g = await start('off');
      breakOpenCodeCache();
      await expectMainReplies(g);
    });

    it('answers as origin/main with a logs directory that cannot be written', async () => {
      await expectMainReplies(await start('off', brokenLogs()));
    });

    it('lets the env var turn a saved enforce off', async () => {
      saveConfig({ contextGuard: 'enforce' });
      await expectMainReplies(await start('off'));
    });

    it('treats a value it does not know as off, and says so in the debug log', async () => {
      saveConfig({ contextGuard: 'enforce' });
      const logs = freshLogs();
      await expectMainReplies(await start('enforced', logs));
      expect(readLog(logs.debugLogPath)).toContain('context guard: off; CLODEX_CONTEXT_GUARD is "enforced", not off or enforce');
    });

    it('starts on a saved value of any JSON shape', async () => {
      saveConfig({ contextGuard: { toString: null } });
      await expectMainReplies(await start(undefined, freshLogs()));
    });
  });

  describe('enforce', () => {
    it('answers a request at or past T with the exact 400, contacting neither credentials nor the provider', async () => {
      const g = await start('enforce');
      const reply = await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(400);
      expect(reply.contentType).toBe('application/json');
      const body = JSON.parse(reply.text) as { type: string; error: { type: string; message: string }; request_id: string };
      expect(Object.keys(body)).toEqual(['type', 'error', 'request_id']);
      expect(body.type).toBe('error');
      expect(body.error).toEqual({ type: 'invalid_request_error', message: expect.stringMatching(/^prompt is too long: \d+ tokens > 100000 maximum$/) });
      expect(Number(/: (\d+) tokens/.exec(body.error.message)![1])).toBeGreaterThan(100_000);
      expect(body.request_id).toMatch(/\S/);
      expect(upstream.received).toHaveLength(0);
      expect(credentialCalls()).toBe(0);
    });

    it('is what an install with no setting runs', async () => {
      const g = await start(undefined);
      expect((await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE)).status).toBe(400);
      expect(upstream.received).toHaveLength(0);
    });

    it('measures but never refuses a request to a window below 113k', async () => {
      const g = await start('enforce', {}, 112_999);
      const reply = await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
      const evaluation = vi.mocked(evaluateContextGuard).mock.results[0]!.value as { estimate: number; threshold: number; prefixEstimate: number; prefixMin: number };
      expect(evaluation.estimate).toBeGreaterThanOrEqual(evaluation.threshold);
      expect(evaluation.prefixEstimate).toBeGreaterThan(evaluation.prefixMin);
    });

    // The review's repro, at W = 272k (T 239k): a prompt, then the first tool call of its turn.
    // Claude Code's recovery has no earlier round to summarize, so a refusal could only end the turn.
    it.each([
      ['at the test window', WINDOW, 65_000, 50_000],
      ['at 272k, with the reviewed sizes', 272_000, 105_000, 136_000],
    ])('sends a prompt and its first tool call past T %s', async (_where, window, prompt, result) => {
      const g = await start('enforce', {}, window);
      const request = { messages: [{ role: 'user', content: pad(prompt) }, toolUse('toolu_1'), toolResult('toolu_1', result)] };
      upstream.promptTokens = prompt;
      const first = await g.send({ messages: request.messages.slice(0, 1), stream: true }, CLAUDE_CODE);
      expect(first.status).toBe(200);
      const reply = await g.send({ ...request, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(2);
      const evaluation = vi.mocked(evaluateContextGuard).mock.results[1]!.value as { estimate: number; threshold: number };
      expect(evaluation.estimate).toBeGreaterThanOrEqual(evaluation.threshold);
    });

    it('refuses a turn of several tool calls once its earlier rounds exceed Pmin', async () => {
      const g = await start('enforce');
      const reply = await g.send({
        messages: [
          { role: 'user', content: pad(55_000) },
          toolUse('toolu_1'), toolResult('toolu_1', 5_000),
          toolUse('toolu_2'), toolResult('toolu_2', 50_000),
        ],
        stream: true,
      }, CLAUDE_CODE);
      expect(reply.status).toBe(400);
      expect(upstream.received).toHaveLength(0);
    });

    it('sends a turn of several tool calls whose earlier rounds are at most Pmin', async () => {
      const g = await start('enforce');
      const reply = await g.send({
        messages: [
          { role: 'user', content: pad(25_000) },
          toolUse('toolu_1'), toolResult('toolu_1', 20_000),
          toolUse('toolu_2'), toolResult('toolu_2', 70_000),
        ],
        stream: true,
      }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
      const evaluation = vi.mocked(evaluateContextGuard).mock.results[0]!.value as { estimate: number; threshold: number };
      expect(evaluation.estimate).toBeGreaterThanOrEqual(evaluation.threshold);
    });

    // OVER_T's history is 65k tokens by the local estimate; the provider counted it at 20k.
    const SMALLER_BY_COUNT = 20_000;
    const historyOfOverT = { messages: OVER_T.messages.slice(0, 3) };

    it.each([true, false])('sizes a request from the provider\'s count of the conversation so far (stream %s)', async stream => {
      const g = await start('enforce');
      upstream.promptTokens = SMALLER_BY_COUNT;
      expect((await g.send({ ...historyOfOverT, stream }, CLAUDE_CODE)).status).toBe(200);
      const reply = await g.send({ ...OVER_T, stream }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(2);
      const evaluation = vi.mocked(evaluateContextGuard).mock.results[1]!.value as { estimate: number; threshold: number };
      expect(evaluation.estimate).toBeLessThan(evaluation.threshold);
      expect(evaluation.estimate).toBeGreaterThan(SMALLER_BY_COUNT + 50_000);
    });

    it('still refuses a request the count does not cover', async () => {
      const g = await start('enforce');
      upstream.promptTokens = SMALLER_BY_COUNT;
      expect((await g.send({ ...historyOfOverT, stream: true }, CLAUDE_CODE)).status).toBe(200);
      const other = { messages: [{ role: 'user', content: pad(65_000).replace(/^x/, 'y') }, ...OVER_T.messages.slice(1)] };
      expect((await g.send({ ...other, stream: true }, CLAUDE_CODE)).status).toBe(400);
      expect(upstream.received).toHaveLength(1);
    });

    // The guard's first job: content the local estimate under-counts, on a model past its stop.
    it('refuses a request the provider\'s count puts past T though the local estimate would send it', async () => {
      const g = await start('enforce');
      const history = { messages: [{ role: 'user', content: pad(60_000) }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Now list the files.' }] };
      const next = { messages: [...history.messages, toolUse('toolu_1'), toolResult('toolu_1', 10_000)] };
      upstream.promptTokens = 95_000;
      expect((await g.send({ ...history, stream: true }, CLAUDE_CODE)).status).toBe(200);
      expect((await g.send({ ...next, stream: true }, CLAUDE_CODE)).status).toBe(400);
      expect(upstream.received).toHaveLength(1);
      const evaluation = vi.mocked(evaluateContextGuard).mock.results[1]!.value as { estimate: number; threshold: number };
      expect(evaluation.estimate).toBeGreaterThan(105_000);
      expect(evaluateContextGuard(next, WINDOW).refuse).toBe(false);
    });

    it('notes in the debug log which sizes were anchored on a count', async () => {
      const logs = freshLogs();
      const g = await start('enforce', logs);
      upstream.promptTokens = SMALLER_BY_COUNT;
      await g.send({ ...historyOfOverT, stream: true }, CLAUDE_CODE);
      await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE);
      const log = readLog(logs.debugLogPath);
      expect(log).toMatch(/context guard: sending a request for \S+: estimate \d+, threshold 100000/);
      expect(log).toMatch(/context guard: sending a request for \S+: anchored estimate \d+, threshold 100000/);
    });

    it('sends a request under T as before', async () => {
      const g = await start('enforce');
      const reply = await g.send({ ...UNDER_T, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(reply.text).toContain('message_stop');
      expect(upstream.received).toHaveLength(1);
      expect(credentialCalls()).toBe(1);
      expect(vi.mocked(evaluateContextGuard)).toHaveBeenCalledTimes(1);
    });

    // Claude Code 2.1.348 asks for the rest of a compaction reply cut off at its output limit with
    // this reminder (captured verbatim), here without its headers, as endpoint mode sends it when
    // Claude Code was not launched by clodex.
    const CONTINUATION_OVER_T = {
      messages: [
        ...TEXT_COMPACTION_OVER_T.messages,
        { role: 'assistant', content: `<analysis>${pad(20_000)}` },
        { role: 'user', content: '<system-reminder>\nOutput token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.\n</system-reminder>' },
      ],
    };

    it.each([
      ['marked by its header', OVER_T, { [CLAUDE_CODE_COMPACTION_HEADER]: 'auto' }],
      ['recognised by its text', TEXT_COMPACTION_OVER_T, {}],
      ['a continuation recognised by its text', CONTINUATION_OVER_T, {}],
    ])('never refuses a compaction request past T (%s), nor measures it', async (_how, request, headers) => {
      const g = await start('enforce');
      const reply = await g.send({ ...request, stream: true }, { ...CLAUDE_CODE, ...headers });
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
      expect(vi.mocked(evaluateContextGuard)).not.toHaveBeenCalled();
    });

    it('leaves a client that is not Claude Code alone', async () => {
      const g = await start('enforce');
      const reply = await g.send({ ...OVER_T, stream: true }, {});
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
    });

    it('sends the request when the estimate throws, and notes it in the debug log', async () => {
      const logs = freshLogs();
      const g = await start('enforce', logs);
      vi.mocked(evaluateContextGuard).mockImplementationOnce(() => { throw new Error('estimate failed'); });
      const reply = await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(reply.text).toContain('message_stop');
      expect(upstream.received).toHaveLength(1);
      expect(readLog(logs.debugLogPath)).toContain('context guard: could not measure a request for');
      expect(readLog(logs.debugLogPath)).toContain('estimate failed');
    });

    it('sends the request when the window lookup throws (a malformed OpenCode cache)', async () => {
      const g = await start('enforce');
      breakOpenCodeCache();
      const reply = await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
    });

    it('notes a refusal in the debug log, and refuses with a logs directory that cannot be written', async () => {
      const logs = freshLogs();
      const g = await start('enforce', logs);
      expect((await g.send({ ...OVER_T, stream: true }, CLAUDE_CODE)).status).toBe(400);
      expect(readLog(logs.debugLogPath)).toMatch(/context guard: refused a request for \S+: estimate \d+ >= threshold 100000/);
      await g.close();
      gateway = await startTranslatedGateway(kind, upstream, refreshToken, WINDOW, brokenLogs());
      expect((await gateway.send({ ...OVER_T, stream: true }, CLAUDE_CODE)).status).toBe(400);
      expect(upstream.received).toHaveLength(0);
    });
  });
});

describe('enforce with --trace and a model that is not a string', () => {
  // The endpoint gateway falls back to its default route for a non-string model, so the guard sees
  // this request; `String()` of this value throws, and the debug log must not.
  afterEach(() => { delete process.env[CONTEXT_GUARD_ENV]; });

  it('refuses it and logs the refusal, with nothing escaping into the server', async () => {
    process.env[CONTEXT_GUARD_ENV] = 'enforce';
    const upstream = await startScriptedOpenAiUpstream();
    const logs = freshLogs();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    const g = await startTranslatedGateway('endpoint', upstream, async () => 'provider-key', WINDOW, logs);
    try {
      const reply = await g.send({ ...OVER_T, model: { toString: null }, stream: true }, CLAUDE_CODE);
      expect(reply.status).toBe(400);
      expect(reply.text).toContain('prompt is too long');
      expect(upstream.received).toHaveLength(0);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
      expect(readLog(logs.debugLogPath)).toContain('context guard: refused a request for clodex:test:translated-model');
    } finally {
      process.off('unhandledRejection', onRejection);
      await g.close();
      await upstream.close();
    }
  });
});
