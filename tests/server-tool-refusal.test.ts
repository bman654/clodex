// A translated request that exists only for Anthropic's server-side web search is refused before
// any credential or provider work, in each gateway a translated Claude Code request can reach. The
// request is the one Claude Code's WebSearch sends: captured from 2.1.352, whose choice is `auto`
// once it demotes the forced one, and as 2.1.337 builds it, forced.
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carriesClassifierPhrase } from '../claude-mod/hooks/tag.js';
import { resolveProviderCredential } from '../src/env.js';
import { getConfigPath } from '../src/paths.js';
import { startProxyCatalog } from '../src/proxy.js';
import { requiredServerTool, serverToolRefusal } from '../src/server-tool-refusal.js';
import { startScriptedOpenAiUpstream, type ScriptedOpenAiUpstream } from './helpers/scripted-openai-upstream.js';
import {
  GATEWAY_KINDS,
  ROUTE_ID,
  startTranslatedGateway,
  translatedRoute,
  type Gateway,
  type GatewayKind,
} from './helpers/translated-gateways.js';

vi.mock('../src/env.js', async original => ({
  ...await original<typeof import('../src/env.js')>(),
  resolveProviderCredential: vi.fn(async () => 'provider-key'),
}));

const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: 8 };
const ADVISOR_TOOL = { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5-5' };
const BASH_TOOL = {
  name: 'Bash',
  description: 'Run a shell command',
  input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
};

/** Claude Code's WebSearch request as 2.1.352 sends it: one server tool, its forced choice demoted. */
const WEB_SEARCH_REQUEST = {
  max_tokens: 32000,
  system: [{
    type: 'text',
    text: 'You run a web search for another Claude model, which is waiting on the result and can search again. '
      + 'Search once, then reply with a brief summary of the results.',
  }],
  messages: [{
    role: 'user',
    content: [{ type: 'text', text: 'Perform a web search for the query: site:python.org Python 3.14.0 release' }],
  }],
  tools: [WEB_SEARCH_TOOL],
  tool_choice: { type: 'auto' },
};
const FORCED = { type: 'tool', name: 'web_search' };
const CLAUDE_CODE = { 'x-claude-code-session-id': '11111111-2222-4333-8444-555555555555' };

const webSearchRefusal = (model: string) => `WebSearch is unavailable on ${model} through clodex: it needs `
  + "Anthropic's server-side web_search tool, which only Anthropic's API can run, and clodex sends "
  + `${model} to another provider. clodex refused the request rather than let the model answer without `
  + 'the tool. Do not retry WebSearch on this model; tell the user it is unavailable here.';

function saveConfig(config: object): void {
  mkdirSync(join(getConfigPath(), '..'), { recursive: true });
  writeFileSync(getConfigPath(), JSON.stringify(config));
}

/** POST `/v1/messages` to a launch gateway, as Claude Code does. */
function postJson(port: number, body: object, token: string): Promise<{ status: number; text: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'anthropic-version': '2023-06-01',
        Authorization: `Bearer ${token}`,
        ...CLAUDE_CODE,
      },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', data => { text += data; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

describe.each(GATEWAY_KINDS)('the %s gateway', (kind: GatewayKind) => {
  let upstream: ScriptedOpenAiUpstream;
  let gateway: Gateway | undefined;
  const refreshToken = vi.fn(async () => 'provider-key');
  const credentialCalls = () => (kind === 'server'
    ? vi.mocked(resolveProviderCredential).mock.calls.length
    : refreshToken.mock.calls.length);

  beforeEach(async () => {
    vi.clearAllMocks();
    saveConfig({});
    upstream = await startScriptedOpenAiUpstream();
    gateway = await startTranslatedGateway(kind, upstream, refreshToken, 200_000);
  });
  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    await upstream.close();
  });

  it.each([
    ['demoted to auto', { type: 'auto' }, true],
    ['demoted to auto', { type: 'auto' }, false],
    ['forced', FORCED, true],
    ['forced', FORCED, false],
  ])('refuses Claude Code\'s WebSearch request (%s, stream %s) with an error that names it, and contacts no provider', async (_label, toolChoice, stream) => {
    const reply = await gateway!.send({ ...WEB_SEARCH_REQUEST, tool_choice: toolChoice, stream }, CLAUDE_CODE);

    expect(reply.status).toBe(400);
    const body = JSON.parse(reply.text) as { type: string; error: { type: string; message: string }; request_id?: string };
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toBe(webSearchRefusal(gateway!.model));
    expect(upstream.received).toHaveLength(0);
    expect(credentialCalls()).toBe(0);
  });

  it('refuses a forced server tool even when the request also carries tools it can offer', async () => {
    const reply = await gateway!.send({
      ...WEB_SEARCH_REQUEST, stream: false, tools: [BASH_TOOL, WEB_SEARCH_TOOL], tool_choice: FORCED,
    }, CLAUDE_CODE);

    expect(reply.status).toBe(400);
    expect((JSON.parse(reply.text) as { error: { message: string } }).error.message).toBe(webSearchRefusal(gateway!.model));
    expect(upstream.received).toHaveLength(0);
  });

  it('still sends a request that carries a server tool beside tools it can offer, without the server tool', async () => {
    const reply = await gateway!.send({
      ...WEB_SEARCH_REQUEST,
      stream: false,
      tools: [BASH_TOOL, WEB_SEARCH_TOOL],
      tool_choice: { type: 'auto' },
    }, CLAUDE_CODE);

    expect(reply.status).toBe(200);
    expect(upstream.received).toHaveLength(1);
    const sent = upstream.received[0] as { tools?: Array<{ function: { name: string } }> };
    expect(sent.tools?.map(tool => tool.function.name)).toEqual(['Bash']);
  });

  it('still sends a request whose only tool is a server tool other than web search, without it', async () => {
    const reply = await gateway!.send({ ...WEB_SEARCH_REQUEST, stream: false, tools: [ADVISOR_TOOL] }, CLAUDE_CODE);

    expect(reply.status).toBe(200);
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]!.tools).toBeUndefined();
  });

  it('still sends a request that forces a tool it can offer', async () => {
    const reply = await gateway!.send({
      ...WEB_SEARCH_REQUEST,
      stream: false,
      tools: [BASH_TOOL, WEB_SEARCH_TOOL],
      tool_choice: { type: 'tool', name: 'Bash' },
    }, CLAUDE_CODE);

    expect(reply.status).toBe(200);
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]!.tool_choice).toEqual({ type: 'function', function: { name: 'Bash' } });
  });
});

