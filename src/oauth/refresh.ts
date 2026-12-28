// oauth/refresh.ts — refresh OAuth tokens before inference

import { refreshOpenAiAccessToken } from './openai.js';
import { refreshSiwcAccessToken, siwcClientIdFromCredential, siwcReauthHint } from './chatgpt-siwc.js';
import type { StoredOAuthCredential } from './types.js';
import { accessTokenIsExpiring, NATIVE_OAUTH_PROVIDER_IDS, oauthCredentialNeedsRefresh, tokensToStoredCredential } from './types.js';

export class OAuthSignInRequiredError extends Error {
  constructor(message: string, readonly signInHint = message) {
    super(message);
  }
}

export function oauthCredentialShouldRefresh(
  cred: Pick<StoredOAuthCredential, 'access' | 'expires'>,
  providerId: string,
): boolean {
  if (oauthCredentialNeedsRefresh(cred)) return true;
  // All native OAuth providers use short-lived access tokens — check expiry proactively
  if ((NATIVE_OAUTH_PROVIDER_IDS as readonly string[]).includes(providerId) && accessTokenIsExpiring(cred.access)) return true;
  return false;
}

export async function refreshStoredOAuthCredential(
  providerId: string,
  cred: StoredOAuthCredential,
  /** Named account slot the credential belongs to; undefined for the provider default. */
  account?: string,
): Promise<StoredOAuthCredential> {
  if (!cred.refresh) {
    const message = `${providerId}: OAuth refresh token missing — run clodex providers auth ${providerId}`;
    throw new OAuthSignInRequiredError(message, account ? `${message} --account ${account}` : message);
  }

  let tokens;
  if (providerId === 'openai' || providerId === 'openai-oauth') {
    tokens = await refreshOpenAiAccessToken(cred.refresh);
  } else if (providerId === 'chatgpt') {
    // Sign in with ChatGPT refreshes as the client its sign-in registered, never Codex's.
    const clientId = siwcClientIdFromCredential(cred);
    if (!clientId) {
      throw new OAuthSignInRequiredError(`chatgpt: the saved sign-in has no issued client id — ${siwcReauthHint(account)}`);
    }
    tokens = await refreshSiwcAccessToken(cred.refresh, clientId, account);
  } else {
    throw new Error(`OAuth refresh not implemented for provider "${providerId}"`);
  }

  return tokensToStoredCredential(tokens, cred.refresh, cred.accountId, cred.providerData);
}
