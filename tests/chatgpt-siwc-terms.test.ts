import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateAnthropicResponse } from '../src/sdk-adapter.js';
import { createLanguageModel } from '../src/provider-factory.js';
import { generateOpenAiResponse } from '../src/openai-adapter.js';
import { resolveProviderCredential } from '../src/env.js';
import { startProxyCatalog } from '../src/proxy.js';
import { buildHttpProxyRoutes } from '../src/http-proxy/routes.js';
import { buildConfiguredHttpProxyOptions } from '../src/http-proxy/index.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { makeRouteResolver, resolveCatalogModelAliases } from '../src/catalog.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { startServer } from '../src/server/router.js';
import { localProvidersToServerModels } from '../src/provider-catalog.js';
import { normalizeModelAliases } from '../src/model-aliases.js';
import { materializeRegistry } from '../src/registry/materialize.js';
import { isClaudeCodeUserAgent } from '../src/chatgpt-terms.js';
import type { RegistryProvider } from '../src/registry/types.js';

// Model construction and generation are the seams; everything between the client and
// them — route building, alias resolution, the MITM, the gateways — is production code.
vi.mock('../src/provider-factory.js', async original => ({
  ...await original<typeof import('../src/provider-factory.js')>(),
  createLanguageModel: vi.fn(async (spec: unknown) => ({ spec })),
}));
vi.mock('../src/sdk-adapter.js', async original => ({
  ...await original<typeof import('../src/sdk-adapter.js')>(),
  generateAnthropicResponse: vi.fn(async (_model: unknown, _params: unknown, model: string) => ({
    id: 'msg_test', type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  })),
}));
vi.mock('../src/openai-adapter.js', async original => ({
  ...await original<typeof import('../src/openai-adapter.js')>(),
  generateOpenAiResponse: vi.fn(async (_model: unknown, _params: unknown, model: string) => ({
    id: 'chatcmpl_test', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  })),
}));
vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredential: vi.fn(async () => 'tok'),
}));

const CLAUDE_CODE_UA = 'claude-cli/2.1.325 (external, cli)';
const AGENT_SDK_UA = 'claude-cli/2.1.325 (external, sdk-ts, agent-sdk/0.2.1)';
const now = new Date().toISOString();

function record(id: string, templateId: string, modelId: string): RegistryProvider {
  return {
    id,
    templateId,
    name: id === 'chatgpt' ? 'ChatGPT' : 'OpenAI (ChatGPT)',
    enabled: true,
    authRef: `keyring:oauth:provider:${id}`,
    authType: 'oauth',
    api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' },
    modelsCache: {
      fetchedAt: now,
      models: [{
        id: modelId, name: modelId, upstreamModelId: modelId, modelFormat: 'openai', npm: '@ai-sdk/openai',
        contextWindow: 272_000, reasoning: true,
      }],
    },
    addedAt: now,
  };
}

// Built by the production materializer from registry records, so the backend identity
// under test is the one the registry boundary resolves — not one planted on a route.
const providers = materializeRegistry(
  {
    schemaVersion: 1,
    providers: [record('chatgpt', 'chatgpt', 'gpt-6-sol'), record('openai-oauth', 'openai', 'gpt-6-luna')],
  },
  () => 'tok',
);
const favorites = [
  { providerId: 'chatgpt', modelId: 'gpt-6-sol' },
  { providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
];
const storedAliases = [
  { name: 'sol', providerId: 'chatgpt', modelId: 'gpt-6-sol' },
  { name: 'luna', providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
];

interface Reply { status: number; body: Record<string, any> }

function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : {} }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function messages(model: string) {
  return { model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] };
}

function uaHeaders(userAgent: string | undefined): Record<string, string> {
  return userAgent === undefined ? {} : { 'user-agent': userAgent };
}

