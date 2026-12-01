// Route map + catalog assembly for the mid-session /model switch menu.
import { MAX_MODEL_CATALOG } from './constants.js';
import {
  claudeCodeClientModelId,
  normalizeRouteLookupId,
} from './context-model-id.js';
import { resolveProviderCredential } from './env.js';
import {
  canonicalModelAliasName,
  describeModelAliasRejection,
  modelAliasTarget,
  normalizeModelAliases,
} from './model-aliases.js';
import { isSdkMigratedNpm } from './provider-factory.js';
import { resolveAliasDaybreak } from './daybreak.js';
import { aliasModelId, singleModelProxyRoute } from './proxy.js';
import type { ProxyModelAlias, ProxyRoute } from './proxy.js';
import type {
  FavoriteModel,
  LocalProvider,
  LocalProviderModel,
} from './types.js';

/**
 * The credential-aware token source an OAuth route re-reads before every dispatch and
 * once more after an upstream 401, so a refreshed or rotated token is picked up.
 * Every route builder carries this — a route without it keeps the launch-time access
 * token until it expires (an hour on Sign in with ChatGPT).
 */
export function oauthRouteRefreshToken(
  lp: Pick<LocalProvider, 'id' | 'authType' | 'authRef'>,
): ProxyRoute['refreshToken'] {
  if (lp.authType !== 'oauth' || !lp.authRef) return undefined;
  const authRef = lp.authRef;
  return rejectedAccessToken => rejectedAccessToken === undefined
    ? resolveProviderCredential(lp.id, authRef)
    : resolveProviderCredential(
        lp.id,
        authRef,
        undefined,
        { rejectedAccessToken },
      );
}

export function localModelToRoute(lp: LocalProvider, model: LocalProviderModel): ProxyRoute | null {
  if (model.modelFormat === 'anthropic' && !model.baseUrl) return null;
  if (model.modelFormat === 'openai' && !isSdkMigratedNpm(model.npm) && !model.completionsUrl) return null;
  const upstreamUrl = model.modelFormat === 'anthropic' ? model.baseUrl : model.completionsUrl;
  return {
    aliasId: claudeCodeClientModelId(aliasModelId(model.id, lp.id), model.contextWindow),
    realModelId: model.upstreamModelId,
    displayName: `${model.name || model.id} (${lp.name})`,
    upstreamUrl: upstreamUrl ?? '',
    apiKey: lp.apiKey,
    modelFormat: model.modelFormat,
    contextWindow: model.contextWindow,
    pricingBoundary: model.pricingBoundary,
    npm: model.npm,
    baseURL: model.apiBaseUrl,
    providerId: lp.id,
    authType: lp.authType,
    refreshToken: oauthRouteRefreshToken(lp),
    oauthAccountId: lp.oauthAccountId,
    chatGptBackend: lp.chatGptBackend,
    providerData: lp.providerData,
    headers: lp.headers,
    supportedParameters: model.supportedParameters,
    reasoning: model.reasoning,
    interleavedReasoningField: model.interleavedReasoningField,
    useResponsesLite: model.useResponsesLite,
    preferWebSockets: model.preferWebSockets,
    compatibility: model.compatibility,
    cyberAccessPrograms: model.cyberAccessPrograms,
  };
}

/**
 * The route an explicit single-model endpoint launch serves (`clodex claude --endpoint
 * --provider … --model …` on a translated model). Built here, beside
 * `localModelToRoute`, so the two launch shapes carry the same provider identity: the
 * OAuth token source and the ChatGPT backend went missing from the single-model literal
 * once already.
 */
export function singleModelSdkRoute(
  lp: LocalProvider,
  model: LocalProviderModel,
  apiKey: string,
): ProxyRoute {
  return singleModelProxyRoute(
    model.completionsUrl ?? '',
    model.id,
    model.contextWindow,
    {
      npm: model.npm,
      baseURL: model.apiBaseUrl,
      upstreamModelId: model.upstreamModelId,
      providerId: lp.id,
      authType: lp.authType,
      refreshToken: oauthRouteRefreshToken(lp),
      oauthAccountId: lp.oauthAccountId,
      chatGptBackend: lp.chatGptBackend,
      supportedParameters: model.supportedParameters,
      reasoning: model.reasoning,
      interleavedReasoningField: model.interleavedReasoningField,
      useResponsesLite: model.useResponsesLite,
      preferWebSockets: model.preferWebSockets,
      compatibility: model.compatibility,
      headers: lp.headers,
      pricingBoundary: model.pricingBoundary,
      cyberAccessPrograms: model.cyberAccessPrograms,
    },
    apiKey,
  );
}

export function makeRouteResolver(
  localProviders: LocalProvider[] | null,
): (providerId: string, modelId: string) => ProxyRoute | undefined {
  return (providerId, modelId) => {
    const provider = localProviders?.find(lp => lp.id === providerId);
    const model = provider?.models.find(m => m.id === modelId);
    return provider && model ? localModelToRoute(provider, model) ?? undefined : undefined;
  };
}

