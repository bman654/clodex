import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { ProxyHandle, ProxyModelAlias, ProxyRoute } from '../proxy.js';
import { startProxyCatalog, webFetchRoute, type WebFetchRelay } from '../proxy.js';
import { WebFetchRouting } from '../web-fetch.js';
import type { WebFetchRules } from '../web-tools.js';
import { decodeRequestBody } from '../http-utils.js';
import { ensureHttpProxyCertificates } from './ca.js';
import { keepLateSocketErrorsHandled } from './upstream-socket.js';
import { normalizeRouteLookupId } from '../context-model-id.js';
import { listenTcpServer } from '../listener-ready.js';
import {
  routeIdentityKey,
  routeUnavailableRefusal,
  tagBackstopRefusal,
  unservedModelMessage,
  type RouteIdentity,
} from '../model-refusals.js';
import { passesWithoutRoute } from '../../claude-mod/hooks/tag.js';
import { publishGatewayBridge, withBridgeRefusals } from '../gateway-bridge.js';
import { emitParentNotice } from '../parent-notice.js';
import {
  outageRetryDelayMs,
  passthroughOutageHoldMs,
  passthroughUpstreamRetries,
} from '../upstream-retry.js';
import {
  OUTBOUND_PROXY_HOP_HEADER,
  isOwnOutboundProxyHop,
  outboundHttpProxyAgent,
  outboundProxyUrlForTarget,
  proxyUrlTargetsListener,
} from '../outbound-proxy.js';
import { HTTP_PROXY_MODEL_PREFIX, type ResolvedHttpProxyAlias } from './routes.js';
import { anthropicEffortFromRequest, extractClaudeSessionId, type AnthropicRequest } from '../sdk-adapter.js';
import { anthropicMessagesEndpoint } from '../anthropic-endpoints.js';
import { isOpenAiOAuthRoute, oauthServiceTier } from '../sdk-adapter.js';
import {
  CLAUDE_CODE_COMPACTION_HEADER,
  CLAUDE_CODE_FIRST_PARTY_COMPACTION_HEADER,
  CLAUDE_CODE_REQUEST_CLASS_HEADER,
  claudeCodeCompactionHeaderKind,
  claudeCodeRequestClass,
} from '../claude-code-compact-prompt.js';
import {
  getLatestMessagePreview,
  INFERENCE_PROGRESS_INTERVAL_MS,
  writeInferenceRequestLog,
  writeInferenceRouteUnavailableLog,
  writeInferenceResponseLifecycleLog,
  writeInferenceResponseErrorLog,
  writeWebSocketDiagnosticRequestLog,
  type InferenceFailureSource,
  type InferenceResponsePhase,
} from '../trace-log.js';

const ANTHROPIC_HOST = 'api.anthropic.com';
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_USAGE_SSE_BLOCK_BYTES = 64 * 1024;

/**
 * The reset a pooled socket produces when the peer closed it while it sat idle.
 * EPIPE is arguably as safe to replay and is deliberately NOT included: no test
 * here can stage one, and an untested replay path on a billable POST is not
 * worth the reach. `errorType` on response_failed records it if it shows up.
 */
const RETRYABLE_PASSTHROUGH_CODE = 'ECONNRESET';

/**
 * Failures that mean the request never reached Anthropic: name resolution
 * failed, the connect was refused or had no route, or the connection died
 * before TLS completed (the request bytes are only written after the
 * handshake). During a network outage these are what every request meets, and
 * holding them for a while is safe because nothing can have been served. The
 * two codes that can also occur AFTER bytes went out (ECONNRESET, ETIMEDOUT)
 * are covered by the same rule: the hold only applies while the attempt's TLS
 * handshake has not completed.
 */
const OUTAGE_HOLD_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'ECONNRESET',
  'ETIMEDOUT',
]);

/**
 * The passthrough's own connection pool. `timeout` must not be dropped: it is
 * what evicts an IDLE pooled socket, and https.globalAgent -- which this
 * replaces -- carries one. Without it dead sockets accumulate in the pool and
 * the stale-socket reset this module absorbs becomes MORE likely, not less.
 */
/**
 * Identify an upstream failure for the 502 body. Observed live: an ETIMEDOUT
 * whose `message` was empty, rendering as "Anthropic upstream unreachable: ."
 * -- exactly the unactionable error this path exists to stop producing. Fall
 * back to whatever does identify it.
 */
function sendInvalidRequest(res: http.ServerResponse, message: string): void {
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    type: 'error',
    error: { type: 'invalid_request_error', message },
  }));
}

export function upstreamUnreachableDetail(err: Error): string {
  return err.message || (err as NodeJS.ErrnoException).code || err.name || 'connection failed';
}

/**
 * The outage hold relies on this agent never queueing a request: it treats an
 * attempt as unsent unless its socket was reused or finished TLS, and Node
 * reports `reusedSocket: false` for a queued request that is later handed an
 * already-used socket. Both `maxSockets` and `maxTotalSockets` stay at their
 * unbounded defaults so that queueing cannot happen; bounding either would let
 * a hold retry a request that had already been sent.
 */
export function createPassthroughAgent(): https.Agent {
  return new https.Agent({
    keepAlive: true,
    timeout: https.globalAgent.options.timeout ?? 5_000,
  });
}

type ResponseUsage = {
  usageStage: 'message_start' | 'message_delta';
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
};

function numericUsage(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function responseUsageFromSseBlock(block: string): ResponseUsage | undefined {
  const lines = block.split('\n');
  const event = lines.find(line => line.startsWith('event:'))?.slice('event:'.length).trim();
  const data = lines
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trimStart())
    .join('\n');
  if (!data) return undefined;

  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const type = parsed.type;
    if (type !== 'message_start' && type !== 'message_delta') return undefined;
    if (event && event !== type) return undefined;
    const message = type === 'message_start'
      ? parsed.message as Record<string, unknown> | undefined
      : undefined;
    const usage = (type === 'message_start' ? message?.usage : parsed.usage) as Record<string, unknown> | undefined;
    if (!usage) return undefined;
    return {
      usageStage: type,
      inputTokens: numericUsage(usage.input_tokens),
      outputTokens: numericUsage(usage.output_tokens),
      cacheCreationInputTokens: numericUsage(usage.cache_creation_input_tokens),
      cacheReadInputTokens: numericUsage(usage.cache_read_input_tokens),
    };
  } catch {
    return undefined;
  }
}

function createResponseUsageCapture(
  onUsage: (usage: ResponseUsage) => void,
): (chunk: Buffer) => void {
  let buffered = '';

  return chunk => {
    buffered = (buffered + chunk.toString('utf8')).replace(/\r\n/g, '\n');

    let boundary: number;
    while ((boundary = buffered.indexOf('\n\n')) >= 0) {
      const block = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      if (Buffer.byteLength(block) > MAX_USAGE_SSE_BLOCK_BYTES) continue;
      const usage = responseUsageFromSseBlock(block);
      if (usage) onUsage(usage);
    }

    // Usage events are tiny. Drop an oversized unterminated event rather than
    // retaining arbitrary streamed response content in this observer.
    if (Buffer.byteLength(buffered) > MAX_USAGE_SSE_BLOCK_BYTES) buffered = '';
  };
}

