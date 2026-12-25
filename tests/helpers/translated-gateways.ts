// The three gateways a translated Claude Code request can arrive at, each started in-process in
// front of a scripted OpenAI-compatible upstream: the `clodex claude --endpoint` gateway
// (`src/proxy.ts`), proxy mode (the MITM of api.anthropic.com in `src/http-proxy/server.ts`, which
// forwards to that same gateway) and `clodex server` (`src/server/router.ts`).
import http from 'node:http';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { once } from 'node:events';
import { ensureHttpProxyCertificates } from '../../src/http-proxy/ca.js';
import { startHttpProxy } from '../../src/http-proxy/server.js';
import { startProxyCatalog, type ProxyRoute } from '../../src/proxy.js';
import { createGatewayModelCatalog } from '../../src/server/models.js';
import { startServer } from '../../src/server/router.js';
import type { ScriptedOpenAiUpstream } from './scripted-openai-upstream.js';

export interface Reply { status: number; contentType: string; text: string }

export interface GatewayLogs {
  inferenceLogPath?: string;
  /** Turns debug logging (`--trace`) on, written here. */
  debugLogPath?: string;
}

export interface Gateway {
  /** The model id this gateway's requests name. */
  model: string;
  /** POST `/v1/messages`; `body` is merged over `{ model, max_tokens: 100 }`. */
  send: (body: object, headers: Record<string, string>) => Promise<Reply>;
  close: () => Promise<void>;
}

export type GatewayKind = 'endpoint' | 'proxy' | 'server';
export const GATEWAY_KINDS: readonly GatewayKind[] = ['endpoint', 'proxy', 'server'];

export const ROUTE_ID = 'clodex:test:translated-model';

export function translatedRoute(upstream: ScriptedOpenAiUpstream, refreshToken: () => Promise<string>, contextWindow: number): ProxyRoute {
  return {
    aliasId: ROUTE_ID,
    realModelId: 'translated-model',
    displayName: 'Translated Model',
    upstreamUrl: '',
    apiKey: 'provider-key',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai-compatible',
    baseURL: upstream.baseURL,
    providerId: 'test-provider',
    authType: 'oauth',
    refreshToken,
    contextWindow,
  };
}

export function post(port: number, path: string, payload: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', data => { text += data; });
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        contentType: String(response.headers['content-type'] ?? ''),
        text,
      }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

/** Undo HTTP/1.1 chunked transfer coding. */
function dechunk(raw: string): string {
  let out = '';
  let rest = raw;
  for (;;) {
    const lineEnd = rest.indexOf('\r\n');
    const size = Number.parseInt(rest.slice(0, lineEnd), 16);
    if (!(size > 0)) return out;
    const start = lineEnd + 2;
    const bytes = Buffer.from(rest.slice(start), 'utf8');
    const piece = bytes.subarray(0, size).toString('utf8');
    out += piece;
    rest = rest.slice(start + piece.length + 2);
  }
}

/** One request through proxy mode's MITM of api.anthropic.com, as a proxied Claude Code sends it. */
export async function postThroughMitm(
  proxyPort: number, payload: string | Buffer, headers: Record<string, string>,
  path = '/v1/messages', signal?: AbortSignal,
): Promise<Reply> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let head = Buffer.alloc(0);
  while (!head.includes('\r\n\r\n')) head = Buffer.concat([head, (await once(socket, 'data'))[0] as Buffer]);
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
  await once(secure, 'secureConnect');
  let response = '';
  const whole = new Promise<void>((resolve, reject) => {
    secure.on('error', reject);
    secure.on('close', () => resolve());
    secure.on('data', data => {
      response += data.toString();
      const headEnd = response.indexOf('\r\n\r\n');
      if (headEnd === -1) return;
      const length = /\r\ncontent-length: (\d+)/i.exec(response.slice(0, headEnd))?.[1];
      const body = response.slice(headEnd + 4);
      if (length !== undefined ? Buffer.byteLength(body) >= Number(length) : body.endsWith('0\r\n\r\n')) resolve();
    });
  });
  signal?.addEventListener('abort', () => secure.destroy(), { once: true });
  secure.write([
    `POST ${path} HTTP/1.1`,
    'Host: api.anthropic.com',
    'Authorization: Bearer subscription-oauth-token',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ].join('\r\n'));
  secure.write(payload);
  await whole;
  secure.destroy();
  const headEnd = response.indexOf('\r\n\r\n');
  const responseHead = response.slice(0, headEnd);
  const body = response.slice(headEnd + 4);
  return {
    status: Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] ?? 0),
    contentType: /\r\ncontent-type: ([^\r\n]*)/i.exec(responseHead)?.[1] ?? '',
    text: /\r\ntransfer-encoding: chunked/i.test(responseHead) ? dechunk(body) : body,
  };
}

/**
 * Start one gateway. `refreshToken` is the route's credential callback for the two `src/proxy.ts`
 * gateways; `clodex server` resolves credentials through `resolveProviderCredential`, which the
 * calling test mocks.
 */
export async function startTranslatedGateway(
  kind: GatewayKind,
  upstream: ScriptedOpenAiUpstream,
  refreshToken: () => Promise<string>,
  contextWindow: number,
  logs: GatewayLogs = {},
): Promise<Gateway> {
  const body = (model: string, extra: object) => JSON.stringify({ model, max_tokens: 100, ...extra });
  if (kind === 'endpoint') {
    const handle = await startProxyCatalog(
      [translatedRoute(upstream, refreshToken, contextWindow)],
      ROUTE_ID,
      logs.debugLogPath !== undefined,
      logs.inferenceLogPath,
      logs.debugLogPath,
    );
    return {
      model: ROUTE_ID,
      send: (extra, headers) => post(handle.port, '/v1/messages', body(ROUTE_ID, extra), { Authorization: `Bearer ${handle.token}`, ...headers }),
      close: async () => handle.close(),
    };
  }
  if (kind === 'proxy') {
    const proxy = await startHttpProxy({
      routes: [translatedRoute(upstream, refreshToken, contextWindow)],
      debug: logs.debugLogPath !== undefined,
      debugLogPath: logs.debugLogPath,
      inferenceLogPath: logs.inferenceLogPath,
    });
    return {
      model: ROUTE_ID,
      send: (extra, headers) => postThroughMitm(proxy.port, body(ROUTE_ID, extra), headers),
      close: async () => proxy.close(),
    };
  }
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    apiKey: 'provider-key',
    serverPassword: null,
    inferenceLogPath: logs.inferenceLogPath,
    debugLogPath: logs.debugLogPath,
    catalog: createGatewayModelCatalog([{
      id: 'translated-model',
      name: 'Translated Model',
      isFree: false,
      brand: 'Other',
      providerId: 'test-provider',
      sourceBackend: 'test-provider',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      apiBaseUrl: upstream.baseURL,
      authType: 'oauth',
      authRef: 'test-provider:default',
      contextWindow,
    }]),
  });
  return {
    model: 'translated-model',
    send: (extra, headers) => post(server.port, '/anthropic/v1/messages', body('translated-model', extra), headers),
    close: async () => {
      server.server.closeAllConnections();
      await new Promise<void>(resolve => server.server.close(() => resolve()));
    },
  };
}

/** A reply with its per-request random ids replaced, so two runs can be compared byte for byte. */
export function normalizeReply(reply: Reply): Reply {
  return {
    ...reply,
    text: reply.text
      .replace(/\b(msg|clodex)_[A-Za-z0-9]+/g, '$1_<id>')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>'),
  };
}
