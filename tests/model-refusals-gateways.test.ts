// What the three gateways refuse before any upstream is contacted: an agent request whose prompt
// still opens with a model tag (the tag backstop), and a model id the gateway does not serve. Each
// leg runs the real gateway; only the upstreams are fakes, and they count every request they get.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { makeRouteResolver, resolveCatalogModelAliases, singleModelAliases } from '../src/catalog.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { startServer } from '../src/server/router.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { localProvidersToServerModels } from '../src/provider-catalog.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import type { LocalProvider, ModelAlias } from '../src/types.js';

const AGENT = { 'x-claude-code-agent-id': 'a4aa0e2850d1d0a1d' };
const NOT_STARTED = 'The agent was NOT started. Do not retry it on a different model; tell the user.';
const unserved = (id: string) => `clodex does not serve '${id}': no model or alias by that name is configured (the alias may have been removed). Run \`clodex models --list\`.`;

interface Reply { status: number; body: { model?: string; error?: { message?: string } } }

/** A Claude Code agent request: a reminder block, then the agent's own prompt. */
function agentBody(model: string, prompt: string): Record<string, unknown> {
  return {
    model,
    max_tokens: 16,
    stream: false,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>\nAttribution lines.\n</system-reminder>\n' },
        { type: 'text', text: prompt },
      ],
    }],
  };
}

// ── Fake upstreams ──────────────────────────────────────────────────

/** Every model id an upstream (the provider or Anthropic) was asked for, in order. */
const received: string[] = [];
/** An Anthropic-format upstream: answers every message and records the model it was asked for. */
const answer: http.RequestListener = async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const model = (JSON.parse(Buffer.concat(chunks).toString() || '{}') as { model?: string }).model ?? '';
  received.push(model);
  res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
  res.end(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
};

let providerUpstream: http.Server;
let providerUrl: string;
let anthropicOrigin: https.Server;
let anthropicOriginPort: number;

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

beforeAll(async () => {
  providerUpstream = http.createServer(answer);
  providerUrl = `http://127.0.0.1:${await listen(providerUpstream)}`;
  const certificates = ensureHttpProxyCertificates();
  anthropicOrigin = https.createServer({ key: certificates.serverKey, cert: certificates.serverCert }, answer);
  anthropicOriginPort = await listen(anthropicOrigin);
});

afterAll(async () => {
  providerUpstream.closeAllConnections();
  anthropicOrigin.closeAllConnections();
  await Promise.all([
    new Promise(resolve => providerUpstream.close(resolve)),
    new Promise(resolve => anthropicOrigin.close(resolve)),
  ]);
});

beforeEach(() => { received.length = 0; });

function provider(): LocalProvider {
  const model = (id: string) => ({
    id, upstreamModelId: id, name: id, family: 'test', brand: 'Other',
    modelFormat: 'anthropic' as const, baseUrl: providerUrl, contextWindow: 200_000,
  });
  return { id: 'test-provider', name: 'Test Provider', apiKey: 'provider-key', models: [model('launch-model'), model('review-model')] };
}

/** A ChatGPT model with Daybreak, for aliases whose route options differ. Only ever refused here. */
function oauthProvider(): LocalProvider {
  return {
    id: 'openai-oauth', name: 'OpenAI (ChatGPT)', apiKey: 'tok', authType: 'oauth',
    models: [{
      id: 'gpt-6-luna', upstreamModelId: 'gpt-6-luna', name: 'gpt-6-luna', family: 'gpt', brand: 'OpenAI',
      modelFormat: 'openai', npm: '@ai-sdk/openai', contextWindow: 272_000,
      cyberAccessPrograms: ['standard', 'daybreak_blue'],
    }],
  };
}

function routeFor(modelId: string, providerId = 'test-provider'): ProxyRoute {
  return makeRouteResolver([provider(), oauthProvider()])(providerId, modelId)!;
}

// ── Senders ─────────────────────────────────────────────────────────

function post(port: number, path: string, headers: Record<string, string>, body: unknown): Promise<Reply> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function dechunk(head: string, payload: string): string {
  if (!/transfer-encoding: chunked/i.test(head)) return payload;
  let decoded = '';
  for (;;) {
    const lineEnd = payload.indexOf('\r\n');
    const size = parseInt(payload.slice(0, lineEnd), 16);
    if (!size) return decoded;
    decoded += payload.slice(lineEnd + 2, lineEnd + 2 + size);
    payload = payload.slice(lineEnd + 2 + size + 2);
  }
}

