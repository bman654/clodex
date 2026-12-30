import { log } from '@clack/prompts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { findClaudeBinary } from '../src/launch.js';
import { runPatchCommand } from '../src/patcher.js';
import { getConfigPath } from '../src/paths.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { refreshModelsDevCacheAsync } from '../src/registry/models-dev.js';
import { readWebFetchRules } from '../src/web-tools.js';

vi.mock('../src/claude-version-cache.js', async original => ({
  ...await original<typeof import('../src/claude-version-cache.js')>(),
  readClaudeVersionForLaunch: async () => ({ version: '2.1.323', file: '/fake/claude' }),
}));
vi.mock('../src/patcher.js', async original => ({
  ...await original<typeof import('../src/patcher.js')>(), runPatchCommand: vi.fn(async () => 0),
}));
vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(),
  findClaudeBinary: vi.fn(() => null),
}));
vi.mock('../src/http-proxy/server.js', async original => ({
  ...await original<typeof import('../src/http-proxy/server.js')>(),
  startHttpProxy: vi.fn(async () => { throw new Error('unexpected proxy start'); }),
}));

vi.mock('../src/registry/models-dev.js', async original => ({
  ...await original<typeof import('../src/registry/models-dev.js')>(),
  refreshModelsDevCacheAsync: vi.fn(),
}));

