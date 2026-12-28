import { confirm, log, select } from '@clack/prompts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import * as env from '../src/env.js';
import { launchClaude } from '../src/launch.js';
import { getConfigPath, getLogsPath, getProvidersPath, getWebToolsPath } from '../src/paths.js';
import { emptyRegistry, loadRegistryStrict, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { startScriptedOpenAiUpstream, type ScriptedOpenAiUpstream } from './helpers/scripted-openai-upstream.js';
import { post } from './helpers/translated-gateways.js';

vi.mock('@napi-rs/keyring', () => ({
  findCredentials: () => [],
  Entry: class {
    getPassword() { return null; }
    setPassword() { throw new Error('Unexpected credential write'); }
  },
}));
vi.mock('@clack/prompts', async original => ({
  ...await original<typeof import('@clack/prompts')>(),
  select: vi.fn(), confirm: vi.fn(),
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(),
  findClaudeBinary: vi.fn(() => '/fake/claude'),
  launchClaude: vi.fn(),
}));
vi.mock('../src/patcher.js', async original => ({
  ...await original<typeof import('../src/patcher.js')>(),
  runLaunchPatchCheck: vi.fn(),
}));
vi.mock('../src/registry/models-dev.js', async original => ({
  ...await original<typeof import('../src/registry/models-dev.js')>(),
  refreshModelsDevCacheAsync: vi.fn(),
}));

const source = { providerId: 'custom-source', modelId: 'model-a' };
const webFetch = { providerId: 'custom-target', modelId: 'model-b' };
const args = ['claude', '--endpoint', '--save-mode', '--provider', source.providerId, '--model', source.modelId];
const saved = '{"claudeBridgeMode":"proxy"}';
let direct: ScriptedOpenAiUpstream;
let target: ScriptedOpenAiUpstream;

beforeEach(async () => {
  vi.stubEnv('CLODEX_HOME', mkdtempSync(join(process.env.HOME!, 'direct-')));
  vi.stubEnv('CLODEX_CLAUDE_PATH', '/fake/claude');
  vi.stubEnv('TEST_DIRECT_KEY', 'secret-marker');
  vi.stubEnv('CLAUDE_CODE_GATEWAY_HINT_HEADERS', undefined);
  vi.stubEnv('CLODEX_CLAUDE_MOD', '0');
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('no_proxy', '*');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  direct = await startScriptedOpenAiUpstream();
  target = await startScriptedOpenAiUpstream();
  const registry = emptyRegistry();
  const now = new Date().toISOString();
  registry.providers.push({
    id: source.providerId, name: 'Source', enabled: true, templateId: 'custom-anthropic', addedAt: now,
    authType: 'api', authRef: 'env:TEST_DIRECT_KEY', api: { npm: '@ai-sdk/anthropic', url: new URL(direct.baseURL).origin },
    modelsCache: { fetchedAt: now, models: [{
      id: source.modelId, upstreamModelId: source.modelId, name: 'Source model', modelFormat: 'anthropic', contextWindow: 200_000,
    }] },
  }, {
    id: webFetch.providerId, name: 'Target', enabled: true, templateId: 'custom-openai', addedAt: now,
    authType: 'none', authRef: 'none:anonymous', api: { npm: '@ai-sdk/openai-compatible', url: target.baseURL },
    modelsCache: { fetchedAt: now, models: [{
      id: webFetch.modelId, upstreamModelId: webFetch.modelId, name: 'Target model', modelFormat: 'openai', contextWindow: 200_000,
    }] },
  });
  withRegistryWriteLockSync(() => saveRegistry(registry));
  writeFileSync(getConfigPath(), saved);
  vi.mocked(launchClaude).mockImplementation(async env => {
    const port = Number(new URL(env.ANTHROPIC_BASE_URL!).port);
    const result = await post(port, '/v1/messages', JSON.stringify({ model: env.ANTHROPIC_MODEL }), {
      'x-api-key': env.ANTHROPIC_API_KEY!,
    });
    return result.status === 200 ? 0 : 1;
  });
});

afterEach(async () => {
  await Promise.all([direct.close(), target.close()]);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const other = { ...source, modelId: 'model-c' };

it.each(['secret-marker', 'local'])('keeps legacy connections with unrelated rules (%s)', async key => {
  vi.spyOn(env, 'resolveProviderCredentialWithSource').mockResolvedValue({ credential: key });
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    delete registry.providers[0]!.authType;
    registry.providers[0]!.authRef = 'keyring:provider:custom-source';
    saveRegistry(registry);
  });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main([...args, '--dry-run'])).toBe(0);
  expect(launchClaude).not.toHaveBeenCalled();
  expect(await main(args)).toBe(0);
  const [child, model] = vi.mocked(launchClaude).mock.calls[0]!;
  expect(model).toBe(source.modelId);
  if (key === 'local') {
    expect(child.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1');
    expect(child.ANTHROPIC_BASE_URL).not.toBe(new URL(direct.baseURL).origin);
  } else {
    expect(child.ANTHROPIC_BASE_URL).toBe(new URL(direct.baseURL).origin);
    expect(child.ANTHROPIC_API_KEY).toBe(key);
  }
  expect(direct.received).toEqual([{ model: source.modelId }]);
});

it('distinguishes the same model behind a private gateway from a direct connection', async () => {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    registry.providers[0]!.modelsCache!.models[0]!.compatibility = { supportsCountTokens: false };
    saveRegistry(registry);
  });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch }] }));
  for (const rules of [true, false]) {
    if (!rules) writeFileSync(getWebToolsPath(), '{}');
    expect(await main(args)).toBe(0);
    const [env] = vi.mocked(launchClaude).mock.calls.at(-1)!;
    expect(env.ANTHROPIC_BASE_URL).not.toBe(new URL(direct.baseURL).origin);
    expect(env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1');
    expect(direct.received).toHaveLength(rules ? 1 : 2);
    expect(target.received).toHaveLength(0);
  }
});

