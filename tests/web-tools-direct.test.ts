import { confirm, log, select } from '@clack/prompts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { findClaudeBinary, launchClaude } from '../src/launch.js';
import { runLaunchPatchCheck } from '../src/patcher.js';
import { getConfigPath, getLogsPath, getProvidersPath, getWebToolsPath } from '../src/paths.js';
import { emptyRegistry, loadRegistryStrict, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { startScriptedOpenAiUpstream, type ScriptedOpenAiUpstream } from './helpers/scripted-openai-upstream.js';
import { post } from './helpers/translated-gateways.js';

const openKeyring = vi.hoisted(() => vi.fn());
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    constructor() { openKeyring(); }
    getPassword() { return 'secret-marker'; }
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

it.each(['mode', 'model'])('preserves preferences damaged after checking the rules but before saving the %s', async stage => {
  const rules = JSON.stringify({ rules: [{ source: other, webFetch }] });
  writeFileSync(getWebToolsPath(), rules);
  const damage = () => writeFileSync(getConfigPath(), '{"private-marker":');
  if (stage === 'mode') {
    vi.mocked(findClaudeBinary).mockImplementationOnce(() => { damage(); return '/fake/claude'; });
  } else {
    vi.mocked(runLaunchPatchCheck).mockImplementationOnce(async () => damage());
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await main(args)).toBe(0);
  expect(readFileSync(getConfigPath(), 'utf8')).toBe('{"private-marker":');
  expect(readFileSync(getWebToolsPath(), 'utf8')).toBe(rules);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not saved.*config\.json/i));
  expect(warn.mock.calls.flat().join(' ')).not.toContain('private-marker');
  expect(direct.received).toEqual([{ model: source.modelId }]);
});

it('saves a checked launch alongside preferences changed during client setup', async () => {
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  const edit = { future: true, recentModelsByProvider: { other: ['concurrent'] } };
  vi.mocked(runLaunchPatchCheck).mockImplementationOnce(async () => writeFileSync(getConfigPath(), JSON.stringify(edit)));
  expect(await main(args)).toBe(0);
  expect(JSON.parse(readFileSync(getConfigPath(), 'utf8'))).toMatchObject({
    future: true, claudeBridgeMode: 'endpoint', lastModel: source.modelId,
    recentModelsByProvider: { other: ['concurrent'], [source.providerId]: [source.modelId] },
  });
});

it('reports a damaged list before the interactive preview reads it', async () => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
    const damaged = '{"recentModelsByProvider":{"custom-source":"invalid"}}';
    writeFileSync(getConfigPath(), damaged);
    vi.mocked(select).mockResolvedValueOnce(source.providerId);
    expect(await main(['claude', '--endpoint', '--dry-run'])).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/config\.json.*recentModelsByProvider/));
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(damaged);
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it('does not overwrite a damaged model list when a direct launch saves its choices', async () => {
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  const damaged = '{"recentModelsByProvider":{"custom-source":"invalid"}}';
  vi.mocked(runLaunchPatchCheck).mockImplementationOnce(async () => writeFileSync(getConfigPath(), damaged));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await main(args)).toBe(0);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not saved.*recentModelsByProvider/));
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(damaged);
});

it('keeps unrelated model lists and treats an inherited provider name as a new history', async () => {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    registry.providers[0]!.id = 'constructor';
    saveRegistry(registry);
  });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  const edit = { recentModelsByProvider: { other: 'invalid' } };
  vi.mocked(runLaunchPatchCheck).mockImplementationOnce(async () => writeFileSync(getConfigPath(), JSON.stringify(edit)));
  expect(await main(args.map(arg => arg === source.providerId ? 'constructor' : arg))).toBe(0);
  expect(JSON.parse(readFileSync(getConfigPath(), 'utf8')).recentModelsByProvider).toEqual({
    other: 'invalid', constructor: [source.modelId],
  });
});

