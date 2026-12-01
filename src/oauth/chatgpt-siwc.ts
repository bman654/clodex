// src/oauth/chatgpt-siwc.ts — OpenAI "Sign in with ChatGPT" for open-source apps (the
// `chatgpt` provider).
//
// The flow differs from the Codex-client sign-in in `openai.ts` in every place that matters:
// - there is no device-code flow; it is browser PKCE only, on a 127.0.0.1 redirect;
// - the first sign-in REGISTERS a client (`client_id=dynamic_agent_client`) and the callback
//   carries the client id OpenAI issued for it (`oaiapp_…`). Every later call — the code
//   exchange, refresh, revocation and re-authorization — uses that issued id;
// - tokens are scoped to `resource=https://api.openai.com/v1`, and plan usage is granted by
//   the `chatgpt.tokens.use.direct` scope, which a sign-in can come back without.
// Verified live against auth.openai.com on 2026-11-30 (registration, exchange, a rotating
// refresh, and inference with the refreshed token).
//
// Never log token material, codes, or verifiers from this module.

import { linkSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAppHome } from '../paths.js';
import { writeSecureFile } from '../registry/io.js';
import { printableServerText } from '../registry/server-text.js';
import { VERSION } from '../constants.js';
import { generateOAuthState, generatePkce } from './pkce.js';
import { startCallbackServer, type CallbackServer } from './callback-server.js';
import {
  OAuthEndpointError,
  postOAuthRefresh,
  withOAuthRequestTimeout,
} from './refresh-http.js';
import {
  decodeJwtClaims,
  type OAuthTokenResponse,
  type StoredOAuthCredential,
} from './types.js';

const ISSUER = 'https://auth.openai.com';
export const SIWC_AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
export const SIWC_TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
export const SIWC_OPENID_CONFIGURATION_URL = `${ISSUER}/.well-known/openid-configuration`;
/** The audience every SIWC token is minted for; sent on exchange and refresh. */
export const SIWC_RESOURCE = 'https://api.openai.com/v1';
/** The client id a FIRST sign-in authorizes as; OpenAI issues the real one in the callback. */
export const SIWC_REGISTRATION_CLIENT_ID = 'dynamic_agent_client';
/** Name OpenAI shows on the consent screen (the user may edit it there). */
export const SIWC_AGENT_NAME_HINT = 'clodex';
/** The scope that lets the token spend the user's ChatGPT plan. */
export const SIWC_PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const SIWC_SCOPE = `openid profile email offline_access resource.invoke ${SIWC_PLAN_SCOPE}`;
/** Key in the stored credential's `providerData` that holds the issued client id. */
export const SIWC_CLIENT_ID_KEY = 'clientId';
/**
 * The redirect URI is `http://127.0.0.1:<port>/auth/callback`: host and path are fixed by
 * OpenAI, only the port may vary. 1455 first (the port the flow was proven on), then any
 * free port rather than failing because another sign-in holds it.
 */
const CALLBACK_PATH = '/auth/callback';
const CALLBACK_PORTS: readonly number[] = [1455, 0];
const HOST_ID_FILE = 'chatgpt-host-id';
const HOST_ID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** OAuth error codes after which the refresh token can never work again. */
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

/** The re-sign-in command for one slot (`account` undefined = the provider default). */
export function siwcReauthHint(account?: string): string {
  return `run clodex providers auth chatgpt${account ? ` --account ${account}` : ''}`;
}

/**
 * What to do when re-authorizing a slot's saved registration keeps failing: register that
 * slot anew. Signing in again normally reuses the saved registration — measured live, even
 * after clodex was disabled in ChatGPT's settings (a disabled clodex then shows up as the
 * usage-limit error, whose hint says where to re-enable it; see chatgpt-plan-errors.ts).
 */
export function siwcNewRegistrationHint(account?: string): string {
  return ' If signing in again keeps failing — for example because this sign-in is for a different '
    + `ChatGPT account — register clodex anew: ${siwcReauthHint(account)} --new-registration. `
    + 'clodex may then appear twice in ChatGPT\'s settings; the earlier entry can be disabled there.';
}

/** `text` ending in exactly one full stop, so a hint can follow it. */
function asSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

/**
 * How to sign in from a remote shell: the redirect goes to 127.0.0.1 on the machine the
 * browser runs on, so the callback port must be forwarded to this one.
 */
