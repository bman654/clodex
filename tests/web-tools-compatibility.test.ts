import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { savePreferences } from '../src/config.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import * as proxy from '../src/http-proxy/server.js';
import { launchClaude } from '../src/launch.js';
import { getConfigPath, getWebToolsPath } from '../src/paths.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import * as router from '../src/server/router.js';
import { startScriptedOpenAiUpstream, type ScriptedOpenAiUpstream } from './helpers/scripted-openai-upstream.js';
import { post, postThroughMitm } from './helpers/translated-gateways.js';

const savePassword = vi.hoisted(() => vi.fn());
vi.mock('@napi-rs/keyring', () => ({ Entry: class {
  setPassword = savePassword;
  getPassword = async () => null;
} }));
const wizard = vi.hoisted(() => ({
  favorites: vi.fn(async () => true), mask: vi.fn(async (): Promise<boolean | null> => null), listen: vi.fn(),
}));
vi.mock('../src/server/provider-select.js', () => ({ selectServerProviders: async () => ['openai'] }));
vi.mock('../src/server/prompts.js', async original => ({
  ...await original<typeof import('../src/server/prompts.js')>(),
  askServerStartMode: async () => 'configure',
  askFavoritesOnly: wizard.favorites,
  askMaskGatewayIds: wizard.mask,
  askListenMode: wizard.listen,
  askUseSavedServerPassword: async () => 'use-saved',
  askServerPassword: async () => 'typed-password',
  askSaveServerPassword: async () => true,
}));
vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(),
  findClaudeBinary: () => '/fake/claude',
  launchClaude: vi.fn(),
}));
vi.mock('../src/patcher.js', async original => ({
  ...await original<typeof import('../src/patcher.js')>(),
  runLaunchPatchCheck: vi.fn(),
}));
vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredentialWithSource: async () => ({ credential: 'provider-key' }),
  resolveProviderCredential: async () => 'provider-key',
}));
vi.mock('../src/registry/models-dev.js', async original => ({
  ...await original<typeof import('../src/registry/models-dev.js')>(),
  refreshModelsDevCacheAsync: vi.fn(),
}));

vi.mock('node:https', async original => {
  const actual = await original<typeof import('node:https')>();
  return {
    ...actual,
    request(options: https.RequestOptions, callback: (res: IncomingMessage) => void) {
      if (options.hostname !== '127.0.0.1') throw new Error('Unexpected upstream');
      return actual.request({ ...options, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert }, callback);
    },
  };
});

let proxyPort: number | undefined;
let serverPort: number | undefined;
let upstream: ScriptedOpenAiUpstream;
let anthropic: https.Server;
const received: Buffer[] = [];
const model = { providerId: 'openai', modelId: 'translated-model' };

beforeAll(async () => {
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  upstream = await startScriptedOpenAiUpstream();
  const registry = emptyRegistry();
  const now = new Date().toISOString();
  registry.providers.push({
    id: model.providerId, name: 'OpenAI', templateId: 'openai', enabled: true, addedAt: now,
    authType: 'api', authRef: 'keyring:provider:openai',
    api: { npm: '@ai-sdk/openai-compatible', url: upstream.baseURL },
    modelsCache: { fetchedAt: now, models: [{
      id: model.modelId, upstreamModelId: model.modelId, name: 'Translated Model',
      modelFormat: 'openai', contextWindow: 200_000,
    }] },
  });
  withRegistryWriteLockSync(() => saveRegistry(registry));
  savePreferences({ favoriteModels: [model] });

  const { serverCert, serverKey } = ensureHttpProxyCertificates();
  anthropic = https.createServer({ key: serverKey, cert: serverCert }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push(Buffer.concat(chunks));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"id":"from-anthropic"}');
  });
  anthropic.listen(0, '127.0.0.1');
  await once(anthropic, 'listening');
  const address = anthropic.address();
  if (!address || typeof address === 'string') throw new Error('No local Anthropic port');
  const startProxy = proxy.startHttpProxy;
  vi.spyOn(proxy, 'startHttpProxy').mockImplementation(async options => {
    const handle = await startProxy({ ...options, port: 0, anthropicOrigin: `https://127.0.0.1:${address.port}` });
    proxyPort = handle.port;
    return handle;
  });
  const startServer = router.startServer;
  vi.spyOn(router, 'startServer').mockImplementation(async options => {
    const handle = await startServer({ ...options, port: 0 });
    serverPort = handle.port;
    return handle;
  });
});

