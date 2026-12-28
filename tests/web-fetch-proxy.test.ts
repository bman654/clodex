import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { savePreferences } from '../src/config.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import * as proxy from '../src/http-proxy/server.js';
import { installParentNoticeSink } from '../src/parent-notice.js';
import { getWebToolsPath } from '../src/paths.js';
import type { ProxyRoute } from '../src/proxy.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { readLiveServerRuntimeState } from '../src/server-runtime.js';
import { getInferenceSessionLogPath, getProxyDebugLogPath } from '../src/trace-log.js';
import { readWebFetchRules } from '../src/web-tools.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { postThroughMitm } from './helpers/translated-gateways.js';
import { startWebFetchCommand, stopWebFetchRun, trackWebFetchStart, withWebFetchGateway } from './helpers/web-fetch-launch.js';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(), findClaudeBinary: () => '/fake/claude', launchClaude: vi.fn(),
}));
vi.mock('../src/patcher.js', async original => ({ ...await original<typeof import('../src/patcher.js')>(), runLaunchPatchCheck: vi.fn() }));
vi.mock('../src/registry/models-dev.js', async original => ({
  ...await original<typeof import('../src/registry/models-dev.js')>(), refreshModelsDevCacheAsync: vi.fn(),
}));
vi.mock('node:https', async original => {
  const actual = await original<typeof import('node:https')>();
  return {
    ...actual,
    request(options: https.RequestOptions, callback: (res: http.IncomingMessage) => void) {
      if (options.hostname !== '127.0.0.1') throw new Error('Unexpected upstream');
      return actual.request({ ...options, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert }, callback);
    },
  };
});

const claude = 'claude-sonnet-5-5';
const haiku = 'claude-haiku-5-5';
const chat = { providerId: 'custom-chat', modelId: 'chat' };
const x = { providerId: 'custom-x', modelId: 'reader' };
const y = { providerId: 'custom-y', modelId: 'reader' };
const z = { providerId: 'custom-z', modelId: 'reader' };
const favorites = [chat, x, y, z];
const rules = [{ source: { anthropicModelId: claude }, webFetch: x }, { source: chat, webFetch: y }];
const fallback = { unknownSource: { webFetch: z } };
const session = '11111111-1111-4111-8111-111111111111';
const text = 'Web page content:\n---\n# Page-marker\n---\nmore\n---\n\nUser request:\nQuestion-marker\n---\nend';
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
const turn = (model: string) => ({ model, messages: [user('read')], tools: [{ name: 'WebFetch', input_schema: { type: 'object' } }] });
const page = { model: haiku, messages: [user(text)], tools: [] };
const deliveries: { provider: string; model: string; messages: unknown[]; bytes: Buffer }[] = [];
const servers: http.Server[] = [];
let port: number | undefined;
let logs: string[] = [];
let failure: string | undefined;
let redirect: { status: number; location?: string } | undefined;
let requestFetch = false;
let holdNext: (() => void) | undefined;

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No upstream port');
  return address.port;
}

function receiver(provider: string): http.RequestListener {
  return async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    const raw = req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;
    const { model, messages, stream } = JSON.parse(raw.toString());
    deliveries.push({ provider, model, messages, bytes });
    if (provider === x.providerId && redirect) {
      res.writeHead(redirect.status, redirect.location ? { Location: redirect.location } : {});
      res.end();
      return;
    }
    if (holdNext) {
      res.once('close', holdNext);
      holdNext = undefined;
      return;
    }
    if (stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = { id: 'chat', created: 1, model, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: provider }, finish_reason: 'stop' }] };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (failure) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: failure } }));
      failure = undefined;
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    if (requestFetch) {
      requestFetch = false;
      const id = `fetch-${provider}`;
      const call = { id, type: 'function', function: { name: 'WebFetch', arguments: '{}' } };
      res.end(JSON.stringify(provider === 'anthropic'
        ? { id: 'msg', model, content: [{ id, type: 'tool_use', name: 'WebFetch', input: {} }] }
        : { id: 'chat', model, created: 1, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] }));
      return;
    }
    res.end(JSON.stringify(provider === 'anthropic'
      ? { id: 'msg', model, content: [{ type: 'text', text: provider }] }
      : { id: 'chat', model, created: 1, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: provider }, finish_reason: 'stop' }] }));
  };
}