describe('the endpoint gateway\'s route boundaries', () => {
  let upstream: ScriptedOpenAiUpstream;
  beforeEach(async () => {
    saveConfig({});
    upstream = await startScriptedOpenAiUpstream();
  });
  afterEach(async () => { await upstream.close(); });

  it('names the launch model when it answers a Claude id the launch has no route for', async () => {
    const handle = await startProxyCatalog([translatedRoute(upstream, async () => 'provider-key', 200_000)], ROUTE_ID, false);
    try {
      const reply = await postJson(handle.port, { model: 'claude-haiku-4-5', ...WEB_SEARCH_REQUEST }, handle.token);
      expect(reply.status).toBe(400);
      expect((JSON.parse(reply.text) as { error: { message: string } }).error.message).toBe(webSearchRefusal('translated-model'));
      expect(upstream.received).toHaveLength(0);
    } finally {
      handle.close();
    }
  });

  // The gateway relays on the route's format alone, whatever SDK package the provider names.
  it('forwards the request unchanged to an Anthropic-format provider, which can answer it itself', async () => {
    const received: unknown[] = [];
    const anthropicUpstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', data => { raw += data; });
      req.on('end', () => {
        received.push(JSON.parse(raw));
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({
          id: 'msg_1', type: 'message', role: 'assistant', model: 'anthropic-model',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
        }));
      });
    });
    await new Promise<void>(resolve => anthropicUpstream.listen(0, '127.0.0.1', () => resolve()));
    const handle = await startProxyCatalog([{
      aliasId: 'clodex:test:anthropic-model',
      realModelId: 'anthropic-model',
      displayName: 'Anthropic-format Model',
      upstreamUrl: `http://127.0.0.1:${(anthropicUpstream.address() as AddressInfo).port}`,
      apiKey: 'provider-key',
      modelFormat: 'anthropic',
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    }], 'clodex:test:anthropic-model', false);
    try {
      const reply = await postJson(handle.port, { model: 'clodex:test:anthropic-model', ...WEB_SEARCH_REQUEST }, handle.token);
      expect(reply.status).toBe(200);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ tools: [WEB_SEARCH_TOOL], tool_choice: { type: 'auto' } });
    } finally {
      handle.close();
      anthropicUpstream.closeAllConnections();
      await new Promise<void>(resolve => anthropicUpstream.close(() => resolve()));
    }
  });
});

