import http from 'node:http';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claudeCodeCompactionHeaderKind,
  claudeCodeCompactionKind,
  claudeCodeRequestClass,
  type ClaudeCodeRequestClass,
} from '../src/claude-code-compact-prompt.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { translateRequest, type AnthropicRequest } from '../src/sdk-adapter.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { startServer } from '../src/server/router.js';
import { startFakeOpenAiUpstream, type FakeOpenAiUpstream } from './helpers/fake-openai-upstream.js';

// Claude Code 2.1.273+ marks each compaction request with `x-claude-code-compaction: auto |
// manual | reactive`. clodex sends a request so marked with tool calls disabled, whatever its
// text says; the text rule (tests/compaction-detector.test.ts) is the fallback without it.

const testHome = mkdtempSync(join(tmpdir(), 'clodex-compaction-header-'));
const previousHome = process.env['CLODEX_HOME'];
beforeAll(() => { process.env['CLODEX_HOME'] = testHome; });
afterAll(() => {
  if (previousHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousHome;
  rmSync(testHome, { recursive: true, force: true });
});

interface CapturedRequest {
  version: string;
  capture: string;
  /** The `x-claude-code-compaction` value the capture carried; null where the run sent none. */
  compactionHeader?: string | null;
  body: AnthropicRequest;
}
const fixtures = JSON.parse(readFileSync(
  new URL('./fixtures/claude-code-compaction-requests.json', import.meta.url),
  'utf8',
)) as { compaction: CapturedRequest[]; ordinary: CapturedRequest[] };

type Message = AnthropicRequest['messages'][number];
const tools = [
  { name: 'Bash', input_schema: { type: 'object' } },
  { name: 'Read', input_schema: { type: 'object' } },
];
const START = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.';

/** Proxy shape: `diagnostics` and a trailing `system` message, as Claude Code 2.1.286+ sends. */
function proxyShaped(messages: Message[]): AnthropicRequest {
  return {
    model: 'translated-model',
    diagnostics: { previous_message_id: 'msg_3' },
    messages: [...messages, { role: 'system', content: 'Available agent types: general-purpose.' }],
    tools,
    tool_choice: { type: 'auto' },
  };
}
function endpointShaped(messages: Message[]): AnthropicRequest {
  return { model: 'translated-model', messages, tools, tool_choice: { type: 'auto' } };
}

const captured = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;
const capturedTurn = captured.body.messages.filter(message => message.role === 'user').at(-1)!;
const capturedPrompt = (capturedTurn.content as Array<{ type: string; text?: string }>)
  .find(block => block.text?.startsWith(START))!.text!;

// Compaction turns whose text the text rule does not recognise: Claude Code has appended a
// paragraph clodex does not know, or reworded the prompt altogether.
const unrecognisedCompactions: Array<[string, Message[]]> = [
  ['an unknown paragraph after the closing line', [
    { role: 'user', content: `${capturedPrompt}\n\nFor this reply only: a paragraph from a future release.` },
  ]],
  ['an unknown block after the prompt', [
    { role: 'user', content: [
      { type: 'text', text: capturedPrompt },
      { type: 'text', text: '<system-reminder>\nsomething new\n</system-reminder>' },
    ] },
  ]],
  ['a reworded prompt', [
    { role: 'user', content: 'Summarise the conversation so far in plain text. Do not use tools.' },
  ]],
];
const ordinary: Message[] = [{ role: 'user', content: 'Run the tests and fix what fails.' }];
// A person's turn: a request for a tool, then Claude Code's compaction prompt pasted verbatim as
// the turn's last block. The text rule cannot tell it from a compaction, since it does not check
// blocks before the prompt; only Claude Code's headers can.
const pastedPrompt: Message[] = [{ role: 'user', content: [
  { type: 'text', text: 'Use Bash to count the lines in every file under src/, then explain this prompt:' },
  { type: 'text', text: capturedPrompt },
] }];
const ORDINARY_CLASSES = ['main', 'subagent', 'auxiliary', 'workflow'] as const;

function toolChoice(
  body: AnthropicRequest,
  compactionKind?: 'auto' | 'manual' | 'reactive',
  requestClass?: ClaudeCodeRequestClass,
) {
  return translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true, compactionKind, requestClass }).toolChoice;
}