export function siwcRemoteSignInHint(port: number | string = 1455): string {
  return `The browser must run on this machine (ChatGPT redirects to 127.0.0.1:${port}). Over SSH, `
    + `forward that port first — ssh -L ${port}:127.0.0.1:${port} <host> — then open the URL in your `
    + 'local browser.';
}

export function siwcHostIdPath(): string {
  return join(getAppHome(), HOST_ID_FILE);
}

function readHostId(path: string): string | undefined {
  try {
    const value = readFileSync(path, 'utf8').trim();
    return HOST_ID_RE.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The opaque `ext_agent_host_id` for this machine: generated on the first SIWC sign-in,
 * then reused by every later sign-in and every account slot. Not a secret, but written
 * 0600 like the rest of the app home. Publication is first-writer-wins through a hard
 * link, so two concurrent first sign-ins agree on one id.
 */
export function loadOrCreateSiwcHostId(): string {
  const path = siwcHostIdPath();
  const existing = readHostId(path);
  if (existing) return existing;
  const fresh = `urn:uuid:${randomUUID()}`;
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeSecureFile(tmp, `${fresh}\n`);
  try {
    try {
      linkSync(tmp, path);
      return fresh;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const winner = readHostId(path);
    if (winner) return winner;
    // A file that exists but holds no valid id is replaced, not trusted.
    renameSync(tmp, path);
    return fresh;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Already renamed into place, or never created.
    }
  }
}

export interface SiwcAuthorizeParams {
  redirectUri: string;
  challenge: string;
  state: string;
  nonce: string;
  hostId: string;
  /** The saved issued client id when re-authorizing; absent on a first sign-in. */
  clientId?: string;
}

export function buildSiwcAuthorizeUrl(params: SiwcAuthorizeParams): string {
  const qs = new URLSearchParams({
    response_type: 'code',
    client_id: params.clientId ?? SIWC_REGISTRATION_CLIENT_ID,
    redirect_uri: params.redirectUri,
    scope: SIWC_SCOPE,
    resource: SIWC_RESOURCE,
    state: params.state,
    nonce: params.nonce,
    code_challenge: params.challenge,
    code_challenge_method: 'S256',
    ext_agent_host_id: params.hostId,
    // Only a registration names the app; re-authorizing an existing client must not.
    ...(params.clientId === undefined ? { agent_name_hint: SIWC_AGENT_NAME_HINT } : {}),
  });
  return `${SIWC_AUTHORIZE_URL}?${qs.toString()}`;
}

/** Shape check for an issued client id before it is stored or sent. */
export function isPlausibleSiwcClientId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value)
    && value !== SIWC_REGISTRATION_CLIENT_ID;
}

/**
 * Which issued client id a callback establishes.
 * - Registration: the callback MUST carry one; without it the registration is incomplete.
 * - Re-authorization: a callback naming a different client is refused. One naming none
 *   keeps the client the request was made for.
 */
export function resolveCallbackClientId(
  callbackClientId: string | undefined,
  savedClientId: string | undefined,
): string {
  if (savedClientId === undefined) {
    if (!callbackClientId) {
      throw new Error('ChatGPT sign-in did not complete registration (no client id was issued) — try again.');
    }
    if (!isPlausibleSiwcClientId(callbackClientId)) {
      throw new Error('ChatGPT sign-in returned an unusable client id — try again.');
    }
    return callbackClientId;
  }
  if (callbackClientId !== undefined && callbackClientId !== savedClientId) {
    throw new Error('ChatGPT sign-in returned a different app registration than the one being re-authorized.');
  }
  return savedClientId;
}

function scopeSet(value: unknown): Set<string> | undefined {
  return typeof value === 'string' && value.trim()
    ? new Set(value.trim().split(/\s+/))
    : undefined;
}

/**
 * Refuse a sign-in that cannot spend the user's plan. The granted scope is read from the
 * token response, then the access token's own `scope` claim, then the callback. A grant
 * without `chatgpt.tokens.use.direct` means plan usage is not enabled for the account.
 */
export function assertSiwcPlanScope(tokens: OAuthTokenResponse, callbackScope?: string): void {
  const granted = scopeSet(tokens.scope)
    ?? scopeSet(decodeJwtClaims(tokens.access_token)?.scope)
    ?? scopeSet(callbackScope);
  if (granted?.has(SIWC_PLAN_SCOPE)) return;
  throw new Error(
    'ChatGPT sign-in succeeded, but this account did not grant ChatGPT plan usage to clodex '
    + `(the ${SIWC_PLAN_SCOPE} scope is missing). Plan usage may not be available for this `
    + 'ChatGPT account or workspace. Nothing was saved.',
  );
}

