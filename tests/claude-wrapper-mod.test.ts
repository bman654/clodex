// End-to-end coverage of the `clodex-claude` wrapper loading clodex's Claude Code mod: the built
// wrapper runs with the built mod beside it, and fake `claude` executables record exactly the
// arguments and environment they were started with.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { rootCertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'tsup';
import { buildClaudeMod, CLAUDE_MOD_FILES } from '../scripts/build-claude-mod.mjs';
import { CLAUDE_COMMAND_WORDS, CLAUDE_ENTRY_FLAGS } from '../src/claude-mod-inject.js';
import { MOD_SETUP_FAILED_NOTICE, SERVER_PREDATES_MOD_NOTICE } from '../src/wrapper-claude-mod.js';
import { createPatchedWrapperFixture, runBuiltWrapper, type WrapperResult } from './helpers/patched-wrapper-fixture.js';

const patchFixture = vi.hoisted(() => ({
  sentinel: '\n#__CLAUDE_BUNDLE__\n',
}));

vi.mock('tweakcc', () => ({
  tryDetectInstallation: async ({ path }: { path?: string }) => {
    if (!path || !existsSync(path)) throw new Error(`no installation at ${path}`);
    return { path, version: 'fake', kind: 'native' as const };
  },
  readContent: async (installation: { path: string }) => {
    const raw = readFileSync(installation.path, 'utf8');
    const index = raw.indexOf(patchFixture.sentinel);
    if (index === -1) throw new Error('missing fake Claude bundle');
    return raw.slice(index + patchFixture.sentinel.length);
  },
  writeContent: async (installation: { path: string }, content: string) => {
    const raw = readFileSync(installation.path, 'utf8');
    const head = raw.slice(0, raw.indexOf(patchFixture.sentinel));
    writeFileSync(installation.path, head + patchFixture.sentinel + content, { mode: 0o755 });
    chmodSync(installation.path, 0o755);
  },
}));

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every variable the mod or the bridge touches; the test runner's own values never leak in. */
const RECORDED_ENV = [
  'CLAUDE_CODE_PLUGIN_DIRS',
  'CLAUDE_CODE_WEB_FETCH_AGENT',
  'CLODEX_MOD_ID',
  'CLODEX_MOD_DATA',
  'CLODEX_MOD_LOADED',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLODEX_MOD_SEED',
  'HTTPS_PROXY',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_ENV_FILE',
] as const;
type RecordedEnv = Record<(typeof RECORDED_ENV)[number], string | null>;
const NEUTRAL_ENV: NodeJS.ProcessEnv = Object.fromEntries([
  ...RECORDED_ENV,
  'CLODEX_CLAUDE_MOD',
  'CLODEX_CLAUDE_PATH',
  'HTTP_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
].map(name => [name, undefined]));

interface Launch {
  args: string[];
  env: RecordedEnv;
}

let buildRoot: string;
let wrapperPath: string;
let modId: string;
let testRoot: string;
let clodexHome: string;
let recorderPath: string;
let caPath: string;
const servers: Server[] = [];

const modFolder = (): string => join(clodexHome, 'claude-mod', modId);
const bridgePath = (mode: 'proxy' | 'endpoint', port: number): string =>
  join(clodexHome, 'claude-mod', 'bridges', `${mode}-${port}.json`);

beforeAll(async () => {
  buildRoot = realpathSync(mkdtempSync(join(tmpdir(), 'clodex-wrapper-mod-build-')));
  await build({
    config: false,
    entry: [join(projectRoot, 'src', 'claude-wrapper.ts')],
    format: ['esm'],
    target: 'node22',
    platform: 'node',
    outDir: buildRoot,
    outExtension: () => ({ js: '.mjs' }),
    clean: true,
    dts: false,
    minify: false,
    silent: true,
    sourcemap: false,
    splitting: false,
    // tsup.config.ts's externals, without its onSuccess (which writes the repo's dist/claude-mod).
    external: ['@napi-rs/keyring', 'ws', /^@ai-sdk\//, 'open', 'undici', 'https-proxy-agent', 'tweakcc'],
  });
  wrapperPath = join(buildRoot, 'claude-wrapper.mjs');
  expect(existsSync(wrapperPath)).toBe(true);
  modId = buildClaudeMod({ outDir: join(buildRoot, 'claude-mod') });
  expect(modId).toMatch(/^[0-9a-f]{12}$/);
}, 60_000);

afterAll(() => {
  rmSync(buildRoot, { recursive: true, force: true });
});

beforeEach(() => {
  // Real path: the wrapper compares canonical folders, and macOS hands out /var → /private/var.
  testRoot = realpathSync(mkdtempSync(join(tmpdir(), 'clodex-wrapper-mod-test-')));
  clodexHome = join(testRoot, 'clodex-home');
  mkdirSync(clodexHome, { recursive: true });
  caPath = join(testRoot, 'proxy-ca.pem');
  writeFileSync(caPath, `${rootCertificates[0]}\n`);
  recorderPath = join(testRoot, 'record-claude.mjs');
  writeFileSync(recorderPath, [
    "import { appendFileSync } from 'node:fs';",
    'const [marker, version, ...args] = process.argv.slice(2);',
    `const names = ${JSON.stringify(RECORDED_ENV)};`,
    'const env = Object.fromEntries(names.map(name => [name, process.env[name] ?? null]));',
    "appendFileSync(marker, JSON.stringify({ args, env }) + '\\n');",
    "if (args[0] === '--version') {",
    '  if (!version) process.exit(1);',
    "  process.stdout.write(version + ' (Claude Code)\\n');",
    '}',
    'process.exit(0);',
    '',
  ].join('\n'));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(done => server.close(() => done()))));
  rmSync(testRoot, { recursive: true, force: true });
});

/**
 * A fake `claude`: a shell script that records each invocation (the `--version` probe included) as
 * one JSON line in its marker, and answers `--version` with `version` (fails it when `null`).
 */
