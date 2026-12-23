import { select } from '@clack/prompts';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { makeRouteResolver, resolveCatalogModelAliases } from '../src/catalog.js';
import * as responses from '../src/oauth/responses-websocket.js';
import { main } from '../src/cli.js';
import { savePreferences } from '../src/config.js';
import { launchClaude } from '../src/launch.js';
import { getWebToolsPath } from '../src/paths.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { getProxyDebugLogPath } from '../src/trace-log.js';
import { WebFetchRouting } from '../src/web-fetch.js';
import { readWebFetchRules } from '../src/web-tools.js';
import { post } from './helpers/translated-gateways.js';

vi.mock('@clack/prompts', async original => ({ ...await original<typeof import('@clack/prompts')>(), select: vi.fn() }));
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
const deliveries: { provider: string; model: string; messages: unknown[] }[] = [];
const servers: ReturnType<typeof createServer>[] = [];
let rejectNext: string | undefined;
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
  vi.stubEnv('CLODEX_CLAUDE_MOD', '0');
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  const registry = emptyRegistry();
  const now = new Date().toISOString();
  for (const { providerId, modelId } of favorites) {
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { model, messages, stream } = JSON.parse(raw);
      deliveries.push({ provider: providerId, model, messages });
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
        res.writeHead(400, { 'Content-Type': 'application/json' });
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
    vi.mocked(launchClaude).mockImplementationOnce(async env => {
      const port = Number(new URL(env.ANTHROPIC_BASE_URL!).port);
      await check((body, headers) => post(port, '/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
        'x-api-key': env.ANTHROPIC_API_KEY!, 'x-claude-code-session-id': session, ...headers,
      }), env.ANTHROPIC_BASE_URL!, env.ANTHROPIC_API_KEY!);
      return 0;
    });
    const args = single ? ['--provider', a.providerId, '--model', a.modelId] : [];
    expect(await main(['claude', '--endpoint', '--trace', ...args])).toBe(0);
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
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

it.each([true, false])('separates identical concurrent pages in either order (agent first: %s)', async first => {
  await launch(async send => {
    for (const headers of [agent, { ...agent, 'x-claude-code-request-class': 'subagent' }]) {
      const calls = [() => send(turn(page.model)), () => send(turn(modelB), headers)];
      if (first) calls.reverse();
      for (const call of calls) expect((await call()).status).toBe(200);
      const count = deliveries.length;
      const pages = [() => send(page), () => send(page, headers)];
      if (first) pages.reverse();
      const replies = await Promise.all(pages.map(call => call()));
      expect(replies.map(reply => JSON.parse(reply.text).content[0].text)).toEqual(first ? [y.providerId, x.providerId] : [x.providerId, y.providerId]);
      expect(deliveries.slice(count).map(entry => entry.provider).sort()).toEqual([x.providerId, y.providerId]);
    }
  });
});

it.each([true, false])('uses the fallback only for unknown sources (configured: %s)', async configured => {
  await launch(async send => {
    const unknown = configured ? z : a;
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, unknown, agent);
    await expectPage(send, unknown, { 'x-claude-code-agent-id': 'bad id' });
    await expectPage(send, unknown, { 'x-claude-code-session-id': '' });
    expect((await send(turn(modelB), agent)).status).toBe(200);
    await expectPage(send, a, agent);
    await expectPage(send, x);
  }, { rules: rules.slice(0, 1), ...(configured ? fallback : {}) });
});

