// Recompute the build id of a shipped (stamped) clodex mod: put the placeholders back at the sites
// the build stamped, then hash the result as the build does. A mod whose files were changed after
// it was stamped no longer hashes to the id in its name.
//
// usage: node mod-build-id.mjs <shipped-mod-dir> <clodex-version>
// Prints the recomputed id; exits 1 when a file or a stamped site is missing, or when the folder holds
// a file the build does not ship (launchers publish every file in it).

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLAUDE_MOD_FILES,
  CLAUDE_MOD_ID_PLACEHOLDER,
  CLAUDE_MOD_VERSION_PLACEHOLDER,
  claudeModBuildId,
} from '../build-claude-mod.mjs';

const [shipped, version] = process.argv.slice(2);

// Each stamped site as the source writes it, and the shape the build turned it into.
const SITES = {
  '.claude-plugin/plugin.json': [
    { from: /"name": "clodex-[0-9a-f]{12}"/, to: `"name": "clodex-${CLAUDE_MOD_ID_PLACEHOLDER}"` },
  ],
  'hooks/register.ts': [
    { from: /^const OWN_ID = '[0-9a-f]{12}';$/m, to: `const OWN_ID = '${CLAUDE_MOD_ID_PLACEHOLDER}';` },
    { from: /^const OWN_VERSION = '[^']*';$/m, to: `const OWN_VERSION = '${CLAUDE_MOD_VERSION_PLACEHOLDER}';` },
  ],
};

function listFiles(root, relative = '') {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    return entry.isDirectory() ? listFiles(root, path) : [path];
  });
}

const source = mkdtempSync(join(tmpdir(), 'clodex-mod-unstamped-'));
try {
  const extra = listFiles(shipped).filter(file => !CLAUDE_MOD_FILES.includes(file));
  if (extra.length > 0) throw new Error(`files the build does not ship: ${extra.join(', ')}`);
  for (const file of CLAUDE_MOD_FILES) {
    let text = readFileSync(join(shipped, file), 'utf8');
    for (const { from, to } of SITES[file] ?? []) {
      if (!from.test(text)) throw new Error(`${file}: no stamped site matching ${from}`);
      text = text.replace(from, to);
    }
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), text);
  }
  console.log(claudeModBuildId(source, version));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(source, { recursive: true, force: true });
}