describe('reading the compaction header', () => {
  it.each([
    ['auto', 'auto'],
    ['manual', 'manual'],
    ['reactive', 'reactive'],
    [' auto ', 'auto'],
  ])('accepts %j', (value, kind) => {
    expect(claudeCodeCompactionKind({ 'x-claude-code-compaction': value })).toBe(kind);
  });

  it.each([
    ['absent', {}],
    ['empty', { 'x-claude-code-compaction': '' }],
    ['an unknown value', { 'x-claude-code-compaction': 'full' }],
    ['a different case', { 'x-claude-code-compaction': 'Auto' }],
    ['repeated (node joins repeats)', { 'x-claude-code-compaction': 'auto, auto' }],
    ['an array', { 'x-claude-code-compaction': ['auto'] }],
    ['the post-compaction header', { 'x-claude-code-context-compacted': 'auto' }],
  ])('rejects %s', (_label, headers) => {
    expect(claudeCodeCompactionKind(headers as Record<string, string | string[]>)).toBeUndefined();
  });
});

describe("reading Claude Code's first-party compaction header", () => {
  // Claude Code sets x-cc-compaction-request from the same value as x-claude-code-compaction,
  // whenever the base URL is Anthropic's own, hint headers on or off.
  it.each(['auto', 'manual', 'reactive'])('accepts %j on its own', kind => {
    expect(claudeCodeCompactionKind({ 'x-cc-compaction-request': kind })).toBe(kind);
    expect(claudeCodeCompactionHeaderKind({ 'x-cc-compaction-request': kind }, 'x-cc-compaction-request')).toBe(kind);
    expect(claudeCodeCompactionHeaderKind({ 'x-cc-compaction-request': kind }, 'x-claude-code-compaction'))
      .toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['an unknown value', 'full'],
    ['a different case', 'Auto'],
    ['repeated', 'auto, auto'],
    ['an array', ['auto']],
  ])('rejects %s', (_label, value) => {
    expect(claudeCodeCompactionKind({ 'x-cc-compaction-request': value })).toBeUndefined();
  });

  it('rejects the post-compaction header', () => {
    expect(claudeCodeCompactionKind({ 'x-cc-context-compacted': 'auto' })).toBeUndefined();
  });

  it('prefers the gateway hint header when both are present', () => {
    expect(claudeCodeCompactionKind({ 'x-claude-code-compaction': 'manual', 'x-cc-compaction-request': 'auto' }))
      .toBe('manual');
    expect(claudeCodeCompactionKind({ 'x-claude-code-compaction': 'bogus', 'x-cc-compaction-request': 'auto' }))
      .toBe('auto');
  });
});

describe("reading Claude Code's request class", () => {
  it.each(['main', 'subagent', 'auxiliary', 'compaction', 'workflow', ' main '])('accepts %j', value => {
    expect(claudeCodeRequestClass({ 'x-claude-code-request-class': value })).toBe(value.trim());
  });

  it.each([
    ['absent', {}],
    ['empty', { 'x-claude-code-request-class': '' }],
    ['an unknown value', { 'x-claude-code-request-class': 'background' }],
    ['a different case', { 'x-claude-code-request-class': 'Main' }],
    ['repeated', { 'x-claude-code-request-class': 'main, main' }],
    ['an array', { 'x-claude-code-request-class': ['main'] }],
    ["Claude Code's first-party class", { 'x-claude-1p-request-class': 'main' }],
  ])('rejects %s', (_label, headers) => {
    expect(claudeCodeRequestClass(headers as Record<string, string | string[]>)).toBeUndefined();
  });
});

describe('the header on captured compaction requests', () => {
  const marked = fixtures.compaction.filter(fixture => fixture.compactionHeader !== null);
  it('was captured with every value Claude Code sends', () => {
    expect([...new Set(marked.map(fixture => fixture.compactionHeader))].sort()).toEqual(['auto', 'manual', 'reactive']);
  });
  it.each(marked.map(fixture => ({ label: `${fixture.capture}: ${fixture.compactionHeader}`, fixture })))(
    'is read from $label',
    ({ fixture }) => {
      expect(claudeCodeCompactionKind({ 'x-claude-code-compaction': fixture.compactionHeader! }))
        .toBe(fixture.compactionHeader);
    },
  );
});

