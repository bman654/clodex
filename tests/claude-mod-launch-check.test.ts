// `clodex claude`'s launch decision about clodex's Claude Code mod, and the launch-time patch check
// that follows it, run for real against fake claude binaries: the version floor, the mod switch,
// the patched-binary skip, and what the patch check may say in each case.

import * as p from '@clack/prompts';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { buildClaudeMod } from '../scripts/build-claude-mod.mjs';
import { planClaudeModLaunch, prepareClaudeModLaunch } from '../src/claude-mod-launch.js';
import {
  launchBinaryPatchState,
  readPatchManifest,
  runLaunchPatchCheck,
  runPatchCommand,
  stalePatchWithModNotice,
} from '../src/patcher.js';
import { getPatchManifestPath } from '../src/patch-manifest.js';
import { buildFakeNativeClaude } from './bun-blob-fixture.js';

const hoisted = vi.hoisted(() => ({
  sentinel: '\n#__CLAUDE_BUNDLE__\n',
  shippedDir: '',
  confirm: vi.fn(async (_options: { message: string }) => false),
}));

vi.mock('@clack/prompts', async importOriginal => ({
  ...(await importOriginal<typeof import('@clack/prompts')>()),
  confirm: hoisted.confirm,
}));

vi.mock('tweakcc', () => ({
  tryDetectInstallation: async ({ path }: { path?: string }) => ({ path, version: 'fake', kind: 'native' as const }),
  readContent: async (installation: { path: string }) => {
    const raw = readFileSync(installation.path, 'utf8');
    const index = raw.indexOf(hoisted.sentinel);
    if (index === -1) throw new Error('Failed to extract JavaScript from native installation');
    return raw.slice(index + hoisted.sentinel.length);
  },
  writeContent: async (installation: { path: string }, content: string) => {
    const raw = readFileSync(installation.path, 'utf8');
    const head = raw.slice(0, raw.indexOf(hoisted.sentinel));
    writeFileSync(installation.path, head + hoisted.sentinel + content, { mode: 0o755 });
  },
}));

// Watched, so a test can say the patch state was never read.
vi.mock('../src/patcher.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/patcher.js')>();
  return { ...actual, launchBinaryPatchState: vi.fn(actual.launchBinaryPatchState) };
});

// No mod ships beside the sources; the launch reads the one this test builds.
vi.mock('../src/claude-mod-package.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/claude-mod-package.js')>();
  return { ...actual, readShippedClaudeMod: (dir?: string) => actual.readShippedClaudeMod(dir ?? hoisted.shippedDir) };
});

/** The same stand-in bundle `tests/patcher-command.test.ts` patches: every required anchor. */
const PRISTINE_BUNDLE = [
  '.enum(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. Defaults to inherit.`)',
  'var KNOWN=["sonnet","opus","haiku","fable","opusplan"];',
  'function rz(x){switch(x){case"best":{return "opus"}default:return null}}',
  'function opts(e,t,r){let n=cur(),o=(n==="opus"||n==="sonnet")&&n!==r?[n,r]:[r];for(let i of o)Dlh(e,i,t);return e}',
  'function RS(e,t){let r=FAc();if(r!==void 0)return r;if(EHi(e,t))return Dve;return $Ac(e,t)}',
  'function OI(e){if(SNr(e))return!1;let t=Ede(e,"effort");if(t!==void 0)return t;return!1}',
  'function I_e(e){if(SNr(e))return!1;let t=Ede(e,"xhigh_effort");if(t!==void 0)return t;return!1}',
  'function eqe(e){if(SNr(e))return!1;let t=Ede(e,"max_effort");if(t!==void 0)return t;return!1}',
  'function ait(e){return ww(lo(e))?.default_effort??"high"}',
  'function cwdOf(){let p=process.env.PWD;return p}',
  'function childEnv(){let e=extra(),t=Object.keys(e).length>0,n=Object.keys(e).length>0,s=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};let o=[process.env.CLAUDE_CODE_OAUTH_TOKEN,process.env.CLAUDE_CODE_SUBSCRIPTION_TYPE,process.env.CLAUDE_BG_PTY_AUTH,"OTEL_",process.env.CLAUDE_CODE_OTEL_DIAG_STDERR],u=["CLAUDE_CODE_OAUTH_TOKEN"];if(!t&&!n&&!o[0])return process.env;let v={...process.env,...e,...s};for(let k of u)delete v[k],delete v[`INPUT_${k}`];return v}function mcpAllow(){let e=process.env.CLAUDE_CODE_MCP_ALLOWLIST_ENV;return e}',
].join('\n');

