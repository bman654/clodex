// Each gateway that publishes a bridge file for clodex's Claude Code mod, checked against what that
// same gateway actually serves. The file must be built from the map the request handler closes
// over: every key it lists as served is answered by the real handler and routed by the real mod,
// every key it lists as unavailable is refused by both, and an id it leaves out gets the same
// verdict from the mod and from the gateway. Only the upstreams and model generation are fakes.

import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { register as sourceRegister } from '../claude-mod/hooks/register.js';
import { routeLookupKey, type RouteLookup } from '../claude-mod/hooks/tag.js';
import { CLAUDE_MOD_ID_PLACEHOLDER } from '../scripts/build-claude-mod.mjs';
import { bridgeFilePath, readBridgeSeed, type BridgeFile, type BridgeRoute } from '../src/claude-mod-bridge.js';
import {
  makeRouteResolver,
  resolveCatalogModelAliases,
  singleModelAliases,
  singleModelSdkRoute,
} from '../src/catalog.js';
import { startProxy, startProxyCatalog } from '../src/proxy.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { buildConfiguredHttpProxyOptions } from '../src/http-proxy/index.js';
import { buildHttpProxyRoutes } from '../src/http-proxy/routes.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { generateAnthropicResponse } from '../src/sdk-adapter.js';
import type { LocalProvider, ModelAlias } from '../src/types.js';

const server = vi.hoisted(() => ({ handle: null as null | { port: number } }));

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
vi.mock('../src/provider-catalog.js', async original => ({
  ...await original<typeof import('../src/provider-catalog.js')>(),
  fetchProviderCatalog: vi.fn(async () => PROVIDERS()),
  resolveLocalProviderApiKey: vi.fn(async () => 'tok'),
}));
vi.mock('../src/server/router.js', async original => {
  const actual = await original<typeof import('../src/server/router.js')>();
  return {
    ...actual,
    startServer: vi.fn(async (options: Parameters<typeof actual.startServer>[0]) => {
      const handle = await actual.startServer(options);
      server.handle = handle;
      return handle;
    }),
  };
});

// ── Upstreams ──────────────────────────────────────────────────────────

/** Model ids an Anthropic-format provider upstream was asked for. */
const providerReceived: string[] = [];
/** Model ids the fake Anthropic origin (proxy mode's passthrough) was asked for. */
const anthropicReceived: string[] = [];

function answer(log: string[]): http.RequestListener {
  return async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const model = (JSON.parse(Buffer.concat(chunks).toString() || '{}') as { model?: string }).model ?? '';
    log.push(model);
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  };
}

let providerUpstream: http.Server;
let providerUrl = '';
let anthropicOrigin: https.Server;
let anthropicOriginPort = 0;

async function listen(s: net.Server): Promise<number> {
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return (s.address() as net.AddressInfo).port;
}

/** Every request that reached a model: an Anthropic-format provider, or a translated generation. */
const upstreamAttempts = (): number => providerReceived.length + vi.mocked(generateAnthropicResponse).mock.calls.length;

// ── Configuration ──────────────────────────────────────────────────────

const DAYBREAK_REASON = "Daybreak isn't available for gpt-6-sol on this ChatGPT account";

function PROVIDERS(): LocalProvider[] {
  const anthropicModel = (id: string, contextWindow: number) => ({
    id, upstreamModelId: id, name: id, family: 'test', brand: 'Other',
    modelFormat: 'anthropic' as const, baseUrl: providerUrl, contextWindow,
  });
  return [
    {
      id: 'test-provider', name: 'Test Provider', apiKey: 'provider-key',
      models: [
        anthropicModel('plain-model', 200_000),
        anthropicModel('review-model', 300_000),
        anthropicModel('extra-model', 400_000),
      ],
    },
    {
      id: 'openai-oauth', name: 'OpenAI (ChatGPT)', apiKey: 'tok', authType: 'oauth',
      models: [{
        id: 'gpt-6-sol', upstreamModelId: 'gpt-6-sol', name: 'GPT-6 Sol', family: 'gpt', brand: 'OpenAI',
        modelFormat: 'openai', npm: '@ai-sdk/openai', contextWindow: 1_050_000,
        cyberAccessPrograms: ['standard'],
      }, {
        // The account has Daybreak for this one, so its Daybreak alias is served as a copy.
        id: 'gpt-6-luna', upstreamModelId: 'gpt-6-luna', name: 'GPT-6 Luna', family: 'gpt', brand: 'OpenAI',
        modelFormat: 'openai', npm: '@ai-sdk/openai', contextWindow: 272_000,
        cyberAccessPrograms: ['standard', 'daybreak_blue'],
      }],
    },
  ];
}