it.each([['--model', other.modelId], ['--model=model-a', '--model=model-c[1m]']])(
  'does not let additional model arguments bypass a direct rule: %s', async (...extra) => {
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
    expect(await main([...args, '--', ...extra])).toBe(1);
    expect(launchClaude).not.toHaveBeenCalled();
    expect(direct.received).toHaveLength(0);
    expect(target.received).toHaveLength(0);
  },
);

it.each([false, true])('keeps anonymous custom models in the catalog despite a key override (TTY: %s)', async tty => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    vi.stubEnv('CLODEX_KEY_CUSTOM_TARGET', 'override-marker');
    vi.stubEnv('TEST_MISSING_KEY', undefined);
    withRegistryWriteLockSync(() => {
      const registry = loadRegistryStrict();
      registry.providers.push({ ...registry.providers[0]!, id: 'missing', name: 'Missing', authRef: 'env:TEST_MISSING_KEY' });
      saveRegistry(registry);
    });
    writeFileSync(getConfigPath(), JSON.stringify({ recentModelsByProvider: { [webFetch.providerId]: [webFetch.modelId] } }));
    for (const rules of [false, true]) {
      if (rules) writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch }] }));
      if (tty) {
        vi.mocked(select).mockImplementationOnce(async options => {
          const ids = options.options.map(option => option.value);
          expect(ids).toContain(source.providerId);
          expect(ids).toContain(webFetch.providerId);
          expect(ids).not.toContain('missing');
          return webFetch.providerId;
        }).mockResolvedValueOnce(webFetch.modelId);
        vi.mocked(confirm).mockResolvedValueOnce(true);
      }
      vi.mocked(launchClaude).mockImplementationOnce(async env => {
        const result = await post(Number(new URL(env.ANTHROPIC_BASE_URL!).port), '/v1/messages', JSON.stringify({
          model: webFetch.modelId, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }],
        }), { 'x-api-key': env.ANTHROPIC_API_KEY! });
        return result.status === 200 ? 0 : 1;
      });
      const explicit = tty ? [] : ['--provider', webFetch.providerId, '--model', webFetch.modelId];
      expect(await main(['claude', '--endpoint', ...explicit])).toBe(0);
      expect(target.received.map(request => request.model)).toEqual(Array(rules ? 2 : 1).fill(webFetch.modelId));
    }
    expect(direct.received).toHaveLength(0);
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it('keeps the catalog refusal for a process-scoped key without revealing it', async () => {
  vi.stubEnv('CLODEX_KEY_CUSTOM_SOURCE', 'override-marker');
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(args)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/CLODEX_KEY_CUSTOM_SOURCE.*unset/));
  expect(error.mock.calls.flat().join(' ')).not.toContain('override-marker');
  expect(launchClaude).not.toHaveBeenCalled();
});

