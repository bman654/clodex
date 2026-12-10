// tests/helpers/claude-mod-hooks-harness.ts — a fake Claude Code engine for clodex's mod hooks:
// the world a hook sees (environment, bridge file, settings, kill probe), a driver for each hook,
// and the assertions the hook tests share. Used by tests/claude-mod-hooks*.test.ts.

import { expect } from 'vitest';
import { register as sourceRegister } from '../../claude-mod/hooks/register.js';
import { CLAUDE_MOD_ID_PLACEHOLDER } from '../../scripts/build-claude-mod.mjs';

// ── Fake engine ────────────────────────────────────────────────────────

export type Hook = (...args: unknown[]) => unknown;
export type Event = Record<string, unknown>;
export type RegisterFn = (on: unknown) => unknown;

export interface Registration {
  event: string;
  matcher: Record<string, unknown> | undefined;
  hook: Hook;
  catchHandler: Hook | undefined;
}

export function record(register: RegisterFn): Registration[] {
  const registrations: Registration[] = [];
  const on = (event: string, matcherOrHook: unknown, maybeHook?: unknown) => {
    const registration: Registration = maybeHook === undefined
      ? { event, matcher: undefined, hook: matcherOrHook as Hook, catchHandler: undefined }
      : { event, matcher: matcherOrHook as Record<string, unknown>, hook: maybeHook as Hook, catchHandler: undefined };
    registrations.push(registration);
    return {
      catch(handler: Hook) {
        registration.catchHandler = handler;
        return undefined;
      },
    };
  };
  register(on);
  return registrations;
}

export interface Next {
  (arg: unknown): Promise<unknown>;
  called: boolean;
  calls: unknown[];
}

export function makeNext(result?: (arg: unknown) => unknown, called = false): Next {
  const next = (async (arg: unknown) => {
    next.calls.push(arg);
    next.called = true;
    return result ? result(arg) : { passed: arg };
  }) as Next;
  next.called = called;
  next.calls = [];
  return next;
}

export interface World {
  env: Map<string, string>;
  files: Map<string, string>;
  alive: Set<number>;
  /**
   * Where `/bin/kill` does not exist: `throws` when starting it fails, `cmd` as on Windows, where
   * Claude Code runs it through cmd.exe and it exits 1 with cmd's "cannot find the path".
   */
  noKill: 'throws' | 'cmd' | undefined;
  /** Pids alive but owned by another user: kill -0 fails with EPERM. */
  otherUser: Set<number>;
  sessionModel: string | undefined;
  toasts: string[];
  toastThrows: boolean;
  runs: string[][];
  /** Merged settings, as `$.settings.read()` answers them. */
  settings: Record<string, unknown>;
  /** One source's settings, as `$.settings.read({ source })` answers them; a missing source is `{}`. */
  sources: Record<string, unknown>;
  /** `$.settings.read` refused: every read, or only reads of the sources listed. */
  settingsThrow: boolean | string[];
  /** Every `$.settings.read` query, in order. */
  settingsReads: unknown[];
}