afterEach(() => {
  vi.mocked(launchClaude).mockReset();
  rmSync(getWebToolsPath(), { force: true });
  serverPort = undefined;
  proxyPort = undefined;
  received.length = 0;
  upstream.received.length = 0;
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await upstream.close();
  anthropic.closeAllConnections();
  await new Promise<void>(resolve => anthropic.close(() => resolve()));
});

function message(model: string): string {
  return JSON.stringify({ model, max_tokens: 100, stream: false, tools: [], messages: [
    { role: 'user', content: [{ type: 'text', text: 'Web page content:\n---\npage\n---\nquestion' }] },
  ] });
}

async function checkRoutes(port: number, mode: string, token?: string): Promise<void> {
  if (mode === '--proxy') expect(port).toBe(proxyPort);
  const translated = mode === '--proxy'
    ? await postThroughMitm(port, message('clodex:openai:translated-model'), {})
    : await post(port, token ? '/v1/messages' : '/anthropic/v1/messages', message(model.modelId), { 'x-api-key': token ?? 'test' });
  expect(translated.status, translated.text).toBe(200);
  expect(JSON.parse(translated.text)).toMatchObject({
    type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
  });
  if (mode === '--proxy') {
    const plain = Buffer.from(message('claude-haiku-5-5'));
    const compressed = gzipSync(plain);
    for (const bytes of [plain, compressed]) {
      const raw = await postThroughMitm(port, bytes, bytes === plain ? {} : { 'Content-Encoding': 'gzip' });
      expect(raw).toMatchObject({ status: 200, text: '{"id":"from-anthropic"}' });
    }
    expect(received).toEqual([plain, compressed]);
  } else {
    expect(received).toEqual([]);
  }
  expect(upstream.received).toMatchObject([{
    model: model.modelId, messages: [{ role: 'user', content: 'Web page content:\n---\npage\n---\nquestion' }],
  }]);
}

it('routes the same plain and compressed pages to OpenAI with a matching Claude rule', async () => {
  const source = { anthropicModelId: 'claude-sonnet-5-5' };
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch: model }] }));
  vi.mocked(launchClaude).mockImplementationOnce(async () => {
    const headers = { 'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111' };
    const turn = Buffer.from(JSON.stringify({ model: source.anthropicModelId, max_tokens: 100,
      messages: [{ role: 'user', content: 'read' }], tools: [{ name: 'WebFetch', input_schema: { type: 'object' } }] }));
    expect((await postThroughMitm(proxyPort!, turn, headers)).status).toBe(200);
    const plain = Buffer.from(message('claude-haiku-5-5'));
    for (const bytes of [plain, gzipSync(plain)]) {
      const reply = await postThroughMitm(proxyPort!, bytes, bytes === plain ? headers : { ...headers, 'Content-Encoding': 'gzip' });
      expect(reply.status, reply.text).toBe(200);
      expect(JSON.parse(reply.text)).toMatchObject({ model: 'claude-haiku-5-5', content: [{ text: 'ok' }] });
    }
    expect(received).toEqual([turn]);
    const page = { model: model.modelId, messages: [{ role: 'user', content: 'Web page content:\n---\npage\n---\nquestion' }] };
    expect(upstream.received).toMatchObject([page, page]);
    return 0;
  });
  expect(await main(['claude', '--proxy'])).toBe(0);
}, 30_000);