/**
 * An alias (`sol`), a Daybreak alias the account lacks, an alias for another model, one off-catalog,
 * and a Daybreak alias the account has (`luna-blue`) beside a plain one for the same model.
 */
const ALIASES: ModelAlias[] = [
  { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-6-sol' },
  { name: 'sol-blue', providerId: 'openai-oauth', modelId: 'gpt-6-sol', daybreak: true },
  { name: 'luna', providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
  { name: 'luna-blue', providerId: 'openai-oauth', modelId: 'gpt-6-luna', daybreak: true },
  { name: 'review', providerId: 'test-provider', modelId: 'review-model' },
  { name: 'extra', providerId: 'test-provider', modelId: 'extra-model' },
];
/** The switch menu and proxy mode serve these; `extra-model` is configured but not a favourite. */
const FAVORITES = [
  { providerId: 'test-provider', modelId: 'plain-model' },
  { providerId: 'test-provider', modelId: 'review-model' },
  { providerId: 'openai-oauth', modelId: 'gpt-6-sol' },
  { providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
];

// ── Senders ────────────────────────────────────────────────────────────

interface Reply { status: number; body: { error?: { message?: string } } }

const AGENT = { 'x-claude-code-agent-id': 'a4aa0e2850d1d0a1d' };

function body(model: string): Record<string, unknown> {
  return { model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: 'Review.' }] }] };
}

function post(port: number, path: string, headers: Record<string, string>, payloadBody: unknown): Promise<Reply> {
  const payload = JSON.stringify(payloadBody);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...AGENT, ...headers },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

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

/** Claude Code in proxy mode: CONNECT api.anthropic.com, TLS to the MITM, then the request. */
async function postThroughMitm(proxyPort: number, payloadBody: unknown): Promise<Reply> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let connectReply = Buffer.alloc(0);
  while (!connectReply.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    connectReply = Buffer.concat([connectReply, chunk]);
  }
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
  await once(secure, 'secureConnect');
  let raw = '';
  // The MITM holds the tunnel open after its reply, so a reply is read to its end, not to close.
  const complete = new Promise<void>(resolve => {
    const done = () => {
      const split = raw.indexOf('\r\n\r\n');
      if (split < 0) return false;
      const head = raw.slice(0, split);
      const length = /content-length: (\d+)/i.exec(head);
      const rest = Buffer.byteLength(raw.slice(split + 4));
      return length ? rest >= Number(length[1]) : raw.endsWith('\r\n0\r\n\r\n');
    };
    secure.on('data', chunk => {
      raw += chunk.toString();
      if (done()) resolve();
    });
    secure.on('close', () => resolve());
  });
  const payload = JSON.stringify(payloadBody);
  secure.write([
    'POST /v1/messages?beta=true HTTP/1.1', 'Host: api.anthropic.com', 'Authorization: Bearer subscription-token',
    'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(payload)}`, 'Connection: close',
    ...Object.entries(AGENT).map(([name, value]) => `${name}: ${value}`), '', '',
  ].join('\r\n') + payload);
  await complete;
  secure.destroy();
  const split = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, split);
  return { status: Number(head.split(' ')[1]), body: JSON.parse(dechunk(head, raw.slice(split + 4))) };
}

// ── The mod, driven through a fake engine over the real file system ────

type Hook = (...args: unknown[]) => unknown;
interface Next { (arg: unknown): Promise<unknown>; called: boolean; calls: unknown[] }