function observeResponseUsage(
  upstream: http.IncomingMessage,
  contentEncoding: string | string[] | undefined,
  onUsage: (usage: ResponseUsage) => void,
): void {
  const encoding = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding)
    ?.trim()
    .toLowerCase();
  if (!encoding || encoding === 'identity') {
    const capture = createResponseUsageCapture(onUsage);
    upstream.on('data', capture);
    upstream.once('end', () => upstream.off('data', capture));
    return;
  }

  const decoder = encoding === 'gzip'
    ? createGunzip()
    : encoding === 'br'
      ? createBrotliDecompress()
      : encoding === 'deflate'
        ? createInflate()
        : undefined;
  if (!decoder) return;

  const onCompressedData = (chunk: Buffer) => {
    if (!decoder.destroyed) decoder.write(chunk);
  };
  const onCompressedEnd = () => {
    if (!decoder.destroyed) decoder.end();
  };
  const cleanup = () => {
    upstream.off('data', onCompressedData);
    upstream.off('end', onCompressedEnd);
    decoder.destroy();
  };
  const capture = createResponseUsageCapture(onUsage);
  decoder.on('data', capture);
  decoder.once('error', cleanup);
  decoder.once('end', cleanup);
  upstream.on('data', onCompressedData);
  upstream.once('end', onCompressedEnd);
}

export interface HttpProxyOptions {
  host?: string;
  port?: number;
  routes: ProxyRoute[];
  webFetch?: WebFetchRules;
  /** Short incoming model names mapped to canonical adapter route ids. */
  modelAliases?: ResolvedHttpProxyAlias[];
  /** Configured local model ids that must never fall through to Anthropic. */
  reservedModelIds?: string[];
  debug?: boolean;
  /** Per-process translated-adapter debug log used when debug is enabled. */
  debugLogPath?: string;
  /** Append privacy-minimal inference routing records as JSONL. */
  inferenceLogPath?: string;
  /** Opt-in request-envelope and WebSocket head-decision diagnostics. */
  webSocketDiagnosticsLogPath?: string;
  /** Test hook; production always uses https://api.anthropic.com. */
  anthropicOrigin?: string;
  /** Test hook for a local self-signed Anthropic origin. */
  anthropicRejectUnauthorized?: boolean;
  /** Test hook; production resolves the Anthropic origin with the system resolver. */
  anthropicLookup?: net.LookupFunction;
  /** Test hook for observing relay-route isolation without calling an AI provider. */
  adapterHandle?: ProxyHandle;
  /** Test hook for exercising adapter request transport failures. */
  adapterRequest?: typeof http.request;
  /** Test hook; production emits a progress record every 30 seconds. */
  responseProgressIntervalMs?: number;
}

export interface HttpProxyHandle {
  host: string;
  port: number;
  caCertPath: string;
  modelIds: string[];
  inferenceLogPath?: string;
  webSocketDiagnosticsLogPath?: string;
  close: () => Promise<void>;
}

function authorityParts(authority: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(`http://${authority}`);
    return { host: parsed.hostname, port: Number(parsed.port || 443) };
  } catch {
    return null;
  }
}

export function shouldInterceptConnect(authority: string): boolean {
  const target = authorityParts(authority);
  return Boolean(target && target.port === 443 && target.host.replace(/\.$/, '').toLowerCase() === ANTHROPIC_HOST);
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * End a relayed response that failed after its headers went out. The only honest signal left is a
 * cut connection: anything written into the body corrupts it, and the body is usually compressed.
 * The connection is destroyed rather than the response because a pipelined response still queued
 * behind an earlier one has no socket yet, and on Node 24 and 26 destroying it alone leaves the
 * client waiting on a connection that never closes. A response that already ended is left alone:
 * all of it is queued for the client, and the connection may be carrying its next request.
 */
function cutClientConnection(res: http.ServerResponse): void {
  if (res.writableEnded) return;
  res.req.socket.destroy();
}

function copyResponse(
  upstream: http.IncomingMessage,
  res: http.ServerResponse,
  onErrorResponse?: (statusCode: number, body: string) => void,
  onResponseUsage?: (usage: ResponseUsage) => void,
): void {
  const statusCode = upstream.statusCode ?? 502;
  const contentType = upstream.headers['content-type'];
  if (statusCode < 400 && onResponseUsage && typeof contentType === 'string' && contentType.includes('text/event-stream')) {
    observeResponseUsage(upstream, upstream.headers['content-encoding'], onResponseUsage);
  }
  const errorChunks: Buffer[] = [];
  let capturedBytes = 0;
  let truncated = false;
  let errorLogged = false;
  const logErrorResponse = (suffix = '') => {
    if (errorLogged || statusCode < 400 || !onErrorResponse) return;
    errorLogged = true;
    const body = Buffer.concat(errorChunks).toString('utf8');
    onErrorResponse(statusCode, `${body}${truncated ? ' [truncated]' : ''}${suffix}`);
  };
  if (statusCode >= 400 && onErrorResponse) {
    upstream.on('data', (chunk: Buffer) => {
      if (capturedBytes >= MAX_ERROR_BODY_BYTES) {
        truncated = true;
        return;
      }
      const available = MAX_ERROR_BODY_BYTES - capturedBytes;
      const captured = chunk.length > available ? chunk.subarray(0, available) : chunk;
      errorChunks.push(Buffer.from(captured));
      capturedBytes += captured.length;
      if (captured.length < chunk.length) truncated = true;
    });
    upstream.once('end', () => logErrorResponse());
  }
  res.writeHead(statusCode, upstream.statusMessage, upstream.rawHeaders);
  upstream.once('error', err => {
    logErrorResponse(` [stream error: ${err.message}]`);
    cutClientConnection(res);
  });
  upstream.pipe(res);
}

function requestHeadersWithoutProxyHeaders(req: http.IncomingMessage): string[] {
  const headers: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    if (/^proxy-(authorization|connection)$/i.test(name)
      || name.toLowerCase() === OUTBOUND_PROXY_HOP_HEADER) continue;
    headers.push(name, req.rawHeaders[i + 1] ?? '');
  }
  return headers;
}

function forwardRawAnthropicRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawBody: Buffer,
  origin: URL,
  rejectUnauthorized: boolean,
  agent?: https.Agent,
  onErrorResponse?: (statusCode: number, body: string) => void,
  onResponseUsage?: (usage: ResponseUsage) => void,
  lifecycle?: {
    logPath: string;
    requestId: string;
    claudeSessionId?: string;
    modelId: string;
    provider: string;
    progressIntervalMs: number;
  },
  isLocalShutdown: () => boolean = () => false,
  passthrough: {
    /** Hold through an outage; only messages generation asks for this. */
    holdOutages?: boolean;
    lookup?: net.LookupFunction;
  } = {},
): Promise<void> {
  return new Promise(resolve => {
    const startedAt = Date.now();
    const retryBudget = passthroughUpstreamRetries();
    const outageHoldMs = passthrough.holdOutages ? passthroughOutageHoldMs() : 0;
    // The hold is a deadline measured from the request's arrival, so an attempt
    // that takes long to fail cannot stretch it past what the client will wait.
    const holdDeadline = startedAt + outageHoldMs;
    let lastHoldError: Error | undefined;
    let outageRetries = 0;
    let reuseRetries = 0;
    let holdTimer: NodeJS.Timeout | undefined;
    let attemptDeadlineTimer: NodeJS.Timeout | undefined;
    let lastActivityAt = startedAt;
    let headersReceived = false;
    let firstByteAt: number | undefined;
    let statusCode: number | undefined;
    let bytes = 0;
    let chunks = 0;
    let settled = false;
    let responseEnded = false;
    let failed = false;
    let clientDisconnected = false;
    const writeLifecycle = (
      event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
      extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
    ) => {
      if (!lifecycle) return;
      writeInferenceResponseLifecycleLog(lifecycle.logPath, {
        event,
        requestId: lifecycle.requestId,
        claudeSessionId: lifecycle.claudeSessionId,
        modelId: lifecycle.modelId,
        provider: lifecycle.provider,
        route: 'passthrough',
        ...extra,
      });
    };
    const responsePhase = (): InferenceResponsePhase => {
      if (!headersReceived) return 'waiting_for_headers';
      if (firstByteAt === undefined) return 'waiting_for_first_byte';
      return responseEnded ? 'delivering' : 'streaming';
    };
    const progressTimer = lifecycle
      ? setInterval(() => {
          const now = Date.now();
          writeLifecycle('response_progress', {
            statusCode,
            phase: responsePhase(),
            durationMs: now - startedAt,
            ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
            idleMs: now - lastActivityAt,
            bytes,
            chunks,
          });
        }, lifecycle.progressIntervalMs)
      : undefined;
    progressTimer?.unref();
    const stopProgress = () => {
      if (progressTimer) clearInterval(progressTimer);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const errorType = (err: Error): string => (err as NodeJS.ErrnoException).code ?? err.name;
    let upstream: http.ClientRequest | undefined;
    let attempt = 0;

    // A keep-alive pool hands out sockets the far end may already have closed
    // while they sat idle; the write then fails with a reset before anything is
    // read back. Retrying is safe precisely in that case and only in that case:
    // the socket was reused, so this attempt never reached a fresh connection,
    // and no response has arrived, so the request cannot have been served. A
    // reset on a socket we opened ourselves is a real network fault and is
    // reported as before.
    //
    // `!headersReceived` is load-bearing and reachable. A clean premature close
    // is reported on the response object, but a genuine TCP RST is a socket
    // ERROR, and node's socketErrorListener calls emitErrorEvent(req, err)
    // WITHOUT checking `req.res` -- so it lands here even with half a response
    // already written downstream. Without this term that half-delivered request
    // is replayed into the same stream (pinned by the after-headers test, which
    // resets the raw TCP socket to produce exactly that arrival).
    const isRetryableUpstreamFailure = (err: Error, request: http.ClientRequest): boolean =>
      reuseRetries < retryBudget
      && !headersReceived
      && !failed
      && !clientDisconnected
      && !isLocalShutdown()
      && request.reusedSocket === true
      && (err as NodeJS.ErrnoException).code === RETRYABLE_PASSTHROUGH_CODE;

    // Hold a request that never reached the upstream (see OUTAGE_HOLD_CODES),
    // retrying with backoff until the hold deadline. Only a FRESH socket whose
    // TLS handshake never completed qualifies: a reused socket is the case
    // above, and a completed handshake means the body may have gone out.
    const isOutageHoldFailure = (
      err: Error,
      request: http.ClientRequest,
      tlsEstablished: boolean,
    ): boolean =>
      outageHoldMs > 0
      && !headersReceived
      && !failed
      && !clientDisconnected
      && !isLocalShutdown()
      && request.reusedSocket !== true
      && !tlsEstablished
      && OUTAGE_HOLD_CODES.has((err as NodeJS.ErrnoException).code ?? '');

    const clearAttemptDeadline = (): void => {
      if (attemptDeadlineTimer) clearTimeout(attemptDeadlineTimer);
      attemptDeadlineTimer = undefined;
    };

    // A failure after the response has started cannot become a 502: the client
    // may already hold the upstream's status and part of its body. Text
    // appended to that body corrupts it, and Claude Code then reports "The
    // response could not be read (ZlibError)", in some states (a tool call in
    // progress) without retrying. A cut connection is what a direct connection
    // failure looks like, and Claude Code retries that. The cut is not
    // redundant with copyResponse's: when the upstream body ends at connection
    // close, Node completes the response instead of failing it, and without
    // the cut the client would get a truncated body that looks whole.
    const abandonStartedResponse = (failure: { errorType: string; reusedSocket: boolean }): void => {
      // An upstream can answer in full before reading the whole request body.
      // An error after that belongs to the rest of the upload, which the
      // client no longer waits on: the answer stands, so it is neither logged
      // as failed nor cut.
      if (res.writableEnded) {
        done();
        return;
      }
      failed = true;
      stopProgress();
      const now = Date.now();
      writeLifecycle('response_failed', {
        statusCode,
        phase: responsePhase(),
        durationMs: now - startedAt,
        ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        errorType: failure.errorType,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'upstream_failure',
        attempt,
        reusedSocket: failure.reusedSocket,
      });
      cutClientConnection(res);
      done();
    };

    const answer502 = (
      detail: string,
      failure: { errorType: string; reusedSocket: boolean; outageHold?: boolean },
    ): void => {
      if (res.headersSent) {
        abandonStartedResponse(failure);
        return;
      }
      failed = true;
      stopProgress();
      clearAttemptDeadline();
      const now = Date.now();
      writeLifecycle('response_failed', {
        statusCode: 502,
        phase: responsePhase(),
        durationMs: now - startedAt,
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        errorType: failure.errorType,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'upstream_failure',
        attempt,
        reusedSocket: failure.reusedSocket,
        ...(failure.outageHold ? { outageHold: true } : {}),
      });
      onErrorResponse?.(502, `Anthropic upstream unreachable: ${detail}`);
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Anthropic upstream unreachable: ${detail}`);
      done();
    };

    const holdExpiredDetail = (pendingHandshake: boolean): string => {
      const parts = [`outage hold of ${outageHoldMs} ms expired`];
      if (pendingHandshake) parts[0] += ' before the TLS handshake completed';
      if (lastHoldError) parts.push(`last upstream error: ${upstreamUnreachableDetail(lastHoldError)}`);
      return parts.join('; ');
    };

    // A replay of a reset reused connection that starts after the deadline is
    // cut by the deadline alone, with no connect failure behind it, so its 502
    // names the reset rather than reporting an outage. Only the replay is timed:
    // the reset itself may have come just before the deadline.
    const lateReplayDetail = (): string => {
      const parts = [
        `reused connection was reset and the outage hold of ${outageHoldMs} ms had expired `
        + 'before the request could be resent, so it was not resent on a new connection',
      ];
      if (lastHoldError) parts.push(`last upstream error: ${upstreamUnreachableDetail(lastHoldError)}`);
      return parts.join('; ');
    };

    const sendAttempt = (replayOfReset = false): void => {
      attempt += 1;
      const request = https.request({
        protocol: 'https:',
        hostname: origin.hostname,
        port: origin.port || 443,
        method: req.method,
        path: req.url,
        headers: requestHeadersWithoutProxyHeaders(req),
        servername: net.isIP(origin.hostname) ? undefined : origin.hostname,
        rejectUnauthorized,
        agent,
        ...(passthrough.lookup ? { lookup: passthrough.lookup } : {}),
      }, upstreamRes => {
        clearAttemptDeadline();
        headersReceived = true;
        statusCode = upstreamRes.statusCode ?? 502;
        lastActivityAt = Date.now();
        upstreamRes.on('data', (chunk: Buffer) => {
          const now = Date.now();
          if (firstByteAt === undefined) {
            firstByteAt = now;
            writeLifecycle('response_started', {
              statusCode,
              durationMs: now - startedAt,
              timeToFirstByteMs: now - startedAt,
              ...(attempt > 1 ? { attempt } : {}),
            });
          }
          lastActivityAt = now;
          bytes += chunk.length;
          chunks += 1;
        });
        copyResponse(upstreamRes, res, onErrorResponse, onResponseUsage);
        upstreamRes.once('end', () => {
          responseEnded = true;
          lastActivityAt = Date.now();
          done();
        });
        upstreamRes.once('error', err => {
          if (clientDisconnected || failed) {
            done();
            return;
          }
          failed = true;
          stopProgress();
          const now = Date.now();
          writeLifecycle('response_failed', {
            statusCode,
            phase: responsePhase(),
            durationMs: now - startedAt,
            ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
            idleMs: now - lastActivityAt,
            bytes,
            chunks,
            errorType: errorType(err),
            terminationSource: 'upstream_failure',
            attempt,
          });
          done();
        });
      });
      upstream = request;
      let tlsEstablished = false;
      // While the hold is on, every attempt on a fresh socket that has not
      // completed TLS is bounded by the arrival deadline: nothing has been sent,
      // so ending it there is safe, and it also ends a connect or handshake that
      // never answers at all. An attempt started before the deadline carries a
      // timer to it, cleared the moment TLS completes, so it can never cut a
      // request that went out. One started at or after the deadline (a
      // pooled-socket replay late in a slow request) is decided when its socket
      // arrives: a reused socket goes ahead, a fresh one is answered with the
      // 502 at once. The reset that led to that replay came before any response,
      // so nothing was served, and Claude Code resends a 502 itself.
      const cutPendingAttempt = (lateReplay: boolean): void => {
        if (tlsEstablished || headersReceived || failed || clientDisconnected) return;
        answer502(lateReplay ? lateReplayDetail() : holdExpiredDetail(true), {
          errorType: 'outage_hold_expired',
          reusedSocket: false,
          outageHold: true,
        });
        request.destroy();
      };
      const attemptRemaining = holdDeadline - Date.now();
      const startedAfterDeadline = outageHoldMs > 0 && attemptRemaining <= 0;
      if (outageHoldMs > 0 && attemptRemaining > 0) {
        attemptDeadlineTimer = setTimeout(() => {
          attemptDeadlineTimer = undefined;
          cutPendingAttempt(false);
        }, attemptRemaining);
      }
      request.once('socket', socket => {
        keepLateSocketErrorsHandled(socket);
        if (request.reusedSocket) {
          clearAttemptDeadline();
          return;
        }
        if (startedAfterDeadline) {
          cutPendingAttempt(replayOfReset);
          return;
        }
        socket.once('secureConnect', () => {
          tlsEstablished = true;
          clearAttemptDeadline();
        });
      });
      request.once('error', err => {
        clearAttemptDeadline();
        if (clientDisconnected) {
          done();
          return;
        }
        if (isOutageHoldFailure(err, request, tlsEstablished)) {
          lastHoldError = err;
          const now = Date.now();
          const remaining = holdDeadline - now;
          if (remaining <= 0) {
            answer502(holdExpiredDetail(false), {
              errorType: errorType(err),
              reusedSocket: false,
              outageHold: true,
            });
            return;
          }
          outageRetries += 1;
          const backoff = outageRetryDelayMs(outageRetries);
          const holdDelay = Math.min(backoff, remaining);
          // A wait cut to the deadline ends the hold when it fires. Do not
          // re-read the clock: Node's timer clock and Date.now() round
          // differently, so the callback can run a millisecond short of the
          // deadline and a recheck would start one more, unnecessary, attempt.
          const waitReachesDeadline = backoff >= remaining;
          writeLifecycle('response_retried', {
            phase: responsePhase(),
            durationMs: now - startedAt,
            idleMs: now - lastActivityAt,
            errorType: errorType(err),
            terminationSource: 'upstream_failure',
            attempt,
            reusedSocket: false,
            outageHold: true,
            holdElapsedMs: now - startedAt,
            retryDelayMs: holdDelay,
          });
          lastActivityAt = now;
          holdTimer = setTimeout(() => {
            holdTimer = undefined;
            if (clientDisconnected || failed || isLocalShutdown()) {
              if (isLocalShutdown()) res.destroy();
              done();
              return;
            }
            if (waitReachesDeadline || Date.now() >= holdDeadline) {
              answer502(holdExpiredDetail(false), {
                errorType: errorType(err),
                reusedSocket: false,
                outageHold: true,
              });
              return;
            }
            lastActivityAt = Date.now();
            sendAttempt();
          }, holdDelay);
          return;
        }
        if (isRetryableUpstreamFailure(err, request)) {
          reuseRetries += 1;
          const retriedAt = Date.now();
          writeLifecycle('response_retried', {
            phase: responsePhase(),
            durationMs: retriedAt - startedAt,
            idleMs: retriedAt - lastActivityAt,
            errorType: errorType(err),
            terminationSource: 'upstream_failure',
            attempt,
            reusedSocket: true,
          });
          lastActivityAt = retriedAt;
          sendAttempt(true);
          return;
        }
        if (failed) {
          done();
          return;
        }
        answer502(upstreamUnreachableDetail(err), {
          errorType: errorType(err),
          reusedSocket: request.reusedSocket === true,
        });
      });
      request.end(rawBody);
    };

    res.once('finish', () => {
      stopProgress();
      if (failed || clientDisconnected) return;
      const now = Date.now();
      writeLifecycle('response_completed', {
        statusCode,
        durationMs: now - startedAt,
        ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
        bytes,
        chunks,
        ...(attempt > 1 ? { attempt } : {}),
      });
    });
    res.once('close', () => {
      stopProgress();
      if (res.writableFinished || failed) return;
      clientDisconnected = true;
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = undefined;
      }
      clearAttemptDeadline();
      const now = Date.now();
      writeLifecycle('response_client_disconnected', {
        statusCode,
        phase: responsePhase(),
        durationMs: now - startedAt,
        ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'downstream_client',
      });
      upstream?.destroy(new Error('Client disconnected'));
      done();
    });

    sendAttempt();
  });
}

function forwardToAdapter(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawBody: Buffer,
  adapter: ProxyHandle,
  adapterRequest: typeof http.request = http.request,
  adapterAgent?: http.Agent,
  lifecycle?: {
    logPath: string;
    requestId: string;
    claudeSessionId?: string;
    modelId: string;
    provider: string;
    progressIntervalMs: number;
  },
  isLocalShutdown: () => boolean = () => false,
  relayRequestId = lifecycle?.requestId,
): Promise<void> {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let headersReceived = false;
    let firstByteAt: number | undefined;
    let statusCode: number | undefined;
    let bytes = 0;
    let chunks = 0;
    let adapterEnded = false;
    let failed = false;
    let clientDisconnected = false;
    let adapterResponse: http.IncomingMessage | undefined;
    let upstream: http.ClientRequest | undefined;

    const writeLifecycle = (
      event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
      extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
    ) => {
      if (!lifecycle) return;
      writeInferenceResponseLifecycleLog(lifecycle.logPath, {
        event,
        requestId: lifecycle.requestId,
        claudeSessionId: lifecycle.claudeSessionId,
        modelId: lifecycle.modelId,
        provider: lifecycle.provider,
        route: 'translated',
        ...extra,
      });
    };
    const responsePhase = (): InferenceResponsePhase => {
      if (!headersReceived) return 'waiting_for_headers';
      if (firstByteAt === undefined) return 'waiting_for_first_byte';
      return adapterEnded ? 'delivering' : 'streaming';
    };
    const progressTimer = lifecycle
      ? setInterval(() => {
          const now = Date.now();
          writeLifecycle('response_progress', {
            statusCode,
            phase: responsePhase(),
            durationMs: now - startedAt,
            ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
            idleMs: now - lastActivityAt,
            bytes,
            chunks,
          });
        }, lifecycle.progressIntervalMs)
      : undefined;
    progressTimer?.unref();
    const stopProgress = () => {
      if (progressTimer) clearInterval(progressTimer);
    };

    res.once('finish', () => {
      stopProgress();
      if (failed || clientDisconnected) return;
      const now = Date.now();
      writeLifecycle('response_completed', {
        statusCode,
        durationMs: now - startedAt,
        ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
        bytes,
        chunks,
      });
    });
    res.once('close', () => {
      stopProgress();
      if (res.writableFinished || failed) return;
      clientDisconnected = true;
      const now = Date.now();
      writeLifecycle('response_client_disconnected', {
        statusCode,
        phase: responsePhase(),
        durationMs: now - startedAt,
        ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'downstream_client',
      });
      adapterResponse?.destroy(new Error('Client disconnected'));
      upstream?.destroy(new Error('Client disconnected'));
      resolve();
    });

    const failAdapterRequest = (
      err: Error,
      failureSource: InferenceFailureSource,
    ) => {
      if (clientDisconnected) {
        resolve();
        return;
      }
      if (headersReceived || failed) return;
      failed = true;
      stopProgress();
      const now = Date.now();
      writeLifecycle('response_failed', {
        statusCode: 502,
        phase: responsePhase(),
        durationMs: now - startedAt,
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        errorType: err.name,
        errorCode: (err as NodeJS.ErrnoException).code,
        failureSource,
        terminationSource: 'upstream_failure',
      });
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Relay adapter unreachable: ${err.message}`);
      resolve();
    };

    // Claude Code's own marks on a compaction request, and the request class that says its hint
    // headers are on; the adapter sends a compaction with tool calls disabled. Only a value Claude
    // Code sends is passed on.
    const compactionHints: Record<string, string> = {};
    for (const name of [CLAUDE_CODE_COMPACTION_HEADER, CLAUDE_CODE_FIRST_PARTY_COMPACTION_HEADER] as const) {
      const kind = claudeCodeCompactionHeaderKind(req.headers, name);
      if (kind !== undefined) compactionHints[name] = kind;
    }
    const requestClass = claudeCodeRequestClass(req.headers);
    if (requestClass !== undefined) compactionHints[CLAUDE_CODE_REQUEST_CLASS_HEADER] = requestClass;
    upstream = adapterRequest({
      hostname: '127.0.0.1',
      port: adapter.port,
      method: 'POST',
      path: req.url,
      agent: adapterAgent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(rawBody.length),
        'x-api-key': adapter.token,
        // The adapter serves Sign in with ChatGPT routes to Claude Code only, and the
        // client's User-Agent is how it tells (chatgpt-terms.ts).
        ...(typeof req.headers['user-agent'] === 'string'
          ? { 'user-agent': req.headers['user-agent'] }
          : {}),
        ...(typeof req.headers['x-claude-code-session-id'] === 'string'
          ? { 'x-claude-code-session-id': req.headers['x-claude-code-session-id'] }
          : {}),
        // Subagent identity: the relay partitions ChatGPT WebSocket heads by it.
        ...(typeof req.headers['x-claude-code-agent-id'] === 'string'
          ? { 'x-claude-code-agent-id': req.headers['x-claude-code-agent-id'] }
          : {}),
        ...(typeof req.headers['x-claude-code-parent-agent-id'] === 'string'
          ? { 'x-claude-code-parent-agent-id': req.headers['x-claude-code-parent-agent-id'] }
          : {}),
        ...compactionHints,
        ...(relayRequestId ? { 'x-relay-request-id': relayRequestId } : {}),
      },
    }, upstreamRes => {
      adapterResponse = upstreamRes;
      headersReceived = true;
      statusCode = upstreamRes.statusCode ?? 502;
      lastActivityAt = Date.now();
      upstreamRes.on('data', (chunk: Buffer) => {
        const now = Date.now();
        if (firstByteAt === undefined) {
          firstByteAt = now;
          writeLifecycle('response_started', {
            statusCode,
            durationMs: now - startedAt,
            timeToFirstByteMs: now - startedAt,
          });
        }
        lastActivityAt = now;
        bytes += chunk.length;
        chunks += 1;
      });
      copyResponse(upstreamRes, res, undefined, lifecycle
        ? usage => writeLifecycle('response_usage', usage)
        : undefined);
      const failAdapterResponse = (
        err: Error,
        failureSource: InferenceFailureSource,
      ) => {
        if (clientDisconnected) {
          resolve();
          return;
        }
        if (adapterEnded || failed) return;
        failed = true;
        stopProgress();
        const now = Date.now();
        writeLifecycle('response_failed', {
          statusCode,
          phase: responsePhase(),
          durationMs: now - startedAt,
          ...(firstByteAt !== undefined ? { timeToFirstByteMs: firstByteAt - startedAt } : {}),
          idleMs: now - lastActivityAt,
          bytes,
          chunks,
          errorType: err.name,
          errorCode: (err as NodeJS.ErrnoException).code,
          failureSource,
          terminationSource: 'upstream_failure',
        });
        if (!res.writableEnded) res.destroy(err);
        resolve();
      };
      upstreamRes.once('end', () => {
        adapterEnded = true;
        lastActivityAt = Date.now();
        resolve();
      });
      upstreamRes.once('error', err => failAdapterResponse(err, 'adapter_response_error'));
      upstreamRes.once('aborted', () => failAdapterResponse(
        new Error('Relay adapter response aborted'),
        'adapter_response_aborted',
      ));
      upstreamRes.once('close', () => {
        if (!upstreamRes.complete) {
          failAdapterResponse(
            new Error('Relay adapter response closed before completion'),
            'adapter_response_close',
          );
        }
      });
    });
    upstream.once('error', err => failAdapterRequest(err, 'adapter_request_error'));
    upstream.once('close', () => {
      if (!headersReceived && !failed) {
        failAdapterRequest(
          new Error('Relay adapter connection closed before a response'),
          'adapter_request_close',
        );
      }
    });
    upstream.end(rawBody);
  });
}