function addOAuthAccount(id: 'chatgpt' | 'openai-oauth', name: string) {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    const addedAt = new Date().toISOString();
    const authRef = `keyring:oauth:provider:${id}`;
    registry.providers.push({
      id, templateId: id === 'chatgpt' ? id : 'openai', name: id, enabled: true, addedAt,
      authType: 'oauth', authRef, api: { npm: '@ai-sdk/openai' },
      authAccounts: { [name]: { authRef: `${authRef}:account:${name}`, addedAt } },
    });
    saveRegistry(registry);
  });
}

it.each([3, 4])('persists the selected OAuth account from v%s with unrelated rules', async schemaVersion => {
  addOAuthAccount('chatgpt', 'work');
  const { providers } = loadRegistryStrict();
  const chat = providers.at(-1)!;
  chat.activeAuthAccount = 'work';
  if (schemaVersion === 4) chat.authAccounts!.work!.modelsCache = providers[1]!.modelsCache!;
  writeFileSync(getProvidersPath(), JSON.stringify({ schemaVersion, providers }));
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(args)).toBe(0);
  const persisted = JSON.parse(readFileSync(getProvidersPath(), 'utf8'));
  expect(persisted.schemaVersion).toBe(5);
  expect(persisted.providers.at(-1)).toMatchObject({
    activeAuthAccount: 'work', authRef: chat.authAccounts!.work!.authRef, defaultAuthRef: chat.authRef,
  });
  expect(persisted.providers.at(-1).modelsCache).toEqual(chat.authAccounts!.work!.modelsCache);
  expect(direct.received).toEqual([{ model: source.modelId }]);
});

it.each([false, true])('refuses a missing OAuth account even with unrelated WebFetch rules (dry run: %s)', async dry => {
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', 'work');
  addOAuthAccount('chatgpt', 'personal');
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(dry ? [...args, '--dry-run'] : args)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/CLODEX_OAUTH_ACCOUNT=work.*no account named/));
  expect(launchClaude).not.toHaveBeenCalled();
  if (dry) expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
});

it('warns once but keeps the direct route when another provider has the selected account', async () => {
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', 'work');
  addOAuthAccount('chatgpt', 'personal');
  addOAuthAccount('openai-oauth', 'work');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main([...args, '--dry-run'])).toBe(0);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/CLODEX_OAUTH_ACCOUNT=work.*"chatgpt".*unavailable/));
  expect(await main(args)).toBe(0);
  expect(warn.mock.calls.filter(([message]) => message.includes('CLODEX_OAUTH_ACCOUNT'))).toHaveLength(1);
  expect(vi.mocked(launchClaude).mock.calls[0]![0]).toMatchObject({
    ANTHROPIC_BASE_URL: new URL(direct.baseURL).origin, ANTHROPIC_API_KEY: 'secret-marker',
  });
  expect(direct.received).toEqual([{ model: source.modelId }]);
});

it('checks the selected model in a dry run without saving preferences or launching', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const preview = ['claude', '--endpoint', '--model', 'custom-source__model-a', '--dry-run', '--save-mode'];
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch }] }));
  expect(await main(preview)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
  expect(log.mock.calls.flat().join(' ')).not.toContain('127.0.0.1');
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(preview)).toBe(0);
  expect(log.mock.calls.flat().join(' ')).toContain('direct passthrough');
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
  expect(launchClaude).not.toHaveBeenCalled();
  expect(direct.received).toHaveLength(0);
  expect(target.received).toHaveLength(0);
});

