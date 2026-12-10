// tests/proxy.test.ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aliasModelId, startProxy, startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { makeRouteResolver, resolveCatalogModelAliases } from '../src/catalog.js';
import { getProxyDebugLogPath } from '../src/trace-log.js';
import { anthropicMessagesEndpoint, estimateAnthropicInputTokens } from '../src/anthropic-endpoints.js';
import type { LocalProvider, ModelAlias } from '../src/types.js';
import { resetCompactPromptDriftWarningsForTests } from '../src/sdk-adapter.js';
import { installParentNoticeSink } from '../src/parent-notice.js';

/** POST JSON to a local proxy via node:http (avoids vi.stubGlobal('fetch') interception). */
function postToProxy(
  port: number,
  token: string,
  body: unknown,
  relayRequestId?: string,
  path = '/v1/messages',
  claudeSessionId?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          'Content-Length': Buffer.byteLength(payload),
          ...(relayRequestId ? { 'x-relay-request-id': relayRequestId } : {}),
          ...(claudeSessionId ? { 'x-claude-code-session-id': claudeSessionId } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('Anthropic endpoint routing', () => {
  it('matches messages and count_tokens exactly, including query strings', () => {
    expect(anthropicMessagesEndpoint('/v1/messages?beta=true')).toBe('messages');
    expect(anthropicMessagesEndpoint('/v1/messages/count_tokens?beta=true')).toBe('count_tokens');
    expect(anthropicMessagesEndpoint('/v1/messages/batches')).toBeNull();
    expect(anthropicMessagesEndpoint('/v1/messages-not-real')).toBeNull();
  });

  it('estimates only input-context fields', () => {
    const base = estimateAnthropicInputTokens({
      model: 'clodex:test:model',
      messages: [{ role: 'user', content: 'hello world' }],
    });
    expect(base).toBeGreaterThan(0);
    expect(estimateAnthropicInputTokens({
      model: 'a-different-model',
      stream: true,
      max_tokens: 128_000,
      messages: [{ role: 'user', content: 'hello world' }],
    })).toBe(base);
  });

  it('counts images at a flat vision estimate instead of base64 bytes/4', () => {
    const data = 'A'.repeat(400_000);
    const withImage = estimateAnthropicInputTokens({
      messages: [{ role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
        ] },
      ] }],
    });
    // bytes/4 on the raw payload alone would be ~100k tokens
    expect(withImage).toBeLessThan(5_000);
    expect(withImage).toBeGreaterThanOrEqual(1_600);
  });
});

describe('aliasModelId', () => {
  it('returns claude-* ids unchanged', () => {
    expect(aliasModelId('claude-sonnet-4', 'Anthropic')).toBe('claude-sonnet-4');
  });

  it('prefixes non-claude ids with anthropic-{providerId}__', () => {
    expect(aliasModelId('grok-4.3', 'xai')).toBe('anthropic-xai__grok-4.3');
  });

  it('uses stable provider id slug in alias', () => {
    expect(aliasModelId('deepseek-v4', 'go')).toBe('anthropic-go__deepseek-v4');
  });
});