function fakeClaude(name: string, version: string | null, padding = ''): { path: string; marker: string } {
  const path = join(testRoot, name);
  const marker = join(testRoot, `${name}.jsonl`);
  writeFileSync(path, [
    '#!/bin/sh',
    `# ${padding}`,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(recorderPath)} ${JSON.stringify(marker)} ${JSON.stringify(version ?? '')} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  chmodSync(path, 0o755);
  return { path, marker };
}

/** Every invocation the fake recorded, version probes included. */
function invocations(marker: string): Launch[] {
  return readFileSync(marker, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as Launch);
}

/** The launch: the last invocation the fake recorded (the version probe runs before it). */
function lastLaunch(marker: string): Launch {
  const lines = readFileSync(marker, 'utf8').trimEnd().split('\n');
  return JSON.parse(lines.at(-1)!) as Launch;
}

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<WrapperResult> {
  return runBuiltWrapper({ wrapperPath, clodexHome, args, envOverrides: { ...NEUTRAL_ENV, ...env } });
}

async function launch(
  claude: { path: string; marker: string },
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ result: WrapperResult; launched: Launch }> {
  const result = await run([claude.path, ...args], env);
  expect(result).toMatchObject({ code: 0, signal: null });
  return { result, launched: lastLaunch(claude.marker) };
}

async function startServer(
  mode: 'proxy' | 'endpoint',
  bridge: { baseWindow: number; legacy?: boolean; pid?: number; port?: number; routes?: Record<string, unknown> } | null,
  webFetch?: boolean,
): Promise<number> {
  const server = createServer(socket => socket.end());
  await new Promise<void>(done => server.listen({ port: 0, host: '127.0.0.1' }, () => done()));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  const port = address.port;
  writeFileSync(join(clodexHome, 'server-runtime.json'), `${JSON.stringify([{
    mode,
    port,
    pid: process.pid,
    ...(mode === 'proxy' ? { caPath, webFetch } : {}),
    startedAt: new Date().toISOString(),
  }])}\n`);
  if (bridge) {
    mkdirSync(dirname(bridgePath(mode, port)), { recursive: true });
    writeFileSync(bridgePath(mode, port), JSON.stringify({
      contract: 1,
      clodexVersion: '0.0.0-test',
      pid: bridge.pid ?? process.pid,
      mode,
      port: bridge.port ?? port,
      // A bridge an older clodex build wrote has no `lookup`; the mod refuses to route by it.
      ...(bridge.legacy === true ? {} : { lookup: mode === 'proxy' ? 'route-id' : 'exact' }),
      baseWindow: bridge.baseWindow,
      routes: bridge.routes ?? {},
    }));
  }
  return port;
}

const noMod = { CLAUDE_CODE_PLUGIN_DIRS: null, CLODEX_MOD_ID: null, CLODEX_MOD_DATA: null, CLODEX_MOD_LOADED: null } as const;
const noSeed = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: null, CLODEX_MOD_SEED: null } as const;
const noNetwork = { HTTPS_PROXY: null, ANTHROPIC_BASE_URL: null, CLAUDE_ENV_FILE: null, CLAUDE_CODE_WEB_FETCH_AGENT: null } as const;

/** The mod folder's Bash env script, which a test that expects it also expects to be there. */
function envFile(): string {
  const path = join(modFolder(), 'env.sh');
  expect(existsSync(path)).toBe(true);
  return path;
}

function injected(extra: Partial<RecordedEnv> = {}): RecordedEnv {
  return {
    CLAUDE_CODE_PLUGIN_DIRS: modFolder(),
    CLODEX_MOD_ID: modId,
    CLODEX_MOD_DATA: null,
    CLODEX_MOD_LOADED: null,
    ...noSeed,
    ...noNetwork,
    ...extra,
  };
}

function listFiles(root: string, relative = ''): string[] {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    return entry.isDirectory() ? listFiles(root, path) : [path];
  });
}

