import { select } from '@clack/prompts';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { makeRouteResolver, resolveCatalogModelAliases } from '../src/catalog.js';
import * as env from '../src/env.js';
import * as responses from '../src/oauth/responses-websocket.js';
import { savePreferences } from '../src/config.js';
import { installParentNoticeSink } from '../src/parent-notice.js';
import { getWebToolsPath } from '../src/paths.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import * as router from '../src/server/router.js';
import { getInferenceRequestLogPath, getProxyDebugLogPath } from '../src/trace-log.js';
import { WebFetchRouting } from '../src/web-fetch.js';
import { readWebFetchRules } from '../src/web-tools.js';
import { post } from './helpers/translated-gateways.js';
import { startWebFetchCommand, stopWebFetchRun, trackWebFetchStart, withWebFetchGateway } from './helpers/web-fetch-launch.js';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../src/proxy.js', async original => {
  const actual = await original<typeof import('../src/proxy.js')>();
  return { ...actual, startProxyCatalog: (...args: Parameters<typeof actual.startProxyCatalog>) =>
    trackWebFetchStart(() => actual.startProxyCatalog(...args)) };
});
vi.mock('../src/server/router.js', async original => {
  const actual = await original<typeof import('../src/server/router.js')>();
  return { ...actual, startServer: (options: router.ServerOptions) => trackWebFetchStart(() => actual.startServer(options)) };
});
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

const a = { providerId: 'custom-a', modelId: 'chat' };
const x = { providerId: 'custom-x', modelId: 'reader' };
const b = { providerId: 'custom-b', modelId: 'chat' };
const y = { providerId: 'custom-y', modelId: 'reader' };
const z = { providerId: 'custom-z', modelId: 'reader' };
const favorites = [a, b, x, y, z];
const rules = [{ source: a, webFetch: x }, { source: b, webFetch: y }];
const fallback = { unknownSource: { webFetch: z } };
const agent = { 'x-claude-code-agent-id': 'main', 'x-claude-code-parent-agent-id': 'parent' };
const modelB = 'anthropic-custom-b__chat';
const deliveries: { provider: string; model: string; messages: unknown[]; max_tokens?: number }[] = [];
const servers: ReturnType<typeof createServer>[] = [];
let rejectNext: string | undefined;
let rejectionStatus = 400;
let redirectNext = false;
let partialBeforeError = false;
let holdNext: (() => void) | undefined;
let requestFetch = false;
const session = '11111111-1111-4111-8111-111111111111';
const text = 'Web page content:\n---\n# Page-marker\n---\nWeb page content:\n---\nmore\n---\n\nUser request:\nQuestion-marker\n---\nend';
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] });
const turn = (model: string) => ({ model, messages: [user('read')], tools: [{ name: 'WebFetch', input_schema: { type: 'object' } }] });
const page = { model: 'reader-chat', messages: [user(text)], tools: [] };

beforeAll(async () => {
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('CLODEX_CONTEXT_GUARD', 'enforce');
  vi.stubEnv('CLODEX_CLAUDE_MOD', '0');
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  const registry = emptyRegistry();
  const now = new Date().toISOString();
  for (const { providerId, modelId } of favorites) {
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { model, messages, stream, max_tokens } = JSON.parse(raw);
      deliveries.push({ provider: providerId, model, messages, max_tokens });
      if (redirectNext && providerId === x.providerId) {
        redirectNext = false;
        res.writeHead(307, { Location: `${route(3).baseURL}/chat/completions` });
        res.end();
        return;
      }
      if (holdNext) {
        res.on('close', holdNext);
        holdNext = undefined;
        return;
      }
      if (rejectNext) {
        const message = rejectNext;
        rejectNext = undefined;
        if (stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (partialBeforeError) {
            partialBeforeError = false;
            const chunk = { id: 'chat', created: 1, model, object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
          res.end(`data: ${JSON.stringify({ error: { message, type: 'invalid_request_error', code: 'invalid' } })}\n\n`);
          return;
        }
        res.writeHead(rejectionStatus, { 'Content-Type': 'application/json' });
        rejectionStatus = 400;
        res.end(JSON.stringify({ error: { message } }));
        return;
      }
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = { id: 'chat', created: 1, model, object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: providerId }, finish_reason: 'stop' }] };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (requestFetch) {
        requestFetch = false;
        const call = { id: `fetch-${providerId}`, type: 'function', function: { name: 'WebFetch', arguments: '{}' } };
        res.end(JSON.stringify({ id: 'chat', model, created: 1, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] }));
        return;
      }
      res.end(JSON.stringify({ id: 'chat', model, created: 1, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: providerId }, finish_reason: 'stop' }] }));
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No upstream port');
    registry.providers.push({
      id: providerId, name: providerId, enabled: true, templateId: 'custom-openai', addedAt: now,
      authType: 'none', authRef: 'none:anonymous', api: { npm: '@ai-sdk/openai-compatible', url: `http://127.0.0.1:${address.port}/v1` },
      modelsCache: { fetchedAt: now, models: [{
        id: modelId, upstreamModelId: `wire-${modelId}`, name: modelId, modelFormat: 'openai', contextWindow: 200_000,
      }] },
    });
  }
  withRegistryWriteLockSync(() => saveRegistry(registry));
  savePreferences({ favoriteModels: favorites, modelAliases: [{ ...a, name: 'reader-chat' }] });
});

