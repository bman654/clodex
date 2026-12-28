// What `clodex claude` hands `launchClaude` for clodex's Claude Code mod, in each bridge mode: the
// folder that goes in front of the argv, and the environment that names the mod, the gateway's
// bridge file and the window seed. The gateways and Claude Code are stand-ins; the decision, the
// materialised folder and the environment are real.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildClaudeMod } from '../scripts/build-claude-mod.mjs';
import { buildFakeNativeClaude } from './bun-blob-fixture.js';
import { probeClaudeVersion } from '../src/claude-binary.js';
import { spawnSync } from 'node:child_process';
import { bridgeFilePath } from '../src/claude-mod-bridge.js';
import { main, parseArgs, runClaudeCommand } from '../src/cli.js';
import { loadHttpProxyRoutes, startConfiguredHttpProxy } from '../src/http-proxy/index.js';
import { findClaudeBinary, launchClaude } from '../src/launch.js';
import { runLaunchPatchCheck } from '../src/patcher.js';
import { fetchProviderCatalog, resolveLocalProviderApiKey } from '../src/provider-catalog.js';
import { startProxyCatalog } from '../src/proxy.js';

const hoisted = vi.hoisted(() => ({ shippedDir: '', selections: [] as string[] }));

// The interactive wizard: each `select` takes the next scripted answer.
vi.mock('@clack/prompts', async importOriginal => ({
  ...(await importOriginal<typeof import('@clack/prompts')>()),
  select: vi.fn(async () => hoisted.selections.shift()),
  spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
}));

vi.mock('../src/launch.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/launch.js')>()),
  findClaudeBinary: vi.fn(() => '/fake/claude'),
  launchClaude: vi.fn(async () => 0),
}));
vi.mock('../src/claude-binary.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/claude-binary.js')>()),
  probeClaudeVersion: vi.fn(async () => '2.1.340'),
}));
vi.mock('../src/claude-mod-package.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/claude-mod-package.js')>();
  return { ...actual, readShippedClaudeMod: (dir?: string) => actual.readShippedClaudeMod(dir ?? hoisted.shippedDir) };
});
vi.mock('../src/proxy.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/proxy.js')>()),
  startProxyCatalog: vi.fn(),
}));
vi.mock('../src/http-proxy/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/http-proxy/index.js')>()),
  startConfiguredHttpProxy: vi.fn(),
}));
vi.mock('../src/first-run.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/first-run.js')>()),
  needsFirstRunSetup: vi.fn(async () => false),
}));
vi.mock('../src/patcher.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/patcher.js')>()),
  runLaunchPatchCheck: vi.fn(async () => undefined),
}));
vi.mock('../src/provider-catalog.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/provider-catalog.js')>()),
  fetchProviderCatalog: vi.fn(),
  resolveLocalProviderApiKey: vi.fn(),
  selectionWarningAlreadyPrinted: vi.fn(() => false),
}));

let buildRoot: string;
let modId: string;
const PROXY_PORT = 45555;
const ENDPOINT_PORT = 43123;

const modFolder = () => join(process.env.CLODEX_HOME!, 'claude-mod', modId);

beforeAll(() => {
  buildRoot = mkdtempSync(join(tmpdir(), 'clodex-run-command-mod-'));
  hoisted.shippedDir = join(buildRoot, 'claude-mod');
  modId = buildClaudeMod({ outDir: hoisted.shippedDir });
});

afterAll(() => {
  rmSync(buildRoot, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(probeClaudeVersion).mockResolvedValue('2.1.340');
  for (const name of ['CLODEX_MOD_ID', 'CLODEX_MOD_DATA', 'CLODEX_MOD_LOADED', 'CLODEX_MOD_SEED',
    'CLAUDE_CODE_PLUGIN_DIRS', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLODEX_CLAUDE_MOD', 'CLAUDE_ENV_FILE',
    'CLAUDE_CODE_WEB_FETCH_AGENT', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete process.env[name];
  hoisted.selections = [];
});

/** Run `body` with a clodex home of its own, so nothing an earlier test materialised is there. */
async function withFreshHome(body: (home: string) => Promise<void>): Promise<void> {
  const previous = process.env.CLODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), 'clodex-run-command-home-'));
  process.env.CLODEX_HOME = home;
  try {
    await body(home);
  } finally {
    process.env.CLODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

function writeBridge(path: string, body: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ contract: 1, clodexVersion: 'test', pid: process.pid, ...body }));
}

