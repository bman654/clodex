import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { getAppHome, getWebToolsPath } from '../src/paths.js';
import { getProxyDebugLogPath } from '../src/trace-log.js';
import { readWebFetchRules } from '../src/web-tools.js';
import { post as postMessage } from './helpers/translated-gateways.js';
import { createLanguageModel } from '../src/provider-factory.js';
import { resolveProviderCredential } from '../src/env.js';
import { singleModelSdkRoute } from '../src/catalog.js';
import { startProxyCatalog } from '../src/proxy.js';
import { frameStatusCode, sdkUpstreamErrorDetails } from '../src/upstream-error.js';
import { APICallError } from 'ai';
import { generateAnthropicResponse } from '../src/sdk-adapter.js';
import { OAuthEndpointError } from '../src/oauth/refresh-http.js';
import { startServer } from '../src/server/router.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { localProvidersToServerModels } from '../src/provider-catalog.js';
import type { LocalProvider, LocalProviderModel } from '../src/types.js';

vi.mock('../src/provider-factory.js', async original => ({
  ...await original<typeof import('../src/provider-factory.js')>(),
  createLanguageModel: vi.fn(async (spec: unknown) => ({ spec })),
}));
vi.mock('../src/sdk-adapter.js', async original => ({
  ...await original<typeof import('../src/sdk-adapter.js')>(),
  generateAnthropicResponse: vi.fn(async (_model: unknown, _params: unknown, model: string) => ({
    id: 'msg_test', type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  })),
}));
vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredential: vi.fn(async () => 'fresh-token'),
}));

const model: LocalProviderModel = {
  id: 'gpt-6-sol', upstreamModelId: 'gpt-6-sol', name: 'GPT-6 Sol', family: 'gpt', brand: 'OpenAI',
  modelFormat: 'openai', npm: '@ai-sdk/openai', contextWindow: 272_000,
};

function provider(overrides: Partial<LocalProvider>): LocalProvider {
  return {
    id: 'chatgpt', name: 'ChatGPT', apiKey: 'launch-token', authType: 'oauth',
    authRef: 'keyring:oauth:provider:chatgpt', chatGptBackend: 'siwc', models: [model],
    ...overrides,
  };
}

function post(port: number, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: 'gpt-6-sol', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'x-api-key': token, 'user-agent': 'claude-cli/2.1.325 (external, cli)',
      },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject);
    req.end(body);
  });
}

afterEach(() => vi.clearAllMocks());

describe('single-model endpoint launch route', () => {
  it.each([
    ['Sign in with ChatGPT', provider({}), 'siwc'],
    ['the Codex sign-in', provider({ id: 'openai-oauth', authRef: 'keyring:oauth:provider:openai-oauth', chatGptBackend: 'codex' }), 'codex'],
  ])('carries %s\'s token source and backend', async (_label, lp, backend) => {
    const route = singleModelSdkRoute(lp, model, 'launch-token');
    expect(route.chatGptBackend).toBe(backend);
    expect(route.refreshToken).toEqual(expect.any(Function));
    await expect(route.refreshToken!()).resolves.toBe('fresh-token');
    expect(resolveProviderCredential).toHaveBeenLastCalledWith(lp.id, lp.authRef);
    await route.refreshToken!('rejected');
    expect(resolveProviderCredential).toHaveBeenLastCalledWith(lp.id, lp.authRef, undefined, { rejectedAccessToken: 'rejected' });
  });

  it('gives an API-key route no token source', () => {
    const route = singleModelSdkRoute(provider({ authType: 'api', authRef: 'keyring:provider:openai', chatGptBackend: undefined }), model, 'sk');
    expect(route.refreshToken).toBeUndefined();
  });

  // The gap this closes: the launch-time access token was dispatched for the whole
  // session. A Sign in with ChatGPT token lives one hour.
  it('dispatches the current token, not the one the launch started with', async () => {
    const route = singleModelSdkRoute(provider({}), model, 'launch-token');
    const handle = await startProxyCatalog([route], route.aliasId);
    try {
      expect(await post(handle.port, handle.token)).toBe(200);
    } finally {
      handle.close();
    }
    const spec = vi.mocked(createLanguageModel).mock.calls[0]![0];
    expect(spec).toMatchObject({ apiKey: 'fresh-token', chatGptBackend: 'siwc', authType: 'oauth' });
  });
});

