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
  headers?: Record<string, string>;
}

/** A failed token-endpoint call, carrying the OAuth error code when one was read. */
export class OAuthEndpointError extends Error {
  constructor(message: string, readonly status: number, readonly oauthError?: string) {
    super(message);
    this.name = 'OAuthEndpointError';
  }
}

/** The bounded OAuth `error` code of a JSON error body, or undefined. */
export function readOAuthErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    const code = parsed && typeof parsed === 'object' ? parsed.error : undefined;
    return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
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
