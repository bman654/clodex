// Every launch path that starts a gateway must install the saved aliases, so a saved alias for a
// served model is answered by that model rather than refused or answered by another. Each case
// drives the real command — `clodex claude` in each bridge mode and launch shape, `clodex server`
// in each mode — from a real config.json. The provider catalog, the Claude Code child, the
// interactive prompts and model generation are the seams; an Anthropic-format model is answered
// by a local fake upstream that records the model id it was sent.
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import * as p from '@clack/prompts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { launchClaude } from '../src/launch.js';
import { generateAnthropicResponse } from '../src/sdk-adapter.js';
import { fetchProviderCatalog, resolveLocalProviderApiKey } from '../src/provider-catalog.js';
import { parseArgs, runClaudeCommand } from '../src/cli.js';
import { savePreferences } from '../src/config.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import type { LocalProvider, ModelAlias } from '../src/types.js';

const state = vi.hoisted(() => ({ serverPort: null as number | null }));

vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(),
  findClaudeBinary: vi.fn(() => '/fake/claude'),
  launchClaude: vi.fn(async () => 0),
}));
vi.mock('../src/first-run.js', async original => ({
  ...await original<typeof import('../src/first-run.js')>(),
  needsFirstRunSetup: vi.fn(async () => false),
}));
vi.mock('../src/patcher.js', async original => ({
  ...await original<typeof import('../src/patcher.js')>(),
  runLaunchPatchCheck: vi.fn(async () => undefined),
}));
vi.mock('../src/provider-catalog.js', async original => ({
  ...await original<typeof import('../src/provider-catalog.js')>(),
  fetchProviderCatalog: vi.fn(),
  resolveLocalProviderApiKey: vi.fn(),
}));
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
vi.mock('@clack/prompts', async original => ({
  ...await original<typeof import('@clack/prompts')>(),
  select: vi.fn(),
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() })),
}));
vi.mock('../src/server/router.js', async original => {
  const actual = await original<typeof import('../src/server/router.js')>();
  return {
    ...actual,
    startServer: vi.fn(async (options: Parameters<typeof actual.startServer>[0]) => {
      const handle = await actual.startServer(options);
      state.serverPort = handle.port;
      return handle;
    }),
  };
});

/** Model ids the fake Anthropic-format upstream was sent, in order. */
const upstreamModels: string[] = [];
let upstream: http.Server;
let upstreamUrl: string;

beforeAll(async () => {
  const home = process.env.CLODEX_HOME;
  if (!home || home.endsWith('/.clodex')) throw new Error(`refusing to write config into ${home}`);
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw) as { model: string };
      upstreamModels.push(body.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_up', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
});

afterAll(async () => {
  upstream.close();
  await once(upstream, 'close');
});

const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
afterEach(() => {
  vi.clearAllMocks();
  upstreamModels.length = 0;
  state.serverPort = null;
  if (originalIsTTY) Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
});

/** A translated model (ChatGPT) and an Anthropic-format model shaped like OpenCode Go's Qwen3.8 Max. */
function providers(): LocalProvider[] {
  return [
    {
      id: 'openai', name: 'OpenAI', apiKey: 'tok', authType: 'api',
      models: [{
        id: 'gpt-6-luna', upstreamModelId: 'gpt-6-luna', name: 'gpt-6-luna', family: 'gpt', brand: 'OpenAI',
        modelFormat: 'openai', npm: '@ai-sdk/openai', contextWindow: 272_000,
      }],
    },
    {
      id: 'opencode-go', name: 'OpenCode Go', apiKey: 'tok', authType: 'api',
      models: [{
        id: 'qwen3.8-max', upstreamModelId: 'qwen3.8-max', name: 'Qwen3.8 Max', family: 'qwen3.8', brand: 'Qwen',
        modelFormat: 'anthropic', npm: '@ai-sdk/anthropic', baseUrl: upstreamUrl, contextWindow: 1_000_000,
        compatibility: { supportsCountTokens: false, supportsReasoningEffort: false },
      }],
    },
  ];
}