describe('Sign in with ChatGPT error statuses', () => {
  it.each([
    ['subscription_sharing_user_not_eligible', 403],
    ['subscription_sharing_route_not_supported', 403],
    ['chatpass_v2_not_entitled', 403],
    ['subscription_sharing_unsupported_capability', 400],
    ['subscription_sharing_invalid_user', 401],
    ['subscription_sharing_usage_unavailable', 503],
    ['subscription_sharing_user_unavailable', 503],
    ['subscription_sharing_usage_limit_exceeded', 429],
  ])('%s maps to %i', (code, status) => {
    expect(frameStatusCode(code, code)).toBe(status);
  });

  it('classifies a mid-stream frame with the documented status, so eligibility is not retried', () => {
    const details = sdkUpstreamErrorDetails({
      type: 'error',
      sequence_number: 4,
      error: { type: 'invalid_request_error', code: 'subscription_sharing_user_not_eligible', message: 'not eligible' },
    });
    expect(details).toMatchObject({ statusCode: 403, isRetryable: false });
  });

  it('leaves the mirrored SDK rules alone for every other code', () => {
    expect(frameStatusCode('invalid_api_key', 'invalid_api_key')).toBe(400);
    expect(frameStatusCode('usage_limit_reached', 'usage_limit_reached')).toBe(429);
    expect(frameStatusCode('server_error', 'server_error')).toBe(500);
    // Exact codes only: a code that merely contains a listed one is not reclassified.
    expect(frameStatusCode('x_subscription_sharing_user_not_eligible', 'x_subscription_sharing_user_not_eligible')).toBe(500);
  });
});