afterEach(async () => {
  await stopWebFetchRun(servers);
  vi.unstubAllGlobals();
  vi.mocked(select).mockReset();
  vi.restoreAllMocks();
  rejectNext = holdNext = undefined;
  rejectionStatus = 400;
  redirectNext = partialBeforeError = requestFetch = false;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

type Send = (body: Record<string, unknown>, headers?: Record<string, string>) => ReturnType<typeof post>;
async function launch(
  check: (send: Send, url: string, token: string) => Promise<void>,
  config: { rules: typeof rules; unknownSource?: typeof fallback.unknownSource } = { rules, ...fallback },
  single = false,
) {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify(config));
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    if (!single) vi.mocked(select).mockResolvedValueOnce('__favorites__').mockResolvedValueOnce('0');
    const args = single ? ['--provider', a.providerId, '--model', a.modelId] : [];
    await withWebFetchGateway(startWebFetchCommand(['claude', '--endpoint', '--trace', ...args]), async ({ env }) => {
      const port = Number(new URL(env.ANTHROPIC_BASE_URL!).port);
      await check((body, headers) => post(port, '/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
        'x-api-key': env.ANTHROPIC_API_KEY!, 'x-claude-code-session-id': session, ...headers,
      }), env.ANTHROPIC_BASE_URL!, env.ANTHROPIC_API_KEY!);
    });
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

const network = ['--listen', 'network', '--password', 'test'];

async function serve(
  check: (send: Send, url: string, token: string, log: string, diagnostics?: string) => Promise<void>,
  config: { rules: typeof rules; unknownSource?: typeof fallback.unknownSource } = { rules, ...fallback },
  args: string[] = [],
) {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify(config));
  const start = router.startServer;
  let handle: router.ServerHandle | undefined;
  const listener = vi.spyOn(router, 'startServer').mockImplementation(async options => {
    expect(options.host).toBe(args.includes('network') ? '0.0.0.0' : '127.0.0.1');
    handle = await start({ ...options, host: '127.0.0.1', port: 0 });
    return handle;
  });
  try {
    const command = startWebFetchCommand(['server', '--endpoint', '--quick', '--no-discovery', ...args]);
    await withWebFetchGateway(command, async () => {
      expect(handle).toBeDefined();
      const { url, port, inferenceLogPath } = handle!;
      await check((body, headers) => post(port, '/anthropic/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
        'x-api-key': 'test', 'x-claude-code-session-id': session, ...headers,
      }), `${url}/anthropic`, 'test', inferenceLogPath!, listener.mock.calls[0]![0].webSocketDiagnosticsLogPath);
    });
  } finally {
    listener.mockRestore();
  }
}

async function expectPage(send: Send, recipient: typeof a, headers: Record<string, string> = {}, body: Record<string, unknown> = page) {
  const count = deliveries.length;
  const response = await send(body, headers);
  expect(response.status, response.text).toBe(200);
  expect(JSON.parse(response.text)).toMatchObject({ model: body.model, content: [{ text: recipient.providerId }] });
  expect(deliveries.slice(count)).toMatchObject([{
    provider: recipient.providerId, model: `wire-${recipient.modelId}`, messages: [{ role: 'user', content: text }],
  }]);
  return String(JSON.parse(response.text).content[0].text);
}

for (const mode of ['private', 'local', 'network']) {
  it(`${mode} caps only the selected and fallback readers' output`, async () => {
    const check = async (send: Send) => {
      for (const reader of [z, x]) {
        if (reader === x) expect((await send({ ...turn(page.model), max_tokens: 128_000 })).status).toBe(200);
        for (const max_tokens of [128_000, 32_000, 100]) await expectPage(send, reader, {}, { ...page, max_tokens });
      }
      expect((await send({ ...page, max_tokens: 128_000 }, { 'x-claude-code-request-class': 'compaction' })).status).toBe(200);
      await send(turn('anthropic-custom-y__reader'));
      await expectPage(send, a, {}, { ...page, max_tokens: 128_000 });
      expect(deliveries.map(d => d.max_tokens)).toEqual([32_000, 32_000, 100, 128_000, 32_000, 32_000, 100, 20_000, 100, 128_000]);
    };
    if (mode === 'private') await launch(check);
    else await serve(check, undefined, mode === 'network' ? network : []);
  });
}