function forwardAnthropicUpgrade(
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  origin: URL,
  rejectUnauthorized: boolean,
  agent: https.Agent | undefined,
  sockets: Set<Socket>,
): void {
  // A pipelined request can still own the socket through an unfinished response.
  // Sharing it would interleave the relay's bytes with that response, and
  // assignSocket would throw, so drop the connection instead.
  if ((clientSocket as Socket & { _httpMessage?: unknown })._httpMessage) {
    clientSocket.destroy();
    return;
  }
  // A paused socket hides EOF while the upstream handshake is pending. Keep
  // reading into a bounded buffer without dropping early client frames.
  const clientData = new PassThrough();
  clientSocket.pipe(clientData);
  let responseStarted = false;
  let upgradedSocket: Socket | undefined;
  const upstream = https.request({
    protocol: 'https:',
    hostname: origin.hostname,
    port: origin.port || 443,
    method: req.method,
    path: req.url,
    headers: requestHeadersWithoutProxyHeaders(req),
    servername: net.isIP(origin.hostname) ? undefined : origin.hostname,
    rejectUnauthorized,
    agent,
  });
  const fail = (): void => {
    if (clientSocket.destroyed) return;
    if (responseStarted) {
      clientSocket.destroy();
      return;
    }
    responseStarted = true;
    clientSocket.end(
      'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      () => clientSocket.destroy(),
    );
  };
  clientSocket.once('error', () => clientSocket.destroy());
  clientSocket.once('end', () => {
    if (!responseStarted) clientSocket.destroy();
  });
  clientSocket.once('close', () => {
    clientData.destroy();
    upstream.destroy();
    upgradedSocket?.destroy();
  });
  upstream.once('socket', socket => {
    if (clientSocket.destroyed) socket.destroy();
  });
  upstream.once('error', fail);
  upstream.once('close', () => {
    if (!responseStarted) fail();
  });
  upstream.once('response', upstreamRes => {
    if (clientSocket.destroyed) {
      upstreamRes.destroy();
      return;
    }
    responseStarted = true;
    // A rejected upgrade is still HTTP; ServerResponse restores chunk framing
    // after IncomingMessage decodes it, instead of sending an invalid raw body.
    const response = new http.ServerResponse(req);
    response.shouldKeepAlive = false;
    response.assignSocket(clientSocket as Socket);
    // Node removes its own drain forwarder from a socket it hands to 'upgrade',
    // so a body larger than the write buffer would stall without this relay.
    clientSocket.on('drain', () => response.emit('drain'));
    response.once('error', () => clientSocket.destroy());
    response.once('finish', () => clientSocket.end(() => clientSocket.destroy()));
    copyResponse(upstreamRes, response);
  });
  upstream.once('upgrade', (upstreamRes, socket, upstreamHead) => {
    if (clientSocket.destroyed) {
      socket.destroy();
      return;
    }
    responseStarted = true;
    // Only upgraded sockets leave request ownership. An HTTP rejection can
    // return its socket to the agent for another request before this client closes.
    upgradedSocket = socket;
    sockets.add(socket);
    socket.once('error', () => clientSocket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      clientSocket.destroy();
    });
    const headers = [
      `HTTP/${upstreamRes.httpVersion} ${upstreamRes.statusCode} ${upstreamRes.statusMessage}`,
    ];
    for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
      headers.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`);
    }
    clientSocket.write(Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'latin1'));
    // Either HTTP parser can read beyond the handshake into the first frame.
    if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
    if (head.length > 0) socket.write(head);
    clientData.pipe(socket);
    socket.pipe(clientSocket);
  });
  upstream.end();
}

function forwardPlainHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
  let target: URL;
  try {
    target = new URL(req.url ?? '');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('HTTP proxy requests must use an absolute URL');
    return;
  }
  const transport = target.protocol === 'https:' ? https : http;
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers: requestHeadersWithoutProxyHeaders(req),
  }, upstreamRes => copyResponse(upstreamRes, res));
  upstream.once('socket', keepLateSocketErrorsHandled);
  upstream.on('error', err => {
    if (res.headersSent) {
      cutClientConnection(res);
      return;
    }
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(`Proxy upstream unreachable: ${err.message}`);
  });
  req.pipe(upstream);
}

export async function startHttpProxy(options: HttpProxyOptions): Promise<HttpProxyHandle> {
  const certificates = ensureHttpProxyCertificates();
  const routesById = new Map<string, ProxyRoute>();
  const reservedModelIds = new Set<string>();
  const aliasPrograms = new Map<string, NonNullable<ProxyModelAlias['accessPrograms']>>();
  for (const route of options.routes) {
    routesById.set(normalizeRouteLookupId(route.aliasId), route);
  }
  for (const alias of options.modelAliases ?? []) {
    const aliasId = normalizeRouteLookupId(alias.name);
    reservedModelIds.add(aliasId);
    for (const sourceName of alias.sourceNames ?? []) {
      reservedModelIds.add(normalizeRouteLookupId(sourceName));
      reservedModelIds.add(normalizeRouteLookupId(sourceName.trim()));
    }
    const route = routesById.get(normalizeRouteLookupId(alias.routeId));
    if (!route) continue;
    routesById.set(aliasId, route);
    if (alias.accessPrograms) aliasPrograms.set(aliasId, alias.accessPrograms);
  }
  // The tag backstop compares a follow-up's tag by this lookup. The adapter gives a Daybreak alias
  // its program, so it is a different route from its plain target.
  const routeIdentity: RouteIdentity = id => {
    const key = normalizeRouteLookupId(id);
    const route = routesById.get(key);
    return route && routeIdentityKey(route.aliasId, aliasPrograms.get(key));
  };
  for (const modelId of options.reservedModelIds ?? []) {
    reservedModelIds.add(normalizeRouteLookupId(modelId));
  }
  const anthropicOrigin = new URL(options.anthropicOrigin ?? 'https://api.anthropic.com');
  const anthropicProxyUrl = outboundProxyUrlForTarget(anthropicOrigin.href);
  let anthropicAgent: https.Agent | undefined;
  let anthropicViaProxy = false;
  const webFetch = options.webFetch && new WebFetchRouting(options.webFetch);
  webFetch?.warnUnavailable(target => !!webFetchRoute(options.routes, routesById, target));
  const webFetchRelay = webFetch && new Map<string, WebFetchRelay>();
  let adapter: ProxyHandle | null = options.adapterHandle ?? null;
  if (options.routes.length > 0) {
    adapter ??= await startProxyCatalog(
      options.routes,
      options.routes[0]!.aliasId,
      options.debug,
      options.inferenceLogPath,
      options.debugLogPath,
      options.webSocketDiagnosticsLogPath,
      options.modelAliases,
      { publishBridge: false, webFetchRelay },
    );
  }
  const adapterAgent = adapter ? new http.Agent({ keepAlive: true }) : undefined;
  let shuttingDown = false;
  let warnedProxyLoop = false;
  const rejectProxyLoop = (target: string): void => {
    if (warnedProxyLoop) return;
    warnedProxyLoop = true;
    // Name the setting that routed this request back here, without logging
    // the nonce or any proxy URL credentials.
    const secure = target.startsWith('https:');
    const candidates = secure ? ['HTTPS_PROXY', 'https_proxy'] : ['HTTP_PROXY', 'http_proxy'];
    const name = candidates.find(key => process.env[key]?.trim()) ?? candidates[0];
    emitParentNotice(`clodex: outbound proxy loop detected; check ${name} (request returned to this proxy)`);
  };

  const mitmServer = https.createServer({
    key: certificates.serverKey,
    cert: certificates.serverCert,
    minVersion: 'TLSv1.2',
  }, async (req, res) => {
    if (isOwnOutboundProxyHop(req.headers[OUTBOUND_PROXY_HOP_HEADER])) {
      rejectProxyLoop('https://api.anthropic.com');
      res.writeHead(508, { 'Content-Type': 'text/plain' });
      res.end('Outbound proxy loop detected');
      return;
    }
    // Keep the inbound marker out of diagnostic logs; rawHeaders are stripped
    // separately by requestHeadersWithoutProxyHeaders before upstream forwarding.
    delete req.headers[OUTBOUND_PROXY_HOP_HEADER];
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.end(err instanceof Error ? err.message : String(err));
      return;
    }

    const messagesEndpoint = anthropicMessagesEndpoint(req.url);
    if (req.method === 'POST' && messagesEndpoint) {
      const requestId = randomUUID();
      let parsed: AnthropicRequest | null = null;
      let route: ProxyRoute | undefined;
      let adapterBody = rawBody;
      const contentEncoding = (Array.isArray(req.headers['content-encoding'])
        ? req.headers['content-encoding'].join(',')
        : req.headers['content-encoding'] ?? '').trim().toLowerCase();
      const encodedRequestBody = contentEncoding !== '' && contentEncoding !== 'identity';
      try {
        const decodedBody = decodeRequestBody(rawBody, req.headers['content-encoding']);
        parsed = JSON.parse(decodedBody) as AnthropicRequest;
        if (encodedRequestBody) adapterBody = Buffer.from(decodedBody);
        if (typeof parsed.model === 'string') {
          route = routesById.get(normalizeRouteLookupId(parsed.model));
        }
      } catch {
        if (encodedRequestBody) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'Unable to inspect compressed request body',
            },
          }));
          return;
        }
      }
      const claudeSessionIdHeader = Array.isArray(req.headers['x-claude-code-session-id'])
        ? req.headers['x-claude-code-session-id'][0]
        : req.headers['x-claude-code-session-id'];
      const claudeSessionId = parsed
        ? extractClaudeSessionId(parsed, claudeSessionIdHeader)
        : undefined;
      const observation = parsed && messagesEndpoint === 'messages' ? webFetch?.observe(parsed, req.headers) : undefined;
      const requestedModel = typeof parsed?.model === 'string' ? parsed.model : undefined;
      const unresolvedRoutedModel = !route && requestedModel !== undefined && (
        normalizeRouteLookupId(requestedModel).startsWith(HTTP_PROXY_MODEL_PREFIX)
        || reservedModelIds.has(normalizeRouteLookupId(requestedModel))
      );

      // An agent whose prompt still opens with a model tag was routed by nothing. Refused before
      // the passthrough/translated split, so it reaches neither Anthropic nor a provider.
      const backstop = parsed ? tagBackstopRefusal(parsed, messagesEndpoint, req.headers, routeIdentity) : undefined;
      if (backstop) {
        sendInvalidRequest(res, backstop);
        return;
      }

      if (unresolvedRoutedModel) {
        const message = routeUnavailableRefusal(requestedModel, undefined, messagesEndpoint, req.headers);
        if (messagesEndpoint === 'messages' && options.inferenceLogPath) {
          writeInferenceRouteUnavailableLog(options.inferenceLogPath, {
            requestId,
            modelId: requestedModel,
            statusCode: 400,
          });
        }
        sendInvalidRequest(res, message);
        return;
      }

      // Anthropic is authoritative for every `claude-` id: it answers, or refuses a removed
      // `claude-…` alias with its own 404, never with another model, and a new Anthropic family
      // keeps working. Any other id no route serves is clodex's to refuse, and is not forwarded.
      if (
        !route
        && requestedModel !== undefined
        // The same key the route lookup uses.
        && !passesWithoutRoute('proxy', normalizeRouteLookupId(requestedModel))
      ) {
        sendInvalidRequest(res, unservedModelMessage(requestedModel, messagesEndpoint, req.headers));
        return;
      }

      if (observation?.target) {
        route = webFetchRoute(options.routes, routesById, observation.target);
        if (!route || !adapter) {
          sendInvalidRequest(res, 'WebFetch target unavailable. Choose a translated model in the active catalog.');
          return;
        }
      }

      if (messagesEndpoint === 'messages' && options.inferenceLogPath) {
        const provider = route
          ? (route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown')
          : 'anthropic';
        writeInferenceRequestLog(options.inferenceLogPath, {
          requestId,
          claudeSessionId,
          modelId: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
          effort: parsed ? anthropicEffortFromRequest(parsed) : undefined,
          // Only for the route that actually carries one, using the same
          // predicate and the same resolver the adapter applies.
          serviceTier: isOpenAiOAuthRoute(route) ? oauthServiceTier() : undefined,
          provider,
          route: route ? 'translated' : 'passthrough',
          stream: Boolean(parsed?.stream),
          requestPreview: observation?.page ? undefined : getLatestMessagePreview(parsed?.messages, parsed?.system),
        });
      }

      if (messagesEndpoint === 'messages' && options.webSocketDiagnosticsLogPath) {
        const provider = route
          ? (route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown')
          : 'anthropic';
        writeWebSocketDiagnosticRequestLog(options.webSocketDiagnosticsLogPath, {
          requestId,
          claudeSessionId,
          provider,
          route: route ? 'translated' : 'passthrough',
          headers: req.headers,
          body: parsed ? parsed as unknown as Record<string, unknown> : {},
        });
      }

      if (route && adapter) {
        // The adapter resolves alias names itself and must echo the client's
        // requested model id in response messages. Encoded bodies are decoded
        // for this local hop, but their JSON model value is not rewritten.
        // Substituting the canonical route id here broke patched/alias ids in the
        // field. The window lookup does not read the response body in 2.1.261 (see
        // `.claude/docs/claude-code-internals.md`); the echo is about identity.
        if (observation) webFetchRelay?.set(requestId, { ...observation, selected: observation.target ? route : undefined });
        await forwardToAdapter(
          req,
          res,
          adapterBody,
          adapter,
          options.adapterRequest,
          adapterAgent,
          messagesEndpoint === 'messages' && options.inferenceLogPath
            ? {
                logPath: options.inferenceLogPath,
                requestId,
                claudeSessionId,
                modelId: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
                provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
                progressIntervalMs: options.responseProgressIntervalMs ?? INFERENCE_PROGRESS_INTERVAL_MS,
              }
            : undefined,
          () => shuttingDown,
          observation ? requestId : undefined,
        ).finally(() => webFetchRelay?.delete(requestId));
        return;
      }

      if (requestedModel) observation?.bind?.({ anthropicModelId: requestedModel });
      await forwardRawAnthropicRequest(
        req,
        res,
        rawBody,
        anthropicOrigin,
        options.anthropicRejectUnauthorized ?? true,
        anthropicAgent,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? (statusCode, errorContent) => writeInferenceResponseErrorLog(options.inferenceLogPath!, {
              requestId,
              modelId: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
              provider: 'anthropic',
              route: 'passthrough',
              statusCode,
              errorContent: observation?.page ? undefined : errorContent,
            })
          : undefined,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? usage => writeInferenceResponseLifecycleLog(options.inferenceLogPath!, {
              event: 'response_usage',
              requestId,
              claudeSessionId,
              modelId: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
              provider: 'anthropic',
              route: 'passthrough',
              ...usage,
            })
          : undefined,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? {
              logPath: options.inferenceLogPath,
              requestId,
              claudeSessionId,
              modelId: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
              provider: 'anthropic',
              progressIntervalMs: options.responseProgressIntervalMs ?? INFERENCE_PROGRESS_INTERVAL_MS,
            }
          : undefined,
        () => shuttingDown,
        // Only messages generation is held. count_tokens, OAuth, bootstrap and
        // telemetry calls carry no lifecycle log and short client timeouts of
        // their own, so holding them would only slow startup without a trace.
        {
          holdOutages: messagesEndpoint === 'messages',
          lookup: options.anthropicLookup,
        },
      );
      return;
    }

    await forwardRawAnthropicRequest(
      req,
      res,
      rawBody,
      anthropicOrigin,
      options.anthropicRejectUnauthorized ?? true,
      anthropicAgent,
    );
  });

  const sockets = new Set<Socket>();
  let warnedConnectSelfProxy = false;
  // One agent per proxy URL. agent.connect() opens a fresh socket on every
  // call, so sharing is safe, and a malformed proxy URL then warns once
  // instead of on every CONNECT for the life of a standalone server.
  const connectTunnelAgents = new Map<string, ReturnType<typeof outboundHttpProxyAgent>>();
  const connectTunnelAgent = (
    proxyUrl: string,
    targetUrl: string,
  ): ReturnType<typeof outboundHttpProxyAgent> => {
    if (!connectTunnelAgents.has(proxyUrl)) {
      connectTunnelAgents.set(proxyUrl, outboundHttpProxyAgent(targetUrl));
    }
    return connectTunnelAgents.get(proxyUrl);
  };
  mitmServer.on('upgrade', (req, socket, head) => {
    if (isOwnOutboundProxyHop(req.headers[OUTBOUND_PROXY_HOP_HEADER])) {
      rejectProxyLoop('https://api.anthropic.com');
      socket.once('error', () => socket.destroy());
      socket.end('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n', () => socket.destroy());
      return;
    }
    forwardAnthropicUpgrade(
      req,
      socket,
      head,
      anthropicOrigin,
      options.anthropicRejectUnauthorized ?? true,
      anthropicAgent,
      sockets,
    );
  });
  const proxyServer = http.createServer((req, res) => {
    if (isOwnOutboundProxyHop(req.headers[OUTBOUND_PROXY_HOP_HEADER])) {
      rejectProxyLoop(req.url ?? '');
      res.writeHead(508, { 'Content-Type': 'text/plain' });
      res.end('Outbound proxy loop detected');
      return;
    }
    forwardPlainHttp(req, res);
  });
  proxyServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    const ownHop = isOwnOutboundProxyHop(req.headers[OUTBOUND_PROXY_HOP_HEADER]);
    const rejectOwnHop = (): void => {
      rejectProxyLoop(`https://${req.url ?? ''}`);
      clientSocket.once('error', () => clientSocket.destroy());
      const body = 'Outbound proxy loop detected';
      clientSocket.end(
        `HTTP/1.1 508 Loop Detected\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        () => clientSocket.destroy(),
      );
    };
    if (shouldInterceptConnect(req.url ?? '')) {
      if (ownHop && anthropicViaProxy) { rejectOwnHop(); return; }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) clientSocket.unshift(head);
      mitmServer.emit('connection', clientSocket);
      return;
    }

    // Node's http server drops its own 'error' listener once it hands the
    // socket to 'connect'. Without a replacement a client reset -- or an EPIPE
    // on the 400 write below -- surfaces as an uncaughtException (issue #233).
    clientSocket.once('error', () => clientSocket.destroy());
    const target = authorityParts(req.url ?? '');
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const targetUrl = `https://${req.url}`;
    const outboundProxyUrl = outboundProxyUrlForTarget(targetUrl);
    // A bridge URL exported into this shell can name this very listener. Left
    // alone, every non-intercepted CONNECT would tunnel back into the same
    // handler, which would tunnel again, until the process runs out of
    // descriptors. The raw Anthropic passthrough guards the same way below.
    //
    // Read the bound address here rather than caching it after startup:
    // `listenTcpServer` resolves `listen()` and only then probes the port, so
    // the socket accepts connections while that probe is still running. A
    // CONNECT arriving in that window would find an unset cache and disarm the
    // guard. This handler cannot run before the server is listening, so
    // `address()` is always populated by the time it does.
    const bound = proxyServer.address();
    const selfTargeting = outboundProxyUrl !== undefined
      && bound !== null
      && typeof bound !== 'string'
      && proxyUrlTargetsListener(outboundProxyUrl, bound.address, bound.port);
    if (selfTargeting && !warnedConnectSelfProxy) {
      warnedConnectSelfProxy = true;
      // `launchClaude` mutes the parent's stderr for the child's lifetime, and
      // this fires while the child is running, so a bare console.error is never
      // seen on the `clodex claude` path.
      emitParentNotice(
        'clodex: HTTP(S)_PROXY points at this proxy; tunneling CONNECT direct',
      );
    }
    const outboundAgent = outboundProxyUrl !== undefined && !selfTargeting
      ? connectTunnelAgent(outboundProxyUrl, targetUrl)
      : undefined;
    if (ownHop && outboundAgent) { rejectOwnHop(); return; }
    if (outboundAgent) {
      let upstream: net.Socket | undefined;
      let proxyConnectStatus: number | undefined;
      req.once('proxyConnect', (response: { statusCode?: number }) => {
        proxyConnectStatus = response.statusCode;
      });
      clientSocket.once('close', () => {
        if (upstream && !upstream.destroyed) upstream.destroy();
      });
      void outboundAgent.connect(req as unknown as http.ClientRequest, {
        host: target.host,
        port: target.port,
        secureEndpoint: false,
      }).then(connected => {
        upstream = connected;
        if (proxyConnectStatus !== 200 || clientSocket.destroyed) {
          connected.destroy();
          if (!clientSocket.destroyed) {
            clientSocket.end(proxyConnectStatus === 508
              ? 'HTTP/1.1 508 Loop Detected\r\n\r\n'
              : 'HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
          }
          return;
        }
        let tunnelEstablished = false;
        sockets.add(connected);
        connected.once('close', () => {
          sockets.delete(connected);
          if (tunnelEstablished && !clientSocket.destroyed) clientSocket.destroy();
        });
        connected.once('error', () => {
          if (clientSocket.destroyed) return;
          if (tunnelEstablished) {
            clientSocket.destroy();
            return;
          }
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
        });
        tunnelEstablished = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) connected.write(head);
        clientSocket.pipe(connected);
        connected.pipe(clientSocket);
      }).catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
        }
      });
      return;
    }
    const upstream = net.connect(target.port, target.host);
    let tunnelEstablished = false;
    sockets.add(upstream);
    clientSocket.once('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.once('close', () => {
      sockets.delete(upstream);
      // stream.pipe() ends only the writable half of its destination. Some
      // CONNECT clients allow half-open sockets, so an upstream close would
      // otherwise leave the client socket (and its TLS buffers) retained.
      if (tunnelEstablished && !clientSocket.destroyed) clientSocket.destroy();
    });
    upstream.once('connect', () => {
      tunnelEstablished = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.once('error', () => {
      if (clientSocket.destroyed) return;
      if (tunnelEstablished) {
        clientSocket.destroy();
        return;
      }
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
    });
  });

  let address: AddressInfo;
  try {
    address = await listenTcpServer(
      proxyServer,
      options.port ?? 0,
      options.host ?? '127.0.0.1',
    );
  } catch (err) {
    adapterAgent?.destroy();
    adapter?.close();
    throw err;
  }
  if (anthropicProxyUrl && proxyUrlTargetsListener(
    anthropicProxyUrl,
    address.address,
    address.port,
  )) {
    console.error(
      'clodex: HTTP(S)_PROXY points at this proxy; sending Anthropic passthrough direct',
    );
  } else {
    anthropicAgent = outboundHttpProxyAgent(anthropicOrigin.href);
    anthropicViaProxy = anthropicAgent !== undefined;
  }
  // Without this the passthrough falls back to https.globalAgent, whose pool is
  // shared with every other https client in the process and outlives close().
  anthropicAgent ??= createPassthroughAgent();
  // The routes are the adapter's: it is what serves or refuses every id the MITM routes to it. A
  // saved name the MITM refuses itself, before the adapter (an alias whose target is not a
  // favourite, a saved spelling), is listed as refused.
  const bridge = publishGatewayBridge('proxy', address.port, 'route-id', withBridgeRefusals(
    adapter?.bridgeRoutes ?? new Map(),
    new Map([...reservedModelIds].filter(id => !routesById.has(id)).map(id => [id, undefined] as const)),
  ));

  return {
    host: options.host ?? '127.0.0.1',
    port: address.port,
    caCertPath: certificates.caCertPath,
    modelIds: [
      ...(options.modelAliases ?? []).map(alias => alias.name),
      ...options.routes.map(route => route.aliasId),
    ],
    inferenceLogPath: options.inferenceLogPath,
    webSocketDiagnosticsLogPath: options.webSocketDiagnosticsLogPath,
    close: async () => {
      shuttingDown = true;
      webFetch?.close();
      webFetchRelay?.clear();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => proxyServer.close(() => resolve()));
      mitmServer.close();
      for (const agent of connectTunnelAgents.values()) agent?.destroy();
      connectTunnelAgents.clear();
      anthropicAgent?.destroy();
      adapter?.close();
      bridge?.remove();
    },
  };
}
