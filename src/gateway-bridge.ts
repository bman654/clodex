// src/gateway-bridge.ts — each gateway's bridge routes, built from the map that serves its requests.
//
// The file must list exactly what the gateway serves and refuses, so it is built from the same maps
// the request handlers close over, never from a parallel join of the configuration. Routes are kept
// in Maps throughout: a key is any model id a provider lists, `__proto__` included.

import type { RouteLookup } from '../claude-mod/hooks/tag.js';
import {
  bridgeBaseWindow,
  publishBridgeFile,
  type BridgeMode,
  type BridgeRoute,
  type BridgeRoutes,
  type PublishedBridge,
} from './claude-mod-bridge.js';
import { loadPreferences } from './config.js';
import { resolveContextWindow } from './context-window.js';
import { stripOneMContextSuffix } from './context-model-id.js';
import { httpProxyModelId } from './http-proxy/routes.js';
import { routeIdentityKey } from './model-refusals.js';
import { emitParentNotice } from './parent-notice.js';
import { gatewayProviderId, type ModelCatalog, type ServerModelInfo } from './server/models.js';

/** What a refused key that carries no reason of its own is refused with. */
const ROUTE_UNAVAILABLE = 'its route is unavailable in this launch';

interface CatalogRoute {
  aliasId: string;
  realModelId: string;
  displayName: string;
  contextWindow?: number;
  accessPrograms?: unknown;
}

/**
 * The private gateway's routes (`startProxyCatalog`): every key of its route map, keyed and served
 * as the handler serves them, plus every configured alias name it refuses.
 *
 * @param byKey the handler's route map, keyed by the id a request is looked up with
 * @param routeKeys the keys that name a route itself rather than an alias for one
 * @param refusals configured names the handler refuses, with the reason it gives when it has one
 */
export function catalogBridgeRoutes<Route extends CatalogRoute>(
  byKey: ReadonlyMap<string, Route>,
  routeKeys: ReadonlySet<string>,
  refusals: ReadonlyMap<string, string | undefined>,
): BridgeRoutes {
  const aliased = new Set(
    [...byKey].filter(([key]) => !routeKeys.has(key)).map(([, route]) => route.aliasId),
  );
  const routes = new Map<string, BridgeRoute>();
  for (const [key, route] of byKey) {
    routes.set(key, {
      label: route.displayName,
      window: resolveContextWindow(stripOneMContextSuffix(route.realModelId), route.contextWindow),
      advertise: !routeKeys.has(key) || !aliased.has(route.aliasId),
      // The identity the tag backstop compares (`routeIdentity` in startProxyCatalog).
      identity: routeIdentityKey(route.aliasId, route.accessPrograms),
    });
  }
  return withBridgeRefusals(routes, refusals);
}

/**
 * `routes` with every key a gateway refuses before any route sees it added as unavailable, with the
 * reason it gives where it has one. A key already listed keeps its entry.
 */
export function withBridgeRefusals(
  routes: BridgeRoutes,
  refusals: ReadonlyMap<string, string | undefined>,
): BridgeRoutes {
  const merged = new Map(routes);
  for (const [key, reason] of refusals) {
    if (!merged.has(key)) merged.set(key, { label: key, unavailable: reason ?? ROUTE_UNAVAILABLE });
  }
  return merged;
}

/**
 * The standalone endpoint's routes (`createGatewayModelCatalog`). It serves every model of every
 * exposed provider, so only saved aliases and favourites are advertised; the rest are accepted.
 *
 * @param byId the catalog's lookup map
 * @param refusals saved aliases it refuses, with their reasons
 * @param advertisedIds ids to show: alias names, and favourites' canonical ids
 */
export function serverBridgeRoutes(
  byId: ReadonlyMap<string, ServerModelInfo>,
  refusals: ReadonlyMap<string, string>,
  advertisedIds: ReadonlySet<string>,
): BridgeRoutes {
  const routes = new Map<string, BridgeRoute>();
  for (const [key, model] of byId) {
    routes.set(key, {
      label: model.name,
      window: resolveContextWindow(stripOneMContextSuffix(model.id), model.contextWindow),
      advertise: advertisedIds.has(key),
      // The identity the server's tag backstop compares (src/server/router.ts).
      identity: routeIdentityKey(`${gatewayProviderId(model)}:${model.id}`, model.accessPrograms),
    });
  }
  return withBridgeRefusals(routes, refusals);
}

/** The standalone endpoint's bridge routes: aliases and favourites advertised. */
export function standaloneBridgeRoutes(catalog: ModelCatalog, aliases: readonly { name: string }[]): BridgeRoutes {
  const served = catalog.servedIds?.();
  if (!served) return new Map();
  let favorites: readonly { providerId: string; modelId: string }[] = [];
  try {
    favorites = loadPreferences().favoriteModels ?? [];
  } catch {
    favorites = [];
  }
  const advertisedIds = new Set([
    ...aliases.map(alias => alias.name),
    ...favorites.map(favorite => httpProxyModelId(favorite.providerId, favorite.modelId)),
  ]);
  return serverBridgeRoutes(served.byId, served.refusals, advertisedIds);
}

/**
 * Publish a gateway's bridge file with the configured base window. A failure is reported as a
 * notice and the gateway keeps serving.
 *
 * @param lookup how the gateway finds a request's id in `routes`: `route-id` for every map keyed by
 *   `normalizeRouteLookupId` (startProxyCatalog, the proxy-mode MITM), `exact` for the standalone
 *   endpoint's catalog
 */
export function publishGatewayBridge(
  mode: BridgeMode,
  port: number,
  lookup: RouteLookup,
  routes: BridgeRoutes,
): PublishedBridge | null {
  let configured: number | undefined;
  try {
    configured = loadPreferences().baseWindow;
  } catch {
    configured = undefined;
  }
  return publishBridgeFile(
    { mode, port, lookup, routes, baseWindow: bridgeBaseWindow(routes, configured) },
    emitParentNotice,
  );
}