it('requires the network password before routing a page or changing either session', async () => {
  await serve(async (send, url) => {
    const other = { ...agent, 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' };
    expect((await send(turn(page.model), agent)).status).toBe(200);
    expect((await send(turn(modelB), other)).status).toBe(200);
    for (const password of [undefined, 'wrong']) {
      const headers = { 'x-claude-code-session-id': session, ...(password && { 'x-api-key': password }) };
      const denied: Send = (body, extra) => post(Number(new URL(url).port), '/anthropic/v1/messages',
        JSON.stringify({ max_tokens: 100, ...body }), { ...headers, ...extra });
      const before = deliveries.length;
      expect((await denied(turn(modelB), agent)).status).toBe(401);
      expect((await denied(page, agent)).status).toBe(401);
      expect((await denied(page, { 'x-claude-code-request-class': 'subagent' })).status).toBe(401);
      expect(deliveries).toHaveLength(before);
      await expectPage(send, x, agent);
      await expectPage(send, y, other);
    }
  }, { rules, ...fallback }, network);
});

it('routes a local server page by the published source alias, not the page model', async () => {
  await serve(async send => {
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, x, {}, { ...page, model: modelB });
    const other = { ...agent, 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' };
    expect((await send(turn(modelB), agent)).status).toBe(200);
    expect((await send(turn(page.model), other)).status).toBe(200);
    await expectPage(send, y, agent);
    const stream = await send({ ...page, model: modelB, stream: true }, other);
    expect(stream.status).toBe(200);
    expect(stream.text).toContain(`"model":"${modelB}"`);
    expect(stream.text).toContain(`"text":"${x.providerId}"`);
    expect(stream.text).toContain('message_stop');
    expect(deliveries.map(d => d.provider)).toEqual([a.providerId, x.providerId, b.providerId, a.providerId, y.providerId, x.providerId]);
  });
});

it.each([true, false])('blocks redirects only for assigned local server pages (reader used first: %s)', async first => {
  await serve(async (send, _url, _token, log) => {
    const direct = async () => {
      redirectNext = true;
      const response = await send({ ...page, model: 'clodex:custom-x:reader' });
      expect(response.status).toBe(200);
      expect(deliveries.splice(0).map(d => d.provider)).toEqual([x.providerId, y.providerId]);
    };
    if (first) await direct();
    expect((await send(turn(page.model))).status).toBe(200);
    redirectNext = true;
    const response = await send(page);
    expect(deliveries.splice(0).map(d => d.provider)).toEqual([a.providerId, x.providerId]);
    expect(response.status).toBe(502);
    expect(readFileSync(log, 'utf8').trim().split('\n').at(-1)).toContain('"statusCode":307');
    expect((await send(turn(modelB))).status).toBe(200);
    deliveries.length = 0;
    await direct();
  }, { rules: rules.slice(0, 1) });
});

it.each(['selected', 'fallback', 'ordinary'])('redacts page logs but only replaces errors for assigned readers (%s)', async scenario => {
  vi.stubEnv('CLODEX_LOG_REQUEST_PREVIEW', '1');
  try {
    await serve(async (send, _url, _token, log, diagnostics) => {
      const start = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
      if (scenario !== 'fallback') await send(turn(scenario === 'selected' ? page.model : modelB));
      const recipient = scenario === 'selected' ? x : scenario === 'fallback' ? z : a;
      const count = deliveries.length;
      for (const stage of ['http', 'early', 'late']) {
        partialBeforeError = stage === 'late';
        rejectNext = 'Page-marker Question-marker secret-marker';
        const response = await send({ ...page, stream: stage !== 'http' });
        expect(response.status).toBe(stage === 'late' ? 200 : stage === 'early' ? 502 : 400);
        expect(response.text).toContain(stage === 'late' ? 'event: error' : 'error');
        if (scenario === 'ordinary') expect(response.text).toContain('Page-marker Question-marker secret-marker');
        else {
          expect(response.text).toContain(`${recipient.providerId}:reader`);
          expect(response.text).not.toMatch(/Page-marker|Question-marker|secret-marker|HTTP 500/);
        }
      }
      expect(deliveries.slice(count).map(d => d.provider)).toEqual(Array(3).fill(recipient.providerId));
      const entries = readFileSync(log, 'utf8').slice(start);
      expect(entries).toContain(`"provider":"${recipient.providerId}"`);
      const diagnostic = readFileSync(diagnostics!, 'utf8');
      expect(diagnostic).toContain(`"provider":"${recipient.providerId}"`);
      expect(entries + diagnostic).not.toMatch(/Page-marker|Question-marker|secret-marker/);
      rejectNext = 'ordinary-error';
      expect((await send(turn(page.model))).status).toBe(400);
      expect(readFileSync(log, 'utf8').slice(start)).toContain('ordinary-error');
    }, { rules: rules.slice(0, 1), ...fallback }, ['--ws-diagnostics']);
  } finally {
    vi.stubEnv('CLODEX_LOG_REQUEST_PREVIEW', undefined);
  }
});

it.each(['custom-a,custom-b,custom-y', 'favorites'])('never replaces an excluded local server reader (--providers %s)', async filter => {
  const menu = async (url: string) => (await (await fetch(`${url}/v1/models`)).json() as { data: { id: string }[] }).data.map(m => m.id);
  const masked = 'anthropic-a-motsuc__tahc';
  await serve(async (send, url) => {
    expect(await menu(url)).toEqual([masked, 'anthropic-b-motsuc__tahc', 'anthropic-x-motsuc__redaer',
      'anthropic-y-motsuc__redaer', 'anthropic-z-motsuc__redaer']);
    await expectPage(send, z);
    expect((await send(turn(masked))).status).toBe(200);
    await expectPage(send, x, {}, { ...page, model: masked });
  });
  if (filter === 'favorites') savePreferences({ favoriteModels: [a, b, y] });
  try {
    await serve(async (send, url) => {
      const ids = [masked, 'anthropic-b-motsuc__tahc', 'anthropic-y-motsuc__redaer'];
      expect(await menu(url)).toEqual(ids);
      expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-z:reader') });
      expect((await send(turn('clodex:custom-a:chat'))).status).toBe(200);
      expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-x:reader') });
      expect((await send(turn('missing-model'))).status).toBe(400);
      expect((await send(turn('clodex:custom-x:reader'))).status).toBe(400);
      expect((await post(Number(new URL(url).port), '/anthropic/v1/messages/count_tokens', JSON.stringify(page), {})).status).toBe(200);
      expect(deliveries.map(d => d.provider)).toEqual([a.providerId]);
      expect((await send(turn(modelB))).status).toBe(200);
      await expectPage(send, y);
      expect(await menu(url)).toEqual(ids);
    }, { rules, ...fallback }, ['--providers', filter]);
  } finally {
    savePreferences({ favoriteModels: favorites });
  }
});

async function bothEndpoints(check: Parameters<typeof launch>[0], config?: Parameters<typeof launch>[1]) {
  await launch(check, config);
  await serve(check, config, ['--no-mask-gateway-ids']);
  await serve(check, config, [...network, '--no-mask-gateway-ids']);
}

it.each(['main', 'subagent', 'workflow'])('binds %s turns even without WebFetch and clears a previous rule', async kind => {
  await bothEndpoints(async send => {
    const participant = kind === 'main' ? {} : agent;
    const headers = { ...participant, 'x-claude-code-request-class': kind };
    for (const tools of [turn(page.model).tools, undefined, [], [{ name: 'Read', input_schema: { type: 'object' } }]]) {
      expect((await send({ ...turn(page.model), tools }, headers)).status).toBe(200);
      await expectPage(send, x, participant);
      expect((await send({ ...turn(modelB), tools }, headers)).status).toBe(200);
      await expectPage(send, a, participant);
    }
  }, { rules: rules.slice(0, 1), ...fallback });
});

it.each([true, false])('separates identical concurrent pages in either order (agent first: %s)', async first => {
  await bothEndpoints(async send => {
    const billing = [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2; cc_is_subagent=true;' }];
    for (const [headers, system, pageHeaders = headers] of [
      [agent], [{ ...agent, 'x-claude-code-request-class': 'subagent' }], [agent, billing],
      [{ ...agent, 'x-claude-code-request-class': 'workflow' }, undefined, agent],
    ] as const) {
      const calls = [() => send(turn(page.model)), () => send({ ...turn(modelB), system }, headers)];
      if (first) calls.reverse();
      for (const call of calls) expect((await call()).status).toBe(200);
      const count = deliveries.length;
      const pages = [() => send(page), () => send({ ...page, system }, pageHeaders)];
      if (first) pages.reverse();
      const replies = await Promise.all(pages.map(call => call()));
      expect(replies.map(reply => JSON.parse(reply.text).content[0].text)).toEqual(first ? [y.providerId, x.providerId] : [x.providerId, y.providerId]);
      expect(deliveries.slice(count).map(entry => entry.provider).sort()).toEqual([x.providerId, y.providerId]);
      for (const entry of deliveries.slice(count)) expect(entry.messages).toEqual([{ role: 'user', content: text }]);
    }
  });
});

it.each([true, false])('keeps Agent Teams readers separate from the main conversation (fallback: %s)', async configured => {
  await bothEndpoints(async send => {
    const scout = { 'x-claude-code-agent-id': 'scout@session-ae0ecf2d' };
    const writer = { 'x-claude-code-agent-id': 'writer@session-ae0ecf2d' };
    const subagent = { 'x-claude-code-request-class': 'subagent', 'x-claude-code-parent-agent-id': 'parent' };
    expect((await send(turn(page.model))).status).toBe(200);
    expect((await send(turn(modelB), { ...scout, ...subagent })).status).toBe(200);
    await expectPage(send, x);
    expect((await send(turn('anthropic-custom-y__reader'), { ...writer, ...subagent })).status).toBe(200);
    await expectPage(send, y, scout);
    await expectPage(send, a, writer);
    await expectPage(send, configured ? z : a, { ...scout, 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' });
  }, { rules, ...(configured ? fallback : {}) });
});

it.each([true, false])('uses the fallback only for unknown sources (configured: %s)', async configured => {
  await bothEndpoints(async send => {
    const unknown = configured ? z : a;
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, unknown, agent);
    for (const id of ['', 'bad id']) {
      const headers = { 'x-claude-code-agent-id': id };
      await expectPage(send, unknown, headers);
      expect((await send(turn(page.model), headers)).status).toBe(200);
      await expectPage(send, unknown, headers);
    }
    await expectPage(send, unknown, { 'x-claude-code-session-id': '' });
    expect((await send(turn(modelB), agent)).status).toBe(200);
    await expectPage(send, a, agent);
    await expectPage(send, x);
  }, { rules: rules.slice(0, 1), ...(configured ? fallback : {}) });
});

for (const hints of [true, false]) {
  it.each([true, false])(`only the next turn changes recipients during a switch (hints: ${hints}, second rule: %s)`, async second => {
    await bothEndpoints(async send => {
      const mainHeaders: Record<string, string> = hints ? { 'x-claude-code-request-class': 'main' } : {};
      const aux: Record<string, string> = hints ? { 'x-claude-code-request-class': 'auxiliary' } : {};
      const metadata = { user_id: JSON.stringify({ session_id: session }) };
      const fromMetadata: Send = (body, headers) => send({ ...body, metadata }, { ...headers, 'x-claude-code-session-id': '' });
      const history: unknown[] = [user('read')];
      const nextTurn = () => fromMetadata({ ...turn(modelB), messages: history }, mainHeaders);
      for (const [model, source, recipient] of [[page.model, a, x], [modelB, b, second ? y : b]] as const) {
        requestFetch = true;
        const reply = await fromMetadata({ ...turn(model), messages: history }, mainHeaders);
        expect(reply.status).toBe(200);
        const call = JSON.parse(reply.text).content[0];
        expect(call).toMatchObject({ type: 'tool_use', name: 'WebFetch', id: `fetch-${source.providerId}` });
        if (source === a) expect((await fromMetadata({ model: modelB, messages: [user('probe')] }, aux)).status).toBe(200);
        const content = await expectPage(fromMetadata, recipient, aux, { ...page, model });
        history.push({ role: 'assistant', content: [call] }, { role: 'user', content: [
          { type: 'tool_result', tool_use_id: call.id, content }, ...user('next').content,
        ] });
      }
      expect((await nextTurn()).status).toBe(200);
      const result = (source: typeof a, target: typeof a) => expect.objectContaining({
        role: 'tool', tool_call_id: `fetch-${source.providerId}`, content: expect.stringContaining(target.providerId),
      });
      expect(deliveries[3]?.messages).toContainEqual(result(a, x));
      expect(deliveries[5]?.messages).toContainEqual(result(b, second ? y : b));
      expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, b.providerId, x.providerId, b.providerId, second ? y.providerId : b.providerId, b.providerId]);
    }, { rules: second ? rules : rules.slice(0, 1), ...fallback });
  });
}

it.each([true, false])('preserves the first page and offset parts with at most one leading LF (hints: %s)', async hints => {
  await bothEndpoints(async send => {
    const part = 'The content below is one part of a longer page: offset 5000\n';
    expect((await send(turn(page.model), hints ? { 'x-claude-code-request-class': 'main' } : {})).status).toBe(200);
    for (const [content, recipient] of [
      [text, x], [part + '\n' + text, x], ['\n' + text, x], [part + text, x],
      ['\n\n' + text, a], [' ' + text, a], ['other text\n' + text, a], ['> ' + text, a],
      [part + 'quote\n' + text, a], [part + 'Web page content:\n---\nonly', a],
    ] as const) {
      const offset = deliveries.length;
      const reply = await send({ ...page, messages: [user(content)] }, hints ? { 'x-claude-code-request-class': 'auxiliary' } : {});
      expect(reply.status, reply.text).toBe(200);
      expect(JSON.parse(reply.text)).toMatchObject({ model: page.model, content: [{ text: recipient.providerId }] });
      expect(deliveries.slice(offset), content).toMatchObject([{
        provider: recipient.providerId, model: `wire-${recipient.modelId}`, messages: [{ role: 'user', content }],
      }]);
    }
  });
});

it('keeps quotes, other tools, probes and compaction off the page route and out of the binding', async () => {
  await bothEndpoints(async send => {
    await send(turn(page.model));
    const normal = [
      { ...page, messages: [user('ordinary')] }, { ...page, messages: [user(`quote: ${text}`)] },
      { ...page, messages: [user('quoted'), user(text)] }, { ...page, messages: [user('Web page content:\n---\nonly')] },
      { ...page, messages: [{ role: 'user', content: [...user(text).content, ...user('more').content] }] },
      { ...page, tools: undefined }, ...['WebSearch', 'mcp__server__WebFetch'].map(name => ({ ...page, tools: [{ name, input_schema: { type: 'object' } }] })),
    ];
    for (const body of normal) expect((await send({ ...body, model: modelB })).status).toBe(200);
    expect(deliveries.slice(1).map(entry => entry.provider)).toEqual(normal.map(() => b.providerId));
    const probes: Record<string, string>[] = [{ 'x-claude-code-compaction': 'auto' },
      { 'x-claude-code-request-class': 'compaction' }, { 'x-claude-code-request-class': 'auxiliary' }];
    for (const headers of probes) {
      await send(turn(modelB), headers);
      await expectPage(send, x);
    }
    for (const kind of ['main', 'workflow']) {
      await send(page, { 'x-claude-code-request-class': kind });
      expect(deliveries.at(-1)?.provider).toBe(a.providerId);
    }
  });
});

it.each(['\n', '\r\n'])('ignores a subagent marker after the billing line (%j)', async newline => {
  await launch(async send => {
    const system = [{ type: 'text', text: `x-anthropic-billing-header: cc_version=2;${newline}Example: cc_is_subagent=true;` }];
    expect((await send({ ...turn(page.model), system })).status).toBe(200);
    await expectPage(send, x);
  });
});

for (const hint of ['header', 'billing']) {
  for (const onPage of [true, false]) {
    it.each([true, false])(`keeps the session unreliable after a missing agent ID (${hint}, page: ${onPage}, fallback: %s)`, async configured => {
      await bothEndpoints(async send => {
        const other = { ...agent, 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' };
        const headers: Record<string, string> = hint === 'header' ? { 'x-claude-code-request-class': 'subagent' } : {};
        const system = hint === 'billing' ? [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2; cc_is_subagent=true;' }] : [];
        const unknown = configured ? z : a;
        await send(turn(page.model));
        await send(turn(modelB), agent);
        await send(turn(modelB), other);
        if (onPage) await expectPage(send, unknown, headers, { ...page, system });
        else expect((await send({ ...turn(modelB), system }, headers)).status).toBe(200);
        await expectPage(send, unknown);
        await send(turn(modelB), agent);
        await expectPage(send, unknown, agent);
        await expectPage(send, y, other);
      }, { rules, ...(configured ? fallback : {}) });
    });
  }
}

it('warns once per unavailable reader in the actual launch or filtered server catalog', async () => {
  const notices: string[] = [];
  const release = installParentNoticeSink(line => notices.push(line));
  const config = { rules, unknownSource: { webFetch: x } };
  try {
    await launch(async () => {
      expect(notices.filter(line => line.includes('WebFetch')).sort()).toEqual([
        expect.stringMatching(/custom-x:reader.*unavailable/),
        expect.stringMatching(/custom-y:reader.*unavailable/),
      ]);
    }, config, true);
    notices.length = 0;
    await serve(async () => {
      expect(notices.filter(line => line.includes('WebFetch')).sort()).toEqual([
        expect.stringMatching(/custom-x:reader.*unavailable/),
        expect.stringMatching(/custom-z:reader.*unavailable/),
      ]);
    }, { rules, ...fallback }, ['--providers', 'custom-a,custom-b,custom-y']);
  } finally {
    release();
  }
});

it('bounds startup warnings without hiding an unavailable fallback', async () => {
  const notices: string[] = [];
  const release = installParentNoticeSink(line => notices.push(line));
  const many = Array.from({ length: 10 }, (_, i) => ({
    source: { ...a, modelId: `chat-${i}` }, webFetch: { ...x, modelId: `reader-${i}` },
  }));
  try {
    await launch(async () => {
      const warnings = notices.filter(line => line.includes('WebFetch'));
      expect(warnings).toHaveLength(4);
      expect(warnings[0]).toContain('custom-z:reader');
      expect(warnings.at(-1)).toContain('8 more');
      for (const { webFetch } of many) expect(warnings.join('')).toContain(`custom-x:${webFetch.modelId}`);
    }, { rules: many, ...fallback }, true);
  } finally {
    release();
  }
});

it('does not add favorites to a single-model launch or use its default for a missing target', async () => {
  await launch(async (send, url, token) => {
    const headers = { 'x-api-key': token };
    const menu = await fetch(`${url}/v1/models`, { headers });
    expect(await menu.json()).toMatchObject({ data: [{ id: a.modelId }] });
    const count = await post(Number(new URL(url).port), '/v1/messages/count_tokens', JSON.stringify(page), headers);
    expect(count.status).toBe(200);
    expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-z:reader') });
    expect((await send(turn(page.model))).status).toBe(200);
    expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-x:reader') });
    expect((await send(turn(page.model))).status).toBe(200);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, a.providerId]);
  }, { rules, ...fallback }, true);
});

it('binds a single-model launch before choosing between its model and a missing fallback', async () => {
  await launch(async send => {
    expect((await send(page)).status).toBe(400);
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, a);
    expect(deliveries).toHaveLength(2);
  }, { rules: [{ source: a, webFetch: a }], ...fallback }, true);
});