it.each([false, true])('blocks an interactive direct connection with a context override (dry run: %s)', async dry => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    const prefs = JSON.stringify({ recentModelsByProvider: { [source.providerId]: [source.modelId] } });
    writeFileSync(getConfigPath(), prefs);
    const launch = ['claude', '--endpoint', '--context', 'custom-source:model-a=max', ...(dry ? ['--dry-run'] : [])];
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch }], invalid: true }));
    expect(await main(launch)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/Unexpected field/i));
    expect(select).not.toHaveBeenCalled();
    for (const policy of [{ rules: [{ source, webFetch }] }, { rules: [{ source: other, webFetch }], unknownSource: { webFetch } }]) {
      writeFileSync(getWebToolsPath(), JSON.stringify(policy));
      vi.mocked(console.error).mockClear();
      vi.mocked(select).mockResolvedValueOnce(source.providerId).mockResolvedValueOnce(source.modelId);
      vi.mocked(confirm).mockResolvedValueOnce(true);
      expect(await main(launch)).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
      expect(launchClaude).not.toHaveBeenCalled();
      if (dry) expect(readFileSync(getConfigPath(), 'utf8')).toBe(prefs);
    }
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it.each([false, true])('checks the saved or interactively selected direct model (TTY: %s)', async tty => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    vi.stubEnv('CLAUDE_CODE_WEB_FETCH_AGENT', '1');
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-secret-marker');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://address-marker.invalid');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prefs = JSON.stringify({
      lastProvider: source.providerId, lastModel: source.modelId,
      recentModelsByProvider: { [source.providerId]: [source.modelId] },
    });
    writeFileSync(getConfigPath(), prefs);
    const run = async (accept: boolean) => {
      if (tty) {
        vi.mocked(select).mockResolvedValueOnce(source.providerId).mockResolvedValueOnce(source.modelId);
        vi.mocked(confirm).mockResolvedValueOnce(accept);
      }
      stdout.mockClear();
      const code = await main(['claude', '--endpoint', '--save-mode', '--trace']);
      const output = stdout.mock.calls.map(([text]) => text).join('');
      if (!tty) expect(output).not.toMatch(/env-secret-marker|address-marker/);
      return { code, panel: output.match(/Env overrides.*?╯/s)?.[0] };
    };
    // Cancel after the panel so the no-rules control sends no request.
    const baseline = tty ? await run(false) : undefined;
    if (baseline) {
      expect(baseline.panel).toContain('ANTHROPIC_API_KEY');
      expect(baseline.panel).toContain('ANTHROPIC_BASE_URL');
      vi.mocked(confirm).mockClear();
    }
    for (const ruleSource of [source, other]) {
      writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: ruleSource, webFetch }] }));
      const { code, panel } = await run(true);
      if (baseline) expect(panel).toBe(baseline.panel);
      if (ruleSource === source) {
        expect(code).toBe(1);
        expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
        expect(launchClaude).not.toHaveBeenCalled();
      } else {
        expect(code).toBe(0);
        expect(vi.mocked(launchClaude).mock.calls[0]![0].CLAUDE_CODE_WEB_FETCH_AGENT).toBe('1');
        expect(direct.received).toEqual([{ model: source.modelId }]);
      }
    }
    if (tty) expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it.each([undefined, other, { ...source, providerId: 'other' }, { anthropicModelId: 'claude-haiku-5-5' }])(
  'keeps the original direct endpoint when no rule applies (%j)', async ruleSource => {
    if (ruleSource) writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: ruleSource, webFetch }] }));
    expect(await main(args)).toBe(0);
    expect(launchClaude).toHaveBeenCalledOnce();
    const [env, model] = vi.mocked(launchClaude).mock.calls[0]!;
    expect(env.ANTHROPIC_BASE_URL).toBe(new URL(direct.baseURL).origin);
    expect(env.ANTHROPIC_API_KEY).toBe('secret-marker');
    expect(env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBeUndefined();
    expect(model).toBe(source.modelId);
    expect(direct.received).toEqual([{ model: source.modelId }]);
    expect(target.received).toHaveLength(0);
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8'))).toMatchObject({
      claudeBridgeMode: 'endpoint', lastModel: source.modelId, lastProvider: source.providerId,
    });
  },
);

it.each([
  { rules: [{ source, webFetch }] },
  { rules: [{ source: { ...source, modelId: 'model-a[1m]' }, webFetch }] },
  { rules: [{ source: { anthropicModelId: 'claude-haiku-5-5' }, webFetch }], unknownSource: { webFetch } },
  { rules: [{ source: other, webFetch }], unknownSource: { webFetch } },
])('refuses a direct launch before starting the client with %j', async policy => {
  const rules = JSON.stringify(policy);
  writeFileSync(getWebToolsPath(), rules);
  expect(await main([...args, '--trace', '--', 'question-marker'])).toBe(1);
  expect(launchClaude).not.toHaveBeenCalled();
  expect(direct.received).toHaveLength(0);
  expect(target.received).toHaveLength(0);
  expect(readFileSync(getWebToolsPath(), 'utf8')).toBe(rules);
  expect(existsSync(getLogsPath())).toBe(false);
  const error = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(error).toMatch(/web-tools\.json.*direct.*WebFetch.*gateway/i);
  expect(error).not.toMatch(/question-marker|secret-marker|127\.0\.0\.1/);
  const control = await post(Number(new URL(target.baseURL).port), '/v1/chat/completions', '{}', {});
  expect(control.status).toBe(200);
  expect(target.received).toEqual([{}]);
});