function hooks(): Map<string, Hook> {
  const found = new Map<string, Hook>();
  const on = (event: string, matcherOrHook: unknown, maybeHook?: unknown) => {
    found.set(event, (maybeHook ?? matcherOrHook) as Hook);
    return { catch: () => undefined };
  };
  (sourceRegister as unknown as (on: unknown) => unknown)(on);
  return found;
}
const HOOKS = hooks();

function makeNext(result: (arg: unknown) => unknown = arg => ({ passed: arg })): Next {
  const next = (async (arg: unknown) => {
    next.calls.push(arg);
    next.called = true;
    return result(arg);
  }) as Next;
  next.called = false;
  next.calls = [];
  return next;
}

function engine(env: Map<string, string>) {
  return {
    env: {
      get: async (name: string) => env.get(name),
      set: async (name: string, value: string | undefined) => {
        if (value === undefined) env.delete(name);
        else env.set(name, value);
      },
    },
    fs: { read: async (path: string) => readFileSync(path, 'utf8') },
    process: {
      run: async (argv: readonly string[]) => {
        expect(argv.slice(0, 2)).toEqual(['/bin/kill', '-0']);
        try {
          process.kill(Number(argv[2]), 0);
          return { exitCode: 0, stderr: '' };
        } catch (err) {
          return { exitCode: 1, stderr: String((err as Error).message) };
        }
      },
    },
    session: { model: async () => undefined },
    // A session with no settings: every source answers an empty object.
    settings: { read: async () => ({}) },
    ui: { toast: () => undefined },
  };
}

type ModVerdict = { kind: 'routed'; model: string } | { kind: 'passed' } | { kind: 'denied'; text: string };

async function spawn(env: Map<string, string>, prompt: string, model?: string): Promise<ModVerdict> {
  const next = makeNext();
  const result = await HOOKS.get('agent.spawn')!(engine(env), { prompt, model, fork: false, resume: undefined }, next);
  if (!next.called) return { kind: 'denied', text: (result as { deny: string }).deny };
  const passed = next.calls[0] as { model?: string; prompt: string };
  return passed.prompt === prompt && passed.model === model ? { kind: 'passed' } : { kind: 'routed', model: passed.model! };
}

async function describeAgentTool(env: Map<string, string>): Promise<string> {
  const next = makeNext(() => ({ description: 'BASE' }));
  const result = await HOOKS.get('tool.describe')!(engine(env), { tool: 'Agent' }, next);
  return (result as { description: string }).description;
}

// ── Producers ──────────────────────────────────────────────────────────

interface Running {
  port: number;
  /** The session variables the launcher sets that the mod reads for this gateway's port. */
  sessionEnv: Record<string, string>;
  send(model: string): Promise<Reply>;
  close(): Promise<void>;
}

interface Producer {
  name: string;
  mode: 'endpoint' | 'proxy';
  /** How the gateway finds a request's id among its keys. */
  lookup: RouteLookup;
  /** Keys served by one route (an alias and its target): their identities are equal. */
  sameRoute: [string, string][];
  /** A Daybreak alias's copy and its plain target: their identities differ. */
  daybreakCopy: [string, string][];
  start(): Promise<Running>;
  /** Every key the file must hold: `true` advertised, `false` accepted quietly, a string refused. */
  expected: Record<string, boolean | RegExp>;
  /** Ids outside the file whose verdict the mod and the gateway must agree on, with that verdict. */
  unlisted: Record<string, 'served' | 'refused'>;
}

