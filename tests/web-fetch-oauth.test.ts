import { select } from '@clack/prompts';
import { EventEmitter, once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { savePreferences } from '../src/config.js';
import * as env from '../src/env.js';
import * as proxy from '../src/http-proxy/server.js';
import * as http from '../src/http-utils.js';
import { launchClaude } from '../src/launch.js';
import { refreshStoredOAuthCredential } from '../src/oauth/refresh.js';
import { OAuthEndpointError } from '../src/oauth/refresh-http.js';
import { resetResponsesWebSocketConnectionsForTests } from '../src/oauth/responses-websocket.js';
import { getWebToolsPath } from '../src/paths.js';
import * as gateway from '../src/proxy.js';
import { getProxyDebugLogPath } from '../src/trace-log.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import * as router from '../src/server/router.js';
import { postThroughMitm } from './helpers/translated-gateways.js';
import { startWebFetchCommand, stopWebFetchRun, trackWebFetchStart, withWebFetchGateway } from './helpers/web-fetch-launch.js';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('@clack/prompts', async original => ({
  ...await original<typeof import('@clack/prompts')>(), select: vi.fn(),
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(), findClaudeBinary: () => '/fake/claude', launchClaude: vi.fn(),
}));
vi.mock('../src/patcher.js', async original => ({ ...await original<typeof import('../src/patcher.js')>(), runLaunchPatchCheck: vi.fn() }));
vi.mock('../src/registry/models-dev.js', async original => ({
  ...await original<typeof import('../src/registry/models-dev.js')>(), refreshModelsDevCacheAsync: vi.fn(),
}));

const token = `e30.${Buffer.from(JSON.stringify({ client_id: 'oaiapp_test', sub: 'user-1' })).toString('base64url')}`;
const fresh = `${token}.fresh`;
const expired = `${token}.expired`;
const offline = `${token}.offline`;
const denied = `${token}.denied`;
const streamErrors = new Map([
  [`Bearer ${denied}`, '403'], [`Bearer ${token}.payment`, '402'], [`Bearer ${token}.missing`, '404'],
]);
const attempts: { url: string; authorization: string | null; model: string; input: unknown[] }[] = [];
class FakeWebSocket extends EventEmitter {
  close = vi.fn();
  terminate = vi.fn();
  constructor(readonly url: string, readonly options: { headers: Record<string, string> }) {
    super();
    setImmediate(() => this.emit('open'));
  }
  send(data: string) {
    const authorization = new Headers(this.options.headers).get('authorization');
    attempts.push({ ...JSON.parse(data), url: this.url, authorization });
    const id = `resp_${attempts.length}`;
    const emit = (event: object) => this.emit('message', Buffer.from(JSON.stringify(event)));
    setImmediate(() => {
      if (authorization === `Bearer ${offline}`) {
        this.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
        return;
      }
      if (authorization === `Bearer ${expired}`) {
        emit({ type: 'response.failed', response: { id, status: 'failed', error: { type: 'authentication_error', message: 'expired' } } });
        return;
      }
      const item = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [] };
      emit({ type: 'response.output_item.added', output_index: 0, item });
      emit({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'read-ok' });
      const code = streamErrors.get(authorization ?? '');
      if (code) {
        emit({ type: 'error', sequence_number: 3, error: { type: code === '403' ? 'permission_error' : 'api_error',
          code, message: 'secret-marker', param: null } });
        return;
      }
      emit({ type: 'response.output_item.done', output_index: 0, item: { ...item, content: [{ type: 'output_text', text: 'read-ok' }] } });
      emit({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1 } } });
    });
  }
}
vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