/** Claude Code in proxy mode: CONNECT api.anthropic.com, TLS to the MITM, then the request. */
async function postThroughMitm(proxyPort: number, path: string, headers: Record<string, string>, body: unknown): Promise<Reply> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  let connectReply = Buffer.alloc(0);
  while (!connectReply.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    connectReply = Buffer.concat([connectReply, chunk]);
  }
  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: ensureHttpProxyCertificates().caCert });
  await once(secure, 'secureConnect');
  let raw = '';
  secure.on('data', chunk => { raw += chunk.toString(); });
  const payload = JSON.stringify(body);
  secure.write([
    `POST ${path} HTTP/1.1`, 'Host: api.anthropic.com', 'Authorization: Bearer subscription-token',
    'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(payload)}`, 'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), '', '',
  ].join('\r\n') + payload);
  await once(secure, 'close');
  const split = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, split);
  return { status: Number(head.split(' ')[1]), body: JSON.parse(dechunk(head, raw.slice(split + 4))) };
}

// ── The three ingress points ────────────────────────────────────────

interface Gateway {
  send(path: 'messages' | 'count_tokens', headers: Record<string, string>, body: unknown): Promise<Reply>;
  /** Requests that reached any upstream: the provider, Anthropic, or the MITM's adapter hop. */
  upstreamAttempts(): number;
  close(): Promise<void>;
}

interface Leg {
  name: string;
  /** The id this gateway serves through a clodex route. */
  routed: string;
  /** Whether this gateway's lookup reads `models/<id>` as `<id>`. */
  readsModelsPrefix: boolean;
  /** A stock Anthropic id: forwarded or answered by the launch model when untagged. */
  stock: string;
  start(aliases?: ModelAlias[]): Promise<Gateway>;
}

const endpointLaunch: Leg = {
  name: 'clodex claude --endpoint (startProxyCatalog)',
  routed: 'anthropic-test-provider__launch-model',
  readsModelsPrefix: true,
  stock: 'claude-haiku-5-5',
  async start(aliases = []) {
    const launch = routeFor('launch-model');
    const routes = [launch, routeFor('review-model'), routeFor('gpt-6-luna', 'openai-oauth')];
    const handle = await startProxyCatalog(
      routes, launch.aliasId, false, undefined, undefined, undefined,
      resolveCatalogModelAliases(aliases, makeRouteResolver([provider(), oauthProvider()]), routes),
    );
    return {
      send: (path, headers, body) => post(
        handle.port, path === 'messages' ? '/v1/messages' : '/v1/messages/count_tokens',
        { 'x-api-key': handle.token, ...headers }, body,
      ),
      upstreamAttempts: () => received.length,
      close: async () => handle.close(),
    };
  },
};

const serverEndpoint: Leg = {
  name: 'clodex server --endpoint',
  routed: 'launch-model',
  // The server's catalog matches ids exactly.
  readsModelsPrefix: false,
  stock: 'claude-haiku-5-5',
  async start(aliases = []) {
    const handle = await startServer({
      host: '127.0.0.1', port: 0, apiKey: 'tok', serverPassword: null,
      catalog: createGatewayModelCatalog(localProvidersToServerModels([provider(), oauthProvider()]), {}, aliases),
    });
    return {
      send: (path, headers, body) => post(
        handle.port, path === 'messages' ? '/anthropic/v1/messages' : '/anthropic/v1/messages/count_tokens',
        headers, body,
      ),
      upstreamAttempts: () => received.length,
      close: () => handle.close(),
    };
  },
};

const mitm: Leg = {
  name: 'proxy mode (MITM)',
  routed: 'clodex:test-provider:launch-model',
  readsModelsPrefix: true,
  stock: 'claude-opus-5-5',
  async start(aliases = []) {
    let adapterRequests = 0;
    const adapter = http.createServer((req, res) => {
      adapterRequests += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'x', content: [] }));
      });
    });
    const adapterPort = await listen(adapter);
    const routes = [
      { ...routeFor('launch-model'), aliasId: 'clodex:test-provider:launch-model' },
      { ...routeFor('review-model'), aliasId: 'clodex:test-provider:review-model' },
      { ...routeFor('gpt-6-luna', 'openai-oauth'), aliasId: 'clodex:openai-oauth:gpt-6-luna' },
    ];
    const proxy = await startHttpProxy({
      routes,
      // As buildHttpProxyRoutes resolves them: a Daybreak alias carries its program.
      modelAliases: aliases.map(alias => ({
        name: alias.name,
        routeId: `clodex:${alias.providerId}:${alias.modelId}`,
        ...(alias.daybreak ? { accessPrograms: { cyber: 'daybreak_blue' as const } } : {}),
      })),
      adapterHandle: { port: adapterPort, token: 'adapter-token', close: () => {} },
      anthropicOrigin: `https://127.0.0.1:${anthropicOriginPort}`,
      anthropicRejectUnauthorized: false,
    });
    return {
      send: (path, headers, body) => postThroughMitm(
        proxy.port, path === 'messages' ? '/v1/messages?beta=true' : '/v1/messages/count_tokens?beta=true',
        headers, body,
      ),
      upstreamAttempts: () => received.length + adapterRequests,
      close: async () => {
        await proxy.close();
        adapter.closeAllConnections();
        await new Promise(resolve => adapter.close(resolve));
      },
    };
  },
};

