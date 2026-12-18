import { createOpenAI } from '@ai-sdk/openai';
import { describe, it, expect, vi } from 'vitest';
import {
  annotateToolNames,
  anthropicEffortFromRequest,
  translateMessages,
  translateTools,
  translateToolChoice,
  translateRequest,
  writeAnthropicStream,
  streamAnthropicResponse,
  generateAnthropicResponse,
  supportsOpenAiPromptCacheBreakpoints,
  extractClaudeSessionId,
  claudeSessionPromptCacheKey,
  sdkTranslationErrorSignature,
  resetServiceTierWarningForTests,
  resetCompactPromptDriftWarningsForTests,
  silenceSdkWarnings,
  type AnthropicRequest,
} from '../src/sdk-adapter.js';
import { installParentNoticeSink } from '../src/parent-notice.js';
import { readFileSync } from 'node:fs';

describe('sdkTranslationErrorSignature', () => {
  it('classifies missing stream parts without exposing their dynamic ids', () => {
    expect(sdkTranslationErrorSignature(new Error('reasoning part reasoning-42 not found')))
      .toBe('reasoning_part_not_found');
    expect(sdkTranslationErrorSignature('text part msg-sensitive not found'))
      .toBe('text_part_not_found');
    expect(sdkTranslationErrorSignature(new Error('rate limited'))).toBeUndefined();
  });
});

describe('supportsOpenAiPromptCacheBreakpoints', () => {
  it('enables GPT-5.6 and later OpenAI generations only', () => {
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.5')).toBe(false);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.6-sol')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.10')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-6')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('grok-5.6')).toBe(false);
  });
});

describe('translateTools', () => {
  it('builds client-side tools (no execute) keyed by name', () => {
    const tools = translateTools([
      { name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
    ], '@ai-sdk/openai-compatible');
    expect(tools && Object.keys(tools)).toEqual(['Read']);
    expect(tools!.Read.execute).toBeUndefined();
    expect(tools?.Read.strict).toBeUndefined();
  });
  it('serializes optional properties as optional OpenAI function arguments', async () => {
    const requestBodies: unknown[] = [];
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          id: 'resp_synthetic',
          model: 'gpt-5.6-sol',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'delegate this task' }],
      tools: [{
        name: 'Agent',
        description: 'Launch an agent',
        input_schema: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            prompt: { type: 'string' },
            isolation: { type: 'string', enum: ['worktree', 'remote'] },
          },
          required: ['description', 'prompt'],
        },
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'), params, 'gpt-5.6-sol');

    expect(requestBodies).toEqual([
      expect.objectContaining({
        tools: [{
          type: 'function',
          name: 'Agent',
          description: 'Launch an agent',
          strict: false,
          parameters: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              prompt: { type: 'string' },
              isolation: { type: 'string', enum: ['worktree', 'remote'] },
            },
            required: ['description', 'prompt'],
          },
        }],
      }),
    ]);
  });

  it('sends Artifact without the pattern OpenAI cannot compile (#194)', async () => {
    // Claude Code 2.1.266 sends this schema on every request; OpenAI compiles
    // each `pattern` with Python's `re`, answers `bad escape \p`, and 400s the
    // turn before the model sees it.
    const fieldPattern = String.raw`^(?!__.*__$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}"\\./[\]]{1,200}$`;
    const collectionPattern = String.raw`^(?!\.\.?(?:\/|$))[A-Za-z0-9_\-.~:@+]{1,200}$`;
    const requestBodies: unknown[] = [];
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          id: 'resp_synthetic',
          model: 'gpt-5.6-terra',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const params = translateRequest({
      model: 'gpt-5.6-terra',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{
        name: 'Artifact',
        description: 'Render an HTML file to an Artifact',
        input_schema: {
          type: 'object',
          properties: {
            field: { type: 'string', pattern: fieldPattern },
            collection: { type: 'string', pattern: collectionPattern },
          },
        },
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-terra'), params, 'gpt-5.6-terra');

    expect(requestBodies).toEqual([
      expect.objectContaining({
        tools: [{
          type: 'function',
          name: 'Artifact',
          description: 'Render an HTML file to an Artifact',
          strict: false,
          parameters: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              collection: { type: 'string', pattern: collectionPattern },
            },
          },
        }],
      }),
    ]);
  });

  it('leaves the pattern intact on an Anthropic-format route', () => {
    const pattern = String.raw`^\p{L}+$`;
    const input_schema = { type: 'object', properties: { field: { type: 'string', pattern } } };
    for (const npm of ['@ai-sdk/anthropic', '@ai-sdk/google-vertex/anthropic']) {
      const tools = translateTools([{ name: 'Artifact', input_schema }], npm);
      expect((tools!.Artifact.inputSchema as { jsonSchema: unknown }).jsonSchema).toBe(input_schema);
    }
  });

  it('returns undefined for empty/missing tools', () => {
    expect(translateTools(undefined)).toBeUndefined();
    expect(translateTools([])).toBeUndefined();
  });
});

describe('annotateToolNames', () => {
  it('resolves tool_result names from prior tool_use ids', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'hi' }] },
    ];
    annotateToolNames(messages);
    expect((messages[1].content as any[])[0]._name).toBe('Read');
  });
  it('resolves names even when the id carries an encoded thought signature', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1__ts__U0lH', name: 'Read', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1__ts__U0lH', content: 'hi' }] },
    ];
    annotateToolNames(messages);
    expect((messages[1].content as any[])[0]._name).toBe('Read');
  });
});

describe('translateMessages', () => {
  it('maps user text and assistant text', () => {
    const out = translateMessages([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
    ], '@ai-sdk/xai');
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
    ]);
  });

  it('maps tool_use → tool-call and tool_result → tool message', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'a' } }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'file body' }] },
    ];
    annotateToolNames(messages);
    const out = translateMessages(messages, '@ai-sdk/xai') as any[];
    expect(out[0]).toEqual({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Read', input: { path: 'a' } }] });
    expect(out[1]).toEqual({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'text', value: 'file body' } }] });
  });

  it('lifts tool_result images into a following user message instead of inlining base64', () => {
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'shot.png' } }] },
      { role: 'user' as const, content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [
          { type: 'text', text: 'rendered 1 page' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
        ] },
        { type: 'text', text: 'continue' },
      ] },
    ];
    annotateToolNames(messages);
    const out = translateMessages(messages, '@ai-sdk/openai') as any[];

    expect(out[1].role).toBe('tool');
    const value = out[1].content[0].output.value as string;
    expect(value).not.toContain(data);
    expect(value).toContain('rendered 1 page');
    expect(value).toContain('attached');

    expect(out[2].role).toBe('user');
    expect(out[2].content[0]).toEqual({ type: 'text', text: expect.stringContaining('call_1') });
    expect(out[2].content[1]).toEqual({
      type: 'file',
      mediaType: 'image/png',
      data: { type: 'data', data: Buffer.from(data, 'base64') },
    });
    expect(out[2].content[2]).toEqual({ type: 'text', text: 'continue' });
  });

  it('decodes thought_signature into providerOptions for Google only', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'hmm', signature: 'SIG' },
      { type: 'tool_use', id: 'call_1__ts__VFNJRw', name: 'Read', input: {} },
    ] }];
    const google = translateMessages(msg, '@ai-sdk/google') as any[];
    expect(google[0].content[0].providerOptions).toEqual({ google: { thoughtSignature: 'SIG' } });
    expect(google[0].content[1].providerOptions).toEqual({ google: { thoughtSignature: 'TSIG' } });
    // xAI: thinking is kept as a reasoning part; tool id suffix stripped
    const xai = translateMessages(msg, '@ai-sdk/xai') as any[];
    expect(xai[0].content).toHaveLength(2);
    expect(xai[0].content[0]).toEqual({ type: 'reasoning', text: 'hmm' });
    expect(xai[0].content[1]).toEqual({ type: 'tool-call', toolCallId: 'call_1', toolName: 'Read', input: {} });
  });

  it('does not forward a thinking signature clodex did not wrap as OpenAI encrypted reasoning', () => {
    // Claude's own signature (or a pre-envelope clodex raw ciphertext): OpenAI
    // cannot verify a blob it did not issue and fails the whole request (#274).
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'chain...', signature: 'enc_blob_abc' },
      { type: 'text', text: 'answer' },
    ] }];
    const openai = translateMessages(msg, '@ai-sdk/openai') as any[];
    expect(openai[0].content).toEqual([{ type: 'text', text: 'answer' }]);
  });

  it('keeps foreign thinking text for OpenAI-compatible chat providers, without a signature', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'chain...', signature: 'enc_blob_abc' },
      { type: 'text', text: 'answer' },
    ] }];
    const compatible = translateMessages(msg, '@ai-sdk/openai-compatible') as any[];
    expect(compatible[0].content).toEqual([
      { type: 'reasoning', text: 'chain...' },
      { type: 'text', text: 'answer' },
    ]);
  });

  it('drops empty OpenAI thinking blocks without encrypted content', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'text', text: 'hello' },
    ] }];
    const openai = translateMessages(msg, '@ai-sdk/openai') as any[];
    expect(openai[0].content).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('maps base64 image blocks to AI SDK 7 file parts', () => {
    const out = translateMessages([
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } }] },
    ], '@ai-sdk/google') as any[];
    expect(out[0].content[0].type).toBe('file');
    expect(out[0].content[0].mediaType).toBe('image/png');
    expect(out[0].content[0].data.type).toBe('data');
    expect(Buffer.isBuffer(out[0].content[0].data.data)).toBe(true);
  });
});