beforeAll(async () => {
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('CLODEX_CLAUDE_MOD', '0');
  vi.stubEnv('CLODEX_LOG_REQUEST_PREVIEW', '1');
  vi.stubEnv('CLODEX_CONTEXT_GUARD', 'enforce');
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  const registry = emptyRegistry();
  const now = new Date().toISOString();
  for (const { providerId, modelId } of favorites) {
    const upstream = await listen(http.createServer(receiver(providerId)));
    registry.providers.push({
      id: providerId, name: providerId, enabled: true, templateId: 'custom-openai', addedAt: now,
      authType: 'none', authRef: 'none:anonymous', api: { npm: '@ai-sdk/openai-compatible', url: `http://127.0.0.1:${upstream}/v1` },
      modelsCache: { fetchedAt: now, models: [{
        id: modelId, upstreamModelId: `wire-${modelId}`, name: modelId, modelFormat: 'openai', contextWindow: 200_000,
      }] },
    });
  }
  withRegistryWriteLockSync(() => saveRegistry(registry));
  savePreferences({ favoriteModels: favorites, modelAliases: [{ ...chat, name: 'my-chat' }] });
  const { serverKey, serverCert } = ensureHttpProxyCertificates();
  const native = await listen(https.createServer({ key: serverKey, cert: serverCert }, receiver('anthropic')));
  const start = proxy.startHttpProxy;
  vi.spyOn(proxy, 'startHttpProxy').mockImplementation(async options => {
    const handle = await trackWebFetchStart(() => start({ ...options, port: 0, anthropicOrigin: `https://127.0.0.1:${native}` }));
    port = handle.port;
    logs = [options.inferenceLogPath, options.debugLogPath, options.webSocketDiagnosticsLogPath].filter((path): path is string => !!path);
    return handle;
  });
});