it('does not probe a legacy key to guess whether the launch would need a gateway', async () => {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    delete registry.providers[0]!.authType;
    registry.providers[0]!.authRef = 'keyring:provider:custom-source';
    saveRegistry(registry);
  });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main([...args, '--dry-run'])).toBe(1);
  expect(await main(args)).toBe(1);
  expect(openKeyring).not.toHaveBeenCalled();
  expect(launchClaude).not.toHaveBeenCalled();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
});

it('distinguishes the same model behind a private gateway from a direct connection', async () => {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    registry.providers[0]!.modelsCache!.models[0]!.compatibility = { supportsCountTokens: false };
    saveRegistry(registry);
  });
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(args)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/WebFetch routing is not supported/i));
  expect(launchClaude).not.toHaveBeenCalled();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
  expect(direct.received).toHaveLength(0);
  expect(target.received).toHaveLength(0);

  writeFileSync(getWebToolsPath(), '{}');
  expect(await main(args)).toBe(0);
  const [env] = vi.mocked(launchClaude).mock.calls[0]!;
  expect(env.ANTHROPIC_BASE_URL).not.toBe(new URL(direct.baseURL).origin);
  expect(env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1');
  expect(direct.received).toHaveLength(1);
});

it('refuses an unreadable route without printing the registry or starting the client', async () => {
  writeFileSync(getProvidersPath(), '{"secret-marker":oops}');
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main([...args, '--trace'])).toBe(1);
  const error = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(error).toMatch(/providers\.json.*check/i);
  expect(error).not.toContain('secret-marker');
  expect(launchClaude).not.toHaveBeenCalled();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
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

it('keeps the catalog refusal for a process-scoped key without revealing it', async () => {
  vi.stubEnv('CLODEX_KEY_CUSTOM_SOURCE', 'override-marker');
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(args)).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/CLODEX_KEY_CUSTOM_SOURCE.*unset/));
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    expect(await main(['claude', '--endpoint'])).toBe(1);
    expect(error).toHaveBeenNthCalledWith(2, expect.stringMatching(/CLODEX_KEY_CUSTOM_SOURCE.*unset/));
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
  expect(error.mock.calls.flat().join(' ')).not.toContain('override-marker');
  expect(launchClaude).not.toHaveBeenCalled();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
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

function useStoredDirectKey() {
  withRegistryWriteLockSync(() => {
    const registry = loadRegistryStrict();
    registry.providers[0]!.authRef = 'keyring:provider:custom-source';
    saveRegistry(registry);
  });
}

it.each(['launch', 'preview', 'stored key'])('refuses a missing OAuth account even with unrelated WebFetch rules (%s)', async mode => {
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', 'work');
  addOAuthAccount('chatgpt', 'personal');
  if (mode === 'stored key') useStoredDirectKey();
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  expect(await main(mode === 'preview' ? [...args, '--dry-run'] : args)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/CLODEX_OAUTH_ACCOUNT=work.*no account named/));
  expect(openKeyring).not.toHaveBeenCalled();
  expect(launchClaude).not.toHaveBeenCalled();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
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
  expect(warn).toHaveBeenCalledOnce();
  expect(openKeyring).not.toHaveBeenCalled();
  expect(vi.mocked(launchClaude).mock.calls[0]![0]).toMatchObject({
    ANTHROPIC_BASE_URL: new URL(direct.baseURL).origin, ANTHROPIC_API_KEY: 'secret-marker',
  });
  expect(direct.received).toEqual([{ model: source.modelId }]);
});

