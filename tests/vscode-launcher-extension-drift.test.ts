// Issue #257: `clodex install-vscode-launcher` runs the same extension-version check as
// `clodex patch`, against the install the patch manifest records. The compiler is a fake csc.exe
// script inside a fake %WINDIR%, as in vscode-launcher.test.ts, and the editor extension
// directories live in a throwaway home passed in as `homeDir`.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstallVscodeLauncherCommand } from '../src/vscode-launcher.js';
import { installFakeExtension, snapshotTree, writeFakeNpm } from './helpers/fake-editor-extension.js';

const PATCHED_NATIVE = '/Users/jane/.local/share/claude/versions/2.1.267';

let dir: string;
let userHome: string;
let env: NodeJS.ProcessEnv;
let wrapperScriptPath: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'clodex-launcher-drift-')));
  userHome = join(dir, 'home');
  env = { WINDIR: join(dir, 'Windows'), CLODEX_HOME: join(dir, 'clodex-home'), PATH: process.env.PATH };
  wrapperScriptPath = join(dir, 'claude-wrapper.js');
  writeFileSync(wrapperScriptPath, '// wrapper\n');
  mkdirSync(userHome, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function writeManifest(claudeVersion: string, binaryPath = PATCHED_NATIVE): void {
  mkdirSync(env.CLODEX_HOME!, { recursive: true });
  writeFileSync(join(env.CLODEX_HOME!, 'patch-state.json'), JSON.stringify({
    binaryPath,
    claudeVersion,
    configHash: 'hash',
    patchedSize: 1,
    patchedSha256: 'a'.repeat(64),
    backupPath: join(dir, 'backup.orig'),
    pristineSha256: 'b'.repeat(64),
    patchedAt: new Date(0).toISOString(),
  }));
}

function writeSucceedingCsc(): void {
  const csc = join(env.WINDIR!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  mkdirSync(join(csc, '..'), { recursive: true });
  writeFileSync(csc, '#!/bin/sh\nprintf "MZ fake launcher" > "$PWD/clodex-claude.exe"; exit 0\n');
  chmodSync(csc, 0o755);
}

function run(platform: NodeJS.Platform) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = runInstallVscodeLauncherCommand({ platform, env, wrapperScriptPath, tempRoot: dir, homeDir: userHome });
  return {
    code,
    stdout: log.mock.calls.flat().join('\n'),
    stderr: error.mock.calls.flat().join('\n'),
  };
}

describe('clodex install-vscode-launcher extension version check (#257)', () => {
  it('warns after a successful build when the extension differs from the patched install', () => {
    writeSucceedingCsc();
    writeManifest('2.1.267');
    installFakeExtension(userHome, '.vscode', '2.1.276', { lingering: ['2.1.267'], platform: 'win32-x64' });

    const { code, stdout, stderr } = run('win32');

    expect(code).toBe(0);
    expect(stdout).toContain('Built ');
    expect(stderr).toBe([
      `clodex: warning: VS Code's Claude Code extension is 2.1.276, but the Claude Code clodex patched is 2.1.267 (${PATCHED_NATIVE}).`,
      'When VS Code launches Claude Code through clodex-claude (claudeCode.claudeProcessWrapper), its '
        + 'chats run the extension\'s own bundled 2.1.276 binary and clodex models will not appear in '
        + 'its model picker.',
      'To fix it, run:',
      '  claude install 2.1.276',
      '  clodex patch',
    ].join('\n'));
  });

  it('runs the check off Windows too, after the pointer to clodex-claude', () => {
    // `npm root -g` comes from the npm on the command's own PATH.
    writeFakeNpm(join(dir, 'fake-bin'), '/usr/lib/node_modules');
    env.PATH = `${join(dir, 'fake-bin')}:${process.env.PATH}`;
    writeManifest('2.1.267', '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
    installFakeExtension(userHome, '.cursor', '2.1.276');

    const { code, stderr } = run('darwin');

    expect(code).toBe(1);
    expect(stderr).toMatch(/^clodex: clodex install-vscode-launcher is only needed on Windows/);
    expect(stderr).toContain('\nclodex: warning: Cursor\'s Claude Code extension is 2.1.276');
    expect(stderr).toContain('  npm install -g @anthropic-ai/claude-code@2.1.276\n  clodex patch');
  });

  it('says nothing when nothing has been patched', () => {
    writeSucceedingCsc();
    installFakeExtension(userHome, '.vscode', '2.1.276');

    const { code, stderr } = run('win32');

    expect(code).toBe(0);
    expect(stderr).toBe('');
  });

  it('says nothing with no extension installed, and nothing when it matches', () => {
    writeSucceedingCsc();
    writeManifest('2.1.276');
    expect(run('win32').stderr).toBe('');

    vi.restoreAllMocks();
    installFakeExtension(userHome, '.vscode', '2.1.276', { lingering: ['2.1.267'] });
    const before = snapshotTree(join(userHome, '.vscode'));
    expect(run('win32').stderr).toBe('');
    expect(snapshotTree(join(userHome, '.vscode'))).toEqual(before);
  });
});

describe('clodex install-vscode-launcher leaves out drift advice for an extension the mod covers', () => {
  function writeConfig(config: object): void {
    mkdirSync(env.CLODEX_HOME!, { recursive: true });
    writeFileSync(join(env.CLODEX_HOME!, 'config.json'), JSON.stringify(config));
  }

  it('says nothing about a 2.1.340 extension against a patched 2.1.337, at 2.1.324 exactly too', () => {
    writeSucceedingCsc();
    writeManifest('2.1.337');
    installFakeExtension(userHome, '.vscode', '2.1.340', { platform: 'win32-x64' });
    expect(run('win32')).toMatchObject({ code: 0, stderr: '' });

    vi.restoreAllMocks();
    installFakeExtension(userHome, '.vscode', '2.1.324', { platform: 'win32-x64' });
    expect(run('win32')).toMatchObject({ code: 0, stderr: '' });
  });

  it('still warns about a 2.1.323 extension', () => {
    writeSucceedingCsc();
    writeManifest('2.1.267');
    installFakeExtension(userHome, '.vscode', '2.1.323', { platform: 'win32-x64' });

    const { stderr } = run('win32');

    expect(stderr).toContain('clodex: warning: VS Code\'s Claude Code extension is 2.1.323');
    expect(stderr).toContain('  claude install 2.1.323\n  clodex patch');
  });

  const PATCH_ADVICE = /clodex patch\n|clodex patch$|claude install|npm install/m;

  it('tells you to switch the mod back on in the clodex home it was given, never to patch 2.1.340', () => {
    writeSucceedingCsc();
    writeManifest('2.1.337');
    writeConfig({ claudeMod: 'off' });
    installFakeExtension(userHome, '.vscode', '2.1.340', { platform: 'win32-x64' });

    const { stderr } = run('win32');

    expect(stderr).toContain('clodex: warning: VS Code\'s Claude Code extension is 2.1.340');
    expect(stderr).toContain(`  - remove \`"claudeMod": "off"\` from ${join(env.CLODEX_HOME!, 'config.json')}`);
    expect(stderr).not.toMatch(PATCH_ADVICE);
  });

  it('names CLODEX_CLAUDE_MOD from its environment, not the process\'s', () => {
    writeSucceedingCsc();
    writeManifest('2.1.337');
    env.CLODEX_CLAUDE_MOD = 'off';
    installFakeExtension(userHome, '.vscode', '2.1.340', { platform: 'win32-x64' });

    const { stderr } = run('win32');

    expect(stderr).toContain('VS Code\'s Claude Code extension is 2.1.340');
    expect(stderr).toContain('  - unset CLODEX_CLAUDE_MOD (it is `off` here)');
    expect(stderr).not.toMatch(PATCH_ADVICE);
  });

  it('keeps install-and-patch advice below 2.1.324 with the mod off', () => {
    writeSucceedingCsc();
    writeManifest('2.1.267');
    writeConfig({ claudeMod: 'off' });
    installFakeExtension(userHome, '.vscode', '2.1.323', { platform: 'win32-x64' });

    const { stderr } = run('win32');

    expect(stderr).toContain('  claude install 2.1.323\n  clodex patch');
    expect(stderr).not.toContain('switch the mod back on');
  });

  it('gives mixed editors their own remedies with the mod off', () => {
    writeSucceedingCsc();
    writeManifest('2.1.267');
    writeConfig({ claudeMod: 'off' });
    installFakeExtension(userHome, '.vscode', '2.1.340', { platform: 'win32-x64' });
    installFakeExtension(userHome, '.cursor', '2.1.300', { platform: 'win32-x64' });

    const { stderr } = run('win32');
    const warnings = stderr.split('clodex: warning: ').filter(Boolean);
    const vscode = warnings.find(text => text.startsWith('VS Code\'s'))!;
    const cursor = warnings.find(text => text.startsWith('Cursor\'s'))!;

    expect(vscode).toContain('switch the mod back on');
    expect(vscode).not.toMatch(PATCH_ADVICE);
    expect(cursor).toContain('  claude install 2.1.300\n  clodex patch');
  });
});