describe('a request the header marks as a compaction', () => {
  // The endpoint shape keeps the original, looser text rule, which already matches a prompt that
  // opens with START and holds END anywhere, so only the reworded prompt escapes it there.
  it.each([
    ...unrecognisedCompactions.map(([name, messages]) => ({ label: `${name}, proxy shape`, body: proxyShaped(messages) })),
    { label: 'a reworded prompt, endpoint shape', body: endpointShaped(unrecognisedCompactions[2][1]) },
  ])('is sent with tool calls disabled: $label', ({ body }) => {
    expect(toolChoice(body)).toBe('auto');
    for (const kind of ['auto', 'manual', 'reactive'] as const) expect(toolChoice(body, kind)).toBe('none');
  });

  it('is sent with tool calls disabled whatever the turn holds', () => {
    expect(toolChoice(proxyShaped(ordinary), 'auto')).toBe('none');
    expect(toolChoice(endpointShaped(ordinary), 'reactive')).toBe('none');
  });

  it('is sent with tool calls disabled when only the request class says compaction', () => {
    for (const [, messages] of unrecognisedCompactions) {
      expect(toolChoice(proxyShaped(messages), undefined, 'compaction')).toBe('none');
    }
    expect(toolChoice(endpointShaped(ordinary), undefined, 'compaction')).toBe('none');
  });

  it('keeps every tool definition', () => {
    const params = translateRequest(proxyShaped(ordinary), '@ai-sdk/openai', { compactionKind: 'auto' });
    expect(Object.keys(params.tools ?? {})).toEqual(['Bash', 'Read']);
  });
});

describe('an ordinary request without the header', () => {
  it.each([
    ['proxy shape', proxyShaped(ordinary)],
    ['endpoint shape', endpointShaped(ordinary)],
  ])('keeps its tools (%s)', (_label, body) => {
    expect(toolChoice(body)).toBe('auto');
  });
});

describe('a turn that pastes the compaction prompt after asking for a tool', () => {
  it('keeps its tools when Claude Code sent hint headers but no compaction header', () => {
    for (const requestClass of ORDINARY_CLASSES) {
      expect(toolChoice(proxyShaped(pastedPrompt), undefined, requestClass)).toBe('auto');
      expect(toolChoice(endpointShaped(pastedPrompt), undefined, requestClass)).toBe('auto');
    }
  });

  it('falls back to the text rule without any hint header, which takes it for a compaction', () => {
    expect(toolChoice(proxyShaped(pastedPrompt))).toBe('none');
    expect(toolChoice(endpointShaped(pastedPrompt))).toBe('none');
  });
});

describe('a captured compaction request with its hint headers', () => {
  it.each(fixtures.compaction.filter(fixture => fixture.compactionHeader !== null).map(fixture => ({
    label: fixture.capture,
    fixture,
  })))('is sent with tool calls disabled: $label', ({ fixture }) => {
    const kind = fixture.compactionHeader as 'auto' | 'manual' | 'reactive';
    expect(toolChoice(fixture.body, kind, 'compaction')).toBe('none');
    expect(toolChoice(proxyShaped(fixture.body.messages), kind, 'compaction')).toBe('none');
  });
});

// Through each gateway that serves translated routes, with the request built the way Claude Code
// builds it and the provider's view read from a fake upstream.
const route = (upstream: FakeOpenAiUpstream): ProxyRoute => ({
  aliasId: 'clodex:test:translated-model',
  realModelId: 'translated-model',
  displayName: 'Translated Model',
  upstreamUrl: '',
  apiKey: 'provider-key',
  modelFormat: 'openai',
  npm: '@ai-sdk/openai-compatible',
  baseURL: upstream.baseURL,
  providerId: 'test-provider',
});

function post(port: number, path: string, payload: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode ?? 0));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

