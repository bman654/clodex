// The AOT verdict the canary probe reaches from a build's Bun module table (scripts/probe-aot.mjs).
// An AOT-compiled Claude Code build (2.1.339+, issue #356) has no JavaScript to patch, and the
// canary records such a release without paging anyone, so the call has to be right both ways:
// a false positive would hide a broken release, a false negative would page for #356 every hour.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyBunJavaScript,
  findClaudeCodeVersionBanners,
  versionBannersIn,
} from '../scripts/probe-aot.mjs';

const modules = (...sizes: number[]) => sizes.map((byteLength) => ({ byteLength }));

describe('classifyBunJavaScript', () => {
  it('calls a build whose JavaScript modules are all empty AOT', () => {
    expect(classifyBunJavaScript(modules(0, 0, 0, 0, 0, 0), 0)).toEqual({
      javascript: 6, javascriptBytes: 0, allEmpty: true, aotCompiled: true,
    });
  });

  it('does not call a build with any JavaScript in it AOT', () => {
    expect(classifyBunJavaScript(modules(0, 0, 1), 0)).toMatchObject({
      javascriptBytes: 1, allEmpty: false, aotCompiled: false,
    });
    expect(classifyBunJavaScript(modules(73_072_617), 0).aotCompiled).toBe(false);
  });

  it('does not call a build with no JavaScript modules at all AOT', () => {
    // Nothing to judge: the module table names no JavaScript, which is not the AOT shape.
    expect(classifyBunJavaScript([], 0)).toEqual({
      javascript: 0, javascriptBytes: 0, allEmpty: false, aotCompiled: false,
    });
  });

  it('does not call a build whose modules could not be read AOT', () => {
    expect(classifyBunJavaScript(null, 0)).toEqual({
      javascript: null, javascriptBytes: null, allEmpty: false, aotCompiled: false,
    });
  });

  it('withholds the AOT verdict from a binary that already failed an artifact check', () => {
    // A format mismatch or the wrong release: the shape is still reported, the verdict is not.
    expect(classifyBunJavaScript(modules(0, 0), 1)).toEqual({
      javascript: 2, javascriptBytes: 0, allEmpty: true, aotCompiled: false,
    });
  });
});

describe('the --version banner an AOT build is identified by', () => {
  it('finds each distinct version a banner names', () => {
    expect(versionBannersIn('x2.1.340 (Claude Code)Commit: 4272b')).toEqual(['2.1.340']);
    expect(versionBannersIn('2.1.340 (Claude Code) 2.1.340 (Claude Code) 2.1.4-beta.1 (Claude Code)'))
      .toEqual(['2.1.340', '2.1.4-beta.1']);
    expect(versionBannersIn('Update available: 2.1.340 claude-cli/2.1.340')).toEqual([]);
  });

  it('finds a banner that straddles two read chunks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-probe-aot-'));
    try {
      const file = join(dir, 'claude');
      const banner = '2.1.340 (Claude Code)';
      const chunk = 16 * 1024 * 1024;
      const bytes = Buffer.alloc(chunk + 64, 0);
      bytes.write(banner, chunk - 10, 'latin1');
      writeFileSync(file, bytes);
      expect(findClaudeCodeVersionBanners(file)).toEqual(['2.1.340']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