let file: string;
beforeEach(() => {
  const home = mkdtempSync(join(process.env.HOME!, 'web-tools-'));
  vi.stubEnv('CLODEX_HOME', home);
  file = join(home, 'web-tools.json');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const source = { providerId: 'openai', modelId: 'model-a' };
const webFetch = { providerId: 'other', modelId: 'model-b' };
const rule = { source, webFetch };
const direct = { source: { anthropicModelId: 'claude-haiku-5-5' }, webFetch };
const withFallback = { rules: [rule], unknownSource: { webFetch } };

it('reads the WebFetch target for each source independently of the fallback', () => {
  const x = { providerId: 'first', modelId: 'model-x' };
  const y = { providerId: 'second', modelId: 'model-y' };
  const z = { providerId: 'third', modelId: 'model-z' };
  for (const [catalog, claude, fallback] of [
    [x, y, z], [y, x, z], [y, x, { ...z, modelId: 'models/replacement[1m]' }], [y, x, undefined],
    [x, { ...x, providerId: 'second' }, { ...x, providerId: 'third' }],
    [{ ...x, modelId: 'model:free' }, { ...y, modelId: 'org/name:free' }, { ...z, modelId: 'models/name' }],
  ] as const) {
    writeFileSync(file, JSON.stringify({
      rules: [{ source, webFetch: catalog }, { source: direct.source, webFetch: claude }],
      unknownSource: fallback && { webFetch: fallback },
    }));
    const rules = readWebFetchRules();
    expect(rules?.targetFor(source)).toEqual(catalog);
    expect(rules?.targetFor(direct.source)).toEqual(claude);
    expect(rules?.targetFor({ anthropicModelId: 'models/CLAUDE-HAIKU-5-5[2m]' })).toEqual(claude);
    expect(rules?.targetFor({ ...source, providerId: 'unlisted' })).toBeUndefined();
    expect(rules?.targetFor({ anthropicModelId: 'claude-sonnet-5-5' })).toBeUndefined();
    expect(rules?.fallback).toEqual(fallback);
  }
});

async function refusal(args: string[]): Promise<string> {
  const code = await main(args);
  expect(code).toBe(1);
  expect(findClaudeBinary).not.toHaveBeenCalled();
  expect(refreshModelsDevCacheAsync).not.toHaveBeenCalled();
  const error = vi.mocked(console.error).mock.calls.flat().join(' ');
  expect(error).not.toContain('private-marker');
  return error;
}

it.each([
  { args: ['--provider', 'openai'], reason: /both --provider and --model are required/i },
  { args: [], reason: /wizard requires a TTY.*--provider and --model/i },
  { args: ['--', '--print'], reason: /print mode requires --provider and --model/i },
])('keeps the usual launch error ($reason) with active rules', async ({ args, reason }) => {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    writeFileSync(file, JSON.stringify({ rules: [rule] }));
    vi.mocked(findClaudeBinary).mockReturnValueOnce('/fake/claude');
    expect(await main(['claude', '--endpoint', '--dry-run', ...args])).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(reason));
  } finally {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

it('rejects network trust flags before saving a mode or migrating the saved password', async () => {
  writeFileSync(file, JSON.stringify({ rules: [rule, direct], unknownSource: { webFetch }, trustNetworkClients: true }));
  const saved = '{"server":{"savedPassword":"private-marker","listenMode":"network"}}';
  writeFileSync(getConfigPath(), saved);
  expect(await refusal(['server', '--endpoint', '--save-mode'])).toMatch(/web-tools\.json.*unexpected field/i);
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(saved);
});

it('does not treat unreadable web-tools.json as absent', async () => {
  mkdirSync(file);
  const error = await refusal(['claude', '--endpoint', '--dry-run']);
  expect(error).toContain('web-tools.json: cannot read');
});

it.skipIf(process.platform === 'win32')('refuses a dangling symlink instead of opting out', async () => {
  symlinkSync('missing.json', file);
  expect(await refusal(['claude'])).toContain('web-tools.json: cannot read');
});

it('rejects invalid UTF-8 instead of replacing a byte inside a model ID', async () => {
  const data = Buffer.from(JSON.stringify({ rules: [rule] }));
  data[data.indexOf('model-a')] = 0xff;
  writeFileSync(file, data);
  expect(await refusal(['claude'])).toContain('web-tools.json: invalid JSON');
});

it('reports the invalid field even when its value is nested too deeply to stringify', async () => {
  writeFileSync(file, `{"rules":[${'['.repeat(20000)}${']'.repeat(20000)}]}`);
  expect(await refusal(['claude'])).toContain('web-tools.json: rules[0]:');
});

it('keeps a literal models/ prefix inside a catalog ID distinct', () => {
  const second = { source: { ...source, modelId: 'models/model-a' }, webFetch: source };
  writeFileSync(file, JSON.stringify({ rules: [rule, second] }));
  const rules = readWebFetchRules();
  expect(rules?.targetFor(source)).toEqual(webFetch);
  expect(rules?.targetFor(second.source)).toEqual(source);
});

it('previews proxy rules without saving a mode or requiring preferences', async () => {
  writeFileSync(file, JSON.stringify(withFallback));
  vi.mocked(findClaudeBinary).mockReturnValueOnce('/fake/claude');
  expect(await main(['claude', '--proxy', '--dry-run', '--save-mode'])).toBe(0);
  expect(readdirSync(process.env.CLODEX_HOME!)).toEqual(['web-tools.json']);
});

function setUpFavorite() {
  const now = new Date().toISOString();
  const registry = emptyRegistry();
  registry.providers.push({
    id: 'custom-local', name: 'Local', templateId: 'custom-openai', enabled: true, addedAt: now,
    authType: 'none', authRef: 'none:anonymous', api: { npm: '@ai-sdk/openai-compatible', url: 'http://127.0.0.1:9000/v1' },
    modelsCache: { fetchedAt: now, models: [{
      id: 'model-a', name: 'Local', upstreamModelId: 'model-a', modelFormat: 'openai', contextWindow: 200_000,
    }] },
  });
  withRegistryWriteLockSync(() => saveRegistry(registry));
  writeFileSync(getConfigPath(), JSON.stringify({ favoriteModels: [{ providerId: 'custom-local', modelId: 'model-a' }] }));
  writeFileSync(file, JSON.stringify(withFallback));
  vi.mocked(findClaudeBinary).mockReturnValueOnce('/fake/claude');
}

it.each([false, true])('shows available favorites in a proxy preview with rules (context: %s)', async context => {
  setUpFavorite();
  const prefs = readFileSync(getConfigPath(), 'utf8');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const extra = context ? ['--context', 'clodex:custom-local:model-a=max'] : [];
  expect(await main(['claude', '--proxy', '--dry-run', '--save-mode', ...extra])).toBe(0);
  expect(output.mock.calls.flat().join(' ')).toContain('clodex:custom-local:model-a');
  expect(readFileSync(getConfigPath(), 'utf8')).toBe(prefs);
  expect(readdirSync(process.env.CLODEX_HOME!).sort()).toEqual(['config.json', 'providers.json', 'web-tools.json']);
});

it('keeps the usual unknown model error with a fallback rule', async () => {
  setUpFavorite();
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  expect(await main(['claude', '--endpoint', '--dry-run', '--model', 'custom-local__missing'])).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/provider\/model not found: custom-local \/ missing/i));
});

it('keeps the usual empty catalog warning with active rules', async () => {
  vi.mocked(findClaudeBinary).mockReturnValueOnce('/fake/claude');
  writeFileSync(file, JSON.stringify(withFallback));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  expect(await main(['claude', '--endpoint', '--dry-run', '--model', 'openai__missing'])).toBe(0);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no providers available/i));
});

