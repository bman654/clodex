import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';

// A plan error OpenAI documents as final must reach Claude Code once, as a response it will
// not resend, with OpenAI's text. Only the WebSocket is fake: the provider factory, the AI
// SDK (and its retry), the WebSocket transport and the three gateways all run. Each fake
// socket replays a frame sequence captured live on 2026-11-30.

type Script = (socket: FakeWebSocket) => void;
interface UpgradeRefusal {
  status: number;
  body: string;
  headers?: Record<string, string>;
  /** Leave the body open after writing it, as a stalled server would. */
  stall?: boolean;
}
const state = vi.hoisted(() => ({
  sockets: [] as FakeWebSocket[],
  script: undefined as Script | undefined,
  /** Answer the upgrade itself with an HTTP status instead of opening. */
  upgrade: undefined as UpgradeRefusal | undefined,
}));

class FakeWebSocket extends EventEmitter {
  url: string;
  creates = 0;
  close = vi.fn();
  terminate = vi.fn();
  send = vi.fn((data: string) => {
    if ((JSON.parse(data) as { type?: string }).type !== 'response.create') return;
    this.creates += 1;
    setImmediate(() => state.script?.(this));
  });
  constructor(url: string) {
    super();
    this.url = url;
    state.sockets.push(this);
    setImmediate(() => {
      const refusal = state.upgrade;
      if (!refusal) {
        this.emit('open');
        return;
      }
      const response = Object.assign(new PassThrough(), { statusCode: refusal.status, headers: refusal.headers ?? {} });
      if (refusal.stall) response.write(refusal.body);
      else response.end(refusal.body);
      this.emit('unexpected-response', {}, response);
    });
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

function jwt(claims: Record<string, unknown>): string {
  return `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
}
const SIWC_TOKEN = jwt({ client_id: 'oaiapp_issued_1', sub: 'user-1', aud: 'https://api.openai.com/v1' });

vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredential: vi.fn(async () => SIWC_TOKEN),
}));

import { singleModelSdkRoute } from '../src/catalog.js';
import { getAppHome, getWebToolsPath } from '../src/paths.js';
import { getProxyDebugLogPath } from '../src/trace-log.js';
import { readWebFetchRules } from '../src/web-tools.js';
import { startProxyCatalog } from '../src/proxy.js';
import { startServer } from '../src/server/router.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { localProvidersToServerModels } from '../src/provider-catalog.js';
import { materializeRegistry } from '../src/registry/materialize.js';
import { buildHttpProxyRoutes } from '../src/http-proxy/routes.js';
import { buildConfiguredHttpProxyOptions } from '../src/http-proxy/index.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { resetResponsesWebSocketConnectionsForTests } from '../src/oauth/responses-websocket.js';
import { CHATGPT_PLAN_ERROR_HINT, boundedChatGptPlanErrorMessage, chatGptPlanTerminalCode } from '../src/chatgpt-plan-errors.js';
import type { LocalProvider } from '../src/types.js';
import type { RegistryProvider } from '../src/registry/types.js';

const USAGE_LIMIT_MESSAGE = 'The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user '
  + 'to try again after their usage limit resets or use an API key instead.';
const CLAUDE_CODE_UA = 'claude-cli/2.1.325 (external, cli)';

function emit(socket: FakeWebSocket, events: unknown[]): void {
  for (const event of events) socket.emit('message', Buffer.from(JSON.stringify(event)));
}

/** The live sequence: created, in_progress, metadata, error, failed — no status anywhere. */
function planFailure(code: string, message: string, extra: Record<string, unknown> = {}): Script {
  return socket => emit(socket, [
    { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', status: 'in_progress' } },
    { type: 'response.in_progress', sequence_number: 1, response: { id: 'resp_1', status: 'in_progress' } },
    { type: 'response.metadata', sequence_number: 2, metadata: {} },
    { type: 'error', sequence_number: 3, ...extra, error: { type: 'invalid_request_error', param: null, code, message } },
    { type: 'response.failed', sequence_number: 4, response: { id: 'resp_1', status: 'failed', error: { code, message } } },
  ]);
}

/** Text first, then the same failure: the stream is committed, so it ends as an SSE error event. */
function planFailureAfterOutput(code: string, message: string): Script {
  return socket => emit(socket, [
    { type: 'response.created', sequence_number: 0, response: { id: 'resp_2', status: 'in_progress' } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_2', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', sequence_number: 2, item_id: 'msg_2', output_index: 0, content_index: 0, delta: 'partial' },
    { type: 'error', sequence_number: 3, error: { type: 'invalid_request_error', param: null, code, message } },
  ]);
}

const attempts = () => state.sockets.reduce((sum, socket) => sum + socket.creates, 0);

const model = {
  id: 'gpt-6-sol', upstreamModelId: 'gpt-6-sol', name: 'GPT-6 Sol', family: 'gpt', brand: 'OpenAI',
  modelFormat: 'openai' as const, npm: '@ai-sdk/openai', contextWindow: 272_000, reasoning: true,
};
const siwcProvider: LocalProvider = {
  id: 'chatgpt', name: 'ChatGPT', apiKey: SIWC_TOKEN, authType: 'oauth',
  authRef: 'keyring:oauth:provider:chatgpt', chatGptBackend: 'siwc', models: [model],
};

interface Reply { status: number; headers: Record<string, string | undefined>; body: string }

function request(port: number, path: string, headers: Record<string, string>, stream: boolean, page = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const content = page ? [{ type: 'text', text: 'Web page content:\n---\nPage-marker\n---\nQuestion-marker' }] : 'hi';
    const body = JSON.stringify({ model: 'gpt-6-sol', max_tokens: 64, stream, tools: page ? [] : undefined, messages: [{ role: 'user', content }] });
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'user-agent': CLAUDE_CODE_UA, ...headers,
      },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode!,
        headers: { 'x-should-retry': res.headers['x-should-retry'] as string | undefined, 'retry-after': res.headers['retry-after'] as string | undefined },
        body: text,
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

type Gateway = (stream: boolean) => Promise<Reply>;

function dechunk(head: string, payload: string): string {
  if (!/transfer-encoding: chunked/i.test(head)) return payload;
  let decoded = '';
  for (;;) {
    const lineEnd = payload.indexOf('\r\n');
    const size = parseInt(payload.slice(0, lineEnd), 16);
    if (!size) return decoded;
    decoded += payload.slice(lineEnd + 2, lineEnd + 2 + size);
    payload = payload.slice(lineEnd + 2 + size + 2);
  }
}

const launchGateway: Gateway = async stream => {
  const route = singleModelSdkRoute(siwcProvider, model, SIWC_TOKEN);
  const handle = await startProxyCatalog([route], route.aliasId);
  try {
    return await request(handle.port, '/v1/messages', { 'x-api-key': handle.token }, stream);
  } finally {
    handle.close();
  }
};

const serverGateway: Gateway = async stream => {
  const handle = await startServer({
    host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
    catalog: createGatewayModelCatalog(localProvidersToServerModels([siwcProvider]), {}, []),
  });
  try {
    return await request(handle.port, '/anthropic/v1/messages', {}, stream);
  } finally {
    await handle.close();
  }
};

/** Proxy mode: Claude Code's CONNECT + TLS to api.anthropic.com, through the real MITM. */
const mitmGateway: Gateway = async stream => {
  const record: RegistryProvider = {
    id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT', enabled: true,
    authRef: 'keyring:oauth:provider:chatgpt', authType: 'oauth',
    api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' },
    modelsCache: { fetchedAt: new Date().toISOString(), models: [{ ...model, modelFormat: 'openai' }] },
    addedAt: new Date().toISOString(),
  };
  const providers = materializeRegistry({ schemaVersion: 1, providers: [record] }, () => SIWC_TOKEN);
  const favorites = [{ providerId: 'chatgpt', modelId: 'gpt-6-sol' }];
  const loaded = { ...buildHttpProxyRoutes(providers, favorites, []), favoriteCount: 1 };
  const proxy = await startHttpProxy(buildConfiguredHttpProxyOptions(loaded, 0));
  try {
    const socket = net.connect(proxy.port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
    let head = Buffer.alloc(0);
    while (!head.includes(Buffer.from('\r\n\r\n'))) head = Buffer.concat([head, (await once(socket, 'data') as [Buffer])[0]]);
    const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
    await once(secure, 'secureConnect');
    const body = JSON.stringify({ model: 'clodex:chatgpt:gpt-6-sol', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] });
    secure.write(
      'POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Type: application/json\r\n'
      + `User-Agent: ${CLAUDE_CODE_UA}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    let text = '';
    secure.on('data', chunk => {
      text += chunk;
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = /content-length: (\d+)/i.exec(text.slice(0, end));
      const complete = length
        ? Buffer.byteLength(text.slice(end + 4)) >= Number(length[1])
        : text.endsWith('\r\n0\r\n\r\n');
      if (complete) secure.destroy();
    });
    await once(secure, 'close');
    const split = text.indexOf('\r\n\r\n');
    const rawHead = text.slice(0, split);
    const header = (name: string) => new RegExp(`^${name}: (.*)$`, 'im').exec(rawHead)?.[1]?.trim();
    return {
      status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]),
      headers: { 'x-should-retry': header('x-should-retry'), 'retry-after': header('retry-after') },
      body: dechunk(rawHead, text.slice(split + 4)),
    };
  } finally {
    await proxy.close();
  }
};

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-plan-errors-'));
  vi.stubEnv('CLODEX_HOME', home);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  resetResponsesWebSocketConnectionsForTests();
  state.sockets.length = 0;
  // One SDK retry is allowed, so a retryable failure shows up as a second attempt.
  vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', '1');
});
afterEach(() => {
  state.script = undefined;
  state.upgrade = undefined;
});

