import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_DIR_NAME = 'clodex';

interface HomeEnv {
  HOME?: string;
  CLODEX_HOME?: string;
  USERPROFILE?: string;
  CLAUDE_CONFIG_DIR?: string;
}

function userHome(env: HomeEnv = process.env): string {
  return env.HOME ?? env.USERPROFILE ?? homedir();
}

/**
 * Claude Code's own config folder, as Claude Code resolves it (`rt`, 2.1.337): `CLAUDE_CONFIG_DIR`
 * as given, else `~/.claude`. An empty `CLAUDE_CONFIG_DIR` counts as unset, as it does for Claude
 * Code 2.1.341. clodex only reads it.
 */
export function getClaudeConfigDir(env: HomeEnv = process.env): string {
  return (env.CLAUDE_CONFIG_DIR || join(userHome(env), '.claude')).normalize('NFC');
}

export function resolveAppHomeOverride(env: HomeEnv = process.env): string | undefined {
  const override = env.CLODEX_HOME;
  return override?.trim() || undefined;
}

export function getAppHome(env: HomeEnv = process.env): string {
  const override = resolveAppHomeOverride(env);
  if (override) return override;
  return join(userHome(env), `.${APP_DIR_NAME}`);
}

export function getConfigPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'config.json');
}

export function getWebToolsPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'web-tools.json');
}

export function getLocalPatchesPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'local-patches.mjs');
}

export function getProvidersPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'providers.json');
}

export function getCredentialCleanupPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'credential-cleanup.json');
}

export function getLogsPath(env: HomeEnv = process.env): string {
  return join(getAppHome(env), 'logs');
}