afterEach(async () => {
  await stopWebFetchRun(servers);
  vi.unstubAllGlobals();
  failure = redirect = holdNext = undefined;
  requestFetch = false;
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function launch(command: string, check: () => Promise<void>, config: object = { rules, ...fallback }) {
  port = undefined;
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify(config));
  const args = command === 'claude' ? ['--trace'] : ['--no-discovery', '--ws-diagnostics'];
  await withWebFetchGateway(startWebFetchCommand([command, '--proxy', ...args]), async ({ env }) => {
    expect(port).toBeDefined();
    if (command === 'claude') expect(Number(new URL(env.HTTPS_PROXY!).port)).toBe(port);
    await check();
  });
}

it('advertises WebFetch to wrappers until the proxy restarts, not until the rules file changes', async () => {
  for (const active of [true, false]) {
    writeFileSync(getWebToolsPath(), JSON.stringify(active ? { rules } : {}));
    await withWebFetchGateway(startWebFetchCommand(['server', '--proxy']), async () => {
      writeFileSync(getWebToolsPath(), JSON.stringify(active ? {} : { rules }));
      const state = readLiveServerRuntimeState();
      expect(state?.mode).toBe('proxy');
      expect(state?.webFetch).toBe(active ? true : undefined);
    });
  }
});

function send(body: object, headers: Record<string, string> = {}) {
  return postThroughMitm(port!, JSON.stringify({ max_tokens: 100, ...body }), { 'x-claude-code-session-id': session, ...headers });
}

const agent = { 'x-claude-code-agent-id': 'main', 'x-claude-code-parent-agent-id': 'parent' };
const subagentBilling = [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2; cc_is_subagent=true;' }];
const canonical = 'clodex:custom-chat:chat';
const standard = 'anthropic';

async function expectPage(recipient: string, headers: Record<string, string> = {}, body: object = page) {
  const offset = deliveries.length;
  const response = await send(body, headers);
  expect(response.status, response.text).toBe(200);
  expect(JSON.parse(response.text)).toMatchObject({ model: haiku, content: [{ text: recipient }] });
  expect(deliveries.slice(offset)).toMatchObject([recipient === standard
    ? { provider: standard, model: haiku, messages: page.messages }
    : { provider: recipient, model: 'wire-reader', messages: [{ role: 'user', content: text }] }]);
  return JSON.parse(response.text).content[0].text as string;
}

for (const command of ['claude', 'server']) {
  for (const hints of [true, false]) {
    it.each([true, false])(`${command} switches only after the next turn (hints: ${hints}, second rule: %s)`, async second => {
      await launch(command, async () => {
        const metadata = { user_id: JSON.stringify({ session_id: session }) };
        const mainHeaders = { 'x-claude-code-session-id': '', ...(hints ? { 'x-claude-code-request-class': 'main' } : {}) };
        const aux = { 'x-claude-code-session-id': '', ...(hints ? { 'x-claude-code-request-class': 'auxiliary' } : {}) };
        const messages: unknown[] = [user('read')];
        const ordinary = (model: string) => send({ ...turn(model), messages, metadata }, mainHeaders);
        const b = second ? y.providerId : standard;
        for (const [model, source, recipient] of [[claude, standard, x.providerId], [canonical, chat.providerId, b]] as const) {
          requestFetch = true;
          const response = await ordinary(model);
          expect(response.status).toBe(200);
          const call = JSON.parse(response.text).content[0];
          expect(call).toMatchObject({ type: 'tool_use', name: 'WebFetch', id: `fetch-${source}` });
          if (model === claude) expect((await send({ model: canonical, metadata, messages: [user('probe')] }, aux)).status).toBe(200);
          const content = await expectPage(recipient, aux, { ...page, metadata });
          messages.push({ role: 'assistant', content: [call] }, { role: 'user', content: [
            { type: 'tool_result', tool_use_id: call.id, content }, ...user('next').content,
          ] });
        }
        expect((await ordinary(canonical)).status).toBe(200);
        const result = (source: string, recipient: string) => expect.objectContaining({
          role: 'tool', tool_call_id: `fetch-${source}`, content: expect.stringContaining(recipient),
        });
        expect(deliveries[3]?.messages).toContainEqual(result(standard, x.providerId));
        expect(deliveries[5]?.messages).toContainEqual(result(chat.providerId, b));
        expect(deliveries.map(d => d.provider)).toEqual([standard, chat.providerId, x.providerId, chat.providerId, b, chat.providerId]);
      }, { rules: second ? rules : rules.slice(0, 1), ...fallback });
    });
  }

  it.each(['main', 'subagent', 'workflow'])(`${command} binds %s turns even without WebFetch and clears a previous rule`, async kind => {
    await launch(command, async () => {
      const participant = kind === 'main' ? {} : agent;
      const headers = { ...participant, 'x-claude-code-request-class': kind };
      for (const tools of [turn(claude).tools, undefined, [], [{ name: 'Read', input_schema: { type: 'object' } }]]) {
        expect((await send({ ...turn(claude), tools }, headers)).status).toBe(200);
        await expectPage(x.providerId, participant);
        expect((await send({ ...turn(canonical), tools }, headers)).status).toBe(200);
        await expectPage(standard, participant);
      }
    }, { rules: rules.slice(0, 1), ...fallback });
  });

  it.each([true, false])(`${command} separates concurrent identical pages in either order (agent first: %s)`, async first => {
    await launch(command, async () => {
      for (const [headers, system, pageHeaders = headers] of [
        [agent, undefined], [{ ...agent, 'x-claude-code-request-class': 'subagent' }, undefined], [agent, subagentBilling],
        [{ ...agent, 'x-claude-code-request-class': 'workflow' }, undefined, agent],
      ] as const) {
        const turns = [() => send(turn(claude)), () => send({ ...turn(canonical), system }, headers)];
        const pages = [() => send(page), () => send({ ...page, system }, pageHeaders)];
        if (first) { turns.reverse(); pages.reverse(); }
        for (const call of turns) expect((await call()).status).toBe(200);
        const offset = deliveries.length;
        const replies = await Promise.all(pages.map(call => call()));
        expect(replies.map(reply => JSON.parse(reply.text).content[0].text)).toEqual(first ? [y.providerId, x.providerId] : [x.providerId, y.providerId]);
        const received = deliveries.slice(offset);
        expect(received.map(d => d.provider).sort()).toEqual([x.providerId, y.providerId]);
        for (const delivery of received) {
          expect(delivery.messages).toContainEqual({ role: 'user', content: text });
        }
        expect((await send(turn(haiku), headers)).status).toBe(200);
        await expectPage(standard, pageHeaders);
        await expectPage(x.providerId);
      }
    });
  });

  it.each([true, false])(`${command} keeps Agent Teams readers separate from the main conversation (fallback: %s)`, async configured => {
    await launch(command, async () => {
      const scout = { 'x-claude-code-agent-id': 'scout@session-ae0ecf2d' };
      const writer = { 'x-claude-code-agent-id': 'writer@session-ae0ecf2d' };
      const subagent = { 'x-claude-code-request-class': 'subagent', 'x-claude-code-parent-agent-id': 'parent' };
      expect((await send(turn(claude))).status).toBe(200);
      expect((await send(turn(canonical), { ...scout, ...subagent })).status).toBe(200);
      await expectPage(x.providerId);
      expect((await send(turn(haiku), { ...writer, ...subagent })).status).toBe(200);
      await expectPage(y.providerId, scout);
      await expectPage(standard, writer);
      await expectPage(configured ? z.providerId : standard, { ...scout, 'x-claude-code-session-id': '22222222-2222-4222-8222-222222222222' });
    }, { rules, ...(configured ? fallback : {}) });
  });

  it.each([true, false])(`${command} isolates missing agent IDs and unknown sessions (fallback: %s)`, async configured => {
    await launch(command, async () => {
      const unknown = configured ? z.providerId : standard;
      await expectPage(unknown, { 'x-claude-code-session-id': '' });
      expect((await send(turn(claude))).status).toBe(200);
      await expectPage(unknown, agent);
      for (const id of ['', 'bad id']) {
        const headers = { 'x-claude-code-agent-id': id };
        await expectPage(unknown, headers);
        expect((await send(turn(canonical), headers)).status).toBe(200);
        await expectPage(unknown, headers);
      }
      await expectPage(x.providerId);
      expect((await send(turn(canonical), agent)).status).toBe(200);
      let i = 0;
      for (const hint of ['header', 'billing']) {
        for (const onPage of [true, false]) {
          const headers = { 'x-claude-code-session-id': `22222222-2222-4222-8222-22222222222${i++}` };
          const lost = hint === 'header' ? { ...headers, 'x-claude-code-request-class': 'subagent' } : headers;
          const system = hint === 'billing' ? subagentBilling : [];
          await send(turn(claude), headers);
          await send(turn(canonical), { ...agent, ...headers });
          await expectPage(x.providerId, headers);
          if (onPage) await expectPage(unknown, lost, { ...page, system });
          else expect((await send({ ...turn(canonical), system }, lost)).status).toBe(200);
          await expectPage(unknown, headers);
          await send(turn(canonical), { ...agent, ...headers });
          await expectPage(unknown, { ...agent, ...headers });
          await expectPage(y.providerId, agent);
        }
      }
    }, { rules, ...(configured ? fallback : {}) });
  });

  it.each([true, false])(`${command} preserves the first page and offset parts with at most one leading LF (hints: %s)`, async hints => {
    await launch(command, async () => {
      const part = 'The content below is one part of a longer page: offset 5000\n';
      expect((await send(turn(claude), hints ? { 'x-claude-code-request-class': 'main' } : {})).status).toBe(200);
      for (const [content, recipient] of [
        [text, x.providerId], [part + '\n' + text, x.providerId], ['\n' + text, x.providerId], [part + text, x.providerId],
        ['\n\n' + text, standard], [' ' + text, standard], ['other text\n' + text, standard], ['> ' + text, standard],
        [part + 'quote\n' + text, standard], [part + 'Web page content:\n---\nonly', standard],
      ] as const) {
        const offset = deliveries.length;
        const reply = await send({ ...page, messages: [user(content)] }, hints ? { 'x-claude-code-request-class': 'auxiliary' } : {});
        expect(reply.status, reply.text).toBe(200);
        expect(JSON.parse(reply.text)).toMatchObject({ model: haiku, content: [{ text: recipient }] });
        expect(deliveries.slice(offset), content).toMatchObject([recipient === standard
          ? { provider: standard, model: haiku, messages: [user(content)] }
          : { provider: recipient, model: 'wire-reader', messages: [{ role: 'user', content }] }]);
      }
    });
  });

  it(`${command} leaves a two-message conversation quoting the exact page template on its usual route`, async () => {
    await launch(command, async () => {
      await send(turn(claude));
      const quote = { ...page, model: canonical, messages: [user('read'), user(text)], stream: true };
      const reply = await send(quote);
      expect(reply.status).toBe(200);
      expect(reply.text).toContain(`"text":"${chat.providerId}"`);
      expect(deliveries.map(d => d.provider)).toEqual([standard, chat.providerId]);
      await expectPage(x.providerId);
    });
  });

  it(`${command} leaves incomplete messages on the original route without changing the initiator`, async () => {
    await launch(command, async () => {
      await send(turn(canonical));
      const incomplete = JSON.stringify({ ...turn(claude), messages: [{ role: 'user' }] });
      const response = await postThroughMitm(port!, incomplete, { 'x-claude-code-session-id': session }, '/v1/messages', AbortSignal.timeout(2000));
      expect(response.status).toBe(200);
      expect(deliveries.at(-1)?.bytes.toString()).toBe(incomplete);
      await expectPage(y.providerId);
    });
  });

  it(`${command} preserves raw bytes for normal operations and ignores client-selected targets`, async () => {
    await launch(command, async () => {
      const headers = { 'x-claude-code-session-id': session, 'x-relay-request-id': 'client', 'x-web-fetch-target': x.providerId };
      expect((await send(turn(haiku), headers)).status).toBe(200);
      const normal = [page, { ...page, messages: [user(`quote: ${text}`)] }, { ...page, messages: [user('ordinary')] },
        ...['WebSearch', 'mcp__server__WebFetch'].map(name => ({ ...page, tools: [{ name }] }))];
      for (const body of normal) {
        const bytes = Buffer.from(JSON.stringify(body, null, 2));
        const compressed = gzipSync(bytes);
        const offset = deliveries.length;
        for (const raw of [bytes, compressed]) {
          const response = await postThroughMitm(port!, raw, raw === bytes ? headers : { ...headers, 'content-encoding': 'gzip' });
          expect(response.status).toBe(200);
        }
        expect(deliveries.slice(offset).map(d => d.bytes)).toEqual([bytes, compressed]);
        if (body === page) expect((await send(turn(claude))).status).toBe(200);
      }
      expect((await send(turn(canonical), headers)).status).toBe(200);
      const count = JSON.stringify(page);
      expect((await postThroughMitm(port!, count, headers, '/v1/messages/count_tokens')).status).toBe(200);
      expect(deliveries.at(-1)?.bytes.toString()).toBe(count);
      await send(turn(claude), { ...headers, 'x-claude-code-compaction': 'auto' });
      await expectPage(y.providerId, headers);
      const stream = gzipSync(JSON.stringify({ ...page, max_tokens: 100, stream: true }));
      const reply = await postThroughMitm(port!, stream, { ...headers, 'content-encoding': 'gzip' });
      expect(reply.text).toContain(haiku);
      expect(reply.text).toContain(y.providerId);
      expect(reply.text).toContain('message_stop');
      expect(deliveries.at(-1)).toMatchObject({ provider: y.providerId, messages: [{ role: 'user', content: text }] });
    });
  });

  it(`${command} keeps the proxy's model policy and never reselects the reader by the page model`, async () => {
    await launch(command, async () => {
      await send(turn(claude));
      for (const model of ['claude-future', canonical, 'my-chat']) {
        const reply = await send({ ...page, model });
        expect(reply.status, reply.text).toBe(200);
        expect(JSON.parse(reply.text)).toMatchObject({ model, content: [{ text: x.providerId }] });
      }
      await expectPage(x.providerId);
      expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, x.providerId, x.providerId, x.providerId]);
    });
  });

  it(`${command} keeps the reader's 3xx status without a redirect destination`, async () => {
    await launch(command, async () => {
      await send(turn(claude));
      try {
        for (const status of [300, 307]) {
          redirect = { status };
          expect((await send(page)).status).toBe(status);
        }
        expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, x.providerId]);
      } finally {
        redirect = undefined;
      }
    });
  });

  it.each([307, 308])(`${command} does not follow HTTP %i from a chosen WebFetch reader`, async status => {
    const viaX = { ...page, model: 'clodex:custom-x:reader' };
    const messages = [{ role: 'user', content: text }];
    redirect = { status, location: `${route(2).baseURL}/chat/completions` };
    try {
      await launch(command, async () => {
        expect((await send(viaX)).status).toBe(200);
        expect(deliveries).toMatchObject([{ provider: x.providerId, messages }, { provider: y.providerId, messages }]);
        expect(deliveries[1]?.bytes).toEqual(deliveries[0]?.bytes);
      }, {});
      await launch(command, async () => {
        const start = readFileSync(logs[0]!, 'utf8').length;
        for (const known of [false, true]) {
          if (known) expect((await send(turn(claude))).status).toBe(200);
          const offset = deliveries.length;
          const reply = await send({ ...page, stream: status === 308 });
          expect(deliveries.slice(offset)).toMatchObject([{ provider: x.providerId, model: 'wire-reader', messages }]);
          expect(reply.status).toBe(502);
          expect(reply.text).toContain(`custom-x:reader: Redirect blocked (HTTP ${status})`);
          expect(reply.text).not.toMatch(/Page-marker|Question-marker/);
        }
        const log = readFileSync(logs[0]!, 'utf8').slice(start);
        const errors = log.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event === 'upstream_error');
        expect(errors.map(entry => entry.statusCode)).toEqual([status, status]);
        expect((await send(turn(viaX.model))).status).toBe(200);
        await send(viaX);
        expect(deliveries.slice(-4).map(d => d.provider)).toEqual([x.providerId, y.providerId, x.providerId, y.providerId]);
      }, { rules, unknownSource: { webFetch: x } });
    } finally {
      redirect = undefined;
    }
  });

  it(`${command} warns before processing about a typo and a fallback outside favorites`, async () => {
    const notices: string[] = [];
    const release = installParentNoticeSink(line => notices.push(line));
    savePreferences({ favoriteModels: [chat, x, y] });
    try {
      await launch(command, async () => {
        expect(notices.filter(line => line.includes('WebFetch')).sort()).toEqual([
          expect.stringMatching(/custom-x:typo.*unavailable/),
          expect.stringMatching(/custom-z:reader.*unavailable/),
        ]);
        expect((await send(page)).status).toBe(400);
        expect(deliveries).toEqual([]);
      }, { rules: [{ source: chat, webFetch: { ...x, modelId: 'typo' } }, { source: x, webFetch: y }], ...fallback });
    } finally {
      release();
      savePreferences({ favoriteModels: favorites, modelAliases: [{ ...chat, name: 'my-chat' }] });
    }
  });

  it(`${command} refuses unavailable readers without using the first favorite or Anthropic`, async () => {
    const unavailable = { providerId: x.providerId, modelId: 'missing' };
    await launch(command, async () => {
      expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-x:missing') });
      expect((await send(turn(claude))).status).toBe(200);
      expect(await send(page)).toMatchObject({ status: 400, text: expect.stringContaining('custom-x:missing') });
      expect((await send(turn('my-chat'))).status).toBe(200);
      await expectPage(y.providerId);
      expect(deliveries.map(d => d.provider)).toEqual([standard, chat.providerId, y.providerId]);
    }, { rules: [{ source: { anthropicModelId: claude }, webFetch: unavailable }, rules[1]], unknownSource: { webFetch: unavailable } });
  });

  it(`${command} cancels only the chosen request and evaluates the next page independently`, async () => {
    await launch(command, async () => {
      await send(turn(claude));
      const controller = new AbortController();
      const closed = new Promise<void>(resolve => { holdNext = resolve; });
      const pending = postThroughMitm(port!, JSON.stringify({ ...page, max_tokens: 100 }),
        { 'x-claude-code-session-id': session }, '/v1/messages', controller.signal);
      try {
        await vi.waitFor(() => expect(deliveries.at(-1)?.provider).toBe(x.providerId));
      } finally {
        controller.abort();
        holdNext = undefined;
      }
      await Promise.all([pending, closed]);
      await send(turn('my-chat'));
      await expectPage(y.providerId);
      expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, chat.providerId, y.providerId]);
    });
  });

  it(`${command} does not let an agent tag or an unknown local model bypass a refusal`, async () => {
    await launch(command, async () => {
      await send(turn(canonical), agent);
      expect((await send({ ...turn(claude), messages: [user('[model: my-chat]\nread')] }, agent)).status).toBe(400);
      expect((await send({ ...page, model: 'clodex:missing:model' }, agent)).status).toBe(400);
      expect((await send({ ...page, model: 'missing' }, agent)).status).toBe(400);
      await expectPage(y.providerId, agent);
      expect(deliveries.map(d => d.provider)).toEqual([chat.providerId, y.providerId]);
    });
  });

  it(`${command} caps oversized page requests for both readers without changing the conversation`, async () => {
    await launch(command, async () => {
      await expectPage(z.providerId, {}, { ...page, max_tokens: 128_000 });
      expect((await send({ ...turn(claude), max_tokens: 128_000 })).status).toBe(200);
      for (const max_tokens of [128_000, 32_000, 100]) await expectPage(x.providerId, {}, { ...page, max_tokens });
      expect(deliveries.map(d => JSON.parse(d.bytes.toString()).max_tokens)).toEqual([32_000, 128_000, 32_000, 32_000, 100]);
    });
  });

  it(`${command} reports stalled readers without retrying the page elsewhere`, async () => {
    const total = process.env.CLODEX_UPSTREAM_TOTAL_TIMEOUT_MS;
    const idle = process.env.CLODEX_UPSTREAM_IDLE_TIMEOUT_MS;
    vi.stubEnv('CLODEX_UPSTREAM_TOTAL_TIMEOUT_MS', '60000');
    vi.stubEnv('CLODEX_UPSTREAM_IDLE_TIMEOUT_MS', '10000');
    try {
      await launch(command, async () => {
        for (const reader of [z, x]) {
          if (reader === x) expect((await send(turn(claude))).status).toBe(200);
          const controller = new AbortController();
          const received = once(servers[favorites.indexOf(reader)]!, 'request', { signal: controller.signal });
          holdNext = () => {};
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          try {
            const pending = send({ ...page, stream: reader === x });
            await Promise.race([received, pending]);
            await vi.advanceTimersByTimeAsync(reader === x ? 10_000 : 60_000);
            const reply = await pending;
            expect(reply.status).toBe(502);
            expect(reply.text).toContain(`${reader.providerId}:reader`);
            expect(reply.text).toMatch(/timed out/i);
          } finally {
            controller.abort();
            vi.useRealTimers();
          }
        }
        expect((await send(turn(claude))).status).toBe(200);
        expect(deliveries.map(d => d.provider)).toEqual([z.providerId, standard, x.providerId, standard]);
      });
    } finally {
      vi.stubEnv('CLODEX_UPSTREAM_TOTAL_TIMEOUT_MS', total);
      vi.stubEnv('CLODEX_UPSTREAM_IDLE_TIMEOUT_MS', idle);
    }
  });

  it(`${command} logs the actual reader without previewing pages or echoed errors`, async () => {
    await launch(command, async () => {
      const offset = readFileSync(logs[0]!, 'utf8').length;
      await send(turn(claude));
      const echo = 'Page-marker Question-marker secret-marker';
      failure = echo;
      const response = await send(page);
      expect(response.status).toBe(400);
      expect(response.text).toMatch(/custom-x:reader.*rejected.*400/i);
      expect(response.text).not.toMatch(/Page-marker|Question-marker|secret-marker/);
      failure = echo;
      expect((await send(page, { 'x-claude-code-session-id': '' })).status).toBe(400);
      expect(deliveries.map(d => d.provider)).toEqual(['anthropic', x.providerId, 'anthropic']);
      const log = readFileSync(logs[0]!, 'utf8').slice(offset);
      const requests = log.trim().split('\n').map(line => JSON.parse(line)).filter(entry => !entry.event);
      expect(requests).toMatchObject([
        { modelId: claude, provider: 'anthropic', route: 'passthrough' },
        { modelId: haiku, provider: x.providerId, route: 'translated' },
        { modelId: haiku, provider: 'anthropic', route: 'passthrough' },
      ]);
      expect(logs).toHaveLength(2);
      expect(log + readFileSync(logs[1]!, 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker|subscription-oauth-token/);
    }, { rules });
  });

  it(`${command} sends identical Haiku pages only to the Claude and Clodex initiators' respective readers`, async () => {
    await launch(command, async () => {
      for (const [model, recipient] of [[claude, x], ['my-chat', y]] as const) {
        expect((await send(turn(model))).status).toBe(200);
        const response = await send(page);
        expect(response.status, response.text).toBe(200);
        expect(JSON.parse(response.text)).toMatchObject({ model: haiku, content: [{ text: recipient.providerId }] });
      }
      const messages = [{ role: 'user', content: text }];
      expect(deliveries).toMatchObject([
        { provider: 'anthropic', model: claude }, { provider: x.providerId, model: 'wire-reader', messages },
        { provider: chat.providerId, model: 'wire-chat' }, { provider: y.providerId, model: 'wire-reader', messages },
      ]);
    });
  });
}