const chat = { providerId: 'chatgpt', modelId: 'gpt-6-sol' };
const codex = { providerId: 'openai-oauth', modelId: 'gpt-5.4' };
const local = (modelId: string) => ({ providerId: 'custom-local', modelId });
const models = ['initiator', 'reader-x', 'reader-y', 'fallback', 'ordinary'];
const headers = { 'user-agent': 'claude-cli/2', 'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111' };
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
const turn = (model: string) => ({ model: `wf-${model}`, messages: [user('read')], tools: [{ name: 'WebFetch', input_schema: { type: 'object' } }] });
const text = 'Web page content:\n---\nPage-marker\n---\nUser request:\nQuestion-marker';
const page = { model: 'wf-ordinary', messages: [user(text)], tools: [] };
const deliveries: { model: string; messages: unknown[] }[] = [];
const upstream = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { model, messages } = JSON.parse(raw);
  deliveries.push({ model, messages });
  const call = { id: 'fetch-a', type: 'function', function: { name: 'WebFetch', arguments: '{}' } };
  const message = model === 'initiator' ? { content: null, tool_calls: [call] } : { content: model };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'chat', model, created: 1, object: 'chat.completion', choices: [{ index: 0,
    message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
});

let port: number | undefined;
let debugLogPath: string | undefined;
let requests: AbortController;
const starts: Promise<unknown>[] = [];

beforeAll(async () => {
  const track: typeof trackWebFetchStart = start => {
    const pending = trackWebFetchStart(start);
    starts.push(pending);
    return pending;
  };
  const catalog = gateway.startProxyCatalog;
  vi.spyOn(gateway, 'startProxyCatalog').mockImplementation((...args) => track(() => catalog(...args)));
  const start = proxy.startHttpProxy;
  vi.spyOn(proxy, 'startHttpProxy').mockImplementation(async options => {
    const handle = await track(() => start({ ...options, port: 0 }));
    port = handle.port;
    debugLogPath = options.debugLogPath;
    return handle;
  });
  const serve = router.startServer;
  vi.spyOn(router, 'startServer').mockImplementation(async options => {
    const handle = await track(() => serve({ ...options, port: 0 }));
    port = handle.port;
    return handle;
  });
  vi.spyOn(env, 'resolveProviderCredentialWithSource').mockResolvedValue({ credential: 'test' });
  vi.spyOn(env, 'resolveProviderOAuthAccountId').mockResolvedValue(undefined);
  vi.spyOn(env, 'resolveProviderOAuthProviderData').mockResolvedValue(undefined);
  vi.spyOn(env, 'resolveProviderCredential').mockResolvedValue(fresh);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('No upstream port');
  const now = new Date().toISOString();
  const registry = emptyRegistry();
  const model = (id: string) => ({ id, name: id, upstreamModelId: id, modelFormat: 'openai' as const, contextWindow: 200_000 });
  registry.providers.push({
    id: 'custom-local', name: 'Local', enabled: true, addedAt: now, templateId: 'custom-openai',
    authType: 'none', authRef: 'none:anonymous', api: { npm: '@ai-sdk/openai-compatible', url: `http://127.0.0.1:${address.port}/v1` },
    modelsCache: { fetchedAt: now, models: models.map(model) },
  }, {
    id: 'chatgpt', name: 'ChatGPT', enabled: true, addedAt: now, templateId: 'chatgpt',
    authType: 'oauth', authRef: 'keyring:oauth:provider:chatgpt', api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' },
    modelsCache: { fetchedAt: now, models: [model(chat.modelId)] },
  }, {
    id: codex.providerId, name: 'OpenAI (ChatGPT)', enabled: true, addedAt: now, templateId: 'openai',
    authType: 'oauth', authRef: 'keyring:oauth:provider:openai-oauth', api: { npm: '@ai-sdk/openai' },
    modelsCache: { fetchedAt: now, models: [model(codex.modelId)] },
  });
  withRegistryWriteLockSync(() => saveRegistry(registry));
  const favoriteModels = [...models.map(local), chat, codex];
  savePreferences({ favoriteModels, modelAliases: favoriteModels.map(entry => ({ ...entry, name: `wf-${entry.modelId}` })) });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [
    { source: local('initiator'), webFetch: local('reader-x') }, { source: chat, webFetch: local('reader-y') },
    { source: local('reader-y'), webFetch: chat }, { source: local('reader-x'), webFetch: codex },
  ], unknownSource: { webFetch: local('fallback') } }));
});