export async function exchangeSiwcAuthorizationCode(
  code: string,
  redirectUri: string,
  codeVerifier: string,
  clientId: string,
): Promise<OAuthTokenResponse> {
  return postOAuthRefresh(
    SIWC_TOKEN_URL,
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      resource: SIWC_RESOURCE,
    }),
    {
      contentType: 'form',
      errorPrefix: 'ChatGPT token exchange failed',
      includeStatus: true,
      includeOAuthErrorCode: true,
      refuseRedirects: true,
    },
  );
}

/**
 * Refresh with the client id the sign-in issued. No `scope`: the refresh keeps the original
 * grant (verified live: 200, rotated refresh token, working access token).
 */
export async function refreshSiwcAccessToken(
  refreshToken: string,
  clientId: string,
  /** Named slot being refreshed, so the re-sign-in hint names it. */
  account?: string,
): Promise<OAuthTokenResponse> {
  try {
    return await postOAuthRefresh(
      SIWC_TOKEN_URL,
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
        resource: SIWC_RESOURCE,
      }),
      {
        contentType: 'form',
        errorPrefix: 'ChatGPT token refresh failed',
        includeStatus: true,
        includeOAuthErrorCode: true,
        refuseRedirects: true,
      },
    );
  } catch (error) {
    if (!(error instanceof OAuthEndpointError)) throw error;
    const code = error.oauthError;
    if (code && TERMINAL_REFRESH_ERRORS.has(code)) {
      throw new OAuthEndpointError(
        `ChatGPT sign-in has expired or was revoked (${code}) — ${siwcReauthHint(account)}`,
        error.status,
        code,
      );
    }
    if (code === 'invalid_client') {
      throw new OAuthEndpointError(
        'ChatGPT no longer recognizes clodex\'s app registration (invalid_client) — '
        + `${siwcReauthHint(account)} --new-registration`,
        error.status,
        code,
      );
    }
    throw error;
  }
}

/**
 * The issued client id behind a stored credential: the `providerData` the sign-in saved,
 * else the access token's own `client_id` claim. Never the registration placeholder and
 * never another provider's client id.
 */
export function siwcClientIdFromCredential(
  cred: Pick<StoredOAuthCredential, 'access' | 'providerData'>,
): string | undefined {
  const stored = cred.providerData?.[SIWC_CLIENT_ID_KEY];
  if (isPlausibleSiwcClientId(stored)) return stored;
  const claim = decodeJwtClaims(cred.access)?.client_id;
  return isPlausibleSiwcClientId(claim) ? claim : undefined;
}

/**
 * Per-account partition material for the WebSocket pool. SIWC tokens carry no ChatGPT
 * account id; one registration is one user and workspace, so its `client_id` claim
 * separates accounts (and slots, which register separately), with `sub` as the fallback.
 */
export function siwcAccountPartition(accessToken: string): string | undefined {
  const claims = decodeJwtClaims(accessToken);
  const clientId = claims?.client_id;
  if (typeof clientId === 'string' && clientId.trim()) return clientId.trim();
  const sub = claims?.sub;
  return typeof sub === 'string' && sub.trim() ? sub.trim() : undefined;
}

export interface SiwcSignInResult {
  tokens: OAuthTokenResponse;
  clientId: string;
}