describe('SDK anonymous route handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not reject empty upstream keys before SDK routing', async () => {
    const route: ProxyRoute = {
      aliasId: 'anthropic-kilo__tencent/hy3:free',
      realModelId: 'tencent/hy3:free',
      displayName: 'Tencent Hy3',
      upstreamUrl: '',
      apiKey: '',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-for-test',
      baseURL: 'https://api.kilo.ai/api/gateway',
      providerId: 'kilo',
    };

    const handle = await startProxyCatalog([route], route.aliasId, false);
    const res = await postToProxy(handle.port, handle.token, {
      model: route.aliasId,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    });

    handle.close();
    expect(res.status).toBe(502);
    expect(res.body).not.toContain('Missing API key');
  });

  it('forwards anonymous Anthropic routes without authentication headers', async () => {
    const route: ProxyRoute = {
      aliasId: 'anthropic-local__anonymous-model',
      realModelId: 'anonymous-model',
      displayName: 'Anonymous Model',
      upstreamUrl: 'https://anonymous.example',
      apiKey: '',
      authType: 'none',
      modelFormat: 'anthropic',
      providerId: 'local',
    };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        id: 'msg_anonymous',
        type: 'message',
        role: 'assistant',
        model: route.realModelId,
        content: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const headers = new Headers(init.headers);
      expect(headers.has('authorization')).toBe(false);
      expect(headers.has('x-api-key')).toBe(false);
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('forwards single-route anonymous messages and token counts without credential headers', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/messages/count_tokens')) {
        return new Response('{"input_tokens":17}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'msg_anonymous',
          type: 'message',
          role: 'assistant',
          model: 'anonymous-model',
          content: [],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxy(
      'https://anonymous.example',
      'anonymous-model',
      false,
      undefined,
      {
        providerId: 'local',
        authType: 'none',
        modelFormat: 'anthropic',
        headers: {
          Authorization: 'Bearer configured-value',
          Cookie: 'session=configured-value',
          'X-Auth-Token': 'configured-value',
          'X-Custom': 'preserved',
        },
      },
      '',
    );

    try {
      const messages = await postToProxy(handle.port, handle.token, {
        model: 'anonymous-model',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });
      const tokens = await postToProxy(handle.port, handle.token, {
        model: 'anonymous-model',
        messages: [{ role: 'user', content: 'count this' }],
      }, undefined, '/v1/messages/count_tokens');

      expect(messages.status).toBe(200);
      expect(tokens.status).toBe(200);
      expect(JSON.parse(tokens.body)).toEqual({ input_tokens: 17 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
      expect(calls.map(([url]) => url)).toEqual([
        'https://anonymous.example/v1/messages',
        'https://anonymous.example/v1/messages/count_tokens',
      ]);
      for (const [, init] of calls) {
        const headers = new Headers(init.headers);
        expect(headers.has('authorization')).toBe(false);
        expect(headers.has('x-api-key')).toBe(false);
        expect(headers.has('cookie')).toBe(false);
        expect(headers.has('x-auth-token')).toBe(false);
        expect(headers.get('x-custom')).toBe('preserved');
      }
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('answers count_tokens locally when the route declares no upstream support', async () => {
    // Speaking the Messages API does not imply implementing count_tokens.
    // Forwarding it to an upstream without the endpoint answers Claude Code's
    // token accounting with a 404 instead of a number, which is the failure
    // this capability exists to avoid.
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxy(
      'https://anonymous.example',
      'anonymous-model',
      false,
      undefined,
      {
        providerId: 'local',
        authType: 'none',
        modelFormat: 'anthropic',
        compatibility: { supportsCountTokens: false },
      },
      '',
    );

    try {
      const tokens = await postToProxy(handle.port, handle.token, {
        model: 'anonymous-model',
        messages: [{ role: 'user', content: 'count this' }],
      }, undefined, '/v1/messages/count_tokens');

      expect(tokens.status).toBe(200);
      expect(JSON.parse(tokens.body).input_tokens).toBeGreaterThan(0);
      // The point of the capability: upstream is never asked.
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });
});

describe('catalog model aliases', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects unresolved configured model ids without using the default route', async () => {
    const route: ProxyRoute = {
      aliasId: 'clodex:test:default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: 'https://default.example',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      providerId: 'test-provider',
    };
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog(
      [route],
      route.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [{ name: 'missing-route', routeId: 'clodex:test:not-a-route' }],
    );

    try {
      for (const testCase of [
        { model: 'clodex:test:unavailable-model', path: '/v1/messages' },
        { model: 'missing-route', path: '/v1/messages' },
        { model: 'missing-route[1m]', path: '/v1/messages' },
        { model: 'missing-route[1M]', path: '/v1/messages' },
        { model: 'models/missing-route[1m]', path: '/v1/messages' },
        { model: 'models/clodex:test:unavailable-model[1M]', path: '/v1/messages' },
        { model: 'missing-route', path: '/v1/messages/count_tokens' },
        { model: 'models/clodex:test:unavailable-model[1M]', path: '/v1/messages/count_tokens' },
      ]) {
        const response = await postToProxy(handle.port, handle.token, {
          model: testCase.model,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }, undefined, testCase.path);

        expect(response.status, `${testCase.path} ${testCase.model}`).toBe(400);
        expect(JSON.parse(response.body)).toEqual({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `Clodex model route '${testCase.model}' is unavailable. Run \`clodex models --list\` to inspect saved routes and aliases.`,
          },
        });
        expect(response.body).not.toContain('clodex patch');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('rejects unresolved canonical ids when model aliases are not configured', async () => {
    const route: ProxyRoute = {
      aliasId: 'clodex:test:default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: 'https://default.example',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      providerId: 'test-provider',
    };
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await startProxyCatalog([route], route.aliasId, false);

    try {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        const response = await postToProxy(handle.port, handle.token, {
          model: 'clodex:test:unavailable-model',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }, undefined, path);
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body).error.type).toBe('invalid_request_error');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('rejects a configured alias whose saved targets conflict instead of using the default route', async () => {
    const defaultRoute: ProxyRoute = {
      aliasId: 'clodex:test:default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: 'https://default.example',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      providerId: 'test-provider',
    };
    const firstRoute: ProxyRoute = {
      ...defaultRoute,
      aliasId: 'clodex:first:model-a',
      realModelId: 'model-a',
      displayName: 'Model A',
      upstreamUrl: 'https://first.example',
      providerId: 'first',
    };
    const secondRoute: ProxyRoute = {
      ...defaultRoute,
      aliasId: 'clodex:second:model-b',
      realModelId: 'model-b',
      displayName: 'Model B',
      upstreamUrl: 'https://second.example',
      providerId: 'second',
    };
    const routeByTarget = new Map([
      ['first:model-a', firstRoute],
      ['second:model-b', secondRoute],
    ]);
    const modelAliases = resolveCatalogModelAliases([
      { name: 'Orbit', providerId: 'first', modelId: 'model-a' },
      { name: 'ORBIT', providerId: 'second', modelId: 'model-b' },
    ], (providerId, modelId) => routeByTarget.get(`${providerId}:${modelId}`));
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await startProxyCatalog(
      [defaultRoute, firstRoute, secondRoute],
      defaultRoute.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      modelAliases,
    );

    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: 'orbit',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(response.status).toBe(400);
      const message = JSON.parse(response.body).error.message as string;
      expect(message).toContain('orbit');
      expect(message).toMatch(/conflict/i);
      expect(message).not.toContain('clodex patch');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('routes only the canonical alias and blocks every equivalent saved spelling', async () => {
    const defaultRoute: ProxyRoute = {
      aliasId: 'clodex:test:default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: 'https://default.example',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      providerId: 'test-provider',
    };
    const aliasRoute: ProxyRoute = {
      ...defaultRoute,
      aliasId: 'clodex:test:alias-model',
      realModelId: 'alias-model',
      displayName: 'Alias Model',
      upstreamUrl: 'https://alias.example',
    };
    const modelAliases = resolveCatalogModelAliases([
      { name: 'LuNa', providerId: 'test-provider', modelId: 'alias-model' },
      { name: 'LUNA', providerId: 'test-provider', modelId: 'alias-model' },
    ], (_providerId, modelId) => (
      modelId === 'alias-model' ? aliasRoute : undefined
    ));
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ type: 'message', model: 'alias-model' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const handle = await startProxyCatalog(
      [defaultRoute, aliasRoute],
      defaultRoute.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      modelAliases,
    );

    try {
      const canonical = await postToProxy(handle.port, handle.token, {
        model: 'luna',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });
      expect(canonical.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      for (const savedName of ['LuNa', 'LUNA']) {
        const blocked = await postToProxy(handle.port, handle.token, {
          model: savedName,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        });
        expect(blocked.status, savedName).toBe(400);
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });

  it('routes alias names to their target route without rewriting the requested model id', async () => {
    const defaultRoute: ProxyRoute = {
      aliasId: 'anthropic-test-provider__default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: '',
      apiKey: '',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-that-must-not-load',
      providerId: 'test-provider',
    };
    const providers: LocalProvider[] = [{
      id: 'Test-Provider',
      name: 'Test Provider',
      apiKey: 'provider-key',
      models: [{
        id: 'Solver-V1',
        name: 'Solver V1',
        family: 'test',
        brand: 'Other',
        modelFormat: 'anthropic',
        upstreamModelId: 'Solver-V1',
        baseUrl: 'https://upstream-solver.example',
        contextWindow: 1_000_000,
      }],
    }];
    const savedAliases: ModelAlias[] = [{
      name: 'sol',
      providerId: 'Test-Provider',
      modelId: 'Solver-V1',
    }];
    const resolveRoute = makeRouteResolver(providers);
    const aliasTarget = resolveRoute('Test-Provider', 'Solver-V1');
    const modelAliases = resolveCatalogModelAliases(savedAliases, resolveRoute);
    expect(aliasTarget?.aliasId).toBe('anthropic-test-provider__Solver-V1[1m]');
    expect(modelAliases).toEqual([{
      name: 'sol',
      routeId: 'anthropic-test-provider__Solver-V1[1m]',
    }]);
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'solver-v1', content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog(
      [defaultRoute, aliasTarget!],
      defaultRoute.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      modelAliases,
    );

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: 'sol',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      // Resolved to the alias target (not the default route's missing SDK → 502)
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(String(url)).toContain('upstream-solver.example');
      expect(JSON.parse(init.body as string).model).toBe('Solver-V1');

      // GET /v1/models/<alias> resolves too
      const modelLookup = await new Promise<number>((resolve, reject) => {
        http.get(
          { hostname: '127.0.0.1', port: handle.port, path: '/v1/models/sol' },
          res2 => { res2.resume(); resolve(res2.statusCode ?? 0); },
        ).on('error', reject);
      });
      expect(modelLookup).toBe(200);
    } finally {
      handle.close();
    }
  });

  it('does not echo the requested id when the request fell back to the default route', async () => {
    // A stock Claude id has no route here, so the default route answered.
    // Echoing the requested id would report a model the request never reached.
    const defaultRoute: ProxyRoute = {
      aliasId: 'anthropic-test-provider__default-model',
      realModelId: 'default-model',
      displayName: 'Default Model',
      upstreamUrl: 'https://upstream-default.example',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      npm: '@ai-sdk/anthropic',
      providerId: 'test-provider',
    };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'default-model', content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog([defaultRoute], defaultRoute.aliasId, false);
    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: 'claude-haiku-5-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });
      expect(res.status).toBe(200);
      // The upstream still receives the route's real model id.
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(init.body as string).model).toBe('default-model');
      // The response reports what actually answered, not what was asked for.
      const body = JSON.parse(res.body) as { model: string };
      expect(body.model).toBe('default-model');
      expect(body.model).not.toBe('claude-haiku-5-5');

      // Only a stock Claude id falls back. A bare unknown name, and an alias-shaped
      // `claude-` name, are refused without reaching the default route.
      for (const model of ['some-unconfigured-model', 'claude-review']) {
        const refused = await postToProxy(handle.port, handle.token, {
          model,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        });
        expect(refused.status, model).toBe(400);
        expect(JSON.parse(refused.body).error.message).toBe(
          `clodex does not serve '${model}': no model or alias by that name is configured (the alias may have been removed). Run \`clodex models --list\`.`,
        );
      }
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      handle.close();
    }
  });

  it('still echoes the requested id when an alias actually resolved', async () => {
    // The other half of the guard: adding `resolvedRoute &&` must not stop a
    // genuinely resolved alias from echoing, which is the behaviour the
    // override exists for.
    const providers: LocalProvider[] = [{
      id: 'Test-Provider',
      name: 'Test Provider',
      apiKey: 'provider-key',
      models: [{
        id: 'Solver-V1',
        name: 'Solver V1',
        family: 'test',
        brand: 'Other',
        modelFormat: 'anthropic',
        upstreamModelId: 'Solver-V1',
        baseUrl: 'https://upstream-solver.example',
        contextWindow: 1_000_000,
      }],
    }];
    const resolveRoute = makeRouteResolver(providers);
    const aliasTarget = resolveRoute('Test-Provider', 'Solver-V1')!;
    const modelAliases = resolveCatalogModelAliases(
      [{ name: 'sol', providerId: 'Test-Provider', modelId: 'Solver-V1' }],
      resolveRoute,
    );
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'Solver-V1', content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));

    const handle = await startProxyCatalog(
      [aliasTarget],
      aliasTarget.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      modelAliases,
    );
    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: 'sol',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });
      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { model: string }).model).toBe('sol');
    } finally {
      handle.close();
    }
  });

  it('ignores aliases whose target route is absent', async () => {
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: '',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-that-must-not-load',
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog(
      [route],
      route.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [{ name: 'ghost', routeId: 'clodex:test:not-a-route' }],
    );

    try {
      const status = await new Promise<number>((resolve, reject) => {
        http.get(
          { hostname: '127.0.0.1', port: handle.port, path: '/v1/models/ghost' },
          res2 => { res2.resume(); resolve(res2.statusCode ?? 0); },
        ).on('error', reject);
      });
      expect(status).toBe(404);
    } finally {
      handle.close();
    }
  });
});

describe('token counting', () => {
  it('returns a local estimate for translated OAuth routes before resolving credentials', async () => {
    const refreshToken = vi.fn(async () => {
      throw new Error('credential resolution must not run for local token counts');
    });
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: '',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-that-must-not-load',
      providerId: 'test-provider',
      authType: 'oauth',
      refreshToken,
    };
    const handle = await startProxyCatalog([route], route.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        messages: [{ role: 'user', content: 'count this context locally' }],
      }, undefined, '/v1/messages/count_tokens?beta=true');

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ input_tokens: expect.any(Number) });
      expect(JSON.parse(res.body).input_tokens).toBeGreaterThan(0);
      expect(refreshToken).not.toHaveBeenCalled();
    } finally {
      handle.close();
    }
  });

  it('forwards native Anthropic token counts with the real upstream model id', async () => {
    const fetchMock = vi.fn(async () => new Response('{"input_tokens":17}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const route: ProxyRoute = {
      aliasId: 'clodex:anthropic:sonnet',
      realModelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet',
      upstreamUrl: 'https://api.anthropic.com',
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      providerId: 'anthropic',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        messages: [{ role: 'user', content: 'count upstream' }],
      }, undefined, '/v1/messages/count_tokens');

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ input_tokens: 17 });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/messages/count_tokens',
        expect.objectContaining({
          body: expect.stringContaining('"model":"claude-sonnet-4-6"'),
        }),
      );
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  });
});