for (const hints of [true, false]) {
  it.each([true, false])(`only the next turn changes recipients during a switch (hints: ${hints}, second rule: %s)`, async second => {
    await launch(async send => {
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

it('keeps quotes, other tools, probes and compaction off the page route and out of the binding', async () => {
  await launch(async send => {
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
    await send(page, { 'x-claude-code-request-class': 'main' });
    expect(deliveries.at(-1)?.provider).toBe(a.providerId);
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
      await launch(async send => {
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

it('does not add favorites to a single-model launch or use its default for a missing target', async () => {
  await launch(async (send, url, token) => {
    const headers = { 'x-api-key': token };
    const menu = await fetch(`${url}/v1/models`, { headers });
    expect(await menu.json()).toMatchObject({ data: [{ id: a.modelId }] });
    const count = await post(Number(new URL(url).port), '/v1/messages/count_tokens', JSON.stringify(page), headers);
    expect(count.status).toBe(200);
    expect((await send(page)).status).toBe(400);
    expect((await send(turn(page.model))).status).toBe(200);
    expect((await send(page)).status).toBe(400);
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
    expect(error.text).toContain('WebFetch target request failed');
    expect(error.text).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    expect(readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
    expect((await send(turn(page.model))).status).toBe(200);
    await expectPage(send, x);
  });
});

for (const known of [true, false]) {
  it.each(['http', 'early', 'late'])(`hides page echoes on the unchanged route (known: ${known}, %s)`, async stage => {
    await launch(async send => {
      if (known) await send(turn(modelB));
      partialBeforeError = stage === 'late';
      rejectNext = 'Page-marker Question-marker secret-marker';
      const response = await send({ ...page, stream: stage !== 'http' });
      expect(response.status).toBe(stage === 'late' ? 200 : stage === 'early' ? 502 : 400);
      expect(response.text).toContain(stage === 'late' ? 'event: error' : 'error');
      expect(deliveries.at(-1)?.provider).toBe(a.providerId);
      expect(response.text + readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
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
  await launch(async (send, url, token) => {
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
  await launch(async send => {
    await send(turn(page.model));
    rejectNext = 'maximum context length exceeded';
    const response = await send(page);
    expect(response.status).toBe(400);
    expect(response.text).toMatch(/prompt is too long/i);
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
  const handle = await startProxyCatalog([route(0), route(1), target, route(3)], a.providerId, true,
    undefined, undefined, undefined, undefined,
    { webFetch: readWebFetchRules() });
  try {
    await check((body, headers) => post(handle.port, '/v1/messages', JSON.stringify({ max_tokens: 100, ...body }), {
      'x-api-key': handle.token, 'x-claude-code-session-id': session, ...headers,
    }));
  } finally {
    handle.close();
  }
}

const processing = { ...page, model: a.providerId };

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

it('never selects an Anthropic passthrough route as an explicit or fallback target', async () => {
  await gateway({ ...route(2), modelFormat: 'anthropic', upstreamUrl: new URL(route(2).baseURL!).origin }, async send => {
    expect((await send(processing)).status).toBe(400);
    expect((await send(turn(a.providerId))).status).toBe(200);
    expect((await send(processing)).status).toBe(400);
    expect(deliveries.map(entry => entry.provider)).toEqual([a.providerId]);
  });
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
  const handle = await startProxyCatalog(routes, a.providerId, false, undefined, undefined, undefined, aliases,
    { webFetch: readWebFetchRules() });
  const programs: unknown[] = [];
  const transport = vi.spyOn(responses, 'createResponsesWebSocketFetch').mockImplementation(() => async (_input, init) => {
    programs.push(JSON.parse(String(init?.body)).access_programs);
    const event = { type: 'response.completed', response: { id: 'resp_test', usage: { input_tokens: 1, output_tokens: 1 } } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const send: Send = body => post(handle.port, '/v1/messages', JSON.stringify({ ...body, max_tokens: 100 }), {
    'x-api-key': handle.token, 'x-claude-code-session-id': session,
  });
  try {
    await expectPage(send, z, {}, processing);
    expect((await send(turn('plain'))).status).toBe(200);
    await expectPage(send, x, {}, processing);
    expect((await send(turn('special'))).status).toBe(200);
    await expectPage(send, a, {}, processing);
    expect(programs).toEqual([undefined, { cyber: 'daybreak_blue' }]);
  } finally {
    transport.mockRestore();
    handle.close();
  }
});

it('keeps the previous source when a new turn cannot get its credential', async () => {
  await gateway({ ...route(2), authType: 'oauth', refreshToken: async () => null }, async send => {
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

it.each([true, false])('enforces the target client and window before dispatch (known: %s)', async known => {
  const refreshToken = vi.fn(async () => 'test');
  await gateway({ ...route(2), authType: 'oauth', chatGptBackend: 'siwc', refreshToken, contextWindow: 1000 }, async send => {
    if (known) await send(turn(a.providerId));
    deliveries.length = 0;
    expect((await send(processing)).status).toBe(403);
    const client = { 'user-agent': 'claude-cli/2' };
    expect(refreshToken).not.toHaveBeenCalled();
    expect(deliveries).toEqual([]);
    await expectPage(send, x, client, processing);
    expect(refreshToken).toHaveBeenCalledOnce();
    // A single page has no compactable history, so the guard measures it but does not refuse it.
    expect(readFileSync(getProxyDebugLogPath(), 'utf8')).toMatch(/context guard: sending a request for custom-x: .*threshold 500\b/);
  });
});

it('retries only the chosen OAuth route after a 401 even if another turn arrives', async () => {
  const refreshToken = vi.fn(async (rejected?: string) => rejected ? 'fresh' : 'expired');
  const original = globalThis.fetch;
  const attempts: { url: string; model: string; authorization: string | null }[] = [];
  await gateway({ ...route(2), authType: 'oauth', npm: '@ai-sdk/openai', realModelId: 'gpt-3.5-turbo-instruct', refreshToken }, async send => {
    await send(turn(a.providerId));
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return original(input, init);
      attempts.push({ url: String(input), model: JSON.parse(String(init?.body)).model,
        authorization: new Headers(init?.headers).get('authorization') });
      if (attempts.length === 1) await send(turn(b.providerId));
      return new Response('{"error":{"message":"expired"}}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      expect((await send(processing)).status).toBe(401);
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
});