/** A request through the real CONNECT + TLS MITM, as Claude Code sends it in proxy mode. */
async function mitmPost(port: number, model: string, userAgent: string | undefined): Promise<Reply> {
  const socket = net.connect(port, '127.0.0.1');
  socket.setTimeout(5000, () => socket.destroy(new Error(`MITM request timed out for ${model}`)));
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let head = Buffer.alloc(0);
  while (!head.includes(Buffer.from('\r\n\r\n'))) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    head = Buffer.concat([head, chunk]);
  }
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
  await once(secure, 'secureConnect');
  let text = '';
  secure.on('data', chunk => {
    text += chunk;
    const split = text.indexOf('\r\n\r\n');
    if (split < 0) return;
    const length = /content-length: (\d+)/i.exec(text.slice(0, split));
    const complete = length
      ? Buffer.byteLength(text.slice(split + 4)) >= Number(length[1])
      : text.endsWith('\r\n0\r\n\r\n');
    if (complete) secure.destroy();
  });
  const body = JSON.stringify(messages(model));
  secure.write(
    'POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Type: application/json\r\n'
    + (userAgent === undefined ? '' : `User-Agent: ${userAgent}\r\n`)
    + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  await once(secure, 'close');
  const split = text.indexOf('\r\n\r\n');
  let payload = text.slice(split + 4);
  if (/transfer-encoding: chunked/i.test(text.slice(0, split))) {
    let decoded = '';
    for (;;) {
      const lineEnd = payload.indexOf('\r\n');
      const size = parseInt(payload.slice(0, lineEnd), 16);
      if (!size) break;
      decoded += payload.slice(lineEnd + 2, lineEnd + 2 + size);
      payload = payload.slice(lineEnd + 2 + size + 2);
    }
    payload = decoded;
  }
  return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), body: JSON.parse(payload || '{}') };
}

const servedCount = () => vi.mocked(generateAnthropicResponse).mock.calls.length;

afterEach(() => vi.clearAllMocks());

// The MITM's certificate authority lives under the app home: keep it off the real one.
let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-siwc-terms-'));
  vi.stubEnv('CLODEX_HOME', home);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the registry boundary resolves the backend identity', () => {
  it('marks the chatgpt record siwc and the Codex record codex', () => {
    expect(providers.map(provider => [provider.id, provider.chatGptBackend])).toEqual([
      ['chatgpt', 'siwc'],
      ['openai-oauth', 'codex'],
    ]);
  });
});

describe('Claude Code identity check', () => {
  it.each([
    [CLAUDE_CODE_UA, true],
    [AGENT_SDK_UA, true],
    ['Claude-CLI/2.1.325 (external, cli)', true],
    ['curl/8.7.1', false],
    ['Anthropic/JS 0.60.0', false],
    ['not-claude-cli/1.0', false],
    ['', false],
    [undefined, false],
  ])('%j is Claude Code: %s', (userAgent, expected) => {
    expect(isClaudeCodeUserAgent(userAgent)).toBe(expected);
  });
});

describe('proxy mode (MITM)', () => {
  async function withMitm(run: (port: number) => Promise<void>): Promise<void> {
    const loaded = { ...buildHttpProxyRoutes(providers, favorites, storedAliases), favoriteCount: favorites.length };
    const proxy = await startHttpProxy(buildConfiguredHttpProxyOptions(loaded, 0));
    try {
      await run(proxy.port);
    } finally {
      await proxy.close();
    }
  }

  it('serves a chatgpt model to Claude Code, by canonical id and alias', async () => {
    await withMitm(async port => {
      expect((await mitmPost(port, 'clodex:chatgpt:gpt-6-sol', CLAUDE_CODE_UA)).status).toBe(200);
      expect((await mitmPost(port, 'sol', AGENT_SDK_UA)).status).toBe(200);
      expect(servedCount()).toBe(2);
    });
  });

  it.each([['curl/8.7.1'], [undefined]])('refuses a chatgpt model to client %j before any upstream work', async userAgent => {
    await withMitm(async port => {
      for (const model of ['clodex:chatgpt:gpt-6-sol', 'sol']) {
        const refused = await mitmPost(port, model, userAgent);
        expect(refused.status).toBe(403);
        expect(refused.body.error).toMatchObject({ type: 'permission_error' });
        expect(refused.body.error.message).toContain('Claude Code only');
        expect(refused.body.error.message).toContain('ANTHROPIC_CUSTOM_HEADERS');
      }
      expect(servedCount()).toBe(0);
      expect(vi.mocked(createLanguageModel)).not.toHaveBeenCalled();
    });
  });

  it('leaves the Codex sign-in alone for any client', async () => {
    await withMitm(async port => {
      expect((await mitmPost(port, 'clodex:openai-oauth:gpt-6-luna', 'curl/8.7.1')).status).toBe(200);
      expect((await mitmPost(port, 'luna', undefined)).status).toBe(200);
    });
  });
});

