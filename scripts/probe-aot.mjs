// AOT detection for the canary probe (scripts/probe-patch-mechanism.mjs), split out so it can be
// tested without a 300 MB binary.
//
// Claude Code 2.1.339 and later are AOT-compiled: the Bun module table still parses and still names
// JavaScript modules (the `cli` entry among them), but every one of their payloads is empty — about
// 155 modules and 0 bytes of JavaScript, against ~4,500 modules and ~77 MB before. There is no
// bundle for any patch site to land in, by design (issue #356). The canary turns that into a verdict
// of its own instead of an anchor drift to investigate, so the call has to be right in both
// directions: read from the build's own bytes, never from its version number, and never made for a
// binary that already failed a check saying it is not the artifact it was downloaded as.

import { closeSync, openSync, readSync } from 'node:fs';

/**
 * Classify a build from its JavaScript modules.
 *
 * @param {{ byteLength: number }[] | null} javascriptModules every module the table marks as
 *   JavaScript, or null when the table or a payload could not be read
 * @param {number} priorFailures checks this binary already failed — a wrong executable format for
 *   its platform, or a version other than the release it was downloaded as
 * @returns {{ javascript: number | null, javascriptBytes: number | null, allEmpty: boolean,
 *   aotCompiled: boolean }} `allEmpty` is the structural finding alone; `aotCompiled` is the verdict,
 *   which a known artifact failure withholds so it stays a real failure.
 */
export function classifyBunJavaScript(javascriptModules, priorFailures) {
  if (!Array.isArray(javascriptModules)) {
    return { javascript: null, javascriptBytes: null, allEmpty: false, aotCompiled: false };
  }
  const javascriptBytes = javascriptModules.reduce((sum, m) => sum + m.byteLength, 0);
  const allEmpty = javascriptModules.length > 0 && javascriptBytes === 0;
  return {
    javascript: javascriptModules.length,
    javascriptBytes,
    allEmpty,
    aotCompiled: allEmpty && priorFailures === 0,
  };
}

// The `--version` banner. In a JavaScript build it is assembled at runtime, so the literal never
// appears; an AOT build carries it whole (2.1.340: exactly one `2.1.340 (Claude Code)`). tweakcc
// reads the version from the bundle, which an AOT build does not have, so this is the only way the
// probe can confirm such a binary is the release it was asked about without executing it.
const VERSION_BANNER = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?) \(Claude Code\)/g;
const CHUNK = 16 * 1024 * 1024;
const OVERLAP = 128; // longer than any banner, so one split across two chunks is still seen whole

/** Every distinct version a buffer's `--version` banners name, sorted. */
export function versionBannersIn(text) {
  return [...new Set([...text.matchAll(VERSION_BANNER)].map((m) => m[1]))].sort();
}

/** The same, streamed over a whole file in fixed-size chunks. */
export function findClaudeCodeVersionBanners(file) {
  const found = new Set();
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(CHUNK + OVERLAP);
    let carried = 0;
    let position = 0;
    for (;;) {
      const read = readSync(fd, buffer, carried, CHUNK, position);
      if (read === 0) break;
      position += read;
      const end = carried + read;
      for (const v of versionBannersIn(buffer.toString('latin1', 0, end))) found.add(v);
      carried = Math.min(OVERLAP, end);
      buffer.copy(buffer, 0, end - carried, end);
    }
  } finally {
    closeSync(fd);
  }
  return [...found].sort();
}