describe('translateRequest', () => {
  it('assembles SDK params and adds Google thinking options', () => {
    const params = translateRequest({
      model: 'gemini-3-flash-preview',
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 256,
      temperature: 0.5,
    }, '@ai-sdk/google');
    expect(params.instructions).toBe('be brief');
    expect(params.maxOutputTokens).toBe(256);
    expect(params.temperature).toBe(0.5);
    expect(params.providerOptions).toEqual({ google: { thinkingConfig: { includeThoughts: true } } });
  });

  it('requests OpenAI encrypted reasoning for Responses API round-trip', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false, include: ['reasoning.encrypted_content'],
    });
  });

  it('sends instructions via providerOptions and omits system/max_tokens for OpenAI OAuth', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 32000,
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.instructions).toBeUndefined();
    expect(params.providerOptions?.openai?.instructions).toBe('You are a coding assistant.');
    expect(params.maxOutputTokens).toBeUndefined();
  });

  it('strips Claude Code Anthropic billing attribution on every translated route', () => {
    const body = {
      model: 'gpt-5.6-terra',
      system: [
        {
          text: 'x-anthropic-billing-header: cc_version=2.1.207.9bb; cc_entrypoint=cli; cch=24e85;',
        },
        { text: 'You are Claude Code.\nFollow the user instructions.' },
      ],
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    const changedCchSystem = [
      { text: 'x-anthropic-billing-header: cc_version=2.1.207.9bb; cc_entrypoint=cli; cch=cb57d;' },
      body.system[1]!,
    ];

    const oauth = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
    expect(oauth.providerOptions?.openai?.instructions)
      .toBe('You are Claude Code.\nFollow the user instructions.');

    const changedAttribution = translateRequest({
      ...body,
      system: changedCchSystem,
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(changedAttribution.providerOptions?.openai?.instructions)
      .toBe(oauth.providerOptions?.openai?.instructions);
    expect(changedAttribution.providerOptions?.openai?.promptCacheKey)
      .toBe(oauth.providerOptions?.openai?.promptCacheKey);

    // Public OpenAI API-key route (pre-5.6 → instructions path): the volatile
    // header must not churn the implicit-cache prefix or the promptCacheKey.
    const publicApi = translateRequest({ ...body, model: 'gpt-5.5' }, '@ai-sdk/openai');
    expect(publicApi.instructions).toBe('You are Claude Code.\nFollow the user instructions.');
    const publicApiChangedCch = translateRequest(
      { ...body, model: 'gpt-5.5', system: changedCchSystem }, '@ai-sdk/openai');
    expect(publicApiChangedCch.providerOptions?.openai?.promptCacheKey)
      .toBe(publicApi.providerOptions?.openai?.promptCacheKey);

    // OpenAI-compatible gateways hash the request prefix for implicit
    // caching — the header must never reach them.
    const compatible = translateRequest({ ...body, model: 'kimi-k3' }, '@ai-sdk/openai-compatible');
    expect(compatible.instructions).toBe('You are Claude Code.\nFollow the user instructions.');

    // Third-party Anthropic-format providers cache up to breakpoints; a
    // volatile first system block invalidates every cached prefix.
    const anthropicCompatible = translateRequest({ ...body, model: 'qwen3.8-max' }, '@ai-sdk/anthropic');
    expect(anthropicCompatible.instructions).toBe('You are Claude Code.\nFollow the user instructions.');

    // Explicit-breakpoint path (gpt-5.6+ public API) emits top-level system
    // blocks as system messages — the billing block must be dropped there too.
    const explicitCaching = translateRequest({ ...body, model: 'gpt-5.6' }, '@ai-sdk/openai');
    expect(explicitCaching.instructions).toBeUndefined();
    const systemMessages = explicitCaching.messages.filter(m => m.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toBe('You are Claude Code.\nFollow the user instructions.');
  });

  it('applies CLODEX_SERVICE_TIER on the OAuth route only, normalizing the Codex fast spelling', () => {
    const body = {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    const prior = process.env.CLODEX_SERVICE_TIER;
    try {
      process.env.CLODEX_SERVICE_TIER = 'fast';
      resetServiceTierWarningForTests();
      const oauth = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
      expect(oauth.providerOptions?.openai?.serviceTier).toBe('priority');

      const publicApi = translateRequest(body, '@ai-sdk/openai');
      expect(publicApi.providerOptions?.openai?.serviceTier).toBeUndefined();

      const compatible = translateRequest(
        { ...body, model: 'deepseek-v4-flash' },
        '@ai-sdk/openai-compatible',
      );
      expect(compatible.providerOptions?.openai?.serviceTier).toBeUndefined();

      process.env.CLODEX_SERVICE_TIER = 'priority';
      const explicit = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
      expect(explicit.providerOptions?.openai?.serviceTier).toBe('priority');

      // Request-time warnings go through the parent-notice channel, because the
      // launch path has the parent's stdio muted for Claude Code's TUI.
      const notices: string[] = [];
      const releaseNotices = installParentNoticeSink(line => notices.push(line));
      const hostile = String.fromCharCode(27) + '[31msk-ant-api03-secret1234567890\nsecond-line';
      process.env.CLODEX_SERVICE_TIER = hostile;
      resetServiceTierWarningForTests();
      const malformed = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
      const malformedAgain = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
      expect(malformed.providerOptions?.openai?.serviceTier).toBeUndefined();
      expect(malformedAgain.providerOptions?.openai?.serviceTier).toBeUndefined();
      expect(notices).toHaveLength(1);
      const warning = notices[0]!;
      expect(warning).not.toContain('sk-ant-api03-secret1234567890');
      expect(warning).not.toContain(String.fromCharCode(27));
      // Still exactly one line: the channel terminates it, and nothing hostile
      // may add a line of its own in the middle.
      expect(warning.endsWith('\n')).toBe(true);
      expect(warning.slice(0, -1)).not.toContain('\n');

      delete process.env.CLODEX_SERVICE_TIER;
      const unset = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
      expect(unset.providerOptions?.openai?.serviceTier).toBeUndefined();
      releaseNotices();
    } finally {
      if (prior === undefined) delete process.env.CLODEX_SERVICE_TIER;
      else process.env.CLODEX_SERVICE_TIER = prior;
      resetServiceTierWarningForTests();
      vi.restoreAllMocks();
    }
  });

  it('warns once when the OpenAI SDK omits a requested tier during serialization', async () => {
    const prior = process.env.CLODEX_SERVICE_TIER;
    const requestBodies: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    try {
      process.env.CLODEX_SERVICE_TIER = 'fast';
      resetServiceTierWarningForTests();
      silenceSdkWarnings();
      const provider = createOpenAI({
        apiKey: 'synthetic-test-key',
        fetch: async (_input, init) => {
          requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({
            id: 'resp_synthetic',
            model: 'codex-auto-review',
            output: [],
            usage: {
              input_tokens: 1,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 0,
              output_tokens_details: { reasoning_tokens: 0 },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      const params = translateRequest({
        model: 'codex-auto-review',
        messages: [{ role: 'user', content: 'synthetic prompt' }],
      }, '@ai-sdk/openai', { openAiOAuth: true });

      await generateAnthropicResponse(provider.responses('codex-auto-review'), params, 'codex-auto-review');
      await generateAnthropicResponse(provider.responses('codex-auto-review'), params, 'codex-auto-review');

      expect(requestBodies).toHaveLength(2);
      expect(requestBodies.every(body => !Object.hasOwn(body, 'service_tier'))).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('requested service tier was not sent');
    } finally {
      if (prior === undefined) delete process.env.CLODEX_SERVICE_TIER;
      else process.env.CLODEX_SERVICE_TIER = prior;
      resetServiceTierWarningForTests();
      releaseNotices();
    }
  });

  it('maps output_config.effort to Google thinking budget without dropping includeThoughts', () => {
    const params = translateRequest({
      model: 'gemini-2.5-pro',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/google');
    expect(params.providerOptions?.google?.thinkingConfig).toMatchObject({
      includeThoughts: true,
      thinkingBudget: 8192,
    });
  });

  it('maps GPT-5.5 output_config.effort without dropping OpenAI store/include', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'high',
    });
  });

  it('preserves GPT-5.6 xhigh effort without dropping OpenAI store/include', () => {
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'xhigh',
    });
  });

  it('maps output_config.effort to OpenRouter reasoning when provider metadata allows it', () => {
    const params = translateRequest({
      model: 'z-ai/glm-5.2',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@openrouter/ai-sdk-provider', {
      reasoningMetadata: {
        providerId: 'openrouter',
        supportedParameters: ['reasoning'],
      },
    });
    expect(params.providerOptions?.openrouter).toEqual({
      reasoning: {
        effort: 'high',
        exclude: false,
      },
    });
  });

  it('uses defaultEffort when the client omits output_config.effort', () => {
    const params = translateRequest({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/google', { defaultEffort: 'medium' });
    expect(params.providerOptions?.google?.thinkingConfig).toMatchObject({
      thinkingBudget: 4096,
    });
  });

  it('applies reasoning effort using reasoningMetadata.upstreamModelId, not the gateway-aliased body.model', () => {
    const params = translateRequest({
      model: 'anthropic-xai__grok-4.3',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/xai', { reasoningMetadata: { upstreamModelId: 'grok-4.3' } });
    expect(params.providerOptions?.xai).toMatchObject({ reasoningEffort: 'high' });
  });

  it('does not apply reasoning effort when only the gateway-aliased model id is available (regression guard)', () => {
    const params = translateRequest({
      model: 'anthropic-xai__grok-4.3',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/xai');
    expect(params.providerOptions?.xai).toBeUndefined();
  });

  it('reads effort from output_config via anthropicEffortFromRequest', () => {
    expect(anthropicEffortFromRequest({ model: 'm', messages: [], output_config: { effort: 'high' } })).toBe('high');
    expect(anthropicEffortFromRequest({ model: 'm', messages: [] })).toBeUndefined();
  });

  it('maps output_config.effort to DeepSeek reasoning_effort via openai-compatible', () => {
    const params = translateRequest({
      model: 'deepseek-v4-flash',
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai-compatible');
    expect(params.providerOptions?.openaiCompatible).toMatchObject({ reasoningEffort: 'max' });
    expect(params.providerOptions?.deepseek).toMatchObject({ thinking: { type: 'enabled' } });
  });
  it('flattens array system prompts', () => {
    const params = translateRequest({
      model: 'grok-4.3', system: [{ text: 'a' }, { text: 'b' }], messages: [],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBe('a\nb');
  });

  it('preserves inline role:system messages in their original position', () => {
    const params = translateRequest({
      model: 'grok-4.3',
      system: 'base prompt',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'system', content: '<system-reminder>available skills: nlm-skill</system-reminder>' } as any,
        { role: 'user', content: 'continue' },
      ],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBe('base prompt');
    expect(params.allowSystemInMessages).toBe(true);
    expect((params.messages as any[]).map(message => message.role)).toEqual(['user', 'system', 'user']);
    expect((params.messages[1] as any).content).toContain('nlm-skill');
  });

  it('keeps an inline-only system message in the message sequence', () => {
    const params = translateRequest({
      model: 'grok-4.3',
      messages: [{ role: 'system', content: 'only inline context' } as any],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBeUndefined();
    expect(params.allowSystemInMessages).toBe(true);
    expect(params.messages).toEqual([{ role: 'system', content: 'only inline context' }]);
  });

  it('maps Claude cache_control blocks to GPT-5.6 explicit cache breakpoints', () => {
    const params = translateRequest({
      model: 'gpt-5.6',
      system: [{ text: 'stable base', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'before' },
        {
          role: 'system',
          content: [{
            type: 'text',
            text: 'stable injected context',
            cache_control: { type: 'ephemeral' },
          }],
        } as any,
        {
          role: 'user',
          content: [{
            type: 'text',
            text: 'stable history',
            cache_control: { type: 'ephemeral' },
          }],
        },
      ],
    }, '@ai-sdk/openai');

    expect(params.instructions).toBeUndefined();
    expect((params.messages as any[]).map(message => message.role)).toEqual(['system', 'user', 'system', 'user']);
    expect((params.messages[0] as any).providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    expect((params.messages[2] as any).providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    expect((params.messages[3] as any).content[0].providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    expect(params.providerOptions?.openai?.promptCacheOptions).toEqual({ mode: 'implicit', ttl: '30m' });
  });

  it('does not emit unsupported explicit cache options before GPT-5.6', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } }],
      }],
    }, '@ai-sdk/openai');

    expect(params.providerOptions?.openai?.promptCacheOptions).toBeUndefined();
    expect((params.messages[0] as any).content[0].providerOptions).toBeUndefined();
  });

  it('omits defer_loading tools until referenced in messages', () => {
    const params = translateRequest({
      model: 'grok-4.3',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'Read', input_schema: { type: 'object' } },
        { name: 'McpTool', input_schema: { type: 'object' }, defer_loading: true },
      ],
    }, '@ai-sdk/xai');
    expect(params.tools && Object.keys(params.tools)).toEqual(['Read']);
  });

  it('disables tools for Claude Code compact requests without changing ordinary structured output', () => {
    const compactInstruction = [
      'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
      'Your task is to create a detailed summary of the conversation so far.',
      'REMINDER: Do NOT call any tools. Respond with plain text only.',
    ].join('\n');
    const tools = [
      { name: 'Read', input_schema: { type: 'object' } },
      { name: 'StructuredOutput', input_schema: { type: 'object' } },
    ];
    const compactBody = {
      model: 'gpt-5.6-sol',
      messages: [{
        role: 'user' as const,
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
          { type: 'text', text: compactInstruction },
        ],
      }],
      tools,
      tool_choice: { type: 'any' as const },
    };

    const compact = translateRequest(compactBody, '@ai-sdk/openai', { openAiOAuth: true });
    expect(compact.tools && Object.keys(compact.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(compact.toolChoice).toBe('none');
    expect(compact.messages.map(message => message.role)).toEqual(['tool', 'user']);
    expect(compact.messages[1]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: compactInstruction }],
    });
    expect(tools).toEqual([
      { name: 'Read', input_schema: { type: 'object' } },
      { name: 'StructuredOutput', input_schema: { type: 'object' } },
    ]);

    const partialMarker = translateRequest({
      ...compactBody,
      messages: [{
        role: 'user',
        content: compactInstruction.replace(/\nREMINDER:.*$/, ''),
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(partialMarker.tools && Object.keys(partialMarker.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(partialMarker.toolChoice).toBe('required');

    // Claude Code 2.1.286+ sends `diagnostics` on every first-party request,
    // compaction included. With it, the two marker lines alone are what a quoting
    // prompt carries; the envelope's whole closing line is what decides.
    const ordinary = translateRequest({
      ...compactBody,
      diagnostics: { previous_message_id: null },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(ordinary.tools && Object.keys(ordinary.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(ordinary.toolChoice).toBe('required');
    expect(compact.providerOptions?.openai?.promptCacheKey)
      .toBe(ordinary.providerOptions?.openai?.promptCacheKey);

    const closingLine = 'REMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> '
      + 'block followed by a <summary> block. Tool calls will be rejected and you will fail the task.';
    const firstPartyCompact = translateRequest({
      ...compactBody,
      diagnostics: { previous_message_id: 'msg_3' },
      messages: [{
        role: 'user',
        content: compactInstruction.replace(/\nREMINDER:.*$/, `\n\n${closingLine}`),
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(firstPartyCompact.tools && Object.keys(firstPartyCompact.tools))
      .toEqual(['Read', 'StructuredOutput']);
    expect(firstPartyCompact.toolChoice).toBe('none');
  });

  // Claude Code 2.1.348 asks for its full max output (32,000) on a compaction request as on any
  // other; a reply cut short at the limit gets a continuation request that it joins into one
  // summary. A gpt-6.3-astra summary uncapped ran past Claude Code's 600s request timeout.
  it('caps a compaction Claude Code marked at the output its compaction point leaves room for, on every route', () => {
    const compactText = [
      'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
      'Your task is to create a detailed summary of the conversation so far.',
      'REMINDER: Do NOT call any tools. Respond with plain text only.',
    ].join('\n');
    const ordinary = { model: 'gpt-6.3-astra', max_tokens: 32_000, messages: [{ role: 'user' as const, content: 'hi' }] };
    const byText = { ...ordinary, messages: [{ role: 'user' as const, content: compactText }] };
    const byHeader = { compactionKind: 'auto' as const, requestClass: 'compaction' as const };
    for (const openAiOAuth of [true, false]) {
      expect(translateRequest(ordinary, '@ai-sdk/openai', { openAiOAuth, ...byHeader }).maxOutputTokens).toBe(20_000);
      expect(translateRequest(byText, '@ai-sdk/openai', { openAiOAuth, compactionKind: 'reactive' }).maxOutputTokens).toBe(20_000);
      expect(translateRequest(ordinary, '@ai-sdk/openai', { openAiOAuth, requestClass: 'compaction' }).maxOutputTokens).toBe(20_000);
      expect(translateRequest({ ...ordinary, max_tokens: 8_000 }, '@ai-sdk/openai', { openAiOAuth, ...byHeader }).maxOutputTokens).toBe(8_000);
      const { max_tokens: _unset, ...noLimit } = ordinary;
      expect(translateRequest(noLimit, '@ai-sdk/openai', { openAiOAuth, ...byHeader }).maxOutputTokens).toBe(20_000);
    }
    // Everything else is as before: no limit on an OpenAI OAuth route, Claude Code's elsewhere. That
    // includes a compaction recognised by its text alone, whose continuations would go unrecognised.
    for (const request of [ordinary, byText]) {
      expect(translateRequest(request, '@ai-sdk/openai', { openAiOAuth: true }).maxOutputTokens).toBeUndefined();
      expect(translateRequest(request, '@ai-sdk/openai').maxOutputTokens).toBe(32_000);
    }
    expect(translateRequest(byText, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).toBe('none');
    expect(translateRequest(ordinary, '@ai-sdk/openai', { openAiOAuth: true, requestClass: 'main' }).maxOutputTokens)
      .toBeUndefined();
    // Claude Code's direct summary request has no continuation, so a cut would fail it: no cap.
    const sentence = 'You are a helpful AI assistant tasked with summarizing conversations.';
    const direct = { ...byText, system: [{ type: 'text' as const, text: 'x-anthropic-billing-header: cc_version=2.1.348.3be;' }, { type: 'text' as const, text: sentence }] };
    expect(translateRequest(direct, '@ai-sdk/openai', { openAiOAuth: true, ...byHeader }).maxOutputTokens).toBeUndefined();
    expect(translateRequest(direct, '@ai-sdk/openai', byHeader).maxOutputTokens).toBe(32_000);
    // The sentence quoted inside a longer prompt (an appended system prompt, say) is not that request.
    const quoted = { ...byText, system: [{ type: 'text' as const, text: `Remember: "${sentence}" is not your role.` }] };
    expect(translateRequest(quoted, '@ai-sdk/openai', { openAiOAuth: true, ...byHeader }).maxOutputTokens).toBe(20_000);
  });

  // Head and tail verbatim from the Claude Code 2.1.259 bundle (the summary
  // instructions between them are elided). Claude Code wraps EVERY compaction
  // turn in these, whatever tools the session happens to be carrying.
  const CC_COMPACT_HEAD = [
    'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
    '',
    '- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.',
    '- You already have all the context you need in the conversation above.',
    '- Tool calls will be REJECTED and will waste your only turn — you will fail the task.',
    '- Your entire response must be plain text: an <analysis> block followed by a <summary> block.',
  ].join('\n');
  const CC_COMPACT_TAIL = '\n\nREMINDER: Do NOT call any tools. Respond with plain text only — '
    + 'an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will '
    + 'fail the task.';
  const ccCompactPrompt = `${CC_COMPACT_HEAD}\n\nYour task is to create a detailed summary of the `
    + `conversation so far.${CC_COMPACT_TAIL}`;
  // A shell-heavy session: no StructuredOutput anywhere, which is the normal
  // shape for an interactive session and for a schema-less workflow agent.
  const shellSessionTools = [
    { name: 'Bash', input_schema: { type: 'object' } },
    { name: 'Read', input_schema: { type: 'object' } },
    { name: 'Grep', input_schema: { type: 'object' } },
  ];

  const driftedCompactPrompt = (opening = 'IMPORTANT: Return only plain text. Never invoke any tools.') => [
    opening,
    '',
    '- Do not use Read, Bash, or any other tool.',
    '- You already have all the context you need in the conversation above.',
    '- Tool calls will be REJECTED and will waste your only turn — you will fail the task.',
    '- Put your summary in plain text.',
    '',
    'Create a detailed summary of the conversation so far.',
    '',
    'FINAL NOTE: Return plain text without invoking tools.',
  ].join('\n');

  // A compaction reply stopped at its output limit is continued: Claude Code resends the prompt
  // turn, the cut-off reply and a generic reminder (captured verbatim from 2.1.348), all marked as
  // a compaction. The text rule does not see a prompt in the final turn, and that is not drift.
  it('treats a marked compaction continuation as a compaction without a drift warning', () => {
    const notices: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      const captured = (JSON.parse(readFileSync(new URL('./fixtures/claude-code-compaction-requests.json', import.meta.url), 'utf8')) as {
        compaction: Array<{ version: string; compactionHeader: string | null; body: { messages: AnthropicRequest['messages'] } }>;
      }).compaction.find(request => request.version === '2.1.340' && request.compactionHeader === 'auto')!;
      const nudge = { role: 'user' as const, content: '<system-reminder>\nOutput token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.\n</system-reminder>' };
      const continuation = {
        model: 'gpt-6.3-astra',
        max_tokens: 32_000,
        system: [{ text: 'x-anthropic-billing-header: cc_version=2.1.348.b4b; cc_entrypoint=cli;' }],
        messages: [...captured.body.messages, { role: 'assistant' as const, content: '<analysis>The user asked' }, nudge],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' as const },
      };
      const marked = { openAiOAuth: true, compactionKind: 'auto' as const, requestClass: 'compaction' as const };
      const params = translateRequest(continuation, '@ai-sdk/openai', marked);
      expect(params.toolChoice).toBe('none');
      expect(params.maxOutputTokens).toBe(20_000);
      expect(notices).toEqual([]);

      // A marked request the text rule misses still warns when no reply follows a prompt turn:
      // here the prompt is the final turn, with a block after it the text rule does not expect.
      const promptTurn = captured.body.messages.at(-1)!;
      const promptBlocks = typeof promptTurn.content === 'string' ? [{ type: 'text', text: promptTurn.content }] : promptTurn.content;
      const trailing = {
        ...continuation,
        // Sent on every proxy-mode request; with it, only the final block can hold the prompt.
        diagnostics: { previous_message_id: null },
        messages: [...captured.body.messages.slice(0, -1), { role: 'user' as const, content: [...promptBlocks, { type: 'text', text: 'and one more thing' }] }],
      };
      expect(translateRequest(trailing, '@ai-sdk/openai', marked).toolChoice).toBe('none');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("no longer matches clodex's text-only guard");

      // Without Claude Code's headers (endpoint mode it did not launch) the text rule still knows
      // the continuation: tools stay off, and it keeps the request's own limit.
      notices.length = 0;
      const unmarked = translateRequest(continuation, '@ai-sdk/openai', { openAiOAuth: true });
      expect(unmarked.toolChoice).toBe('none');
      expect(unmarked.maxOutputTokens).toBeUndefined();
      expect(translateRequest(continuation, '@ai-sdk/openai').maxOutputTokens).toBe(32_000);
      expect(notices).toEqual([]);
      // A tool call after the prompt is a conversation going on, not a continuation.
      const toolLoop = {
        ...continuation,
        messages: [
          ...captured.body.messages,
          { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'toolu_9', name: 'Read', input: { path: 'a' } }] },
          { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'file' }] },
        ],
      };
      expect(translateRequest(toolLoop, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');
      // The second request to go on, for a compaction cut off again, arrives as bare text (verbatim
      // from the 2.1.337 bundle; also in the 2.1.348 binary).
      const restate = { role: 'user' as const, content: 'Output token limit hit again, so this summary is too long to finish. Give the whole summary again from the start in one <summary> block of at most about 2,000 words.' };
      const again = { ...continuation, messages: [...continuation.messages, { role: 'assistant' as const, content: 'more' }, restate] };
      expect(translateRequest(again, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).toBe('none');
      // Proxy mode: `diagnostics` on every request and a trailing system message.
      const proxyShaped = { ...continuation, diagnostics: { previous_message_id: null }, messages: [...continuation.messages, { role: 'system' as const, content: 'A reminder.' }] };
      expect(translateRequest(proxyShaped, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).toBe('none');
      // Not a continuation: a person's words beside the request to go on, or a prompt that was
      // pasted with an instruction after it (the text rule never took it for a compaction).
      const mixed = { ...continuation, messages: [...continuation.messages.slice(0, -1), { role: 'user' as const, content: [{ type: 'text', text: nudge.content }, { type: 'text', text: 'Also read the config.' }] }] };
      expect(translateRequest(mixed, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');
      // Nor some other reminder after the reply, nor a request that ends with the reply.
      const otherReminder = { ...continuation, messages: [...continuation.messages.slice(0, -1), { role: 'user' as const, content: '<system-reminder>\nThe user opened src/a.ts in the IDE.\n</system-reminder>' }] };
      expect(translateRequest(otherReminder, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');
      const endsWithReply = { ...continuation, messages: continuation.messages.slice(0, -1) };
      expect(translateRequest(endsWithReply, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');
      const pastedTurn = captured.body.messages.at(-1)!;
      const pastedText = (typeof pastedTurn.content === 'string' ? pastedTurn.content : pastedTurn.content.map(block => block.text ?? '').join('')) + '\n\nThen use Read on src/a.ts.';
      const pasted = {
        ...continuation,
        diagnostics: { previous_message_id: null },
        messages: [...captured.body.messages.slice(0, -1), { role: 'user' as const, content: pastedText }, { role: 'assistant' as const, content: 'Working' }, nudge],
      };
      expect(translateRequest({ ...pasted, messages: pasted.messages.slice(0, -2) }, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');
      expect(translateRequest(pasted, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice).not.toBe('none');

      // Each case below starts from no warnings shown, so its own notice is visible.
      const expectOneWarning = (body: object, options: Parameters<typeof translateRequest>[2]) => {
        resetCompactPromptDriftWarningsForTests();
        notices.length = 0;
        translateRequest(body as AnthropicRequest, '@ai-sdk/openai', options);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain("no longer matches clodex's text-only guard");
      };
      // Marked, a person's own turn after the reply means this is not a continuation: a prompt
      // that no longer matches still warns.
      const laterTurn = {
        ...continuation,
        system: [{ text: 'x-anthropic-billing-header: cc_version=2.1.350.d6d; cc_entrypoint=cli;' }],
        messages: [...continuation.messages.slice(0, -1), { role: 'user' as const, content: 'Now summarize differently.' }],
      };
      expectOneWarning(laterTurn, marked);
      // Nor is a prompt turn followed by reminders but no reply.
      const noReply = {
        ...continuation,
        system: [{ text: 'x-anthropic-billing-header: cc_version=2.1.351.e7e; cc_entrypoint=cli;' }],
        messages: [...captured.body.messages, nudge],
      };
      expectOneWarning(noReply, marked);

      // Unmarked, a final turn that looks like a reworded prompt warns even after an earlier prompt
      // turn and its reply.
      const unmarkedDrift = {
        ...continuation,
        system: [{ text: 'x-anthropic-billing-header: cc_version=2.1.349.c5c; cc_entrypoint=cli;' }],
        messages: [...continuation.messages.slice(0, -1), { role: 'user' as const, content: driftedCompactPrompt() }],
      };
      expectOneWarning(unmarkedDrift, { openAiOAuth: true });
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('warns once for a reworded compact prompt and logs every duplicate sighting', () => {
    const notices: string[] = [];
    const traces: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      const body = {
        model: 'gpt-5.6-sol',
        system: [{
          text: 'x-anthropic-billing-header: cc_version=2.1.261.a1b; cc_entrypoint=cli;',
        }],
        messages: [{
          role: 'user' as const,
          content: driftedCompactPrompt('Respond with plain text only. Do not call any tools.'),
        }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' as const },
      };

      const first = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true, log: m => traces.push(m) });
      const duplicate = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true, log: m => traces.push(m) });

      // The loose tier diagnoses only. The strict tier still owns behavior and
      // deliberately leaves tools available when its exact markers are absent.
      expect(first.toolChoice).toBe('auto');
      expect(duplicate.toolChoice).toBe('auto');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('Claude Code 2.1.261.a1b');
      expect(notices[0]).toContain("no longer matches clodex's text-only guard");
      expect(notices[0]).toContain('https://github.com/bman654/clodex/issues');
      // Trace logging happens before terminal dedupe, preserving both sightings.
      expect(traces).toEqual([
        'possible Claude Code compact prompt drift: 2.1.261.a1b',
        'possible Claude Code compact prompt drift: 2.1.261.a1b',
      ]);
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('warns on a block-array compact turn when the header changes but its reminder remains', () => {
    const notices: string[] = [];
    const traces: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      const result = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'shell output' },
            { type: 'text', text: `${driftedCompactPrompt()}${CC_COMPACT_TAIL}` },
          ],
        }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true, log: message => traces.push(message) });

      expect(result.toolChoice).toBe('auto');
      expect(notices).toHaveLength(1);
      expect(traces).toEqual(['possible Claude Code compact prompt drift: unknown-version']);
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('warns for a reworded compact prompt in proxy shape: diagnostics and a trailing system message', () => {
    // Claude Code 2.1.286+ sends `diagnostics` on every proxy-mode request, compaction included,
    // and often a `system` message after the last turn; neither may silence the warning.
    const notices: string[] = [];
    const traces: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      const result = translateRequest({
        model: 'gpt-5.6-sol',
        diagnostics: { previous_message_id: 'msg_3' },
        messages: [
          { role: 'user', content: driftedCompactPrompt() },
          { role: 'system', content: 'Available agent types for the Agent tool: general-purpose.' },
        ],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true, log: m => traces.push(m) });

      expect(result.toolChoice).toBe('auto');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('Tools were left enabled');
      expect(traces).toEqual(['possible Claude Code compact prompt drift: unknown-version']);
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('caps compact-prompt drift notices while continuing to trace later sightings', () => {
    const notices: string[] = [];
    const traces: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      for (const version of ['2.1.261.0', '2.1.262.0', '2.1.263.0', '2.1.264.0']) {
        translateRequest({
          model: 'gpt-5.6-sol',
          system: `x-anthropic-billing-header: cc_version=${version}; cc_entrypoint=cli;`,
          messages: [{ role: 'user', content: driftedCompactPrompt() }],
          tools: shellSessionTools,
          tool_choice: { type: 'auto' },
        }, '@ai-sdk/openai', { openAiOAuth: true, log: m => traces.push(m) });
      }

      expect(notices.filter(line => line.includes('looks like a compaction turn'))).toHaveLength(3);
      expect(notices.at(-1)).toContain('further compact-prompt drift warnings suppressed');
      expect(notices).toHaveLength(4);
      expect(traces).toHaveLength(4);
      expect(traces.at(-1)).toBe('possible Claude Code compact prompt drift: 2.1.264.0');
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('uses only a bounded version from a real billing-header system block', () => {
    const cases = [
      `quoted metadata: x-anthropic-billing-header: cc_version=2.1.999; cc_entrypoint=cli;`,
      `x-anthropic-billing-header: cc_version=${'a'.repeat(65)}; cc_entrypoint=cli;`,
    ];

    for (const system of cases) {
      const notices: string[] = [];
      const traces: string[] = [];
      const releaseNotices = installParentNoticeSink(line => notices.push(line));
      resetCompactPromptDriftWarningsForTests();
      try {
        translateRequest({
          model: 'gpt-5.6-sol',
          system,
          messages: [{ role: 'user', content: driftedCompactPrompt() }],
          tools: shellSessionTools,
        }, '@ai-sdk/openai', { openAiOAuth: true, log: message => traces.push(message) });

        expect(notices).toHaveLength(1);
        expect(notices[0]).not.toContain('from Claude Code');
        expect(traces).toEqual(['possible Claude Code compact prompt drift: unknown-version']);
      } finally {
        resetCompactPromptDriftWarningsForTests();
        releaseNotices();
      }
    }
  });

  it('does not warn on quotes, tool results, split blocks, history, or prefills', () => {
    const notices: string[] = [];
    const traces: string[] = [];
    const releaseNotices = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    const base = {
      model: 'gpt-5.6-sol',
      tools: shellSessionTools,
      tool_choice: { type: 'auto' as const },
    };
    try {
      const requests = [
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: `Why does Claude Code send this?\n\n${driftedCompactPrompt()}\n\nExplain it.`,
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: `QUOTED PROMPT: ${driftedCompactPrompt('Return only plain text. Never invoke any tools.')}`,
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: driftedCompactPrompt('STOP: Respond with plain text only. Do not call any tools.'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Return only plain text. Never invoke any tools.',
              '- Tool calls will be REJECTED and nothing else.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Return only plain text. Never invoke any tools.',
              `This prose quotes "${'- Tool calls will be REJECTED and will waste your only turn'}" for discussion.`,
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              `Respond with plain text only. Never ${'delay '.repeat(12)}invoke tools.`,
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              `Respond with plain text only. Never invoke tools. ${'Continue briefly. '.repeat(10)}`,
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Respond quickly, do not stop.',
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Respond immediately. Do not call any tools.',
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Respond with plain text only. Be concise.',
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Respondent: use plain text only and do not call tools.',
              '- Tool calls will be REJECTED and will waste your only turn — explain this.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              'Respond with plain text only. Never invoke any tools.',
              '- Tool calls are discussed here, but this is not the compaction instruction.',
            ].join('\n'),
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              { type: 'tool_result', tool_use_id: 'call_1', content: driftedCompactPrompt() },
              { type: 'text', text: 'summarize that file for me' },
            ],
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: `${CC_COMPACT_HEAD}\n\nSummarise the work.\n\nAnswer in plain text only.`,
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: `CRITICAL: Respond with TEXT ONLY when you summarise, but run tests first.${CC_COMPACT_TAIL}`,
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              { type: 'text', text: `${CC_COMPACT_HEAD}\n\nis what it opens with.` },
              { type: 'text', text: `and it closes with${CC_COMPACT_TAIL}` },
            ],
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: `Why does Claude Code send this?\n\n${ccCompactPrompt}`,
          }],
        },
        {
          ...base,
          messages: [{
            role: 'user' as const,
            content: [
              { type: 'text', text: 'IMPORTANT: Return only plain text. Never invoke any tools.' },
              {
                type: 'text',
                text: '- Tool calls will be REJECTED and will waste your only turn — explain this.',
              },
            ],
          }],
        },
        {
          ...base,
          messages: [
            { role: 'user' as const, content: driftedCompactPrompt() },
            { role: 'assistant' as const, content: '<summary>earlier work</summary>' },
            { role: 'user' as const, content: 'now finish the refactor' },
          ],
        },
        {
          ...base,
          messages: [
            { role: 'user' as const, content: 'quote the old compaction instructions' },
            { role: 'assistant' as const, content: driftedCompactPrompt() },
          ],
        },
      ];

      for (const request of requests) {
        translateRequest(request, '@ai-sdk/openai', { openAiOAuth: true, log: m => traces.push(m) });
      }
      expect(notices).toEqual([]);
      expect(traces).toEqual([]);
    } finally {
      resetCompactPromptDriftWarningsForTests();
      releaseNotices();
    }
  });

  it('disables tools for a compact request from a session that has no StructuredOutput tool', () => {
    // The dominant shape on the wire: Claude Code merges the compact prompt into
    // the preceding tool_result turn, so the final user message is
    // [tool_result, text]. 193 of 194 real compact requests in the local
    // diagnostics ledgers arrive exactly like this.
    const blockContent = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'user', content: 'run the build' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_133', name: 'Bash', input: { command: 'make' } }],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_133', content: 'build output' },
            { type: 'text', text: ccCompactPrompt },
          ],
        },
      ],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(blockContent.toolChoice).toBe('none');
    // Definitions stay so the cached prompt prefix still matches.
    expect(blockContent.tools && Object.keys(blockContent.tools)).toEqual(['Bash', 'Read', 'Grep']);

    // The other observed shape (1 of 194): another text block precedes the
    // prompt. The envelope has to be found per block, not in the joined text —
    // and Claude Code appends reminder blocks after it as well, so neither the
    // first nor the last block can be the only one inspected.
    for (const content of [
      [
        { type: 'text', text: '<system-reminder>Plan mode is active.</system-reminder>' },
        { type: 'text', text: ccCompactPrompt },
      ],
      [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'build output' },
        { type: 'text', text: `${ccCompactPrompt}\n` },
        { type: 'text', text: '<system-reminder>Background task finished.</system-reminder>' },
      ],
    ]) {
      const siblingBlocks = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true });
      expect(siblingBlocks.toolChoice).toBe('none');
    }

    // Claude Code builds the compact prompt as a single string message; assert
    // the plain-string arrival shape too, not only the block-array one.
    const stringContent = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: ccCompactPrompt }],
      tools: shellSessionTools,
      tool_choice: { type: 'any' },
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(stringContent.toolChoice).toBe('none');
    expect(stringContent.tools && Object.keys(stringContent.tools)).toEqual(['Bash', 'Read', 'Grep']);

    // The manual /compact builder emits the same envelope around a different
    // body, and its "Additional Instructions" variant appends after the body,
    // before the reminder. Both must still be recognised.
    for (const variant of [
      `${CC_COMPACT_HEAD}\n\nSummarize the conversation up to the selected message.${CC_COMPACT_TAIL}`,
      `${CC_COMPACT_HEAD}\n\nYour task is to create a detailed summary.`
        + `\n\nAdditional Instructions:\nfocus on the auth work${CC_COMPACT_TAIL}`,
    ]) {
      const manual = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content: variant }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true });
      expect(manual.toolChoice).toBe('none');
    }
  });

  // 2.1.323 moved the header's opening into a constant and interpolates it, so the
  // sentence the guard keys on is no longer one literal in the bundle. Run that
  // release's own builder code and prove the prompt it sends still trips the guard.
  it('disables tools for the compact prompt that the 2.1.323 builders render', () => {
    const builders = readFileSync(
      new URL('./fixtures/claude-code-2.1.323-compact-builders.txt', import.meta.url),
      'utf8',
    );
    const render = new Function(
      `${builders}\nreturn Uxn(Yut)+"Your task is to create a detailed summary of the conversation so far."+Wxn(Yut);`,
    ) as () => string;
    const prompt = render();
    expect(prompt.startsWith('CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n')).toBe(true);

    const params = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.toolChoice).toBe('none');
  });

  it('ignores a compact envelope that is quoted rather than issued', () => {
    // Claude Code's prompt always OPENS its text block. Everything below merely
    // contains the envelope: a user pasting it, an agent's report repeating it,
    // and a file read whose content is this repo's own source. Each must keep
    // its tools — the last one is why the envelope has to be anchored, since
    // clodex's own sources carry both markers verbatim.
    const quoted = [
      `Why does Claude Code send this?\n\n${ccCompactPrompt}\n\nCheck the bundle and tell me.`,
      `[agent report] I verified the envelope. It reads:\n${ccCompactPrompt}\nBoth markers matched.`,
    ];
    for (const content of quoted) {
      const params = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true });
      expect(params.toolChoice).toBe('auto');
    }

    // Same text arriving as a text block alongside a tool_result, which is the
    // shape a file read or a subagent result actually takes.
    const quotedBlock = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'ok' },
          { type: 'text', text: `Here is what the file said:\n${ccCompactPrompt}` },
        ],
      }],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(quotedBlock.toolChoice).toBe('auto');

    // The tool_result channel is deliberately not searched at all: a Read or a
    // Bash `cat` of a file holding the envelope must never disarm the turn.
    for (const content of [
      ccCompactPrompt,
      [{ type: 'text', text: ccCompactPrompt }] as unknown as string,
    ]) {
      const viaToolResult = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content },
            { type: 'text', text: 'summarize that file for me' },
          ],
        }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true });
      expect(viaToolResult.toolChoice).toBe('auto');
    }

    // Both markers must be in the SAME block. Claude Code builds one string, so
    // header in one block and reminder in another is someone else's text.
    const splitAcrossBlocks = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `${CC_COMPACT_HEAD}\n\nis what it opens with.` },
          { type: 'text', text: `and it closes with${CC_COMPACT_TAIL}` },
        ],
      }],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(splitAcrossBlocks.toolChoice).toBe('auto');

    // Near misses. Each marker has to stay a whole sentence: a message that
    // merely opens the same way, or that ends with the same phrase, is ordinary
    // prose and must keep its tools.
    const nearMisses = [
      'Respond with TEXT ONLY where you can, and keep to plain text only if possible.',
      // Opens like the header, then diverges — only a truncated header matches.
      `CRITICAL: Respond with TEXT ONLY when you summarise, but run the tests first.`
        + `${CC_COMPACT_TAIL}`,
      // Real header, but the closing reminder is ordinary prose.
      `${CC_COMPACT_HEAD}\n\nSummarise the work.\n\nAnswer in plain text only.`,
    ];
    for (const content of nearMisses) {
      const params = translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content }],
        tools: shellSessionTools,
        tool_choice: { type: 'auto' },
      }, '@ai-sdk/openai', { openAiOAuth: true });
      expect(params.toolChoice).toBe('auto');
    }
  });

  it('leaves tool choice alone on an ordinary turn carrying the same tools', () => {
    const auto = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'user', content: 'summarize the conversation so far, then keep going' },
      ],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(auto.toolChoice).toBe('auto');

    const required = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'do not call any tools, just answer' }],
      tools: shellSessionTools,
      tool_choice: { type: 'any' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(required.toolChoice).toBe('required');

    const named = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'read the file' }],
      tools: shellSessionTools,
      tool_choice: { type: 'tool', name: 'Read' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(named.toolChoice).toEqual({ type: 'tool', toolName: 'Read' });

    // Both markers are required. The existing structured-output case pins the
    // head-only half; this pins the tail-only half.
    const tailOnly = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: `quote it back to me:${CC_COMPACT_TAIL}` }],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(tailOnly.toolChoice).toBe('auto');

    // A trailing assistant prefill is not a compact turn, whatever it contains.
    const prefill = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'user', content: 'echo the compaction preamble' },
        { role: 'assistant', content: ccCompactPrompt },
      ],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(prefill.toolChoice).toBe('auto');

    // The markers only count on the FINAL user message — an earlier compact
    // envelope left in history must not disarm a later real turn.
    const historic = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'user', content: ccCompactPrompt },
        { role: 'assistant', content: '<summary>earlier work</summary>' },
        { role: 'user', content: 'now finish the refactor' },
      ],
      tools: shellSessionTools,
      tool_choice: { type: 'auto' },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(historic.toolChoice).toBe('auto');
  });
});