const gateways: Array<[string, Gateway]> = [
  ['the per-launch endpoint gateway', launchGateway],
  ['proxy mode through the MITM', mitmGateway],
  ['the clodex server', serverGateway],
];

describe('a usage-limit failure before any output (live frame sequence)', () => {
  it.each(gateways.flatMap(([label, gateway]) => [true, false].map(stream => [label, stream, gateway] as const)))(
    'is sent upstream once and answered 429 with x-should-retry: false (%s, stream %s)',
    async (_label, stream, gateway) => {
      state.script = planFailure('subscription_sharing_usage_limit_exceeded', USAGE_LIMIT_MESSAGE);
      const reply = await gateway(stream);
      expect(attempts()).toBe(1);
      expect(reply.status).toBe(429);
      expect(reply.headers['x-should-retry']).toBe('false');
      expect(reply.headers['retry-after']).toBeUndefined();
      const message = JSON.parse(reply.body).error.message as string;
      expect(message).toContain(USAGE_LIMIT_MESSAGE);
      expect(message).toContain('https://chatgpt.com/settings/usage');
      expect(message).toContain('clodex is still enabled in ChatGPT\'s settings');
    },
  );
});

it.each([
  [false, false], [false, true], [true, false], [true, true],
])('keeps the plan hint and only replaces assigned page errors (fallback: %s, after output: %s)', async (fallback, partial) => {
  const dest = { providerId: siwcProvider.id, modelId: model.id };
  const route = { ...singleModelSdkRoute(siwcProvider, model, SIWC_TOKEN), catalogModelId: model.id };
  mkdirSync(getAppHome(), { recursive: true });
  writeFileSync(getWebToolsPath(), JSON.stringify({
    rules: [{ source: dest, webFetch: dest }], unknownSource: fallback ? { webFetch: dest } : undefined,
  }));
  const handle = await startProxyCatalog([route], route.aliasId, true, undefined, undefined, undefined, undefined, {
    webFetch: readWebFetchRules(),
  });
  try {
    state.script = (partial ? planFailureAfterOutput : planFailure)(
      'subscription_sharing_usage_limit_exceeded', 'Page-marker Question-marker secret-marker',
    );
    const reply = await request(handle.port, '/v1/messages', { 'x-api-key': handle.token }, partial, true);
    expect(attempts()).toBe(1);
    expect(reply.status).toBe(partial ? 200 : 429);
    if (partial) expect(reply.body).toContain('event: error');
    else expect(reply.headers['x-should-retry']).toBe('false');
    expect(readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    if (fallback) {
      expect(reply.body).not.toMatch(/Page-marker|Question-marker|secret-marker/);
      expect(reply.body).toContain(`${dest.providerId}:${dest.modelId}`);
      expect(reply.body).toMatch(/usage limit/i);
    } else expect(reply.body).toContain('Page-marker Question-marker secret-marker');
    expect(reply.body).toContain(CHATGPT_PLAN_ERROR_HINT);
  } finally {
    handle.close();
    rmSync(getWebToolsPath());
  }
});

describe('other documented final plan errors', () => {
  it.each([
    ['subscription_sharing_user_not_eligible', 403],
    ['subscription_sharing_route_not_supported', 403],
    ['subscription_sharing_unsupported_capability', 400],
    ['chatpass_v2_scope_not_authorized', 403],
    ['chatpass_v2_invalid_authorization_context', 403],
  ])('%s keeps its status, is not resent, and says not to retry', async (code, status) => {
    state.script = planFailure(code, `Refused: ${code}.`);
    const reply = await launchGateway(true);
    expect(attempts()).toBe(1);
    expect(reply.status).toBe(status);
    expect(reply.headers['x-should-retry']).toBe('false');
    expect(JSON.parse(reply.body).error.message).toContain(`Refused: ${code}.`);
  });

  // 401 would otherwise trigger clodex's refresh-and-resend for an expired token.
  it.each([
    ['the per-launch endpoint gateway', launchGateway],
    ['the clodex server', serverGateway],
  ])('does not refresh and resend on subscription_sharing_invalid_user (%s)', async (_label, gateway) => {
    const { resolveProviderCredential } = await import('../src/env.js');
    state.script = planFailure('subscription_sharing_invalid_user', 'Invalid user.');
    vi.mocked(resolveProviderCredential).mockClear();
    const reply = await gateway(true);
    expect(attempts()).toBe(1);
    expect(reply.status).toBe(401);
    expect(reply.headers['x-should-retry']).toBe('false');
    // Only the pre-dispatch read: no rejected-token refresh.
    expect(vi.mocked(resolveProviderCredential).mock.calls.every(call => call.length < 4)).toBe(true);
  });

  it('handles an error frame that carries an HTTP status the same way', async () => {
    state.script = planFailure('subscription_sharing_usage_limit_exceeded', USAGE_LIMIT_MESSAGE, { status: 429 });
    const reply = await serverGateway(true);
    expect(attempts()).toBe(1);
    expect(reply.status).toBe(429);
    expect(reply.headers['x-should-retry']).toBe('false');
    expect(JSON.parse(reply.body).error.message).toContain(USAGE_LIMIT_MESSAGE);
  });

  it.each(gateways)('ends a committed stream with OpenAI\'s text and the hint, once (%s)', async (_label, gateway) => {
    state.script = planFailureAfterOutput('subscription_sharing_usage_limit_exceeded', USAGE_LIMIT_MESSAGE);
    const reply = await gateway(true);
    expect(attempts()).toBe(1);
    expect(reply.body).toContain('event: error');
    expect(reply.body).toContain('usage limit');
    expect(reply.body).toContain(CHATGPT_PLAN_ERROR_HINT.slice(0, 40));
  });
});

describe('retryable failures are unchanged', () => {
  it('still resends subscription_sharing_usage_unavailable and lets the client retry its 503', async () => {
    state.script = planFailure('subscription_sharing_usage_unavailable', 'Usage is temporarily unavailable.');
    const reply = await launchGateway(true);
    expect(attempts()).toBe(2);
    expect(reply.status).toBe(503);
    expect(reply.headers['x-should-retry']).toBeUndefined();
    expect(JSON.parse(reply.body).error.message).not.toContain(CHATGPT_PLAN_ERROR_HINT);
  }, 15_000);

  it('does not treat the Codex sign-in\'s usage_limit_reached as final', () => {
    expect(chatGptPlanTerminalCode({ type: 'error', error: { code: 'usage_limit_reached', message: 'x' } })).toBeUndefined();
  });
});

describe('OpenAI\'s message is shown, made safe', () => {
  it('keeps the first line, drops control characters and bounds the length', () => {
    expect(boundedChatGptPlanErrorMessage('Limit\u001b[31m reached.\nsecond line')).toBe('Limit[31m reached.');
    const long = boundedChatGptPlanErrorMessage('x'.repeat(1000))!;
    expect([...long]).toHaveLength(300);
    expect(long.endsWith('…')).toBe(true);
    expect(boundedChatGptPlanErrorMessage('   ')).toBeUndefined();
  });

  it.each([
    ['bidi overrides', '\u202eLimit\u202c reached.'],
    ['bidi isolates', '\u2066Limit\u2069 reached.'],
    ['a line separator', 'Limit\u2028 reached.'],
    ['a paragraph separator', 'Limit\u2029 reached.'],
  ])('drops %s', (_label, text) => {
    expect(boundedChatGptPlanErrorMessage(text)).toBe('Limit reached.');
  });

  it('reaches the client without the control characters', async () => {
    state.script = planFailure('subscription_sharing_usage_limit_exceeded', 'Usage limit\u0007 reached.');
    const reply = await launchGateway(false);
    expect(JSON.parse(reply.body).error.message).toContain('Usage limit reached.');
  });
});

describe('a final plan error on the WebSocket upgrade itself', () => {
  const connections = () => state.sockets.length;
  const refusalBody = (code: string, message: string) => JSON.stringify({
    error: { message, type: 'invalid_request_error', param: null, code },
  });

  it.each([
    ['subscription_sharing_user_not_eligible', 403],
    ['subscription_sharing_usage_limit_exceeded', 429],
  ])('%s on an HTTP %s upgrade is tried once and not retried by the client', async (code, status) => {
    state.upgrade = { status, body: refusalBody(code, `Refused: ${code}.`), headers: { 'retry-after': '7' } };
    for (const gateway of [launchGateway, serverGateway]) {
      state.sockets.length = 0;
      resetResponsesWebSocketConnectionsForTests();
      const reply = await gateway(true);
      expect(connections()).toBe(1);
      expect(reply.status).toBe(status);
      expect(reply.headers['x-should-retry']).toBe('false');
      expect(reply.headers['retry-after']).toBeUndefined();
      const message = JSON.parse(reply.body).error.message as string;
      expect(message).toContain(`Refused: ${code}.`);
      expect(message).toContain(CHATGPT_PLAN_ERROR_HINT);
    }
  });

  // Only the first 4 KB is read. A body whose final code sits past that is not recognized,
  // which is what pins the cap: read further and the code would be found.
  it('reads no more than the first 4 KB of the body', async () => {
    const padded = JSON.stringify({ error: { message: 'x'.repeat(5_000), code: 'subscription_sharing_user_not_eligible' } });
    state.upgrade = { status: 403, body: padded };
    const reply = await launchGateway(true);
    expect(reply.status).toBe(403);
    expect(reply.headers['x-should-retry']).toBeUndefined();
    expect(JSON.parse(reply.body).error.message).toBe('WebSocket upgrade failed (HTTP 403) (HTTP 403)');
  });

  // A body that never ends is read for two seconds, not until the client gives up.
  it('stops waiting for a stalled body and uses what arrived', async () => {
    state.upgrade = { status: 403, body: refusalBody('subscription_sharing_user_not_eligible', 'Stalled.'), stall: true };
    const started = Date.now();
    const reply = await launchGateway(true);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(reply.status).toBe(403);
    expect(reply.headers['x-should-retry']).toBe('false');
    expect(JSON.parse(reply.body).error.message).toContain('Stalled.');
  }, 8_000);

  it('is not treated as the Codex edge throttle when the 403 names no final code', async () => {
    state.upgrade = { status: 403, body: '<html>Forbidden</html>' };
    const reply = await launchGateway(true);
    expect(connections()).toBe(1);
    expect(reply.status).toBe(403);
    expect(reply.headers['retry-after']).toBeUndefined();
    expect(reply.headers['x-should-retry']).toBeUndefined();
    expect(JSON.parse(reply.body).error.message).toBe('WebSocket upgrade failed (HTTP 403) (HTTP 403)');
  });

  it('still lets the AI SDK resend an upgrade 429 that names no final code', async () => {
    state.upgrade = { status: 429, body: '{"error":{"message":"slow down","code":"rate_limit_exceeded"}}' };
    const reply = await launchGateway(true);
    expect(connections()).toBe(2);
    expect(reply.status).toBe(429);
    expect(reply.headers['x-should-retry']).toBeUndefined();
  }, 15_000);

  // Control: the Codex sign-in's upgrade 403 is still its edge throttle, byte for byte.
  it('leaves the Codex sign-in\'s upgrade 403 rule unchanged', async () => {
    state.upgrade = { status: 403, body: refusalBody('subscription_sharing_user_not_eligible', 'not for Codex') };
    const codexProvider: LocalProvider = {
      ...siwcProvider, id: 'openai-oauth', name: 'OpenAI (ChatGPT)', authRef: 'keyring:oauth:provider:openai-oauth',
      chatGptBackend: 'codex', oauthAccountId: 'acct-1',
    };
    const route = singleModelSdkRoute(codexProvider, model, SIWC_TOKEN);
    const handle = await startProxyCatalog([route], route.aliasId);
    let reply: Reply;
    try {
      reply = await request(handle.port, '/v1/messages', { 'x-api-key': handle.token }, true);
    } finally {
      handle.close();
    }
    expect(state.sockets[0]!.url).toBe('wss://chatgpt.com/backend-api/codex/responses');
    expect(connections()).toBe(2);
    expect(reply.status).toBe(429);
    expect(reply.headers['retry-after']).toBe('5');
    expect(reply.headers['x-should-retry']).toBeUndefined();
    expect(JSON.parse(reply.body).error.message)
      .toBe('OpenAI edge throttled the Responses WebSocket upgrade (HTTP 403); retry after 5s (HTTP 429)');
  }, 20_000);
});
