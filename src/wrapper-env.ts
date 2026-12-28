// src/wrapper-env.ts
//
// Pure env computation for the `clodex-claude` wrapper bin. Given the process
// env and a live `clodex server` runtime state (or null), returns the env to
// launch the Claude Code binary with. Kept dependency-free so the wrapper
// stays tiny and fast — it runs for every Claude-Code-spawned agent process.

import type { ServerRuntimeState } from './server-runtime.js';
import {
  networkEnvBaseline,
  PROXY_ENV_VARS,
  recordNetworkEnvMutation,
} from './network-env.js';

export const REQUIRE_SERVER_ENV = 'CLODEX_REQUIRE_SERVER';

/**
 * Whether the wrapper's spawn fallback needs a shell for `target` on `platform`.
 *
 * Only Windows, and only for `.cmd`/`.bat` launcher scripts: Node refuses to spawn those without
 * a shell (the `spawn EINVAL` class), and cmd.exe is their interpreter. A native executable — the
 * `claude.exe` the VS Code extension hands the wrapper, or the npm package's own `bin/claude.exe` —
 * must be spawned directly, because a shell hop through cmd.exe rewrites the arguments Claude Code
 * is given (`%VAR%` expansion, quote and metacharacter handling), and the extension passes JSON,
 * quoted and empty arguments that have to arrive untouched.
 *
 * This is the fallback only: the wrapper first follows npm's own `.cmd` launcher for a native bin
 * to the `.exe` it starts (`planClaudeSpawn`, src/claude-spawn.ts) and spawns that directly. The
 * shell is used for any other `.cmd`/`.bat` — a hand-written launcher, or npm's legacy `cli.js`
 * shape.
 * npm's `.ps1` and extensionless shims get no shell and fail at spawn, since Node can start
 * neither on Windows; clodex's own Windows discovery selects the `.cmd`.
 */
export function wrapperSpawnShell(platform: NodeJS.Platform, target: string): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(target);
}