const ALIASES: ModelAlias[] = [
  { name: 'luna', providerId: 'openai', modelId: 'gpt-6-luna' },
  { name: 'qwen', providerId: 'opencode-go', modelId: 'qwen3.8-max' },
];

function configure(favorites: Array<{ providerId: string; modelId: string }>): void {
  savePreferences({ favoriteModels: favorites, modelAliases: ALIASES });
  vi.mocked(fetchProviderCatalog).mockResolvedValue(
    Object.assign(providers(), { blockedProviders: new Map() }),
  );
  vi.mocked(resolveLocalProviderApiKey).mockResolvedValue('tok');
}

type Reply = { status: number; body: string };

function post(baseUrl: string, apiKey: string, model: string, path = 'v1/messages'): Promise<Reply> {
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const body = JSON.stringify({ model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] });
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'anthropic-version': '2023-06-01',
        'x-api-key': apiKey,
      },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** One request through the proxy-mode MITM, as Claude Code sends it to api.anthropic.com. */
async function mitmPost(port: number, model: string): Promise<Reply> {
  const socket = net.connect(port, '127.0.0.1');
  socket.setTimeout(5000, () => socket.destroy(new Error(`MITM request timed out for ${model}`)));
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let head = Buffer.alloc(0);
  while (!head.includes(Buffer.from('\r\n\r\n'))) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    head = Buffer.concat([head, chunk]);
  }
  expect(head.toString()).toContain('200 Connection Established');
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
  const body = JSON.stringify({ model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] });
  secure.write(
    'POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Type: application/json\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  await once(secure, 'close');
  return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) };
}

/** The upstream id the translated path generated with, read from the language-model spec. */
function translatedModel(): unknown {
  const model = vi.mocked(generateAnthropicResponse).mock.calls.at(-1)?.[0] as unknown as
    { spec: { modelId?: unknown } } | undefined;
  return model?.spec.modelId;
}

/** Run `clodex claude` with `args` and send one request for `model` from the child. */
async function launchAndSend(args: string[], model: string): Promise<Reply> {
  let reply: Reply | undefined;
  vi.mocked(launchClaude).mockImplementation(async env => {
    const proxy = env.HTTPS_PROXY;
    reply = proxy
      ? await mitmPost(Number(new URL(proxy).port), model)
      : await post(env.ANTHROPIC_BASE_URL!, env.ANTHROPIC_API_KEY!, model);
    return 0;
  });
  const code = await runClaudeCommand(parseArgs(['claude', ...args]));
  expect(code).toBe(0);
  return reply!;
}

/** The interactive endpoint launch: pick the favorites catalog, then the starting favorite. */
function pickFavorite(index: number): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  vi.mocked(p.select)
    .mockResolvedValueOnce('__favorites__')
    .mockResolvedValueOnce(String(index));
}

const BOTH = [
  { providerId: 'openai', modelId: 'gpt-6-luna' },
  { providerId: 'opencode-go', modelId: 'qwen3.8-max' },
];

describe('clodex claude --endpoint, switch menu', () => {
  it('serves a saved alias for a translated favorite on that model', async () => {
    configure(BOTH);
    pickFavorite(1);
    const reply = await launchAndSend(['--endpoint'], 'luna');
    expect(reply.status).toBe(200);
    expect(translatedModel()).toBe('gpt-6-luna');
    expect(upstreamModels).toEqual([]);
  }, 60_000);

  it('serves a saved alias for an Anthropic-format favorite on that model', async () => {
    configure(BOTH);
    pickFavorite(0);
    const reply = await launchAndSend(['--endpoint'], 'qwen');
    expect(reply.status).toBe(200);
    expect(upstreamModels).toEqual(['qwen3.8-max']);
    expect(generateAnthropicResponse).not.toHaveBeenCalled();
  }, 60_000);
});

