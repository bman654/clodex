import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { once } from 'node:events';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { constants as zlibConstants, createGzip, gunzipSync } from 'node:zlib';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { startHttpProxy } from '../src/http-proxy/server.js';

// An upstream connection that fails after the response has started must reach
// the client as a cut connection carrying nothing but the upstream's own bytes.
// The failures are staged as a raw TCP reset because node reports a socket
// error on the REQUEST even when the response is already under way; that is the
// arrival point where clodex used to append an error message to the body.

const testHome = mkdtempSync(join(tmpdir(), 'clodex-http-proxy-midstream-'));
const previousClodexHome = process.env['CLODEX_HOME'];
const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'] as const;
let savedProxyEnv: Partial<Record<typeof PROXY_ENV[number], string>> = {};

beforeAll(() => { process.env['CLODEX_HOME'] = testHome; });
afterAll(() => {
  if (previousClodexHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousClodexHome;
  rmSync(testHome, { recursive: true, force: true });
});
beforeEach(() => {
  savedProxyEnv = {};
  for (const name of PROXY_ENV) {
    const value = process.env[name];
    if (value !== undefined) savedProxyEnv[name] = value;
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of PROXY_ENV) {
    const value = savedProxyEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  return address.port;
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function connectMitm(proxyPort: number, ca: string): Promise<tls.TLSSocket> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let response = Buffer.alloc(0);
  while (!response.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    response = Buffer.concat([response, chunk]);
  }
  const boundary = response.indexOf('\r\n\r\n') + 4;
  expect(response.subarray(0, boundary).toString()).toContain('200 Connection Established');
  const remainder = response.subarray(boundary);
  if (remainder.length > 0) socket.unshift(remainder);
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca });
  await once(secure, 'secureConnect');
  return secure;
}

/** Everything a client socket receives, as bytes, and whether it has closed. */
function record(socket: net.Socket): { bytes: () => Buffer; closed: () => boolean } {
  const chunks: Buffer[] = [];
  let closed = false;
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => {});
  socket.once('close', () => { closed = true; });
  return { bytes: () => Buffer.concat(chunks), closed: () => closed };
}

interface ParsedResponse {
  head: string;
  /** The de-chunked body bytes received so far. */
  body: Buffer;
  /** The terminating zero-length chunk arrived: the client saw a whole response. */
  complete: boolean;
}

function parseChunkedResponse(raw: Buffer): ParsedResponse | undefined {
  const headEnd = raw.indexOf('\r\n\r\n');
  if (headEnd < 0) return undefined;
  const head = raw.subarray(0, headEnd).toString('latin1');
  expect(head.toLowerCase()).toContain('transfer-encoding: chunked');
  const parts: Buffer[] = [];
  let offset = headEnd + 4;
  for (;;) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('latin1'), 16);
    if (size === 0) return { head, body: Buffer.concat(parts), complete: true };
    if (raw.length < lineEnd + 2 + size) break;
    parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return { head, body: Buffer.concat(parts), complete: false };
}