function stubProxyMode(): void {
  vi.mocked(startConfiguredHttpProxy).mockImplementation(async () => ({
    // An empty configuration's routes, as the real loader reads them.
    loaded: await loadHttpProxyRoutes(),
    handle: {
      host: '127.0.0.1',
      port: PROXY_PORT,
      caCertPath: join(process.env.CLODEX_HOME!, 'ca.pem'),
      modelIds: [],
      close: async () => {},
    },
  }));
  writeBridge(bridgeFilePath('proxy', PROXY_PORT), {
    mode: 'proxy',
    port: PROXY_PORT,
    baseWindow: 400_000,
    lookup: 'route-id',
    routes: { sol: { label: 'Sol', window: 500_000, advertise: true, identity: 'sol' } },
  });
}

function stubEndpointLaunch(): void {
  const model = {
    id: 'opencode-go/qwen3.8-max',
    name: 'Qwen 3.8 Max',
    family: 'qwen',
    brand: 'Qwen',
    modelFormat: 'anthropic' as const,
    baseUrl: 'https://api.opencode.ai',
    contextWindow: 262_144,
    compatibility: { supportsCountTokens: false },
  };
  const provider = { id: 'opencode-go', name: 'OpenCode Go', apiKey: 'k', authType: 'api' as const, models: [model] };
  vi.mocked(fetchProviderCatalog).mockResolvedValue(Object.assign([provider], { blockedProviders: new Map() }) as never);
  vi.mocked(resolveLocalProviderApiKey).mockResolvedValue('opencode-api-key');
  vi.mocked(startProxyCatalog).mockResolvedValue({ port: ENDPOINT_PORT, token: 'proxy-token', close: vi.fn() });
}

const endpointArgs = ['claude', '--endpoint', '--provider', 'opencode-go', '--model', 'opencode-go/qwen3.8-max'];

function launched() {
  expect(launchClaude).toHaveBeenCalledOnce();
  const [env, model, args, options] = vi.mocked(launchClaude).mock.calls[0]!;
  return { env, model, args, options };
}