const endpointRunning = (port: number, token: string, close: () => void, path = ''): Running => ({
  port,
  sessionEnv: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}${path}` },
  send: model => post(port, `${path}/v1/messages`, token ? { 'x-api-key': token } : {}, body(model)),
  close: async () => close(),
});

const NOT_IN_LAUNCH = /it is configured, but this launch serves only clodex:openai-oauth:gpt-6-sol/;
const ROUTE_UNAVAILABLE = /its route is unavailable in this launch/;

const switchMenu: Producer = {
  name: 'clodex claude --endpoint switch menu (startProxyCatalog)',
  mode: 'endpoint',
  lookup: 'route-id',
  sameRoute: [
    ['sol', 'anthropic-openai-oauth__gpt-6-sol'],
    ['review', 'anthropic-test-provider__review-model'],
    ['luna', 'anthropic-openai-oauth__gpt-6-luna'],
  ],
  daybreakCopy: [['luna-blue', 'anthropic-openai-oauth__gpt-6-luna']],
  async start() {
    const resolve = makeRouteResolver(PROVIDERS());
    const routes = FAVORITES.map(f => resolve(f.providerId, f.modelId)!);
    const handle = await startProxyCatalog(
      routes, routes[0]!.aliasId, false, undefined, undefined, undefined,
      resolveCatalogModelAliases(ALIASES, resolve, routes),
    );
    return endpointRunning(handle.port, handle.token, handle.close);
  },
  expected: {
    'anthropic-test-provider__plain-model': true,
    // A route an alias names is shown by the alias only.
    'anthropic-test-provider__review-model': false,
    'anthropic-openai-oauth__gpt-6-sol': false,
    'anthropic-openai-oauth__gpt-6-luna': false,
    sol: true,
    review: true,
    luna: true,
    'luna-blue': true,
    'sol-blue': new RegExp(DAYBREAK_REASON),
    extra: ROUTE_UNAVAILABLE,
  },
  unlisted: { gone: 'refused', 'claude-haiku-5-5': 'served', 'clodex:test-provider:extra-model': 'refused' },
};

const singleModel: Producer = {
  name: 'clodex claude --endpoint --provider --model (single-model startProxyCatalog)',
  mode: 'endpoint',
  lookup: 'route-id',
  sameRoute: [['sol', 'gpt-6-sol']],
  daybreakCopy: [],
  async start() {
    const [, openai] = PROVIDERS();
    const route = singleModelSdkRoute(openai!, openai!.models[0]!, 'tok');
    const handle = await startProxyCatalog(
      [route], route.aliasId, false, undefined, undefined, undefined,
      singleModelAliases(ALIASES, route, { providerId: 'openai-oauth', modelId: 'gpt-6-sol' }),
    );
    return endpointRunning(handle.port, handle.token, handle.close);
  },
  expected: {
    // Sent as gpt-6-sol[1m]; Claude Code strips the decoration, and so does every lookup.
    'gpt-6-sol': false,
    sol: true,
    'sol-blue': new RegExp(DAYBREAK_REASON),
    review: NOT_IN_LAUNCH,
    extra: NOT_IN_LAUNCH,
    luna: NOT_IN_LAUNCH,
    'luna-blue': NOT_IN_LAUNCH,
  },
  unlisted: { gone: 'refused', 'claude-haiku-5-5': 'served', 'anthropic-test-provider__plain-model': 'refused' },
};

const startProxyLeg: Producer = {
  name: 'startProxy (single route, no aliases)',
  mode: 'endpoint',
  lookup: 'route-id',
  sameRoute: [],
  daybreakCopy: [],
  async start() {
    const handle = await startProxy(providerUrl, 'plain-model', false, 200_000, { modelFormat: 'anthropic' }, 'provider-key');
    return endpointRunning(handle.port, handle.token, handle.close);
  },
  expected: { 'plain-model': true },
  unlisted: { gone: 'refused', 'claude-haiku-5-5': 'served', sol: 'refused' },
};

const proxyMode: Producer = {
  name: 'proxy mode (startHttpProxy and its inner catalog)',
  mode: 'proxy',
  lookup: 'route-id',
  sameRoute: [
    ['sol', 'clodex:openai-oauth:gpt-6-sol'],
    ['review', 'clodex:test-provider:review-model'],
    ['luna', 'clodex:openai-oauth:gpt-6-luna'],
  ],
  daybreakCopy: [['luna-blue', 'clodex:openai-oauth:gpt-6-luna']],
  async start() {
    const loaded = { ...buildHttpProxyRoutes(PROVIDERS(), FAVORITES, ALIASES), favoriteCount: FAVORITES.length };
    const proxy = await startHttpProxy({
      ...buildConfiguredHttpProxyOptions(loaded, 0, false, undefined),
      anthropicOrigin: `https://127.0.0.1:${anthropicOriginPort}`,
      anthropicRejectUnauthorized: false,
    });
    return {
      port: proxy.port,
      sessionEnv: { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` },
      send: model => postThroughMitm(proxy.port, body(model)),
      close: () => proxy.close(),
    };
  },
  expected: {
    'clodex:test-provider:plain-model': true,
    'clodex:test-provider:review-model': false,
    'clodex:openai-oauth:gpt-6-sol': false,
    'clodex:openai-oauth:gpt-6-luna': false,
    sol: true,
    review: true,
    luna: true,
    'luna-blue': true,
    'sol-blue': new RegExp(DAYBREAK_REASON),
    // Targets a model that is not a favourite: the MITM refuses it before its catalog sees it.
    extra: /its route is unavailable/,
  },
  // Anthropic answers claude- ids in proxy mode; the fake origin stands in for it.
  unlisted: { gone: 'refused', 'claude-haiku-5-5': 'served', 'clodex:test-provider:missing': 'refused' },
};

const standalone: Producer = {
  name: 'clodex server --endpoint (runServerCommand)',
  mode: 'endpoint',
  lookup: 'exact',
  sameRoute: [
    ['sol', 'gpt-6-sol'],
    ['sol', 'clodex:openai-oauth:gpt-6-sol'],
    ['sol', 'anthropic-openai-oauth__gpt-6-sol'],
    ['review', 'review-model'],
    ['luna', 'gpt-6-luna'],
  ],
  daybreakCopy: [['luna-blue', 'gpt-6-luna']],
  async start() {
    const home = process.env.CLODEX_HOME!;
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ favoriteModels: [FAVORITES[0]], modelAliases: ALIASES }));
    server.handle = null;
    const { runServerCommand } = await import('../src/server/index.js');
    const exited = runServerCommand({ quick: true, noDiscovery: true, port: 0, maskGatewayIds: false });
    await vi.waitFor(() => expect(server.handle).not.toBeNull(), { timeout: 30_000 });
    const port = server.handle!.port;
    // The bridge is published after the listener is up; wait for it, not for a fixed delay.
    await vi.waitFor(() => expect(existsSync(bridgeFilePath('endpoint', port))).toBe(true), { timeout: 10_000 });
    const running = endpointRunning(port, 'anything', () => {}, '/anthropic');
    return {
      ...running,
      close: async () => {
        process.emit('SIGINT');
        await expect(exited).resolves.toBe(0);
      },
    };
  },
  expected: {
    // Every model of every exposed provider, by every id the catalog answers to; only saved
    // aliases and favourites are shown.
    'plain-model': false,
    'anthropic-test-provider__plain-model': false,
    'clodex:test-provider:plain-model': true,
    'review-model': false,
    'anthropic-test-provider__review-model': false,
    'clodex:test-provider:review-model': false,
    'extra-model': false,
    'anthropic-test-provider__extra-model': false,
    'clodex:test-provider:extra-model': false,
    'gpt-6-sol': false,
    'anthropic-openai-oauth__gpt-6-sol': false,
    'clodex:openai-oauth:gpt-6-sol': false,
    'gpt-6-luna': false,
    'anthropic-openai-oauth__gpt-6-luna': false,
    'clodex:openai-oauth:gpt-6-luna': false,
    sol: true,
    review: true,
    extra: true,
    luna: true,
    'luna-blue': true,
    'sol-blue': new RegExp(DAYBREAK_REASON),
  },
  // The standalone endpoint answers no id it has no model for, a stock Claude id included.
  unlisted: { gone: 'refused', 'clodex:test-provider:missing': 'refused' },
};

// ── Tests ──────────────────────────────────────────────────────────────

beforeAll(async () => {
  providerUpstream = http.createServer(answer(providerReceived));
  providerUrl = `http://127.0.0.1:${await listen(providerUpstream)}`;
  const certificates = ensureHttpProxyCertificates();
  anthropicOrigin = https.createServer({ key: certificates.serverKey, cert: certificates.serverCert }, answer(anthropicReceived));
  anthropicOriginPort = await listen(anthropicOrigin);
});