describe('generateAnthropicResponse', () => {
  it('passes the configured upstream retry budget to generation requests', async () => {
    vi.resetModules();
    const previous = process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = '4';
    const generateText = vi.fn(async () => ({
      text: 'done',
      content: [{ type: 'text', text: 'done' }],
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1 },
    }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText: vi.fn(),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      await generateAnthropicResponse({} as never, { messages: [] }, 'test-model');

      expect(generateText.mock.calls[0]![0].maxRetries).toBe(4);
    } finally {
      if (previous === undefined) delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
      else process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = previous;
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('passes the configured upstream retry budget to collected stream requests', async () => {
    vi.resetModules();
    const previous = process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = '5';
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'finish', finishReason: 'stop' };
    }
    const streamText = vi.fn(() => ({ stream: stream() }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      await generateAnthropicResponse(
        {} as never,
        { messages: [] },
        'test-model',
        { forceStream: true },
      );

      expect(streamText.mock.calls[0]![0].maxRetries).toBe(5);
    } finally {
      if (previous === undefined) delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
      else process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = previous;
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  // The pricing-boundary guard compares against the provider's own prompt total,
  // before the Anthropic split, because the band applies to the whole input rather
  // than the uncached remainder.
  it('reports the provider prompt total, not the uncached remainder', async () => {
    vi.resetModules();
    const generateText = vi.fn(async () => ({
      text: 'done',
      content: [{ type: 'text', text: 'done' }],
      toolCalls: [],
      finishReason: 'stop',
      usage: {
        inputTokens: 284_102,
        outputTokens: 12,
        inputTokenDetails: { cacheReadTokens: 280_000, cacheWriteTokens: 1_000 },
      },
    }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText: vi.fn(),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      const seen: number[] = [];
      const response = await generateAnthropicResponse(
        {} as never,
        { messages: [] },
        'test-model',
        { onPromptTokens: total => seen.push(total) },
      );

      expect(seen).toEqual([284_102]);
      // The Anthropic-shaped usage still splits the cached portion out, so reading
      // input_tokens instead would have under-reported by the cache hit.
      expect(response['usage']).toMatchObject({ input_tokens: 3_102 });
    } finally {
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('reports nothing when the provider omits usage', async () => {
    vi.resetModules();
    const generateText = vi.fn(async () => ({
      text: 'done',
      content: [{ type: 'text', text: 'done' }],
      toolCalls: [],
      finishReason: 'stop',
      usage: undefined,
    }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText: vi.fn(),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      const seen: number[] = [];
      await generateAnthropicResponse({} as never, { messages: [] }, 'test-model', {
        onPromptTokens: total => seen.push(total),
      });
      expect(seen).toEqual([]);
    } finally {
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('reports the prompt total from a collected stream too', async () => {
    vi.resetModules();
    async function* stream() {
      yield { type: 'start' };
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 300_000, outputTokens: 5 },
      };
    }
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText: vi.fn(() => ({ stream: stream() })),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      const seen: number[] = [];
      await generateAnthropicResponse({} as never, { messages: [] }, 'test-model', {
        forceStream: true,
        onPromptTokens: total => seen.push(total),
      });
      expect(seen).toEqual([300_000]);
    } finally {
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it.each([false, true])('reports a non-streaming reply cut off at the output limit as max_tokens (forceStream %s)', async forceStream => {
    vi.resetModules();
    const generateText = vi.fn(async () => ({
      text: 'partial', content: [{ type: 'text', text: 'partial' }], toolCalls: [],
      finishReason: 'length', usage: { inputTokens: 1, outputTokens: 2 },
    }));
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'text-delta', text: 'partial' };
      yield { type: 'finish', finishReason: 'length', totalUsage: { inputTokens: 1, outputTokens: 2 } };
    }
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText: vi.fn(() => ({ stream: stream() })),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));
    try {
      const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
      const body = await generateAnthropicResponse({} as never, { messages: [] }, 'test-model', { forceStream });
      expect(body.stop_reason).toBe('max_tokens');
      expect(generateText).toHaveBeenCalledTimes(forceStream ? 0 : 1);
    } finally {
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('encodes non-streaming tool-call provider signatures for Gemini round-trip', async () => {
    vi.resetModules();
    const generateText = vi.fn(async () => ({
      text: '',
      content: [{
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'Read',
        input: { path: 'a' },
        providerMetadata: { google: { thoughtSignature: 'SIG' } },
      }],
      toolCalls: [{
        toolCallId: 'call_1',
        toolName: 'Read',
        input: { path: 'a' },
        providerMetadata: { google: { thoughtSignature: 'SIG' } },
      }],
      finishReason: 'tool-calls',
      usage: { inputTokens: 1, outputTokens: 2 },
    }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText: vi.fn(),
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
    const body = await generateAnthropicResponse({} as never, { messages: [] }, 'gemini-2.5-pro');
    const toolUse = (body.content as any[]).find(item => item.type === 'tool_use');
    expect(toolUse.id).toBe('call_1__ts__U0lH');
    expect(generateText.mock.calls[0]![0]).not.toHaveProperty('timeout');
    expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(true);

    vi.doUnmock('ai');
    vi.resetModules();
  });

  it('forceStream collects a real stream into one response instead of calling generateText', async () => {
    vi.resetModules();
    const generateText = vi.fn();
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'text-delta', text: 'hello' };
      yield { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 3, outputTokens: 4 } };
    }
    const result: Record<string, unknown> = { stream: stream() };
    for (const property of ['text', 'toolCalls', 'toolResults', 'finishReason', 'usage']) {
      Object.defineProperty(result, property, {
        get() { throw new Error(`unexpected ${property} getter access`); },
      });
    }
    const streamText = vi.fn(() => result);
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText,
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
    const abort = new AbortController();
    const abortSignalAny = vi.spyOn(AbortSignal, 'any');
    const onPart = vi.fn();
    const body = await generateAnthropicResponse(
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      { forceStream: true, abortSignal: abort.signal, onPart },
    );

    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenCalledOnce();
    expect(streamText.mock.calls[0]![0].abortSignal).toBeInstanceOf(AbortSignal);
    expect(streamText.mock.calls[0]![0]).not.toHaveProperty('timeout');
    expect(abortSignalAny).not.toHaveBeenCalled();
    expect(streamText.mock.calls[0]![0].abortSignal.aborted).toBe(true);
    expect(abort.signal.aborted).toBe(false);
    expect(onPart.mock.calls).toEqual([['start'], ['text-delta'], ['finish']]);
    expect((body.content as any[])[0]).toEqual({ type: 'text', text: 'hello' });
    expect(body.usage).toEqual({
      input_tokens: 3,
      output_tokens: 4,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    abortSignalAny.mockRestore();

    vi.doUnmock('ai');
    vi.resetModules();
  });

  it('forceStream propagates an SDK error part with its upstream status', async () => {
    vi.resetModules();
    const upstreamError = { statusCode: 401, message: 'Unauthorized' };
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'text-delta', text: 'partial' };
      yield { type: 'error', error: upstreamError };
    }
    const streamText = vi.fn(() => ({ stream: stream() }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
    await expect(generateAnthropicResponse(
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      { forceStream: true },
    )).rejects.toBe(upstreamError);

    vi.doUnmock('ai');
    vi.resetModules();
  });

  it('forceStream propagates an SDK abort even when lifecycle observation is disabled', async () => {
    vi.resetModules();
    const abort = new AbortController();
    const reason = new Error('Client disconnected');
    async function* stream() {
      yield { type: 'start' };
      abort.abort(reason);
      yield { type: 'abort' };
    }
    const streamText = vi.fn(() => ({
      text: Promise.resolve(''),
      toolCalls: Promise.resolve([]),
      toolResults: Promise.resolve([]),
      finishReason: Promise.resolve('stop'),
      usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
      stream: stream(),
    }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    const { generateAnthropicResponse } = await import('../src/sdk-adapter.js');
    await expect(generateAnthropicResponse(
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      { forceStream: true, abortSignal: abort.signal },
    )).rejects.toBe(reason);

    vi.doUnmock('ai');
    vi.resetModules();
  });
});

describe('streamAnthropicResponse idle timeout', () => {
  it('passes the configured upstream retry budget to streaming requests', async () => {
    vi.resetModules();
    const previous = process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = '5';
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'finish', finishReason: 'stop' };
    }
    const streamText = vi.fn(() => ({ stream: stream() }));
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    try {
      const { streamAnthropicResponse } = await import('../src/sdk-adapter.js');
      await streamAnthropicResponse({} as never, { messages: [] }, 'test-model', () => {});

      expect(streamText.mock.calls[0]![0].maxRetries).toBe(5);
    } finally {
      if (previous === undefined) delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
      else process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = previous;
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('surfaces an unsupported serialized tier once from the streaming production seam', async () => {
    vi.resetModules();
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'finish', finishReason: 'stop' };
    }
    const streamText = vi.fn((options: { onStepFinish?: (step: { warnings?: unknown[] }) => void }) => {
      options.onStepFinish?.({ warnings: [{ type: 'unsupported', feature: 'serviceTier' }] });
      return { stream: stream() };
    });
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));
    // vi.resetModules() above means the adapter re-imports a FRESH parent-notice
    // module; a sink installed on the statically imported one would not be seen.
    const { installParentNoticeSink: installFreshSink } = await import('../src/parent-notice.js');
    const notices: string[] = [];
    const releaseNotices = installFreshSink(line => notices.push(line));

    try {
      const { streamAnthropicResponse, resetServiceTierWarningForTests } = await import('../src/sdk-adapter.js');
      resetServiceTierWarningForTests();
      const params = {
        messages: [],
        providerOptions: { openai: { serviceTier: 'priority' } },
      };
      await streamAnthropicResponse({} as never, params, 'codex-auto-review', () => {});
      await streamAnthropicResponse({} as never, params, 'codex-auto-review', () => {});

      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('requested service tier was not sent');
    } finally {
      releaseNotices();
      vi.doUnmock('ai');
      vi.resetModules();
    }
  });

  it('consumes only the stream without touching lazy aggregate getters', async () => {
    vi.resetModules();
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'finish', finishReason: 'stop' };
    }
    const result: Record<string, unknown> = { stream: stream() };
    for (const property of ['text', 'toolCalls', 'toolResults', 'finishReason', 'usage']) {
      Object.defineProperty(result, property, {
        get() { throw new Error(`unexpected ${property} getter access`); },
      });
    }
    const streamText = vi.fn(() => result);
    vi.doMock('ai', async () => ({
      ...(await vi.importActual<typeof import('ai')>('ai')),
      generateText: vi.fn(),
      streamText,
      tool: vi.fn((spec: unknown) => spec),
      jsonSchema: vi.fn((schema: unknown) => schema),
    }));

    const { streamAnthropicResponse } = await import('../src/sdk-adapter.js');
    await streamAnthropicResponse({} as never, { messages: [] }, 'test-model', () => {});
    expect(streamText).toHaveBeenCalledOnce();
    expect(streamText.mock.calls[0]![0]).not.toHaveProperty('timeout');
    expect(streamText.mock.calls[0]![0].abortSignal.aborted).toBe(true);

    vi.doUnmock('ai');
    vi.resetModules();
  });

  it('aborts an upstream that never produces its first stream event', async () => {
    const hangingModel = {
      specificationVersion: 'v3' as const,
      provider: 'test',
      modelId: 'test-model',
      supportedUrls: {},
      async doStream(options: { abortSignal?: AbortSignal }) {
        return new Promise((_resolve, reject) => {
          options.abortSignal?.addEventListener('abort', () => {
            reject(options.abortSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
          });
        });
      },
      async doGenerate(): Promise<never> {
        throw new Error('not used');
      },
    };

    await expect(streamAnthropicResponse(
      hangingModel as never,
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never },
      'test-model',
      () => {},
      undefined,
      { idleTimeoutMs: 50 },
    )).rejects.toThrow('no data received from provider');
  }, 10_000);
});

// ── streaming translation ────────────────────────────────────────────────────
async function collect(
  parts: any[],
  model = 'm',
  observer?: Parameters<typeof writeAnthropicStream>[4],
  tools?: Parameters<typeof writeAnthropicStream>[5],
): Promise<{ events: Array<{ event: string; data: any }>; raw: string }> {
  let raw = '';
  async function* gen() { for (const p of parts) yield p; }
  await writeAnthropicStream(gen() as any, model, (c) => { raw += c; }, undefined, observer, tools);
  const events = raw.split('\n\n').filter(Boolean).map(block => {
    const [evLine, dataLine] = block.split('\n');
    return { event: evLine.replace('event: ', ''), data: JSON.parse(dataLine.replace('data: ', '')) };
  });
  return { events, raw };
}

describe('writeAnthropicStream', () => {
  it('emits a well-formed text turn', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Hello' },
      { type: 'text-delta', id: 't1', text: ' world' },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 5, outputTokens: 2 } },
    ], 'm', { initialInputTokens: 37 });
    const types = events.map(e => e.event);
    expect(types).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta',
      'content_block_stop', 'message_delta', 'message_stop',
    ]);
    const start = events.find(e => e.event === 'message_start')!;
    expect(start.data.message.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    const delta = events.find(e => e.event === 'message_delta')!;
    expect(delta.data.delta.stop_reason).toBe('end_turn');
    expect(delta.data.usage).toEqual({
      input_tokens: 5,
      output_tokens: 2,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('does not double-count the local estimate when final input is fully cached', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: {
          inputTokens: 173_000,
          outputTokens: 100,
          inputTokenDetails: { cacheReadTokens: 173_000 },
        },
      },
    ], 'm', { initialInputTokens: 61_500 });

    const start = events.find(e => e.event === 'message_start')!.data.message.usage;
    const delta = events.find(e => e.event === 'message_delta')!.data.usage;
    const claudeMergedUsage = {
      input_tokens: delta.input_tokens > 0 ? delta.input_tokens : start.input_tokens,
      cache_creation_input_tokens: delta.cache_creation_input_tokens > 0
        ? delta.cache_creation_input_tokens
        : start.cache_creation_input_tokens,
      cache_read_input_tokens: delta.cache_read_input_tokens > 0
        ? delta.cache_read_input_tokens
        : start.cache_read_input_tokens,
    };

    expect(
      claudeMergedUsage.input_tokens
      + claudeMergedUsage.cache_creation_input_tokens
      + claudeMergedUsage.cache_read_input_tokens,
    ).toBe(173_000);
  });

  it('uses the local input estimate when final usage omits input tokens', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 0, outputTokens: 7 },
      },
    ], 'm', { initialInputTokens: 37 });

    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 37,
      output_tokens: 7,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('reports cache hits: inputTokenDetails.cacheReadTokens → cache_read_input_tokens', async () => {
    // OpenAI reports cached tokens WITHIN the prompt total (inputTokens=100 incl.
    // 80 cache hits). Anthropic's input_tokens must be the uncached remainder (20)
    // with the 80 surfaced as cache_read_input_tokens.
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'hi' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 100, outputTokens: 7, inputTokenDetails: { cacheReadTokens: 80 } },
      },
    ]);
    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 20,
      output_tokens: 7,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 80,
    });
  });

  it('reports GPT-5.6 cache writes as Anthropic cache creation tokens', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: {
          inputTokens: 120,
          outputTokens: 3,
          inputTokenDetails: { cacheReadTokens: 20, cacheWriteTokens: 80 },
        },
      },
    ]);
    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 20,
      output_tokens: 3,
      cache_creation_input_tokens: 80,
      cache_read_input_tokens: 20,
    });
  });

  it('propagates an AI SDK stream failure so the HTTP layer can preserve its status', async () => {
    const upstreamError = { statusCode: 401, message: 'Unauthorized' };
    async function* parts() {
      yield { type: 'error', error: upstreamError };
    }

    await expect(writeAnthropicStream(parts() as any, 'm', () => {})).rejects.toBe(upstreamError);
  });

  const transportDropFrame = {
    type: 'error',
    sequence_number: 3,
    error: {
      type: 'transport_error',
      code: 'websocket_transport_error',
      message: 'WebSocket closed (1006)',
      param: null,
    },
  };

  async function collectUntilError(parts: AsyncIterable<unknown>): Promise<{ events: string[]; error: unknown }> {
    let raw = '';
    let error: unknown;
    try {
      await writeAnthropicStream(parts as any, 'm', c => { raw += c; });
    } catch (err) {
      error = err;
    }
    const events = raw.split('\n\n').filter(Boolean).map(block => block.split('\n')[0]!.replace('event: ', ''));
    return { events, error };
  }

  it('leaves an open thinking block unclosed when the transport drops mid-stream', async () => {
    async function* parts() {
      yield { type: 'reasoning-start', id: 'r1' };
      yield { type: 'reasoning-delta', id: 'r1', text: 'thinking...' };
      yield { type: 'error', error: transportDropFrame };
    }

    const { events, error } = await collectUntilError(parts());
    expect(error).toBe(transportDropFrame);
    expect(events).toEqual(['message_start', 'content_block_start', 'content_block_delta']);
  });

  it('still closes an open thinking block for a mid-stream provider error that is not a transport drop', async () => {
    const providerError = {
      type: 'error',
      sequence_number: 3,
      error: { type: 'server_error', code: 'server_error', message: 'upstream failed', param: null },
    };
    async function* parts() {
      yield { type: 'reasoning-start', id: 'r1' };
      yield { type: 'reasoning-delta', id: 'r1', text: 'thinking...' };
      yield { type: 'error', error: providerError };
    }

    const { events, error } = await collectUntilError(parts());
    expect(error).toBe(providerError);
    expect(events).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    ]);
  });

  it('still closes an open text block when the transport drops mid-stream', async () => {
    async function* parts() {
      yield { type: 'text-start', id: 't1' };
      yield { type: 'text-delta', id: 't1', text: 'partial' };
      yield { type: 'error', error: transportDropFrame };
    }

    const { events, error } = await collectUntilError(parts());
    expect(error).toBe(transportDropFrame);
    expect(events).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop']);
  });

  it('still flushes and closes an open tool block when the transport drops mid-stream', async () => {
    let raw = '';
    let error: unknown;
    async function* parts() {
      yield { type: 'tool-input-start', id: 'call_1', toolName: 'Read' };
      yield { type: 'tool-input-delta', id: 'call_1', delta: '{"path":' };
      yield { type: 'error', error: transportDropFrame };
    }
    try {
      await writeAnthropicStream(parts() as any, 'm', c => { raw += c; });
    } catch (err) {
      error = err;
    }

    expect(error).toBe(transportDropFrame);
    const blocks = raw.split('\n\n').filter(Boolean).map(block => ({
      event: block.split('\n')[0]!.replace('event: ', ''),
      data: JSON.parse(block.split('\n')[1]!.replace('data: ', '')),
    }));
    expect(blocks.map(b => b.event)).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
    ]);
    expect(blocks[2]!.data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"path":' });
  });

  it('reports every SDK stream part to the lifecycle observer', async () => {
    const observed: string[] = [];
    async function* parts() {
      yield { type: 'start' };
      yield { type: 'text-start', id: 't1' };
      yield { type: 'text-delta', id: 't1', text: 'hi' };
      yield { type: 'finish', finishReason: 'stop' };
    }

    await writeAnthropicStream(
      parts() as any,
      'm',
      () => {},
      undefined,
      { onPart: type => observed.push(type) },
    );

    expect(observed).toEqual(['start', 'text-start', 'text-delta', 'finish']);
  });

  it('propagates an SDK abort without synthesizing a completed response', async () => {
    const abort = new AbortController();
    const reason = new Error('Client disconnected');
    const observed: string[] = [];
    const writes: string[] = [];
    async function* parts() {
      yield { type: 'start' };
      abort.abort(reason);
      yield { type: 'abort', reason: 'abort' };
    }

    await expect(writeAnthropicStream(
      parts() as any,
      'm',
      chunk => writes.push(chunk),
      undefined,
      { abortSignal: abort.signal, onPart: type => observed.push(type) },
    )).rejects.toBe(reason);

    expect(observed).toEqual(['start', 'abort']);
    expect(writes).toEqual([]);
  });

  it('wraps a string stream failure for the HTTP layer', async () => {
    async function* parts() {
      yield { type: 'error', error: 'Something went wrong' };
    }

    await expect(writeAnthropicStream(parts() as any, 'm', () => {})).rejects.toThrow('Something went wrong');
  });

  it('encodes thought_signature into the tool_use id and reports tool_use stop', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_9', toolName: 'Read', providerMetadata: { google: { thoughtSignature: 'SIG9' } } },
      { type: 'tool-input-delta', id: 'call_9', delta: '{"path":"x"}' },
      { type: 'tool-input-end', id: 'call_9' },
      { type: 'tool-call', toolCallId: 'call_9', toolName: 'Read', input: { path: 'x' } },
      { type: 'finish', finishReason: 'tool-calls' },
    ]);
    const start = events.find(e => e.event === 'content_block_start')!;
    expect(start.data.content_block.type).toBe('tool_use');
    expect(start.data.content_block.id).toBe('call_9__ts__U0lHOQ');
    expect(events.find(e => e.event === 'message_delta')!.data.delta.stop_reason).toBe('tool_use');
  });

  // GPT-family models fill optional tool params with filler (`null`, `[]`)
  // instead of omitting them; Claude Code forwards e.g. WebSearch domain lists
  // verbatim into the server-side web_search config, where an empty list is a
  // 400. The adapter must strip that filler from the tool_use blocks it emits.
  const webSearchTools = translateTools([{
    name: 'WebSearch',
    description: 'Search the web',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        allowed_domains: { type: 'array', items: { type: 'string' } },
        blocked_domains: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
  }]);

  function toolInputFromEvents(events: Array<{ event: string; data: any }>): any {
    const start = events.find(e => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use')!;
    const json = events
      .filter(e => e.event === 'content_block_delta' && e.data.index === start.data.index && e.data.delta.type === 'input_json_delta')
      .map(e => e.data.delta.partial_json)
      .join('');
    return JSON.parse(json || '{}');
  }

  it('strips null and empty-array filler for optional params from streamed tool input', async () => {
    const input = { query: 'who won', allowed_domains: ['fifa.com'], blocked_domains: [], max_uses: null };
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'WebSearch' },
      { type: 'tool-input-delta', id: 'call_1', delta: JSON.stringify(input).slice(0, 20) },
      { type: 'tool-input-delta', id: 'call_1', delta: JSON.stringify(input).slice(20) },
      { type: 'tool-input-end', id: 'call_1' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'WebSearch', input },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'who won', allowed_domains: ['fifa.com'] });
  });

  it('strips the same filler from a non-streamed tool call', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'WebSearch', input: { query: 'who won', blocked_domains: [], allowed_domains: null } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'who won' });
  });

  // Unparseable arguments must reach the client as the model's own bytes: it
  // re-parses this text, and anything that parses cleanly gets spread into a
  // character-index map it will act on. A failed parse instead becomes a
  // retryable "could not be parsed as JSON" tool_result.
  it('forwards unparseable streamed arguments as the raw bytes the model sent', async () => {
    const readTools = translateTools([{
      name: 'Read', description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }]);
    const raw = '{"path":';
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'c1', toolName: 'Read' },
      { type: 'tool-input-delta', id: 'c1', delta: raw },
      // the SDK hands the unparsed text back as the input when it cannot parse it
      { type: 'tool-call', toolCallId: 'c1', toolName: 'Read', input: raw },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, readTools);
    const json = events
      .filter(e => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta')
      .map(e => e.data.delta.partial_json).join('');
    expect(json).toBe(raw);
    expect(() => JSON.parse(json)).toThrow();
  });

  it('still sends parseable streamed arguments as sanitized JSON', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'c1', toolName: 'WebSearch' },
      { type: 'tool-input-delta', id: 'c1', delta: '{"query":"q","blocked_domains":[]}' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'WebSearch', input: { query: 'q', blocked_domains: [] } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'q' });
  });

  it.each([
    ['a JSON array', ['a', 'b'], ['a', 'b']],
    ['a bare string', 'just a string', 'just a string'],
    // Claude Code's non-streaming fallback throws on input that is neither a
    // string nor an object, instead of answering with a retryable tool_result.
    ['a number', 42, {}],
    ['a boolean', true, {}],
  ])('sends %s in a shape the client can represent, on the non-streamed path', async (_label, raw, expected) => {
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async () => new Response(JSON.stringify({
        id: 'resp_synthetic', model: 'm',
        output: [{ type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'WebSearch', arguments: JSON.stringify(raw) }],
        usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const params = translateRequest({
      model: 'm', messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'WebSearch', description: 'Search the web',
        input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    }, '@ai-sdk/openai');
    const out = await generateAnthropicResponse(provider.responses('m'), params, 'm');
    const toolUse = out.content.find((c: { type: string }) => c.type === 'tool_use') as { input: unknown } | undefined;
    expect(toolUse?.input).toEqual(expected);
  });

  it('preserves an intentional empty array for a schema-required property', async () => {
    const todoTools = translateTools([{
      name: 'TodoWrite',
      description: 'Update the todo list',
      input_schema: {
        type: 'object',
        properties: { todos: { type: 'array' } },
        required: ['todos'],
      },
    }]);
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'TodoWrite' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{"todos":[]}' },
      { type: 'tool-input-end', id: 'call_1' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'TodoWrite', input: { todos: [] } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, todoTools);
    expect(toolInputFromEvents(events)).toEqual({ todos: [] });
  });

  it('emits the buffered raw tool input when the stream ends without a tool-call part', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'Read' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{"path":' },
      { type: 'tool-input-delta', id: 'call_1', delta: '"x"}' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    expect(toolInputFromEvents(events)).toEqual({ path: 'x' });
    // The block must still be closed after the late flush.
    const start = events.find(e => e.event === 'content_block_start')!;
    expect(events.some(e => e.event === 'content_block_stop' && e.data.index === start.data.index)).toBe(true);
  });

  it('emits thinking block with a signature_delta close (Google SDK)', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', text: 'thinking...' },
      { type: 'reasoning-end', id: 'r1', providerMetadata: { google: { thoughtSignature: 'RSIG' } } },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'done' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    const thinkStart = events.find(e => e.event === 'content_block_start')!;
    expect(thinkStart.data.content_block.type).toBe('thinking');
    const sigDelta = events.find(e => e.event === 'content_block_delta' && e.data.delta.type === 'signature_delta')!;
    expect(sigDelta.data.delta.signature).toBe('RSIG');
  });

  it('emits thinking block with OpenAI reasoningEncryptedContent in signature_delta', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', text: 'thinking...' },
      { type: 'reasoning-end', id: 'r1', providerMetadata: { openai: { reasoningEncryptedContent: 'enc_xyz' } } },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'done' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    const sigDelta = events.find(e => e.event === 'content_block_delta' && e.data.delta.type === 'signature_delta')!;
    expect(sigDelta.data.delta.signature).toBe('enc_xyz');
  });
});