describe('clodex claude --proxy', () => {
  it('launches with the mod, the MITM\'s bridge and the base window', async () => {
    stubProxyMode();
    // An outer session's roll call never reaches this one, which loads the mod itself.
    process.env.CLODEX_MOD_LOADED = 'aaaaaaaaaaaa';
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    const { env, model, args, options } = launched();
    expect(env).not.toHaveProperty('CLODEX_MOD_LOADED');
    expect(env).not.toHaveProperty('CLAUDE_CODE_WEB_FETCH_AGENT');
    expect(model).toBeUndefined();
    expect(args).toEqual(['-p', 'hi']);
    expect(options).toEqual({ modFolder: modFolder(), settings: expect.any(Function) });
    expect(env).toMatchObject({
      CLAUDE_CODE_PLUGIN_DIRS: modFolder(),
      CLODEX_MOD_ID: modId,
      CLODEX_MOD_DATA: bridgeFilePath('proxy', PROXY_PORT),
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '400000',
      CLODEX_MOD_SEED: '400000',
      HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
    });
    expect(existsSync(join(modFolder(), 'hooks', 'register.ts'))).toBe(true);
    expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({ mod: { kind: 'inject' }, modLoaded: true });
  });

  it('gives the launch /model picker rows from the same bridge, and the user\'s own first', async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    const config = mkdtempSync(join(tmpdir(), 'clodex-run-command-config-'));
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      writeFileSync(join(config, 'settings.json'), JSON.stringify({ modelPicker: { options: [{ model: 'mine' }] } }));
      stubProxyMode();
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      const settings = launched().options?.settings;
      expect(JSON.parse(settings!({ userSettings: true })!)).toEqual({
        modelPicker: { options: [{ model: 'mine' }, { model: 'sol', label: 'Sol', description: 'sol · via clodex · 500K context' }] },
      });
      // A launch that does not load user settings gets clodex's rows alone.
      expect(JSON.parse(settings!({ userSettings: false })!)).toEqual({
        modelPicker: { options: [{ model: 'sol', label: 'Sol', description: 'sol · via clodex · 500K context' }] },
      });
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      rmSync(config, { recursive: true, force: true });
    }
  });

  const reader = { providerId: 'custom-reader', modelId: 'reader' };
  const rules = { rules: [{ source: reader, webFetch: reader }] };

  it.each([
    ['active rules', rules, '0'],
    ['no file', undefined, '1'],
    ['an empty file object', {}, '1'],
    ['no rules', { rules: [] }, '1'],
  ] as const)('handles the web-fetch agent switch without the mod: %s', async (_label, config, expected) => {
    await withFreshHome(async home => {
      if (config) writeFileSync(join(home, 'web-tools.json'), JSON.stringify(config));
      stubProxyMode();
      process.env.CLAUDE_CODE_WEB_FETCH_AGENT = '1';
      process.env.CLODEX_CLAUDE_MOD = 'off';
      const args = ['--settings', '{"showThinkingSummaries":true}'];
      expect(await main(['claude', '--proxy', '--', ...args])).toBe(0);
      const child = launched();
      expect(child.args).toEqual(args);
      expect(child.options).toEqual({ modFolder: undefined });
      expect(child.env.CLAUDE_CODE_WEB_FETCH_AGENT).toBe(expected);
      expect(process.env.CLAUDE_CODE_WEB_FETCH_AGENT).toBe('1');
    });
  });

  it('disables only the web-fetch agent alongside proxy picker rows when rules are active', async () => {
    await withFreshHome(async home => {
      writeFileSync(join(home, 'web-tools.json'), JSON.stringify(rules));
      stubProxyMode();
      expect(await main(['claude', '--proxy', '--', '-p', 'hi'])).toBe(0);
      expect(launched().env.CLAUDE_CODE_WEB_FETCH_AGENT).toBe('0');
      const settings = launched().options?.settings;
      expect(JSON.parse(settings!({ userSettings: true })!)).toEqual({
        modelPicker: { options: [{ model: 'sol', label: 'Sol', description: 'sol · via clodex · 500K context' }] },
        permissions: { deny: ['Agent(web-fetch)'] },
      });
    });
  });

  it('passes no /model picker rows when the binary gave no Claude Code version', async () => {
    vi.mocked(probeClaudeVersion).mockResolvedValue(null);
    stubProxyMode();
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    expect(launched().options).toEqual({ modFolder: modFolder() });
  });

  it('writes why the user\'s own rows were left out to the --trace proxy debug log', async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    const config = mkdtempSync(join(tmpdir(), 'clodex-run-command-config-'));
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      writeFileSync(join(config, 'settings.json'), 'not json');
      const logs = join(process.env.CLODEX_HOME!, 'logs', 'sessions');
      const pickerLines = (): string => (existsSync(logs) ? readdirSync(logs) : [])
        .map(name => readFileSync(join(logs, name), 'utf8')).join('')
        .split('\n').filter(line => line.includes('/model picker:')).join('\n');
      stubProxyMode();
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      launched().options!.settings!({ userSettings: true });
      expect(pickerLines()).toBe('');
      vi.mocked(launchClaude).mockClear();
      stubProxyMode();
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--trace', '--', '-p', 'hi']))).toBe(0);
      expect(JSON.parse(launched().options!.settings!({ userSettings: true })!)).toEqual({
        modelPicker: { options: [{ model: 'sol', label: 'Sol', description: 'sol · via clodex · 500K context' }] },
      });
      expect(readdirSync(logs).some(name => name.includes('claude-proxy-debug'))).toBe(true);
      expect(pickerLines()).toContain(`/model picker: could not read ${join(config, 'settings.json')} as JSON`);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      rmSync(config, { recursive: true, force: true });
    }
  });

  it('keeps and leaves unmarked a caller\'s window equal to the base window', async () => {
    stubProxyMode();
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '400000';
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    const { env } = launched();
    expect(env).toMatchObject({ CLODEX_MOD_ID: modId, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '400000' });
    expect(env).not.toHaveProperty('CLODEX_MOD_SEED');
  });

  it('puts the mod in place before the patch check, and tells it when that failed', async () => {
    await withFreshHome(async () => {
      stubProxyMode();
      const modHome = join(process.env.CLODEX_HOME!, 'claude-mod');
      // Keep the bridge, and make the build's own folder unpublishable: a file where it would go.
      for (let copy = 0; copy <= 9; copy++) writeFileSync(join(modHome, copy === 0 ? modId : `${modId}-${copy}`), 'x');
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({ mod: { kind: 'inject' }, modLoaded: false });
      expect(launched().options).toEqual({ modFolder: undefined });
      expect(launched().env).not.toHaveProperty('CLODEX_MOD_ID');
    });
  });

  it('writes nothing on a dry run, and previews the patch check as the plan would run', async () => {
    await withFreshHome(async home => {
      stubProxyMode();
      // A native build, whose version the cache records: the real launch at the end proves it.
      const claude = join(home, 'claude');
      writeFileSync(claude, buildFakeNativeClaude('2.1.340', [
        { name: '/$bunfs/root/cli', contents: '' },
        { name: '/$bunfs/root/chunk-1.js', contents: '' },
        { name: '/$bunfs/root/src/plugins/functionHooks/hooks-worker/hooks-worker.js', contents: '' },
      ]), { mode: 0o755 });
      const versionCache = join(home, 'claude-versions.json');
      vi.mocked(findClaudeBinary).mockReturnValueOnce(claude);
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--dry-run']))).toBe(0);
      expect(probeClaudeVersion).toHaveBeenCalledOnce();
      expect(launchClaude).not.toHaveBeenCalled();
      expect(existsSync(modFolder())).toBe(false);
      expect(existsSync(versionCache)).toBe(false);
      expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({
        dryRun: true, mod: { kind: 'inject' }, modLoaded: true,
      });

      vi.mocked(findClaudeBinary).mockReturnValueOnce(claude);
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      expect(readFileSync(versionCache, 'utf8')).toContain('2.1.340');
    });
  });

  it('seeds the launch model\'s own window when it is a clodex route', async () => {
    stubProxyMode();
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '--model', 'sol', '-p', 'hi']))).toBe(0);
    expect(launched().env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000', CLODEX_MOD_SEED: '500000' });
  });

  it('injects nothing below the floor, and removes what an earlier launcher passed down', async () => {
    stubProxyMode();
    vi.mocked(probeClaudeVersion).mockResolvedValue('2.1.323');
    process.env.CLODEX_MOD_ID = 'aaaaaaaaaaaa';
    process.env.CLODEX_MOD_DATA = '/old/bridge.json';
    process.env.CLODEX_MOD_LOADED = 'aaaaaaaaaaaa';
    process.env.CLODEX_MOD_SEED = '272000';
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '272000';
    process.env.CLAUDE_CODE_PLUGIN_DIRS = join(process.env.CLODEX_HOME!, 'claude-mod', 'aaaaaaaaaaaa');
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    const { env, options } = launched();
    expect(options).toEqual({ modFolder: undefined });
    for (const name of ['CLODEX_MOD_ID', 'CLODEX_MOD_DATA', 'CLODEX_MOD_LOADED', 'CLODEX_MOD_SEED',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_PLUGIN_DIRS']) expect(env).not.toHaveProperty(name);
    expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({
      mod: { kind: 'skip', reason: 'below-floor' },
    });
  });

  it.each(['--version', '-v', '-V', '--help', '-h'])('never probes the binary for a launch that only asks for the version or help (%s)', async flag => {
    stubProxyMode();
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', flag]))).toBe(0);
    expect(probeClaudeVersion).not.toHaveBeenCalled();
    expect(launched().env).toMatchObject({ CLODEX_MOD_ID: modId });
    // The patch check is handed the arguments, so it skips its own probe too (proven for real in
    // claude-mod-launch-check.test.ts).
    expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({ args: [flag] });
  });

  it.each(['0', 'false', 'NO', 'Off'])('with CLODEX_CLAUDE_MOD=%s, injects nothing', async value => {
    stubProxyMode();
    process.env.CLODEX_CLAUDE_MOD = value;
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    expect(launched().env).not.toHaveProperty('CLODEX_MOD_ID');
  });

  // The launch check's advice follows the version of the binary the launch starts, so a switched-off
  // launch reads it once, in the plan, and the check reuses it.
  it('with the switch off, injects nothing and hands the check the launched version, probed once', async () => {
    stubProxyMode();
    process.env.CLODEX_CLAUDE_MOD = 'off';
    expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
    expect(launched().options).toEqual({ modFolder: undefined });
    expect(launched().env).not.toHaveProperty('CLODEX_MOD_ID');
    expect(probeClaudeVersion).toHaveBeenCalledOnce();
    expect(vi.mocked(runLaunchPatchCheck).mock.calls[0]?.[0]).toMatchObject({
      mod: { kind: 'skip', reason: 'switch-off', version: '2.1.340' },
      // The binary the version belongs to, so the check can reuse it for the same patch target.
      claudePath: '/fake/claude',
    });
  });
});