export function engine(world: World) {
  return {
    env: {
      get: async (name: string) => world.env.get(name),
      set: async (name: string, value: string | undefined) => {
        if (value === undefined) world.env.delete(name);
        else world.env.set(name, value);
      },
    },
    fs: {
      read: async (path: string) => {
        const text = world.files.get(path);
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
    },
    process: {
      run: async (argv: readonly string[]) => {
        world.runs.push([...argv]);
        if (world.noKill === 'throws') throw new Error('spawn /bin/kill ENOENT');
        if (world.noKill === 'cmd') return { exitCode: 1, stderr: 'The system cannot find the path specified.\r\n' };
        expect(argv.slice(0, 2)).toEqual(['/bin/kill', '-0']);
        const pid = Number(argv[2]);
        if (world.alive.has(pid)) return { exitCode: 0, stderr: '' };
        if (world.otherUser.has(pid)) return { exitCode: 1, stderr: `kill: ${pid}: Operation not permitted` };
        return { exitCode: 1, stderr: `kill: ${pid}: No such process` };
      },
    },
    session: { model: async () => world.sessionModel },
    settings: {
      read: async (query?: { key?: string; source?: string }) => {
        world.settingsReads.push(query);
        const source = query?.source;
        const refused = world.settingsThrow;
        if (refused === true || (Array.isArray(refused) && refused.includes(source ?? 'merged'))) {
          throw new Error('settings.read: refused');
        }
        const answer = source === undefined ? { ...world.settings } : Object.hasOwn(world.sources, source) ? world.sources[source] : {};
        return query?.key === undefined ? answer : (answer as Record<string, unknown>)[query.key];
      },
    },
    ui: {
      toast: (text: string) => {
        world.toasts.push(text);
        if (world.toastThrows) throw new Error('toast failed');
      },
    },
  };
}

// ── Bridge and session ─────────────────────────────────────────────────

export type Route =
  | { label: string; window: number; advertise: boolean; identity: string }
  | { label: string; unavailable: string };

export const SOL = 'clodex:chatgpt:gpt-6.2-sol';
export const ROUTES: Record<string, Route> = {
  sol: { label: 'GPT-6.2 Sol (ChatGPT)', window: 500_000, advertise: true, identity: SOL },
  luna: { label: 'GPT-6 Luna (ChatGPT)', window: 272_000, advertise: true, identity: 'clodex:chatgpt:gpt-6-luna' },
  'claude-review': { label: 'Review alias (ChatGPT)', window: 272_000, advertise: true, identity: 'clodex:chatgpt:review' },
  [SOL]: { label: 'GPT-6.2 Sol canonical', window: 500_000, advertise: false, identity: SOL },
  blue: { label: 'GPT Daybreak Blue', unavailable: 'this account has no Daybreak access' },
};
export const SERVABLE = ['sol', 'luna', 'claude-review', 'clodex:chatgpt:gpt-6.2-sol'];

export const PORT = 47_123;
export const OTHER_PORT = 47_999;
export const PID = 4242;
export const BRIDGE_PATH = '/clodex-home/claude-mod/bridges/bridge.json';

export interface Setup {
  /** CLODEX_MOD_ID; null leaves it unset. */
  id?: string | null;
  mode?: 'endpoint' | 'proxy';
  /** The port the session's own env points at; null leaves the variable unset. */
  sessionPort?: number | null;
  /** CLODEX_MOD_DATA: set and present, unset, or set to a missing file. */
  data?: 'present' | 'unset' | 'missing';
  bridge?: Record<string, unknown>;
  bridgeText?: string;
  routes?: Record<string, Route>;
  alive?: boolean;
  noKill?: 'throws' | 'cmd';
  env?: Record<string, string>;
  sessionModel?: string;
  settings?: Record<string, unknown>;
  sources?: Record<string, unknown>;
}

export function makeWorld(ownId: string, setup: Setup = {}): World {
  const mode = setup.mode ?? 'endpoint';
  const env = new Map<string, string>();
  const id = setup.id === undefined ? ownId : setup.id;
  if (id !== null) env.set('CLODEX_MOD_ID', id);
  const data = setup.data ?? 'present';
  if (data !== 'unset') env.set('CLODEX_MOD_DATA', BRIDGE_PATH);
  const sessionPort = setup.sessionPort === undefined ? PORT : setup.sessionPort;
  if (sessionPort !== null) {
    env.set(mode === 'proxy' ? 'HTTPS_PROXY' : 'ANTHROPIC_BASE_URL', `http://127.0.0.1:${sessionPort}`);
  }
  for (const [name, value] of Object.entries(setup.env ?? {})) env.set(name, value);
  const files = new Map<string, string>();
  if (data === 'present') {
    files.set(BRIDGE_PATH, setup.bridgeText ?? JSON.stringify({
      contract: 1,
      clodexVersion: '0.0.0-test',
      pid: PID,
      mode,
      lookup: 'route-id',
      port: PORT,
      baseWindow: 500_000,
      routes: setup.routes ?? ROUTES,
      ...setup.bridge,
    }));
  }
  return {
    env,
    files,
    alive: new Set(setup.alive === false ? [] : [PID]),
    noKill: setup.noKill,
    otherUser: new Set(),
    sessionModel: setup.sessionModel,
    toasts: [],
    toastThrows: false,
    runs: [],
    settings: setup.settings ?? {},
    sources: setup.sources ?? {},
    settingsThrow: false,
    settingsReads: [],
  };
}

// ── Driving hooks ──────────────────────────────────────────────────────

export function spawnEvent(prompt: string, extra: Event = {}): Event {
  return { prompt, model: undefined, fork: false, resume: undefined, ...extra };
}

export function mod(registrations: Registration[], ownId: string) {
  const find = (event: string): Registration => {
    const found = registrations.find(r => r.event === event);
    if (!found) throw new Error(`no ${event} hook registered`);
    return found;
  };
  const drive = async (event: string, world: World, e: Event, nextResult?: (arg: unknown) => unknown) => {
    const next = makeNext(nextResult);
    const result = await find(event).hook(engine(world), e, next);
    return { result, next };
  };
  const driveCatch = async (event: string, world: World, e: Event, nextCalled: boolean) => {
    const handler = find(event).catchHandler;
    if (!handler) throw new Error(`${event} has no catch handler`);
    const next = makeNext(undefined, nextCalled);
    const result = await handler(engine(world), e, next);
    return { result, next };
  };
  return {
    world: (setup?: Setup) => makeWorld(ownId, setup),
    drive,
    driveCatch,
    toolCall: (world: World, input: Event) => drive('tool.call', world, input),
    spawn: (world: World, e: Event) => drive('agent.spawn', world, e),
    describe: async (world: World) => {
      const { result } = await drive('tool.describe', world, { tool: 'Agent' }, () => ({ description: 'BASE' }));
      return (result as { description: string }).description;
    },
    /** An Agent tool call, and the spawn its (possibly rewritten) input becomes. */
    agent: async (world: World, input: Event) => {
      const call = await drive('tool.call', world, input);
      if (!call.next.called) return { call, spawn: undefined };
      const passed = call.next.calls[0] as Event;
      const spawn = await drive('agent.spawn', world, spawnEvent(String(passed['prompt'] ?? ''), {
        model: passed['model'],
      }));
      return { call, spawn };
    },
  };
}

export const m = mod(record(sourceRegister as RegisterFn), CLAUDE_MOD_ID_PLACEHOLDER);

export function denyOf(result: unknown): string {
  expect(result).toEqual({ deny: expect.any(String) });
  return (result as { deny: string }).deny;
}

export async function expectDeny(world: World, e: Event, ...fragments: string[]): Promise<string> {
  const { result, next } = await m.spawn(world, e);
  expect(next.called).toBe(false);
  const text = denyOf(result);
  for (const fragment of fragments) expect(text).toContain(fragment);
  return text;
}

export async function expectPassUnchanged(world: World, e: Event): Promise<void> {
  const { result, next } = await m.spawn(world, e);
  expect(result).not.toHaveProperty('deny');
  expect(next.calls).toEqual([e]);
  expect(next.calls[0]).toBe(e);
}

export async function expectRouted(world: World, e: Event, model: string, prompt: string): Promise<void> {
  const { result, next } = await m.spawn(world, e);
  expect(result).not.toHaveProperty('deny');
  expect(next.calls).toEqual([{ ...e, model, prompt }]);
}

export const NOT_STARTED = 'The agent was NOT started';

