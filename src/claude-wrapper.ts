// src/claude-wrapper.ts — the `clodex-claude` bin.
//
// A tiny, fast exec-style wrapper around the Claude Code binary that injects
// bridge env for a running standalone `clodex server` (discovered via
// ~/.clodex/server-runtime.json). Two invocation shapes:
//
//   1. CLAUDE_CODE_PROCESS_WRAPPER contract: Claude Code invokes
//      `clodex-claude <claude-binary-path> <args...>` for every process it
//      spawns (agents view sessions, background agents). First arg is the
//      claude binary to exec.
//   2. Direct terminal use: `clodex-claude [args...]` — the claude binary is
//      discovered the same way `clodex claude` discovers it
//      (CLODEX_CLAUDE_PATH override, config override, PATH, fallbacks).
//
// With a live proxy-mode server: HTTPS_PROXY/HTTP_PROXY + NODE_EXTRA_CA_CERTS
// point at it and ANTHROPIC_BASE_URL is removed (claude keeps its own
// Anthropic auth — this is the recommended mode). With a live endpoint-mode
// server: ANTHROPIC_BASE_URL points at the gateway. With no live server the
// env is passed through untouched, so claude always launches.
//
// The wrapper REPLACES its own process image with claude (execve) rather than
// parenting it — see execIntoClaude below for why that distinction matters.
//
// This file must stay a thin shell over pure helpers (wrapper-env.ts,
// server-runtime.ts) with minimal imports — it runs for every spawned agent.

import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { isAbsolute } from 'node:path';
import { OAUTH_ACCOUNT_ENV } from './oauth-account-selection.js';
import { findClaudeBinary } from './claude-binary.js';
import { forwardsInterruptToChild, planClaudeSpawn } from './claude-spawn.js';
import { waitForTcpListenerCandidate } from './listener-ready.js';
import {
  emitParentNotice,
  installParentNoticeSink,
  writeParentNoticeLinesSync,
} from './parent-notice.js';
import {
  orderWrapperServerCandidates,
  readLiveServerRuntimeStates,
  type ServerRuntimeState,
} from './server-runtime.js';
import {
  computeWrapperEnv,
  wrapperInvocationIsChat,
  wrapperIsTopLevelVsCodeHost,
  wrapperRequiresServer,
  wrapperSpawnShell,
  wrapperSubstitutionEligible,
} from './wrapper-env.js';
import {
  finalizeWrapperTarget,
  prepareWrapperTarget,
  withFallbackAdvice,
  type WrapperTargetDecision,
} from './wrapper-target.js';
import {
  MOD_SETUP_FAILED_NOTICE,
  SERVER_PREDATES_MOD_NOTICE,
  wrapperClaudeModLaunch,
  wrapperFallbackAdvice,
  type WrapperLaunch,
} from './wrapper-claude-mod.js';
import { modReplacesPatchedCopy } from './wrapper-substitution-gate.js';
import { exitAfterDrain } from './process-exit.js';

const isWindows = process.platform === 'win32';
const WRAPPER_SERVER_READY_TIMEOUT_MS = 500;

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!isWindows) accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Emit one normalized notice synchronously before exec takes ownership of stderr. */
function emitPreExecNotice(message: string): void {
  const lines: string[] = [];
  const release = installParentNoticeSink(line => lines.push(line));
  try {
    emitParentNotice(message);
  } finally {
    release();
  }
  writeParentNoticeLinesSync(lines);
}

function activeProviderCredentialOverride(env: NodeJS.ProcessEnv): string | null {
  const variablePattern = isWindows
    ? /^CLODEX_KEY_[A-Z0-9_]+$/i
    : /^CLODEX_KEY_[A-Z0-9_]+$/;
  return Object.keys(env)
    .sort()
    .find(name => variablePattern.test(name) && Boolean(env[name]?.trim()))
    ?? null;
}

/**
 * Replace this process with claude instead of parenting it. Returns when exec
 * is unavailable or declined, leaving the caller to spawn a child instead.
 *
 * Claude Code starts each background pty host with `detached: true` so the
 * process it spawns leads its own process group, then delivers terminal
 * resizes to that group with `process.kill(-process.pid, 'SIGWINCH')`. A
 * wrapper that spawns claude as a child takes the group-leader role for
 * itself: claude's pid no longer matches its group id, the signal fails with
 * ESRCH inside Claude Code's silent `catch {}`, and every background session
 * stays frozen at the startup size it was given on the command line (200x50)
 * however the terminal is later resized. Interactive sessions hid the bug
 * because there the kernel delivers SIGWINCH through the controlling terminal.
 *
 * Replacing the process image keeps the pid, process group, and inherited fds
 * exactly as Claude Code handed them out, so it cannot tell this wrapper apart
 * from launching claude directly. That also makes the signal forwarding and
 * exit-code mapping below unnecessary on this path.
 *
 * `process.execve` is POSIX-only and landed in Node 22.15. Windows and the
 * older 22.x releases still permitted by `engines.node` fall back to spawning,
 * which behaves correctly apart from background pty resizes.
 *
 * A failed exec cannot fall back to spawning: on syscall failure `execve`
 * aborts with a native crash dump (exit 134) rather than throwing. So re-check
 * the binary immediately before the call — `main` has awaited up to 500ms of
 * server probing since it first looked, and Claude Code replaces its own
 * binary when it self-updates — and let a vanished or unreadable file take the
 * spawn path, which still reports it as a one-line error and exit 127. Only
 * argument and platform validation, which run before the syscall, are
 * catchable; claude has not been launched when they throw.
 */
