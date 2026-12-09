// src/bun-aot.ts — whether a Claude Code build is AOT-compiled, from its Bun module table.
//
// Claude Code 2.1.339 and later are AOT-compiled: the Bun module table still parses and still names
// JavaScript modules (the `cli` entry among them), but every one of their payloads is empty — about
// 155 modules and 0 bytes of JavaScript, against ~4,500 modules and ~77 MB before. There is nothing
// for `clodex patch` to edit, by design (issue #356). The call is made from the build's own bytes,
// never from its version number, and it tests no entry name, so Windows' `B:/~BUN/root/cli` is
// read like any other.
//
// Imports nothing, so the canary's probe scripts can load it with plain `node`.

export interface BunJavaScriptClassification {
  /** JavaScript modules in the table; null when the table or a payload could not be read. */
  javascript: number | null;
  javascriptBytes: number | null;
  /** The structural finding alone: at least one JavaScript module, and all of them empty. */
  allEmpty: boolean;
  /** The verdict, which a known artifact failure withholds so it stays a real failure. */
  aotCompiled: boolean;
}

/**
 * Classify a build from its JavaScript modules.
 *
 * @param javascriptModules every module the table marks as JavaScript, or null when the table or a
 *   payload could not be read
 * @param priorFailures checks this binary already failed — a wrong executable format for its
 *   platform, or a version other than the release it was downloaded as
 */
export function classifyBunJavaScript(
  javascriptModules: readonly { byteLength: number }[] | null,
  priorFailures: number,
): BunJavaScriptClassification {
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