it('echoes the client model in the stream even for a stock name', async () => {
  await launch(async send => {
    await send(turn(page.model));
    const response = await send({ ...page, model: 'claude-haiku-5-5', stream: true });
    expect(response.status).toBe(200);
    expect(response.text).toContain('claude-haiku-5-5');
    expect(response.text).toContain(x.providerId);
    expect(response.text).toContain('message_stop');
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, x.providerId]);
  });
});

it.each([true, false])('does not expose upstream echoes or change recipients on failure (known: %s)', async known => {
  await launch(async send => {
    if (known) await send(turn(page.model));
    const count = deliveries.length;
    rejectNext = `${text} secret-marker`;
    const error = await send(page);
    expect(error.status).toBe(400);
    expect(deliveries.slice(count).map(entry => entry.provider)).toEqual([known ? x.providerId : z.providerId]);
    expect(error.text).toContain(`${known ? x.providerId : z.providerId}:reader`);
    expect(error.text).toMatch(/rejected.*400/i);
    expect(error.text).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    expect(readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, x);
  });
});

for (const known of [true, false]) {
  it.each(['http', 'early', 'late'])(`keeps the usual page error out of logs but not the reply (known: ${known}, %s)`, async stage => {
    await launch(async send => {
      if (known) await send(turn(modelB));
      partialBeforeError = stage === 'late';
      rejectNext = 'Page-marker Question-marker secret-marker';
      const response = await send({ ...page, stream: stage !== 'http' });
      expect(response.status).toBe(stage === 'late' ? 200 : stage === 'early' ? 502 : 400);
      expect(response.text).toContain(stage === 'late' ? 'event: error' : 'error');
      expect(deliveries.at(-1)?.provider).toBe(a.providerId);
      const error = stage === 'late' ? response.text.split('event: error\ndata: ')[1]! : response.text;
      expect(JSON.parse(error).error.message).toBe('Page-marker Question-marker secret-marker' + (stage === 'http' ? ' (HTTP 400)' : ''));
      expect(readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    }, { rules: rules.slice(0, 1) });
  });
}

it('keeps upstream echoes out of stream errors and trace logs', async () => {
  await launch(async send => {
    await send(turn(page.model));
    rejectNext = `${text} secret-marker`;
    const response = await send({ ...page, stream: true });
    expect(response.text).toContain('error');
    expect(response.text + readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, x.providerId]);
  });
});