describe('the per-launch endpoint gateway', () => {
  async function withCatalog(defaultIndex: number, run: (port: number, token: string, ids: string[]) => Promise<void>) {
    const resolve = makeRouteResolver(providers);
    const routes = favorites.map(favorite => resolve(favorite.providerId, favorite.modelId)!);
    const handle = await startProxyCatalog(
      routes, routes[defaultIndex]!.aliasId, false, undefined, undefined, undefined,
      resolveCatalogModelAliases(storedAliases, resolve, routes),
    );
    try {
      await run(handle.port, handle.token, routes.map(route => route.aliasId));
    } finally {
      handle.close();
    }
  }

  it('gates messages and count_tokens on the client, for ids, aliases and the default fallback', async () => {
    await withCatalog(0, async (port, token, [siwcId, codexId]) => {
      const auth = { 'x-api-key': token };
      for (const model of [siwcId!, 'sol', 'unknown-model-falls-back-to-default']) {
        expect((await request(port, 'POST', '/v1/messages', { ...auth, ...uaHeaders('curl/8.7.1') }, messages(model))).status).toBe(403);
        expect((await request(port, 'POST', '/v1/messages/count_tokens', { ...auth }, messages(model))).status).toBe(403);
        expect((await request(port, 'POST', '/v1/messages', { ...auth, ...uaHeaders(CLAUDE_CODE_UA) }, messages(model))).status).toBe(200);
        const counted = await request(port, 'POST', '/v1/messages/count_tokens', { ...auth, ...uaHeaders(CLAUDE_CODE_UA) }, messages(model));
        expect(counted.status).toBe(200);
        expect(counted.body.input_tokens).toBeGreaterThan(0);
      }
      expect((await request(port, 'POST', '/v1/messages', { ...auth, ...uaHeaders('curl/8.7.1') }, messages(codexId!))).status).toBe(200);
      expect((await request(port, 'POST', '/v1/messages', { ...auth }, messages('luna'))).status).toBe(200);
    });
  });
});

describe('the clodex server endpoint gateway', () => {
  async function withGateway(run: (port: number) => Promise<void>): Promise<void> {
    const models = localProvidersToServerModels(providers);
    const aliases = normalizeModelAliases(storedAliases).aliases;
    const handle = await startServer({
      host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
      catalog: createGatewayModelCatalog(models, { maskGatewayIds: true }, aliases),
      gateway: { maskGatewayIds: true },
      aliasNames: new Set(aliases.map(alias => alias.name)),
    });
    try {
      await run(handle.port);
    } finally {
      await handle.close();
    }
  }

  // Every accepted request-id form for the chatgpt model.
  const siwcIds = ['gpt-6-sol', 'anthropic-chatgpt__gpt-6-sol', 'clodex:chatgpt:gpt-6-sol', 'sol'];

  it('serves a chatgpt model on the Anthropic route to Claude Code only, count_tokens included', async () => {
    await withGateway(async port => {
      for (const model of siwcIds) {
        for (const path of ['/anthropic/v1/messages', '/anthropic/v1/messages/count_tokens']) {
          const refused = await request(port, 'POST', path, uaHeaders('Anthropic/JS 0.60.0'), messages(model));
          expect(refused.status).toBe(403);
          expect(refused.body.error).toMatchObject({ type: 'permission_error' });
          expect((await request(port, 'POST', path, uaHeaders(CLAUDE_CODE_UA), messages(model))).status).toBe(200);
        }
      }
      // The Codex sign-in answers any client.
      expect((await request(port, 'POST', '/anthropic/v1/messages', {}, messages('clodex:openai-oauth:gpt-6-luna'))).status).toBe(200);
    });
  });

  it('never serves a chatgpt model on the OpenAI-format route, whatever the client', async () => {
    await withGateway(async port => {
      for (const model of siwcIds) {
        const refused = await request(port, 'POST', '/openai/v1/chat/completions', uaHeaders(CLAUDE_CODE_UA), {
          model, messages: [{ role: 'user', content: 'hi' }],
        });
        expect(refused.status).toBe(403);
        expect(refused.body.error.message).toContain('not served on the OpenAI-compatible endpoint');
      }
      // Refused before any credential is read or model built.
      expect(vi.mocked(resolveProviderCredential)).not.toHaveBeenCalled();
      expect(vi.mocked(createLanguageModel)).not.toHaveBeenCalled();

      const codex = await request(port, 'POST', '/openai/v1/chat/completions', {}, {
        model: 'clodex:openai-oauth:gpt-6-luna', messages: [{ role: 'user', content: 'hi' }],
      });
      expect(codex.status).toBe(200);
      expect(vi.mocked(generateOpenAiResponse)).toHaveBeenCalledOnce();
    });
  });

  it('omits chatgpt models from /openai/v1/models but keeps them on the Anthropic listing', async () => {
    await withGateway(async port => {
      const openai = await request(port, 'GET', '/openai/v1/models', {});
      expect(openai.body.data.map((entry: { id: string }) => entry.id)).toEqual(['gpt-6-luna']);
      const anthropic = await request(port, 'GET', '/anthropic/v1/models', {});
      expect(anthropic.body.data).toHaveLength(2);
    });
  });
});