/**
 * The proxy's raw Anthropic relays stay silent about a request the client
 * abandoned, and that silence is keyed on `clientDisconnected` rather than on
 * `signal.aborted` — which is now true on the success path too. These pin the
 * other side of the guard: a client that is still connected must still be told
 * the upstream failed.
 */
describe('raw Anthropic relay error reporting', () => {
  const unreachable: ProxyRoute = {
    aliasId: 'anthropic-local__unreachable-model',
    realModelId: 'unreachable-model',
    displayName: 'Unreachable Model',
    // Port 1 refuses immediately, so the relay fails without a client leaving.
    upstreamUrl: 'http://127.0.0.1:1',
    apiKey: 'provider-key',
    modelFormat: 'anthropic',
    providerId: 'local',
  };

  it.each([
    ['messages', '/v1/messages'],
    ['count_tokens', '/v1/messages/count_tokens'],
  ] as const)('answers a connected client with 502 when the %s upstream is unreachable', async (_name, path) => {
    const handle = await startProxyCatalog([unreachable], unreachable.aliasId, false);
    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: unreachable.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }, undefined, path);

      expect(res.status).toBe(502);
      expect(res.body).toContain('error');
    } finally {
      handle.close();
    }
  });
});

describe('translated request cancellation', () => {
  it('aborts the SDK provider request and records translation cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-cancel-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    let upstreamReceivedResolve!: () => void;
    const upstreamReceived = new Promise<void>(resolve => { upstreamReceivedResolve = resolve; });
    let upstreamClosedResolve!: () => void;
    const upstreamClosed = new Promise<void>(resolve => { upstreamClosedResolve = resolve; });
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        upstreamReceivedResolve();
      });
      req.socket.once('close', upstreamClosedResolve);
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const payload = JSON.stringify({
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'cancel this request' }],
        stream: true,
      });
      const request = http.request({
        hostname: '127.0.0.1',
        port: handle.port,
        path: '/v1/messages',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${handle.token}`,
          'Content-Length': Buffer.byteLength(payload),
          'x-relay-request-id': 'req-cancel-1',
        },
      });
      request.on('error', () => {});
      request.end(payload);
      await upstreamReceived;
      request.destroy();
      await upstreamClosed;

      await vi.waitFor(() => {
        const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(entries).toContainEqual(expect.objectContaining({
          event: 'translation_cancelled',
          requestId: 'req-cancel-1',
          phase: 'translating',
        }));
      });
    } finally {
      handle.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('compact-prompt drift trace logging', () => {
  it('records every sighting on the default proxy translation route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-compact-drift-proxy-'));
    const debugLogPath = join(dir, 'debug.log');
    const notices: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-for-test',
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog(
      [route],
      route.aliasId,
      true,
      undefined,
      debugLogPath,
    );

    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{
          role: 'user',
          content: [
            'Return only plain text. Never invoke any tools.',
            '- Tool calls will be REJECTED and will waste your only turn — you will fail the task.',
          ].join('\n'),
        }],
        stream: false,
      });

      expect(response.status).toBe(502);
      expect(readFileSync(debugLogPath, 'utf8'))
        .toContain('possible Claude Code compact prompt drift: unknown-version');
      expect(notices).toHaveLength(1);
    } finally {
      handle.close();
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SDK translated error logging', () => {
  it('returns an HTTP error when request translation throws instead of leaving the client pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-translation-error-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: 'http://127.0.0.1:1/v1',
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: {},
        stream: true,
      }, 'req-translate-error');

      expect(res.status).toBe(502);
      expect(res.body).toContain('error');
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_failed',
        requestId: 'req-translate-error',
        phase: 'preparing_translation',
        sdkParts: 0,
        translatedBytes: 0,
      }));
    } finally {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves a pre-stream HTTP failure and logs the AI SDK response body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-error-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    const previousRequestPreview = process.env['CLODEX_LOG_REQUEST_PREVIEW'];
    process.env['CLODEX_LOG_REQUEST_PREVIEW'] = '1';
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(400, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ error: { message: 'translated request rejected', type: 'invalid_request_error' } }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }, 'req-error-1');

      expect(res.status).toBe(400);
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.body).toContain('translated request rejected');
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const errorEntry = entries.find(entry => entry.event === 'upstream_error');
      expect(errorEntry).toMatchObject({
        event: 'upstream_error',
        requestId: 'req-error-1',
        modelId: route.aliasId,
        provider: 'test-provider',
        route: 'translated',
        statusCode: 400,
        isRetryable: false,
        attemptCount: 1,
      });
      expect(errorEntry.errorContent).toContain('translated request rejected');
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_dispatched',
        requestId: 'req-error-1',
        phase: 'waiting_for_sdk',
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_started',
        requestId: 'req-error-1',
        lastPartType: 'start',
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_failed',
        requestId: 'req-error-1',
        lastPartType: 'error',
      }));
    } finally {
      if (previousRequestPreview === undefined) delete process.env['CLODEX_LOG_REQUEST_PREVIEW'];
      else process.env['CLODEX_LOG_REQUEST_PREVIEW'] = previousRequestPreview;
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('returns HTTP 429 with a clamped retry-after header after upstream rate limiting', async () => {
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(429, {
        'Content-Type': 'application/json',
        // retry-after-ms drives the AI SDK's internal backoff (1ms keeps the
        // SDK's own retries fast); retry-after is what clodex forwards to the
        // client, and 3600 must come out clamped to 60.
        'retry-after-ms': '1',
        'retry-after': '3600',
        'Connection': 'close',
      });
      res.end(JSON.stringify({ error: { message: 'rate limited, slow down', type: 'rate_limit_error' } }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:rate-limited-model',
      realModelId: 'rate-limited-model',
      displayName: 'Rate Limited Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });

      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.body).toContain('rate limited');
    } finally {
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  }, 20_000);

  it('records the bounded WebSocket transport code in the translation lifecycle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-transport-error-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Connection': 'close',
      });
      res.end(JSON.stringify({
        error: {
          type: 'transport_error',
          code: 'websocket_transport_error',
          message: 'transport unavailable',
        },
      }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'gpt-5.6-test',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'test transport failure' }],
        stream: true,
      }, 'req-transport-error');

      expect(res.status).toBe(400);
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_failed',
        requestId: 'req-transport-error',
        errorCode: 'websocket_transport_error',
      }));
    } finally {
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  /**
   * Stub the OpenAI Responses transport with a stream that has produced only
   * reasoning and then fails in-band — the exact frame shape the WebSocket
   * transport emits when the upstream socket drops mid-response, at the point
   * where Claude Code is still willing to retry (no visible content yet).
   */
  function stubMidStreamResponsesFailure(errorFrame: Record<string, unknown>): void {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      [
        'data: {"type":"response.created","response":{"id":"resp_1","created_at":1,"model":"gpt-5.6-test"}}',
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[]}}',
        'data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","summary_index":0,"delta":"thinking"}',
        `data: ${JSON.stringify(errorFrame)}`,
        '',
      ].join('\n\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));
  }

  const responsesRoute: ProxyRoute = {
    aliasId: 'clodex:test:responses-model',
    realModelId: 'gpt-5.6-test',
    displayName: 'Responses Model',
    upstreamUrl: '',
    apiKey: 'provider-key',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'test-provider',
  };

  function midStreamErrorFrames(body: string): Array<{ type: string; error: { type: string; message: string } }> {
    return body
      .split('\n\n')
      .filter(block => block.startsWith('event: error'))
      .map(block => JSON.parse(block.split('\n')[1]!.replace('data: ', '')));
  }

  function eventNames(body: string): string[] {
    return body.split('\n\n').filter(Boolean).map(block => block.split('\n')[0]!.replace('event: ', ''));
  }

  it('reports a mid-stream WebSocket transport drop as overloaded_error with the thinking block left open', async () => {
    stubMidStreamResponsesFailure({
      type: 'error',
      sequence_number: 3,
      error: {
        type: 'transport_error',
        code: 'websocket_transport_error',
        message: 'WebSocket closed (1006)',
        param: null,
      },
    });
    const handle = await startProxyCatalog([responsesRoute], responsesRoute.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: responsesRoute.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });

      // Output had already started, so the failure must arrive in-band, and
      // the thinking block must not be closed first: a completed content
      // block is what stops Claude Code from retrying the turn.
      expect(res.status).toBe(200);
      expect(res.body).toContain('"content_block":{"type":"thinking"');
      expect(eventNames(res.body)).toEqual([
        'message_start', 'content_block_start', 'content_block_delta', 'error',
      ]);
      const frames = midStreamErrorFrames(res.body);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toEqual({
        type: 'error',
        error: { type: 'overloaded_error', message: 'WebSocket closed (1006) (HTTP 500)' },
      });
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  }, 20_000);

  it('keeps api_error for a mid-stream provider failure that is not a transport drop', async () => {
    stubMidStreamResponsesFailure({
      type: 'error',
      sequence_number: 3,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'The server had an error while processing your request',
        param: null,
      },
    });
    const handle = await startProxyCatalog([responsesRoute], responsesRoute.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: responsesRoute.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });

      expect(res.status).toBe(200);
      expect(res.body).toContain('"content_block":{"type":"thinking"');
      expect(eventNames(res.body)).toEqual([
        'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'error',
      ]);
      const frames = midStreamErrorFrames(res.body);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.error.type).toBe('api_error');
    } finally {
      handle.close();
      vi.unstubAllGlobals();
    }
  }, 20_000);

  it('translates an OpenAI context overflow into an Anthropic prompt-too-long error', async () => {
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(400, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({
        error: {
          message: 'Your input exceeds the context window of this model. Please adjust your input and try again.',
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
        },
      }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:small-context',
      realModelId: 'small-context',
      displayName: 'Small Context Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
      contextWindow: 10,
    };
    const handle = await startProxyCatalog([route], route.aliasId, false);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'This prompt is too long.' }],
        stream: true,
      }, 'req-context-overflow');

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body) as {
        type: string;
        error: { type: string; message: string };
        request_id: string;
      };
      expect(body).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error' },
        request_id: 'req-context-overflow',
      });
      expect(body.error.message).toMatch(/^prompt is too long: \d+ tokens > 10 maximum$/);
    } finally {
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  }, 20_000);

  it('logs SDK input and translated output through successful stream completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-success-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'close' });
      res.end([
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"translated-model","choices":[{"index":0,"delta":{"role":"assistant","content":"hello"},"finish_reason":null}]}',
        '',
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"translated-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const requestBody = {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      };
      const countResponse = await postToProxy(
        handle.port,
        handle.token,
        requestBody,
        undefined,
        '/v1/messages/count_tokens',
      );
      const expectedInputTokens = JSON.parse(countResponse.body).input_tokens;
      const claudeSessionId = '00000000-0000-4000-8000-000000000003';
      const res = await postToProxy(
        handle.port,
        handle.token,
        requestBody,
        'req-success-1',
        '/v1/messages',
        claudeSessionId,
      );

      expect(res.status).toBe(200);
      expect(res.body).toContain('event: message_stop');
      const messageStartBlock = res.body
        .split('\n\n')
        .find(block => block.startsWith('event: message_start'))!;
      const messageStart = JSON.parse(messageStartBlock.split('\n')[1]!.replace('data: ', ''));
      expect(messageStart.message.usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      });
      const messageDeltaBlock = res.body
        .split('\n\n')
        .find(block => block.startsWith('event: message_delta'))!;
      const messageDelta = JSON.parse(messageDeltaBlock.split('\n')[1]!.replace('data: ', ''));
      expect(messageDelta.usage).toEqual({
        input_tokens: expectedInputTokens,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      });
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_dispatched',
        requestId: 'req-success-1',
        claudeSessionId,
        phase: 'waiting_for_sdk',
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_started',
        requestId: 'req-success-1',
        claudeSessionId,
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_completed',
        requestId: 'req-success-1',
        claudeSessionId,
        lastPartType: 'finish',
      }));
      const completed = entries.find(entry => entry.event === 'translation_completed');
      expect(completed.sdkParts).toBeGreaterThan(0);
      expect(completed.translatedBytes).toBeGreaterThan(0);
      expect(completed.translatedChunks).toBeGreaterThan(0);
    } finally {
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('emits keepalive pings while a tool-call argument is buffered with no downstream output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-keepalive-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    // A tool call whose arguments stream as many small deltas over ~800ms. The
    // adapter buffers every tool-input-delta and only flushes input_json_delta at
    // completion, so nothing is written downstream during that window — the exact
    // shape that tripped Claude Code's ~180s read-idle abort in production.
    const chunk = (delta: unknown, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'c', object: 'chat.completion.chunk', created: 1, model: 'translated-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        res.write(chunk(
          { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'myTool', arguments: '{"v":"' } }] },
          null,
        ));
        let emitted = 0;
        const argTimer = setInterval(() => {
          emitted += 1;
          if (emitted <= 32) {
            res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: 'a' } }] }, null));
            return;
          }
          clearInterval(argTimer);
          res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, null));
          res.write(chunk({}, 'tool_calls'));
          res.write('data: [DONE]\n\n');
          res.end();
        }, 25);
      });
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');

    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const prevKeepAlive = process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS;
    process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS = '100';
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'call a tool with a big argument' }],
        stream: true,
      }, 'req-keepalive-1');

      expect(res.status).toBe(200);
      // At least one ping must have been injected during the buffering window.
      const pingCount = res.body.split('event: ping').length - 1;
      expect(pingCount).toBeGreaterThanOrEqual(1);
      // The real tool input must still flush intact once the call completes, and
      // pings must not corrupt the surrounding SSE framing.
      expect(res.body).toContain('input_json_delta');
      expect(res.body).toContain('event: message_stop');
      // Pings are written to the wire but deliberately bypass onOutput, so they
      // are NOT counted in translation accounting: every real SSE frame carries
      // one `event:` line, and the surplus over translatedChunks is exactly the
      // pings — keeping diagnostic outputIdleMs honest about real buffering.
      const totalEventFrames = res.body.split('event: ').length - 1;
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const completed = entries.find(entry => entry.event === 'translation_completed');
      expect(completed?.lastPartType).toBe('finish');
      expect(totalEventFrames - completed.translatedChunks).toBe(pingCount);
    } finally {
      if (prevKeepAlive === undefined) delete process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS;
      else process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS = prevKeepAlive;
      handle.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('logs dispatch and completion for a non-streaming translated request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sdk-nonstream-'));
    const inferenceLogPath = join(dir, 'inference.jsonl');
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({
        id: 'chatcmpl-nonstream',
        object: 'chat.completion',
        created: 1,
        model: 'translated-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('test upstream did not bind');
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, inferenceLogPath);

    try {
      const res = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }, 'req-nonstream-1');

      expect(res.status).toBe(200);
      const entries = readFileSync(inferenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_dispatched',
        requestId: 'req-nonstream-1',
        phase: 'waiting_for_sdk',
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'translation_completed',
        requestId: 'req-nonstream-1',
        phase: 'waiting_for_sdk',
      }));
    } finally {
      handle.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('anthropic passthrough debug logging', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('logs upstream non-OK status and body', async () => {
    const route: ProxyRoute = {
      aliasId: 'claude-sonnet-4-6',
      realModelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet',
      upstreamUrl: 'https://api.anthropic.com',
      apiKey: 'oauth-token',
      modelFormat: 'anthropic',
      providerId: 'claude-code',
      authType: 'oauth',
      providerData: {},
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ error: { type: 'rate_limit_error', message: 'rate limit exceeded' } }),
    }));

    const handle = await startProxyCatalog([route], route.aliasId, true);
    const res = await postToProxy(handle.port, handle.token, {
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });

    handle.close();
    expect(res.status).toBe(429);
    const log = readFileSync(getProxyDebugLogPath(), 'utf8');
    expect(log).toContain('anthropic upstream 429');
    expect(log).toContain('rate limit exceeded');
  });

  it('forwards matching Claude Code OAuth session id in body metadata and header', async () => {
    const route: ProxyRoute = {
      aliasId: 'claude-sonnet-4-6',
      realModelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet',
      upstreamUrl: 'https://api.anthropic.com',
      apiKey: 'oauth-token',
      modelFormat: 'anthropic',
      providerId: 'claude-code',
      authType: 'oauth',
      providerData: {
        cliUserID: 'a'.repeat(64),
        accountUUID: '11111111-1111-4111-8111-111111111111',
      },
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ error: { type: 'rate_limit_error', message: 'rate limit exceeded' } }),
    }));

    const handle = await startProxyCatalog([route], route.aliasId, true);
    await postToProxy(handle.port, handle.token, {
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });

    handle.close();
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    const headers = init?.headers as Record<string, string>;
    const body = JSON.parse(String(init?.body)) as { metadata?: { user_id?: string } };
    const userId = JSON.parse(body.metadata!.user_id!) as { session_id: string };
    expect(headers['X-Claude-Code-Session-Id']).toBe(userId.session_id);
  });

  it('prepends Claude Code OAuth billing line to upstream system prompt', async () => {
    const route: ProxyRoute = {
      aliasId: 'claude-sonnet-4-6',
      realModelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet',
      upstreamUrl: 'https://api.anthropic.com',
      apiKey: 'oauth-token',
      modelFormat: 'anthropic',
      providerId: 'claude-code',
      authType: 'oauth',
      providerData: {
        cliUserID: 'a'.repeat(64),
        accountUUID: '11111111-1111-4111-8111-111111111111',
      },
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ type: 'message', content: [] }),
      text: async () => JSON.stringify({ type: 'message', content: [] }),
    }));

    const handle = await startProxyCatalog([route], route.aliasId, false);
    await postToProxy(handle.port, handle.token, {
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      system: [{ type: 'text', text: 'You are helpful.' }],
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    });

    handle.close();
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { system?: Array<{ type: string; text: string }> };
    expect(body.system?.[0]?.text).toBe('x-anthropic-billing-header: cc_version=2.1.195.0; cc_entrypoint=cli;');
    expect(body.system?.[1]?.text).toBe('You are helpful.');
  });
});

describe('OAuth route credential resolution', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('resolves the current token before dispatch and updates the route cache', async () => {
    const refreshToken = vi.fn(async () => 'fresh-oauth-token');
    const route: ProxyRoute = {
      aliasId: 'claude-oauth-route',
      realModelId: 'claude-oauth-route',
      displayName: 'OAuth Route',
      upstreamUrl: 'https://api.example.test',
      apiKey: 'stale-oauth-token',
      modelFormat: 'anthropic',
      providerId: 'oauth-provider',
      authType: 'oauth',
      providerData: {},
      refreshToken,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ type: 'message', content: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(response.status).toBe(200);
      expect(refreshToken).toHaveBeenCalledTimes(1);
      expect(route.apiKey).toBe('fresh-oauth-token');
      const [, init] = vi.mocked(fetch).mock.calls[0]!;
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        'Bearer fresh-oauth-token',
      );
    } finally {
      handle.close();
    }
  });

  it('rebuilds the translated SDK route and retries once after an OAuth 401', async () => {
    const refreshToken = vi.fn(async (rejectedAccessToken?: string) =>
      rejectedAccessToken === undefined
        ? 'rejected-oauth-token'
        : 'fresh-oauth-token',
    );
    const route: ProxyRoute = {
      aliasId: 'anthropic-oauth-provider__gpt-3-5-turbo-instruct',
      realModelId: 'gpt-3.5-turbo-instruct',
      displayName: 'OAuth Retry Route',
      upstreamUrl: '',
      apiKey: 'launch-token',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai',
      providerId: 'oauth-provider',
      authType: 'oauth',
      refreshToken,
    };
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('authorization');
        if (authorization === 'Bearer rejected-oauth-token') {
        return new Response(
            JSON.stringify({ error: { message: 'expired token' } }),
            {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
          return new Response(
          [
            'data: {"id":"chatcmpl-retry","object":"chat.completion.chunk","created":1,"model":"gpt-3.5-turbo-instruct","choices":[{"index":0,"delta":{"role":"assistant","content":"recovered"},"finish_reason":null}]}',
            'data: {"id":"chatcmpl-retry","object":"chat.completion.chunk","created":1,"model":"gpt-3.5-turbo-instruct","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
            'data: [DONE]',
            '',
          ].join('\n\n'),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        );
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(response.status).toBe(200);
      expect(response.body).toContain('recovered');
      expect(refreshToken).toHaveBeenNthCalledWith(1);
      expect(refreshToken).toHaveBeenNthCalledWith(2, 'rejected-oauth-token');
      expect(route.apiKey).toBe('fresh-oauth-token');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        fetchMock.mock.calls.map(([, init]) =>
          new Headers(init?.headers).get('authorization'),
        ),
      ).toEqual(['Bearer rejected-oauth-token', 'Bearer fresh-oauth-token']);
    } finally {
      handle.close();
    }
  });

  it('surfaces a second translated OAuth 401 without another retry', async () => {
    const refreshToken = vi.fn(async (rejectedAccessToken?: string) =>
      rejectedAccessToken === undefined
        ? 'rejected-oauth-token'
        : 'fresh-oauth-token',
    );
    const route: ProxyRoute = {
      aliasId: 'anthropic-oauth-provider__gpt-3-5-turbo-second-401',
      realModelId: 'gpt-3.5-turbo-instruct',
      displayName: 'OAuth Second 401 Route',
      upstreamUrl: '',
      apiKey: 'launch-token',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai',
      providerId: 'oauth-provider',
      authType: 'oauth',
      refreshToken,
    };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'expired token' } }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(response.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refreshToken).toHaveBeenCalledTimes(2);
      expect(route.apiKey).toBe('fresh-oauth-token');
    } finally {
      handle.close();
    }
  });

  it('refuses to retry a translated OAuth 401 with an unchanged token', async () => {
    const refreshToken = vi.fn(async (rejectedAccessToken?: string) =>
      rejectedAccessToken ?? 'rejected-oauth-token',
    );
    const route: ProxyRoute = {
      aliasId: 'anthropic-oauth-provider__gpt-3-5-turbo-unchanged',
      realModelId: 'gpt-3.5-turbo-instruct',
      displayName: 'OAuth Unchanged Token Route',
      upstreamUrl: '',
      apiKey: 'launch-token',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai',
      providerId: 'oauth-provider',
      authType: 'oauth',
      refreshToken,
    };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'expired token' } }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      const response = await postToProxy(handle.port, handle.token, {
        model: route.aliasId,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      });

      expect(response.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(refreshToken).toHaveBeenCalledTimes(2);
      expect(route.apiKey).toBe('rejected-oauth-token');
    } finally {
      handle.close();
    }
  });
});

describe('thread continuations on routes that cannot hold a thread', () => {
  // Claude Code sends only the messages after its anchor, with
  // thread:{type:"continue"}, trusting the server to hold the rest. Only
  // Anthropic's API reached by raw passthrough does.
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const passthrough = (upstreamUrl: string): ProxyRoute => ({
    aliasId: 'anthropic-opencode-go__qwen3.8-max',
    realModelId: 'qwen3.8-max',
    displayName: 'Qwen',
    upstreamUrl,
    apiKey: 'key',
    modelFormat: 'anthropic',
    providerId: 'opencode-go',
  });

  const continuation = (model: string) => ({
    model,
    max_tokens: 100,
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'step-one' }] }],
    thread: { type: 'continue', previous_message_id: 'msg_4c571f9f' },
  });

  const upstreamMessage = (id: string) => vi.fn(async () => new Response(
    JSON.stringify({ id, type: 'message', role: 'assistant', model: 'qwen3.8-max', content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  ));

  async function post(route: ProxyRoute, body: unknown) {
    const handle = await startProxyCatalog([route], route.aliasId, false);
    try {
      return await postToProxy(handle.port, handle.token, body);
    } finally {
      handle.close();
    }
  }

  it('refuses a continuation to a non-Anthropic passthrough upstream without forwarding it', async () => {
    const fetchMock = upstreamMessage('msg_unused');
    vi.stubGlobal('fetch', fetchMock);
    const route = passthrough('https://opencode.ai/zen/go');
    const res = await post(route, continuation(route.aliasId));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.error_code).toBe('thread_unsupported_request');
  });

  it('refuses a continuation on a translated route without calling the provider', async () => {
    const fetchMock = upstreamMessage('msg_unused');
    vi.stubGlobal('fetch', fetchMock);
    const route: ProxyRoute = {
      aliasId: 'anthropic-kilo__tencent/hy3:free',
      realModelId: 'tencent/hy3:free',
      displayName: 'Tencent Hy3',
      upstreamUrl: '',
      apiKey: '',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-for-test',
      baseURL: 'https://api.kilo.ai/api/gateway',
      providerId: 'kilo',
    };
    const res = await post(route, continuation(route.aliasId));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.error_code).toBe('thread_unsupported_request');
  });

  it('refuses a continuation on a translated route even when its upstream is Anthropic', async () => {
    // The SDK rebuilds the request and does not send `thread`, so even
    // Anthropic would receive only the fragment.
    const fetchMock = upstreamMessage('msg_unused');
    vi.stubGlobal('fetch', fetchMock);
    const route: ProxyRoute = {
      aliasId: 'anthropic-acme__claude-via-sdk',
      realModelId: 'claude-via-sdk',
      displayName: 'Claude via SDK',
      upstreamUrl: 'https://api.anthropic.com',
      apiKey: 'key',
      modelFormat: 'openai',
      npm: 'missing-sdk-provider-for-test',
      providerId: 'acme',
    };
    const res = await post(route, continuation(route.aliasId));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.error_code).toBe('thread_unsupported_request');
  });

  it.each([
    ['a user-text fragment', { messages: [{ role: 'user', content: 'Now apply the same rule to the next item.' }] }],
    ['a streaming request', { stream: true }],
    ['an anchor id without the msg_ prefix', { thread: { type: 'continue', previous_message_id: 'req-header-anchor' } }],
  ])('refuses a continuation carrying %s, whatever its content', async (_label, overrides) => {
    const fetchMock = upstreamMessage('msg_unused');
    vi.stubGlobal('fetch', fetchMock);
    const route = passthrough('https://opencode.ai/zen/go');
    const res = await post(route, { ...continuation(route.aliasId), ...overrides });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.error_code).toBe('thread_unsupported_request');
  });

  it('forwards a continuation to Anthropic with its thread intact and keeps its message id', async () => {
    const fetchMock = upstreamMessage('msg_01AnthropicOwn');
    vi.stubGlobal('fetch', fetchMock);
    const route = passthrough('https://api.anthropic.com');
    const res = await post(route, continuation(route.aliasId));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).thread).toEqual({ type: 'continue', previous_message_id: 'msg_4c571f9f' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).id).toBe('msg_01AnthropicOwn');
  });

  it('forwards a full-history thread create to a non-Anthropic upstream and replaces its msg_ id', async () => {
    const fetchMock = upstreamMessage('msg_8ed0ab5b-cb18-401d-aa24-f6b6d3b048e7');
    vi.stubGlobal('fetch', fetchMock);
    const route = passthrough('https://opencode.ai/zen/go');
    const create = {
      model: route.aliasId,
      max_tokens: 100,
      stream: false,
      messages: [
        { role: 'user', content: 'Run echo step-one.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo step-one' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'step-one' }] },
      ],
      thread: { type: 'create' },
    };
    const res = await post(route, create);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).messages).toHaveLength(3);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).id).toMatch(/^clodex_[0-9a-f]{32}$/);
  });
});
