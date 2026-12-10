// `clodex claude`'s launch decision about clodex's Claude Code mod, and the launch-time patch check
// that follows it, run for real against fake claude binaries: the version floor, the mod switch,
// the patched-binary skip, and what the patch check may say in each case.

import * as p from '@clack/prompts';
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
import { buildClaudeMod } from '../scripts/build-claude-mod.mjs';
import { planClaudeModLaunch, prepareClaudeModLaunch } from '../src/claude-mod-launch.js';
import {
  launchBinaryPatchState,
  readPatchManifest,
  runLaunchPatchCheck,
  runPatchCommand,
  STALE_PATCH_WITH_MOD_NOTICE,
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
      + `if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\nexit 1\n`
      + hoisted.sentinel + bundle,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return realpathSync(path);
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
    errors.push(args.map(String).join(' '));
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
async function launchCheck(claudePath: string, interactive: boolean, args: readonly string[] = []) {
  setTty(interactive);
  const plan = await planClaudeModLaunch(claudePath, { args });
  const reported: string[] = [];
  const mod = prepareClaudeModLaunch(plan, message => reported.push(message));
  await runLaunchPatchCheck({ mod: plan, modLoaded: mod !== null, args });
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

  it('offers the patch as before when the planned mod could not be put in place', async () => {
    const claude = installClaude('2.1.340');
    // A file where the mod home should be: nothing can be published under it.
    writeFileSync(join(clodexHome, 'claude-mod'), 'not a folder');
    const offTerminal = await launchCheck(claude, false);
    expect(offTerminal.plan.kind).toBe('inject');
    expect(offTerminal.mod).toBeNull();
    expect(offTerminal.reported).toEqual([expect.stringContaining('could not set up clodex\'s Claude Code mod')]);
    expect(offTerminal.said).toMatch(/not patched for your favorites — run `clodex patch`/);
    expect(offTerminal.prompted).toBe(false);

    const onTerminal = await launchCheck(claude, true);
    expect(onTerminal.mod).toBeNull();
    expect(onTerminal.prompted).toBe(true);
    expect(hoisted.confirm.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringContaining('Patch now?') });
  });

  it('reports a package that carries no usable mod as the same failure', async () => {
    const claude = installClaude('2.1.340');
    const shipped = hoisted.shippedDir;
    hoisted.shippedDir = join(buildRoot, 'no-such-mod');
    try {
      const result = await launchCheck(claude, false);
      expect(result.plan).toEqual({ kind: 'skip', reason: 'no-mod' });
      expect(result.mod).toBeNull();
      expect(result.reported).toEqual([expect.stringContaining('could not set up clodex\'s Claude Code mod')]);
    } finally {
      hoisted.shippedDir = shipped;
    }
  });

  it('reports nothing when the mod is switched off', async () => {
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(installClaude('2.1.340'), false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off' });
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
        // Control: a chat launch is probed by the check and offered the patch.
        const chat = await launchCheck(claude, true, ['-p', 'hi']);
        expect(chat.prompted).toBe(true);
        expect(probes()).toContain('--version');
        hoisted.confirm.mockClear();
        for (const flag of ['--version', '-v', '-V', '--help', '-h']) {
          for (const interactive of [true, false]) {
            const query = await launchCheck(claude, interactive, [flag]);
            expect(query.prompted, flag).toBe(false);
            expect(query.said, flag).not.toContain('clodex patch');
            expect(probes(), flag).toEqual([]);
          }
        }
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

  it('with the switch off, behaves as before on a JavaScript build', async () => {
    const claude = installClaude('2.1.340');
    process.env.CLODEX_CLAUDE_MOD = 'off';
    const result = await launchCheck(claude, true);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off' });
    expect(result.prompted).toBe(true);
  });

  it('with the switch off in config.json, behaves as before too', async () => {
    const claude = installClaude('2.1.340');
    saveConfig({ claudeMod: 'off' });
    const result = await launchCheck(claude, false);
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off' });
    expect(result.said).toMatch(/not patched for your favorites/);
  });

  it('with the switch off, says nothing about an AOT build, which has nothing to patch', async () => {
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
    expect(result.plan).toEqual({ kind: 'skip', reason: 'switch-off' });
    expect(result.prompted).toBe(false);
    expect(result.said).toBe('');
  });

  it('gives the mod to a binary whose version cannot be read', async () => {
    const path = join(home, 'broken', 'claude');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect((await planClaudeModLaunch(path)).kind).toBe('inject');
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
    expect(result.said).toContain(STALE_PATCH_WITH_MOD_NOTICE);
  });

  it('counts a symlink to the patched binary as that binary', async () => {
    const claude = await patched();
    const alias = join(home, 'alias', 'claude');
    mkdirSync(join(alias, '..'), { recursive: true });
    symlinkSync(claude, alias);
    expect(launchBinaryPatchState(alias, '2.1.340')).toBe('current');
    expect(await planClaudeModLaunch(alias)).toMatchObject({ kind: 'skip', reason: 'patched' });
  });

  it('gives the mod to a copy of the binary at another path', async () => {
    const claude = await patched();
    const copy = join(home, 'copy', 'claude');
    mkdirSync(join(copy, '..'), { recursive: true });
    copyFileSync(claude, copy);
    chmodSync(copy, 0o755);
    expect(launchBinaryPatchState(copy, '2.1.340')).toBe('not-patched');
    expect((await planClaudeModLaunch(copy)).kind).toBe('inject');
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
    expect((await planClaudeModLaunch(claude)).kind).toBe('inject');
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
    expect((await planClaudeModLaunch(claude)).kind).toBe('inject');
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
