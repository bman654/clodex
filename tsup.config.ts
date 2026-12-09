import { defineConfig } from 'tsup';
import { buildClaudeMod } from './scripts/build-claude-mod.mjs';

export default defineConfig(overrides => ({
  entry: ['src/cli.ts', 'src/claude-wrapper.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  minify: false,
  sourcemap: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
  external: [
    '@napi-rs/keyring',
    'ws',
    /^@ai-sdk\//,
    'open',
    'undici',
    'https-proxy-agent',
    'tweakcc',
  ],
  // clodex's Claude Code mod ships beside the bundles, stamped with its build id. `clean` has just
  // emptied dist/, so it is written after every build of the package — but not after a test's
  // build of one entry into a folder of its own, which this config is merged into.
  ...(overrides.outDir === undefined || overrides.outDir === 'dist'
    ? { onSuccess: async () => { buildClaudeMod(); } }
    : {}),
}));