let buildRoot: string;
let modId: string;
let home: string;
let clodexHome: string;
let errors: string[];
const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

function writeFakeClaude(path: string, version: string, bundle = PRISTINE_BUNDLE): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    '#!/bin/sh\nif [ -n "$FAKE_CLAUDE_RUNS" ]; then echo "$1" >> "$FAKE_CLAUDE_RUNS"; fi\n'
      + `if [ "$1" = "--version" ]; then echo run >> ${JSON.stringify(`${path}.runs`)}; `
      + `echo "${version} (Claude Code)"; exit 0; fi\nexit 1\n`
      + hoisted.sentinel + bundle,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return realpathSync(path);
}

/** How many times `--version` was asked of a fake `writeFakeClaude` wrote at `path`. */
function versionRuns(path: string): number {
  try {
    return readFileSync(`${path}.runs`, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** A native install: the versioned file, and `~/.local/bin/claude`, which the patcher targets. */
function installClaude(version: string, bundle?: string): string {
  const real = writeFakeClaude(join(home, '.local', 'share', 'claude', 'versions', version), version, bundle);
  const link = join(home, '.local', 'bin', 'claude');
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  rmSync(link, { force: true });
  symlinkSync(real, link);
  return real;
}

/** A launched binary apart from the patch target (`~/.local/bin/claude`), as `CLODEX_CLAUDE_PATH` gives. */
function launchedClaude(version: string | null): string {
  const path = join(home, 'launched', version ?? 'unreadable', 'claude');
  if (version !== null) return writeFakeClaude(path, version);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return realpathSync(path);
}

const SWITCH_ON_ADVICE = 'clodex: from Claude Code 2.1.324, clodex\'s Claude Code mod replaces `clodex patch` so '
  + 'agents can use clodex models, but the mod is switched off. To switch it back on, unset '
  + 'CLODEX_CLAUDE_MOD (it is `off` here) wherever it is set, or set it to `on`.';

function saveConfig(extra: Record<string, unknown> = {}, alias = 'sol'): void {
  mkdirSync(clodexHome, { recursive: true });
  writeFileSync(join(clodexHome, 'config.json'), JSON.stringify({
    favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    modelAliases: [{ name: alias, providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    ...extra,
  }));
}

function setTty(on: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: on, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: on, configurable: true });
}

beforeAll(() => {
  buildRoot = mkdtempSync(join(tmpdir(), 'clodex-mod-launch-'));
  hoisted.shippedDir = join(buildRoot, 'claude-mod');
  modId = buildClaudeMod({ outDir: hoisted.shippedDir });
});

afterAll(() => {
  rmSync(buildRoot, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-mod-launch-home-'));
  clodexHome = join(home, '.clodex');
  process.env.HOME = home;
  process.env.CLODEX_HOME = clodexHome;
  process.env.TWEAKCC_CONFIG_DIR = join(home, '.tweakcc');
  delete process.env.CLODEX_CLAUDE_PATH;
  delete process.env.TWEAKCC_CC_INSTALLATION_PATH;
  delete process.env.CLODEX_CLAUDE_MOD;
  saveConfig();
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(stripVTControlCharacters(args.map(String).join(' ')));
  });
  for (const level of ['info', 'warn', 'error', 'success', 'step', 'message'] as const) {
    vi.spyOn(p.log, level).mockImplementation(() => {});
  }
  hoisted.confirm.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  setTty(false);
  Object.defineProperty(process.stdin, 'isTTY', { value: tty.stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: tty.stdout, configurable: true });
  delete process.env.TWEAKCC_CONFIG_DIR;
  delete process.env.CLODEX_CLAUDE_MOD;
  rmSync(home, { recursive: true, force: true });
});

/**
 * What the launch decides and what its patch check says, on a terminal or not: the mod is put in
 * place first, as `clodex claude` does, and the check is told whether that worked.
 */
async function launchCheck(
  claudePath: string,
  interactive: boolean,
  opts: { args?: readonly string[]; agentStdout?: boolean } = {},
) {
  const args = opts.args ?? [];
  setTty(interactive);
  const { plan, versionFile } = await planClaudeModLaunch(claudePath, { args });
  const reported: string[] = [];
  const mod = prepareClaudeModLaunch(plan, message => reported.push(message));
  await runLaunchPatchCheck({
    mod: plan,
    modLoaded: mod !== null,
    args,
    claudePath,
    versionFile,
    agentStdout: opts.agentStdout ?? false,
  });
  return { plan, mod, reported, prompted: hoisted.confirm.mock.calls.length > 0, said: errors.join('\n') };
}

describe('launch decision and patch check, by version and switch', () => {
  it('loads the mod at the floor and never offers to patch, on a terminal or not', async () => {
    const claude = installClaude('2.1.324');
    for (const interactive of [true, false]) {
      const result = await launchCheck(claude, interactive);
      expect(result.plan).toMatchObject({ kind: 'inject', mod: { id: modId } });
      expect(result.prompted).toBe(false);
      expect(result.said).toBe('');
    }
  });

  it('leaves a planned mod that could not be put in place to its own warning, and never offers the patch', async () => {
    installClaude('2.1.323');
    const claude = launchedClaude('2.1.340');
    // A file where the mod home should be: nothing can be published under it.
    writeFileSync(join(clodexHome, 'claude-mod'), 'not a folder');
    for (const interactive of [false, true]) {
      const result = await launchCheck(claude, interactive);
      expect(result.plan.kind).toBe('inject');
      expect(result.mod).toBeNull();
      expect(result.reported).toEqual([expect.stringContaining('could not set up clodex\'s Claude Code mod')]);
      expect(result.said).toBe('');
      expect(result.prompted).toBe(false);
    }
  });

  it('treats a binary whose version cannot be read as at the floor when its mod could not be put in place', async () => {
    // The patch target is the same unreadable binary, so a check that went on to it would say why
    // it cannot patch it.
    const path = join(home, '.local', 'bin', 'claude');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(clodexHome, 'claude-mod'), 'not a folder');
    for (const interactive of [false, true]) {
      const result = await launchCheck(realpathSync(path), interactive);
      expect(result.plan.kind).toBe('inject');
      expect(result.mod).toBeNull();
      expect(result.reported).toEqual([expect.stringContaining('could not set up clodex\'s Claude Code mod')]);
      expect(result.said).toBe('');
      expect(result.prompted).toBe(false);
    }
  });

  describe('managed settings that let Claude Code run only managed mods', () => {
    // Server-managed settings, in Claude Code's config folder: the one managed source a test can write.
    const remote = (settings: unknown): void => {
      mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
      writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'remote-settings.json'), JSON.stringify(settings));
    };
    const inherited = process.env.CLAUDE_CONFIG_DIR;
    beforeEach(() => { process.env.CLAUDE_CONFIG_DIR = join(home, 'claude-config'); });
    afterEach(() => {
      if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = inherited;
    });
    const limit = { pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: true } } } };

    it('reports, with the folder to install and the entry to enable, a mod they do not enable', async () => {
      remote(limit);
      const result = await launchCheck(installClaude('2.1.340'), false);
      expect(result.mod).not.toBeNull();
      expect(result.reported).toHaveLength(1);
      expect(result.reported[0]).toMatch(/^clodex: On this machine Claude Code runs only the mods .*\(allowManagedModsOnly\)/);
      expect(result.reported[0]).toContain(`after copying ${hoisted.shippedDir} (README.md there)`);
      expect(result.reported[0]).toContain(`"clodex-${modId}@clodex": true`);
      expect(result.said).toBe('');
    });

    it('says nothing when they enable this build, or the policy is off', async () => {
      for (const settings of [
        // The shipped folder, declared where an administrator copied it.
        {
          ...limit,
          extraKnownMarketplaces: { corp: { source: { source: 'directory', path: hoisted.shippedDir } } },
          enabledPlugins: { [`clodex-${modId}@corp`]: true },
        },
        { pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: false } } } },
      ]) {
        remote(settings);
        const result = await launchCheck(installClaude('2.1.340'), false);
        expect(result.mod, JSON.stringify(settings)).not.toBeNull();
        expect(result.reported).toEqual([]);
      }
    });

    it('reports an enabled build Claude Code cannot load: its marketplace folder does not hold it', async () => {
      const elsewhere = join(home, 'not-the-mod');
      mkdirSync(elsewhere, { recursive: true });
      remote({
        ...limit,
        extraKnownMarketplaces: { clodex: { source: { source: 'directory', path: elsewhere } } },
        enabledPlugins: { [`clodex-${modId}@clodex`]: true },
      });
      const result = await launchCheck(installClaude('2.1.340'), false);
      expect(result.reported).toEqual([expect.stringContaining(`marketplace "clodex" (${elsewhere}) does not hold that build`)]);
    });

    it('says nothing about it on a launch that carries no mod', async () => {
      remote(limit);
      const below = await launchCheck(installClaude('2.1.323'), false);
      expect(below.plan.kind).toBe('skip');
      expect(below.reported).toEqual([]);
      process.env.CLODEX_CLAUDE_MOD = '0';
      const off = await launchCheck(installClaude('2.1.340'), false);
      expect(off.plan).toMatchObject({ kind: 'skip', reason: 'switch-off' });
      expect(off.reported).toEqual([]);
    });
  });

  it('reports a package that carries no usable mod as the same failure', async () => {
    // The patch target is below the floor and unpatched, so only the `no-mod` guard keeps the check
    // from offering to patch it.
    installClaude('2.1.323');
    const claude = launchedClaude('2.1.340');
    const shipped = hoisted.shippedDir;
    hoisted.shippedDir = join(buildRoot, 'no-such-mod');
    try {
      for (const interactive of [false, true]) {
        const result = await launchCheck(claude, interactive);
        expect(result.plan).toEqual({ kind: 'skip', reason: 'no-mod' });
        expect(result.mod).toBeNull();
        expect(result.reported).toEqual([expect.stringContaining('could not set up clodex\'s Claude Code mod')]);
        expect(result.said).toBe('');
        expect(result.prompted).toBe(false);
      }
    } finally {
      hoisted.shippedDir = shipped;
    }
  });

  it('reports nothing when the mod is switched off', async () => {
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(installClaude('2.1.340'), false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.340' });
    expect(result.reported).toEqual([]);
  });

  it('runs no version probe and offers nothing for a launch that only asks for the version or help', async () => {
    const claude = installClaude('2.1.340');
    const runs = join(home, 'claude.runs');
    process.env.FAKE_CLAUDE_RUNS = runs;
    const probes = (): string[] => {
      const seen = existsSync(runs) ? readFileSync(runs, 'utf8').split('\n').filter(Boolean) : [];
      rmSync(runs, { force: true });
      return seen;
    };
    try {
      // The mod switched off, and the mod failing to set up: the two ways the check runs at all.
      const setups: Array<() => void> = [
        () => { process.env.CLODEX_CLAUDE_MOD = 'off'; },
        () => { delete process.env.CLODEX_CLAUDE_MOD; writeFileSync(join(clodexHome, 'claude-mod'), 'not a folder'); },
      ];
      for (const setup of setups) {
        setup();
        // Control: a chat launch is probed (from 2.1.324 it is offered no patch, only advice).
        await launchCheck(claude, true, { args: ['-p', 'hi'] });
        expect(probes()).toContain('--version');
        hoisted.confirm.mockClear();
        errors.length = 0;
        for (const flag of ['--version', '-v', '-V', '--help', '-h']) {
          for (const interactive of [true, false]) {
            const query = await launchCheck(claude, interactive, { args: [flag] });
            expect(query.prompted, flag).toBe(false);
            expect(query.said, flag).not.toContain('clodex patch');
            expect(probes(), flag).toEqual([]);
          }
        }
      }
      // Below 2.1.324 the check still offers the patch to a chat launch, and to no query launch.
      delete process.env.CLODEX_CLAUDE_MOD;
      const legacy = installClaude('2.1.323');
      probes();
      const chat = await launchCheck(legacy, true, { args: ['-p', 'hi'] });
      expect(chat.prompted).toBe(true);
      expect(probes()).toContain('--version');
      hoisted.confirm.mockClear();
      errors.length = 0;
      for (const flag of ['--version', '-v', '-V', '--help', '-h']) {
        const query = await launchCheck(legacy, true, { args: [flag] });
        expect(query.prompted, flag).toBe(false);
        expect(query.said, flag).toBe('');
        expect(probes(), flag).toEqual([]);
      }
    } finally {
      delete process.env.FAKE_CLAUDE_RUNS;
    }
  });

  it('loads the mod on a later JavaScript build too', async () => {
    const result = await launchCheck(installClaude('2.1.337'), true);
    expect(result.plan.kind).toBe('inject');
    expect(result.prompted).toBe(false);
  });

  it('leaves a build below the floor to the patch, as before: a prompt on a terminal, a notice off it', async () => {
    const claude = installClaude('2.1.323');
    const offTerminal = await launchCheck(claude, false);
    expect(offTerminal.plan).toEqual({ kind: 'skip', reason: 'below-floor', version: '2.1.323' });
    expect(offTerminal.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    expect(offTerminal.prompted).toBe(false);

    const onTerminal = await launchCheck(claude, true);
    expect(onTerminal.prompted).toBe(true);
    expect(hoisted.confirm.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringContaining('Patch now?') });
  });

  it('with the switch off at the floor, says how to switch it back on and never offers the patch', async () => {
    const claude = installClaude('2.1.340');
    process.env.CLODEX_CLAUDE_MOD = 'off';
    for (const interactive of [false, true]) {
      const result = await launchCheck(claude, interactive);
      expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.340' });
      expect(result.prompted).toBe(false);
      expect(result.said).toBe(SWITCH_ON_ADVICE);
      errors.length = 0;
    }
  });

  it('with the switch off in config.json, names the file to change', async () => {
    const claude = installClaude('2.1.324');
    saveConfig({ claudeMod: false });
    const result = await launchCheck(claude, false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.324' });
    expect(result.said).toContain(`remove \`"claudeMod": false\` from ${join(clodexHome, 'config.json')}`);
    expect(result.said).not.toMatch(/run `clodex patch`/);
  });

  it('with the switch off below the floor, offers the patch as before', async () => {
    const claude = installClaude('2.1.323');
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const offTerminal = await launchCheck(claude, false);
    expect(offTerminal.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.323' });
    expect(offTerminal.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    const onTerminal = await launchCheck(claude, true);
    expect(onTerminal.prompted).toBe(true);
  });

  it('with the switch off, says how to switch it back on for an AOT build, which has nothing to patch', async () => {
    const path = join(home, '.local', 'share', 'claude', 'versions', '2.1.340');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, buildFakeNativeClaude('2.1.340', [
      { name: 'B:/~BUN/root/cli', contents: '' },
      { name: 'B:/~BUN/root/chunk-1.js', contents: '' },
    ]), { mode: 0o755 });
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    symlinkSync(path, join(home, '.local', 'bin', 'claude'));
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(realpathSync(path), true);
    expect(result.plan).toMatchObject({ kind: 'skip', reason: 'switch-off' });
    expect(result.prompted).toBe(false);
    expect(result.said).toMatch(/^clodex: from Claude Code 2\.1\.324, .* To switch it back on, unset CLODEX_CLAUDE_MOD/);
  });

  describe('with the switch off, the launched binary decides, never the patch target', () => {
    it('says how to switch the mod on for a launched 2.1.340 while the patch target is 2.1.323', async () => {
      installClaude('2.1.323');
      process.env.CLODEX_CLAUDE_MOD = 'off';
      for (const interactive of [false, true]) {
        const result = await launchCheck(launchedClaude('2.1.340'), interactive);
        expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.340' });
        expect(result.prompted).toBe(false);
        expect(result.said).toBe(SWITCH_ON_ADVICE);
        errors.length = 0;
      }
    });

    it('treats a launched binary whose version cannot be read as at the floor', async () => {
      installClaude('2.1.323');
      process.env.CLODEX_CLAUDE_MOD = 'off';
      const result = await launchCheck(launchedClaude(null), true);
      expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: null });
      expect(result.prompted).toBe(false);
      expect(result.said).toBe(SWITCH_ON_ADVICE);
    });

    it('says nothing about a patch target that cannot be read', async () => {
      const target = join(home, '.local', 'bin', 'claude');
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      process.env.CLODEX_CLAUDE_MOD = 'off';
      const result = await launchCheck(launchedClaude('2.1.340'), false);
      expect(result.said).toBe(SWITCH_ON_ADVICE);
    });

    it('says how to switch the mod on with no favorites', async () => {
      installClaude('2.1.323');
      saveConfig({ favoriteModels: [], modelAliases: [] });
      process.env.CLODEX_CLAUDE_MOD = 'off';
      const result = await launchCheck(launchedClaude('2.1.340'), false);
      expect(result.said).toBe(SWITCH_ON_ADVICE);
    });

    it('says nothing about a patch target at the floor, for a launched binary below it', async () => {
      // The launch is below the floor, so the mod would not load into it even switched on: the
      // switch is not the remedy. And the patch target is at the floor, so it is never offered.
      installClaude('2.1.340');
      process.env.CLODEX_CLAUDE_MOD = 'off';
      for (const interactive of [false, true]) {
        const result = await launchCheck(launchedClaude('2.1.323'), interactive);
        expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.323' });
        expect(result.prompted).toBe(false);
        expect(result.said).toBe('');
      }
    });

    it('offers the patch as before for a launched binary below the floor', async () => {
      installClaude('2.1.323');
      process.env.CLODEX_CLAUDE_MOD = 'off';
      const result = await launchCheck(launchedClaude('2.1.323'), false);
      expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off', version: '2.1.323' });
      expect(result.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    });
  });

  it('with the mod on, never offers to patch a patch target at the floor for a launched binary below it', async () => {
    installClaude('2.1.340');
    for (const interactive of [false, true]) {
      const result = await launchCheck(launchedClaude('2.1.323'), interactive);
      expect(result.plan).toEqual({ kind: 'skip', reason: 'below-floor', version: '2.1.323' });
      expect(result.prompted).toBe(false);
      expect(result.said).toBe('');
    }
  });

  it('gives the mod to a binary whose version cannot be read', async () => {
    const path = join(home, 'broken', 'claude');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect((await planClaudeModLaunch(path)).plan.kind).toBe('inject');
  });
});

