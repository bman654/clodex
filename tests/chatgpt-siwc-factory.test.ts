import { afterEach, describe, expect, it, vi } from 'vitest';

// The options the OpenAI provider is built with, per backend. Wire-level behaviour of the
// same routes is covered in chatgpt-siwc-wire.test.ts.
async function buildWith(spec: Record<string, unknown>) {
  vi.resetModules();
  const responses = vi.fn((modelId: string) => ({ modelId, provider: 'openai.responses', specificationVersion: 'v4' }));
  const chat = vi.fn((modelId: string) => ({ modelId, provider: 'openai.chat', specificationVersion: 'v4' }));
  const createOpenAI = vi.fn((_options: Record<string, any>) => ({ responses, chat }));
  vi.doMock('@ai-sdk/openai', () => ({ createOpenAI }));
  const { createLanguageModel } = await import('../src/provider-factory.js');
  await createLanguageModel({ npm: '@ai-sdk/openai', modelId: 'gpt-6-sol', apiKey: 'tok', ...spec } as never);
  return { options: createOpenAI.mock.calls[0]![0], responses, chat };
}

afterEach(() => {
  vi.doUnmock('@ai-sdk/openai');
});

describe('provider factory per ChatGPT backend', () => {
  it('builds Sign in with ChatGPT on the public API host with no Codex headers', async () => {
    const { options, responses, chat } = await buildWith({
      authType: 'oauth',
      chatGptBackend: 'siwc',
      providerId: 'chatgpt',
      oauthAccountId: 'stale-acct',
      useResponsesLite: true,
      headers: { 'X-Static': 'kept' },
    });
    expect(options.baseURL).toBe('https://api.openai.com/v1');
    expect(options.apiKey).toBe('tok');
    expect(options.headers).toEqual({ 'X-Static': 'kept' });
    expect(options.fetch).toEqual(expect.any(Function));
    expect(responses).toHaveBeenCalledWith('gpt-6-sol');
    expect(chat).not.toHaveBeenCalled();
  });

  it('routes a legacy-completion id through Responses on Sign in with ChatGPT', async () => {
    const { responses, chat } = await buildWith({
      authType: 'oauth', chatGptBackend: 'siwc', modelId: 'gpt-3.5-turbo-instruct',
    });
    expect(responses).toHaveBeenCalledWith('gpt-3.5-turbo-instruct');
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps the Codex backend for an OAuth route marked codex', async () => {
    const { options } = await buildWith({
      authType: 'oauth', chatGptBackend: 'codex', oauthAccountId: 'acct-1', useResponsesLite: true,
    });
    expect(options.baseURL).toBe('https://chatgpt.com/backend-api/codex');
    expect(options.headers).toMatchObject({
      'ChatGPT-Account-Id': 'acct-1',
      originator: 'clodex',
      'x-openai-internal-codex-responses-lite': 'true',
    });
  });

  it('ignores the backend marker on an API-key route', async () => {
    const { options } = await buildWith({ authType: 'api', chatGptBackend: 'siwc', apiKey: 'sk-test' });
    expect(options).toEqual({ apiKey: 'sk-test' });
  });
});