describe('clodex claude --endpoint', () => {
  it('launches with the mod, its own gateway\'s bridge, and its model\'s window as the seed', async () => {
    stubEndpointLaunch();
    expect(await runClaudeCommand(parseArgs(endpointArgs))).toBe(0);
    const { env, args, options } = launched();
    expect(args).toEqual([]);
    expect(options).toEqual({ modFolder: modFolder() });
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${ENDPOINT_PORT}`,
      CLAUDE_CODE_PLUGIN_DIRS: modFolder(),
      CLODEX_MOD_ID: modId,
      CLODEX_MOD_DATA: bridgeFilePath('endpoint', ENDPOINT_PORT),
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '262144',
      CLODEX_MOD_SEED: '262144',
    });
  });

  it('loads the mod with no bridge on the direct Anthropic-format branch', async () => {
    const model = {
      id: 'anthropic-direct-model', name: 'Direct', family: 'x', brand: 'X', modelFormat: 'anthropic' as const,
      baseUrl: 'https://api.anthropic.com', contextWindow: 200_000,
    };
    const provider = { id: 'anthropic-direct', name: 'Direct', apiKey: 'k', authType: 'api' as const, models: [model] };
    vi.mocked(fetchProviderCatalog).mockResolvedValue(Object.assign([provider], { blockedProviders: new Map() }) as never);
    expect(await runClaudeCommand(parseArgs(['claude', '--endpoint', '--provider', 'anthropic-direct', '--model',
      'anthropic-direct-model']))).toBe(0);
    const { env, options } = launched();
    expect(startProxyCatalog).not.toHaveBeenCalled();
    expect(options).toEqual({ modFolder: modFolder() });
    expect(env).toMatchObject({ CLODEX_MOD_ID: modId, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' });
    expect(env).not.toHaveProperty('CLODEX_MOD_DATA');
  });
});

// A `clodex claude --endpoint` started inside a clodex session (from its Bash tool) inherits that
// session's window and seed. Its own window for its launch model is a fresh write, even when it
// equals the inherited seed, and must survive the scrub of what the outer launcher passed down.
describe('a nested endpoint launch', () => {
  /** The outer session: the mod's variables, and a clodex-owned window equal to this launch's. */
  function insideClodexSession(): void {
    process.env.CLODEX_MOD_ID = 'aaaaaaaaaaaa';
    process.env.CLODEX_MOD_DATA = '/outer/bridge.json';
    process.env.CLODEX_MOD_LOADED = 'aaaaaaaaaaaa@1.0.0';
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '262144';
    process.env.CLODEX_MOD_SEED = '262144';
  }

  /** The switch menu: favorites saved, a terminal, and the favorites catalog chosen in the wizard. */
  function switchMenu(home: string): string[] {
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      favoriteModels: [{ providerId: 'opencode-go', modelId: 'opencode-go/qwen3.8-max' }],
    }));
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    hoisted.selections = ['__favorites__', '0'];
    return ['claude', '--endpoint'];
  }

  const tty = process.stdin.isTTY;
  afterAll(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
  });

  for (const path of ['one model', 'switch menu'] as const) {
    for (const mod of ['on', 'off'] as const) {
      it(`keeps its own window equal to the outer seed (${path}, mod ${mod})`, async () => {
        await withFreshHome(async home => {
          stubEndpointLaunch();
          const args = path === 'switch menu' ? switchMenu(home) : endpointArgs;
          insideClodexSession();
          if (mod === 'off') process.env.CLODEX_CLAUDE_MOD = 'off';
          try {
            expect(await runClaudeCommand(parseArgs(args))).toBe(0);
          } finally {
            Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
          }
          if (path === 'switch menu') {
            expect(hoisted.selections).toEqual([]);
            expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toMatchObject({ favoriteModels: [{}] });
          }
          const { env } = launched();
          // Endpoint launches get their rows from model discovery, never from --settings.
          expect(launched().options ?? {}).not.toHaveProperty('settings');
          expect(env['ANTHROPIC_BASE_URL']).toBe(`http://127.0.0.1:${ENDPOINT_PORT}`);
          expect(env['CLAUDE_CODE_MAX_CONTEXT_TOKENS']).toBe('262144');
          expect(env).not.toHaveProperty('CLODEX_MOD_LOADED');
          if (mod === 'on') {
            // Claimed: the window is this launch's own, which the mod may move with the main model.
            expect(env).toMatchObject({ CLODEX_MOD_ID: modId, CLODEX_MOD_SEED: '262144' });
          } else {
            for (const name of ['CLODEX_MOD_ID', 'CLODEX_MOD_DATA', 'CLODEX_MOD_SEED']) expect(env).not.toHaveProperty(name);
          }
        });
      });
    }
  }
});

