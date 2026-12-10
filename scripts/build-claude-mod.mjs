// Build clodex's Claude Code mod: copy `claude-mod/` to `dist/claude-mod/` and stamp it with a
// build id, a hash of its source files and the clodex version. The id goes into the plugin name
// (`clodex-<id>`) and into the mod's own constant; the launcher reads it back from the shipped plugin
// name and sets `CLODEX_MOD_ID` to it, so a mod from any other build stays inert in that session.
// The version goes into the mod too: it decides which build acts when the one a session's
// environment names is not loaded (a warm background process; see `register.ts`).
//
// Run by tsup after every build (tsup.config.ts), and by tests that need a built mod.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every file the mod ships, relative to its folder. Nothing else is copied. */
export const CLAUDE_MOD_FILES = [
  '.claude-plugin/plugin.json',
  'env.sh',
  'hooks/hooks.json',
  'hooks/register.ts',
  'hooks/tag.ts',
];

/** The placeholder the build replaces with the id, once in `plugin.json` and once in `register.ts`. */
export const CLAUDE_MOD_ID_PLACEHOLDER = '__CLODEX_MOD_ID__';
/** The placeholder the build replaces with the clodex version, once in `register.ts`. */
export const CLAUDE_MOD_VERSION_PLACEHOLDER = '__CLODEX_VERSION__';
const STAMPS = [
  { placeholder: CLAUDE_MOD_ID_PLACEHOLDER, files: ['.claude-plugin/plugin.json', 'hooks/register.ts'] },
  { placeholder: CLAUDE_MOD_VERSION_PLACEHOLDER, files: ['hooks/register.ts'] },
];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The version in this package's `package.json`. */
export function packageVersion() {
  return JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
}

/**
 * The id of a mod source tree for one clodex version: the first 12 hex digits of a hash over its
 * files and the version, so two releases never share an id (and a folder) with different stamps.
 */
export function claudeModBuildId(sourceDir, version = packageVersion()) {
  const hash = createHash('sha256');
  for (const file of CLAUDE_MOD_FILES) {
    hash.update(file).update('\0').update(readFileSync(join(sourceDir, file))).update('\0');
  }
  hash.update('version').update('\0').update(version).update('\0');
  return hash.digest('hex').slice(0, 12);
}

/**
 * Write the stamped mod to `outDir`, replacing whatever was there, and return its id.
 * @param {{ sourceDir?: string, outDir?: string, version?: string }} [options]
 */
export function buildClaudeMod({
  sourceDir = join(repoRoot, 'claude-mod'),
  outDir = join(repoRoot, 'dist', 'claude-mod'),
  version = packageVersion(),
} = {}) {
  const id = claudeModBuildId(sourceDir, version);
  const values = { [CLAUDE_MOD_ID_PLACEHOLDER]: id, [CLAUDE_MOD_VERSION_PLACEHOLDER]: version };
  rmSync(outDir, { recursive: true, force: true });
  for (const file of CLAUDE_MOD_FILES) {
    let text = readFileSync(join(sourceDir, file), 'utf8');
    for (const { placeholder, files } of STAMPS) {
      if (!files.includes(file)) continue;
      const parts = text.split(placeholder);
      if (parts.length !== 2) {
        throw new Error(`${file} must hold ${placeholder} exactly once`);
      }
      text = parts.join(values[placeholder]);
    }
    mkdirSync(dirname(join(outDir, file)), { recursive: true });
    writeFileSync(join(outDir, file), text);
  }
  return id;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`claude-mod ${buildClaudeMod()}`);
}