beforeEach(() => {
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  vi.stubEnv('CLODEX_CLAUDE_MOD', '0');
  requests = new AbortController();
});

afterEach(async () => {
  requests.abort();
  await stopWebFetchRun([upstream]);
  await Promise.allSettled(starts.splice(0));
  upstream.closeIdleConnections();
  resetResponsesWebSocketConnectionsForTests();
  vi.mocked(select).mockReset();
  vi.mocked(env.resolveProviderCredential).mockReset().mockResolvedValue(fresh);
  vi.unstubAllEnvs();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise<void>(resolve => upstream.close(() => resolve()));
});

type Send = (body: object, signal?: AbortSignal) => Promise<{ status: number; text: string }>;
const launches = ['claude --endpoint', 'server --endpoint', 'claude --proxy', 'server --proxy'];

async function launch(command: string, check: (send: Send, log: string) => Promise<void>) {
  deliveries.length = 0;
  attempts.length = 0;
  const [bin, mode] = command.split(' ');
  const mitm = mode === '--proxy';
  port = debugLogPath = undefined;
  const args = bin === 'claude' ? ['--trace'] : ['--no-discovery', ...mitm ? [] : ['--quick']];
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    if (bin === 'claude' && !mitm) {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      vi.mocked(select).mockResolvedValueOnce('__favorites__').mockResolvedValueOnce('0');
    }
    if (bin === 'claude') vi.mocked(launchClaude).mockImplementation(() => { throw new Error('Unexpected concurrent Claude launch'); });
    await withWebFetchGateway(startWebFetchCommand([bin, mode!, ...args]), async ({ env: child }) => {
      const url = bin === 'claude' ? child.ANTHROPIC_BASE_URL : `http://127.0.0.1:${port}/anthropic`;
      const token = bin === 'claude' ? child.ANTHROPIC_API_KEY! : 'test';
      const stopped = requests.signal;
      await check(async (body, client) => {
        const signal = client ? AbortSignal.any([client, stopped]) : stopped;
        signal.throwIfAborted();
        const payload = JSON.stringify({ max_tokens: 100, ...body });
        if (mitm) return postThroughMitm(port!, payload, headers, '/v1/messages', signal);
        const reply = await fetch(`${url}/v1/messages`, { method: 'POST', body: payload, signal,
          headers: { ...headers, 'Content-Type': 'application/json', 'x-api-key': token } });
        return { status: reply.status, text: await reply.text() };
      }, debugLogPath ?? getProxyDebugLogPath());
    });
    if (bin === 'claude') expect(launchClaude, 'extra launch after the startup mock was reset').not.toHaveBeenCalled();
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

it.each(launches)('%s ignores a cancelled turn whose OAuth credential arrives after the next WebFetch call', async command => {
  await launch(command, async send => {
    const watch = vi.spyOn(http, 'watchClientDisconnect');
    let release!: (token: string) => void;
    const waiting = new Promise<void>(resolve => {
      vi.mocked(env.resolveProviderCredential).mockImplementationOnce(() => new Promise<string>(ready => {
        release = ready;
        resolve();
      }));
    });
    const client = new AbortController();
    const pending = send(turn(chat.modelId), client.signal).catch(err => {
      if (err.name !== 'AbortError') throw err;
    });
    try {
      await Promise.race([waiting, pending]);
      expect(release).toBeDefined();
      const signal = watch.mock.results.at(-1)!.value.signal;
      const disconnected = once(signal, 'abort', { signal: requests.signal });
      client.abort();
      await Promise.all([pending, disconnected]);
      expect(http.clientDisconnected(signal)).toBe(true);
      const reply = await send(turn('initiator'));
      expect(JSON.parse(reply.text).content).toMatchObject([{ type: 'tool_use', name: 'WebFetch', id: 'fetch-a' }]);
    } finally {
      watch.mockRestore();
      release?.('late');
    }
    await new Promise(resolve => setImmediate(resolve));
    expect((await send(page)).status).toBe(200);
    expect(deliveries).toMatchObject([{ model: 'initiator' }, { model: 'reader-x', messages: [{ role: 'user', content: text }] }]);
    expect((await send(turn('ordinary'))).status).toBe(200);
    expect((await send(page)).status).toBe(200);
    expect(deliveries.slice(2).map(d => d.model)).toEqual(['ordinary', 'ordinary']);
    expect(attempts).toEqual([]);
  });
});

it.each(launches)('%s distinguishes a failed WebSocket from a reader denial after output', async command => {
  const retries = process.env.CLODEX_UPSTREAM_MAX_RETRIES;
  vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', '0');
  try {
    await launch(command, async send => {
      expect((await send(turn('reader-y'))).status).toBe(200);
      vi.mocked(env.resolveProviderCredential).mockResolvedValueOnce(offline);
      const failure = await send(page);
      expect(failure.status).toBe(502);
      expect(failure.text).not.toContain('HTTP 500');
      expect(failure.text).toMatch(/chatgpt:gpt-6-sol.*connection/i);
      for (const assigned of [true, false]) {
        if (!assigned) await send(turn('ordinary'));
        vi.mocked(env.resolveProviderCredential).mockResolvedValueOnce(denied);
        const reply = await send({ ...page, model: `wf-${chat.modelId}`, stream: true });
        expect(reply.status).toBe(200);
        expect(reply.text).toContain('read-ok');
        expect(reply.text, String(assigned)).toContain('event: error');
        const { error } = JSON.parse(reply.text.split('event: error\ndata: ')[1]!);
        expect(error.type).toBe(assigned ? 'invalid_request_error' : 'permission_error');
        if (assigned) expect(error.message).toMatch(/chatgpt:gpt-6-sol.*access denied/i);
      }
      expect(attempts.map(a => a.authorization)).toEqual([offline, offline, denied, denied].map(key => `Bearer ${key}`));
    });
  } finally {
    vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', retries);
  }
});

it.each(launches)('%s explains a reader refusal after the stream has started', async command => {
  await launch(command, async send => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    for (const [key, reason] of [['payment', /payment required.*402/i], ['missing', /not found.*404/i]] as const) {
      vi.mocked(env.resolveProviderCredential).mockResolvedValueOnce(`${token}.${key}`);
      const reply = await send({ ...page, stream: true });
      expect(reply.status).toBe(200);
      expect(reply.text).toMatch(/read-ok[\s\S]*event: error/);
      expect(reply.text).not.toContain('secret-marker');
      const { error } = JSON.parse(reply.text.split('event: error\ndata: ')[1]!);
      expect(error.message).toContain('chatgpt:gpt-6-sol');
      expect(error.message).toMatch(reason);
    }
    expect(attempts).toHaveLength(2);
    expect(deliveries.map(d => d.model)).toEqual(['reader-y']);
  });
});