// The Bash env file: the mod folder's `env.sh`, with what it puts back passed in the environment.
describe('clodex claude Bash env file', () => {
  const script = () => join(modFolder(), 'env.sh');
  const privateNames = (env: NodeJS.ProcessEnv) => Object.keys(env).filter(name => name.startsWith('CLODEX_BASH_')).sort();

  /** What a command sees after `sh` sources the launch's `CLAUDE_ENV_FILE`, as Claude Code's Bash tool does. */
  function bashSees(env: NodeJS.ProcessEnv): Record<string, string> {
    const result = spawnSync('sh', ['-c', '. "$CLAUDE_ENV_FILE" && exec "$1" -e "process.stdout.write(JSON.stringify(process.env))"', 'sh', process.execPath], {
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout) as Record<string, string>;
  }

  it.skipIf(process.platform === 'win32')('points a proxy launch at the mod\'s script, and its Bash commands get the user\'s proxy back', async () => {
    await withFreshHome(async () => {
      stubProxyMode();
      process.env.HTTPS_PROXY = 'http://user:secret@corp:3128';
      try {
        expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      } finally {
        delete process.env.HTTPS_PROXY;
      }
      const { env } = launched();
      const proxy = `http://127.0.0.1:${PROXY_PORT}`;
      expect(env).toMatchObject({
        CLAUDE_ENV_FILE: script(),
        HTTPS_PROXY: proxy,
        CLODEX_MOD_ID: modId,
        CLODEX_BASH_SET_HTTPS_PROXY: proxy,
        CLODEX_BASH_WAS_HTTPS_PROXY: 'http://user:secret@corp:3128',
        CLODEX_BASH_SET_CLAUDE_ENV_FILE: script(),
      });
      expect(env).not.toHaveProperty('CLODEX_BASH_WAS_CLAUDE_ENV_FILE');
      expect(readFileSync(script(), 'utf8')).not.toContain('secret');
      const sees = bashSees(env);
      expect(sees).toMatchObject({ HTTPS_PROXY: 'http://user:secret@corp:3128' });
      for (const name of ['HTTP_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_PLUGIN_DIRS', 'CLODEX_MOD_ID',
        'CLODEX_MOD_DATA', 'CLODEX_MOD_SEED', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_ENV_FILE',
        'CLAUDE_CODE_CLODEX_NETWORK_ENV']) expect(sees).not.toHaveProperty(name);
      expect(privateNames(sees)).toEqual([]);
    });
  });

  it.skipIf(process.platform === 'win32')('chains the caller\'s own env file, at its absolute path', async () => {
    await withFreshHome(async home => {
      stubProxyMode();
      const own = join(home, 'my env.sh');
      writeFileSync(own, 'export USER_MARK=from-user-file\n');
      process.env.CLAUDE_ENV_FILE = own;
      expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      const { env } = launched();
      expect(env).toMatchObject({ CLAUDE_ENV_FILE: script(), CLODEX_BASH_WAS_CLAUDE_ENV_FILE: own });
      expect(bashSees(env)).toMatchObject({ CLAUDE_ENV_FILE: own, USER_MARK: 'from-user-file' });
    });
  });

  it.each([
    ['below the floor', () => vi.mocked(probeClaudeVersion).mockResolvedValue('2.1.323')],
    ['with the switch off', () => { process.env.CLODEX_CLAUDE_MOD = 'off'; }],
    ['with the PowerShell tool turned on', () => { process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL = ' Yes '; }],
  ])('gives a proxy launch %s none', async (_label, arrange) => {
    await withFreshHome(async () => {
      stubProxyMode();
      arrange();
      try {
        expect(await runClaudeCommand(parseArgs(['claude', '--proxy', '--', '-p', 'hi']))).toBe(0);
      } finally {
        delete process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL;
      }
      const { env } = launched();
      expect(env).not.toHaveProperty('CLAUDE_ENV_FILE');
      expect(privateNames(env)).toEqual([]);
    });
  });

  it('gives an endpoint launch none, and keeps the caller\'s own', async () => {
    await withFreshHome(async home => {
      stubEndpointLaunch();
      const own = join(home, 'my env.sh');
      process.env.CLAUDE_ENV_FILE = own;
      expect(await runClaudeCommand(parseArgs(endpointArgs))).toBe(0);
      const { env } = launched();
      expect(env).toMatchObject({ CLODEX_MOD_ID: modId, CLAUDE_ENV_FILE: own });
      expect(privateNames(env)).toEqual([]);
    });
  });

  it('puts back the caller\'s file behind an inherited clodex script, and drops the outer launch\'s values', async () => {
    await withFreshHome(async home => {
      stubEndpointLaunch();
      const own = join(home, 'my env.sh');
      const outer = join(home, 'claude-mod', 'aaaaaaaaaaaa', 'env.sh');
      process.env.CLAUDE_ENV_FILE = outer;
      process.env.CLODEX_BASH_SET_CLAUDE_ENV_FILE = outer;
      process.env.CLODEX_BASH_WAS_CLAUDE_ENV_FILE = own;
      process.env.CLODEX_BASH_WAS_HTTPS_PROXY = 'http://corp:3128';
      try {
        expect(await runClaudeCommand(parseArgs(endpointArgs))).toBe(0);
      } finally {
        for (const name of ['CLODEX_BASH_SET_CLAUDE_ENV_FILE', 'CLODEX_BASH_WAS_CLAUDE_ENV_FILE', 'CLODEX_BASH_WAS_HTTPS_PROXY']) delete process.env[name];
      }
      const { env } = launched();
      expect(env).toMatchObject({ CLAUDE_ENV_FILE: own });
      expect(privateNames(env)).toEqual([]);
    });
  });
});