describe('patched-binary skip', () => {
  async function patched(version = '2.1.340'): Promise<string> {
    const claude = installClaude(version);
    expect(await runPatchCommand({})).toBe(0);
    expect(readPatchManifest()?.binaryPath).toBe(claude);
    errors.length = 0;
    return claude;
  }

  it('leaves the mod out of a current patched binary, and says nothing', async () => {
    const claude = await patched();
    const result = await launchCheck(claude, true);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'patched', patchState: 'current' });
    expect(result.prompted).toBe(false);
    expect(result.said).toBe('');
  });

  it('says once that a patch for an older configuration is out of date, and never prompts', async () => {
    const claude = await patched();
    saveConfig({}, 'sol-renamed');
    const result = await launchCheck(claude, true);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'patched', patchState: 'stale-config' });
    expect(result.prompted).toBe(false);
    expect(errors).toHaveLength(1);
    expect(result.said).toBe('clodex: this Claude Code binary carries an out-of-date clodex patch, and clodex '
      + 'does not load its Claude Code mod into a patched binary. Run `clodex patch --restore` to return '
      + 'Claude Code to stock so the mod can load.');
    expect(result.said).not.toMatch(/`clodex patch`(?! --restore)/);
  });

  it('counts a symlink to the patched binary as that binary', async () => {
    const claude = await patched();
    const alias = join(home, 'alias', 'claude');
    mkdirSync(join(alias, '..'), { recursive: true });
    symlinkSync(claude, alias);
    expect(launchBinaryPatchState(alias, '2.1.340')).toBe('current');
    expect((await planClaudeModLaunch(alias)).plan).toMatchObject({ kind: 'skip', reason: 'patched' });
  });

  it('gives the mod to a copy of the binary at another path', async () => {
    const claude = await patched();
    const copy = join(home, 'copy', 'claude');
    mkdirSync(join(copy, '..'), { recursive: true });
    copyFileSync(claude, copy);
    chmodSync(copy, 0o755);
    expect(launchBinaryPatchState(copy, '2.1.340')).toBe('not-patched');
    expect((await planClaudeModLaunch(copy)).plan.kind).toBe('inject');
  });

  it('gives the mod to a same-size replacement of the patched binary', async () => {
    const claude = await patched();
    const bytes = readFileSync(claude);
    const marker = bytes.indexOf('Defaults to inherit.');
    expect(marker).toBeGreaterThan(0);
    bytes.write('Defaults to another', marker, 'utf8');
    writeFileSync(claude, bytes, { mode: 0o755 });
    expect(readFileSync(claude).length).toBe(readPatchManifest()?.patchedSize);
    expect(launchBinaryPatchState(claude, '2.1.340')).toBe('not-patched');
    expect((await planClaudeModLaunch(claude)).plan.kind).toBe('inject');
  });

  it('gives the mod to a binary whose manifest records no digest, though path, version and size match', async () => {
    const claude = await patched();
    expect(launchBinaryPatchState(claude, '2.1.340')).toBe('current');
    // A manifest written partway, or by hand: everything cheap still matches the file.
    const manifest = JSON.parse(readFileSync(getPatchManifestPath(), 'utf8')) as Record<string, unknown>;
    delete manifest['patchedSha256'];
    writeFileSync(getPatchManifestPath(), JSON.stringify(manifest));
    expect(readPatchManifest()).toMatchObject({ binaryPath: claude, patchedSize: readFileSync(claude).length });
    expect(launchBinaryPatchState(claude, '2.1.340')).toBe('not-patched');
    expect((await planClaudeModLaunch(claude)).plan.kind).toBe('inject');
  });

  it('never reads a patched binary below the floor, which keeps its patch', async () => {
    const claude = await patched('2.1.323');
    vi.mocked(launchBinaryPatchState).mockClear();
    const result = await launchCheck(claude, true);
    expect(launchBinaryPatchState).not.toHaveBeenCalled();
    expect(result.plan).toEqual({ kind: 'skip', reason: 'below-floor', version: '2.1.323' });
    expect(result.prompted).toBe(false);
    expect(result.said).toBe('');
  });
});

