// AOT detection for the canary probe (scripts/probe-patch-mechanism.mjs), split out so it can be
// tested without a 300 MB binary. The canary turns an AOT build (src/bun-aot.ts) into a verdict of
// its own instead of an anchor drift to investigate, so the call has to be right in both
// directions, and never made for a binary that already failed a check saying it is not the
// artifact it was downloaded as.

import { closeSync, openSync, readSync } from 'node:fs';

// The predicate itself lives in src/, where the launch check uses it too.
export { classifyBunJavaScript } from '../src/bun-aot.ts';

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
