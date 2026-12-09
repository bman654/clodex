// Whether the `clodex-claude` wrapper treats the binary it is about to start as clodex's patched
// install, which gets no mod: the VS Code selector's verdicts, and the file actually started.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wrapperBinaryIsPatched } from '../src/wrapper-claude-mod.js';
import type { WrapperTargetReason } from '../src/wrapper-target.js';
import { NATIVE_LAUNCHERS } from './helpers/npm-launchers.js';

let root: string;
const savedHome = process.env.CLODEX_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-wrapper-patched-'));
  process.env.CLODEX_HOME = join(root, 'home');
  mkdirSync(process.env.CLODEX_HOME, { recursive: true });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.CLODEX_HOME;
  else process.env.CLODEX_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

function writeManifest(patched: string, binaryPath = patched): void {
  writeFileSync(join(process.env.CLODEX_HOME!, 'patch-state.json'), JSON.stringify({
    binaryPath,
    claudeVersion: '2.1.340',
    configHash: 'test-config',
    patchedSize: statSync(patched).size,
    patchedSha256: createHash('sha256').update(readFileSync(patched)).digest('hex'),
    pristineSha256: 'a'.repeat(64),
    backupPath: join(root, 'no-backup'),
    patchedAt: new Date().toISOString(),
  }));
}

function file(name: string, contents: string): string {
  const path = join(root, name);
  writeFileSync(path, contents, { mode: 0o755 });
  return path;
}

/** Run `body` with `process.platform` reporting win32. */
function onWindows<T>(body: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  try {
    return body();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('wrapperBinaryIsPatched', () => {
  it('counts a handed-in file that is the manifest\'s own target as patched when it holds the patched bytes', () => {
    const patched = file('claude', 'patched bytes');
    writeManifest(patched);
    expect(wrapperBinaryIsPatched(patched, 'manifest-target-is-handed-in')).toBe(true);

    // The same path holding other bytes of the same size is not.
    writeFileSync(patched, 'pristine byte');
    expect(wrapperBinaryIsPatched(patched, 'manifest-target-is-handed-in')).toBe(false);
  });

  it.each<WrapperTargetReason>([
    'manifest-missing',
    'manifest-invalid',
    'handed-in-inspection-failed',
    'patched-install-unavailable',
    'patched-install-size-changed',
    'input-changed-before-handoff',
  ])('checks the bytes it launches after the verdict %s', reason => {
    const patched = file('claude', 'patched bytes');
    writeManifest(patched, join(root, 'elsewhere'));
    expect(wrapperBinaryIsPatched(patched, reason)).toBe(true);
    expect(wrapperBinaryIsPatched(file('other', 'other bytes!!'), reason)).toBe(false);
  });

  it('takes the selector\'s settled verdicts as they are', () => {
    const patched = file('claude', 'patched bytes');
    writeManifest(patched);
    expect(wrapperBinaryIsPatched(patched, 'handed-in-not-recorded-pristine')).toBe(false);
    expect(wrapperBinaryIsPatched(patched, 'patched-install-verification-failed')).toBe(false);
    const other = file('other', 'other bytes!!');
    expect(wrapperBinaryIsPatched(other, 'verified-patched-install')).toBe(true);
    expect(wrapperBinaryIsPatched(other, 'handed-in-already-patched')).toBe(true);
  });

  it('on Windows, checks the .exe npm\'s .cmd launcher starts, not the launcher', () => {
    const prefix = join(root, 'npm');
    const bin = join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, 'claude.exe');
    writeFileSync(exe, 'MZ patched claude');
    const cmd = join(prefix, 'claude.cmd');
    writeFileSync(cmd, NATIVE_LAUNCHERS.cmd);
    writeManifest(exe);

    expect(onWindows(() => wrapperBinaryIsPatched(cmd, undefined))).toBe(true);
    writeFileSync(exe, 'MZ pristine claude');
    expect(onWindows(() => wrapperBinaryIsPatched(cmd, undefined))).toBe(false);
  });
});
