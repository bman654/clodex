// Build clodex's Claude Code mod: copy `claude-mod/` into `dist/claude-mod/` and stamp it with a
// build id, a hash of its source files. The id goes into the plugin name (`clodex-<id>`) and into
// the mod's own constant; the launcher reads it back from the shipped plugin name and sets
// `CLODEX_MOD_ID` to it, so while that build is loaded a mod from any other build stays inert in
// that session.
//
// The id hashes the mod's files and nothing else, so a clodex release that leaves the mod alone
// keeps its id. That is what lets an organization that loads only managed mods
// (`allowManagedModsOnly`) install a copy once and keep it until the mod itself changes.
//
// `dist/claude-mod/` is a complete directory marketplace, the folder such an administrator copies:
//
//   dist/claude-mod/.claude-plugin/marketplace.json   names the marketplace `clodex`, one plugin
//   dist/claude-mod/clodex-<id>/                      the mod, which launchers materialise
//   dist/claude-mod/README.md                         the managed settings that enable it
//
// Run by tsup after every build (tsup.config.ts), and by tests that need a built mod.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every file the mod ships, relative to its plugin folder. Nothing else is copied. */
export const CLAUDE_MOD_FILES = [
  '.claude-plugin/plugin.json',
  'env.sh',
  'hooks/hooks.json',
  'hooks/register.ts',
  'hooks/tag.ts',
];

/** The placeholder the build replaces with the id, once in `plugin.json` and once in `register.ts`. */
export const CLAUDE_MOD_ID_PLACEHOLDER = '__CLODEX_MOD_ID__';
const STAMPED_FILES = ['.claude-plugin/plugin.json', 'hooks/register.ts'];

/** The marketplace `dist/claude-mod/` declares; managed settings enable `clodex-<id>@clodex`. */
export const CLAUDE_MOD_MARKETPLACE = 'clodex';
/** The marketplace manifest, relative to `dist/claude-mod/`. */
export const CLAUDE_MOD_MARKETPLACE_MANIFEST = '.claude-plugin/marketplace.json';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The plugin name, and the folder under `dist/claude-mod/`, of the build with this id. */
export function claudeModPluginName(id) {
  return `clodex-${id}`;
}

/**
 * The id of a mod source tree: the first 12 hex digits of a hash over its files. Two trees share an
 * id only when every file is the same, so the stamped copies are the same too.
 */
export function claudeModBuildId(sourceDir) {
  const hash = createHash('sha256');
  for (const file of CLAUDE_MOD_FILES) {
    hash.update(file).update('\0').update(readFileSync(join(sourceDir, file))).update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

function marketplaceManifest(id) {
  const plugin = claudeModPluginName(id);
  return `${JSON.stringify({
    name: CLAUDE_MOD_MARKETPLACE,
    owner: { name: 'clodex' },
    description: 'clodex\'s Claude Code mod, for organizations that allow only managed mods',
    plugins: [{
      name: plugin,
      source: `./${plugin}`,
      description: 'Run Claude Code agents on the models a clodex gateway serves',
    }],
  }, null, 2)}\n`;
}

function readme(id) {
  const plugin = claudeModPluginName(id);
  return `# clodex's Claude Code mod (build ${id})

\`clodex claude\` and \`clodex-claude\` load this mod into the Claude Code sessions they launch (on
Claude Code 2.1.324 and later). If your organization's managed settings turn on
\`allowManagedModsOnly\`, Claude Code leaves it out, and agents cannot use clodex models. To allow it,
an administrator installs this folder as a managed marketplace:

1. Copy this whole folder somewhere only administrators can change it.
2. Add these managed settings, with \`path\` set to where you copied it, to the same managed
   settings that turn on \`allowManagedModsOnly\`. Claude Code uses only the highest managed source
   that has settings (server-managed settings, then MDM, then the managed settings folder), unless
   that source sets \`"managedSourcesBehavior": "merge"\`; an entry in a lower source has no effect.
   Where the managed settings folder is that source, a drop-in such as
   \`managed-settings.d/50-clodex.json\` works:

\`\`\`json
{
  "extraKnownMarketplaces": {
    "${CLAUDE_MOD_MARKETPLACE}": {
      "source": { "source": "directory", "path": "/path/to/this/folder" },
      "autoUpdate": false
    }
  },
  "enabledPlugins": { "${plugin}@${CLAUDE_MOD_MARKETPLACE}": true }
}
\`\`\`

The build id changes only when the mod itself changes, not with every clodex release. When users
move to a clodex whose mod is a different build, its launches warn (\`clodex-claude\` for an editor
or SDK chat, or when its errors go to a terminal) and agents refused for that reason say so: copy
that clodex's folder and change the \`enabledPlugins\` entry to the new name.
`;
}

/**
 * Write the stamped mod, as a directory marketplace, to `outDir`, replacing whatever was there, and
 * return its id. The plugin itself goes to `outDir/clodex-<id>/`.
 * @param {{ sourceDir?: string, outDir?: string }} [options]
 */
export function buildClaudeMod({
  sourceDir = join(repoRoot, 'claude-mod'),
  outDir = join(repoRoot, 'dist', 'claude-mod'),
} = {}) {
  const id = claudeModBuildId(sourceDir);
  const pluginDir = join(outDir, claudeModPluginName(id));
  rmSync(outDir, { recursive: true, force: true });
  for (const file of CLAUDE_MOD_FILES) {
    let text = readFileSync(join(sourceDir, file), 'utf8');
    if (STAMPED_FILES.includes(file)) {
      const parts = text.split(CLAUDE_MOD_ID_PLACEHOLDER);
      if (parts.length !== 2) {
        throw new Error(`${file} must hold ${CLAUDE_MOD_ID_PLACEHOLDER} exactly once`);
      }
      text = parts.join(id);
    }
    mkdirSync(dirname(join(pluginDir, file)), { recursive: true });
    writeFileSync(join(pluginDir, file), text);
  }
  mkdirSync(dirname(join(outDir, CLAUDE_MOD_MARKETPLACE_MANIFEST)), { recursive: true });
  writeFileSync(join(outDir, CLAUDE_MOD_MARKETPLACE_MANIFEST), marketplaceManifest(id));
  writeFileSync(join(outDir, 'README.md'), readme(id));
  return id;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`claude-mod ${buildClaudeMod()}`);
}
