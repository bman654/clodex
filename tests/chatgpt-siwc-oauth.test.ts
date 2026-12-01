import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSiwcPlanScope,
  buildSiwcAuthorizeUrl,
  loadOrCreateSiwcHostId,
  refreshSiwcAccessToken,
  resolveCallbackClientId,
  revokeSiwcRefreshToken,
  runSiwcBrowserFlow,
  siwcAccountPartition,
  siwcClientIdFromCredential,
  siwcHostIdPath,
} from '../src/oauth/chatgpt-siwc.js';
import { oauthCredentialShouldRefresh, refreshStoredOAuthCredential } from '../src/oauth/refresh.js';
import type { StoredOAuthCredential } from '../src/oauth/types.js';

const ISSUED = 'oaiapp_issued_client_1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke';

function jwt(claims: Record<string, unknown>): string {
  return `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function formBody(call: unknown[] | undefined): URLSearchParams {
  return new URLSearchParams(String((call?.[1] as RequestInit).body));
}

/** Drive the real loopback listener the way the browser does after consent. */
function hitCallback(authorizeUrl: string, query: (state: string) => string): Promise<number> {
  const authorize = new URL(authorizeUrl);
  const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
  const state = authorize.searchParams.get('state')!;
  return new Promise((resolve, reject) => {
    const request = http.get(`${redirect.origin}${redirect.pathname}?${query(state)}`, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode ?? 0));
    });
    request.once('error', reject);
  });
}

let home: string;
const prevHome = process.env.CLODEX_HOME;
const originalFetch = global.fetch;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-siwc-oauth-'));
  process.env.CLODEX_HOME = home;
  global.fetch = vi.fn();
});

afterEach(() => {
  global.fetch = originalFetch;
  if (prevHome === undefined) delete process.env.CLODEX_HOME;
  else process.env.CLODEX_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('authorize URL', () => {
  const base = {
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
    challenge: 'challenge-1',
    state: 'state-1',
    nonce: 'nonce-1',
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000',
  };

  it('registers a new client on a first sign-in', () => {
    const url = new URL(buildSiwcAuthorizeUrl(base));
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.openai.com/api/accounts/authorize');
    const q = url.searchParams;
    expect(q.get('client_id')).toBe('dynamic_agent_client');
    expect(q.get('agent_name_hint')).toBe('clodex');
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe('openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    expect(q.get('resource')).toBe('https://api.openai.com/v1');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toBe('challenge-1');
    expect(q.get('state')).toBe('state-1');
    expect(q.get('nonce')).toBe('nonce-1');
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
    expect(q.get('redirect_uri')).toBe(base.redirectUri);
  });

  it('re-authorizes the saved client without naming the app again', () => {
    const q = new URL(buildSiwcAuthorizeUrl({ ...base, clientId: ISSUED })).searchParams;
    expect(q.get('client_id')).toBe(ISSUED);
    expect(q.has('agent_name_hint')).toBe(false);
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
  });
});

describe('callback client id rules', () => {
  it('requires an issued client id on registration', () => {
    expect(() => resolveCallbackClientId(undefined, undefined)).toThrow('did not complete registration');
    expect(() => resolveCallbackClientId('dynamic_agent_client', undefined)).toThrow('unusable client id');
    expect(resolveCallbackClientId(ISSUED, undefined)).toBe(ISSUED);
  });

  it('refuses a re-authorization answered for another client, keeps the saved one otherwise', () => {
    expect(() => resolveCallbackClientId('oaiapp_other', ISSUED)).toThrow('different app registration');
    expect(resolveCallbackClientId(ISSUED, ISSUED)).toBe(ISSUED);
    expect(resolveCallbackClientId(undefined, ISSUED)).toBe(ISSUED);
  });
});

describe('plan scope check', () => {
  it('accepts a grant naming chatgpt.tokens.use.direct, from the response, the token claim or the callback', () => {
    expect(() => assertSiwcPlanScope({ access_token: 'opaque', scope: PLAN_SCOPE })).not.toThrow();
    expect(() => assertSiwcPlanScope({ access_token: jwt({ scope: PLAN_SCOPE }) })).not.toThrow();
    expect(() => assertSiwcPlanScope({ access_token: 'opaque' }, PLAN_SCOPE)).not.toThrow();
  });

  it('refuses a grant without plan usage, or with no scope at all', () => {
    expect(() => assertSiwcPlanScope({ access_token: 'opaque', scope: 'openid profile email offline_access' }))
      .toThrow('chatgpt.tokens.use.direct scope is missing');
    // The response's own scope wins over a more generous callback.
    expect(() => assertSiwcPlanScope({ access_token: 'opaque', scope: 'openid' }, PLAN_SCOPE))
      .toThrow('scope is missing');
    expect(() => assertSiwcPlanScope({ access_token: 'opaque' })).toThrow('scope is missing');
  });
});

describe('runSiwcBrowserFlow', () => {
  function tokenResponse(scope = PLAN_SCOPE) {
    return jsonResponse({
      access_token: jwt({ client_id: ISSUED, scope, sub: 'user-1' }),
      refresh_token: 'refresh-1',
      expires_in: 3600,
      scope,
      earliest_refresh_at: 1,
    });
  }

  it('registers, listens on 127.0.0.1, and exchanges with the issued client id and the same redirect', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenResponse());
    let seenUrl = '';
    const result = await runSiwcBrowserFlow(({ url }) => {
      seenUrl = url;
      void hitCallback(url, state => `code=code-1&state=${encodeURIComponent(state)}&scope=${encodeURIComponent(PLAN_SCOPE)}&iss=https%3A%2F%2Fauth.openai.com&client_id=${ISSUED}`);
    }, { ports: [0], timeoutMs: 2_000 });

    expect(result.clientId).toBe(ISSUED);
    const authorize = new URL(seenUrl).searchParams;
    const redirect = new URL(authorize.get('redirect_uri')!);
    expect(redirect.hostname).toBe('127.0.0.1');
    expect(redirect.pathname).toBe('/auth/callback');
    expect(authorize.get('client_id')).toBe('dynamic_agent_client');
    expect(authorize.get('ext_agent_host_id')).toBe(loadOrCreateSiwcHostId());

    const [exchangeUrl] = vi.mocked(global.fetch).mock.calls[0]!;
    expect(exchangeUrl).toBe('https://auth.openai.com/api/accounts/oauth/token');
    const body = formBody(vi.mocked(global.fetch).mock.calls[0]);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: ISSUED,
      code: 'code-1',
      code_verifier: expect.any(String),
      redirect_uri: authorize.get('redirect_uri'),
      resource: 'https://api.openai.com/v1',
    });
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'))
      .toBe(authorize.get('code_challenge'));
  });

  it('re-authorizes a saved client and exchanges with it when the callback names none', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenResponse());
    let seenUrl = '';
    const result = await runSiwcBrowserFlow(({ url }) => {
      seenUrl = url;
      void hitCallback(url, state => `code=code-2&state=${encodeURIComponent(state)}`);
    }, { savedClientId: ISSUED, ports: [0], timeoutMs: 2_000 });
    expect(new URL(seenUrl).searchParams.get('client_id')).toBe(ISSUED);
    expect(new URL(seenUrl).searchParams.has('agent_name_hint')).toBe(false);
    expect(result.clientId).toBe(ISSUED);
    expect(formBody(vi.mocked(global.fetch).mock.calls[0]).get('client_id')).toBe(ISSUED);
  });

  it.each([
    ['a registration callback without a client id', undefined, (s: string) => `code=c&state=${s}`, 'did not complete registration'],
    ['a re-authorization answered for another client', ISSUED, (s: string) => `code=c&state=${s}&client_id=oaiapp_other`, 'different app registration'],
    ['a denied consent', undefined, (s: string) => `error=access_denied&state=${s}`, 'access denied'],
  ])('stops before any exchange on %s', async (_label, savedClientId, query, message) => {
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => query(encodeURIComponent(state)));
    }, { savedClientId, ports: [0], timeoutMs: 2_000 })).rejects.toThrow(message);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('points a failed re-authorization at a fresh registration, printing the error safely', async () => {
    const error = await runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `error=${encodeURIComponent('invalid_client\n\u001b[31mspoof')}&state=${encodeURIComponent(state)}`);
    }, { savedClientId: ISSUED, ports: [0], timeoutMs: 2_000 }).catch(err => err as Error);
    expect(error.message).toContain('ChatGPT sign-in failed: invalid_client');
    expect(error.message).toContain('clodex providers auth chatgpt --new-registration');
    expect(error.message).toContain('appear twice');
    expect(error.message).not.toMatch(/[\u0000-\u001f]/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refuses a sign-in whose grant cannot spend the plan', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenResponse('openid profile email offline_access resource.invoke'));
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { ports: [0], timeoutMs: 2_000 })).rejects.toThrow('scope is missing');
  });

  it('falls back to another port when the preferred one is taken', async () => {
    const blocker = net.createServer();
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
    const busy = (blocker.address() as net.AddressInfo).port;
    try {
      vi.mocked(global.fetch).mockResolvedValueOnce(tokenResponse());
      let port = 0;
      await runSiwcBrowserFlow(({ url }) => {
        port = Number(new URL(new URL(url).searchParams.get('redirect_uri')!).port);
        void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      }, { ports: [busy, 0], timeoutMs: 2_000 });
      expect(port).not.toBe(busy);
      expect(port).toBeGreaterThan(0);
    } finally {
      blocker.close();
    }
  });
});

describe('refresh', () => {
  it('refreshes with the issued client id and resource, and never sends a scope', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }));
    await expect(refreshSiwcAccessToken('r1', ISSUED)).resolves.toMatchObject({ access_token: 'a2' });
    const [url] = vi.mocked(global.fetch).mock.calls[0]!;
    expect(url).toBe('https://auth.openai.com/api/accounts/oauth/token');
    expect(Object.fromEntries(formBody(vi.mocked(global.fetch).mock.calls[0]))).toEqual({
      grant_type: 'refresh_token',
      client_id: ISSUED,
      refresh_token: 'r1',
      resource: 'https://api.openai.com/v1',
    });
  });

  it.each([
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
  ])('names %s and the re-sign-in command, without echoing the body', async code => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({
      error: code,
      error_description: 'secret-looking detail r1',
    }, 400));
    const error = await refreshSiwcAccessToken('r1', ISSUED).catch(err => err as Error);
    expect(error.message).toContain(`(${code})`);
    expect(error.message).toContain('clodex providers auth chatgpt');
    expect(error.message).not.toContain('secret-looking');
  });

  it('reports invalid_client as a registration problem', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ error: 'invalid_client' }, 401));
    await expect(refreshSiwcAccessToken('r1', ISSUED)).rejects.toThrow('app registration (invalid_client)');
  });

  it('leaves a transient failure as a plain failure, not a re-sign-in', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ error: 'server_error' }, 500));
    const error = await refreshSiwcAccessToken('r1', ISSUED).catch(err => err as Error);
    expect(error.message).toBe('ChatGPT token refresh failed (500): server_error');
  });
});

describe('refresh dispatch by provider', () => {
  const expiring = (providerData?: Record<string, unknown>, access = 'opaque'): StoredOAuthCredential => ({
    type: 'oauth', access, refresh: 'r1', expires: Date.now() - 1, ...(providerData ? { providerData } : {}),
  });

  it('refreshes a chatgpt credential against the SIWC endpoint as its issued client, keeping providerData', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }));
    const refreshed = await refreshStoredOAuthCredential('chatgpt', expiring({ clientId: ISSUED }));
    expect(vi.mocked(global.fetch).mock.calls[0]![0]).toBe('https://auth.openai.com/api/accounts/oauth/token');
    expect(formBody(vi.mocked(global.fetch).mock.calls[0]).get('client_id')).toBe(ISSUED);
    expect(refreshed).toMatchObject({ access: 'a2', refresh: 'r2', providerData: { clientId: ISSUED } });
  });

  it('falls back to the access token client_id claim, never the Codex client', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a2', expires_in: 3600 }));
    await refreshStoredOAuthCredential('chatgpt', expiring(undefined, jwt({ client_id: 'oaiapp_from_claim' })));
    expect(formBody(vi.mocked(global.fetch).mock.calls[0]).get('client_id')).toBe('oaiapp_from_claim');
  });

  it('refuses to refresh a chatgpt credential with no issued client id', async () => {
    await expect(refreshStoredOAuthCredential('chatgpt', expiring())).rejects.toThrow('no issued client id');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('keeps the Codex sign-in on its own endpoint and client (unchanged)', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a2', expires_in: 3600 }));
    await refreshStoredOAuthCredential('openai-oauth', expiring({ clientId: ISSUED }));
    expect(vi.mocked(global.fetch).mock.calls[0]![0]).toBe('https://auth.openai.com/oauth/token');
    const body = formBody(vi.mocked(global.fetch).mock.calls[0]);
    expect(body.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
    expect(body.has('resource')).toBe(false);
  });

  it('refreshes a chatgpt token proactively from its JWT expiry', () => {
    const access = jwt({ exp: Math.floor(Date.now() / 1000) + 30 });
    expect(oauthCredentialShouldRefresh({ access, expires: Date.now() + 3_600_000 }, 'chatgpt')).toBe(true);
    expect(oauthCredentialShouldRefresh({ access, expires: Date.now() + 3_600_000 }, 'custom-oauth')).toBe(false);
  });
});

describe('stored identity', () => {
  it('reads the issued client id from providerData before the token claim', () => {
    expect(siwcClientIdFromCredential({ access: jwt({ client_id: 'oaiapp_claim' }), providerData: { clientId: ISSUED } }))
      .toBe(ISSUED);
    expect(siwcClientIdFromCredential({ access: jwt({ client_id: 'oaiapp_claim' }) })).toBe('oaiapp_claim');
    expect(siwcClientIdFromCredential({ access: jwt({ client_id: 'dynamic_agent_client' }) })).toBeUndefined();
    expect(siwcClientIdFromCredential({ access: 'opaque' })).toBeUndefined();
  });

  it('partitions WebSocket chains by the token client id, then sub', () => {
    expect(siwcAccountPartition(jwt({ client_id: 'oaiapp_a', sub: 'u' }))).toBe('oaiapp_a');
    expect(siwcAccountPartition(jwt({ client_id: 'oaiapp_b', sub: 'u' }))).toBe('oaiapp_b');
    expect(siwcAccountPartition(jwt({ sub: 'user-9' }))).toBe('user-9');
    expect(siwcAccountPartition('opaque')).toBeUndefined();
  });
});

describe('host id', () => {
  it('is created once, 0600, as a urn:uuid, and reused afterwards', () => {
    const path = siwcHostIdPath();
    expect(path).toBe(join(home, 'chatgpt-host-id'));
    expect(existsSync(path)).toBe(false);
    const first = loadOrCreateSiwcHostId();
    expect(first).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(readFileSync(path, 'utf8').trim()).toBe(first);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateSiwcHostId()).toBe(first);
  });

  it('replaces a file that holds no valid id', () => {
    loadOrCreateSiwcHostId();
    writeFileSync(siwcHostIdPath(), 'not-an-id\n');
    const replaced = loadOrCreateSiwcHostId();
    expect(replaced).toMatch(/^urn:uuid:/);
    expect(readFileSync(siwcHostIdPath(), 'utf8').trim()).toBe(replaced);
  });
});

describe('revocation', () => {
  it('discovers the endpoint and revokes the refresh token as the issued client', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(revokeSiwcRefreshToken('r1', ISSUED)).resolves.toBe(true);
    expect(vi.mocked(global.fetch).mock.calls[0]![0]).toBe('https://auth.openai.com/.well-known/openid-configuration');
    expect(vi.mocked(global.fetch).mock.calls[1]![0]).toBe('https://auth.openai.com/oauth/revoke');
    expect(Object.fromEntries(formBody(vi.mocked(global.fetch).mock.calls[1]))).toEqual({
      token: 'r1',
      token_type_hint: 'refresh_token',
      client_id: ISSUED,
    });
  });

  it.each([
    ['a revocation endpoint on another host', () => {
      vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://evil.example/revoke' }));
    }],
    ['a failed discovery', () => {
      vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({}, 500));
    }],
    ['a refused revocation', () => {
      vi.mocked(global.fetch)
        .mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))
        .mockResolvedValueOnce(jsonResponse({ error: 'invalid_client' }, 401));
    }],
    ['a network failure', () => {
      vi.mocked(global.fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
    }],
  ])('reports false, never throws, on %s', async (_label, stage) => {
    stage();
    await expect(revokeSiwcRefreshToken('r1', ISSUED)).resolves.toBe(false);
    // Nothing is ever sent to a host other than auth.openai.com.
    for (const [url] of vi.mocked(global.fetch).mock.calls) {
      expect(new URL(String(url)).host).toBe('auth.openai.com');
    }
  });
});

// ── Review round 2 ──────────────────────────────────────────────────────────

/** Like hitCallback, but returns the page body too. */
function hitCallbackPage(authorizeUrl: string, query: (state: string) => string): Promise<{ status: number; body: string }> {
  const authorize = new URL(authorizeUrl);
  const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
  const state = authorize.searchParams.get('state')!;
  return new Promise((resolve, reject) => {
    const request = http.get(`${redirect.origin}${redirect.pathname}?${query(state)}`, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.once('error', reject);
  });
}

function rawRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${requestLine}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
}

const tokenOk = () => jsonResponse({
  access_token: jwt({ client_id: ISSUED, scope: PLAN_SCOPE }), refresh_token: 'refresh-1', expires_in: 3600, scope: PLAN_SCOPE,
});

describe('sign-in security guards', () => {
  it('answers a callback with the wrong state 400 and keeps waiting without exchanging', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
    let wrong = 0;
    await runSiwcBrowserFlow(({ url }) => {
      void (async () => {
        wrong = (await hitCallbackPage(url, () => `code=evil&state=not-the-state&client_id=${ISSUED}`)).status;
        expect(global.fetch).not.toHaveBeenCalled();
        await hitCallbackPage(url, state => `code=good&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      })();
    }, { ports: [0], timeoutMs: 2_000 });
    expect(wrong).toBe(400);
    expect(vi.mocked(global.fetch)).toHaveBeenCalledOnce();
    expect(formBody(vi.mocked(global.fetch).mock.calls[0]).get('code')).toBe('good');
  });

  it('never echoes a failed exchange body', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant', error_description: 'MARKER-secret r1' }, 400));
    const error = await runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { ports: [0], timeoutMs: 2_000 }).catch(err => err as Error);
    expect(error.message).toBe('ChatGPT token exchange failed (400): invalid_grant');
    expect(error.message).not.toContain('MARKER');
  });

  const hostileCodes = [
    ['control characters', 'invalid_grant\u001b[31m'],
    ['more than 64 characters', 'x'.repeat(65)],
    ['spaces', 'invalid grant'],
  ] as const;
  const bodyShapes = [
    ['flat', (code: string) => ({ error: code })],
    ['nested', (code: string) => ({ error: { message: 'm', type: 'invalid_request_error', code } })],
    ['top-level', (code: string) => ({ code, message: 'm' })],
  ] as const;
  it.each(bodyShapes.flatMap(([shape, body]) => hostileCodes.map(([label, code]) => [shape, label, body(code)] as const)))(
    'does not print an error code in the %s shape with %s', async (_shape, _label, body) => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse(body, 400));
    const error = await refreshSiwcAccessToken('r1', ISSUED).catch(err => err as Error);
    expect(error.message).toBe('ChatGPT token refresh failed (400)');
  });

  it.each([
    ['RFC 6749 flat', { error: 'refresh_token_reused' }],
    ['OpenAI API envelope', { error: { message: 'gone', type: 'invalid_request_error', param: null, code: 'refresh_token_reused' } }],
    ['top-level code', { code: 'refresh_token_reused', message: 'gone' }],
  ])('reads the terminal error code from the %s shape', async (_label, body) => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse(body, 401));
    await expect(refreshSiwcAccessToken('r1', ISSUED)).rejects.toThrow(
      'ChatGPT sign-in has expired or was revoked (refresh_token_reused) — run clodex providers auth chatgpt',
    );
  });

  it('names the slot in the terminal re-sign-in hint', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 400));
    await expect(refreshSiwcAccessToken('r1', ISSUED, 'work')).rejects.toThrow(
      '(invalid_grant) — run clodex providers auth chatgpt --account work',
    );
  });

  it('sends a fresh nonce on every sign-in', async () => {
    const nonces: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
      await runSiwcBrowserFlow(({ url }) => {
        nonces.push(new URL(url).searchParams.get('nonce')!);
        void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      }, { ports: [0], timeoutMs: 2_000 });
    }
    expect(nonces[0]).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(nonces[1]).not.toBe(nonces[0]);
  });

  // Bound to loopback, not a wildcard: a host on the network must not reach the listener.
  const external = Object.values(networkInterfaces()).flat()
    .find(address => address && address.family === 'IPv4' && !address.internal)?.address;
  it.skipIf(!external)('refuses a connection on a non-loopback address of this host', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
    let outcome = '';
    await runSiwcBrowserFlow(({ url }) => {
      const port = Number(new URL(new URL(url).searchParams.get('redirect_uri')!).port);
      void (async () => {
        outcome = await new Promise<string>(resolve => {
          const socket = net.connect(port, external!);
          // macOS drops (rather than refuses) a SYN to a loopback-only port on its own address.
          const timer = setTimeout(() => { socket.destroy(); resolve('no answer'); }, 500);
          socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('connected'); });
          socket.once('error', error => { clearTimeout(timer); resolve((error as NodeJS.ErrnoException).code ?? 'error'); });
        });
        await hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      })();
    }, { ports: [0], timeoutMs: 2_000 });
    expect(outcome).not.toBe('');
    expect(outcome).not.toBe('connected');
  });

  it('answers a request target the URL parser rejects with 400 instead of crashing', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
    let reply = '';
    await runSiwcBrowserFlow(({ url }) => {
      const port = Number(new URL(new URL(url).searchParams.get('redirect_uri')!).port);
      void (async () => {
        reply = await rawRequest(port, 'GET // HTTP/1.1');
        await hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      })();
    }, { ports: [0], timeoutMs: 2_000 });
    expect(reply).toMatch(/^HTTP\/1\.1 400/);
  });

  it.each([
    ['the code exchange', async () => {
      vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
      await runSiwcBrowserFlow(({ url }) => {
        void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      }, { ports: [0], timeoutMs: 2_000 });
    }],
    ['a refresh', async () => {
      vi.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ access_token: 'a', expires_in: 3600 }));
      await refreshSiwcAccessToken('r1', ISSUED);
    }],
    ['a revocation', async () => {
      vi.mocked(global.fetch)
        .mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      await revokeSiwcRefreshToken('r1', ISSUED);
    }],
  ])('refuses to follow a redirect on %s, which would re-send the form', async (_label, run) => {
    await run();
    const post = vi.mocked(global.fetch).mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect((post![1] as RequestInit).redirect).toBe('error');
  });

  it('does not revoke on a re-authorization whose plan scope is missing: the slot\'s sign-in shares that grant', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({ access_token: 'opaque', refresh_token: 'refresh-no-plan', expires_in: 3600, scope: 'openid' }));
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { savedClientId: ISSUED, ports: [0], timeoutMs: 2_000 })).rejects.toThrow('scope is missing');
    expect(vi.mocked(global.fetch)).toHaveBeenCalledOnce();
  });

  // --new-registration: the slot still holds a sign-in of `heldClientId`.
  it('does not revoke when a new registration hands back the client the slot still holds', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({ access_token: 'opaque', refresh_token: 'refresh-no-plan', expires_in: 3600, scope: 'openid' }));
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { heldClientId: ISSUED, ports: [0], timeoutMs: 2_000 })).rejects.toThrow('scope is missing');
    expect(vi.mocked(global.fetch)).toHaveBeenCalledOnce();
  });

  it('revokes a refused new registration whose client differs from the one the slot holds', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({ access_token: 'opaque', refresh_token: 'refresh-no-plan', expires_in: 3600, scope: 'openid' }))
      .mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { heldClientId: 'oaiapp_previous_registration', ports: [0], timeoutMs: 2_000 })).rejects.toThrow('scope is missing');
    expect(vi.mocked(global.fetch).mock.calls[2]![0]).toBe('https://auth.openai.com/oauth/revoke');
  });

  it('revokes the just-issued grant of a new registration when the plan scope is missing', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({ access_token: 'opaque', refresh_token: 'refresh-no-plan', expires_in: 3600, scope: 'openid' }))
      .mockResolvedValueOnce(jsonResponse({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
    }, { ports: [0], timeoutMs: 2_000 })).rejects.toThrow('scope is missing');
    expect(vi.mocked(global.fetch).mock.calls[2]![0]).toBe('https://auth.openai.com/oauth/revoke');
    expect(Object.fromEntries(formBody(vi.mocked(global.fetch).mock.calls[2]))).toMatchObject({
      token: 'refresh-no-plan', client_id: ISSUED,
    });
  });
});

