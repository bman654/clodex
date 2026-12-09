// When the wrapper stops swapping VS Code's Claude Code for clodex's patched copy, judged on the
// launch prepared for the extension's own binary. The rows that need a real patched copy and a
// built wrapper run end to end in tests/claude-wrapper-mod.test.ts.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerRuntimeState } from '../src/server-runtime.js';
import type { WrapperLaunch } from '../src/wrapper-claude-mod.js';
import { modReplacesPatchedCopy } from '../src/wrapper-substitution-gate.js';

const PORT = 41_234;
const state: ServerRuntimeState = { mode: 'proxy', port: PORT, pid: 4242, startedAt: new Date().toISOString(), caPath: '/ca.pem' };
const goodBridge = {
  contract: 1, clodexVersion: 't', pid: 4242, instance: 'i', mode: 'proxy', port: PORT, lookup: 'route-id', baseWindow: 500_000,
  routes: { sol: { label: 'Sol', window: 500_000, advertise: true, identity: 'sol' } },
};

let root: string;
let bridge: string;
let script: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-gate-'));
  bridge = join(root, 'bridges', `proxy-${PORT}.json`);
  mkdirSync(dirname(bridge), { recursive: true });
  writeFileSync(bridge, JSON.stringify(goodBridge));
  script = join(root, 'mod', 'env.sh');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, '# env.sh\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function decide(launch: WrapperLaunch, server: ServerRuntimeState | null = state): boolean {
  return modReplacesPatchedCopy(launch, server);
}

function prepared(extra: Partial<WrapperLaunch> = {}): WrapperLaunch {
  return {
    env: { CLODEX_MOD_DATA: bridge, CLAUDE_ENV_FILE: script },
    args: [],
    plan: { kind: 'skip', reason: 'no-mod' },
    modLoaded: true,
    modSetupFailed: false,
    serverPredatesMod: false,
    bashEnvFile: true,
    version: '2.1.340',
    ...extra,
  };
}

describe('modReplacesPatchedCopy', () => {
  it('runs the extension\'s own binary when the mod, the env file and a bridge the mod routes by are all in place', () => {
    expect(decide(prepared())).toBe(true);
  });

  it.each([
    ['the mod is not loaded', { modLoaded: false }],
    ['the launch has no Bash env file', { bashEnvFile: false }],
    ['the binary\'s version is unknown', { version: null }],
  ] as const)('keeps the patched copy when %s', (_label, extra) => {
    expect(decide(prepared(extra as Partial<WrapperLaunch>))).toBe(false);
  });

  it('keeps the patched copy when the launch names no bridge', () => {
    expect(decide(prepared({ env: { CLAUDE_ENV_FILE: script } }))).toBe(false);
  });

  it('keeps the patched copy when the launch names no env file', () => {
    expect(decide(prepared({ env: { CLODEX_MOD_DATA: bridge } }))).toBe(false);
  });

  it('keeps the patched copy when the env file is not there: a partial install', () => {
    rmSync(script);
    expect(decide(prepared())).toBe(false);
  });

  it('keeps the patched copy when the env file is not a regular file', () => {
    rmSync(script);
    mkdirSync(script);
    expect(decide(prepared())).toBe(false);
  });

  it.each([
    ['has no lookup, which the mod will not route by', { lookup: undefined }],
    ['is of a contract this clodex does not know', { contract: 2 }],
    ['is another gateway\'s', { pid: 4243 }],
    ['is for another port', { port: PORT + 1 }],
    ['is an endpoint gateway\'s', { mode: 'endpoint' }],
  ])('keeps the patched copy when the bridge file %s', (_label, change) => {
    writeFileSync(bridge, JSON.stringify({ ...goodBridge, ...change }));
    expect(decide(prepared())).toBe(false);
  });

  it('keeps the patched copy when the bridge file is unreadable', () => {
    rmSync(bridge);
    expect(decide(prepared())).toBe(false);
  });

  it('never applies without a proxy server', () => {
    expect(decide(prepared(), null)).toBe(false);
    expect(decide(prepared(), { ...state, mode: 'endpoint' })).toBe(false);
  });
});