describe('serverToolRefusal', () => {
  it('carries no phrase Claude Code classifies errors by', () => {
    expect(carriesClassifierPhrase(webSearchRefusal(ROUTE_ID))).toBe(false);
    expect(serverToolRefusal(ROUTE_ID, { name: 'web_search', type: 'web_search_20250305' })).toBe(webSearchRefusal(ROUTE_ID));
  });

  it('keeps its explanation when the alias reads like an error Claude Code reacts to', () => {
    const message = serverToolRefusal('context_length_exceeded', { name: 'web_search', type: 'web_search_20250305' });
    expect(carriesClassifierPhrase(message)).toBe(false);
    expect(message).toBe(webSearchRefusal('(unprintable)'));
  });

  it('quotes a tool it does not know like an id', () => {
    const message = serverToolRefusal(ROUTE_ID, { name: 'advisor', type: 'advisor_20260301' });
    expect(carriesClassifierPhrase(message)).toBe(false);
    expect(message).toMatch(/^The "\(unprintable\)" tool is unavailable on clodex:test:translated-model through clodex: it is one of Anthropic's server-side tools,/);
  });
});

describe('requiredServerTool', () => {
  it.each([
    ['demoted to auto', { tool_choice: { type: 'auto' } }],
    ['forced', { tool_choice: FORCED }],
    ['with no choice', {}],
    ['with an any choice', { tool_choice: { type: 'any' } }],
    ['beside another server tool', { tools: [ADVISOR_TOOL, WEB_SEARCH_TOOL] }],
    ['forced beside tools it can offer', { tools: [BASH_TOOL, WEB_SEARCH_TOOL], tool_choice: FORCED }],
  ])('names web search %s', (_label, change) => {
    expect(requiredServerTool({ ...WEB_SEARCH_REQUEST, ...change })).toEqual({ name: 'web_search', type: 'web_search_20250305' });
  });

  it('names a later version of web search', () => {
    expect(requiredServerTool({ ...WEB_SEARCH_REQUEST, tools: [{ ...WEB_SEARCH_TOOL, type: 'web_search_20260209' }] }))
      .toEqual({ name: 'web_search', type: 'web_search_20260209' });
  });

  it('names any forced tool with no schema, even one that declares no type', () => {
    expect(requiredServerTool({ tools: [{ name: 'lookup' }], tool_choice: { type: 'tool', name: 'lookup' } }))
      .toEqual({ name: 'lookup' });
  });

  it.each([
    ['a none choice', { tools: [WEB_SEARCH_TOOL], tool_choice: { type: 'none' } }],
    ['web search beside a tool it can offer', { tools: [BASH_TOOL, WEB_SEARCH_TOOL], tool_choice: { type: 'auto' } }],
    ['only a server tool other than web search', { tools: [ADVISOR_TOOL], tool_choice: { type: 'auto' } }],
    ['a tool entry that is not an object', { tools: [WEB_SEARCH_TOOL, 'Bash'], tool_choice: { type: 'auto' } }],
    ['a forced tool the request does not carry', { tools: [BASH_TOOL], tool_choice: FORCED }],
    ['a forced tool with a schema', { tools: [BASH_TOOL, WEB_SEARCH_TOOL], tool_choice: { type: 'tool', name: 'Bash' } }],
    ['a forced name shared with a tool that has a schema', {
      tools: [WEB_SEARCH_TOOL, { ...BASH_TOOL, name: 'web_search' }],
      tool_choice: FORCED,
    }],
    ['a forced choice with no name', { tools: [WEB_SEARCH_TOOL], tool_choice: { type: 'tool' } }],
    ['no tools', { tool_choice: FORCED }],
    ['an empty tool list', { tools: [], tool_choice: { type: 'auto' } }],
    ['a body that is not an object', null],
  ])('leaves alone %s', (_label, body) => {
    expect(requiredServerTool(body)).toBeUndefined();
  });
});