afterAll(async () => {
  providerUpstream.closeAllConnections();
  anthropicOrigin.closeAllConnections();
  await Promise.all([
    new Promise(resolve => providerUpstream.close(resolve)),
    new Promise(resolve => anthropicOrigin.close(resolve)),
  ]);
});

beforeEach(() => {
  providerReceived.length = 0;
  anthropicReceived.length = 0;
});
afterEach(() => vi.mocked(generateAnthropicResponse).mockClear());

function sessionEnv(path: string, running: Running): Map<string, string> {
  return new Map(Object.entries({
    CLODEX_MOD_ID: CLAUDE_MOD_ID_PLACEHOLDER,
    CLODEX_MOD_DATA: path,
    ...running.sessionEnv,
  }));
}

describe.each([switchMenu, singleModel, startProxyLeg, proxyMode, standalone])('bridge against serving: $name', producer => {
  it('publishes its own bridge, every key of which the handler and the mod treat alike, and removes it on close', { timeout: 60_000 }, async () => {
    const running = await producer.start();
    const path = bridgeFilePath(producer.mode, running.port);
    let closed = false;
    try {
      const file = JSON.parse(readFileSync(path, 'utf8')) as BridgeFile;
      expect(file).toMatchObject({
        contract: 1, pid: process.pid, mode: producer.mode, port: running.port, lookup: producer.lookup,
      });
      // One gateway, one file: the catalog behind the proxy-mode MITM publishes nothing of its own.
      expect(readdirSync(dirname(path))).toEqual([basename(path)]);

      // Exactly the expected keys, served or refused, advertised or not.
      const shape = Object.fromEntries(Object.entries(file.routes).map(([key, route]) => [
        key, 'unavailable' in route ? route.unavailable : route.advertise,
      ]));
      expect(Object.keys(shape).sort()).toEqual(Object.keys(producer.expected).sort());
      for (const [key, want] of Object.entries(producer.expected)) {
        if (want instanceof RegExp) expect(shape[key], key).toMatch(want);
        else expect(shape[key], key).toBe(want);
      }

      // Every served key names the route serving it; keys of one route share it, and a Daybreak
      // alias's copy differs from its plain target.
      const identity = (key: string) => {
        const route = file.routes[key]!;
        return 'unavailable' in route ? undefined : route.identity;
      };
      for (const [key, route] of Object.entries(file.routes)) {
        if ('unavailable' in route) expect(route, key).not.toHaveProperty('identity');
        else expect(route.identity, key).toEqual(expect.any(String));
      }
      for (const [a, b] of producer.sameRoute) expect(identity(a), `${a} = ${b}`).toBe(identity(b));
      for (const [a, b] of producer.daybreakCopy) {
        expect(identity(a), a).toEqual(expect.any(String));
        expect(identity(a), `${a} != ${b}`).not.toBe(identity(b));
      }

      const env = sessionEnv(path, running);
      for (const [key, route] of Object.entries(file.routes)) {
        const before = upstreamAttempts();
        const tagged = await spawn(env, `[model: ${key}]\nReview.`);
        const reply = await running.send(key);
        if ('unavailable' in route) {
          expect(tagged, key).toEqual({ kind: 'denied', text: expect.stringContaining(route.unavailable) });
          expect(reply.status, key).toBe(400);
          expect(upstreamAttempts(), key).toBe(before);
        } else {
          expect(tagged, key).toEqual({ kind: 'routed', model: key });
          expect(reply.status, `${key}: ${reply.body.error?.message}`).toBe(200);
          expect(upstreamAttempts(), key).toBe(before + 1);
        }
      }

      // A Google `models/` id is found where the file's lookup says the gateway finds it: under the
      // bare key for route-id, under nothing in this file for exact.
      for (const key of Object.keys(file.routes)) {
        const id = `models/${key}`;
        const found = routeLookupKey(id, file.lookup);
        expect(found, id).toBe(producer.lookup === 'exact' ? id : key);
        const route: BridgeRoute | undefined = Object.hasOwn(file.routes, found) ? file.routes[found] : undefined;
        const reply = await running.send(id);
        // No `models/` id here passes without a route on any of these gateways.
        expect(reply.status, `${id}: ${reply.body.error?.message}`).toBe(route && !('unavailable' in route) ? 200 : 400);
      }

      // Ids the file leaves out: the mod's verdict on an untagged spawn is the gateway's.
      for (const [id, verdict] of Object.entries(producer.unlisted)) {
        expect(Object.hasOwn(file.routes, id), id).toBe(false);
        const before = upstreamAttempts() + anthropicReceived.length;
        const mod = await spawn(env, 'Review.', id);
        const reply = await running.send(id);
        if (verdict === 'served') {
          expect(mod, id).toEqual({ kind: 'passed' });
          expect(reply.status, id).toBe(200);
          expect(upstreamAttempts() + anthropicReceived.length, id).toBe(before + 1);
        } else {
          expect(mod, id).toEqual({ kind: 'denied', text: expect.any(String) });
          expect(reply.status, id).toBe(400);
          expect(upstreamAttempts() + anthropicReceived.length, id).toBe(before);
        }
      }

      // The Agent tool shows the advertised keys, and only those.
      const shown = await describeAgentTool(env);
      for (const [key, want] of Object.entries(producer.expected)) {
        expect(shown.includes(`\n- ${key} = `), key).toBe(want === true);
      }

      await running.close();
      closed = true;
      expect(existsSync(path)).toBe(false);
    } finally {
      if (!closed) await running.close();
    }
  });
});

