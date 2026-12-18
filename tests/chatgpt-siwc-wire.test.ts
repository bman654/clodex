import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';

// Only the network socket is fake: the provider factory, the AI SDK, the Anthropic
// translation and the WebSocket transport all run, so each frame below is the one the
// backend would receive.
const { fakeSockets } = vi.hoisted(() => ({ fakeSockets: [] as FakeWebSocket[] }));

class FakeWebSocket extends EventEmitter {
  url: string;
  options: { headers?: Record<string, string> };
  send = vi.fn();
  close = vi.fn();
  terminate = vi.fn();
  constructor(url: string, options: { headers?: Record<string, string> }) {
    super();
    this.url = url;
    this.options = { ...options, headers: { ...options.headers } };
    fakeSockets.push(this);
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

import { createLanguageModel, type ProviderModelSpec } from '../src/provider-factory.js';
import { generateAnthropicResponse, translateRequest, type AnthropicRequest } from '../src/sdk-adapter.js';
import { resetResponsesWebSocketConnectionsForTests } from '../src/oauth/responses-websocket.js';
import type { ResponsesWebSocketDiagnosticEvent } from '../src/oauth/responses-websocket.js';

const SESSION = '11111111-1111-4111-8111-111111111111';

function jwt(claims: Record<string, unknown>): string {
  return `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
}

const SIWC_TOKEN = jwt({ client_id: 'oaiapp_issued_1', sub: 'user-1', aud: 'https://api.openai.com/v1' });

function completeTextResponse(socket: FakeWebSocket, responseId: string): void {
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: `msg_${responseId}`, role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', item_id: `msg_${responseId}`, output_index: 0, content_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: `msg_${responseId}`, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
    { type: 'response.completed', response: { id: responseId, usage: { input_tokens: 1, output_tokens: 1 } } },
  ]) socket.emit('message', Buffer.from(JSON.stringify(event)));
}

/**
 * A Claude Code turn that leaves the SDK to decide whether the model reasons: no
 * output_config.effort. It carries `temperature`, `top_p` would be dropped by the
 * translator anyway, and an inline system message stays in its conversation position.
 */
function claudeTurn(overrides: Partial<AnthropicRequest> = {}): AnthropicRequest {
  return {
    model: 'gpt-6-luna',
    max_tokens: 64,
    temperature: 0.7,
    top_p: 0.9,
    system: 'You are terse.',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'system', content: 'A reminder injected mid-conversation.' },
      { role: 'user', content: 'again' },
    ],
    metadata: { user_id: JSON.stringify({ session_id: SESSION, device_id: 'device' }) },
    ...overrides,
  } as AnthropicRequest;
}

async function sendTurn(
  spec: Partial<ProviderModelSpec>,
  body: AnthropicRequest = claudeTurn(),
  translateOptions: Partial<Parameters<typeof translateRequest>[2]> = {},
): Promise<{ socket: FakeWebSocket; frame: Record<string, unknown>; diagnostics: ResponsesWebSocketDiagnosticEvent[] }> {
  const diagnostics: ResponsesWebSocketDiagnosticEvent[] = [];
  const model = await createLanguageModel({
    npm: '@ai-sdk/openai',
    modelId: String(body.model),
    apiKey: SIWC_TOKEN,
    authType: 'oauth',
    onWebSocketDiagnostic: event => diagnostics.push(event),
    ...spec,
  });
  const params = translateRequest(body, '@ai-sdk/openai', {
    openAiOAuth: true,
    reasoningMetadata: { upstreamModelId: String(body.model) },
    ...translateOptions,
  });
  const before = fakeSockets.length;
  const pending = generateAnthropicResponse(model, params, String(body.model), { forceStream: true });
  await vi.waitFor(() => expect(fakeSockets.length).toBe(before + 1));
  const socket = fakeSockets.at(-1)!;
  socket.emit('open');
  await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
  const frame = JSON.parse(socket.send.mock.calls.at(-1)![0] as string) as Record<string, unknown>;
  completeTextResponse(socket, `resp_${fakeSockets.length}`);
  await pending;
  return { socket, frame, diagnostics };
}

function lowerHeaders(socket: FakeWebSocket): Record<string, string> {
  return Object.fromEntries(
    Object.entries(socket.options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
}

function inputRoles(frame: Record<string, unknown>): unknown[] {
  return (frame.input as Array<Record<string, unknown>>).map(item => item.role).filter(Boolean);
}

const SIWC: Partial<ProviderModelSpec> = { providerId: 'chatgpt', chatGptBackend: 'siwc' };
const CODEX: Partial<ProviderModelSpec> = { providerId: 'openai-oauth', oauthAccountId: 'acct-1' };

beforeEach(() => {
  resetResponsesWebSocketConnectionsForTests();
  fakeSockets.length = 0;
});

describe('Sign in with ChatGPT on the wire', () => {
  it('reaches api.openai.com with a bearer token only — no account, originator or Codex headers', async () => {
    const { socket } = await sendTurn({ ...SIWC, useResponsesLite: true, oauthAccountId: 'stale-acct' });
    expect(socket.url).toBe('wss://api.openai.com/v1/responses');
    const headers = lowerHeaders(socket);
    expect(headers.authorization).toBe(`Bearer ${SIWC_TOKEN}`);
    for (const name of ['chatgpt-account-id', 'originator', 'version', 'x-openai-internal-codex-responses-lite']) {
      expect(headers).not.toHaveProperty(name);
    }
  });

  it('never applies the Responses-Lite request shape, even for a model the catalog flags as Lite', async () => {
    const { frame } = await sendTurn({ ...SIWC, useResponsesLite: true }, claudeTurn({ output_config: { effort: 'high' } } as Partial<AnthropicRequest>));
    expect((frame.reasoning as Record<string, unknown> | undefined)?.context).toBeUndefined();
    expect(frame).not.toHaveProperty('parallel_tool_calls', false);
  });

  // The rejected-field audit. With no effort the SDK decides "reasoning model" from its
  // own id list, which has no gpt-6*; when it guesses no, it forwards temperature/top_p
  // and sends inline instructions as role "system" — each rejected by this route.
  it.each([
    ['no effort', {}],
    ['an effort', { output_config: { effort: 'medium' } }],
    // Live: forceReasoning alone did not stop the SDK forwarding temperature here.
    ['gpt-5.6-luna at effort none', { model: 'gpt-5.6-luna', output_config: { effort: 'none' } }],
  ])('sends no temperature, top_p or system-role input with %s', async (_label, extra) => {
    const { frame } = await sendTurn(SIWC, claudeTurn(extra as Partial<AnthropicRequest>));
    expect(frame.type).toBe('response.create');
    expect(frame).not.toHaveProperty('temperature');
    expect(frame).not.toHaveProperty('top_p');
    expect(inputRoles(frame)).not.toContain('system');
    expect(inputRoles(frame)).toContain('developer');
    // And the rest of the shared OAuth shaping is intact.
    expect(frame.store).toBe(false);
    expect(frame.include).toEqual(['reasoning.encrypted_content']);
    expect(frame.instructions).toBe('You are terse.');
    expect(frame).not.toHaveProperty('max_output_tokens');
    for (const rejected of ['metadata', 'user', 'prompt_cache_retention', 'truncation', 'prompt_cache_options', 'previous_response_id']) {
      expect(frame).not.toHaveProperty(rejected);
    }
  });

  // Measured live on 2026-12-17: both backends stop at exactly the requested cap.
  it.each([['Sign in with ChatGPT', SIWC], ['the Codex sign-in', CODEX]])(
    'caps a compaction Claude Code marked at 20,000 output tokens on %s, and nothing else',
    async (_route, spec) => {
      const marked = { compactionKind: 'auto' as const, requestClass: 'compaction' as const };
      const compaction = await sendTurn(spec, claudeTurn({ max_tokens: 32_000 }), marked);
      expect(compaction.frame.max_output_tokens).toBe(20_000);
      const ordinary = await sendTurn(spec, claudeTurn({ max_tokens: 32_000 }));
      expect(ordinary.frame).not.toHaveProperty('max_output_tokens');
    },
  );

  it('serves every model id through Responses, legacy-completion ids included', async () => {
    const { socket, frame } = await sendTurn(SIWC, claudeTurn({ model: 'gpt-3.5-turbo-instruct' }));
    expect(socket.url).toBe('wss://api.openai.com/v1/responses');
    expect(frame).toHaveProperty('input');
    expect(frame).not.toHaveProperty('messages');
  });

  it('partitions its WebSocket chains by the token client id, not a ChatGPT account id', async () => {
    const { diagnostics } = await sendTurn({ ...SIWC, oauthAccountId: 'stale-acct' });
    const decision = diagnostics.find(event => event.event === 'ws_head_decision') as
      { keyTuple?: { accountIdHash?: string; providerId?: string; wsUrl?: string } } | undefined;
    expect(decision?.keyTuple).toMatchObject({
      accountIdHash: createHash('sha256').update('oaiapp_issued_1').digest('hex').slice(0, 16),
      providerId: 'chatgpt',
      wsUrl: 'wss://api.openai.com/v1/responses',
    });
  });
});

describe('the Codex sign-in is unchanged', () => {
  it('still reaches the Codex backend with its account and Responses-Lite headers', async () => {
    const { socket, frame } = await sendTurn({ ...CODEX, useResponsesLite: true }, claudeTurn({ output_config: { effort: 'high' } } as Partial<AnthropicRequest>));
    expect(socket.url).toBe('wss://chatgpt.com/backend-api/codex/responses');
    const headers = lowerHeaders(socket);
    expect(headers['chatgpt-account-id']).toBe('acct-1');
    expect(headers.originator).toBe('clodex');
    expect(headers['x-openai-internal-codex-responses-lite']).toBe('true');
    expect((frame.reasoning as Record<string, unknown>).context).toBe('all_turns');
    expect(frame.parallel_tool_calls).toBe(false);
  });

  // Recorded, not endorsed: the guard above is scoped to Sign in with ChatGPT, so the
  // Codex route keeps forwarding exactly what it forwarded before this provider existed.
  it('still forwards temperature and a system-role item when no effort is sent', async () => {
    const { frame } = await sendTurn(CODEX);
    expect(frame.temperature).toBe(0.7);
    expect(inputRoles(frame)).toContain('system');
  });

  it('treats an explicit codex backend exactly like an unmarked OAuth route', async () => {
    const { socket } = await sendTurn({ ...CODEX, chatGptBackend: 'codex' });
    expect(socket.url).toBe('wss://chatgpt.com/backend-api/codex/responses');
    expect(lowerHeaders(socket)['chatgpt-account-id']).toBe('acct-1');
  });
});