describe('clodex claude --endpoint, one model', () => {
  it('serves a saved alias for the translated launch model on it', async () => {
    configure([]);
    const reply = await launchAndSend(
      ['--endpoint', '--provider', 'openai', '--model', 'gpt-6-luna', '--', '-p', 'hi'],
      'luna',
    );
    expect(reply.status).toBe(200);
    expect(translatedModel()).toBe('gpt-6-luna');
  }, 60_000);

  // The Anthropic-format proxy (OpenCode Go's Qwen models, OAuth and anonymous Anthropic routes).
  it('serves a saved alias for the Anthropic-format launch model on it', async () => {
    configure([]);
    const reply = await launchAndSend(
      ['--endpoint', '--provider', 'opencode-go', '--model', 'qwen3.8-max', '--', '-p', 'hi'],
      'qwen',
    );
    expect(reply.status).toBe(200);
    expect(upstreamModels).toEqual(['qwen3.8-max']);
  }, 60_000);

  it('refuses an alias for another model on an Anthropic-format launch, saying it is configured', async () => {
    configure([]);
    const reply = await launchAndSend(
      ['--endpoint', '--provider', 'opencode-go', '--model', 'qwen3.8-max', '--', '-p', 'hi'],
      'luna',
    );
    expect(reply.status).toBe(400);
    expect(reply.body).toContain(
      "Clodex model route 'luna' is unavailable: it is configured, but this launch serves only "
      + 'clodex:opencode-go:qwen3.8-max.',
    );
    expect(upstreamModels).toEqual([]);
  }, 60_000);
});

describe('clodex claude in proxy mode', () => {
  it('serves a saved alias for a favorite on that model', async () => {
    configure(BOTH);
    const reply = await launchAndSend(['--proxy', '--', '-p', 'hi'], 'luna');
    expect(reply.status).toBe(200);
    expect(translatedModel()).toBe('gpt-6-luna');
  }, 60_000);
});

describe('clodex server', () => {
  async function withServer(run: () => Promise<number>, port: () => number | null, send: (port: number) => Promise<void>) {
    const exited = run();
    await vi.waitFor(() => expect(port()).not.toBeNull(), { timeout: 30_000 });
    try {
      await send(port()!);
    } finally {
      process.emit('SIGINT');
      process.emit('SIGTERM');
      await expect(exited).resolves.toBe(0);
    }
  }

  it('--endpoint serves saved aliases for translated and Anthropic-format models on those models', async () => {
    configure(BOTH);
    const { runServerCommand } = await import('../src/server/index.js');
    await withServer(
      () => runServerCommand({ quick: true, noDiscovery: true, port: 0, maskGatewayIds: false }),
      () => state.serverPort,
      async port => {
        const base = `http://127.0.0.1:${port}/anthropic`;
        expect((await post(base, 'anything', 'luna')).status).toBe(200);
        expect(translatedModel()).toBe('gpt-6-luna');
        expect((await post(base, 'anything', 'qwen')).status).toBe(200);
        expect(upstreamModels).toEqual(['qwen3.8-max']);
      },
    );
  }, 60_000);

  it('--proxy serves a saved alias for a favorite on that model', async () => {
    configure(BOTH);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runHttpProxyServerCommand } = await import('../src/http-proxy/index.js');
    const proxyPort = (): number | null => {
      for (const [line] of log.mock.calls) {
        const match = /HTTPS_PROXY=http:\/\/127\.0\.0\.1:(\d+)/.exec(String(line));
        if (match) return Number(match[1]);
      }
      return null;
    };
    try {
      await withServer(
        () => runHttpProxyServerCommand(false, false, 0, true),
        proxyPort,
        async port => {
          expect((await mitmPost(port, 'luna')).status).toBe(200);
          expect(translatedModel()).toBe('gpt-6-luna');
        },
      );
    } finally {
      log.mockRestore();
    }
  }, 60_000);
});