/** One request through proxy mode's MITM of api.anthropic.com, as a proxied Claude Code sends it. */
async function postThroughMitm(proxyPort: number, payload: string, headers: Record<string, string>) {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let head = Buffer.alloc(0);
  while (!head.includes('\r\n\r\n')) head = Buffer.concat([head, (await once(socket, 'data'))[0] as Buffer]);
  expect(head.toString()).toContain('200 Connection Established');
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
  await once(secure, 'secureConnect');
  // The MITM holds the socket open for a while after `Connection: close`, so stop reading once
  // the response is whole rather than waiting for the close.
  let response = '';
  const whole = new Promise<void>((resolve, reject) => {
    secure.on('error', reject);
    secure.on('close', () => resolve());
    secure.on('data', chunk => {
      response += chunk.toString();
      const headEnd = response.indexOf('\r\n\r\n');
      if (headEnd === -1) return;
      const length = /\r\ncontent-length: (\d+)/i.exec(response.slice(0, headEnd))?.[1];
      const body = response.slice(headEnd + 4);
      if (length !== undefined ? Buffer.byteLength(body) >= Number(length) : body.endsWith('0\r\n\r\n')) resolve();
    });
  });
  secure.write([
    'POST /v1/messages HTTP/1.1',
    'Host: api.anthropic.com',
    'Authorization: Bearer subscription-oauth-token',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ].join('\r\n') + payload);
  await whole;
  secure.destroy();
  return Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] ?? 0);
}

type Send = (upstream: FakeOpenAiUpstream, body: AnthropicRequest, headers: Record<string, string>)
  => Promise<number>;
const gateways: Array<[string, Send]> = [
  ['proxy mode (MITM, then the gateway)', async (upstream, body, headers) => {
    const proxy = await startHttpProxy({ routes: [route(upstream)] });
    try {
      const payload = JSON.stringify({ ...body, model: 'clodex:test:translated-model', max_tokens: 100 });
      return await postThroughMitm(proxy.port, payload, headers);
    } finally {
      await proxy.close();
    }
  }],
  ['the clodex claude endpoint gateway', async (upstream, body, headers) => {
    const handle = await startProxyCatalog([route(upstream)], 'clodex:test:translated-model');
    try {
      const payload = JSON.stringify({ ...body, model: 'clodex:test:translated-model', max_tokens: 100 });
      return await post(handle.port, '/v1/messages', payload, { Authorization: `Bearer ${handle.token}`, ...headers });
    } finally {
      handle.close();
    }
  }],
  ['the clodex server endpoint gateway', async (upstream, body, headers) => {
    const server = await startServer({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'provider-key',
      serverPassword: null,
      catalog: createGatewayModelCatalog([{
        id: 'translated-model',
        name: 'Translated Model',
        isFree: false,
        brand: 'Other',
        providerId: 'test-provider',
        sourceBackend: 'test-provider',
        modelFormat: 'openai',
        npm: '@ai-sdk/openai-compatible',
        apiBaseUrl: upstream.baseURL,
      }]),
    });
    try {
      const payload = JSON.stringify({ ...body, model: 'translated-model', max_tokens: 100 });
      return await post(server.port, '/anthropic/v1/messages', payload, headers);
    } finally {
      await new Promise<void>(resolve => server.server.close(() => resolve()));
    }
  }],
];