describe('browser page and re-authorization failures', () => {
  it.each([
    ['a timeout after a callback with another state', async (url: string) => {
      await hitCallback(url, () => `code=c&state=not-this-flow&client_id=${ISSUED}`);
    }, 100],
    ['an error redirect ending in a full stop', async (url: string) => {
      await hitCallback(url, state => `error=${encodeURIComponent('Refused.')}&state=${encodeURIComponent(state)}`);
    }, 2_000],
  ])('joins the re-authorization hint to %s with one full stop', async (_label, act, timeoutMs) => {
    const error = await runSiwcBrowserFlow(({ url }) => { void act(url); }, {
      savedClientId: ISSUED, ports: [0], timeoutMs,
    }).catch(err => err as Error);
    expect(error.message).toContain(' If signing in again keeps failing');
    expect(error.message).not.toMatch(/\.\./);
  });

  it('says re-signing in reuses the registration, and that the earlier entry can be disabled', async () => {
    const error = await runSiwcBrowserFlow(() => {}, { savedClientId: ISSUED, ports: [0], timeoutMs: 50 })
      .catch(err => err as Error);
    expect(error.message).toContain('If signing in again keeps failing');
    expect(error.message).toContain('the earlier entry can be disabled there');
    expect(error.message).not.toContain('disconnected');
  });

  it('shows a neutral page, not a success claim, before the exchange and scope check have run', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
    let page = '';
    await runSiwcBrowserFlow(({ url }) => {
      void hitCallbackPage(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`)
        .then(reply => { page = reply.body; });
    }, { ports: [0], timeoutMs: 2_000 });
    await vi.waitFor(() => expect(page).not.toBe(''));
    expect(page).toContain('Sign-in received');
    expect(page).not.toContain('Authentication successful');
  });

  it.each([
    ['a different client id', (s: string) => `code=c&state=${s}&client_id=oaiapp_other`],
    ['an error redirect', (s: string) => `error=invalid_client&state=${s}`],
    ['access denied', (s: string) => `error=access_denied&state=${s}`],
  ])('points a failed re-authorization (%s) at --new-registration for that slot', async (_label, query) => {
    const error = await runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => query(encodeURIComponent(state)));
    }, { savedClientId: ISSUED, account: 'work', ports: [0], timeoutMs: 2_000 }).catch(err => err as Error);
    expect(error.message).toContain('clodex providers auth chatgpt --account work --new-registration');
    expect(error.message).toContain('appear twice');
  });

  it('points a re-authorization that never returns at --new-registration, and a registration not', async () => {
    const reauth = await runSiwcBrowserFlow(() => {}, { savedClientId: ISSUED, ports: [0], timeoutMs: 50 })
      .catch(err => err as Error);
    expect(reauth.message).toMatch(/^OAuth timeout/);
    expect(reauth.message).toContain('clodex providers auth chatgpt --new-registration');
    const registration = await runSiwcBrowserFlow(() => {}, { ports: [0], timeoutMs: 50 }).catch(err => err as Error);
    expect(registration.message).toMatch(/^OAuth timeout/);
    expect(registration.message).not.toContain('--new-registration');
  });

  it('does not point a registration at --new-registration', async () => {
    const error = await runSiwcBrowserFlow(({ url }) => {
      void hitCallback(url, state => `error=access_denied&state=${encodeURIComponent(state)}`);
    }, { ports: [0], timeoutMs: 2_000 }).catch(err => err as Error);
    expect(error.message).not.toContain('--new-registration');
  });
});

describe('production callback ports', () => {
  // No `ports` option: this exercises the shipped default, which must fall back to an
  // ephemeral port when 1455 is taken (by another sign-in, or `codex login`).
  it('falls back from a busy 1455 with the default port list', async () => {
    const blocker = net.createServer();
    await new Promise<void>(resolve => {
      blocker.once('error', () => resolve()); // already held by something else: still busy
      blocker.listen(1455, '127.0.0.1', () => resolve());
    });
    try {
      vi.mocked(global.fetch).mockResolvedValueOnce(tokenOk());
      let port = 0;
      await runSiwcBrowserFlow(({ url }) => {
        port = Number(new URL(new URL(url).searchParams.get('redirect_uri')!).port);
        void hitCallback(url, state => `code=c&state=${encodeURIComponent(state)}&client_id=${ISSUED}`);
      }, { timeoutMs: 2_000 });
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(1455);
    } finally {
      blocker.close();
    }
  });
});
