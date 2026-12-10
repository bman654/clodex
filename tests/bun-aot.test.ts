// Whether a Claude Code binary is AOT-compiled (2.1.339+, issue #356), judged from its own Bun
// module table: the launch-time check in src/ and the canary probe must reach the same verdict,
// and the probe script must still load with plain `node`.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyBunJavaScript } from '../src/bun-aot.js';
import { classifyBunJavaScript as probeClassify } from '../scripts/probe-aot.mjs';
import { isAotCompiledClaudeBinary } from '../src/patcher.js';
import { buildFakeNativeClaude, type BunModuleFixture } from './bun-blob-fixture.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modules = (...sizes: number[]) => sizes.map(byteLength => ({ byteLength }));

const CASES: [readonly { byteLength: number }[] | null, number][] = [
  [modules(0, 0, 0), 0],
  [modules(0, 0, 0), 1],
  [modules(0, 5, 0), 0],
  [modules(73_072_617), 0],
  [[], 0],
  [null, 0],
];

describe('classifyBunJavaScript', () => {
  it.each(CASES)('gives the canary probe\'s answer for %j with %i prior failures', (input, priorFailures) => {
    expect(classifyBunJavaScript(input, priorFailures)).toEqual(probeClassify(input, priorFailures));
  });

  it('calls an all-empty table AOT only when no artifact check failed', () => {
    expect(classifyBunJavaScript(modules(0, 0), 0).aotCompiled).toBe(true);
    expect(classifyBunJavaScript(modules(0, 0), 1)).toMatchObject({ allEmpty: true, aotCompiled: false });
  });
});

describe('isAotCompiledClaudeBinary', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'clodex-bun-aot-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function binary(fixture: BunModuleFixture[]): string {
    const path = join(dir, 'claude');
    writeFileSync(path, buildFakeNativeClaude('2.1.340', fixture));
    return path;
  }

  const assets: BunModuleFixture[] = [
    { name: '/$bunfs/root/mermaid.min.js', contents: 'vendored()', loader: 5 },
    { name: '/$bunfs/root/addon.node', contents: 'ELF', loader: 10 },
  ];

  it('is true when every JavaScript module is empty', () => {
    expect(isAotCompiledClaudeBinary(binary([
      { name: '/$bunfs/root/cli', contents: '' },
      { name: '/$bunfs/root/chunk-a.js', contents: '' },
      // Non-JavaScript payloads are not part of the judgement.
      ...assets,
    ]))).toBe(true);
  });

  it('is true for a Windows table whose entry is B:/~BUN/root/cli', () => {
    expect(isAotCompiledClaudeBinary(binary([
      { name: 'B:/~BUN/root/cli', contents: '' },
      { name: 'B:/~BUN/root/chunk-a.js', contents: '' },
    ]))).toBe(true);
  });

  it('is false when any JavaScript module has a payload', () => {
    expect(isAotCompiledClaudeBinary(binary([
      { name: '/$bunfs/root/cli', contents: '' },
      { name: '/$bunfs/root/chunk-a.js', contents: 'console.log(1)' },
      { name: '/$bunfs/root/chunk-b.js', contents: '' },
    ]))).toBe(false);
  });

  it('is false for a table with no JavaScript modules at all', () => {
    expect(isAotCompiledClaudeBinary(binary(assets))).toBe(false);
  });

  it('is false for a file that is missing, unreadable or not a Bun build', () => {
    expect(isAotCompiledClaudeBinary(join(dir, 'missing'))).toBe(false);
    expect(isAotCompiledClaudeBinary(dir)).toBe(false);
    const script = join(dir, 'claude.sh');
    writeFileSync(script, '#!/bin/sh\necho "2.1.340 (Claude Code)"\n');
    expect(isAotCompiledClaudeBinary(script)).toBe(false);
  });
});

describe('scripts/probe-aot.mjs', () => {
  it('still loads with plain node and returns the classification', () => {
    const output = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      "const m = await import('./scripts/probe-aot.mjs');"
        + 'console.log(JSON.stringify([m.classifyBunJavaScript([{ byteLength: 0 }], 0), m.classifyBunJavaScript(null, 0)]));',
    ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(JSON.parse(output)).toEqual([
      { javascript: 1, javascriptBytes: 0, allEmpty: true, aotCompiled: true },
      { javascript: null, javascriptBytes: null, allEmpty: false, aotCompiled: false },
    ]);
  });
});