it.each(launches)('%s suggests checking the connection when reader token refresh cannot reach the provider', async command => {
  await launch(command, async (send, path) => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    const detail = 'https://secret-marker.invalid Page-marker Question-marker';
    const network = Object.assign(new Error(detail), { code: 'ECONNRESET' });
    const timeout = new DOMException(detail, 'TimeoutError');
    for (const error of [network, new TypeError('fetch failed'), new TypeError('fetch failed', { cause: network }),
      new TypeError('terminated', { cause: Object.assign(new Error(detail), { code: 'UND_ERR_SOCKET' }) }),
      timeout, new Error(detail, { cause: timeout })]) {
      for (const afterDispatch of [false, true]) {
        const before = attempts.length;
        const credential = vi.mocked(env.resolveProviderCredential);
        if (afterDispatch) credential.mockResolvedValueOnce(expired);
        credential.mockRejectedValueOnce(error);
        const reply = await send(page);
        expect(reply.status).toBe(400);
        expect(reply.text).toMatch(/chatgpt:gpt-6-sol.*check your connection/i);
        expect(reply.text).not.toMatch(/-marker|\/login|sign in|providers auth/i);
        expect(attempts).toHaveLength(before + Number(afterDispatch));
        if (afterDispatch) expect(attempts.at(-1)).toMatchObject({ model: chat.modelId, authorization: `Bearer ${expired}` });
      }
    }
    if (command.startsWith('claude')) expect(readFileSync(path, 'utf8')).not.toMatch(/-marker/);
    expect((await send(turn('ordinary'))).status).toBe(200);
    expect(deliveries.map(d => d.model)).toEqual(['reader-y', 'ordinary']);
  });
});