it.each([
  [[], 'root'],
  [{ 'private-marker': true }, 'root'],
  [{ trustNetworkClients: 'yes' }, 'root'],
  [{ trustNetworkClients: true }, 'root'],
  [{ rules: [rule], trustNetworkClients: false }, 'root'],
  [{ rules: [rule], webSearch: webFetch }, 'root'],
  [{ rules: [{ source, webFetch: 'deny' }] }, 'rules[0].webFetch'],
  [{ unknownSource: { webFetch: 'deny' } }, 'unknownSource.webFetch'],
  [{ rules: [rule], unknownSource: { webFetch: 'deny' } }, 'unknownSource.webFetch'],
  [{ unknownSource: { webFetch } }, 'unknownSource.webFetch'],
  [{ rules: null }, 'rules'],
  [{ rules: [rule, null] }, 'rules[1]'],
  [{ rules: [{ webFetch }] }, 'rules[0].source'],
  [{ rules: [{ source }] }, 'rules[0].webFetch'],
  [{ rules: [{ ...rule, webSearch: webFetch }] }, 'rules[0]'],
  [{ rules: [{ ...rule, source: { ...source, ...direct.source } }] }, 'rules[0].source'],
  [{ rules: [{ ...rule, source: { anthropicModelId: 'model-a' } }] }, 'rules[0].source.anthropicModelId'],
  [{ rules: [{ ...rule, source: { modelId: 'a' } }] }, 'rules[0].source.providerId'],
  [{ rules: [{ ...rule, webFetch: { providerId: 'target' } }] }, 'rules[0].webFetch.modelId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, apiKey: 'private-marker' } }] }, 'rules[0].webFetch'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, baseURL: 'private-marker' } }] }, 'rules[0].webFetch'],
  [{ rules: [rule, { ...direct, webFetch: { ...webFetch, modelId: 'https://private-marker/' } }] }, 'rules[1].webFetch.modelId'],
  [{ rules: [rule], unknownSource: { webFetch: { ...webFetch, modelId: 'https:[1m]//private-marker/' } } }, 'unknownSource.webFetch.modelId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, modelId: 'file:/private-marker' } }] }, 'rules[0].webFetch.modelId'],
  [{ rules: [{ ...rule, source: { ...source, modelId: '//example.org/model' } }] }, 'rules[0].source.modelId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, modelId: 'https:example.org/model' } }] }, 'rules[0].webFetch.modelId'],
  [{ rules: [rule], unknownSource: { webFetch: { ...webFetch, modelId: 'HTTP:example.org/model' } } }, 'unknownSource.webFetch.modelId'],
  [{ rules: [{ ...rule, source: { ...source, modelId: 'wss:example.org/model' } }] }, 'rules[0].source.modelId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, modelId: 'ws:example.org/model' } }] }, 'rules[0].webFetch.modelId'],
  [{ rules: [rule], unknownSource: { webFetch: { ...webFetch, modelId: 'ftp:example.org/model' } } }, 'unknownSource.webFetch.modelId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, providerId: 'https://private-marker/' } }] }, 'rules[0].webFetch.providerId'],
  [{ rules: [{ ...rule, webFetch: { ...webFetch, modelId: '  ' } }] }, 'rules[0].webFetch.modelId'],
  [{ unknownSource: {} }, 'unknownSource.webFetch'],
  [{ unknownSource: { webFetch: 'allow' } }, 'unknownSource.webFetch'],
  [{ unknownSource: { webSearch: 'deny' } }, 'unknownSource'],
  [{ rules: [], unknownSource: { webFetch } }, 'unknownSource.webFetch'],
  [{ rules: [rule], unknownSource: { webFetch: { ...webFetch, token: 'private-marker' } } }, 'unknownSource.webFetch'],
] as const)('rejects the whole file for %j at %s', async (invalid, field) => {
  const contents = JSON.stringify(invalid);
  writeFileSync(file, contents);
  const error = await refusal(['claude', '--proxy', '--save-mode']);
  expect(readFileSync(file, 'utf8')).toBe(contents);
  expect(error).toContain(`web-tools.json: ${field}:`);
  expect(error).not.toMatch(/not supported by this launch|deny|trustNetworkClients/);
  expect(readdirSync(process.env.CLODEX_HOME!)).toEqual(['web-tools.json']);
});

it.each([
  [rule, source],
  [rule, { ...source, modelId: 'model-a[1m]' }],
  [direct, { anthropicModelId: 'CLAUDE-HAIKU-5-5[2m]' }],
])('refuses duplicate sources even with different targets: %j and %j', async (first, second) => {
  writeFileSync(file, JSON.stringify({ rules: [first, { source: second, webFetch: source }] }));
  expect(await refusal(['server', '--endpoint'])).toMatch(/rules\[1\].source: duplicate/i);
});

it('keeps same-named models on distinct connections separate', async () => {
  const second = { source: { ...source, providerId: 'other' }, webFetch: source };
  writeFileSync(file, JSON.stringify({ rules: [rule, second] }));
  const rules = readWebFetchRules();
  expect(rules?.targetFor(source)).toEqual(webFetch);
  expect(rules?.targetFor(second.source)).toEqual(source);
});

it.each([
  '{"rules":[null],"rules":[]}',
  `{"rules":[${JSON.stringify(rule)}],"unknownSource":{"webFetch":"private-marker","web\\u0046etch":${JSON.stringify(webFetch)}}}`,
])('does not let duplicate fields silently replace a policy: %s', async json => {
  writeFileSync(file, json);
  expect(await refusal(['claude', '--proxy'])).toMatch(/web-tools\.json: root: duplicate/i);
});

it('keeps help, version, provider listing and restore available with both files broken', async () => {
  writeFileSync(file, '{');
  writeFileSync(getConfigPath(), '[');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const args of [['claude', '--help'], ['server', '--help'], ['server', '--version'], ['providers', 'list'], ['patch', '--restore']]) {
    expect(await main(args)).toBe(0);
  }
  expect(runPatchCommand).toHaveBeenCalledWith(expect.objectContaining({ restore: true }));
  expect(readFileSync(getConfigPath(), 'utf8')).toBe('[');
});

it.each([undefined, {}, { rules: [] }])('still reaches client discovery with bad preferences and no rules (%j)', async config => {
  if (config) writeFileSync(file, JSON.stringify(config));
  writeFileSync(getConfigPath(), '[');
  await main(['claude', '--endpoint', '--dry-run', '--save-mode']);
  expect(findClaudeBinary).toHaveBeenCalledOnce();
  expect(readFileSync(getConfigPath(), 'utf8')).toBe('[');
});

it('rejects malformed web rules before --save-mode writes the server preferences', async () => {
  writeFileSync(file, '{"private-marker":');
  const code = await main(['server', '--endpoint', '--save-mode', '--quick']);
  expect(existsSync(getConfigPath())).toBe(false);
  expect(code).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/web-tools\.json.*JSON/));
  expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('private-marker'));
  expect(readFileSync(file, 'utf8')).toBe('{"private-marker":');
});