describe('clodex-claude wrapper loads the Claude Code mod', () => {
  it('passes a proxy server\'s bridge path and seeds its base window', async () => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const claude = fakeClaude('claude', '2.1.340');
    const { result, launched } = await launch(claude, ['--model', 'opus', 'hello there']);

    expect(launched).toEqual({
      args: ['--plugin-dir', modFolder(), '--model', 'opus', 'hello there'],
      env: injected({
        CLODEX_MOD_DATA: bridgePath('proxy', port),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
        CLODEX_MOD_SEED: '500000',
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        CLAUDE_ENV_FILE: envFile(),
      }),
    });
    expect(result.stderr).toBe('');
  });

  it('passes an endpoint server\'s bridge path and seeds its base window', async () => {
    const port = await startServer('endpoint', { baseWindow: 500_000 });
    const claude = fakeClaude('claude', '2.1.340');
    const { result, launched } = await launch(claude, ['-p', 'hi']);

    expect(launched).toEqual({
      args: ['--plugin-dir', modFolder(), '-p', 'hi'],
      env: injected({
        CLODEX_MOD_DATA: bridgePath('endpoint', port),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
        CLODEX_MOD_SEED: '500000',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
      }),
    });
    expect(result.stderr).toBe('');
  });

  it('seeds no window from a bridge the mod would not route by: a dead writer, or another port', async () => {
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    for (const bridge of [{ baseWindow: 500_000, pid: dead }, { baseWindow: 500_000, port: 1 }]) {
      const port = await startServer('proxy', bridge);
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi']);
      expect(launched.env).toMatchObject({ CLODEX_MOD_DATA: bridgePath('proxy', port), ...noSeed });
    }
  });

  it('tells a chat launch once that a server without a bridge file predates the mod, and a helper nothing', async () => {
    const port = await startServer('proxy', null);
    const claude = fakeClaude('claude', '2.1.340');
    const chatArgs = ['--output-format', 'stream-json', '--verbose'];
    const chat = await launch(claude, chatArgs);
    const expectedEnv = injected({
      CLODEX_MOD_DATA: bridgePath('proxy', port),
      HTTPS_PROXY: `http://127.0.0.1:${port}`,
      CLAUDE_ENV_FILE: envFile(),
    });
    expect(chat.launched).toEqual({ args: ['--plugin-dir', modFolder(), ...chatArgs], env: expectedEnv });
    expect(chat.result.stderr).toBe(`${SERVER_PREDATES_MOD_NOTICE}\n`);

    const helperArgs = ['--output-format', 'stream-json', '--no-session-persistence', '-p', 'suggest'];
    const helper = await launch(claude, helperArgs);
    expect(helper.launched).toEqual({ args: ['--plugin-dir', modFolder(), ...helperArgs], env: expectedEnv });
    expect(helper.result.stderr).toBe('');
  });

  it('tells a chat launch once that the mod could not be set up, and a helper nothing', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    // Files where every copy of this build would be published.
    mkdirSync(join(clodexHome, 'claude-mod'), { recursive: true });
    for (let copy = 0; copy <= 9; copy++) {
      writeFileSync(join(clodexHome, 'claude-mod', copy === 0 ? modId : `${modId}-${copy}`), 'not a folder');
    }

    const chatArgs = ['--output-format', 'stream-json', '--verbose'];
    const chat = await launch(claude, chatArgs);
    expect(chat.launched.args).toEqual(chatArgs);
    expect(chat.result.stderr).toBe(`${MOD_SETUP_FAILED_NOTICE}\n`);

    const helperArgs = ['--output-format', 'stream-json', '--no-session-persistence', '-p', 'suggest'];
    const helper = await launch(claude, helperArgs);
    expect(helper.launched.args).toEqual(helperArgs);
    expect(helper.result.stderr).toBe('');
  });

  it('tells a chat launch that managed settings will keep Claude Code from running a mod they do not enable', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    const config = join(testRoot, 'claude-config');
    mkdirSync(config, { recursive: true });
    const remote = (settings: unknown): void => {
      writeFileSync(join(config, 'remote-settings.json'), JSON.stringify(settings));
    };
    const limit = { pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: true } } } };
    const chatArgs = ['--output-format', 'stream-json', '--verbose'];
    const env = { CLAUDE_CONFIG_DIR: config };

    remote(limit);
    const chat = await launch(claude, chatArgs, env);
    // The launch still carries the mod: where managed settings do enable this build, Claude Code
    // keeps this copy out by name and runs theirs.
    expect(chat.launched.args).toEqual(['--plugin-dir', modFolder(), ...chatArgs]);
    const lines = chat.result.stderr.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^clodex-claude: On this machine Claude Code runs only the mods .*\(allowManagedModsOnly\)/);
    expect(lines[0]).toContain(`after copying ${join(buildRoot, 'claude-mod')} (README.md there)`);
    expect(lines[0]).toContain(`"clodex-${modId}@clodex": true`);
    // Not a chat launch: nothing is said, as with the wrapper's other notices.
    expect((await launch(claude, ['-p', 'hi'], env)).result.stderr).toBe('');

    const shipped = { clodex: { source: { source: 'directory', path: join(buildRoot, 'claude-mod') } } };
    remote({ ...limit, extraKnownMarketplaces: shipped, enabledPlugins: { [`clodex-${modId}@clodex`]: true } });
    expect((await launch(claude, chatArgs, env)).result.stderr).toBe('');
    const git = { corp: { source: { source: 'git', url: 'https://example.com/mods.git' } } };
    remote({ ...limit, extraKnownMarketplaces: git, enabledPlugins: { 'clodex-aaaaaaaaaaaa@corp': true } });
    expect((await launch(claude, chatArgs, env)).result.stderr)
      .toContain(`they enable clodex-aaaaaaaaaaaa, not this clodex's mod build ${modId}`);

    // A launch that carries no mod says nothing about the policy: switched off, or below the floor.
    remote(limit);
    const off = await launch(claude, chatArgs, { ...env, CLODEX_CLAUDE_MOD: 'off' });
    expect(off.launched.args).toEqual(chatArgs);
    expect(off.result.stderr).not.toContain('allowManagedModsOnly');
    const old = await launch(fakeClaude('claude-old', '2.1.323'), chatArgs, env);
    expect(old.launched.args).toEqual(chatArgs);
    expect(old.result.stderr).not.toContain('allowManagedModsOnly');
  });

  it('tells a chat launch that the mod could not be set up when the package carries none', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    const shipped = join(buildRoot, 'claude-mod');
    const aside = join(buildRoot, 'claude-mod.aside');
    renameSync(shipped, aside);
    try {
      const chatArgs = ['--output-format', 'stream-json', '--verbose'];
      const chat = await launch(claude, chatArgs);
      expect(chat.launched.args).toEqual(chatArgs);
      expect(chat.result.stderr).toBe(`${MOD_SETUP_FAILED_NOTICE}\n`);
    } finally {
      renameSync(aside, shipped);
    }
  });

  it('says nothing about the mod when it is switched off', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    mkdirSync(join(clodexHome, 'claude-mod'), { recursive: true });
    for (let copy = 0; copy <= 9; copy++) {
      writeFileSync(join(clodexHome, 'claude-mod', copy === 0 ? modId : `${modId}-${copy}`), 'not a folder');
    }
    const chatArgs = ['--output-format', 'stream-json', '--verbose'];
    const chat = await launch(claude, chatArgs, { CLODEX_CLAUDE_MOD: 'off' });
    expect(chat.launched.args).toEqual(chatArgs);
    expect(chat.result.stderr).toBe('');
  });

  it('injects the mod without a bridge path or seed when no server is running', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    const args = ['--output-format', 'stream-json'];
    const { result, launched } = await launch(claude, args);

    expect(launched).toEqual({ args: ['--plugin-dir', modFolder(), ...args], env: injected() });
    expect(result.stderr).toBe('');
  });

  it('puts the flag in front of a prompt-first argv that carries the caller\'s own --settings', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    const args = ['fix the bug', '-p', '--settings', '{"env":{"CLAUDE_CODE_PLUGIN_DIRS":""}}'];
    const { launched } = await launch(claude, args);

    expect(launched).toEqual({ args: ['--plugin-dir', modFolder(), ...args], env: injected() });
  });

  it('does not add the flag a second time when argv already names the folder', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    // The folder only exists once a launch has published it.
    await launch(claude, ['-p', 'warm up']);
    const args = ['-p', 'hi', `--plugin-dir=${modFolder()}`];
    const { launched } = await launch(claude, args);

    expect(launched).toEqual({ args, env: injected() });
  });

  it.each([
    ['a command word', [...CLAUDE_COMMAND_WORDS].map(word => [word])],
    ['an entry flag', [...CLAUDE_ENTRY_FLAGS].map(flag => [flag])],
    ['a subcommand line', [['mcp', 'list'], ['agents', '--json'], ['--version', '--verbose']]],
  ])('leaves argv starting with %s untouched while the environment carries the mod', async (_label, argvs) => {
    expect(argvs.length).toBeGreaterThan(0);
    const claude = fakeClaude('claude', '2.1.340');
    // Warm the mod folder so concurrent launches only verify it.
    await launch(claude, ['-p', 'warm up']);
    const chunk = 8;
    for (let start = 0; start < argvs.length; start += chunk) {
      await Promise.all(argvs.slice(start, start + chunk).map(async (args, offset) => {
        // Named by position: `-v` and `-V` collide on a case-insensitive file system.
        const own = fakeClaude(`claude-${start + offset}`, '2.1.340');
        const { launched } = await launch(own, args);
        expect(launched).toEqual({ args, env: injected() });
      }));
    }
  }, 60_000);

  it('skips a Claude Code below 2.1.324, and injects at 2.1.324 and, through the environment only, when the version is unknown', async () => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const args = ['-p', 'hi'];
    const old = await launch(fakeClaude('claude-old', '2.1.323'), args);
    expect(old.launched).toEqual({
      args,
      env: { ...noMod, ...noSeed, ...noNetwork, HTTPS_PROXY: `http://127.0.0.1:${port}` },
    });
    expect(old.result.stderr).toBe('');

    const floor = await launch(fakeClaude('claude-floor', '2.1.324'), args);
    const withMod = injected({
      CLODEX_MOD_DATA: bridgePath('proxy', port),
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
      CLODEX_MOD_SEED: '500000',
      HTTPS_PROXY: `http://127.0.0.1:${port}`,
      CLAUDE_ENV_FILE: envFile(),
    });
    expect(floor.launched).toEqual({ args: ['--plugin-dir', modFolder(), ...args], env: withMod });

    // A binary that does not answer as Claude Code keeps its argv exactly: the mod rides the env.
    const unknown = await launch(fakeClaude('claude-unknown', null), args);
    expect(unknown.launched).toEqual({ args, env: withMod });
  });

  describe('the version probe', () => {
    const probes = (marker: string): number =>
      invocations(marker).filter(entry => entry.args.length === 1 && entry.args[0] === '--version').length;

    // The cache itself is tests/claude-version-cache.test.ts. These fakes carry no Bun module table,
    // so they are not native Claude Code builds, which a launch never caches: every launch asks, and
    // an update is always seen.
    it('asks a script launcher on every launch, and decides on its latest answer', async () => {
      const claude = fakeClaude('claude', '2.1.340');
      await launch(claude, ['-p', 'one']);
      const { launched } = await launch(claude, ['-p', 'two']);
      expect(probes(claude.marker)).toBe(2);
      expect(launched).toEqual({ args: ['--plugin-dir', modFolder(), '-p', 'two'], env: injected() });
      // An update to a release below the floor behind an unchanged launcher.
      fakeClaude('claude', '2.1.323');
      const below = await launch(claude, ['-p', 'hi']);
      expect(probes(claude.marker)).toBe(3);
      expect(below.launched).toEqual({ args: ['-p', 'hi'], env: { ...noMod, ...noSeed, ...noNetwork } });
      expect(existsSync(join(clodexHome, 'claude-versions.json'))).toBe(false);
    });

    it.each(['--version', '-v', '-V', '--help', '-h'])('is not run for a launch that only asks for the version or help (%s)', async flag => {
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, [flag]);
      expect(invocations(claude.marker)).toEqual([launched]);
      expect(launched).toEqual({ args: [flag], env: injected() });
      expect(existsSync(join(clodexHome, 'claude-versions.json'))).toBe(false);
    });
  });

  describe('variables an earlier clodex launcher passed down', () => {
    const userFolder = (): string => join(testRoot, 'user-plugin');
    const oldClodexFolder = (): string => join(clodexHome, 'claude-mod', 'aaaaaaaaaaaa');
    const inherited = (): NodeJS.ProcessEnv => ({
      CLODEX_MOD_ID: 'old',
      CLODEX_MOD_DATA: '/old/path',
      CLODEX_MOD_LOADED: 'aaaaaaaaaaaa',
      CLAUDE_CODE_PLUGIN_DIRS: [oldClodexFolder(), userFolder()].join(delimiter),
    });

    it.each([
      ['CLODEX_CLAUDE_MOD=off', { CLODEX_CLAUDE_MOD: 'off' }, false],
      ['claudeMod: off in config.json', {}, true],
    ] as const)('are all removed, the user folder kept, with the switch off by %s', async (_label, env, viaConfig) => {
      if (viaConfig) writeFileSync(join(clodexHome, 'config.json'), JSON.stringify({ claudeMod: 'off' }));
      const claude = fakeClaude('claude', '2.1.340');
      const args = ['-p', 'hi'];
      const { result, launched } = await launch(claude, args, { ...inherited(), ...env });

      expect(launched).toEqual({
        args,
        env: { ...noMod, ...noSeed, ...noNetwork, CLAUDE_CODE_PLUGIN_DIRS: userFolder() },
      });
      expect(result.stderr).toBe('');
    });

    it('are replaced by this launch\'s own with the switch on', async () => {
      const port = await startServer('proxy', { baseWindow: 500_000 });
      const claude = fakeClaude('claude', '2.1.340');
      const args = ['-p', 'hi'];
      const { launched } = await launch(claude, args, inherited());

      expect(launched).toEqual({
        args: ['--plugin-dir', modFolder(), ...args],
        env: injected({
          CLAUDE_CODE_PLUGIN_DIRS: [userFolder(), modFolder()].join(delimiter),
          CLODEX_MOD_DATA: bridgePath('proxy', port),
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
          CLODEX_MOD_SEED: '500000',
          HTTPS_PROXY: `http://127.0.0.1:${port}`,
          CLAUDE_ENV_FILE: envFile(),
        }),
      });
    });

    it('are replaced without a server, leaving no bridge path behind', async () => {
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi'], inherited());

      expect(launched.env).toEqual(injected({
        CLAUDE_CODE_PLUGIN_DIRS: [userFolder(), modFolder()].join(delimiter),
      }));
    });
  });

  describe('the context window', () => {
    const clodexSeed = { CLODEX_MOD_SEED: '272000', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '272000' };

    it('drops a clodex-owned seed with the switch off', async () => {
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi'], { ...clodexSeed, CLODEX_CLAUDE_MOD: 'off' });
      expect(launched.env).toEqual({ ...noMod, ...noSeed, ...noNetwork });
    });

    it('drops a clodex-owned seed without a server', async () => {
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi'], clodexSeed);
      expect(launched.env).toEqual(injected());
    });

    it('re-seeds over a clodex-owned seed from the bridge', async () => {
      const port = await startServer('proxy', { baseWindow: 500_000 });
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi'], clodexSeed);
      expect(launched.env).toEqual(injected({
        CLODEX_MOD_DATA: bridgePath('proxy', port),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
        CLODEX_MOD_SEED: '500000',
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        CLAUDE_ENV_FILE: envFile(),
      }));
    });

    it('seeds nothing from a bridge the mod would not route by', async () => {
      const port = await startServer('proxy', { baseWindow: 500_000, legacy: true });
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi']);
      expect(launched.env).toEqual(injected({
        CLODEX_MOD_DATA: bridgePath('proxy', port),
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        CLAUDE_ENV_FILE: envFile(),
      }));
    });

    it.each([
      ['with no seed', {}],
      ['beside a different seed', { CLODEX_MOD_SEED: '272000' }],
    ] as const)('keeps a caller-owned window %s, with the switch off and with no server', async (_label, seed) => {
      const callerEnv = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000', ...seed };
      const claude = fakeClaude('claude', '2.1.340');

      const off = await launch(claude, ['-p', 'hi'], { ...callerEnv, CLODEX_CLAUDE_MOD: 'off' });
      expect(off.launched.env).toEqual({ ...noMod, ...noSeed, ...noNetwork, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });

      const on = await launch(claude, ['-p', 'hi'], callerEnv);
      expect(on.launched.env).toEqual(injected({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' }));
    });

    it('keeps a caller-owned window and writes no seed with a bridge server', async () => {
      const port = await startServer('proxy', { baseWindow: 500_000 });
      const claude = fakeClaude('claude', '2.1.340');
      const { launched } = await launch(claude, ['-p', 'hi'], { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });
      expect(launched.env).toEqual(injected({
        CLODEX_MOD_DATA: bridgePath('proxy', port),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000',
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        CLAUDE_ENV_FILE: envFile(),
      }));
    });
  });

  describe('a binary clodex patched', () => {
    function writeManifest(patched: string): void {
      writeFileSync(join(clodexHome, 'patch-state.json'), JSON.stringify({
        binaryPath: patched,
        claudeVersion: '2.1.340',
        configHash: 'test-config',
        patchedSize: statSync(patched).size,
        patchedSha256: createHash('sha256').update(readFileSync(patched)).digest('hex'),
        backupPath: join(testRoot, 'no-backup'),
        patchedAt: new Date().toISOString(),
      }));
    }

    it('gets no mod when its bytes match the recorded patched install', async () => {
      const claude = fakeClaude('claude', '2.1.340', 'patched-A');
      writeManifest(claude.path);
      const args = ['-p', 'hi'];
      const { launched } = await launch(claude, args);
      expect(launched).toEqual({ args, env: { ...noMod, ...noSeed, ...noNetwork } });
    });

    it('gets no mod when VS Code hands in the recorded patched install itself', async () => {
      await startServer('proxy', { baseWindow: 500_000 });
      const claude = fakeClaude('claude', '2.1.340', 'patched-A');
      writeManifest(claude.path);
      // Complete for the VS Code selector, which then finds the handed-in file is the manifest's own.
      const manifestPath = join(clodexHome, 'patch-state.json');
      writeFileSync(manifestPath, JSON.stringify({
        ...JSON.parse(readFileSync(manifestPath, 'utf8')) as object,
        pristineSha256: 'a'.repeat(64),
      }));
      const args = ['--output-format', 'stream-json', 'hi'];
      const { result, launched } = await launch(claude, args, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' });
      expect(launched.args).toEqual(args);
      expect(launched.env).toMatchObject(noMod);
      expect(result.stderr).toBe('');
    });

    it('gets the mod when VS Code hands in the manifest\'s path holding other bytes', async () => {
      await startServer('proxy', { baseWindow: 500_000 });
      const claude = fakeClaude('claude', '2.1.340', 'patched-B');
      const recorded = join(testRoot, 'claude-recorded');
      writeFileSync(recorded, readFileSync(claude.path, 'utf8').replace('patched-B', 'patched-A'), { mode: 0o755 });
      writeManifest(recorded);
      const manifestPath = join(clodexHome, 'patch-state.json');
      writeFileSync(manifestPath, JSON.stringify({
        ...JSON.parse(readFileSync(manifestPath, 'utf8')) as object,
        binaryPath: claude.path,
        pristineSha256: 'a'.repeat(64),
      }));
      const args = ['--output-format', 'stream-json', 'hi'];
      const { launched } = await launch(claude, args, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' });
      expect(launched.args).toEqual(['--plugin-dir', modFolder(), ...args]);
    });

    it('gets the mod when only its size matches', async () => {
      const claude = fakeClaude('claude', '2.1.340', 'patched-B');
      // The recorded install: the same script with one byte changed.
      const recorded = join(testRoot, 'claude-recorded');
      writeFileSync(recorded, readFileSync(claude.path, 'utf8').replace('patched-B', 'patched-A'), { mode: 0o755 });
      expect(statSync(recorded).size).toBe(statSync(claude.path).size);
      writeManifest(recorded);
      const args = ['-p', 'hi'];
      const { launched } = await launch(claude, args);
      expect(launched).toEqual({ args: ['--plugin-dir', modFolder(), ...args], env: injected() });
    });
  });

  it('publishes the shipped mod files into the mod folder', async () => {
    const claude = fakeClaude('claude', '2.1.340');
    await launch(claude, ['-p', 'hi']);
    const shipped = join(buildRoot, 'claude-mod', `clodex-${modId}`);
    expect(listFiles(modFolder()).sort()).toEqual([...CLAUDE_MOD_FILES].sort());
    for (const file of CLAUDE_MOD_FILES) {
      expect(readFileSync(join(modFolder(), file)).equals(readFileSync(join(shipped, file)))).toBe(true);
    }
    const manifest = JSON.parse(readFileSync(join(modFolder(), '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string };
    expect(manifest.name).toBe(`clodex-${modId}`);
  });
});

describe('clodex-claude gives a proxy-mode launch /model picker rows', () => {
  /** Routes as a proxy-mode gateway publishes them: an alias, a hidden alias target, a refusal. */
  const ROUTES = {
    sol: { label: 'GPT-6.2 Sol (OpenAI (ChatGPT))', window: 500_000, advertise: true, identity: 'sol-id' },
    'clodex:openai-oauth:gpt-6.2-sol': { label: 'GPT-6.2 Sol (OpenAI (ChatGPT))', window: 500_000, advertise: false, identity: 'sol-id' },
    astra: { label: 'astra', unavailable: 'its route is unavailable in this launch' },
  };
  const SOL_ROW = { model: 'sol', label: 'GPT-6.2 Sol (OpenAI (ChatGPT))', description: 'sol · via clodex · 500K context' };
  const userSettings = (): string => join(clodexHome, 'claude-config', 'settings.json');
  const writeUserSettings = (text: string): void => {
    mkdirSync(dirname(userSettings()), { recursive: true });
    writeFileSync(userSettings(), text);
  };
  /** The launch's argv with the inline settings value decoded. */
  const decoded = (args: string[]): unknown[] =>
    args.map((arg, index) => (args[index - 1] === '--settings' ? JSON.parse(arg) : arg));

  it('passes a row for each advertised route as --settings beside --plugin-dir', async () => {
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES });
    const { result, launched } = await launch(fakeClaude('claude', '2.1.341'), ['--model', 'sol', 'hi']);
    expect(decoded(launched.args)).toEqual([
      '--plugin-dir', modFolder(), '--settings', { modelPicker: { options: [SOL_ROW] } }, '--model', 'sol', 'hi',
    ]);
    expect(result.stderr).toBe('');
  });

  it('carries the user\'s own modelPicker first, and their row for a model in place of clodex\'s', async () => {
    writeUserSettings(JSON.stringify({ modelPicker: { options: [{ model: 'mine' }, { model: 'sol', label: 'Mine' }], replaceBuiltInOptions: true } }));
    await startServer('proxy', { baseWindow: 500_000, routes: { ...ROUTES, luna: { ...ROUTES.sol, label: 'Luna', window: 272_000 } } });
    const { launched } = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi']);
    expect(decoded(launched.args)).toEqual(['--plugin-dir', modFolder(), '--settings', {
      modelPicker: {
        options: [{ model: 'mine' }, { model: 'sol', label: 'Mine' }, { model: 'luna', label: 'Luna', description: 'luna · via clodex · 272K context' }],
        replaceBuiltInOptions: true,
      },
    }, '-p', 'hi']);
  });

  it('leaves the user\'s own rows out of a launch whose --setting-sources does not load them', async () => {
    writeUserSettings(JSON.stringify({ modelPicker: { options: [{ model: 'mine' }], replaceBuiltInOptions: true } }));
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES });
    const args = ['--setting-sources', 'project,local', '-p', 'hi'];
    const { launched } = await launch(fakeClaude('claude', '2.1.341'), args);
    expect(decoded(launched.args)).toEqual(['--plugin-dir', modFolder(), '--settings', { modelPicker: { options: [SOL_ROW] } }, ...args]);
  });

  it('uses the running proxy\'s WebFetch setting without overriding caller settings', async () => {
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES }, true);
    const claude = fakeClaude('claude', '2.1.341');
    const { launched } = await launch(claude, ['-p', 'hi']);
    expect(decoded(launched.args)).toEqual(['--plugin-dir', modFolder(), '--settings', {
      modelPicker: { options: [SOL_ROW] }, permissions: { deny: ['Agent(web-fetch)'] },
    }, '-p', 'hi']);
    expect(launched.env.CLAUDE_CODE_WEB_FETCH_AGENT).toBe('0');
    for (const args of [
      ['--settings', '{"showThinkingSummaries":true}'], ['--settings', 'mine.json'],
      ['--settings={}'], ['--initialize-fields', 'settings'],
    ]) {
      const own = await launch(claude, args, { CLAUDE_CODE_WEB_FETCH_AGENT: '1' });
      expect(own.launched.args).toEqual(['--plugin-dir', modFolder(), ...args]);
      expect(own.launched.env.CLAUDE_CODE_WEB_FETCH_AGENT).toBe('0');
    }
  });

  it('passes the proxy WebFetch switch even when the mod is unavailable or off', async () => {
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES }, true);
    const args = ['-p', 'hi'];
    const old = await launch(fakeClaude('old', '2.1.323'), args);
    const off = await launch(fakeClaude('current', '2.1.341'), args, { CLODEX_CLAUDE_MOD: 'off' });
    for (const { launched } of [old, off]) {
      expect(launched.args).toEqual(args);
      expect(launched.env).toMatchObject({ ...noMod, CLAUDE_CODE_WEB_FETCH_AGENT: '0' });
    }
  });

  it('passes no rows to an endpoint-mode launch, which gets them through model discovery', async () => {
    await startServer('endpoint', { baseWindow: 500_000, routes: ROUTES });
    const { launched } = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi']);
    expect(launched.args).toEqual(['--plugin-dir', modFolder(), '-p', 'hi']);
  });

  it('leaves a launch that passes its own --settings, a command word, or an unknown version alone', async () => {
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES });
    const own = ['--settings', '{"model":"opus"}', '-p', 'hi'];
    expect((await launch(fakeClaude('claude', '2.1.341'), own)).launched.args).toEqual(['--plugin-dir', modFolder(), ...own]);
    expect((await launch(fakeClaude('claude-mcp', '2.1.341'), ['mcp', 'list'])).launched.args).toEqual(['mcp', 'list']);
    expect((await launch(fakeClaude('not-claude', null), ['-p', 'hi'])).launched.args).toEqual(['-p', 'hi']);
  });

  it('passes no rows from a bridge the mod would not route by', async () => {
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES, port: 1 });
    const { launched } = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi']);
    expect(launched.args).toEqual(['--plugin-dir', modFolder(), '-p', 'hi']);
  });

  it('passes clodex\'s rows alone over a user settings file it cannot read, saying so only under CLODEX_TRACE', async () => {
    writeUserSettings('{ not json');
    await startServer('proxy', { baseWindow: 500_000, routes: ROUTES });
    const quiet = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi']);
    expect(decoded(quiet.launched.args)).toEqual(['--plugin-dir', modFolder(), '--settings', { modelPicker: { options: [SOL_ROW] } }, '-p', 'hi']);
    expect(quiet.result.stderr).toBe('');
    const off = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi'], { CLODEX_TRACE: '0' });
    expect(off.result.stderr).toBe('');
    const traced = await launch(fakeClaude('claude', '2.1.341'), ['-p', 'hi'], { CLODEX_TRACE: '1' });
    expect(traced.launched.args).toEqual(quiet.launched.args);
    expect(traced.result.stderr).toContain(`clodex-claude: /model picker: could not read ${userSettings()} as JSON`);
  });
});