describe('proxy mode: configured names the MITM refuses before its catalog', () => {
  // The MITM refuses a saved alias whose target is not a favourite (its `reservedModelIds`) before
  // its inner catalog ever sees it, so the bridge must list those refusals itself. Without them a
  // `claude-` name would pass the mod, because proxy mode passes `claude-` ids to Anthropic, and the
  // agent's first request would be refused by the MITM.
  it('a claude- alias the MITM refuses is listed as unavailable and refused by the mod', async () => {
    const aliases = [...ALIASES, { name: 'claude-review', providerId: 'test-provider', modelId: 'extra-model' }];
    const loaded = { ...buildHttpProxyRoutes(PROVIDERS(), FAVORITES, aliases), favoriteCount: FAVORITES.length };
    const proxy = await startHttpProxy({
      ...buildConfiguredHttpProxyOptions(loaded, 0, false, undefined),
      anthropicOrigin: `https://127.0.0.1:${anthropicOriginPort}`,
      anthropicRejectUnauthorized: false,
    });
    try {
      const path = bridgeFilePath('proxy', proxy.port);
      const env = new Map(Object.entries({
        CLODEX_MOD_ID: CLAUDE_MOD_ID_PLACEHOLDER, CLODEX_MOD_DATA: path, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
      }));
      const reply = await postThroughMitm(proxy.port, body('claude-review'));
      expect(reply.status).toBe(400);
      expect(anthropicReceived).toEqual([]);
      expect(await spawn(env, 'Review.', 'claude-review')).toEqual({ kind: 'denied', text: expect.any(String) });
    } finally {
      await proxy.close();
    }
  });
});