it.each(['wizard', 'password', 'model'])('checks rules before saving the %s', async scenario => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const saved = readFileSync(getConfigPath());
  const original = '{"server":{"savedPassword":"fake-password"}}';
  const args = scenario === 'model'
    ? ['claude', '--endpoint', '--provider', model.providerId, '--model', model.modelId]
    : scenario === 'wizard' ? ['server', '--endpoint']
      : ['server', '--endpoint', '--listen', 'network', '--providers', 'missing'];
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: scenario === 'wizard', configurable: true });
    writeFileSync(getConfigPath(), original);
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: model, webFetch: {} }] }));
    savePassword.mockClear();
    vi.mocked(launchClaude).mockClear().mockResolvedValue(0);
    expect(await main(args)).toBe(1);
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(original);
    expect(savePassword).not.toHaveBeenCalled();
    expect(launchClaude).not.toHaveBeenCalled();

    // The same launch without rules must actually reach the write under test.
    rmSync(getWebToolsPath());
    await main(args);
    const prefs = JSON.parse(readFileSync(getConfigPath(), 'utf8'));
    if (scenario === 'wizard') expect(prefs.server.favoritesOnly).toBe(true);
    if (scenario === 'password') expect(savePassword).toHaveBeenCalledWith('fake-password');
    if (scenario === 'model') expect(prefs.lastModel).toBe(model.modelId);
  } finally {
    writeFileSync(getConfigPath(), saved);
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it('keeps saved provider filters with active rules', async () => {
  const saved = readFileSync(getConfigPath());
  try {
    writeFileSync(getConfigPath(), JSON.stringify({ server: { exposedProviders: ['other'] } }));
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: model, webFetch: model }] }));
    const exited = main(['server', '--endpoint', '--quick', '--no-discovery']);
    await Promise.race([vi.waitFor(() => expect(serverPort).toBeDefined()), exited]);
    if (serverPort) process.emit('SIGINT');
    expect(await exited).toBe(1);
    expect(serverPort).toBeUndefined();
  } finally {
    writeFileSync(getConfigPath(), saved);
  }
});

function chooseNetwork() {
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  wizard.mask.mockResolvedValueOnce(false);
  wizard.listen.mockImplementationOnce(async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    return 'network';
  });
}