describe('a model id both ChatGPT sign-ins serve', () => {
  // Both providers list gpt-6-sol. The OpenAI-format route can only serve the Codex
  // sign-in's copy, so the bare id must resolve there rather than to the refused one.
  function sharedProviders(order: 'chatgpt-first' | 'codex-first') {
    const records = [record('chatgpt', 'chatgpt', 'gpt-6-sol'), record('openai-oauth', 'openai', 'gpt-6-sol')];
    return materializeRegistry({ schemaVersion: 1, providers: order === 'chatgpt-first' ? records : records.reverse() }, () => 'tok');
  }

  async function withSharedGateway(order: 'chatgpt-first' | 'codex-first', run: (port: number) => Promise<void>) {
    const models = localProvidersToServerModels(sharedProviders(order));
    const handle = await startServer({
      host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
      catalog: createGatewayModelCatalog(models, { maskGatewayIds: true }, []),
      gateway: { maskGatewayIds: true },
      aliasNames: new Set(),
    });
    try {
      await run(handle.port);
    } finally {
      await handle.close();
    }
  }

  const builtFor = () => vi.mocked(createLanguageModel).mock.calls
    .map(([spec]) => (spec as { providerId?: string }).providerId);

  it.each([['chatgpt-first' as const], ['codex-first' as const]])(
    'serves the bare id from the Codex sign-in on the OpenAI-format route (%s)',
    async order => {
      await withSharedGateway(order, async port => {
        const chat = (model: string) => request(port, 'POST', '/openai/v1/chat/completions', {}, {
          model, messages: [{ role: 'user', content: 'hi' }],
        });
        expect((await chat('gpt-6-sol')).status).toBe(200);
        expect(builtFor()).toEqual(['openai-oauth']);
        // The explicit chatgpt id is still refused, and builds nothing.
        const refused = await chat('clodex:chatgpt:gpt-6-sol');
        expect(refused.status).toBe(403);
        expect(refused.body.error.message).toContain('not served on the OpenAI-compatible endpoint');
        expect(builtFor()).toEqual(['openai-oauth']);

        const listed = await request(port, 'GET', '/openai/v1/models', {});
        expect(listed.body.data.map((entry: { id: string }) => entry.id)).toEqual(['gpt-6-sol']);
      });
    },
  );

  it('echoes an OpenAI-side alias as sent, with gateway ids masked', async () => {
    const models = localProvidersToServerModels(sharedProviders('chatgpt-first'));
    const aliases = [{ name: 'gpt-6-sol', providerId: 'openai-oauth', modelId: 'gpt-6-sol' }];
    const handle = await startServer({
      host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
      catalog: createGatewayModelCatalog(models, { maskGatewayIds: true }, [], aliases),
      gateway: { maskGatewayIds: true },
      aliasNames: new Set(),
      openAiAliasNames: new Set(['gpt-6-sol']),
    });
    try {
      const reply = await request(handle.port, 'POST', '/openai/v1/chat/completions', {}, {
        model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }],
      });
      expect(reply.status).toBe(200);
      expect(reply.body.model).toBe('gpt-6-sol');
    } finally {
      await handle.close();
    }
  });

  // The Anthropic side keeps its existing resolution, where the last provider added wins.
  it.each([
    ['chatgpt-first' as const, 'openai-oauth'],
    ['codex-first' as const, 'chatgpt'],
  ])('leaves bare-id resolution on the Anthropic route unchanged (%s)', async (order, expected) => {
    await withSharedGateway(order, async port => {
      expect((await request(port, 'POST', '/anthropic/v1/messages', uaHeaders(CLAUDE_CODE_UA), messages('gpt-6-sol'))).status).toBe(200);
      expect(builtFor()).toEqual([expected]);
    });
  });
});