it('cancels the chosen upstream and evaluates the next page independently', async () => {
  await bothEndpoints(async (send, url, token) => {
    await send(turn(page.model));
    const controller = new AbortController();
    const closed = new Promise<void>(resolve => { holdNext = resolve; });
    const pending = fetch(`${url}/v1/messages`, { method: 'POST', signal: controller.signal,
      headers: { 'x-api-key': token, 'x-claude-code-session-id': session }, body: JSON.stringify({ ...page, max_tokens: 100 }) });
    try {
      await vi.waitFor(() => expect(deliveries.at(-1)?.provider).toBe(x.providerId));
    } finally {
      controller.abort();
      holdNext = undefined;
    }
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    await send(turn(modelB));
    await expectPage(send, y);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, x.providerId, b.providerId, y.providerId]);
  });
});

it('returns a provider window refusal without retrying the page elsewhere', async () => {
  await bothEndpoints(async send => {
    await send(turn(page.model));
    rejectNext = 'maximum context length exceeded';
    const response = await send(page);
    expect(response.status).toBe(400);
    expect(response.text).toMatch(/prompt is too long: \d+ tokens > \d+ maximum.*custom-x:reader/i);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, x.providerId]);
  });
});

function route(index: number): ProxyRoute {
  const { providerId, modelId } = favorites[index]!;
  const address = servers[index]!.address();
  if (!address || typeof address === 'string') throw new Error('No upstream port');
  return { providerId, catalogModelId: modelId, realModelId: `wire-${modelId}`, aliasId: providerId,
    displayName: providerId, apiKey: 'test', modelFormat: 'openai', npm: '@ai-sdk/openai-compatible',
    upstreamUrl: '', baseURL: `http://127.0.0.1:${address.port}/v1` };
}