describe('clodex-claude VS Code fallback with the mod', () => {
  /**
   * The handed-in VS Code binary, re-versioned so its bytes no longer match the pristine source;
   * `null` makes its `--version` fail.
   */
  async function refusedFixture(version: string | null): Promise<{ handedInPath: string; port: number }> {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const fixture = await createPatchedWrapperFixture({ testRoot, clodexHome, sentinel: patchFixture.sentinel });
    const original = readFileSync(fixture.handedInPath, 'utf8');
    expect(original).toContain('echo "2.1.273 (Claude Code)"; exit 0');
    const answer = version === null ? 'exit 1' : `echo "${version} (Claude Code)"; exit 0`;
    writeFileSync(fixture.handedInPath, original.replace('echo "2.1.273 (Claude Code)"; exit 0', answer), { mode: 0o755 });
    chmodSync(fixture.handedInPath, 0o755);
    return { handedInPath: fixture.handedInPath, port };
  }
  const vscode = { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };

  it('drops the re-patch notice when the mod is loaded instead', async () => {
    const { handedInPath } = await refusedFixture('2.1.340');
    const args = ['--output-format', 'stream-json', 'space value'];
    const result = await run([handedInPath, ...args], vscode);

    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(JSON.parse(result.stdout)).toMatchObject({
      identity: 'extension-bundle',
      args: ['--plugin-dir', modFolder(), ...args],
    });
  });

  it('says only that the mod could not be set up when it could not be put in place, no fallback notice', async () => {
    const { handedInPath } = await refusedFixture('2.1.340');
    // Files where every copy of this build would be published.
    for (let copy = 0; copy <= 9; copy++) {
      writeFileSync(join(clodexHome, 'claude-mod', copy === 0 ? modId : `${modId}-${copy}`), 'not a folder');
    }
    const args = ['--output-format', 'stream-json', 'space value'];
    const result = await run([handedInPath, ...args], vscode);

    expect(result).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({ identity: 'extension-bundle', args });
    expect(result.stderr.trimEnd().split('\n')).toEqual([MOD_SETUP_FAILED_NOTICE]);
  });

  it('keeps the re-patch notice when the binary is below the mod floor', async () => {
    const { handedInPath } = await refusedFixture('2.1.323');
    const args = ['--output-format', 'stream-json', 'space value'];
    const result = await run([handedInPath, ...args], vscode);

    expect(result).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({ identity: 'extension-bundle', args });
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain(`running ${JSON.stringify(handedInPath)}`);
    expect(result.stderr).toContain('; align the VS Code and Claude Code builds, then run `clodex patch` again.');
  });

  describe('with the mod switched off', () => {
    const args = ['--output-format', 'stream-json', 'space value'];
    const switchOn = 'from Claude Code 2.1.324, clodex\'s Claude Code mod replaces `clodex patch` so agents '
      + 'can use clodex models, but the mod is switched off. To switch it back on, ';

    async function fallbackLine(
      version: string | null,
      env: NodeJS.ProcessEnv,
      config: Record<string, unknown> = {},
    ): Promise<string> {
      const { handedInPath } = await refusedFixture(version);
      const configPath = join(clodexHome, 'config.json');
      const saved = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) as object : {};
      writeFileSync(configPath, JSON.stringify({ ...saved, ...config }));
      const result = await run([handedInPath, ...args], { ...vscode, ...env });
      expect(result).toMatchObject({ code: 0, signal: null });
      expect(JSON.parse(result.stdout)).toMatchObject({ identity: 'extension-bundle', args });
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`running ${JSON.stringify(handedInPath)}`);
      return lines[0]!;
    }

    it('says how to switch it back on at the floor, never to patch', async () => {
      const line = await fallbackLine('2.1.340', { CLODEX_CLAUDE_MOD: 'off' });
      expect(line).toContain(`; ${switchOn}unset CLODEX_CLAUDE_MOD (it is \`off\` here) wherever it is `
        + 'set, or set it to `on`.');
      expect(line).not.toMatch(/run `clodex patch`/);
    });

    it('names config.json when that is what switched it off', async () => {
      const line = await fallbackLine('2.1.324', {}, { claudeMod: 'no' });
      expect(line).toContain(`; ${switchOn}remove \`"claudeMod": "no"\` from ${join(clodexHome, 'config.json')}.`);
      expect(line).not.toMatch(/run `clodex patch`/);
    });

    it('reads a version it cannot probe as at the floor, so says how to switch it back on', async () => {
      const line = await fallbackLine(null, { CLODEX_CLAUDE_MOD: '0' });
      expect(line).toContain(`; ${switchOn}unset CLODEX_CLAUDE_MOD (it is \`0\` here)`);
      expect(line).not.toMatch(/run `clodex patch`/);
    });

    /** Record `version` in the version cache for the file at `path`, as a launch that probed it would. */
    function cacheVersion(path: string, version: string): void {
      const real = realpathSync(path);
      const stat = statSync(real, { bigint: true });
      writeFileSync(join(clodexHome, 'claude-versions.json'), JSON.stringify({ entries: [{
        path: real,
        dev: String(stat.dev),
        ino: String(stat.ino),
        size: String(stat.size),
        mtimeNs: String(stat.mtimeNs),
        ctimeNs: String(stat.ctimeNs),
        version,
      }] }));
    }

    it('keeps the re-patch advice below the floor, as the version cache records it', async () => {
      const { handedInPath } = await refusedFixture('2.1.323');
      cacheVersion(handedInPath, '2.1.323');
      const result = await run([handedInPath, ...args], { ...vscode, CLODEX_CLAUDE_MOD: 'off' });
      expect(result).toMatchObject({ code: 0, signal: null });
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('; align the VS Code and Claude Code builds, then run `clodex patch` again.');
      expect(lines[0]).not.toContain('switched off');
    });

    it('never runs the binary for its version, so reads one the cache does not hold as at the floor', async () => {
      const line = await fallbackLine('2.1.323', { CLODEX_CLAUDE_MOD: 'off' });
      expect(line).toContain(`; ${switchOn}unset CLODEX_CLAUDE_MOD (it is \`off\` here)`);
      expect(line).not.toMatch(/run `clodex patch`/);
    });

    it('is not held up by a binary whose --version stalls', async () => {
      const { handedInPath } = await refusedFixture('2.1.340');
      const original = readFileSync(handedInPath, 'utf8');
      const stalled = original.replace('echo "2.1.340 (Claude Code)"; exit 0', 'sleep 30; exit 0');
      expect(stalled).not.toBe(original);
      writeFileSync(handedInPath, stalled, { mode: 0o755 });
      const started = Date.now();
      const result = await run([handedInPath, ...args], { ...vscode, CLODEX_CLAUDE_MOD: 'off' });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(result).toMatchObject({ code: 0, signal: null });
      expect(JSON.parse(result.stdout)).toMatchObject({ identity: 'extension-bundle', args });
      expect(result.stderr).toContain(`; ${switchOn}unset CLODEX_CLAUDE_MOD`);
    });
  });

  it('puts the flag in front of the suggestion helper and keeps it silent', async () => {
    const { handedInPath } = await refusedFixture('2.1.340');
    const helperArgs = ['--output-format', 'stream-json', '--verbose', '--no-session-persistence', '-p', 'suggest'];
    const helper = await run([handedInPath, ...helperArgs], vscode);
    expect(helper).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(JSON.parse(helper.stdout)).toMatchObject({
      identity: 'extension-bundle',
      args: ['--plugin-dir', modFolder(), ...helperArgs],
    });

    const auth = await run([handedInPath, 'auth', 'status', '--json'], vscode);
    expect(auth).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(JSON.parse(auth.stdout)).toMatchObject({ args: ['auth', 'status', '--json'] });
  });
});