describe.each(gateways)('through %s', (_name, send) => {
  async function upstreamToolChoice(body: AnthropicRequest, headers: Record<string, string>) {
    const upstream = await startFakeOpenAiUpstream();
    try {
      expect(await send(upstream, body, headers)).toBe(200);
      expect(upstream.received).toHaveLength(1);
      expect((upstream.received[0].tools as unknown[]).length).toBe(tools.length);
      return upstream.received[0].tool_choice;
    } finally {
      await upstream.close();
    }
  }

  // The text rule cannot see either of these as a compaction, so only the header can.
  const reworded = unrecognisedCompactions[2][1];
  it.each([
    ['ordinary text, proxy shape', proxyShaped(ordinary)],
    ['a reworded compaction prompt, proxy shape', proxyShaped(reworded)],
    ['a reworded compaction prompt, endpoint shape', endpointShaped(reworded)],
  ])('disables tool calls only when the header is set: %s', async (_label, body) => {
    expect(await upstreamToolChoice(body, { 'x-claude-code-compaction': 'auto' })).toBe('none');
    expect(await upstreamToolChoice(body, {})).toBe('auto');
    expect(await upstreamToolChoice(body, { 'x-claude-code-compaction': 'bogus' })).toBe('auto');
    expect(await upstreamToolChoice(body, { 'x-cc-compaction-request': 'auto' })).toBe('none');
    expect(await upstreamToolChoice(body, { 'x-cc-compaction-request': 'bogus' })).toBe('auto');
    expect(await upstreamToolChoice(body, { 'x-claude-code-request-class': 'compaction' })).toBe('none');
  });

  it('keeps tools for a pasted prompt only when hint headers say it is not a compaction', async () => {
    const body = proxyShaped(pastedPrompt);
    expect(await upstreamToolChoice(body, { 'x-claude-code-request-class': 'main' })).toBe('auto');
    expect(await upstreamToolChoice(body, {})).toBe('none');
    expect(await upstreamToolChoice(body, { 'x-claude-code-request-class': 'bogus' })).toBe('none');
    expect(await upstreamToolChoice(body, {
      'x-claude-code-request-class': 'compaction',
      'x-claude-code-compaction': 'auto',
    })).toBe('none');
  });
});

describe('the MITM hop to the gateway', () => {
  // The gateway re-reads the values, so this pins the hop on its own: it passes exactly Claude
  // Code's compaction headers and request class, and only values Claude Code sends.
  const HOP_HEADERS = ['x-claude-code-compaction', 'x-cc-compaction-request', 'x-claude-code-request-class'];
  async function headersSeenByGateway(headers: Record<string, string>): Promise<Record<string, unknown>> {
    let seen: Record<string, unknown> | null = null;
    const gateway = http.createServer((req, res) => {
      seen = Object.fromEntries(HOP_HEADERS.filter(name => req.headers[name] !== undefined)
        .map(name => [name, req.headers[name]]));
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end('{}');
      });
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', () => resolve()));
    const port = (gateway.address() as net.AddressInfo).port;
    const upstream = await startFakeOpenAiUpstream();
    const proxy = await startHttpProxy({
      routes: [route(upstream)],
      adapterHandle: { port, token: 'adapter-token', close: () => {} },
    });
    try {
      const payload = JSON.stringify({ ...proxyShaped(ordinary), model: 'clodex:test:translated-model' });
      expect(await postThroughMitm(proxy.port, payload, headers)).toBe(200);
      expect(seen).not.toBeNull();
      return seen!;
    } finally {
      await proxy.close();
      await upstream.close();
      gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
    }
  }

  describe.each(['x-claude-code-compaction', 'x-cc-compaction-request'])('%s', name => {
    it.each([
      ['auto', 'auto'],
      ['reactive', 'reactive'],
      [' manual ', 'manual'],
      ['bogus', undefined],
      ['Auto', undefined],
    ])('passes %j as %j', async (value, expected) => {
      expect(await headersSeenByGateway({ [name]: value }))
        .toStrictEqual(expected === undefined ? {} : { [name]: expected });
    });
  });

  it.each([
    ['main', 'main'],
    [' compaction ', 'compaction'],
    ['subagent', 'subagent'],
    ['bogus', undefined],
    ['Main', undefined],
  ])('passes the request class %j as %j', async (value, expected) => {
    expect(await headersSeenByGateway({ 'x-claude-code-request-class': value }))
      .toStrictEqual(expected === undefined ? {} : { 'x-claude-code-request-class': expected });
  });

  it('passes all three together, each as sent', async () => {
    expect(await headersSeenByGateway({
      'x-claude-code-compaction': 'auto',
      'x-cc-compaction-request': 'auto',
      'x-claude-code-request-class': 'compaction',
    })).toStrictEqual({
      'x-claude-code-compaction': 'auto',
      'x-cc-compaction-request': 'auto',
      'x-claude-code-request-class': 'compaction',
    });
  });

  it('adds nothing when the client sent none', async () => {
    expect(await headersSeenByGateway({})).toStrictEqual({});
  });
});