export function removeAnthropicProxyBypass(env: NodeJS.ProcessEnv): void {
  const noProxyValues = [env['NO_PROXY'], env['no_proxy']]
    .filter((value): value is string => value !== undefined);
  if (noProxyValues.length === 0) return;

  const filtered = [...new Set(noProxyValues
    .flatMap(value => value.split(','))
    .map(value => value.trim())
    .filter(Boolean)
    .filter(value => {
      const entry = value.toLowerCase().replace(/^https?:\/\//, '');
      const host = entry.replace(/:\d+$/, '');
      if (host === '*') return false;
      const suffix = host.startsWith('*.') ? host.slice(1) : host;
      const bypassesAnthropic = suffix.startsWith('.')
        ? 'api.anthropic.com'.endsWith(suffix)
        : 'api.anthropic.com' === suffix || 'api.anthropic.com'.endsWith(`.${suffix}`);
      return !bypassesAnthropic;
    }))]
    .join(',');
  if (filtered) {
    env['NO_PROXY'] = filtered;
    env['no_proxy'] = filtered;
  } else {
    delete env['NO_PROXY'];
    delete env['no_proxy'];
  }
}

/**
 * Claude Code sends its gateway hint headers — `x-claude-code-compaction` among them, which tells
 * clodex's gateway to send a compaction request with tool calls disabled — to Anthropic's own
 * address by default, but to a custom base URL only with this variable set to `1`. A child pointed
 * at a clodex endpoint gateway gets it unless the variable is already set: the headers then go only
 * to that local gateway, which sends none of them on to a provider. A proxy-mode child gets
 * nothing: its base URL is Anthropic's own, so the headers are already on. A `0` in a Claude Code
 * settings file still wins over this; compaction then falls back to recognising the prompt text.
 */
export const GATEWAY_HINT_HEADERS_ENV = 'CLAUDE_CODE_GATEWAY_HINT_HEADERS';

/**
 * Set beside `GATEWAY_HINT_HEADERS_ENV`, to the value clodex gave it, only when clodex set it. Like
 * the network contract (`network-env.ts`), it lets a later clodex launch in the same process tree
 * tell its own value from the user's: every launch first undoes a value clodex set
 * (`releaseGatewayHintHeaders`), so a launch toward anything but a clodex gateway — proxy mode, a
 * direct third-party base URL — does not pass the opt-in on, and a user's own value, `0` included,
 * is never touched.
 */
export const GATEWAY_HINT_HEADERS_OWNER_ENV = 'CLAUDE_CODE_CLODEX_GATEWAY_HINT_HEADERS';

/**
 * Remove an inherited `GATEWAY_HINT_HEADERS_ENV` that a clodex launch set, compare-before-revert:
 * a value changed since (by the user, or a settings layer) stays. Always drops the marker.
 */
export function releaseGatewayHintHeaders(env: NodeJS.ProcessEnv): void {
  const owned = env[GATEWAY_HINT_HEADERS_OWNER_ENV];
  delete env[GATEWAY_HINT_HEADERS_OWNER_ENV];
  if (owned !== undefined && env[GATEWAY_HINT_HEADERS_ENV] === owned) delete env[GATEWAY_HINT_HEADERS_ENV];
}

/**
 * For a child pointed at a clodex gateway: turn the hint headers on, and mark the value clodex's,
 * unless the variable is set already. Call after `releaseGatewayHintHeaders`, so what is left is
 * the user's own.
 */
export function claimGatewayHintHeaders(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  if (env[GATEWAY_HINT_HEADERS_ENV] !== undefined) return;
  // Windows environment names are case-insensitive, and when a spawn env holds two spellings Node
  // keeps the one that sorts first, so an uppercase `1` here would beat a user's lowercase `0`.
  if (platform === 'win32') {
    const upper = GATEWAY_HINT_HEADERS_ENV.toUpperCase();
    if (Object.keys(env).some(name => name.toUpperCase() === upper && env[name] !== undefined)) return;
  }
  env[GATEWAY_HINT_HEADERS_ENV] = '1';
  env[GATEWAY_HINT_HEADERS_OWNER_ENV] = '1';
}

/**
 * Any non-empty key satisfies the local endpoint gateway (`isAuthorized`
 * accepts everything when no server password is set, i.e. local listen mode).
 */
export const LOCAL_GATEWAY_API_KEY = 'clodex-local';

export function wrapperRequiresServer(env: NodeJS.ProcessEnv): boolean {
  return env[REQUIRE_SERVER_ENV] === '1';
}

/** The extension's top-level host shape, shared with missing-path handling. */
export function wrapperIsTopLevelVsCodeHost(env: NodeJS.ProcessEnv): boolean {
  return env['CLAUDE_CODE_ENTRYPOINT'] === 'claude-vscode'
    && !env['CLAUDE_CODE_CHILD_SESSION']
    && !env['CLAUDECODE'];
}

/**
 * Whether this wrapper spawn may select the manifest's verified patched install.
 *
 * Every supported platform is eligible. Windows was held back until the `windows-launcher` CI job
 * could prove the selector's file-identity checks on NTFS and drive the substitution end to end
 * through the native launcher (`tests/wrapper-substitution.windows.test.ts`); what differs there
 * now lives in `wrapper-target.ts` (`requireWrapperExecutable`), not in this gate.
 */
export function wrapperSubstitutionEligible(
  env: NodeJS.ProcessEnv,
  state: ServerRuntimeState | null,
): boolean {
  return wrapperIsTopLevelVsCodeHost(env)
    && state?.mode === 'proxy';
}

/** Main chat is the persistent SDK stream-json spawn; programmatic queries are not. */
export function wrapperInvocationIsChat(args: readonly string[]): boolean {
  const streamJson = args.some((arg, index) =>
    arg === 'stream-json'
      && (args[index - 1] === '--output-format' || args[index - 1] === '--input-format'));
  return streamJson && !args.includes('--no-session-persistence');
}

export function computeWrapperEnv(
  baseEnv: NodeJS.ProcessEnv,
  state: ServerRuntimeState | null,
): NodeJS.ProcessEnv {
  // No live server: launch claude untouched — a down server must never break launching claude —
  // except that an opt-in an outer clodex launch set for its own gateway is withdrawn, because
  // this child may be pointed anywhere.
  if (!state) {
    const untouched = { ...baseEnv };
    releaseGatewayHintHeaders(untouched);
    return untouched;
  }

  const baseline = networkEnvBaseline(baseEnv);
  const env: NodeJS.ProcessEnv = { ...baseline };

  if (state.mode === 'proxy') {
    // Selective MITM: claude keeps its own Anthropic credentials; the proxy
    // routes clodex:/alias models to OpenAI and passes everything else through.
    const proxyUrl = `http://127.0.0.1:${state.port}`;
    delete env['ANTHROPIC_BASE_URL'];
    for (const name of PROXY_ENV_VARS) env[name] = proxyUrl;
    if (state.caPath) env['NODE_EXTRA_CA_CERTS'] = state.caPath;
    if (state.webFetch) env['CLAUDE_CODE_WEB_FETCH_AGENT'] = '0';
    removeAnthropicProxyBypass(env);
    releaseGatewayHintHeaders(env);
    recordNetworkEnvMutation(baseline, env);
    return env;
  }

  // Endpoint gateway: all traffic goes to the local Anthropic-format gateway.
  for (const name of PROXY_ENV_VARS) delete env[name];
  env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${state.port}/anthropic`;
  env['ANTHROPIC_API_KEY'] = LOCAL_GATEWAY_API_KEY;
  releaseGatewayHintHeaders(env);
  claimGatewayHintHeaders(env);
  recordNetworkEnvMutation(baseline, env);
  return env;
}