export function resolveCatalogModelAliases(
  modelAliases: unknown,
  resolveRoute: (providerId: string, modelId: string) => ProxyRoute | undefined,
  catalogRoutes: readonly Pick<ProxyRoute, 'aliasId'>[] = [],
): ProxyModelAlias[] {
  const normalized = normalizeModelAliases(modelAliases);
  const catalogRouteIds = new Set(
    catalogRoutes.map(route => normalizeRouteLookupId(route.aliasId)),
  );
  return [
    ...normalized.accepted.map(({ alias, source, sources }): ProxyModelAlias => {
      const route = resolveRoute(alias.providerId, alias.modelId);
      const collidesWithCatalog = catalogRouteIds.has(
        normalizeRouteLookupId(alias.name),
      );
      const sourceNames = [...new Set(sources.map(entry => entry.name))];
      const daybreak = route
        ? resolveAliasDaybreak(alias, { ...route, modelId: alias.modelId })
        : { kind: 'off' as const };
      return {
        name: alias.name,
        ...(source.name === alias.name ? {} : { savedName: source.name }),
        ...(
          sourceNames.length === 1 && sourceNames[0] === alias.name
            ? {}
            : { sourceNames }
        ),
        routeId: route?.aliasId ?? modelAliasTarget(alias),
        ...(
          collidesWithCatalog
            ? { unavailableReason: 'conflicts with a catalog model id' }
            : !route
              ? { unavailableReason: 'target unavailable' }
              : daybreak.kind === 'unavailable'
                ? { unavailableReason: daybreak.reason }
                : daybreak.kind === 'on'
                  ? { accessPrograms: daybreak.accessPrograms }
                  : {}
        ),
      };
    }),
    ...normalized.rejections.map(rejection => ({
      name: canonicalModelAliasName(rejection.alias.name),
      ...(rejection.alias.name === canonicalModelAliasName(rejection.alias.name)
        ? {}
        : { savedName: rejection.alias.name }),
      unavailableReason: describeModelAliasRejection(rejection.reason),
    })),
  ];
}

/**
 * Daybreak aliases for a single-model launch. That launch answers every model id
 * it does not know with its one model, so without these entries a Daybreak alias
 * would be served without its program. An alias for the launched model gets its
 * program (or its refusal); one for any other model is refused, and so is a
 * saved name that normalization rejected while it asked for Daybreak in any
 * form (conflicting duplicates, a non-boolean `daybreak`).
 * Other aliases keep the single-model fallback they always had.
 */
export function singleModelDaybreakAliases(
  modelAliases: unknown,
  route: ProxyRoute,
  target: FavoriteModel,
): ProxyModelAlias[] {
  const normalized = normalizeModelAliases(modelAliases);
  const daybreakNames = new Set([
    ...normalized.aliases.filter(alias => alias.daybreak).map(alias => alias.name),
    ...normalized.rejected
      .filter(alias => alias.daybreak !== undefined && alias.daybreak !== false)
      .map(alias => canonicalModelAliasName(alias.name)),
  ]);
  if (daybreakNames.size === 0) return [];
  const resolveRoute = (providerId: string, modelId: string) => (
    providerId === target.providerId && modelId === target.modelId ? route : undefined
  );
  return resolveCatalogModelAliases(modelAliases, resolveRoute, [route])
    .filter(alias => daybreakNames.has(alias.name))
    .map(alias => (
      alias.unavailableReason === 'target unavailable'
        ? { ...alias, unavailableReason: `this launch serves only ${modelAliasTarget(target)}` }
        : alias
    ));
}

/**
 * Claude-specific catalog builder. Takes a `resolveRoute` function (not a
 * ResolveContext) and returns built ProxyRoute[] — does NOT delegate to
 * `buildFavoritesList` in `./favorites-resolver.ts` because the input/output
 * shapes are different (closure-based lookup vs. ResolveContext, ProxyRoute
 * vs. ResolvedFavorite). The dedup+cap pattern is duplicated here on purpose;
 * cross-surface shared resolution lives in `favorites-resolver.ts` and is
 * intended to be consumed by other call sites (Codex, Server) that need a
 * route-shape-agnostic intermediate result.
 */
export function buildCatalogRoutes(
  startingRoute: ProxyRoute,
  favorites: FavoriteModel[],
  resolveRoute: (providerId: string, modelId: string) => ProxyRoute | undefined,
  max = MAX_MODEL_CATALOG,
): { routes: ProxyRoute[]; droppedFavorites: FavoriteModel[] } {
  const droppedFavorites: FavoriteModel[] = [];
  const tail = favorites
    .map(fav => {
      const route = resolveRoute(fav.providerId, fav.modelId);
      if (!route) droppedFavorites.push(fav);
      return route;
    })
    .filter((route): route is ProxyRoute => route !== undefined);
  const routes = [
    startingRoute,
    ...tail.filter(route => route.aliasId !== startingRoute.aliasId),
  ].slice(0, max);
  return { routes, droppedFavorites };
}