describe('clodex-claude VS Code: the patched copy or the extension\'s own with the mod', () => {
  const vscode = { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };
  const chatArgs = ['--output-format', 'stream-json', 'space value'];
  const LAUNCH_ENV = ['CLAUDE_ENV_FILE', 'CLODEX_MOD_ID', 'CLODEX_MOD_DATA', 'HTTPS_PROXY', 'ANTHROPIC_BASE_URL'] as const;

  async function fixture(version: string): Promise<{ handedInPath: string }> {
    return createPatchedWrapperFixture({
      testRoot, clodexHome, sentinel: patchFixture.sentinel, version, recordEnv: LAUNCH_ENV,
    });
  }

  async function runVsCode(handedInPath: string, env: NodeJS.ProcessEnv = {}): Promise<{
    result: WrapperResult;
    launched: { identity: string; args: string[]; env: Record<(typeof LAUNCH_ENV)[number], string | null> };
  }> {
    const result = await run([handedInPath, ...chatArgs], { ...vscode, ...env });
    expect(result).toMatchObject({ code: 0, signal: null });
    return { result, launched: JSON.parse(result.stdout) as never };
  }

  const patchedCopy = (port: number) => ({
    identity: 'patched-install',
    args: chatArgs,
    env: { CLAUDE_ENV_FILE: null, CLODEX_MOD_ID: null, CLODEX_MOD_DATA: null, HTTPS_PROXY: `http://127.0.0.1:${port}`, ANTHROPIC_BASE_URL: null },
  });

  it('runs the extension\'s own binary with the mod and the Bash env file when a bridge server answers', async () => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const { handedInPath } = await fixture('2.1.340');
    const { result, launched } = await runVsCode(handedInPath);
    expect(launched).toMatchObject({
      identity: 'extension-bundle',
      args: ['--plugin-dir', modFolder(), ...chatArgs],
      env: {
        CLAUDE_ENV_FILE: envFile(),
        CLODEX_MOD_ID: modId,
        CLODEX_MOD_DATA: bridgePath('proxy', port),
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        ANTHROPIC_BASE_URL: null,
      },
    });
    expect(result.stderr).toBe('');
  });

  it('runs the extension\'s own binary at the floor, 2.1.324', async () => {
    await startServer('proxy', { baseWindow: 500_000 });
    const { handedInPath } = await fixture('2.1.324');
    const { launched } = await runVsCode(handedInPath);
    expect(launched).toMatchObject({ identity: 'extension-bundle', env: { CLAUDE_ENV_FILE: envFile(), CLODEX_MOD_ID: modId } });
  });

  it.each([
    ['the server predates the mod (no bridge file)', 'none'],
    ['the server\'s bridge file is of a contract this clodex does not know', 'unknown-contract'],
    ['the server\'s bridge file has no lookup, which the mod will not route by', 'legacy'],
    ['the bridge file is another gateway\'s', 'other-pid'],
  ] as const)('keeps the patched copy when %s', async (_label, bridge) => {
    const port = await startServer('proxy', bridge === 'none' ? null : { baseWindow: 500_000, legacy: bridge === 'legacy' });
    if (bridge === 'unknown-contract') {
      writeFileSync(bridgePath('proxy', port), JSON.stringify({ contract: 2, pid: process.pid, mode: 'proxy', port }));
    }
    if (bridge === 'other-pid') {
      const file = JSON.parse(readFileSync(bridgePath('proxy', port), 'utf8')) as Record<string, unknown>;
      writeFileSync(bridgePath('proxy', port), JSON.stringify({ ...file, pid: process.pid + 1 }));
    }
    const { handedInPath } = await fixture('2.1.340');
    const { result, launched } = await runVsCode(handedInPath);
    expect(launched).toMatchObject(patchedCopy(port));
    expect(result.stderr).toBe('');
  });

  it.each([
    ['the mod switch is off', '2.1.340', { CLODEX_CLAUDE_MOD: 'off' }],
    ['the binary is below the mod floor', '2.1.323', {}],
    ['the PowerShell tool is turned on, so the launch gets no Bash env file', '2.1.340', { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' }],
  ] as const)('keeps the patched copy when %s', async (_label, version, env) => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const { handedInPath } = await fixture(version);
    const { result, launched } = await runVsCode(handedInPath, env);
    expect(launched).toMatchObject(patchedCopy(port));
    expect(result.stderr).toBe('');
  });

  it('keeps the patched copy when the mod could not be put in place', async () => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const { handedInPath } = await fixture('2.1.340');
    for (let copy = 0; copy <= 9; copy++) {
      writeFileSync(join(clodexHome, 'claude-mod', copy === 0 ? modId : `${modId}-${copy}`), 'not a folder');
    }
    const { launched } = await runVsCode(handedInPath);
    expect(launched).toMatchObject(patchedCopy(port));
  });

  it('never substitutes for an endpoint server, and gives that launch no Bash env file', async () => {
    const port = await startServer('endpoint', { baseWindow: 500_000 });
    const { handedInPath } = await fixture('2.1.340');
    const { launched } = await runVsCode(handedInPath);
    expect(launched).toMatchObject({
      identity: 'extension-bundle',
      args: ['--plugin-dir', modFolder(), ...chatArgs],
      env: {
        CLAUDE_ENV_FILE: null,
        CLODEX_MOD_ID: modId,
        CLODEX_MOD_DATA: bridgePath('endpoint', port),
        HTTPS_PROXY: null,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
      },
    });
  });
});