it.each(launches)('%s suggests trying later only for temporary OpenAI reader refresh failures', async command => {
  await launch(command, async (send, path) => {
    expect((await send(turn('reader-x'))).status).toBe(200);
    for (const status of [429, 503, 401, 500]) {
      for (const afterDispatch of [false, true]) {
        const before = attempts.length;
        const credential = vi.mocked(env.resolveProviderCredential);
        if (afterDispatch) credential.mockResolvedValueOnce(expired);
        credential.mockImplementationOnce(async id => {
          const post = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('secret-marker', { status }));
          try {
            return (await refreshStoredOAuthCredential(id, {
              type: 'oauth', access: expired, refresh: 'refresh-marker', expires: 0,
            })).access;
          } finally {
            post.mockRestore();
          }
        });
        const reply = await send(page);
        expect(reply.status).toBe(400);
        expect(reply.text).toContain('openai-oauth:gpt-5.4');
        expect(reply.text).not.toMatch(/-marker|\/login/i);
        if (status === 429 || status === 503) {
          expect(reply.text).toMatch(/try again later/i);
          expect(reply.text).not.toMatch(/sign in|providers auth/i);
        } else {
          expect(reply.text).toMatch(/sign in again/i);
          expect(reply.text).not.toMatch(/try again later/i);
        }
        expect(attempts).toHaveLength(before + Number(afterDispatch));
        if (afterDispatch) expect(attempts.at(-1)).toMatchObject({ model: codex.modelId, authorization: `Bearer ${expired}` });
      }
    }
    for (const message of ['127.0.0.1:42901', 'Other OpenAI token refresh failed (503)', 'OpenAI token refresh failed (429): secret-marker']) {
      vi.mocked(env.resolveProviderCredential).mockRejectedValueOnce(new Error(message));
      const reply = await send(page);
      expect(reply.text).toMatch(/sign in again/i);
      expect(reply.text).not.toMatch(/try again later|-marker/i);
    }
    if (command.startsWith('claude')) expect(readFileSync(path, 'utf8')).not.toMatch(/-marker/);
    expect((await send(turn('ordinary'))).status).toBe(200);
    expect(deliveries.map(d => d.model)).toEqual(['reader-x', 'ordinary']);
  });
});

it.each(launches)('%s keeps the named sign-in hint for a missing client ID or refresh token', async command => {
  await launch(command, async send => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    for (const refresh of ['secret-marker', '']) {
      for (const afterDispatch of [false, true]) {
        const before = attempts.length;
        const credential = vi.mocked(env.resolveProviderCredential);
        if (afterDispatch) credential.mockResolvedValueOnce(expired);
        credential.mockImplementationOnce(async () => (await refreshStoredOAuthCredential('chatgpt', {
          type: 'oauth', access: 'old-access', refresh, expires: 0,
        }, 'work')).access);
        const reply = await send(page);
        expect(reply.status).toBe(400);
        expect(reply.text).toContain('clodex providers auth chatgpt --account work');
        expect(reply.text).not.toContain('secret-marker');
        expect(attempts).toHaveLength(before + Number(afterDispatch));
      }
    }
  });
});

