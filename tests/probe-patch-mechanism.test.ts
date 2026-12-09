import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildFakeNativeClaude } from './bun-blob-fixture.js';
import { CLAUDE_FIXTURE } from './fixtures/claude-bundle.js';
import { BOUNDED_NODE_CHILD } from './helpers/bounded-child.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// Runs the real probe script against a fake native install, with tweakcc stood in by a fake that
// reads and writes the fixture's own blob. Returns the child's exit, stderr and parsed report.
function runProbe(binaryBytes: Buffer, extraArgs: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'clodex-probe-integration-'));
  try {
    const binary = join(dir, 'claude');
    const scratch = join(dir, 'scratch');
    const hook = join(dir, 'resolve-hook.mjs');
    const fakeTweakcc = join(dir, 'fake-tweakcc.mjs');
    const fixtureModule = pathToFileURL(join(REPO, 'tests/bun-blob-fixture.ts')).href;
    writeFileSync(binary, binaryBytes);

    writeFileSync(fakeTweakcc, `
import { readFileSync, writeFileSync } from 'node:fs';
import { parseBunBlob, rebuildFakeNativeClaude } from ${JSON.stringify(fixtureModule)};
export async function tryDetectInstallation({ path }) {
  return { path, version: 'test-version', kind: 'native' };
}
export async function readContent(installation) {
  return parseBunBlob(readFileSync(installation.path)).contents[0];
}
export async function writeContent(installation, content) {
  const binary = readFileSync(installation.path);
  writeFileSync(
    installation.path,
    rebuildFakeNativeClaude(binary, 'test-version', (index, previous) =>
      index === 0 ? content : previous),
  );
}
`);
    writeFileSync(hook, `
import { registerHooks } from 'node:module';
const fakeTweakcc = new URL('./fake-tweakcc.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'tweakcc') return { shortCircuit: true, url: fakeTweakcc };
    return nextResolve(specifier, context);
  },
});
`);

    const result = spawnSync(process.execPath, [
      '--import', hook,
      join(REPO, 'scripts/probe-patch-mechanism.mjs'),
      binary,
      '--json',
      '--scratch', scratch,
      ...extraArgs,
    ], {
      cwd: REPO,
      encoding: 'utf8',
      env: {
        ...process.env,
        TWEAKCC_CONFIG_DIR: join(dir, 'tweakcc-config'),
      },
      ...BOUNDED_NODE_CHILD,
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.stderr).not.toMatch(/\n\s+at /);
    return { status: result.status, stderr: result.stderr, report: JSON.parse(result.stdout) as Record<string, unknown> };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the full patch-mechanism probe', () => {
  it('fails a fake bundle whose compact prompt is missing one strict marker', () => {
    // Independent oracle copied from an extracted bundle: importing the production values would
    // let one bad edit change both the implementation and the integration fixture.
    const strictStart = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.';
    const source = [CLAUDE_FIXTURE, strictStart, 'x'.repeat(1_000_000)].join('\n');
    const { status, report } = runProbe(buildFakeNativeClaude('test-version', [
      { name: '/$bunfs/root/claude', contents: source },
    ]));

    expect(status).toBe(1);
    // A JavaScript build is never called AOT, however its patch sites came out.
    expect(report.aotCompiled).toBe(false);
    expect(report).toMatchObject({
      verdict: 'fail',
      compactPromptMarkers: { missing: ['end'] },
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: 'compact-prompt-markers',
          ok: false,
          detail: 'missing strict compaction prompt marker(s): end',
        }),
      ]),
    });
    const serialized = JSON.stringify(report);
    expect(serialized).toContain('Compaction-prompt drift is not a patch failure');
    expect(serialized).toContain('no patch site is broken');
    expect(serialized).toContain('Claude Code reworded its');
    expect(serialized).toContain('compaction prompt');
    expect(serialized).toContain('bundle-reader omission has the same symptom');
    expect(serialized).toContain("clodex's text-only guard from firing");
    expect(serialized).toContain('auto-compaction then fails on OpenAI models');
    expect(serialized).toContain(String.raw`long sessions die with \"Prompt is too long\"`);
    expect(serialized).toContain('src/claude-code-compact-prompt.ts');
  });
});

// AOT-compiled builds (Claude Code 2.1.339+, issue #356): every JavaScript module is empty. The
// fakes below carry the `--version` banner the probe reads an AOT build's version from — the shell
// header buildFakeNativeClaude writes holds `<version> (Claude Code)` literally, as a real AOT
// build does — and a napi module beside the JavaScript, as the real 2.1.340 table does.
describe('the probe on an AOT-compiled build', () => {
  const aotBuild = (version: string) => buildFakeNativeClaude(version, [
    { name: '/$bunfs/root/cli', contents: '' },
    { name: '/$bunfs/root/chunk-1.js', contents: '' },
    { name: '/$bunfs/root/addon.node', contents: 'native code', loader: 10 },
  ]);
  const failing = (report: Record<string, unknown>) =>
    (report.checks as { name: string; ok: boolean }[]).filter((c) => !c.ok).map((c) => c.name);

  it('reports an AOT build that is the release it was asked about as aotCompiled', () => {
    const { status, report } = runProbe(aotBuild('9.9.9'), ['--expect-version', '9.9.9']);

    expect(status).toBe(1);
    expect(report).toMatchObject({
      aotCompiled: true,
      detectedVersion: '9.9.9',
      bunModules: { total: 3, javascript: 2, javascriptBytes: 0 },
    });
    // The structural finding is the only failure, which is what lets the canary call it AOT.
    expect(failing(report)).toEqual(['javascript-present']);
    // It stops there: no patch site has anywhere to land.
    expect(report.patchSites).toBeUndefined();
  });

  it('does not call an AOT build of the wrong release AOT', () => {
    const { report } = runProbe(aotBuild('9.9.8'), ['--expect-version', '9.9.9']);

    expect(report.aotCompiled).toBe(false);
    expect(failing(report)).toEqual(['expected-version', 'javascript-present']);
  });

  it('does not call an AOT build whose version cannot be read AOT', () => {
    const { report } = runProbe(aotBuild('unversioned'), ['--expect-version', '9.9.9']);

    expect(report.aotCompiled).toBe(false);
    expect(failing(report)).toEqual(['expected-version', 'javascript-present']);
  });

  it('does not call an AOT build of the wrong executable format AOT', () => {
    // The fake is a shell script, not a Mach-O, so claiming darwin-arm64 is a format mismatch.
    const { report } = runProbe(aotBuild('9.9.9'), ['--label', 'darwin-arm64', '--expect-version', '9.9.9']);

    expect(report.aotCompiled).toBe(false);
    expect(failing(report)).toEqual(['label-matches-format', 'javascript-present']);
  });

  it('does not call a build with any JavaScript in it AOT', () => {
    const { report } = runProbe(buildFakeNativeClaude('9.9.9', [
      { name: '/$bunfs/root/cli', contents: '' },
      { name: '/$bunfs/root/chunk-1.js', contents: 'x' },
    ]), ['--expect-version', '9.9.9']);

    expect(report.aotCompiled).toBe(false);
    expect(report.bunModules).toMatchObject({ javascript: 2, javascriptBytes: 1 });
    expect(failing(report)).not.toContain('javascript-present');
  });
});
