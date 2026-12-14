// src/claude-mod-bridge.ts — the file a gateway publishes so clodex's Claude Code mod knows what it
// serves.
//
// Every gateway instance writes `$CLODEX_HOME/claude-mod/bridges/<mode>-<port>.json` once, when it
// starts, and removes it when it stops. Its routes never change while it runs: the gateway's
// listeners close over maps built at startup, and the file is built from those same maps. The mod
// reads it on every hook and judges it alone: right port for this session, known contract, writer
// still alive. The launcher only names the path.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BRIDGE_CONTRACT,
  judgeBridge,
  parseBridgeText,
  routeLookupKey,
  type BridgeRead,
  type RouteLookup,
} from '../claude-mod/hooks/tag.js';
import { getClaudeModHome } from './claude-mod-package.js';
import { VERSION } from './constants.js';
import { removeFileIfSame, type RemovalSeam } from './publish-folder.js';
import { isPidAlive } from './server-runtime.js';

export type BridgeMode = 'proxy' | 'endpoint';

/** A key the gateway serves. */
export interface ServedBridgeRoute {
  /** What the Agent tool's description shows beside the key. */
  label: string;
  /** The model's context window, which the session's window follows while it is the main model. */
  window: number;
  /** Shown in the Agent tool's description. The mod accepts every key, advertised or not. */
  advertise: boolean;
  /**
   * The route that serves the key (`routeIdentityKey`): two keys served by one route (an alias and
   * its target) carry the same identity, a Daybreak alias's copy a different one from its target.
   */
  identity: string;
}

/** A key the gateway refuses, and why; the mod refuses it with the same reason. */
export interface RefusedBridgeRoute {
  label: string;
  unavailable: string;
}

export type BridgeRoute = ServedBridgeRoute | RefusedBridgeRoute;

export const isServedBridgeRoute = (route: BridgeRoute): route is ServedBridgeRoute => !('unavailable' in route);

/**
 * Keyed by the id the gateway's map finds a request under (`routeLookupKey(id, lookup)`). A Map,
 * never a plain object: a custom provider's model may be called `__proto__`.
 */
export type BridgeRoutes = ReadonlyMap<string, BridgeRoute>;

/** The file as written. `routes` holds every key as an own property, `__proto__` included. */
export interface BridgeFile {
  contract: typeof BRIDGE_CONTRACT;
  clodexVersion: string;
  /** The gateway's process, which the mod and the sweep probe for liveness. */
  pid: number;
  /** Random per publication: tells this file from a later gateway's on the same port and pid. */
  instance: string;
  mode: BridgeMode;
  port: number;
  /** How the gateway turns a request's model id into a key of `routes`. */
  lookup: RouteLookup;
  /** The window a session gets when its main model is not one of these routes. */
  baseWindow: number;
  routes: Record<string, BridgeRoute>;
}

export interface PublishedBridge {
  path: string;
  /** Remove the file if it is still this publication's. `seam` is for tests only. */
  remove(seam?: RemovalSeam): void;
}

export function bridgeFilePath(mode: BridgeMode, port: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(getClaudeModHome(env), 'bridges', `${mode}-${port}.json`);
}

/**
 * The base window: the configured one, or else the largest window among the routes this gateway
 * actually serves. With nothing served, any positive number satisfies the mod; 200k is Claude
 * Code's own default for a model it does not know.
 */
export function bridgeBaseWindow(routes: BridgeRoutes, configured?: number): number {
  if (typeof configured === 'number' && Number.isInteger(configured) && configured > 0) return configured;
  const windows = [...routes.values()].filter(isServedBridgeRoute).map(route => route.window);
  return windows.length > 0 ? Math.max(...windows) : 200_000;
}

/**
 * Write this gateway's bridge file atomically and return how to remove it. Never throws: a gateway
 * that cannot publish still serves, and the mod refuses tagged agents in its sessions with "not
 * running". `onError` hears why.
 */
export function publishBridgeFile(
  bridge: { mode: BridgeMode; port: number; lookup: RouteLookup; routes: BridgeRoutes; baseWindow: number },
  onError: (message: string) => void = () => {},
): PublishedBridge | null {
  const path = bridgeFilePath(bridge.mode, bridge.port);
  const file: BridgeFile = {
    contract: BRIDGE_CONTRACT,
    clodexVersion: VERSION,
    pid: process.pid,
    instance: randomUUID(),
    mode: bridge.mode,
    port: bridge.port,
    lookup: bridge.lookup,
    baseWindow: bridge.baseWindow,
    // `Object.fromEntries` defines each key as an own property, so `__proto__` is written as a key
    // rather than setting the object's prototype.
    routes: Object.fromEntries(bridge.routes),
  };
  const text = `${JSON.stringify(file, null, 2)}\n`;
  const temp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, text);
    renameSync(temp, path);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // the folder itself is unusable; nothing was left in it
    }
    onError(`clodex: could not publish the routes for Claude Code agents (${err instanceof Error ? err.message : String(err)}); `
      + 'agents in sessions using this gateway cannot choose clodex models');
    return null;
  }
  let removed = false;
  return {
    path,
    remove: seam => {
      if (removed) return;
      removed = true;
      // Only our own file, by its exact text (its `instance` makes it unique): a gateway that started
      // on the same port after us owns the name now, even one that wrote it after we looked.
      try {
        removeFileIfSame(path, current => current === text, seam);
      } catch {
        // best effort: the sweep removes a file whose gateway has stopped
      }
    },
  };
}

/**
 * The window a launch seeds from a bridge file: the main model's own when it is one of the routes
 * served, found as the gateway finds it (`lookup`), else the base window. `undefined` unless the
 * hook would route by the file in a session started with `env`: `judgeBridge`, the mod's own
 * judgement (this contract, whole, from the gateway on the port `env` sends to), and a writer that is
 * still running.
 */
export function readBridgeSeed(path: string, env: NodeJS.ProcessEnv, mainModel?: string): number | undefined {
  const bridge = readLiveBridge(path, env);
  return bridge === undefined ? undefined : bridgeSeed(bridge, mainModel);
}

/**
 * The bridge file at `path` when the hook would route by it in a session started with `env`:
 * `judgeBridge`, the mod's own judgement (this contract, whole, from the gateway on the port `env`
 * sends to), and a writer that is still running. A launch reads it once for both the window seed
 * and the `/model` picker rows (`claude-mod-picker.ts`).
 */
export function readLiveBridge(path: string, env: NodeJS.ProcessEnv): BridgeRead | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  const read = judgeBridge(text, {
    proxy: env['HTTPS_PROXY'] ?? env['https_proxy'],
    endpoint: env['ANTHROPIC_BASE_URL'],
  });
  return read.kind === 'bridge' && isPidAlive(read.bridge.pid) ? read.bridge : undefined;
}

/** The window a launch seeds from a live bridge (`readBridgeSeed`). */
export function bridgeSeed(bridge: BridgeRead, mainModel?: string): number {
  const route = mainModel === undefined ? undefined : bridge.routes.get(routeLookupKey(mainModel, bridge.lookup));
  return route !== undefined && !('unavailable' in route) ? route.window : bridge.baseWindow;
}

/**
 * The bridge file at `path` as the mod reads it (`parseBridgeText`), or `undefined` when the mod
 * would not route by it: unreadable, another contract's, or from a gateway too old to write
 * `lookup` and each route's `identity`.
 */
export function readBridgeFile(path: string): BridgeRead | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  const read = parseBridgeText(text);
  return read.kind === 'bridge' ? read.bridge : undefined;
}