async function waitFor(done: () => boolean, describe: () => string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${describe()}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function readLog(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
}

/** What a partial gzip stream decodes to so far, or undefined while even its header is incomplete. */
function gunzipPrefix(bytes: Buffer): string | undefined {
  try {
    return gunzipSync(bytes, { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString();
  } catch {
    return undefined;
  }
}

function messagesRequest(content: string, extraHeaders: string[] = []): string {
  const body = JSON.stringify({ model: 'claude-opus-4-8', messages: [{ role: 'user', content }], stream: true });
  return [
    'POST /v1/messages HTTP/1.1',
    'Host: api.anthropic.com',
    'Content-Type: application/json',
    ...extraHeaders,
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: keep-alive',
    '',
    '',
  ].join('\r\n') + body;
}

/** Map an https/http origin's raw TCP sockets by client port, so a test can reset one. */
function trackRawSockets(server: net.Server): Map<number, net.Socket> {
  const rawByPort = new Map<number, net.Socket>();
  server.on('connection', (raw: net.Socket) => {
    if (raw.remotePort !== undefined) rawByPort.set(raw.remotePort, raw);
  });
  return rawByPort;
}

/**
 * An HTTPS origin that speaks raw bytes, for answers node's http server will not produce: a body
 * that ends at connection close, or a reply sent before the request body has been read. `respond`
 * gets each connection's TLS socket, its raw TCP socket (to reset), the connection's ordinal and
 * the request bytes read so far; it is called on every read until it returns true.
 */
function rawTlsOrigin(
  respond: (secure: tls.TLSSocket, raw: net.Socket, connection: number, received: string) => boolean,
): { origin: net.Server; originSockets: net.Socket[] } {
  const certificates = ensureHttpProxyCertificates();
  const originSockets: net.Socket[] = [];
  let connections = 0;
  const origin = net.createServer(raw => {
    originSockets.push(raw);
    raw.on('error', () => {});
    connections += 1;
    const connection = connections;
    const secure = new tls.TLSSocket(raw, { isServer: true, key: certificates.serverKey, cert: certificates.serverCert });
    secure.on('error', () => {});
    let received = '';
    let answered = false;
    secure.on('data', (chunk: Buffer) => {
      if (answered) return;
      received += chunk.toString('latin1');
      answered = respond(secure, raw, connection, received);
    });
  });
  return { origin, originSockets };
}

/** Tear down without hanging on a connection a failed test left open. */
async function shutdown(
  proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined,
  origin: http.Server | https.Server | net.Server,
  clients: net.Socket[],
  originSockets: net.Socket[] = [],
): Promise<void> {
  for (const client of clients) client.destroy();
  for (const socket of originSockets) socket.destroy();
  if ('closeAllConnections' in origin) origin.closeAllConnections();
  await proxy?.close();
  await closeServer(origin);
}

describe('a connection failure after the response has started', () => {
  it('cuts an Anthropic passthrough stream without adding to its compressed body', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'passthrough-midstream.jsonl');
    const events = 'event: message_start\ndata: {"type":"message_start"}\n\nevent: ping\ndata: {"type":"ping"}\n\n';
    let sent = Buffer.alloc(0);
    let flushed = false;
    let resetUpstream: (() => void) | undefined;
    const origin = https.createServer({ key: certificates.serverKey, cert: certificates.serverCert }, (req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' });
      const gzip = createGzip();
      gzip.on('data', (chunk: Buffer) => {
        sent = Buffer.concat([sent, chunk]);
        res.write(chunk);
      });
      gzip.write(events);
      gzip.flush(zlibConstants.Z_SYNC_FLUSH, () => { flushed = true; });
      resetUpstream = () => rawByPort.get(req.socket.remotePort ?? -1)?.resetAndDestroy();
    });
    const rawByPort = trackRawSockets(origin);
    const originPort = await listen(origin);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({
        routes: [],
        inferenceLogPath,
        anthropicOrigin: `https://127.0.0.1:${originPort}`,
        anthropicRejectUnauthorized: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      clients.push(secure);
      const client = record(secure);
      secure.write(messagesRequest('stream then fail', ['Accept-Encoding: gzip']));

      // Fail the upstream only once the client holds every byte the origin sent,
      // and those bytes decode to all of the events: the response has
      // demonstrably started on the client's side.
      await waitFor(() => {
        const parsed = parseChunkedResponse(client.bytes());
        return flushed && parsed !== undefined && parsed.body.length === sent.length
          && gunzipPrefix(parsed.body) === events;
      }, () => `expected the partial stream, got ${client.bytes().length} bytes`);
      resetUpstream?.();
      await waitFor(
        () => client.closed() || parseChunkedResponse(client.bytes())?.complete === true,
        () => 'expected the proxy to end the client connection',
      );

      const parsed = parseChunkedResponse(client.bytes());
      expect(parsed?.head).toMatch(/^HTTP\/1\.1 200 /);
      expect(parsed?.head.toLowerCase()).toContain('content-encoding: gzip');
      expect(parsed?.complete).toBe(false);
      expect(parsed?.body.equals(sent)).toBe(true);
      expect(client.closed()).toBe(true);

      const entries = readLog(inferenceLogPath);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        phase: 'streaming',
        errorType: 'ECONNRESET',
        terminationSource: 'upstream_failure',
      }));
      expect(entries.some(entry => entry['event'] === 'upstream_error')).toBe(false);
      expect(entries.some(entry => entry['event'] === 'response_completed')).toBe(false);
    } finally {
      await shutdown(proxy, origin, clients);
    }
  }, 20_000);

  // A response queued behind an earlier one on the same connection has no
  // socket of its own yet. Destroying only that response leaves the client
  // waiting on a connection that never closes (Node 24 and 26). A reset
  // reaches the proxy on the upstream request; a clean close only on the
  // upstream response, which copyResponse handles.
  it.each([
    { failure: 'reset', expectedError: 'ECONNRESET' },
    { failure: 'clean close', expectedError: 'ECONNRESET' },
  ])('closes the connection when a pipelined passthrough answer fails ($failure) while queued', async ({ failure, expectedError }) => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, `passthrough-pipelined-${failure.replace(' ', '-')}.jsonl`);
    let resetSecond: (() => void) | undefined;
    const origin = https.createServer({ key: certificates.serverKey, cert: certificates.serverCert }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.once('end', () => {
        const which = Buffer.concat(chunks).toString().includes('"second"') ? 'second' : 'first';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: ping\ndata: {"which":"${which}"}\n\n`);
        // The first answer stays open: it is still streaming when the second fails.
        if (which === 'second') {
          resetSecond = failure === 'reset'
            ? () => rawByPort.get(req.socket.remotePort ?? -1)?.resetAndDestroy()
            : () => req.socket.destroy();
        }
      });
    });
    const rawByPort = trackRawSockets(origin);
    const originPort = await listen(origin);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({
        routes: [],
        inferenceLogPath,
        anthropicOrigin: `https://127.0.0.1:${originPort}`,
        anthropicRejectUnauthorized: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      clients.push(secure);
      const client = record(secure);
      secure.write(messagesRequest('first') + messagesRequest('second'));

      // Both answers have reached the proxy: response_started is logged on an
      // answer's first body byte, after its headers were handed to the client.
      await waitFor(
        () => resetSecond !== undefined
          && client.bytes().toString().includes('"which":"first"')
          && readLog(inferenceLogPath).filter(entry => entry['event'] === 'response_started').length === 2,
        () => `expected both answers to start, got ${JSON.stringify(client.bytes().toString().slice(-200))}`,
      );
      resetSecond?.();
      await waitFor(() => client.closed(), () => 'expected the proxy to close the pipelined connection');

      expect(client.bytes().toString()).not.toContain('Anthropic upstream unreachable');
      expect(readLog(inferenceLogPath)).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        errorType: expectedError,
        terminationSource: 'upstream_failure',
      }));
    } finally {
      await shutdown(proxy, origin, clients);
    }
  }, 20_000);

  it('cuts a passthrough answer whose body ends at connection close, so it cannot look complete', async () => {
    // Node completes a close-delimited response at the reset instead of
    // failing it, so only the cut made on the request's error keeps the
    // client from receiving a clean end on a truncated body.
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'passthrough-close-delimited.jsonl');
    const event = 'event: ping\ndata: {"type":"ping"}\n\n';
    let resetUpstream: (() => void) | undefined;
    const { origin, originSockets } = rawTlsOrigin((secure, raw, _connection, received) => {
      if (!received.includes('\r\n\r\n')) return false;
      secure.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n${event}`);
      resetUpstream = () => raw.resetAndDestroy();
      return true;
    });
    const originPort = await listen(origin);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({
        routes: [],
        inferenceLogPath,
        anthropicOrigin: `https://127.0.0.1:${originPort}`,
        anthropicRejectUnauthorized: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      clients.push(secure);
      const client = record(secure);
      secure.write(messagesRequest('close-delimited'));

      await waitFor(
        () => parseChunkedResponse(client.bytes())?.body.toString() === event,
        () => `expected the partial stream, got ${JSON.stringify(client.bytes().toString().slice(-200))}`,
      );
      resetUpstream?.();
      await waitFor(
        () => client.closed() || parseChunkedResponse(client.bytes())?.complete === true,
        () => 'expected the proxy to end the client connection',
      );

      const parsed = parseChunkedResponse(client.bytes());
      expect(parsed?.complete).toBe(false);
      expect(parsed?.body.toString()).toBe(event);
      expect(client.closed()).toBe(true);
      expect(readLog(inferenceLogPath)).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        errorType: 'ECONNRESET',
      }));
    } finally {
      await shutdown(proxy, origin, clients, originSockets);
    }
  }, 20_000);

  it('keeps the connection, and the answer, when the upstream fails after its answer finished', async () => {
    // The origin answers a large upload in full (a keep-alive 429) before
    // reading it, then resets while the proxy is still uploading. The client
    // already has the whole answer and sends its next request on the same
    // connection; the late failure must not cut that request, the 429 it
    // received in full is not a failed response, and the failure must not
    // escape as an uncaught exception. On Node versions without the fix (see
    // keepLateSocketErrorsHandled) the error may never reach the request: Node
    // can let go of the socket first and raise it on the socket alone, so the
    // test waits for that socket to close, which works on every version.
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'passthrough-late-error.jsonl');
    const limited = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}';
    const first = 'event: message_start\ndata: {"n":1}\n\n';
    const last = 'event: message_stop\ndata: {"n":2}\n\n';
    let resetFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    const { origin, originSockets } = rawTlsOrigin((secure, raw, connection, received) => {
      const headEnd = received.indexOf('\r\n\r\n');
      if (headEnd < 0) return false;
      if (connection === 1) {
        secure.write(`HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${limited.length}\r\n\r\n${limited}`);
        secure.pause();
        resetFirst = () => raw.resetAndDestroy();
        return true;
      }
      const length = Number(/content-length: (\d+)/i.exec(received)?.[1] ?? 0);
      if (received.length - (headEnd + 4) < length) return false;
      secure.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${first.length.toString(16)}\r\n${first}\r\n`);
      finishSecond = () => secure.write(`${last.length.toString(16)}\r\n${last}\r\n0\r\n\r\n`);
      return true;
    });
    const originPort = await listen(origin);
    // Nothing in the proxy's output marks a late failure once it is handled,
    // so watch node's own reports of the proxy's upstream request.
    let firstUpstreamSocket: net.Socket | null = null;
    const firstUpstream = (): net.Socket | null => firstUpstreamSocket;
    const onRequestStart = (message: unknown): void => {
      if (firstUpstreamSocket !== null) return;
      if (typeof message !== 'object' || message === null || !('request' in message)) return;
      const { request } = message;
      if (request instanceof http.ClientRequest && request.path === '/v1/messages') firstUpstreamSocket = request.socket;
    };
    const escaped: unknown[] = [];
    const onEscape = (error: unknown): void => { escaped.push(error); };
    diagnosticsChannel.subscribe('http.client.request.start', onRequestStart);
    process.on('uncaughtException', onEscape);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({
        routes: [],
        inferenceLogPath,
        anthropicOrigin: `https://127.0.0.1:${originPort}`,
        anthropicRejectUnauthorized: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      clients.push(secure);
      const client = record(secure);
      secure.write(messagesRequest('x'.repeat(30 * 1024 * 1024)));
      await waitFor(() => client.bytes().toString('latin1').includes('slow down'), () => 'expected the 429');
      secure.write(messagesRequest('second'));
      await waitFor(
        () => finishSecond !== undefined && client.bytes().toString('latin1').includes('"n":1'),
        () => 'expected the second answer to start',
      );

      const upstream = firstUpstream();
      if (upstream === null) throw new Error('no upstream socket was seen');
      // Not events.once: it would listen for 'error' itself.
      const upstreamClosed = new Promise(resolve => upstream.once('close', resolve));
      resetFirst?.();
      await upstreamClosed;
      await new Promise(resolve => setImmediate(resolve));
      expect(upstream.errored).not.toBeNull();
      finishSecond?.();
      await waitFor(
        () => client.closed() || client.bytes().toString('latin1').includes('"n":2'),
        () => 'expected the second answer to finish',
      );

      expect(client.closed()).toBe(false);
      expect(client.bytes().toString('latin1')).toContain('"n":2');
      const entries = readLog(inferenceLogPath);
      expect(entries).toContainEqual(expect.objectContaining({ event: 'response_completed', statusCode: 429 }));
      expect(entries.some(entry => entry['event'] === 'response_failed')).toBe(false);
      expect(escaped).toEqual([]);
    } finally {
      process.off('uncaughtException', onEscape);
      diagnosticsChannel.unsubscribe('http.client.request.start', onRequestStart);
      await shutdown(proxy, origin, clients, originSockets);
    }
  }, 30_000);

  it('cuts a plain-HTTP proxied response without adding to its body', async () => {
    let resetUpstream: (() => void) | undefined;
    const origin = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      resetUpstream = () => req.socket.resetAndDestroy();
    });
    const originPort = await listen(origin);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({ routes: [] });
      const socket = net.connect(proxy.port, '127.0.0.1');
      clients.push(socket);
      await once(socket, 'connect');
      const client = record(socket);
      socket.write([
        `GET http://127.0.0.1:${originPort}/resource HTTP/1.1`,
        `Host: 127.0.0.1:${originPort}`,
        'Connection: keep-alive',
        '',
        '',
      ].join('\r\n'));

      await waitFor(
        () => parseChunkedResponse(client.bytes())?.body.toString() === 'partial',
        () => `expected the partial body, got ${JSON.stringify(client.bytes().toString())}`,
      );
      resetUpstream?.();
      await waitFor(
        () => client.closed() || parseChunkedResponse(client.bytes())?.complete === true,
        () => 'expected the proxy to end the client connection',
      );

      const parsed = parseChunkedResponse(client.bytes());
      expect(parsed?.head).toMatch(/^HTTP\/1\.1 200 /);
      expect(parsed?.complete).toBe(false);
      expect(parsed?.body.toString()).toBe('partial');
      expect(client.closed()).toBe(true);
    } finally {
      await shutdown(proxy, origin, clients);
    }
  }, 20_000);

  it('cuts a plain-HTTP response whose body ends at connection close, so it cannot look complete', async () => {
    const originSockets: net.Socket[] = [];
    let resetUpstream: (() => void) | undefined;
    const origin = net.createServer(raw => {
      originSockets.push(raw);
      raw.on('error', () => {});
      let received = '';
      raw.on('data', (chunk: Buffer) => {
        received += chunk.toString('latin1');
        if (resetUpstream || !received.includes('\r\n\r\n')) return;
        raw.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\npartial');
        resetUpstream = () => raw.resetAndDestroy();
      });
    });
    const originPort = await listen(origin);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy({ routes: [] });
      const socket = net.connect(proxy.port, '127.0.0.1');
      clients.push(socket);
      await once(socket, 'connect');
      const client = record(socket);
      socket.write([
        `GET http://127.0.0.1:${originPort}/resource HTTP/1.1`,
        `Host: 127.0.0.1:${originPort}`,
        'Connection: keep-alive',
        '',
        '',
      ].join('\r\n'));

      await waitFor(
        () => parseChunkedResponse(client.bytes())?.body.toString() === 'partial',
        () => `expected the partial body, got ${JSON.stringify(client.bytes().toString())}`,
      );
      resetUpstream?.();
      await waitFor(
        () => client.closed() || parseChunkedResponse(client.bytes())?.complete === true,
        () => 'expected the proxy to end the client connection',
      );

      const parsed = parseChunkedResponse(client.bytes());
      expect(parsed?.complete).toBe(false);
      expect(parsed?.body.toString()).toBe('partial');
      expect(client.closed()).toBe(true);
    } finally {
      await shutdown(proxy, origin, clients, originSockets);
    }
  }, 20_000);

  it('still answers 502 with the reason when a plain-HTTP upstream fails before replying', async () => {
    const unavailable = http.createServer();
    const unavailablePort = await listen(unavailable);
    await closeServer(unavailable);
    const proxy = await startHttpProxy({ routes: [] });
    const socket = net.connect(proxy.port, '127.0.0.1');
    try {
      await once(socket, 'connect');
      const client = record(socket);
      socket.write([
        `GET http://127.0.0.1:${unavailablePort}/resource HTTP/1.1`,
        `Host: 127.0.0.1:${unavailablePort}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
      await waitFor(() => client.closed(), () => 'expected the proxy to answer and close');

      const response = client.bytes().toString();
      expect(response).toMatch(/^HTTP\/1\.1 502 /);
      expect(response).toContain('Proxy upstream unreachable: connect ECONNREFUSED');
    } finally {
      socket.destroy();
      await proxy.close();
    }
  }, 20_000);
});

function isListener(value: unknown): value is (...args: unknown[]) => void {
  return typeof value === 'function';
}

describe('an upstream socket error after the request has let go of the socket', () => {
  // Node versions without the fix (see keepLateSocketErrorsHandled) can
  // release a keep-alive socket when a request-body write fails after the
  // response completed: they remove their own 'error' listener just before the
  // write error is emitted on the socket. Fixed versions keep the listener, so these
  // checks remove it themselves and only show that each route's socket has a
  // listener of clodex's own. The passthrough test above shows the real early
  // release on versions without the fix; no plain-HTTP crash has been
  // reproduced, so for that route the listener is hardening. The proxy starts
  // no process-level handler without model routes, so an error nobody handles
  // would end the process.
  it.each(['passthrough', 'plain HTTP'] as const)('does not escape as an uncaught exception (%s)', async route => {
    const certificates = ensureHttpProxyCertificates();
    const limited = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}';
    const early429 = `HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${limited.length}\r\n\r\n${limited}`;
    const upstreamPath = route === 'passthrough' ? '/v1/messages' : '/upload';
    let resetUpstream: (() => void) | undefined;
    // Answer the whole request before reading its body, then stop reading.
    const answerEarly = (connection: net.Socket | tls.TLSSocket, raw: net.Socket, received: string): boolean => {
      if (!received.includes('\r\n\r\n')) return false;
      connection.write(early429);
      connection.pause();
      resetUpstream = () => raw.resetAndDestroy();
      return true;
    };
    const plainSockets: net.Socket[] = [];
    const { origin, originSockets } = route === 'passthrough'
      ? rawTlsOrigin((secure, raw, _connection, received) => answerEarly(secure, raw, received))
      : {
          origin: net.createServer(raw => {
            plainSockets.push(raw);
            raw.on('error', () => {});
            let received = '';
            let answered = false;
            raw.on('data', (chunk: Buffer) => {
              if (answered) return;
              received += chunk.toString('latin1');
              answered = answerEarly(raw, raw, received);
            });
          }),
          originSockets: plainSockets,
        };
    const originPort = await listen(origin);

    // Node announces the passthrough's TLS request once its buffered body is
    // written; a piped plain-HTTP body is never finished here, so that route's
    // socket is taken from net instead, by the port it connects to.
    let upstreamSocket: net.Socket | null = null;
    const plainUpstreamSockets: net.Socket[] = [];
    const onRequestStart = (message: unknown): void => {
      if (typeof message !== 'object' || message === null || !('request' in message)) return;
      const { request } = message;
      if (request instanceof http.ClientRequest && request.path === upstreamPath) upstreamSocket = request.socket;
    };
    const onClientSocket = (message: unknown): void => {
      if (typeof message !== 'object' || message === null || !('socket' in message)) return;
      if (message.socket instanceof net.Socket) plainUpstreamSockets.push(message.socket);
    };
    const findUpstreamSocket = (): net.Socket | null => upstreamSocket
      ?? plainUpstreamSockets.find(socket => socket.remotePort === originPort) ?? null;
    const escaped: unknown[] = [];
    const onEscape = (error: unknown): void => { escaped.push(error); };
    diagnosticsChannel.subscribe('http.client.request.start', onRequestStart);
    diagnosticsChannel.subscribe('net.client.socket', onClientSocket);
    process.on('uncaughtException', onEscape);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    const clients: net.Socket[] = [];
    try {
      proxy = await startHttpProxy(route === 'passthrough'
        ? { routes: [], anthropicOrigin: `https://127.0.0.1:${originPort}`, anthropicRejectUnauthorized: false }
        : { routes: [] });
      const body = 'x'.repeat(30 * 1024 * 1024);
      let client: ReturnType<typeof record>;
      if (route === 'passthrough') {
        const secure = await connectMitm(proxy.port, certificates.caCert);
        clients.push(secure);
        client = record(secure);
        secure.write(messagesRequest(body));
      } else {
        const socket = net.connect(proxy.port, '127.0.0.1');
        clients.push(socket);
        await once(socket, 'connect');
        client = record(socket);
        socket.write([
          `POST http://127.0.0.1:${originPort}${upstreamPath} HTTP/1.1`,
          `Host: 127.0.0.1:${originPort}`,
          'Content-Type: text/plain',
          `Content-Length: ${body.length}`,
          '',
          '',
        ].join('\r\n') + body);
      }
      await waitFor(
        () => findUpstreamSocket() !== null && client.bytes().toString('latin1').includes('slow down'),
        () => 'expected the early 429 to reach the client',
      );
      const socket = findUpstreamSocket();
      if (socket === null) throw new Error('no upstream socket was seen');
      const nodeListeners = socket.listeners('error').filter(listener => listener.name === 'socketErrorListener');
      expect(nodeListeners).toHaveLength(1);
      for (const listener of nodeListeners) if (isListener(listener)) socket.removeListener('error', listener);

      // Not events.once: it would listen for 'error' itself.
      const closed = new Promise(resolve => socket.once('close', resolve));
      resetUpstream?.();
      await closed;
      await new Promise(resolve => setImmediate(resolve));

      expect(socket.errored).not.toBeNull();
      expect(escaped).toEqual([]);
    } finally {
      process.off('uncaughtException', onEscape);
      diagnosticsChannel.unsubscribe('http.client.request.start', onRequestStart);
      diagnosticsChannel.unsubscribe('net.client.socket', onClientSocket);
      await shutdown(proxy, origin, clients, originSockets);
    }
  }, 30_000);
});
