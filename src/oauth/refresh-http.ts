import type { OAuthTokenResponse } from './types.js';

export const OAUTH_REQUEST_TIMEOUT_MS = 30_000;

export interface PostOAuthRefreshOptions {
  contentType: 'form' | 'json';
  errorPrefix: string;
  includeStatus?: boolean;
  includeBody?: boolean;
  /**
   * Read only the OAuth `error` code (RFC 6749 §5.2) out of a failed response and
   * name it in the message, never the body itself — the body can echo request
   * material. The code is also carried on the thrown error as `oauthError`.
   */
  includeOAuthErrorCode?: boolean;
  /** Fail instead of following a redirect, which would re-send the form body elsewhere. */
  refuseRedirects?: boolean;
  headers?: Record<string, string>;
}

/** A failed token-endpoint call, carrying the OAuth error code when one was read. */
export class OAuthEndpointError extends Error {
  constructor(message: string, readonly status: number, readonly oauthError?: string) {
    super(message);
    this.name = 'OAuthEndpointError';
  }
}

function boundedOAuthCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * The bounded OAuth error code of a JSON error body, or undefined. Three shapes are read:
 * RFC 6749's `{"error": "<code>"}`, OpenAI's API envelope `{"error": {"code": "<code>"}}`,
 * and a flat `{"code": "<code>"}`. Anything that is not a short identifier is dropped,
 * never printed.
 */
export function readOAuthErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as { error?: unknown; code?: unknown };
    if (typeof record.error === 'string') return boundedOAuthCode(record.error);
    if (record.error && typeof record.error === 'object') {
      return boundedOAuthCode((record.error as { code?: unknown }).code);
    }
    return boundedOAuthCode(record.code);
  } catch {
    return undefined;
  }
}

/**
 * The client-safe reason a token refresh failed, when it failed at the token endpoint:
 * an `OAuthEndpointError` (bounded code and fixed text only), directly or as the cause of
 * a wrapper. Undefined for anything else, whose text is not known to be safe to show.
 */
export function oauthRefreshFailureMessage(error: unknown): string | undefined {
  if (error instanceof OAuthEndpointError) return error.message;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof OAuthEndpointError ? cause.message : undefined;
}

export async function withOAuthRequestTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs = OAUTH_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort(new DOMException(
      'The operation was aborted due to timeout',
      'TimeoutError',
    ));
  }, timeoutMs);
  timeout.unref();
  try {
    return await operation(abortController.signal);
  } finally {
    clearTimeout(timeout);
    if (!abortController.signal.aborted) {
      abortController.abort(new Error('OAuth request completed'));
    }
  }
}

export async function postOAuthRefresh(
  url: string,
  body: URLSearchParams | Record<string, string>,
  options: PostOAuthRefreshOptions,
): Promise<OAuthTokenResponse> {
  const isJson = options.contentType === 'json';
  return withOAuthRequestTimeout(async signal => {
    const response = await fetch(url, {
      method: 'POST',
      signal,
      // A redirect would re-send the form — refresh token included — to the new target.
      ...(options.refuseRedirects ? { redirect: 'error' as const } : {}),
      headers: {
        'Content-Type': isJson ? 'application/json' : 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...options.headers,
      },
      body: isJson ? JSON.stringify(body) : (body as URLSearchParams).toString(),
    });

    if (!response.ok) {
      let detail = '';
      if (options.includeOAuthErrorCode) {
        const code = readOAuthErrorCode(await response.text().catch(() => ''));
        const status = options.includeStatus ? ` (${response.status})` : '';
        throw new OAuthEndpointError(
          `${options.errorPrefix}${status}${code ? `: ${code}` : ''}`,
          response.status,
          code,
        );
      }
      if (options.includeBody) {
        detail = await response.text().catch(() => '');
      } else {
        try {
          await response.body?.cancel();
        } catch {
          // Preserve the refresh failure when transport cleanup also fails.
        }
      }
      const status = options.includeStatus ? ` (${response.status})` : '';
      throw new Error(`${options.errorPrefix}${status}${detail ? `: ${detail}` : ''}`);
    }

    return await response.json() as OAuthTokenResponse;
  });
}