const legs = [endpointLaunch, serverEndpoint, mitm];

async function withGateway(leg: Leg, run: (gateway: Gateway) => Promise<void>, aliases?: ModelAlias[]): Promise<void> {
  const gateway = await leg.start(aliases);
  try {
    await run(gateway);
  } finally {
    await gateway.close();
  }
}

describe.each(legs)('tag backstop: $name', leg => {
  it('refuses a tagged agent request before any upstream, a stock-model target included', async () => {
    await withGateway(leg, async gateway => {
      for (const model of [leg.routed, leg.stock]) {
        const reply = await gateway.send('messages', AGENT, agentBody(model, '[model: sol]\nReview the diff.'));
        expect(reply.status, model).toBe(400);
        expect(reply.body.error?.message, model).toBe(
          `clodex could not route this agent to 'sol': nothing in this session read its [model: sol] tag, `
          + `so it would have run on '${model}' instead. ${NOT_STARTED}`,
        );
      }
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('serves the untagged control', async () => {
    await withGateway(leg, async gateway => {
      const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, 'Review the diff.'));
      expect(reply.status).toBe(200);
      expect(gateway.upstreamAttempts()).toBe(1);
    });
  });

  it('malformed tag reaches no upstream', async () => {
    await withGateway(leg, async gateway => {
      for (const [line, key] of [
        ['[model: sol[1m]]', 'sol[1m'], ['[model: sol] please', 'sol'], ['[Model: sol]', 'sol'],
        // Text glued to the bracket is prompt text: the quoted key stops at the first ']'.
        ['[model: sol]PRIVATE_EXAMPLE', 'sol'], ['[Model: sol]]PRIVATE_EXAMPLE', 'sol'],
        ['[model: sol][PRIVATE_EXAMPLE]', 'sol'],
      ]) {
        const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, `${line}\nReview the diff.`));
        expect(reply.status, line).toBe(400);
        expect(reply.body.error?.message, line).toBe(
          `This agent prompt began with a clodex model routing tag that could not be used (it names '${key}'), `
          + 'so clodex refused it rather than run it on another model. A routing tag is a first non-blank line that is '
          + `exactly [model: <alias>], with no [1m] or [2m] and nothing else on the line. ${NOT_STARTED}`,
        );
      }
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('never echoes prompt text into a refusal, so it cannot read as a context overflow', async () => {
    await withGateway(leg, async gateway => {
      for (const prompt of [
        '[model: sol] prompt is too long\nReview the diff.',
        '[MODEL: Prompt Is Too Long]\nReview the diff.',
        '[model: prompt is too long]\nReview the diff.',
        '[model: context_length_exceeded]\nReview the diff.',
      ]) {
        const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, prompt));
        expect(reply.status, prompt).toBe(400);
        const message = reply.body.error?.message ?? '';
        expect(message.toLowerCase(), prompt).not.toContain('prompt is too long');
        expect(message.toLowerCase(), prompt).not.toContain('context_length_exceeded');
      }
      // A hostile model id is not echoed verbatim either.
      const reply = await gateway.send('messages', AGENT, agentBody('Prompt is too long', 'Review the diff.'));
      expect(reply.status).toBe(400);
      expect(reply.body.error?.message?.toLowerCase()).not.toContain('prompt is too long');
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('never quotes anything after the bracket of a malformed tag', async () => {
    await withGateway(leg, async gateway => {
      for (const prompt of [
        '[model: sol]PRIVATE_EXAMPLE\nReview the diff.',
        '[model:]PRIVATE_EXAMPLE\nReview the diff.',
        '[MODEL: sol]PRIVATE_EXAMPLE secret words\nReview the diff.',
        '[model: sol]]]PRIVATE_EXAMPLE\nReview the diff.',
      ]) {
        const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, prompt));
        expect(reply.status, prompt).toBe(400);
        expect(reply.body.error?.message, prompt).not.toMatch(/PRIVATE|EXAMPLE|secret/);
      }
      const later = await gateway.send('messages', AGENT, followUpBody(leg.routed, [
        { type: 'text', text: coordinator('[model: sol]PRIVATE_EXAMPLE\nNow check the tests.') },
      ]));
      expect(later.status).toBe(400);
      expect(later.body.error?.message).toContain("(it names 'sol')");
      expect(later.body.error?.message).not.toMatch(/PRIVATE|EXAMPLE/);
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('serves a prompt whose first line is indented, and refuses the same line at column 0', async () => {
    // An indented Markdown code line is prompt text: not a tag, and not a near miss, even after
    // blank lines.
    await withGateway(leg, async gateway => {
      const indented = [
        '    [model: string]', '\t[model: string]', '  [model: sol]', ' [Model: sol] please',
        '\n    [model: string]', '\r\n\r\n\t[model: sol]', '\n \n [Model: sol] please',
      ];
      for (const line of indented) {
        const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, `${line}\nconst x = 1;`));
        expect(reply.status, JSON.stringify(line)).toBe(200);
        const later = await gateway.send('messages', AGENT, followUpBody(leg.routed, [
          { type: 'text', text: coordinator(`${line}\nconst x = 1;`) },
        ]));
        expect(later.status, `follow-up ${JSON.stringify(line)}`).toBe(200);
      }
      expect(gateway.upstreamAttempts()).toBe(indented.length * 2);
      for (const line of ['[model: string]', '\uFEFF[model: string]', '[Model: sol] please']) {
        const reply = await gateway.send('messages', AGENT, agentBody(leg.routed, `${line}\nconst x = 1;`));
        expect(reply.status, JSON.stringify(line)).toBe(400);
      }
      expect(gateway.upstreamAttempts()).toBe(indented.length * 2);
    });
  });

  it('reads a tag after blank lines, LF or CRLF, in a prompt and in a later message', async () => {
    // A model that opens its prompt with a newline still means the tag: served untagged, the agent
    // would silently run on another model.
    await withGateway(leg, async gateway => {
      for (const blank of ['\n', '\n\n', '\r\n', '\r\n\r\n', ' \t\n', '\uFEFF\r\n \r\n']) {
        const eol = blank.includes('\r') ? '\r\n' : '\n';
        const label = JSON.stringify(blank);
        const tagged = await gateway.send('messages', AGENT, agentBody(leg.routed, `${blank}[model: sol]${eol}Review the diff.`));
        expect(tagged.status, label).toBe(400);
        expect(tagged.body.error?.message, label).toBe(
          'clodex could not route this agent to \'sol\': nothing in this session read its [model: sol] tag, '
          + `so it would have run on '${leg.routed}' instead. ${NOT_STARTED}`,
        );
        const malformed = await gateway.send('messages', AGENT, agentBody(leg.routed, `${blank}[Model: sol]${eol}Review the diff.`));
        expect(malformed.status, label).toBe(400);
        expect(malformed.body.error?.message, label).toContain("could not be used (it names 'sol')");
        const later = await gateway.send('messages', AGENT, followUpBody(leg.stock, [
          { type: 'text', text: coordinator(`${blank}[model: sol]${eol}Now check the tests.`) },
        ]));
        expect(later.status, `follow-up ${label}`).toBe(400);
        expect(later.body.error?.message, `follow-up ${label}`).toContain("it opens with a [model: sol] routing tag");
        const laterMalformed = await gateway.send('messages', AGENT, followUpBody(leg.stock, [
          { type: 'text', text: `${blank}[model: sol] now${eol}Now check the tests.` },
        ]));
        expect(laterMalformed.status, `follow-up near miss ${label}`).toBe(400);
        expect(laterMalformed.body.error?.message, `follow-up near miss ${label}`).toContain('was NOT delivered');
      }
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('leaves a main-loop request whose prompt opens with a tag alone', async () => {
    // No agent header: the user's own first line is theirs to write.
    await withGateway(leg, async gateway => {
      const reply = await gateway.send('messages', {}, agentBody(leg.routed, '[model: sol]\nDo the thing.'));
      expect(reply.status).toBe(200);
      expect(gateway.upstreamAttempts()).toBe(1);
    });
  });
});

/** A later request of an agent that already ran: its first prompt, a reply, then `latest`. */
function followUpBody(model: string, latest: unknown[]): Record<string, unknown> {
  return {
    model,
    max_tokens: 16,
    stream: false,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Review the diff.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
      { role: 'user', content: latest },
    ],
  };
}

/** How Claude Code delivers a coordinator's message to a running agent (2.1.324 – 2.1.340). */
const coordinator = (text: string) => (
  `The coordinator sent a message while you were working:\n${text}\n\nAddress this before completing your current task.`
);
/** How Claude Code 2.1.337 – 2.1.340 delivers a message the user types to an agent (`trr()`). */
const user = (text: string) => (
  `The user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the `
  + 'user sends mid-turn \u2014 within the running turn, often alongside the next tool result, rather than as a '
  + 'separate conversation turn. Address the message above as you continue this turn.'
);
/** Claude Code's reminder wrappers around a message queued mid-turn, without and with an id. */
const reminder = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;
/** A framed message whose ending keeps its length but changes one word's case: not a frame. */
const sameLengthWrongEnding = (framed: string) => {
  const forged = framed.replace(/task\.$|turn\.$/, ending => ending.toUpperCase());
  expect(forged).not.toBe(framed);
  expect(forged.length).toBe(framed.length);
  return forged;
};
const reminderWithId = (text: string, id = '93e6b977e3b8dec0') => (
  `<system-reminder id="${id}">\n${text}\n</system-reminder id="${id}">`
);

describe.each(legs)('tag backstop on a later message to an agent: $name', leg => {
  it('refuses a follow-up whose tag names another model, behind a tool result or not', async () => {
    await withGateway(leg, async gateway => {
      const shapes: unknown[][] = [
        [{ type: 'text', text: coordinator('[model: sol]\nNow check the tests.') }],
        [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file text' },
          { type: 'text', text: coordinator('[model: sol]\nNow check the tests.') },
        ],
        [{ type: 'text', text: '[model: sol]\nNow check the tests.' }],
        // The user typing to the agent directly.
        [{ type: 'text', text: user('[model: sol]\nNow check the tests.') }],
        // Queued mid-turn: inside Claude Code's reminder wrapper, with or without an id.
        [{ type: 'text', text: reminder(coordinator('[model: sol]\nNow check the tests.')) }],
        [{ type: 'text', text: reminderWithId(user('[model: sol]\nNow check the tests.')) }],
        // Several queued messages: the tagged one is not the first.
        [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file text' },
          { type: 'text', text: '<system-reminder>\nTools used this turn.\n</system-reminder>' },
          { type: 'text', text: reminderWithId(coordinator('Now check the tests.')) },
          { type: 'text', text: reminderWithId(coordinator('[model: sol]\nAnd the docs.'), 'aaaabbbbccccdddd') },
        ],
      ];
      for (const latest of shapes) {
        const reply = await gateway.send('messages', AGENT, followUpBody(leg.stock, latest));
        expect(reply.status, JSON.stringify(latest)).toBe(400);
        expect(reply.body.error?.message).toBe(
          `clodex refused this message to an agent that runs on '${leg.stock}': it opens with a `
          + '[model: sol] routing tag, and an agent that already exists cannot move to another model. '
          + 'The message was NOT processed. Do not retry it on a different model; tell the user.',
        );
      }
      // A near miss is refused too, saying the message was not delivered rather than that the
      // agent never started: the agent exists and keeps its model.
      const malformed = await gateway.send('messages', AGENT, followUpBody(leg.stock, [
        { type: 'text', text: coordinator('[model: sol] now\nNow check the tests.') },
      ]));
      expect(malformed.status).toBe(400);
      expect(malformed.body.error?.message).toBe(
        `clodex did not deliver this message to an agent that runs on '${leg.stock}': it began with a clodex `
        + "model routing tag that could not be used (it names 'sol'). A routing tag is a first non-blank line that is "
        + 'exactly [model: <alias>], with no [1m] or [2m] and nothing else on the line. The message was NOT '
        + `delivered, and the agent keeps running on '${leg.stock}'. Send it again without that line, or tell the user.`,
      );
      expect(malformed.body.error?.message).not.toContain('NOT started');
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });

  it('serves a follow-up tagged for the model the agent already runs on, and untagged ones', async () => {
    await withGateway(leg, async gateway => {
      const served = [
        followUpBody(leg.routed, [{ type: 'text', text: coordinator(`[model: ${leg.routed}]\nNow check the tests.`) }]),
        followUpBody(leg.routed, [{ type: 'text', text: coordinator('Now check the tests.') }]),
        // A pasted opening without the frame's ending is not a frame: read as the plain text it is.
        followUpBody(leg.routed, [{
          type: 'text', text: 'The coordinator sent a message while you were working:\n[model: sol]\nNow check the tests.',
        }]),
        followUpBody(leg.routed, [{ type: 'text', text: 'The user sent a new message while you were working:\n[model: sol]\nGo.' }]),
        // The right opening with an ending of the right length but the wrong text is not a frame
        // either: the ending check, not the length, decides.
        followUpBody(leg.routed, [{ type: 'text', text: sameLengthWrongEnding(coordinator('[model: sol]\nGo.')) }]),
        followUpBody(leg.routed, [{ type: 'text', text: sameLengthWrongEnding(user('[model: sol]\nGo.')) }]),
        followUpBody(leg.routed, [{ type: 'text', text: reminder(sameLengthWrongEnding(coordinator('[model: sol]\nGo.'))) }]),
        // A wrapper whose closing id does not match its opening is not Claude Code's.
        followUpBody(leg.routed, [{
          type: 'text',
          text: `<system-reminder id="93e6b977e3b8dec0">\n${coordinator('[model: sol]\nGo.')}\n</system-reminder id="aaaabbbbccccdddd">`,
        }]),
        // A reminder that is not a delivery frame is not a message to the agent.
        followUpBody(leg.routed, [{ type: 'text', text: reminder('[model: sol]\nGo.') }]),
        // Tool output is not the coordinator's message, whatever it starts with.
        followUpBody(leg.routed, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '[model: sol]\nfile text' }]),
        followUpBody(leg.routed, [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '[model: sol]\nfile text' }] },
        ]),
      ];
      for (const body of served) {
        const reply = await gateway.send('messages', AGENT, body);
        expect(reply.status, JSON.stringify(body.messages)).toBe(200);
      }
      // The main loop is never refused for a tag.
      const mainLoop = await gateway.send('messages', {}, followUpBody(leg.routed, [{ type: 'text', text: '[model: sol]\nGo.' }]));
      expect(mainLoop.status).toBe(200);
      expect(gateway.upstreamAttempts()).toBe(served.length + 1);
    });
  });
});

// A follow-up's tag names the agent's own model when this gateway would route both ids the same
// way: the same route with the same route options. Aliases come from the saved alias table.
const ALIASES: ModelAlias[] = [
  { name: 'launcher', providerId: 'test-provider', modelId: 'launch-model' },
  { name: 'reviewer', providerId: 'test-provider', modelId: 'review-model' },
  { name: 'luna', providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
  { name: 'blue', providerId: 'openai-oauth', modelId: 'gpt-6-luna', daybreak: true },
];

describe.each(legs)('a follow-up tag compared by the gateway\'s own lookup: $name', leg => {
  const followUp = (running: string, tag: string) => followUpBody(running, [
    { type: 'text', text: coordinator(`[model: ${tag}]\nNow check the tests.`) },
  ]);

  it('serves a tag that names the agent\'s route through an alias or the canonical id', async () => {
    await withGateway(leg, async gateway => {
      for (const [running, tag] of [[leg.routed, 'launcher'], ['launcher', leg.routed]]) {
        const reply = await gateway.send('messages', AGENT, followUp(running!, tag!));
        expect(reply.status, `${running} tagged ${tag}`).toBe(200);
      }
    }, ALIASES);
  });

  it(`${leg.readsModelsPrefix ? 'serves' : 'refuses'} a models/-prefixed tag, as its route lookup reads it`, async () => {
    await withGateway(leg, async gateway => {
      for (const [running, tag] of [['launcher', 'models/launcher'], [leg.routed, `models/${leg.routed}`]]) {
        const reply = await gateway.send('messages', AGENT, followUp(running!, tag!));
        expect(reply.status, `${running} tagged ${tag}`).toBe(leg.readsModelsPrefix ? 200 : 400);
      }
    }, ALIASES);
  });

  it('refuses a tag naming another route, or the same model with other route options', async () => {
    await withGateway(leg, async gateway => {
      // 'blue' is gpt-6-luna with Daybreak: the alias carries a program the plain id does not.
      for (const [running, tag] of [['launcher', 'reviewer'], ['luna', 'blue'], ['blue', 'luna']]) {
        const reply = await gateway.send('messages', AGENT, followUp(running!, tag!));
        expect(reply.status, `${running} tagged ${tag}`).toBe(400);
        expect(reply.body.error?.message, `${running} tagged ${tag}`).toContain(`[model: ${tag}] routing tag`);
      }
      expect(gateway.upstreamAttempts()).toBe(0);
    }, ALIASES);
  });
});

describe.each(legs)('unknown model ids: $name', leg => {
  it('refuses a bare unknown name with no upstream attempt, saying the agent was not started only to an agent', async () => {
    await withGateway(leg, async gateway => {
      const asAgent = await gateway.send('messages', AGENT, agentBody('gone', 'Review the diff.'));
      expect(asAgent.status).toBe(400);
      expect(asAgent.body.error?.message).toBe(`${unserved('gone')} ${NOT_STARTED}`);

      const mainLoop = await gateway.send('messages', {}, agentBody('gone', 'Review the diff.'));
      expect(mainLoop.status).toBe(400);
      expect(mainLoop.body.error?.message).toBe(unserved('gone'));

      // A token count is not an agent start, even from an agent.
      const counted = await gateway.send('count_tokens', AGENT, agentBody('gone', 'Review the diff.'));
      expect(counted.status).toBe(400);
      expect(counted.body.error?.message).toBe(unserved('gone'));

      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });
});

describe.each([endpointLaunch, mitm])('unavailable clodex routes: $name', leg => {
  it('refuses a clodex id it has no route for, saying the agent was not started only to an agent', async () => {
    const id = 'clodex:test-provider:missing';
    const unavailable = `Clodex model route '${id}' is unavailable. Run \`clodex models --list\` to inspect saved routes and aliases.`;
    await withGateway(leg, async gateway => {
      const asAgent = await gateway.send('messages', AGENT, agentBody(id, 'Review the diff.'));
      expect(asAgent.status).toBe(400);
      expect(asAgent.body.error?.message).toBe(`${unavailable} ${NOT_STARTED}`);
      const mainLoop = await gateway.send('messages', {}, agentBody(id, 'Review the diff.'));
      expect(mainLoop.body.error?.message).toBe(unavailable);
      expect(gateway.upstreamAttempts()).toBe(0);
    });
  });
});

describe('private endpoint fallback', () => {
  it('private endpoint refuses a deleted claude- alias', async () => {
    // A saved alias named like Claude, deleted: neither a route nor a stock id.
    await withGateway(endpointLaunch, async gateway => {
      const reply = await gateway.send('messages', AGENT, agentBody('claude-review', 'Review the diff.'));
      expect(reply.status).toBe(400);
      expect(reply.body.error?.message).toBe(`${unserved('claude-review')} ${NOT_STARTED}`);
      expect(gateway.upstreamAttempts()).toBe(0);

      // The control: a stock Claude id is still answered by the launch model.
      const stock = await gateway.send('messages', AGENT, agentBody('claude-haiku-5-5', 'Review the diff.'));
      expect(stock.status).toBe(200);
      expect(received).toEqual(['launch-model']);
    });
  });

  it('answers a stock id with a models/ prefix as the route lookup reads it', async () => {
    // ANTHROPIC_SMALL_FAST_MODEL=models/claude-haiku-5-5 survives launch and drives title requests.
    await withGateway(endpointLaunch, async gateway => {
      const reply = await gateway.send('messages', {}, agentBody('models/claude-haiku-5-5', 'Title this.'));
      expect(reply.status).toBe(200);
      expect(received).toEqual(['launch-model']);
      // The prefix does not make an unknown name pass.
      const refused = await gateway.send('messages', {}, agentBody('models/gone', 'Title this.'));
      expect(refused.status).toBe(400);
    });
  });

  it('routes a configured claude- alias to its own model, a saved stock-shaped one included', async () => {
    // Route lookup comes before the stock-id fallback. claude-opus-9 can no longer be created,
    // but one already saved keeps routing.
    const aliases: ModelAlias[] = [
      { name: 'claude-review', providerId: 'test-provider', modelId: 'review-model' },
      { name: 'claude-opus-9', providerId: 'test-provider', modelId: 'review-model' },
    ];
    await withGateway(endpointLaunch, async gateway => {
      for (const model of ['claude-review', 'claude-opus-9']) {
        const reply = await gateway.send('messages', AGENT, agentBody(model, 'Review the diff.'));
        expect(reply.status, model).toBe(200);
      }
      expect(received).toEqual(['review-model', 'review-model']);
    }, aliases);
  });
});

describe('proxy mode leaves claude- ids to Anthropic', () => {
  it('the MITM forwards claude-review and claude-neptune-1 to Anthropic', async () => {
    // Deliberately unlike the private endpoint: Anthropic is authoritative for claude- ids. It
    // refuses a removed claude-… alias itself, never with another model, and a new Anthropic
    // family keeps working in the default mode.
    await withGateway(mitm, async gateway => {
      for (const model of ['claude-review', 'claude-neptune-1']) {
        const reply = await gateway.send('messages', AGENT, agentBody(model, 'Review the diff.'));
        expect(reply.status, model).toBe(200);
      }
      expect(received).toEqual(['claude-review', 'claude-neptune-1']);
    });
  });

  it('the MITM forwards a models/-prefixed claude- id, as the route lookup reads it', async () => {
    await withGateway(mitm, async gateway => {
      const reply = await gateway.send('messages', {}, agentBody('models/claude-haiku-5-5', 'Title this.'));
      expect(reply.status).toBe(200);
      expect(received).toEqual(['models/claude-haiku-5-5']);
    });
  });
});

// ── One-model and decorated endpoint launches ───────────────────────

/** A custom Anthropic-format provider (as OpenCode Go serves Qwen) with the given model ids. */
function qwenProvider(...ids: string[]): LocalProvider {
  return {
    id: 'qwen-go', name: 'Qwen Go', apiKey: 'provider-key',
    models: ids.map(id => ({
      id, upstreamModelId: id.replace(/\[(?:1|2)m\]/gi, ''), name: id, family: 'qwen', brand: 'Other',
      modelFormat: 'anthropic' as const, baseUrl: providerUrl, contextWindow: 200_000,
    })),
  };
}

/** An endpoint launch serving `ids` of the Qwen provider, launched on the first. */
async function qwenLaunch(ids: string[], aliases: ModelAlias[] = []): Promise<{ gateway: Gateway; routes: ProxyRoute[] }> {
  const resolve = makeRouteResolver([qwenProvider(...ids)]);
  const routes = ids.map(id => resolve('qwen-go', id)!);
  const handle = await startProxyCatalog(
    routes, routes[0]!.aliasId, false, undefined, undefined, undefined,
    resolveCatalogModelAliases(aliases, resolve, routes),
  );
  const gateway: Gateway = {
    send: (path, headers, body) => post(
      handle.port, path === 'messages' ? '/v1/messages' : '/v1/messages/count_tokens',
      { 'x-api-key': handle.token, ...headers }, body,
    ),
    upstreamAttempts: () => received.length,
    close: async () => handle.close(),
  };
  return { gateway, routes };
}

/** Claude Code removes [1m] and [2m] from an id before it sends it. */
const sent = (id: string) => id.replace(/\[(?:1|2)m\]/gi, '');

describe('a route advertised with a context-size decoration', () => {
  it('serves a [2m] model on its first request, which Claude Code sends undecorated', async () => {
    const { gateway, routes } = await qwenLaunch(['qwen3.8-max[2m]']);
    try {
      expect(routes[0]!.aliasId).toContain('[2m]');
      const reply = await gateway.send('messages', {}, agentBody(sent(routes[0]!.aliasId), 'Hello.'));
      expect(reply.status).toBe(200);
      expect(received).toEqual(['qwen3.8-max']);
    } finally {
      await gateway.close();
    }
  });

  it('routes an undecorated request to the [2m] or [1m] model it names, not the launch model', async () => {
    const { gateway, routes } = await qwenLaunch(['qwen3.8-plus', 'qwen3.8-max[2m]', 'qwen3.8-coder[1m]']);
    try {
      for (const route of routes.slice(1)) {
        const reply = await gateway.send('messages', AGENT, agentBody(sent(route.aliasId), 'Hello.'));
        expect(reply.status, route.aliasId).toBe(200);
        expect(reply.body.model, route.aliasId).toBe(sent(route.aliasId));
      }
      expect(received).toEqual(['qwen3.8-max', 'qwen3.8-coder']);
    } finally {
      await gateway.close();
    }
  });
});

describe('a follow-up tag compared by the route the agent is actually served on', () => {
  const tagged = (running: string, tag: string) => followUpBody(running, [
    { type: 'text', text: coordinator(`[model: ${tag}]\nNow check the tests.`) },
  ]);

  it('serves a follow-up naming the launch model to a native Haiku agent the launch model answers', async () => {
    // A one-model Qwen launch answers claude-haiku-… with Qwen, so the agent runs on Qwen.
    const aliases: ModelAlias[] = [{ name: 'qwen', providerId: 'qwen-go', modelId: 'qwen3.8-max' }];
    const { gateway, routes } = await qwenLaunch(['qwen3.8-max'], aliases);
    try {
      for (const tag of ['qwen', routes[0]!.aliasId, 'haiku', 'claude-haiku-5-5']) {
        const reply = await gateway.send('messages', AGENT, tagged('claude-haiku-5-5', tag));
        expect(reply.status, tag).toBe(200);
      }
      // The other direction: an agent on the alias, told to carry on as its native name.
      const reverse = await gateway.send('messages', AGENT, tagged('qwen', 'claude-haiku-5-5'));
      expect(reverse.status).toBe(200);
      expect(received).toEqual(Array(5).fill('qwen3.8-max'));
    } finally {
      await gateway.close();
    }
  });

  it('still refuses a follow-up naming a route the agent is not served on', async () => {
    const aliases: ModelAlias[] = [
      { name: 'qwen', providerId: 'qwen-go', modelId: 'qwen3.8-max' },
      { name: 'plus', providerId: 'qwen-go', modelId: 'qwen3.8-plus' },
    ];
    const { gateway } = await qwenLaunch(['qwen3.8-max', 'qwen3.8-plus'], aliases);
    try {
      // `plus` is served, but on another route; `sol` and `gone` are not served at all.
      for (const tag of ['plus', 'sol', 'gone', 'claude-review']) {
        const reply = await gateway.send('messages', AGENT, tagged('claude-haiku-5-5', tag));
        expect(reply.status, tag).toBe(400);
        expect(reply.body.error?.message, tag).toContain(`[model: ${tag}] routing tag`);
      }
      // A refused id is not served on the launch route either, so it is not the agent's model.
      const toRefused = await gateway.send('messages', AGENT, tagged('qwen', 'clodex:qwen-go:missing'));
      expect(toRefused.status).toBe(400);
      expect(gateway.upstreamAttempts()).toBe(0);
    } finally {
      await gateway.close();
    }
  });

  it('refuses a follow-up naming a saved stock-shaped alias this launch refuses, not the fallback', async () => {
    // claude-opus-9 looks like a Claude id, but it is a saved alias for a model this one-model
    // launch does not serve: the request is refused, not answered by the launch model.
    const aliases: ModelAlias[] = [{ name: 'claude-opus-9', providerId: 'qwen-go', modelId: 'qwen3.8-plus' }];
    const resolve = makeRouteResolver([qwenProvider('qwen3.8-max', 'qwen3.8-plus')]);
    const route = resolve('qwen-go', 'qwen3.8-max')!;
    const handle = await startProxyCatalog(
      [route], route.aliasId, false, undefined, undefined, undefined,
      singleModelAliases(aliases, route, { providerId: 'qwen-go', modelId: 'qwen3.8-max' }),
    );
    const send = (body: unknown) => post(handle.port, '/v1/messages', { 'x-api-key': handle.token, ...AGENT }, body);
    try {
      const direct = await send(agentBody('claude-opus-9', 'Hello.'));
      expect(direct.status).toBe(400);
      const later = await send(tagged('claude-haiku-5-5', 'claude-opus-9'));
      expect(later.status).toBe(400);
      expect(later.body.error?.message).toContain('[model: claude-opus-9] routing tag');
      expect(received).toEqual([]);
    } finally {
      await handle.close();
    }
  });
});