async function startSiwcCallbackServer(
  expectedState: string,
  ports: readonly number[],
): Promise<CallbackServer> {
  try {
    return await startCallbackServer({
      ports,
      path: CALLBACK_PATH,
      // OpenAI accepts only 127.0.0.1 here, never `localhost`.
      redirectHost: '127.0.0.1',
      expectedState,
      // The exchange and the plan-scope check still run after the browser gets its page.
      successPage: 'received',
    });
  } catch (error) {
    throw new Error(
      `Could not start the sign-in callback listener: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Browser sign-in. The listener is up before the URL is handed out, and the same redirect
 * URI goes into the authorize request and the exchange.
 */
export async function runSiwcBrowserFlow(
  onAuthorizeUrl: (info: { url: string }) => void,
  opts: {
    /** The slot's saved issued client id, to re-authorize instead of registering again. */
    savedClientId?: string;
    /** Named slot being signed in, for the hints a failed re-authorization prints. */
    account?: string;
    /**
     * The issued client id the slot still holds when this flow registers anew
     * (`--new-registration`). Its tokens are never revoked here, even if OpenAI hands the
     * same registration back.
     */
    heldClientId?: string;
    ports?: readonly number[];
    timeoutMs?: number;
  } = {},
): Promise<SiwcSignInResult> {
  const hostId = loadOrCreateSiwcHostId();
  const { verifier, challenge } = await generatePkce();
  const state = generateOAuthState();
  const nonce = generateOAuthState();
  const server = await startSiwcCallbackServer(state, opts.ports ?? CALLBACK_PORTS);
  try {
    onAuthorizeUrl({
      url: buildSiwcAuthorizeUrl({
        redirectUri: server.redirectUri,
        challenge,
        state,
        nonce,
        hostId,
        clientId: opts.savedClientId,
      }),
    });
    // Only a RE-authorization can fail because the saved registration is unusable.
    const reauthHint = opts.savedClientId === undefined ? '' : siwcNewRegistrationHint(opts.account);
    let params;
    try {
      params = await server.waitForCallback(opts.timeoutMs);
    } catch (error) {
      // A re-authorization the browser never completes ends here; point at the repair.
      if (reauthHint && error instanceof Error && error.message.startsWith('OAuth timeout')) {
        throw new Error(`${asSentence(error.message)}${reauthHint}`, { cause: error });
      }
      throw error;
    }
    if (params.error === 'access_denied') {
      throw new Error(`ChatGPT sign-in was cancelled in the browser (access denied). Nothing was saved.${reauthHint}`);
    }
    if (params.error) {
      // The callback query is browser-supplied text; strip control characters before printing.
      throw new Error(`${asSentence(`ChatGPT sign-in failed: ${printableServerText(params.error).slice(0, 200)}`)}${reauthHint}`);
    }
    if (!params.code) throw new Error('ChatGPT sign-in returned no authorization code');
    // Backstop only: the listener already refuses a callback carrying another state.
    if (params.state !== state) {
      throw new Error('ChatGPT sign-in returned a mismatched state — try again');
    }
    let clientId: string;
    try {
      clientId = resolveCallbackClientId(params.clientId, opts.savedClientId);
    } catch (error) {
      throw new Error(`${(error as Error).message}${reauthHint}`, { cause: error });
    }
    const tokens = await exchangeSiwcAuthorizationCode(params.code, server.redirectUri, verifier, clientId);
    try {
      assertSiwcPlanScope(tokens, params.scope);
    } catch (error) {
      // Nothing is saved, so do not leave a new registration's grant live behind the user's
      // back. Never for a client the slot still holds (a re-authorization, or a new
      // registration that got the same client back): its working sign-in shares that
      // client, and revoking may end more than this token (see crud.ts).
      if (tokens.refresh_token && clientId !== (opts.savedClientId ?? opts.heldClientId)) {
        await revokeSiwcRefreshToken(tokens.refresh_token, clientId);
      }
      throw error;
    }
    return { tokens, clientId };
  } finally {
    server.close();
  }
}

async function discoverRevocationEndpoint(): Promise<string | undefined> {
  return withOAuthRequestTimeout(async signal => {
    const response = await fetch(SIWC_OPENID_CONFIGURATION_URL, {
      headers: { Accept: 'application/json', 'User-Agent': `clodex/${VERSION}` },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const config = await response.json() as { revocation_endpoint?: unknown };
    const endpoint = config?.revocation_endpoint;
    if (typeof endpoint !== 'string') return undefined;
    // The token goes to whatever this names, so it must be OpenAI's own auth host.
    try {
      const url = new URL(endpoint);
      return url.protocol === 'https:' && url.host === new URL(ISSUER).host ? url.toString() : undefined;
    } catch {
      return undefined;
    }
  });
}

/**
 * Best-effort sign-out of one stored sign-in: revoke its refresh token. Resolves true only
 * on a 2xx answer; every failure (discovery, network, non-2xx) resolves false and never
 * throws, because a failed revocation must not block removing the credential.
 */
export async function revokeSiwcRefreshToken(refreshToken: string, clientId: string): Promise<boolean> {
  if (!refreshToken || !isPlausibleSiwcClientId(clientId)) return false;
  try {
    const endpoint = await discoverRevocationEndpoint();
    if (!endpoint) return false;
    return await withOAuthRequestTimeout(async signal => {
      const response = await fetch(endpoint, {
        method: 'POST',
        // A redirect would re-send the refresh token to wherever it points.
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': `clodex/${VERSION}`,
        },
        body: new URLSearchParams({
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: clientId,
        }).toString(),
        signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    });
  } catch {
    return false;
  }
}