describe('clodex-claude Bash env file', () => {
  const NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS',
    'CLAUDE_CODE_CLODEX_NETWORK_ENV', 'CLAUDE_CODE_PLUGIN_DIRS', 'CLODEX_MOD_ID', 'CLODEX_MOD_DATA',
    'CLODEX_MOD_SEED', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_ENV_FILE', 'USER_MARK',
    'CLODEX_BASH_WAS_HTTPS_PROXY', 'CLODEX_BASH_SET_CLAUDE_ENV_FILE', 'CLODEX_BASH_WAS_CLAUDE_ENV_FILE'];

  /**
   * A fake `claude` that does what its Bash tool does: sources `CLAUDE_ENV_FILE` in `sh`, then
   * records what a command sees. Its environment before that is recorded too.
   */
  function bashToolClaude(): { path: string; marker: string } {
    const path = join(testRoot, 'claude-bash');
    const marker = join(testRoot, 'claude-bash.json');
    const dump = `${JSON.stringify(process.execPath)} -e 'const n=${JSON.stringify(NAMES)};process.stdout.write(JSON.stringify(Object.fromEntries(n.map(k=>[k,process.env[k]??null]))))'`;
    writeFileSync(path, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "2.1.340 (Claude Code)"; exit 0; fi',
      `before=$(${dump})`,
      `after=$(sh -c '. "$CLAUDE_ENV_FILE"; ${dump.replace(/'/g, `'\\''`)}' </dev/null)`,
      `printf '{"before":%s,"after":%s}' "$before" "$after" > ${JSON.stringify(marker)}`,
      '',
    ].join('\n'), { mode: 0o755 });
    chmodSync(path, 0o755);
    return { path, marker };
  }

  it('gives a proxy launch\'s Bash commands the user\'s own network values and none of clodex\'s', async () => {
    const port = await startServer('proxy', { baseWindow: 500_000 });
    const own = join(testRoot, 'my env.sh');
    writeFileSync(own, 'export USER_MARK=from-user-file\n');
    const claude = bashToolClaude();
    const result = await run([claude.path, '-p', 'hi'], {
      HTTPS_PROXY: 'http://corp:3128',
      NO_PROXY: 'api.anthropic.com,internal',
      CLAUDE_ENV_FILE: own,
    });
    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    const { before, after } = JSON.parse(readFileSync(claude.marker, 'utf8')) as Record<'before' | 'after', Record<string, string | null>>;
    const proxy = `http://127.0.0.1:${port}`;
    expect(before).toMatchObject({
      HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: 'internal',
      NODE_EXTRA_CA_CERTS: caPath, CLODEX_MOD_ID: modId, CLAUDE_ENV_FILE: envFile(), USER_MARK: null,
      CLODEX_BASH_WAS_HTTPS_PROXY: 'http://corp:3128', CLODEX_BASH_SET_CLAUDE_ENV_FILE: envFile(),
      CLODEX_BASH_WAS_CLAUDE_ENV_FILE: own,
    });
    expect(after).toEqual({
      HTTPS_PROXY: 'http://corp:3128', HTTP_PROXY: null, https_proxy: null, http_proxy: null,
      NO_PROXY: 'api.anthropic.com,internal', NODE_EXTRA_CA_CERTS: null, CLAUDE_CODE_CLODEX_NETWORK_ENV: null,
      CLAUDE_CODE_PLUGIN_DIRS: null, CLODEX_MOD_ID: null, CLODEX_MOD_DATA: null, CLODEX_MOD_SEED: null,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: null, CLAUDE_ENV_FILE: own, USER_MARK: 'from-user-file',
      CLODEX_BASH_WAS_HTTPS_PROXY: null, CLODEX_BASH_SET_CLAUDE_ENV_FILE: null, CLODEX_BASH_WAS_CLAUDE_ENV_FILE: null,
    });
  });

  /** What a clodex launch outside the Bash tool (a hook, an MCP server) passes down. */
  function outerLaunch(own: string | undefined): NodeJS.ProcessEnv {
    const outer = join(clodexHome, 'claude-mod', 'aaaaaaaaaaaa', 'env.sh');
    return {
      CLAUDE_ENV_FILE: outer,
      CLODEX_BASH_SET_CLAUDE_ENV_FILE: outer,
      ...(own === undefined ? {} : { CLODEX_BASH_WAS_CLAUDE_ENV_FILE: own }),
      CLODEX_BASH_WAS_HTTPS_PROXY: 'http://outer-user:3128',
      CLODEX_BASH_SET_HTTPS_PROXY: 'http://127.0.0.1:1',
    };
  }

  it('replaces an inherited clodex script with the user\'s own behind it, and drops the outer launch\'s values', async () => {
    await startServer('proxy', { baseWindow: 500_000 });
    const own = join(testRoot, 'my env.sh');
    writeFileSync(own, 'export USER_MARK=from-user-file\n');
    const claude = bashToolClaude();
    const result = await run([claude.path, '-p', 'hi'], outerLaunch(own));
    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    const { before, after } = JSON.parse(readFileSync(claude.marker, 'utf8')) as Record<'before' | 'after', Record<string, string | null>>;
    expect(before).toMatchObject({ CLAUDE_ENV_FILE: envFile(), CLODEX_BASH_WAS_CLAUDE_ENV_FILE: own, CLODEX_BASH_WAS_HTTPS_PROXY: null });
    expect(after).toMatchObject({ CLAUDE_ENV_FILE: own, USER_MARK: 'from-user-file', HTTPS_PROXY: null });
  });

  it.each([
    ['puts back the user\'s own file behind it', 'own'],
    ['removes one with nothing behind it', 'none'],
  ] as const)('on an endpoint launch, an inherited clodex script: %s', async (_label, behind) => {
    await startServer('endpoint', { baseWindow: 500_000 });
    const own = join(testRoot, 'my env.sh');
    const claude = fakeClaude('claude', '2.1.340');
    const { launched } = await launch(claude, ['-p', 'hi'], outerLaunch(behind === 'own' ? own : undefined));
    expect(launched.env.CLAUDE_ENV_FILE).toBe(behind === 'own' ? own : null);
  });
});