describe('the launched binary is asked its version once per launch', () => {
  it('with the switch off, when the launched binary is the patch target below the floor', async () => {
    const claude = installClaude('2.1.323');
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(claude, false);
    expect(result.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    expect(versionRuns(claude)).toBe(1);
  });

  it('with the mod on, when the launched binary is the patch target below the floor', async () => {
    const claude = installClaude('2.1.323');
    const result = await launchCheck(claude, false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'below-floor', version: '2.1.323' });
    expect(result.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    expect(versionRuns(claude)).toBe(1);
  });

  it('with stdout reserved for an agent, says nothing and asks no patch target anything', async () => {
    const target = installClaude('2.1.323');
    const claude = launchedClaude('2.1.323');
    for (const modSwitch of ['off', 'on']) {
      process.env.CLODEX_CLAUDE_MOD = modSwitch;
      rmSync(`${claude}.runs`, { force: true });
      const result = await launchCheck(claude, true, { agentStdout: true });
      expect(result.said).toBe('');
      expect(result.prompted).toBe(false);
      expect(versionRuns(claude)).toBe(1);
      expect(versionRuns(target)).toBe(0);
    }
  });

  it('pairs the version with the file it was read from, when an update repoints the symlink before the check', async () => {
    const old = installClaude('2.1.323');
    const link = join(home, '.local', 'bin', 'claude');
    for (const modSwitch of ['on', 'off']) {
      installClaude('2.1.323');
      process.env.CLODEX_CLAUDE_MOD = modSwitch;
      setTty(true);
      const { plan, versionFile } = await planClaudeModLaunch(link);
      expect(plan).toMatchObject({ version: '2.1.323' });
      expect(versionFile).toBe(old);
      // An update lands between the version read and the patch check.
      const updated = installClaude('2.1.337');
      rmSync(`${updated}.runs`, { force: true });
      await runLaunchPatchCheck({ mod: plan, modLoaded: false, claudePath: link, versionFile });
      expect(errors.join('\n')).not.toMatch(/clodex patch/);
      expect(hoisted.confirm).not.toHaveBeenCalled();
      expect(versionRuns(updated)).toBe(1);
    }
  });

  it('asks a separate patch target its own version', async () => {
    const target = installClaude('2.1.323');
    const claude = launchedClaude('2.1.323');
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(claude, false);
    expect(result.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    expect(versionRuns(claude)).toBe(1);
    expect(versionRuns(target)).toBe(1);
  });
});

describe('the out-of-date patch notice restores the binary the launch starts', () => {
  const notice = (command: string) => 'clodex: this Claude Code binary carries an out-of-date clodex patch, '
    + `and clodex does not load its Claude Code mod into a patched binary. Run ${command} to return `
    + 'Claude Code to stock so the mod can load.';

  /** A patched 2.1.340 that `CLODEX_CLAUDE_PATH` launches, apart from `~/.local/bin/claude`. */
  async function patchedElsewhere(): Promise<{ launched: string; pristine: Buffer; other: string; otherBytes: Buffer }> {
    const other = installClaude('2.1.340');
    const launched = writeFakeClaude(join(home, 'it\'s launched', 'claude'), '2.1.340');
    const pristine = readFileSync(launched);
    process.env.TWEAKCC_CC_INSTALLATION_PATH = launched;
    expect(await runPatchCommand({})).toBe(0);
    delete process.env.TWEAKCC_CC_INSTALLATION_PATH;
    expect(readPatchManifest()?.binaryPath).toBe(launched);
    saveConfig({}, 'sol-renamed');
    errors.length = 0;
    return { launched, pristine, other, otherBytes: readFileSync(other) };
  }

  it('names the launched binary, quoted for a POSIX shell, when a bare restore would target another install', async () => {
    const { launched, pristine, other, otherBytes } = await patchedElsewhere();
    const result = await launchCheck(launched, false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'patched', patchState: 'stale-config' });
    const command = `TWEAKCC_CC_INSTALLATION_PATH='${launched.replace('it\'s', 'it\'\\\'\'s')}' clodex patch --restore`;
    expect(result.said).toBe(notice(`\`${command}\``));

    // The shell hands `clodex patch --restore` exactly the launched path, and that restores it.
    const assigned = execFileSync('sh', ['-c', command.replace('clodex patch --restore', 'printenv TWEAKCC_CC_INSTALLATION_PATH')], {
      encoding: 'utf8',
    }).replace(/\n$/, '');
    expect(assigned).toBe(launched);
    process.env.TWEAKCC_CC_INSTALLATION_PATH = assigned;
    expect(await runPatchCommand({ restore: true })).toBe(0);
    expect(readFileSync(launched)).toEqual(pristine);
    expect(readFileSync(other)).toEqual(otherBytes);
  });

  it('gives PowerShell\'s form on Windows, quoted for PowerShell', async () => {
    const { launched } = await patchedElsewhere();
    expect(stalePatchWithModNotice(launched, 'win32')).toBe(notice(
      `\`try { $env:TWEAKCC_CC_INSTALLATION_PATH = '${launched.replace('it\'s', 'it\'\'s')}'; clodex patch --restore } `
      + 'finally { Remove-Item Env:TWEAKCC_CC_INSTALLATION_PATH }` in PowerShell',
    ).slice('clodex: '.length));
  });

  it('names a launched binary whose path ends in a space instead of a command that would lose it', async () => {
    const launched = writeFakeClaude(join(home, 'spaced', 'claude '), '2.1.340');
    const pristine = readFileSync(launched);
    const alias = join(home, 'alias', 'claude');
    mkdirSync(join(alias, '..'), { recursive: true });
    symlinkSync(launched, alias);
    process.env.TWEAKCC_CC_INSTALLATION_PATH = alias;
    expect(await runPatchCommand({})).toBe(0);
    delete process.env.TWEAKCC_CC_INSTALLATION_PATH;
    expect(readPatchManifest()?.binaryPath).toBe(launched);
    // The same name without the space, which the variable would be trimmed to, holds another install.
    const decoy = writeFakeClaude(join(home, 'spaced', 'claude'), '2.1.340');
    const decoyBytes = readFileSync(decoy);
    installClaude('2.1.340');
    saveConfig({}, 'sol-renamed');

    const said = stalePatchWithModNotice(launched, 'linux');
    expect(said).toBe('this Claude Code binary carries an out-of-date clodex patch, and clodex does not '
      + 'load its Claude Code mod into a patched binary. Run `clodex patch --restore` for the Claude '
      + `Code at ${JSON.stringify(launched)} (its path begins or ends with whitespace, which `
      + 'TWEAKCC_CC_INSTALLATION_PATH cannot carry, so point that variable at a symlink to it) to '
      + 'return Claude Code to stock so '
      + 'the mod can load.');
    expect(stalePatchWithModNotice(launched, 'win32')).toBe(said);

    // Followed as said, it restores the launched binary and leaves the decoy alone.
    process.env.TWEAKCC_CC_INSTALLATION_PATH = alias;
    expect(await runPatchCommand({ restore: true })).toBe(0);
    expect(readFileSync(launched)).toEqual(pristine);
    expect(readFileSync(decoy)).toEqual(decoyBytes);
  });

  it('keeps the bare command when a bare restore targets the launched binary', async () => {
    const { launched } = await patchedElsewhere();
    process.env.TWEAKCC_CC_INSTALLATION_PATH = launched;
    const result = await launchCheck(launched, false);
    expect(result.said).toBe(notice('`clodex patch --restore`'));
  });
});
