// src/launch.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { findClaudeBinary } from './claude-binary.js';
import { withPluginDirArg } from './claude-mod-inject.js';
import type { PickerLaunch } from './claude-mod-picker.js';
import { forwardsInterruptToChild, planClaudeSpawn } from './claude-spawn.js';
import {
  emitParentNotice,
  installParentNoticeSink,
  writeParentNoticeLines,
  writeParentNoticeLinesSync,
} from './parent-notice.js';

// Re-exported so existing importers (cli.ts, patcher.ts, tests) keep one entry
// point; the wrapper imports './claude-binary.js' directly instead.
export {
  findClaudeBinary,
  getClaudeVersionForBinary,
  getInstalledClaudeVersion,
} from './claude-binary.js';

/**
 * Notices held while Claude Code owns the terminal. Every producer is already
 * deduplicated and hard-capped, so this is a backstop against a future looping
 * writer, not a budget anyone should reach.
 */
const MAX_QUEUED_NOTICES = 50;

export function buildClaudeArgs(model: string | undefined, extraArgs: string[]): string[] {
  return model ? ['--model', model, ...extraArgs] : [...extraArgs];
}

export function launchClaude(
  env: NodeJS.ProcessEnv,
  model: string | undefined,
  extraArgs: string[],
  options: {
    /** clodex's Claude Code mod folder for this launch: `--plugin-dir` goes in front of the argv. */
    modFolder?: string;
    /** The `--settings` value that follows it, asked for only where it is placed (`withPluginDirArg`). */
    settings?: (launch: PickerLaunch) => string | undefined;
  } = {},
): Promise<number> {
  return new Promise((resolve) => {
    // Decided before the terminal is muted, so nothing here can fail while it is.
    const claudePath = findClaudeBinary();
    if (!claudePath) {
      emitParentNotice('clodex: could not find Claude Code (set CLODEX_CLAUDE_PATH)');
      resolve(1);
      return;
    }
    // Windows: a native claude.exe, or the one behind npm's claude.cmd, is started without a
    // shell so every argument arrives intact; anything else keeps the cmd.exe spawn it always had.
    const plan = planClaudeSpawn(process.platform, claudePath, true);
    // No clodex-added argument crosses a cmd.exe command line, which would split a path with a
    // space in it; a shell spawn carries the mod in the environment alone.
    const args = options.modFolder === undefined || plan.shell
      ? buildClaudeArgs(model, extraArgs)
      : withPluginDirArg(buildClaudeArgs(model, extraArgs), options.modFolder, options.settings);

    const debugFileIdx = extraArgs.indexOf('--debug-file');
    const debugLogPath = debugFileIdx !== -1 && extraArgs[debugFileIdx + 1] ? extraArgs[debugFileIdx + 1] : undefined;

    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;

    const muteWrite = (chunk: string | Uint8Array, encoding?: any, callback?: any) => {
      if (typeof encoding === 'function') {
        callback = encoding;
      }
      if (debugLogPath) {
        try {
          const str = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          appendFileSync(debugLogPath, `[parent] ${str}`);
        } catch {
          // ignore
        }
      }
      if (callback) callback();
      return true;
    };

    process.stdout.write = muteWrite as any;
    process.stderr.write = muteWrite as any;

    // The mute protects Claude Code's TUI from stray parent writes, but clodex's
    // gateway/MITM runs in THIS process and keeps producing the few bounded
    // diagnostics that are documented as reaching stderr. They are QUEUED here,
    // not painted: parent and child are separate processes sharing one PTY with
    // no render lock, so a live write lands wherever the child left the cursor —
    // mid-frame, or right after the prompt where it reads as typed input (both
    // observed against real Claude Code) — and the child's next redraw may erase
    // it anyway. The queue is flushed in restore(), once the child has exited and
    // handed the terminal back. The --debug-file copy stays immediate.
    const queuedNotices: string[] = [];
    let droppedNotices = 0;
    const releaseNoticeSink = installParentNoticeSink((line) => {
      if (debugLogPath) {
        try {
          appendFileSync(debugLogPath, `[parent] ${line}`);
        } catch {
          // ignore
        }
      }
      // Bounded: every producer is already deduplicated and capped, so reaching
      // this means something new is looping. Counting beats unbounded growth in
      // a process that has to keep serving requests.
      if (queuedNotices.length < MAX_QUEUED_NOTICES) queuedNotices.push(line);
      else droppedNotices += 1;
    });

    const takeQueuedNotices = (): string[] => {
      const lines = queuedNotices.splice(0, queuedNotices.length);
      if (droppedNotices > 0) {
        lines.push(
          `clodex: warning: and ${droppedNotices} further notice`
          + `${droppedNotices === 1 ? '' : 's'} suppressed while Claude Code held the terminal.\n`,
        );
        droppedNotices = 0;
      }
      return lines;
    };

    // Last resort. restore() covers the child's exit and error paths (a forwarded
    // SIGINT/SIGTERM reaches them through the child's own exit), but if this
    // process goes down some other way the queue would die with it. An exit
    // handler cannot await, hence the synchronous write.
    const flushNoticesOnExit = () => {
      writeParentNoticeLinesSync(takeQueuedNotices());
    };
    process.once('exit', flushNoticesOnExit);

    const restore = () => {
      releaseNoticeSink();
      process.removeListener('exit', flushNoticesOnExit);
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      // Only now — child gone, terminal handed back — is it safe to paint.
      writeParentNoticeLines(takeQueuedNotices());
    };

    // A shell always started, so it reported a missing or unrunnable program itself; a direct
    // spawn fails here instead — synchronously for most codes (a non-program named claude.exe is
    // EFTYPE), through 'error' for the rest. Queued while muted, printed once the terminal is back.
    const reportSpawnFailure = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      emitParentNotice(`clodex: could not start Claude Code (${plan.file}): ${message}`);
    };

    // On Windows the console delivers a Ctrl+C to the child itself, and libuv's kill('SIGINT')
    // there is TerminateProcess, so nothing is forwarded. The no-op listener is installed before
    // the spawn and kept until the child ends, so Node's default exit never takes clodex down
    // under it. Elsewhere the first Ctrl+C is forwarded, as it always was.
    const forwardsInterrupt = forwardsInterruptToChild(process.platform);
    let child: ChildProcess | undefined;
    const forwardSigint = (): void => {
      if (forwardsInterrupt) child?.kill('SIGINT');
    };
    const forwardSigterm = (): void => {
      child?.kill('SIGTERM');
    };
    // Once claude is gone there is nothing to forward to: a Ctrl-C while clodex winds down must
    // terminate it rather than be swallowed by a stale forwarder.
    const stopForwarding = (): void => {
      process.off('SIGINT', forwardSigint);
      process.off('SIGTERM', forwardSigterm);
    };

    // Every way the child can end, or fail to start, goes through here.
    const finish = (code: number): void => {
      stopForwarding();
      restore();
      resolve(code);
    };

    if (!forwardsInterrupt) process.on('SIGINT', forwardSigint);
    try {
      child = spawn(plan.file, args, {
        stdio: 'inherit',
        env,
        shell: plan.shell,
      });
    } catch (error) {
      reportSpawnFailure(error);
      finish(1);
      return;
    }
    if (forwardsInterrupt) process.once('SIGINT', forwardSigint);
    process.once('SIGTERM', forwardSigterm);

    child.on('exit', (code) => finish(code ?? 0));
    child.on('error', (error) => {
      reportSpawnFailure(error);
      finish(1);
    });
  });
}
