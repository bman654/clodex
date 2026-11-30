import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshProviderModels } from '../src/registry/refresh-models.js';
import { loadRegistryStrict, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { materializeRegistry, projectProviderCachedModels } from '../src/registry/materialize.js';
import { refreshChatGptSiwcModels, refreshOpenAiOAuthModels } from '../src/registry/openai-oauth-catalog.js';
import { CODEX_RESPONSES_LITE_VERSION } from '../src/constants.js';
import type { RegistryProvider } from '../src/registry/types.js';

vi.mock('../src/launch.js', () => ({ getInstalledClaudeVersion: () => '2.1.999' }));
vi.mock('../src/registry/pricing.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/registry/pricing.js')>(),
  enrichPricingAsync: vi.fn(),
}));

vi.mock('../src/launch.js', async original => ({
  ...await original<typeof import('../src/launch.js')>(),
  getInstalledClaudeVersion: () => '2.1.300',
}));

const SIWC_MODELS = 'https://api.openai.com/v1/models';

// Shaped like the live answer (2026-11-30): the same JSON as the Codex catalog, Lite and
// client-version fields included. A minimum far above clodex's pin would hide a row on
// the Codex sign-in; Sign in with ChatGPT has no such gate.
const ABOVE_PIN = '9.999.0';
const LIVE_ROWS = [
  {
    slug: 'gpt-6-sol', display_name: 'GPT-6 Sol', visibility: 'list', context_window: 272_000, max_context_window: 872_000,
    use_responses_lite: true, prefer_websockets: true, minimal_client_version: ABOVE_PIN,
    available_access_programs: { cyber: ['standard', 'daybreak_blue'], daybreak_availability: 'available' },
  },
  {
    slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', context_window: 500_000,
    use_responses_lite: true, prefer_websockets: true, minimal_client_version: '0.166.0',
    available_access_programs: { cyber: ['standard'], daybreak_availability: 'unavailable_for_model' },
  },
];

function serve(reply: () => Promise<Response>): void {
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (`${url.origin}${url.pathname}` !== SIWC_MODELS) throw new Error(`unexpected fetch ${url.href}`);
    if (new Headers(init?.headers).get('authorization') !== 'Bearer siwc-token') {
      return new Response('{"error":{"message":"bad token"}}', { status: 401 });
    }
    return reply();
  });
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-siwc-catalog-'));
  vi.stubEnv('CLODEX_HOME', home);
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', '');
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function siwcRecord(): RegistryProvider {
  return {
    id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT', enabled: true,
    authRef: 'keyring:oauth:provider:chatgpt', authType: 'oauth',
    api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' },
    addedAt: '2026-11-30T00:00:00.000Z',
  };
}

describe('Sign in with ChatGPT model discovery', () => {
  it('reads the public API catalog once, with no client version, and keeps every row', async () => {
    serve(async () => Response.json({ models: LIVE_ROWS }));
    const result = await refreshChatGptSiwcModels('siwc-token');
    expect(result.source).toBe('live');
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url.href).toBe(SIWC_MODELS);
    expect(url.searchParams.has('client_version')).toBe(false);
    expect(result.models.map(model => model.id)).toEqual(['gpt-6-sol', 'gpt-6.2-sol']);
    expect(result.models[0]).toMatchObject({
      contextWindow: 272_000, maxContextWindow: 872_000, reasoning: true,
      cyberAccessPrograms: ['standard', 'daybreak_blue'],
    });
    expect(result.models.every(model => model.withheldAtClientVersion === undefined)).toBe(true);
  });

  it.each([
    ['401', () => new Response('{}', { status: 401 }), true],
    ['500', () => new Response('{}', { status: 500 }), false],
    ['an empty list', () => Response.json({ data: [] }), false],
  ])('falls back to the seed list on %s, flagging only a rejected credential', async (_label, reply, rejected) => {
    serve(async () => reply());
    const result = await refreshChatGptSiwcModels('siwc-token');
    expect(result.source).toBe('seed');
    expect(result.credentialRejected).toBe(rejected);
    expect(result.models.length).toBeGreaterThan(0);
  });
});