describe('a refused token refresh tells the client why', () => {
  const REASON = 'ChatGPT sign-in has expired or was revoked (invalid_grant) — run clodex providers auth chatgpt';
  const refusal = () => new OAuthEndpointError(REASON, 400, 'invalid_grant');
  const unauthorized = (message = 'Unauthorized') => new APICallError({
    message, url: 'https://api.openai.com/v1/responses', requestBodyValues: {},
    statusCode: 401, responseBody: JSON.stringify({ error: { message } }),
  });

  function send(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; message: string }> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ model: 'gpt-6-sol', max_tokens: 8, stream: false, messages: [{ role: 'user', content: 'hi' }] });
      const req = http.request({
        hostname: '127.0.0.1', port, path, method: 'POST',
        headers: {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
          'user-agent': 'claude-cli/2.1.325 (external, cli)', ...headers,
        },
      }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, message: JSON.parse(text).error?.message ?? '' }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  async function viaLaunchGateway(): Promise<{ status: number; message: string }> {
    const route = singleModelSdkRoute(provider({}), model, 'launch-token');
    const handle = await startProxyCatalog([route], route.aliasId);
    try {
      return await send(handle.port, '/v1/messages', { 'x-api-key': handle.token });
    } finally {
      handle.close();
    }
  }

  async function viaServerGateway(): Promise<{ status: number; message: string }> {
    const handle = await startServer({
      host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
      catalog: createGatewayModelCatalog(localProvidersToServerModels([provider({})]), {}, []),
    });
    try {
      return await send(handle.port, '/anthropic/v1/messages', {});
    } finally {
      await handle.close();
    }
  }

  it.each([['the per-launch gateway', viaLaunchGateway], ['the clodex server', viaServerGateway]])(
    'puts the reason in the 401 when the pre-dispatch refresh is refused (%s)',
    async (_label, run) => {
      vi.mocked(resolveProviderCredential).mockRejectedValueOnce(refusal());
      const reply = await run();
      expect(reply.status).toBe(401);
      expect(reply.message).toContain(REASON);
      expect(generateAnthropicResponse).not.toHaveBeenCalled();
    },
  );

  it.each([['the per-launch gateway', viaLaunchGateway], ['the clodex server', viaServerGateway]])(
    'puts the reason in the error when the refresh after an upstream 401 is refused (%s)',
    async (_label, run) => {
      vi.mocked(resolveProviderCredential)
        .mockResolvedValueOnce('fresh-token')
        .mockRejectedValueOnce(refusal());
      vi.mocked(generateAnthropicResponse).mockRejectedValueOnce(unauthorized());
      const reply = await run();
      expect(reply.status).toBe(401);
      expect(reply.message).toContain('OAuth credential is unavailable');
      expect(reply.message).toContain(REASON);
      expect(resolveProviderCredential).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['usual route', 'assigned target', 'no rules', 'ordinary turn', 'unknown failure'])(
    'reports a refused refresh after a 401 according to the WebFetch route (%s)', async scenario => {
      const dest = { providerId: 'chatgpt', modelId: model.id };
      const route = { ...singleModelSdkRoute(provider({}), model, 'launch-token'), catalogModelId: model.id };
      const assigned = scenario === 'assigned target';
      const page = scenario !== 'ordinary turn';
      const active = scenario !== 'no rules';
      if (active) {
        mkdirSync(getAppHome(), { recursive: true });
        writeFileSync(getWebToolsPath(), JSON.stringify({
          rules: [{ source: dest, webFetch: dest }], unknownSource: assigned ? { webFetch: dest } : undefined,
        }));
      }
      const handle = await startProxyCatalog([route], route.aliasId, true, undefined, undefined, undefined, undefined,
        { webFetch: readWebFetchRules() });
      try {
        const echo = 'provider-marker Page-marker Question-marker secret-marker';
        vi.mocked(resolveProviderCredential).mockResolvedValueOnce('fresh-token')
          .mockRejectedValueOnce(scenario === 'unknown failure' ? new Error('internal-marker') : refusal());
        vi.mocked(generateAnthropicResponse).mockRejectedValueOnce(unauthorized(echo));
        const text = page ? 'Web page content:\n---\nPage-marker\n---\nQuestion-marker' : 'hi';
        const reply = await postMessage(handle.port, '/v1/messages', JSON.stringify({
          model: model.id, max_tokens: 8, tools: [], messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        }), { 'x-api-key': handle.token, 'user-agent': 'claude-cli/2.1.325' });
        expect(reply.status).toBe(assigned ? 400 : 401);
        expect(generateAnthropicResponse).toHaveBeenCalledOnce();
        expect(resolveProviderCredential).toHaveBeenCalledTimes(2);
        const message = JSON.parse(reply.text).error.message;
        if (page && active) expect(readFileSync(getProxyDebugLogPath(), 'utf8')).not.toMatch(/-marker/);
        if (assigned) {
          expect(message).toContain(`chatgpt:${model.id}`);
          expect(message).not.toMatch(/-marker/);
        } else expect(message).toContain(echo);
        if (scenario === 'unknown failure') expect(message).not.toContain('internal-marker');
        else expect(message).toContain(REASON);
      } finally {
        handle.close();
        if (active) rmSync(getWebToolsPath());
      }
    },
  );

  // The cause branch: the server wraps a refresh failure, and only an OAuthEndpointError
  // cause may lend the client its text.
  it('keeps an unexplained refresh failure after an upstream 401 generic on the clodex server', async () => {
    vi.mocked(resolveProviderCredential)
      .mockResolvedValueOnce('fresh-token')
      .mockRejectedValueOnce(new Error('keychain locked: /secret/path'));
    vi.mocked(generateAnthropicResponse).mockRejectedValueOnce(unauthorized());
    const reply = await viaServerGateway();
    expect(reply.status).toBe(401);
    expect(reply.message).not.toContain('/secret/path');
    expect(reply.message).not.toContain('OAuth credential is unavailable');
  });

  it('keeps an unexplained refresh failure generic, with no internal detail', async () => {
    vi.mocked(resolveProviderCredential).mockRejectedValueOnce(new Error('keychain locked: /secret/path'));
    const reply = await viaLaunchGateway();
    expect(reply.status).toBe(401);
    expect(reply.message).toBe('OAuth credential is unavailable');
  });
});