async function gateway(target: ProxyRoute, check: (send: Send) => Promise<void>) {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, unknownSource: { webFetch: x } }));
  const start = startProxyCatalog([route(0), route(1), target, route(3)], a.providerId, true,
    undefined, undefined, undefined, undefined,
    { webFetch: readWebFetchRules() });
  await withWebFetchGateway(start, handle => check((body, headers) =>
    post(handle.port, '/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
      'x-api-key': handle.token, 'x-claude-code-session-id': session, ...headers,
    })));
}

async function serverGateway(target: ProxyRoute, check: (send: Send) => Promise<void>) {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, unknownSource: { webFetch: x } }));
  const catalog = createGatewayModelCatalog([route(0), route(1), target, route(3)].map(r => ({
    ...r, id: r.catalogModelId!, name: r.displayName, sourceBackend: r.providerId!, brand: 'Test', isFree: false,
    modelFormat: r.modelFormat ?? 'openai', apiBaseUrl: r.baseURL, upstreamModelId: r.realModelId,
    baseUrl: r.upstreamUrl, authRef: 'test:oauth',
  })), undefined, favorites.map(f => ({ ...f, name: f.providerId })));
  const credential = vi.spyOn(env, 'resolveProviderCredential').mockImplementation(async (_id, _ref, _env, options) =>
    target.refreshToken!(options?.rejectedAccessToken));
  try {
    const start = router.startServer({ host: '127.0.0.1', port: 0, apiKey: 'test', serverPassword: null,
      catalog, webFetch: readWebFetchRules(), debugLogPath: getProxyDebugLogPath(), inferenceLogPath: getInferenceRequestLogPath() });
    await withWebFetchGateway(start, handle => check((body, headers) =>
      post(handle.port, '/anthropic/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
        'x-api-key': 'test', 'x-claude-code-session-id': session, ...headers,
      })));
  } finally {
    credential.mockRestore();
  }
}

const endpoints = [{ name: 'private', start: gateway }, { name: 'server', start: serverGateway }];
const processing = { ...page, model: a.providerId };

it.each([
  [401, /API key/i], [403, /access denied/i],
  [402, /payment required.*402/i], [404, /not found.*404/i],
] as const)('distinguishes a reader %s from the usual route and gateway authentication', async (status, reason) => {
  await bothEndpoints(async send => {
    for (const reader of [z, x, a]) {
      if (reader !== z) expect((await send(turn(reader === x ? page.model : modelB))).status).toBe(200);
      const count = deliveries.length;
      rejectNext = reader === a ? 'ordinary error' : 'Page-marker Question-marker secret-marker';
      rejectionStatus = status;
      const reply = await send(page);
      expect(deliveries.slice(count).map(d => d.provider)).toEqual([reader.providerId]);
      if (reader === a) {
        expect(reply.status).toBe(status);
        expect(JSON.parse(reply.text).error.message).toBe(`ordinary error (HTTP ${status})`);
      } else {
        expect(reply.status).toBe(status === 401 || status === 403 ? 400 : status);
        expect(reply.text).toContain(`${reader.providerId}:reader`);
        expect(reply.text).toMatch(reason);
        expect(reply.text).not.toMatch(/-marker|\/login/);
      }
    }
  }, { rules: rules.slice(0, 1), ...fallback });
});

it.each(endpoints)('$name explains offline page reader and timeout errors without inventing an HTTP status', async ({ start }) => {
  const baseURL = 'http://127.0.0.1/offline/v1';
  const original = globalThis.fetch;
  const offline = vi.fn<typeof fetch>();
  const previous = process.env.CLODEX_UPSTREAM_MAX_RETRIES;
  vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', '0');
  try {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url === `${baseURL}/chat/completions` ? offline(input, init) : original(input, init);
    });
    await start({ ...route(2), baseURL }, async send => {
      for (const [code, reason] of [
        ['ECONNREFUSED', /connection refused/i], ['ENOTFOUND', /resolve.*host/i], ['EAI_AGAIN', /resolve.*host/i],
        ['ETIMEDOUT', /timed out/i], ['UND_ERR_CONNECT_TIMEOUT', /timed out/i],
        ['UND_ERR_HEADERS_TIMEOUT', /timed out/i], ['UND_ERR_BODY_TIMEOUT', /timed out/i],
      ] as const) {
        const cause = Object.assign(new Error(`connect ${code} https://secret-marker.invalid`), { code });
        if (code === 'UND_ERR_BODY_TIMEOUT') {
          const body = new ReadableStream({ start(controller) { controller.error(new TypeError('terminated', { cause })); } });
          offline.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
        } else {
          offline.mockRejectedValue(new TypeError('fetch failed', { cause }));
        }
        const reply = await send(processing);
        expect(offline).toHaveBeenCalledTimes(1);
        offline.mockClear();
        expect(reply.status).toBe(code === 'UND_ERR_BODY_TIMEOUT' ? 200 : 502);
        expect(reply.text).not.toMatch(/HTTP 500|\/login|secret-marker/);
        expect(reply.text).toContain('custom-x:reader');
        expect(reply.text, code).toMatch(reason);
      }
      vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', '1');
      offline.mockResolvedValueOnce(new Response('unavailable', { status: 503, headers: { 'retry-after-ms': '1' } }))
        .mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ETIMEDOUT' }) }));
      const retried = await send(processing);
      expect(offline).toHaveBeenCalledTimes(2);
      expect(retried.status).toBe(502);
      expect(retried.text).toMatch(/custom-x:reader.*timed out/i);
      expect(deliveries).toEqual([]);
      expect((await send(turn(a.providerId))).status).toBe(200);
    });
  } finally {
    vi.unstubAllGlobals();
    vi.stubEnv('CLODEX_UPSTREAM_MAX_RETRIES', previous);
  }
});