function route(index: number): ProxyRoute {
  const { providerId, modelId } = favorites[index]!;
  const address = servers[index]!.address();
  if (!address || typeof address === 'string') throw new Error('No upstream port');
  return { aliasId: `clodex:${providerId}:${modelId}`, providerId, catalogModelId: modelId, realModelId: `wire-${modelId}`,
    displayName: providerId, modelFormat: 'openai', apiKey: 'test', upstreamUrl: '',
    npm: '@ai-sdk/openai-compatible', baseURL: `http://127.0.0.1:${address.port}/v1` };
}

async function gateway(routes: ProxyRoute[], check: () => Promise<void>, inferenceLogPath?: string) {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, unknownSource: { webFetch: x } }));
  const start = proxy.startHttpProxy({ routes, debug: true, inferenceLogPath, webFetch: readWebFetchRules() });
  await withWebFetchGateway(start, check);
}

it('hides page errors in the adapter log while relaying Anthropic-compatible responses verbatim', async () => {
  const log = getInferenceSessionLogPath();
  const passthrough = { ...route(1), modelFormat: 'anthropic' as const, upstreamUrl: new URL(route(1).baseURL!).origin };
  await gateway([passthrough], async () => {
    expect((await send(turn(haiku))).status).toBe(200);
    for (const [body, message] of [
      [{ ...page, model: passthrough.aliasId }, 'Page-marker Question-marker secret-marker'],
      [turn(passthrough.aliasId), 'ordinary-error'],
    ] as const) {
      failure = message;
      const response = await send(body);
      expect(response.status).toBe(400);
      expect(response.text).toBe(JSON.stringify({ error: { message } }));
    }
    expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, x.providerId]);
    const records = readFileSync(log, 'utf8');
    const errors = records.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event === 'upstream_error');
    expect(errors).toMatchObject([
      { provider: x.providerId, route: 'passthrough', statusCode: 400 },
      { provider: x.providerId, route: 'passthrough', statusCode: 400, errorContent: expect.stringContaining('ordinary-error') },
    ]);
    expect(records + readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/Page-marker|Question-marker|secret-marker/);
  }, log);
});