describe('a model whose id is __proto__', () => {
  // A custom provider may list any id. A plain-object route map drops `__proto__` (assigning it sets
  // the prototype), so the gateway would serve it while the file and the mod knew nothing of it.
  it('is published as a route, routed by the mod, served by the gateway and seeded by the launcher', async () => {
    const handle = await startProxy(providerUrl, '__proto__', false, 300_000, { modelFormat: 'anthropic' }, 'provider-key');
    const running = endpointRunning(handle.port, handle.token, handle.close);
    try {
      const path = bridgeFilePath('endpoint', running.port);
      const file = JSON.parse(readFileSync(path, 'utf8')) as BridgeFile;
      expect(Object.keys(file.routes)).toEqual(['__proto__']);
      expect(Object.hasOwn(file.routes, '__proto__')).toBe(true);
      expect(file.routes['__proto__']).toMatchObject({ window: 300_000, advertise: true });
      expect(await spawn(sessionEnv(path, running), '[model: __proto__]\nReview.')).toEqual({ kind: 'routed', model: '__proto__' });
      const reply = await running.send('__proto__');
      expect(reply.status, reply.body.error?.message).toBe(200);
      expect(providerReceived).toEqual(['__proto__']);
      expect(readBridgeSeed(path, running.sessionEnv, '__proto__')).toBe(300_000);
    } finally {
      await running.close();
    }
  });
});