describe('translateRequest openai promptCacheKey', () => {
  const READ_TOOL = { name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } };
  const req = (over: Partial<Parameters<typeof translateRequest>[0]> = {}) => ({
    model: 'gpt-5.5',
    system: 'You are a coding assistant.',
    messages: [{ role: 'user' as const, content: 'hello' }],
    tools: [READ_TOOL],
    ...over,
  });
  const keyOf = (body: Parameters<typeof translateRequest>[0], npm = '@ai-sdk/openai', opts?: Parameters<typeof translateRequest>[2]) =>
    translateRequest(body, npm, opts).providerOptions?.openai?.promptCacheKey as string | undefined;

  it('sets a stable key for the API-key OpenAI path; identical prefix → identical key', () => {
    const a = keyOf(req());
    const b = keyOf(req());
    expect(typeof a).toBe('string');
    expect(a).toBe(b);
  });

  it('changes the key when the top-level system prompt differs (distinct sessions)', () => {
    expect(keyOf(req({ system: 'date: 2026-07-12' }))).not.toBe(keyOf(req({ system: 'date: 2026-07-13' })));
  });

  it('changes the key when the tool set differs', () => {
    const write = { ...READ_TOOL, name: 'Write' };
    expect(keyOf(req({ tools: [READ_TOOL] }))).not.toBe(keyOf(req({ tools: [READ_TOOL, write] })));
  });

  it('keeps the key stable across volatile inline system-reminders (within-session turns)', () => {
    // Inline reminders remain in message order and must not churn the stable
    // system+tools cache partition key.
    const withReminder = (t: string) => req({
      messages: [
        { role: 'system' as const, content: `<system-reminder>current time ${t}</system-reminder>` },
        { role: 'user' as const, content: 'hello' },
      ],
    });
    expect(keyOf(withReminder('10:00:01'))).toBe(keyOf(withReminder('10:05:42')));
  });

  it('sends a session-derived key but omits risky cache options on ChatGPT/Codex OAuth', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const params = translateRequest({
      ...req(),
      model: 'gpt-5.6-sol',
      metadata: { user_id: JSON.stringify({ session_id: sessionId, device_id: 'private' }) },
    }, '@ai-sdk/openai', {
      openAiOAuth: true,
      reasoningMetadata: { upstreamModelId: 'gpt-5.6-sol' },
    });
    expect(params.providerOptions?.openai?.promptCacheKey).toBe(claudeSessionPromptCacheKey(sessionId));
    expect(params.providerOptions?.openai?.promptCacheOptions).toBeUndefined();
  });

  it('uses the body session before the header and falls back safely on malformed metadata', () => {
    const bodySession = '11111111-1111-4111-8111-111111111111';
    const headerSession = '22222222-2222-4222-8222-222222222222';
    expect(extractClaudeSessionId({
      metadata: { user_id: JSON.stringify({ session_id: bodySession }) },
    }, headerSession)).toBe(bodySession);
    expect(extractClaudeSessionId({ metadata: { user_id: '{bad json' } }, headerSession)).toBe(headerSession);
    expect(extractClaudeSessionId({ metadata: { user_id: JSON.stringify({ session_id: 'not-a-uuid' }) } })).toBeUndefined();
  });

  it('keeps a Claude session key stable across system/tool changes', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const options = { openAiOAuth: true, claudeSessionId: sessionId };
    expect(keyOf(req({ system: 'first' }), '@ai-sdk/openai', options))
      .toBe(keyOf(req({ system: 'second', tools: [] }), '@ai-sdk/openai', options));
  });

  it('omits the key for non-OpenAI providers', () => {
    expect(keyOf(req(), '@ai-sdk/xai')).toBeUndefined();
  });
});