it('consumes only the proxy-generated decision once, without rewriting the request body', async () => {
  deliveries.length = 0;
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules, ...fallback }));
  const bodies: string[] = [];
  const ids: string[] = [];
  const start = proxy.startHttpProxy({
    routes: [route(0), route(1), route(3)], webFetch: readWebFetchRules(),
    adapterRequest: ((options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
      const headers = options.headers as http.OutgoingHttpHeaders;
      ids.push(String(headers['x-relay-request-id']));
      if (ids.length === 2) headers['x-relay-request-id'] = ids[0];
      const req = http.request(options, callback);
      const end = req.end.bind(req);
      req.end = ((body: Buffer) => { bodies.push(body.toString()); return end(body); }) as typeof req.end;
      return req;
    }) as typeof http.request,
  });
  await withWebFetchGateway(start, async handle => {
    await send(turn(claude));
    const payload = JSON.stringify({ ...page, max_tokens: 100 }, null, 2);
    const headers = { 'x-claude-code-session-id': session, 'x-relay-request-id': 'client' };
    const processPage = (signal?: AbortSignal) => postThroughMitm(handle.port, payload, headers, '/v1/messages', signal);
    const controller = new AbortController();
    const closed = new Promise<void>(resolve => { holdNext = resolve; });
    const first = processPage(controller.signal);
    try {
      await vi.waitFor(() => expect(deliveries.at(-1)?.provider).toBe(x.providerId));
      expect((await processPage()).status).toBe(400);
    } finally {
      controller.abort();
      holdNext = undefined;
      await Promise.all([first, closed]);
    }
    expect((await processPage()).status).toBe(200);
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain('client');
    expect(bodies).toEqual([payload, payload, payload]);
    expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, x.providerId]);
  });
});