it.each(launches)('%s preserves the reader sign-in command before dispatch and after a rejected token', async command => {
  await launch(command, async send => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    const reason = 'ChatGPT sign-in has expired or was revoked (invalid_grant) — run clodex providers auth chatgpt --account work';
    for (const afterDispatch of [false, true]) {
      const credential = vi.mocked(env.resolveProviderCredential);
      if (afterDispatch) credential.mockResolvedValueOnce(expired);
      credential.mockRejectedValueOnce(new OAuthEndpointError(reason, 400, 'invalid_grant'));
      const reply = await send(page);
      expect(reply.status, reply.text).toBe(400);
      expect(reply.text).toContain('chatgpt:gpt-6-sol');
      expect(reply.text).toContain(reason);
      expect(reply.text).not.toContain('/login');
      expect(attempts).toHaveLength(afterDispatch ? 1 : 0);
    }
    expect(deliveries.map(d => d.model)).toEqual(['reader-y']);
    expect((await send(turn('initiator'))).status).toBe(200);
  });
});

it.each(launches)('%s keeps the ChatGPT reader when the initiator changes during a 401 refresh', async command => {
  await launch(command, async send => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    vi.mocked(env.resolveProviderCredential).mockResolvedValueOnce(expired).mockImplementationOnce(async (_id, _ref, _diag, options) => {
      expect(options?.rejectedAccessToken).toBe(expired);
      expect((await send(turn('initiator'))).status).toBe(200);
      return fresh;
    });
    const reply = await send({ ...page, max_tokens: 128_000 });
    expect(reply.status, reply.text).toBe(200);
    expect(JSON.parse(reply.text).content).toMatchObject([{ text: 'read-ok' }]);
    for (const attempt of attempts) {
      expect(attempt).not.toHaveProperty('max_output_tokens');
      expect(attempt).not.toHaveProperty('max_tokens');
    }
    expect(attempts).toMatchObject([expired, fresh].map(key => ({ url: 'wss://api.openai.com/v1/responses',
      authorization: `Bearer ${key}`, model: chat.modelId, input: [{ role: 'user', content: [{ text }] }] })));
    expect((await send(page)).status).toBe(200);
    expect(deliveries.map(d => d.model)).toEqual(['reader-y', 'initiator', 'reader-x']);
  });
});

it.each(['claude --endpoint', 'claude --proxy'])('%s keeps WebFetch out of later ChatGPT mismatch dumps', async command => {
  vi.stubEnv('CLODEX_MISMATCH_DUMP', '1');
  await launch(command, async (send, path) => {
    expect((await send(turn('reader-y'))).status).toBe(200);
    expect((await send({ ...page, stream: command === 'claude --proxy' })).status).toBe(200);
    const ordinary = (marker: string) => send({ ...turn(chat.modelId), messages: [user(marker)] });
    expect((await ordinary('Ordinary-marker')).status).toBe(200);
    const log = readFileSync(path, 'utf8');
    expect(log).toContain('expected_hash=');
    expect(log).toMatch(/mismatch dump actual.*Ordinary-marker/);
    expect(log).not.toMatch(/Page-marker|Question-marker/);
    expect(log).not.toContain(fresh);
    expect((await ordinary('Another-marker')).status).toBe(200);
    expect(readFileSync(path, 'utf8')).toMatch(/mismatch dump expected.*Ordinary-marker/);
    expect((await send(turn('reader-y'))).status).toBe(200);
    expect((await send({ ...page, messages: [user(`${text} again`)] })).status).toBe(200);
    expect(attempts).toHaveLength(4);
    expect(readFileSync(path, 'utf8')).not.toMatch(/Page-marker|Question-marker/);
  });
});