describe('Sign in with ChatGPT catalog through refresh and launch', () => {
  it('stores, projects and materializes every model with no Codex gate and no Lite flag', async () => {
    withRegistryWriteLockSync(() => saveRegistry({ schemaVersion: 1, providers: [siwcRecord()] }));
    serve(async () => Response.json({ models: LIVE_ROWS }));

    const result = await refreshProviderModels('chatgpt', 'siwc-token');
    expect(result).toMatchObject({ ok: true, modelCount: 2 });
    expect(result.reason ?? '').not.toContain('Hidden ChatGPT-plan models');
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce();

    const stored = loadRegistryStrict().providers[0]!;
    // Stored as discovered; the route-facing projection is what drops the Codex fields.
    expect(stored.modelsCache!.models.find(model => model.id === 'gpt-6-sol')).toMatchObject({
      useResponsesLite: true, minimalClientVersion: ABOVE_PIN,
    });
    const projected = projectProviderCachedModels(stored);
    expect(projected.map(model => model.id)).toEqual(['gpt-6-sol', 'gpt-6.2-sol']);
    for (const model of projected) {
      expect(model.useResponsesLite).toBeUndefined();
      expect(model.minimalClientVersion).toBeUndefined();
      expect(model.withheldAtClientVersion).toBeUndefined();
    }

    const [local] = materializeRegistry(loadRegistryStrict(), () => 'siwc-token');
    expect(local).toMatchObject({ id: 'chatgpt', chatGptBackend: 'siwc' });
    expect(local!.models.map(model => model.id)).toEqual(['gpt-6-sol', 'gpt-6.2-sol']);
    expect(local!.models.every(model => model.useResponsesLite === undefined)).toBe(true);
  });

  // Control: the same rows on the Codex sign-in are still gated and still Lite.
  it('still hides the above-pin row and keeps Lite on the Codex sign-in', () => {
    expect(ABOVE_PIN > CODEX_RESPONSES_LITE_VERSION).toBe(true);
    const codex: RegistryProvider = {
      ...siwcRecord(), id: 'openai-oauth', templateId: 'openai', name: 'OpenAI (ChatGPT)',
      modelsCache: {
        fetchedAt: '2026-11-30T00:00:00.000Z',
        models: LIVE_ROWS.map(row => ({
          id: row.slug, name: row.display_name, upstreamModelId: row.slug, modelFormat: 'openai' as const,
          npm: '@ai-sdk/openai', useResponsesLite: true, minimalClientVersion: row.minimal_client_version,
        })),
      },
    };
    const projected = projectProviderCachedModels(codex);
    expect(projected.map(model => model.id)).toEqual(['gpt-6.2-sol']);
    expect(projected[0]!.useResponsesLite).toBe(true);
  });

  it('keeps an existing catalog when discovery fails', async () => {
    const record = siwcRecord();
    record.modelsCache = {
      fetchedAt: '2026-11-29T00:00:00.000Z',
      models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna', upstreamModelId: 'gpt-6-luna', modelFormat: 'openai', npm: '@ai-sdk/openai' }],
    };
    withRegistryWriteLockSync(() => saveRegistry({ schemaVersion: 1, providers: [record] }));
    serve(async () => new Response('{}', { status: 503 }));
    const result = await refreshProviderModels('chatgpt', 'siwc-token');
    expect(result.reason).toContain('kept your existing cached model list');
    expect(loadRegistryStrict().providers[0]!.modelsCache!.models.map(model => model.id)).toEqual(['gpt-6-luna']);
  });
});

describe('rows OpenAI hides from selection', () => {
  // Live (2026-11-30): 13 rows, two of them `visibility: "hide"` internal models.
  const HIDDEN = { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272_000 };
  const UNMARKED = { slug: 'gpt-unmarked', display_name: 'GPT Unmarked', context_window: 272_000 };

  it.each([['models'], ['data']])('drops hidden rows from the Sign in with ChatGPT catalog (%s envelope)', async envelope => {
    const rows = [...LIVE_ROWS, HIDDEN, UNMARKED].map(row => envelope === 'data' ? { ...row, id: row.slug } : row);
    serve(async () => Response.json({ [envelope]: rows }));
    const result = await refreshChatGptSiwcModels('siwc-token');
    expect(result.source).toBe('live');
    expect(result.models.map(model => model.id)).toEqual(['gpt-6-sol', 'gpt-6.2-sol', 'gpt-unmarked']);
  });

  it('falls back to the seed when every row is hidden', async () => {
    serve(async () => Response.json({ models: [HIDDEN] }));
    const result = await refreshChatGptSiwcModels('siwc-token');
    expect(result.source).toBe('seed');
    expect(result.models.map(model => model.id)).not.toContain('codex-auto-review');
  });

  // Control: the Codex sign-in's discovery is unchanged and still keeps the hidden row.
  it('leaves the Codex sign-in catalog unfiltered', async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ models: [LIVE_ROWS[1], HIDDEN] }));
    const result = await refreshOpenAiOAuthModels('codex-token');
    expect(result.source).toBe('live');
    expect(result.models.map(model => model.id)).toContain('codex-auto-review');
  });
});