describe('translated message ids', () => {
  // Claude Code anchors server-side thread continuation on an assistant message
  // whose id starts with `msg_`: the next request then carries only the messages
  // after it, with `thread:{type:"continue"}`. No translated upstream holds that
  // thread, so a translated reply must never look like an anchor, or the follow-
  // up after a tool call arrives upstream as a bare tool result and is rejected.
  it('streams a message id Claude Code will not anchor a thread on', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Hello' },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } },
    ]);
    const id = events.find(e => e.event === 'message_start')?.data.message.id;
    expect(typeof id).toBe('string');
    expect(id.startsWith('msg_')).toBe(false);
  });

  it('returns a non-streamed message id Claude Code will not anchor a thread on', async () => {
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async () => new Response(JSON.stringify({
        id: 'resp_synthetic',
        model: 'm',
        output: [],
        usage: {
          input_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const params = translateRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'synthetic prompt' }],
    }, '@ai-sdk/openai');
    const message = await generateAnthropicResponse(provider.responses('m'), params, 'm') as { id: string };
    expect(typeof message.id).toBe('string');
    expect(message.id.startsWith('msg_')).toBe(false);
  });

  it('gives each translated message a random id, not a timestamp', async () => {
    const first = await collect([{ type: 'start' }, { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }]);
    const second = await collect([{ type: 'start' }, { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }]);
    const idOf = (r: typeof first) => r.events.find(e => e.event === 'message_start')?.data.message.id;
    expect(idOf(first)).toMatch(/^clodex_[0-9a-f]{32}$/);
    expect(idOf(second)).toMatch(/^clodex_[0-9a-f]{32}$/);
    expect(idOf(first)).not.toBe(idOf(second));
  });
});
