import { AsyncLocalStorage } from 'node:async_hooks';
import type { Server } from 'node:http';
import { expect, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { launchClaude } from '../../src/launch.js';

type Gateway = { close(): void | Promise<void> };
type Opening = { cancel(): void; handle?: Gateway };
const launches = new AsyncLocalStorage<Opening>();
let opening: Opening | undefined;
let interrupt: (() => Promise<void>) | undefined;

// The CLI can fail between binding its port and installing the shutdown handler.
export async function trackWebFetchStart<T extends Gateway>(start: () => Promise<T>): Promise<T> {
  const command = launches.getStore();
  if (command && command !== opening) throw new Error('WebFetch startup interrupted');
  const handle = await start();
  if (command && command !== opening) {
    await handle.close();
    throw new Error('WebFetch startup interrupted');
  }
  if (command) command.handle = handle;
  return handle;
}

// Vitest can start afterEach while a timed-out check is still awaiting its response.
export async function stopWebFetchRun(servers: Server[]) {
  if (!interrupt) return;
  for (const server of servers) server.closeAllConnections();
  opening?.cancel();
  await interrupt();
}

export async function withWebFetchGateway<T extends Gateway>(
  start: Promise<T>, check: (handle: T) => Promise<void>,
) {
  let cancel!: () => void;
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  let closed!: () => void;
  const done = new Promise<void>(resolve => { closed = resolve; });
  let stopped = false;
  interrupt = () => {
    stopped = true;
    cancel();
    return done;
  };
  try {
    const handle = await start;
    try {
      if (!stopped) await Promise.race([check(handle), cancelled]);
    } finally {
      await handle.close();
    }
    if (stopped) throw new Error('WebFetch test interrupted');
  } finally {
    interrupt = undefined;
    closed();
  }
}

export async function startWebFetchCommand(args: string[]) {
  let ready!: (stop: () => void) => void;
  const started = new Promise<() => void>((resolve, reject) => {
    ready = resolve;
    opening = { cancel: () => reject(new Error('WebFetch startup interrupted')) };
  });
  let env: NodeJS.ProcessEnv = {};
  const onListener = (event: string | symbol, listener: () => void) => {
    if (event === 'SIGINT') ready(listener);
  };
  if (args[0] === 'server') {
    // A listening port alone doesn't mean the command has armed its shutdown handler.
    process.on('newListener', onListener);
  } else {
    vi.mocked(launchClaude).mockImplementationOnce(childEnv => {
      env = childEnv;
      return new Promise<number>(resolve => ready(() => resolve(0)));
    });
  }
  try {
    const exited = launches.run(opening!, () => main(args));
    const stop = await Promise.race([started, exited]);
    if (typeof stop === 'number') throw new Error(`Command exited before startup (code ${stop})`);
    return { env, close: async () => { stop(); expect(await exited).toBe(0); } };
  } catch (error) {
    await opening?.handle?.close();
    throw error;
  } finally {
    opening = undefined;
    process.off('newListener', onListener);
    vi.mocked(launchClaude).mockReset();
  }
}