it('previews a direct connection without opening the credential store or checking patches', async () => {
  useStoredDirectKey();
  writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
  const code = await main([...args, '--dry-run']);
  expect(openKeyring).not.toHaveBeenCalled();
  expect(runLaunchPatchCheck).not.toHaveBeenCalled();
  expect(code).toBe(0);
  expect(launchClaude).not.toHaveBeenCalled();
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

it.each([false, true])('keeps a blocked interactive launch read-only (dry run: %s)', async dry => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    writeFileSync(getConfigPath(), JSON.stringify({ favoriteModels: [source] }));
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }] }));
    const launch = ['claude', '--endpoint', ...(dry ? ['--dry-run'] : [])];
    vi.mocked(select).mockResolvedValueOnce('__favorites__').mockResolvedValueOnce('0');
    expect(await main(launch)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/WebFetch routing is not supported/i));
    expect(select).not.toHaveBeenCalled();
    vi.mocked(select).mockReset();
    writeFileSync(getConfigPath(), saved);
    const registry = loadRegistryStrict();
    registry.providers.push({
      id: 'openai', templateId: 'openai', name: 'OpenAI', authType: 'oauth', authRef: 'env:TEST_UNUSED_KEY',
      enabled: true, api: { npm: '@ai-sdk/openai' }, addedAt: new Date().toISOString(),
    });
    const original = JSON.stringify(registry);
    writeFileSync(getProvidersPath(), original);
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: other, webFetch }], unknownSource: { webFetch } }));
    const code = await main(launch);
    expect(readFileSync(getProvidersPath(), 'utf8')).toBe(original);
    expect(code).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
    expect(select).not.toHaveBeenCalled();
    expect(launchClaude).not.toHaveBeenCalled();

    const prefs = JSON.stringify({ recentModelsByProvider: { [source.providerId]: [source.modelId] } });
    writeFileSync(getConfigPath(), prefs);
    writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source, webFetch }] }));
    vi.mocked(console.error).mockClear();
    vi.mocked(select).mockResolvedValueOnce(source.providerId).mockResolvedValueOnce(source.modelId);
    vi.mocked(confirm).mockResolvedValueOnce(true);
    expect(await main([...launch, '--context', 'custom-source:model-a=max'])).toBe(1);
    expect(confirm).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
    expect(readFileSync(getProvidersPath(), 'utf8')).toBe(original);
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(prefs);
    expect(launchClaude).not.toHaveBeenCalled();
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it.each([false, true])('checks the saved or interactively selected direct model (TTY: %s)', async tty => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-secret-marker');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://address-marker.invalid');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prefs = JSON.stringify({
      lastProvider: source.providerId, lastModel: source.modelId,
      recentModelsByProvider: { [source.providerId]: [source.modelId] },
    });
    writeFileSync(getConfigPath(), prefs);
    for (const ruleSource of [source, other]) {
      if (tty) {
        vi.mocked(select).mockResolvedValueOnce(source.providerId).mockResolvedValueOnce(source.modelId);
        vi.mocked(confirm).mockResolvedValueOnce(true);
      }
      writeFileSync(getWebToolsPath(), JSON.stringify({ rules: [{ source: ruleSource, webFetch }] }));
      const code = await main(['claude', '--endpoint', '--save-mode', '--trace']);
      expect(stdout.mock.calls.map(([text]) => text).join('')).not.toMatch(/env-secret-marker|address-marker/);
      if (ruleSource === source) {
        expect(code).toBe(1);
        expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/direct.*WebFetch.*gateway/i));
        expect(launchClaude).not.toHaveBeenCalled();
        expect(readFileSync(getConfigPath(), 'utf8')).toBe(prefs);
      } else {
        expect(code).toBe(0);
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
])('refuses a direct launch before saving or starting with %j', async policy => {
  const rules = JSON.stringify(policy);
  writeFileSync(getWebToolsPath(), rules);
  expect(await main([...args, '--trace', '--', 'question-marker'])).toBe(1);
  expect(launchClaude).not.toHaveBeenCalled();
  expect(direct.received).toHaveLength(0);
  expect(target.received).toHaveLength(0);
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
  expect(readFileSync(getWebToolsPath(), 'utf8')).toBe(rules);
  expect(existsSync(getLogsPath())).toBe(false);
  const error = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(error).toMatch(/web-tools\.json.*direct.*WebFetch.*gateway/i);
  expect(error).not.toMatch(/question-marker|secret-marker|127\.0\.0\.1/);
  const control = await post(Number(new URL(target.baseURL).port), '/v1/chat/completions', '{}', {});
  expect(control.status).toBe(200);
  expect(target.received).toEqual([{}]);
});