it('refuses the Anthropic API as a reader even behind an OpenAI-compatible route', async () => {
  const attempt = vi.fn(async () => new Response('{}', { status: 400 }));
  vi.stubGlobal('fetch', attempt);
  try {
    for (const baseURL of ['https://api.anthropic.com/v1', 'https://API.ANTHROPIC.COM./v1', 'invalid URL']) {
      await gateway([{ ...route(1), baseURL }], async () => {
        const response = await send(page);
        expect(response.status).toBe(400);
        expect(attempt).not.toHaveBeenCalled();
        expect(deliveries).toEqual([]);
      });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('never sends an assigned page to Anthropic without an adapter or with a passthrough target', async () => {
  const passthrough = { ...route(1), modelFormat: 'anthropic' as const, upstreamUrl: new URL(route(1).baseURL!).origin };
  for (const routes of [[], [passthrough]]) {
    await gateway(routes, async () => {
      expect((await send(page)).status).toBe(400);
      expect((await send(turn(claude))).status).toBe(200);
      expect((await send(page)).status).toBe(400);
      expect(deliveries.map(d => d.model)).toEqual([claude]);
    });
  }
});

it('checks the selected client and window, and never binds a refused source', async () => {
  const refreshToken = vi.fn(async () => 'test');
  const target = { ...route(1), authType: 'oauth' as const, chatGptBackend: 'siwc' as const, refreshToken, contextWindow: 1000 };
  await gateway([route(0), target, route(2)], async () => {
    expect((await send(page)).status).toBe(403);
    expect(deliveries).toEqual([]);
    await send(turn(claude));
    expect((await send(page)).status).toBe(403);
    expect((await send(turn(target.aliasId))).status).toBe(403);
    expect(refreshToken).not.toHaveBeenCalled();
    await expectPage(x.providerId, { 'user-agent': 'claude-cli/2' });
    expect(refreshToken).toHaveBeenCalledOnce();
    expect(readFileSync(getProxyDebugLogPath(), 'utf8')).toMatch(/context guard: sending a request for clodex:custom-x:reader: .*threshold 500\b/);
    failure = 'maximum context length exceeded';
    const reply = await send(page, { 'user-agent': 'claude-cli/2' });
    expect(reply.status).toBe(400);
    expect(reply.text).toMatch(/prompt is too long: \d+ tokens > \d+ maximum.*custom-x:reader/i);
    expect(deliveries.map(d => d.provider)).toEqual([standard, x.providerId, x.providerId]);
    expect((await send(turn(canonical))).status).toBe(200);
    await expectPage(y.providerId);
  });
});

it('keeps OAuth attempts on the same reader across a concurrent change of initiator', async () => {
  const refreshToken = vi.fn(async (rejected?: string) => rejected ? 'fresh' : 'expired');
  const target = { ...route(1), authType: 'oauth' as const, npm: '@ai-sdk/openai', realModelId: 'gpt-3.5-turbo-instruct', refreshToken };
  const original = globalThis.fetch;
  const attempts: { url: string; model: string; authorization: string | null }[] = [];
  await gateway([route(0), target, route(2)], async () => {
    await send(turn(claude));
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return original(input, init);
      attempts.push({ url: String(input), model: JSON.parse(String(init?.body)).model,
        authorization: new Headers(init?.headers).get('authorization') });
      if (attempts.length === 1) await send(turn(canonical));
      return new Response('{"error":{"message":"expired"}}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const reply = await send(page);
      expect(reply.status).toBe(400);
      expect(reply.text).toMatch(/custom-x:reader.*sign in/i);
      expect(attempts).toEqual(['Bearer expired', 'Bearer fresh'].map(authorization => ({
        url: 'https://chatgpt.com/backend-api/codex/chat/completions', model: target.realModelId, authorization,
      })));
      await expectPage(y.providerId);
      expect(deliveries.map(d => d.provider)).toEqual([standard, chat.providerId, y.providerId]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