it.each(['@ai-sdk/openai-compatible', '@ai-sdk/openai'])('keeps the selected page on the private gateway reader after a redirect (%s)', async npm => {
  const reader = { ...route(2), npm, realModelId: 'gpt-3.5-turbo-instruct' };
  await gateway(reader, async send => {
    expect((await send(turn(a.providerId))).status).toBe(200);
    redirectNext = true;
    const reply = await send(processing);
    expect(deliveries.map(d => d.provider)).toEqual([a.providerId, x.providerId]);
    expect(deliveries[1]).toMatchObject({ model: reader.realModelId, messages: [{ role: 'user', content: text }] });
    expect(reply.status).toBe(502);
    expect((await send(turn(b.providerId))).status).toBe(200);
    await expectPage(send, y, {}, processing);
  });
});

it.each(endpoints)('$name never selects an Anthropic passthrough route as an explicit or fallback target', async ({ start }) => {
  await start({ ...route(2), modelFormat: 'anthropic', upstreamUrl: new URL(route(2).baseURL!).origin }, async send => {
    expect((await send(processing)).status).toBe(400);
    expect((await send(turn(a.providerId))).status).toBe(200);
    expect((await send(processing)).status).toBe(400);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId]);
  });
});

it('refuses Anthropic as a local server reader even on a translated route', async () => {
  const original = globalThis.fetch;
  const external = vi.fn(async () => new Response('unexpected', { status: 403 }));
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith('http://127.0.0.1:') ? original(input, init) : external());
  try {
    for (const baseURL of ['https://api.anthropic.com/v1', 'https://API.ANTHROPIC.COM./v1', 'invalid URL']) {
      await serverGateway({ ...route(2), baseURL }, async send => {
        expect((await send(processing)).status).toBe(400);
        expect((await send(turn(a.providerId))).status).toBe(200);
        expect((await send(processing)).status).toBe(400);
        expect(deliveries.map(d => d.provider)).toEqual([a.providerId]);
        expect(external).not.toHaveBeenCalled();
      });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('binds a passthrough source without logging its page or rewriting the upstream error', async () => {
  vi.stubEnv('CLODEX_LOG_REQUEST_PREVIEW', '1');
  try {
    await serverGateway({ ...route(2), modelFormat: 'anthropic', upstreamUrl: new URL(route(2).baseURL!).origin }, async send => {
      await send(turn(b.providerId));
      expect((await send(turn(x.providerId))).status).toBe(200);
      const log = getInferenceRequestLogPath();
      const start = readFileSync(log, 'utf8').length;
      const message = 'Page-marker Question-marker secret-marker';
      rejectNext = message;
      const response = await send({ ...processing, model: x.providerId });
      expect(response).toMatchObject({ status: 400, text: JSON.stringify({ error: { message } }) });
      expect(deliveries.map(d => d.provider)).toEqual([b.providerId, x.providerId, x.providerId]);
      const entries = readFileSync(log, 'utf8').slice(start);
      expect(entries).toContain('"statusCode":400');
      expect(entries + readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    });
  } finally {
    vi.stubEnv('CLODEX_LOG_REQUEST_PREVIEW', undefined);
  }
});

it('does not inherit an ordinary rule or use the fallback for a Daybreak alias', async () => {
  const source = { providerId: 'openai-oauth', modelId: 'gpt-6-luna' };
  const resolve = makeRouteResolver([{
    id: source.providerId, name: 'OpenAI', apiKey: 'test', authType: 'oauth',
    models: [{ id: source.modelId, upstreamModelId: source.modelId, name: 'Luna', family: 'gpt', brand: 'OpenAI',
      npm: '@ai-sdk/openai', modelFormat: 'openai', cyberAccessPrograms: ['standard', 'daybreak_blue'] }],
  }]);
  const routes = [route(0), resolve(source.providerId, source.modelId)!, route(2), route(4)];
  const aliases = resolveCatalogModelAliases([
    { ...source, name: 'plain' }, { ...source, name: 'special', daybreak: true },
  ], resolve, routes);
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch: x }], ...fallback }));
  const programs: unknown[] = [];
  vi.spyOn(responses, 'createResponsesWebSocketFetch').mockImplementation(() => async (_input, init) => {
    programs.push(JSON.parse(String(init?.body)).access_programs);
    const event = { type: 'response.completed', response: { id: 'resp_test', usage: { input_tokens: 1, output_tokens: 1 } } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const start = startProxyCatalog(routes, a.providerId, false, undefined, undefined, undefined, aliases,
    { webFetch: readWebFetchRules() });
  await withWebFetchGateway(start, async handle => {
    const send: Send = body => post(handle.port, '/v1/messages', JSON.stringify({ ...body, max_tokens: 100 }), {
      'x-api-key': handle.token, 'x-claude-code-session-id': session,
    });
    await expectPage(send, z, {}, processing);
    expect((await send(turn('plain'))).status).toBe(200);
    await expectPage(send, x, {}, processing);
    expect((await send(turn('special'))).status).toBe(200);
    await expectPage(send, a, {}, processing);
    expect(programs).toEqual([undefined, { cyber: 'daybreak_blue' }]);
  });
});

it.each(endpoints)('$name keeps the previous source when a new turn cannot get its credential', async ({ start }) => {
  await start({ ...route(2), authType: 'oauth', refreshToken: async () => null }, async send => {
    expect((await send(turn(b.providerId))).status).toBe(200);
    expect((await send(turn(x.providerId))).status).toBe(401);
    await expectPage(send, y, {}, processing);
  });
});

it('does not bind a refused turn or let an unauthenticated request taint the session', async () => {
  await gateway({ ...route(2), authType: 'oauth', chatGptBackend: 'siwc' }, async send => {
    expect((await send(turn(b.providerId))).status).toBe(200);
    expect((await send(turn(x.providerId))).status).toBe(403);
    expect((await send(processing, { 'x-api-key': 'wrong', 'x-claude-code-request-class': 'subagent' })).status).toBe(401);
    await expectPage(send, y, {}, processing);
  });
});

it.each(endpoints.flatMap(entry => [true, false].map(known => ({ ...entry, known }))))(
  '$name enforces the target client and window before dispatch (known: $known)', async ({ start, known }) => {
  const refreshToken = vi.fn(async () => 'test');
  await start({ ...route(2), authType: 'oauth', chatGptBackend: 'siwc', refreshToken, contextWindow: 1000 }, async send => {
    if (known) await send(turn(a.providerId));
    deliveries.length = 0;
    expect((await send(processing)).status).toBe(403);
    const client = { 'user-agent': 'claude-cli/2' };
    expect(refreshToken).not.toHaveBeenCalled();
    expect(deliveries).toEqual([]);
    await expectPage(send, x, client, processing);
    expect(refreshToken).toHaveBeenCalledOnce();
    // A single page has no compactable history, so the guard measures it but does not refuse it.
    const log = readFileSync(getProxyDebugLogPath(), 'utf8');
    expect(log).toMatch(start === gateway ? /context guard: sending a request for custom-x: .*threshold 500\b/
      : /context guard: sending a request for reader: .*threshold 500\b/);
    expect(log).not.toMatch(/Page-marker|Question-marker/);
  });
});

it.each(endpoints)('$name retries only the chosen OAuth route after a 401 even if another turn arrives', async ({ start }) => {
  const refreshToken = vi.fn(async (rejected?: string) => rejected ? 'fresh' : 'expired');
  const original = globalThis.fetch;
  const attempts: { url: string; model: string; authorization: string | null }[] = [];
  await start({ ...route(2), authType: 'oauth', npm: '@ai-sdk/openai', realModelId: 'gpt-3.5-turbo-instruct', refreshToken }, async send => {
    await send(turn(a.providerId));
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return original(input, init);
      attempts.push({ url: String(input), model: JSON.parse(String(init?.body)).model,
        authorization: new Headers(init?.headers).get('authorization') });
      if (attempts.length === 1) await send(turn(b.providerId));
      return new Response('{"error":{"message":"expired"}}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const reply = await send(processing);
      expect(reply.status).toBe(400);
      expect(reply.text).toMatch(/custom-x:reader.*sign in/i);
      expect(attempts).toEqual(['Bearer expired', 'Bearer fresh'].map(authorization => ({
        url: 'https://chatgpt.com/backend-api/codex/chat/completions', model: 'gpt-3.5-turbo-instruct', authorization,
      })));
      expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId, b.providerId]);
      await expectPage(send, y, {}, processing);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('keeps the chosen reader when approval takes 61 minutes', async () => {
  await bothEndpoints(async send => {
    expect((await send(turn(page.model))).status).toBe(200);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    try {
      await expectPage(send, x);
    } finally {
      now.mockRestore();
    }
  });
});

vi.resetConfig();

it('expires each session after a day of inactivity, including a lost agent ID', () => {
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, ...fallback }));
  const routing = new WebFetchRouting(readWebFetchRules()!);
  const active = { 'x-claude-code-session-id': session };
  const idle = { 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' };
  const lost = { 'x-claude-code-session-id': '33333333-3333-4333-8333-333333333333' };
  const source = turn(page.model);
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    routing.observe(source, active).bind!(a);
    routing.observe(source, idle).bind!(b);
    routing.observe(source, { ...lost, 'x-claude-code-request-class': 'subagent' });
    now.mockReturnValue(86_400_000 - 1);
    expect(routing.observe(page, active).target).toEqual(x);
    expect(routing.observe(source, lost).bind).toBeUndefined();
    now.mockReturnValue(86_400_000);
    expect(routing.observe(page, idle).target).toEqual(z);
    expect(routing.observe(page, active).target).toEqual(x);
    expect(routing.observe(page, lost).target).toEqual(z);
    expect(routing.observe(source, lost).bind).toBeUndefined();
    now.mockReturnValue(2 * 86_400_000);
    routing.observe(source, lost).bind!(b);
    expect(routing.observe(page, lost).target).toEqual(y);
  } finally {
    now.mockRestore();
  }
});

it('bounds agents and sessions, forgets inactive entries and clears state on close', () => {
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, ...fallback }));
  const routing = new WebFetchRouting(readWebFetchRules()!);
  const headers = { 'x-claude-code-session-id': session };
  const source = turn(page.model);
  const id = (i: number) => ({ 'x-claude-code-session-id': `11111111-1111-4111-8111-${String(i).padStart(12, '0')}` });
  routing.observe(source, headers).bind!(a);
  expect(routing.observe(page, headers).target).toEqual(x);
  for (let i = 0; i < 1000; i++) routing.observe(source, { ...headers, 'x-claude-code-agent-id': String(i) }).bind!(b);
  expect(routing.observe(page, headers).target).toEqual(z);
  expect(routing.observe(page, { ...headers, 'x-claude-code-agent-id': '999' }).target).toEqual(y);
  routing.observe(source, headers).bind!(a);
  for (let i = 0; i < 5000; i++) routing.observe(source, id(i)).bind!(b);
  expect(routing.observe(page, headers).target).toEqual(z);
  expect(routing.observe(page, id(4999)).target).toEqual(y);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
  try {
    expect(routing.observe(page, id(4999)).target).toEqual(z);
    routing.observe(source, headers).bind!(a);
    routing.close();
    expect(routing.observe(page, headers).target).toEqual(z);
  } finally {
    now.mockRestore();
  }
});

it.each(['anthropic-custom-a__chat', 'reader-chat'])('sends only the separate page request from %s to the selected provider', async model => {
  await launch(async send => {
    expect((await send(turn(model))).status).toBe(200);
    const response = await send(page);
    expect(response.status, response.text).toBe(200);
    expect(JSON.parse(response.text)).toMatchObject({ model: page.model, content: [{ text: x.providerId }] });
    expect(deliveries).toMatchObject([
      { provider: a.providerId, model: 'wire-chat' },
      { provider: x.providerId, model: 'wire-reader', messages: [{ role: 'user', content: text }] },
    ]);
  });
}, 30_000);