it.each(['keyring', 'file'])('keeps normal password saving with WebFetch rules (%s)', async scenario => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const saved = readFileSync(getConfigPath());
  try {
    chooseNetwork();
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: model, webFetch: model }] }));
    writeFileSync(getConfigPath(), '{"keep":true}');
    savePassword.mockClear();
    if (scenario === 'file') savePassword.mockRejectedValueOnce(new Error('Keyring unavailable'));
    expect(await main(['server', '--endpoint'])).toBe(1);
    expect(savePassword).toHaveBeenCalledWith('typed-password');
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8'))).toEqual({ keep: true, server: {
      favoritesOnly: true, maskGatewayIds: false, listenMode: 'network',
      ...(scenario === 'file' && { savedPassword: 'typed-password' }),
    } });
  } finally {
    writeFileSync(getConfigPath(), saved);
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it.each(['cancel', 'network', 'local', 'providers'])('keeps the normal server wizard saves with WebFetch rules (%s)', async scenario => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const saved = readFileSync(getConfigPath());
  const original = JSON.stringify({ server: { savedPassword: 'fake-password', listenMode: scenario === 'local' ? 'network' : 'local' }, keep: true });
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: model, webFetch: model }] }));
    writeFileSync(getConfigPath(), original);
    savePassword.mockClear();
    if (scenario === 'providers') wizard.favorites.mockImplementationOnce(async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      return false;
    });
    if (scenario !== 'cancel' && scenario !== 'providers') {
      wizard.mask.mockResolvedValueOnce(false);
      wizard.listen.mockImplementationOnce(async () => {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        return scenario === 'network' ? 'network' : 'local';
      });
    }
    const result = await main(['server', '--endpoint', '--save-mode']);
    expect(result).toBe(scenario === 'cancel' || scenario === 'providers' ? 0 : 1);
    const contents = readFileSync(getConfigPath(), 'utf8');
    if (scenario === 'network') expect(savePassword).toHaveBeenCalledWith('fake-password');
    else expect(savePassword).not.toHaveBeenCalled();
    if (scenario === 'local' || scenario === 'network') {
      // No favorites: the wizard saves its choices, then the empty catalog stops startup.
      expect(JSON.parse(contents)).toEqual({ serverBridgeMode: 'endpoint', keep: true,
        server: { ...(scenario === 'local' && { savedPassword: 'fake-password' }), favoritesOnly: true, maskGatewayIds: false, listenMode: scenario } });
    } else {
      expect(JSON.parse(contents)).toEqual({ serverBridgeMode: 'endpoint', keep: true, server: {
        savedPassword: 'fake-password', listenMode: 'local', favoritesOnly: scenario === 'cancel',
        ...(scenario === 'providers' && { exposedProviders: ['openai'] }),
      } });
    }
  } finally {
    wizard.mask.mockReset().mockResolvedValue(null);
    wizard.listen.mockReset();
    writeFileSync(getConfigPath(), saved);
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it.each(['claude', 'server'])('keeps the endpoint for an empty saved %s mode without rules', async command => {
  const saved = readFileSync(getConfigPath());
  try {
    writeFileSync(getConfigPath(), JSON.stringify({ [command + 'BridgeMode']: '' }));
    if (command === 'claude') {
      vi.mocked(launchClaude).mockImplementationOnce(async env => {
        await checkRoutes(Number(new URL(env.ANTHROPIC_BASE_URL!).port), '--endpoint', env.ANTHROPIC_API_KEY);
        return 0;
      });
      expect(await main(['claude', '--provider', model.providerId, '--model', model.modelId])).toBe(0);
    } else {
      const exited = main(['server', '--quick', '--no-discovery', '--no-mask-gateway-ids']);
      try {
        await Promise.race([exited, vi.waitFor(() => expect(serverPort ?? proxyPort).toBeDefined(), { timeout: 10_000 })]);
        expect(serverPort).toBeDefined();
        await checkRoutes(serverPort!, '--endpoint');
      } finally {
        if (serverPort ?? proxyPort) process.emit('SIGINT');
        expect(await exited).toBe(0);
      }
    }
    expect(upstream.received).toHaveLength(1);
    expect(existsSync(getWebToolsPath())).toBe(false);
  } finally {
    vi.mocked(launchClaude).mockReset();
    writeFileSync(getConfigPath(), saved);
  }
}, 30_000);

for (const contents of [undefined, '{}', '{"rules":[]}']) {
  const setting = contents ? `with ${contents}` : 'without a rules file';
  it.each([
    ['claude', '--endpoint'], ['claude', '--proxy'], ['server', '--endpoint'], ['server', '--proxy'],
  ])(`keeps the original %s %s recipients ${setting}`, async (command, mode) => {
    const file = getWebToolsPath();
    if (contents) writeFileSync(file, contents);
    if (command === 'claude') {
      vi.mocked(launchClaude).mockImplementationOnce(async env => {
        const url = mode === '--proxy' ? env.HTTPS_PROXY : env.ANTHROPIC_BASE_URL;
        await checkRoutes(Number(new URL(url!).port), mode, env.ANTHROPIC_API_KEY);
        return 0;
      });
      const args = mode === '--endpoint' ? ['--provider', model.providerId, '--model', model.modelId] : [];
      expect(await main([command, mode, ...args])).toBe(0);
    } else {
      const args = mode === '--endpoint' ? ['--quick', '--no-mask-gateway-ids'] : [];
      const exited = main([command, mode, '--no-discovery', ...args]);
      await vi.waitFor(() => expect(serverPort ?? proxyPort).toBeDefined(), { timeout: 10_000 });
      try {
        await checkRoutes((serverPort ?? proxyPort)!, mode);
      } finally {
        process.emit('SIGINT');
        expect(await exited).toBe(0);
      }
    }
    expect(upstream.received).toHaveLength(1);
    if (contents) expect(readFileSync(file, 'utf8')).toBe(contents);
    else expect(existsSync(file)).toBe(false);
  }, 30_000);
}