function execIntoClaude(file: string, args: string[], env: NodeJS.ProcessEnv): void {
  if (isWindows || typeof process.execve !== 'function') return;
  if (!isExecutableFile(file)) return;

  try {
    process.execve(file, [file, ...args], env);
  } catch {
    // Rejected before the syscall — leave claude to the spawn path below.
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const checkOnly = argv[0] === '--check';

  let claudePath: string | null = null;
  let claudeArgs: string[] = [];
  let handedInClaudePath: string | null = null;
  const firstArgIsExecutable = Boolean(argv[0] && isExecutableFile(argv[0]));
  const vscodeExplicitPath = wrapperIsTopLevelVsCodeHost(process.env)
    && Boolean(argv[0] && isAbsolute(argv[0]));
  if (checkOnly) {
    // Readiness checks validate discovery and TCP state without launching Claude.
  } else if (argv[0] && (firstArgIsExecutable || vscodeExplicitPath)) {
    // CLAUDE_CODE_PROCESS_WRAPPER shape: first arg is the claude binary path.
    // VS Code's path stays authoritative even if an update removed it before
    // this stat; silently discovering another install would run the wrong file.
    claudePath = argv[0];
    handedInClaudePath = firstArgIsExecutable ? argv[0] : null;
    claudeArgs = argv.slice(1);
  } else {
    claudePath = findClaudeBinary();
    claudeArgs = argv;
  }

  if (!checkOnly && !claudePath) {
    process.stderr.write('clodex-claude: could not find the claude binary (set CLODEX_CLAUDE_PATH)\n');
    exitWrapper(127);
    return;
  }

  // Selection policy (see orderWrapperServerCandidates): proxy-mode servers
  // are preferred over endpoint-mode ones — bridging keeps Claude Code's own
  // Anthropic auth — with newest startedAt breaking ties within a mode. A fast
  // probe round covers every candidate so an unreachable preferred record
  // cannot delay a reachable fallback. Timed-out probes retry under one shared
  // deadline; definitive connection errors fail immediately.
  const candidates = orderWrapperServerCandidates(readLiveServerRuntimeStates());
  const state: ServerRuntimeState | null = await waitForTcpListenerCandidate(
    '127.0.0.1',
    candidates,
    WRAPPER_SERVER_READY_TIMEOUT_MS,
    { retryFailure: result => result === 'timeout' },
  );
  if (checkOnly) {
    exitWrapper(state ? 0 : 1);
    return;
  }
  if (!state && wrapperRequiresServer(process.env)) {
    process.stderr.write('clodex-claude: no live clodex server is available\n');
    exitWrapper(1);
    return;
  }
  if (state && process.env[OAUTH_ACCOUNT_ENV]?.trim()) {
    process.stderr.write(
      `clodex-claude: warning: ${OAUTH_ACCOUNT_ENV} is ignored by an already-running standalone server; `
      + 'restart that server with the override and then launch without the variable, '
      + 'or use clodex claude --proxy\n',
    );
  }
  const providerCredentialOverride = state
    ? activeProviderCredentialOverride(process.env)
    : null;
  if (state && providerCredentialOverride) {
    process.stderr.write(
      `clodex-claude: warning: ${providerCredentialOverride} is ignored by an already-running standalone server; `
      + 'unset the process-only key to use the configured credential/catalog, or save that credential as a '
      + 'provider or account, refresh its models, and restart the server\n',
    );
  }
  const env = computeWrapperEnv(process.env, state);

  // The VS Code extension hands its bundled executable to the configured
  // process wrapper. In proxy mode only, replace a known-pristine copy with the
  // exact patched output recorded for those bytes. Every refusal keeps the
  // explicit path authoritative; discovery must never pick a different binary.
  // On Windows this runs under the native launcher and reaches the spawn
  // fallback below, which starts a `.exe` directly — the selector accepts
  // nothing else there. Where clodex's Claude Code mod and the Bash env file
  // cover the extension's own binary, that binary runs with them instead
  // (`modReplacesPatchedCopy`).
  //
  // clodex's Claude Code mod, from this package, on Claude Code 2.1.324 and later.
  const prepareLaunch = (path: string, substitution: WrapperTargetDecision | undefined) => wrapperClaudeModLaunch({
    claudePath: path,
    args: claudeArgs,
    env,
    inherited: process.env,
    state,
    substitution: substitution?.reason,
  });
  let substitution: WrapperTargetDecision | undefined;
  let launch: WrapperLaunch | undefined;
  if (
    handedInClaudePath
    && wrapperSubstitutionEligible(process.env, state)
  ) {
    const own = await prepareLaunch(handedInClaudePath, undefined);
    if (modReplacesPatchedCopy(own, state)) {
      launch = own;
    } else {
      substitution = finalizeWrapperTarget(prepareWrapperTarget(handedInClaudePath));
      claudePath = substitution.path;
    }
  }
  launch ??= await prepareLaunch(claudePath!, substitution);
  const chat = wrapperInvocationIsChat(claudeArgs) || process.stderr.isTTY === true;
  // The fallback notice is dropped where the mod is loaded instead, and where it was wanted but
  // could not be set up (only ever at the mod's floor), whose warning below is all that is said.
  // Elsewhere the notice stands, and advises `clodex patch` only below the floor
  // (`wrapperFallbackAdvice`).
  if (substitution?.notice && wrapperInvocationIsChat(claudeArgs) && !launch.modLoaded && !launch.modSetupFailed) {
    emitPreExecNotice(withFallbackAdvice(substitution.notice, wrapperFallbackAdvice(launch, process.env)));
  }
  if (launch.modSetupFailed && chat) emitPreExecNotice(MOD_SETUP_FAILED_NOTICE);
  if (launch.serverPredatesMod && chat) emitPreExecNotice(SERVER_PREDATES_MOD_NOTICE);
  const managedNotice = chat ? launch.managedModNotice() : null;
  if (managedNotice !== null) emitPreExecNotice(`clodex-claude: ${managedNotice}`);
  // Used only when exec is unavailable or failed. On Windows a native .exe —
  // handed in, or the one behind an npm .cmd launcher — is spawned directly so
  // its arguments never cross cmd.exe; a .cmd/.bat that cannot be followed to
  // one keeps the shell Node requires to start it.
  const plan = planClaudeSpawn(
    process.platform,
    claudePath!,
    wrapperSpawnShell(process.platform, claudePath!),
  );
  // A shell spawn drops the clodex arguments the note is about.
  if (launch.pickerNote !== null && !plan.shell && process.env.CLODEX_TRACE === '1') {
    emitPreExecNotice(`clodex-claude: ${launch.pickerNote}`);
  }
  const launchEnv = launch.env;

  execIntoClaude(claudePath!, launch.args, launchEnv);

  // On Windows the console delivers a Ctrl+C to the child itself, and libuv's kill('SIGINT')
  // there is TerminateProcess, so nothing is forwarded. The no-op listener is installed before
  // the spawn and removed once the child has ended, so Node's default exit cannot take the
  // wrapper down under a running child.
  const ignoreInterrupt = (): void => {};
  const guardsInterrupt = !forwardsInterruptToChild(process.platform);
  if (guardsInterrupt) process.on('SIGINT', ignoreInterrupt);
  const end = (code: number): void => {
    process.off('SIGINT', ignoreInterrupt);
    exitWrapper(code);
  };
  const failedToLaunch = (err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`clodex-claude: failed to launch ${claudePath}: ${message}\n`);
    end(127);
  };
  // Node throws here, rather than emitting 'error', for most spawn failures — on Windows a
  // non-program named claude.exe (EFTYPE), or a .cmd without a shell (EINVAL).
  let child: ReturnType<typeof spawn>;
  try {
    // No clodex-added argument crosses a cmd.exe command line; a shell spawn carries the mod in
    // the environment alone.
    child = spawn(plan.file, plan.shell ? claudeArgs : launch.args, {
      stdio: 'inherit',
      env: launchEnv,
      shell: plan.shell,
    });
  } catch (err) {
    failedToLaunch(err);
    return;
  }

  if (!guardsInterrupt) process.once('SIGINT', () => child.kill('SIGINT'));
  process.once('SIGTERM', () => child.kill('SIGTERM'));

  child.on('error', failedToLaunch);
  child.on('exit', (code, signal) => {
    if (signal) {
      const signum = osConstants.signals[signal as keyof typeof osConstants.signals];
      end(signum ? 128 + signum : 1);
      return;
    }
    end(code ?? 0);
  });
}

function exitWrapper(code: number): void {
  exitAfterDrain(code, { label: 'clodex-claude' });
}

void main();
