import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRegistry } from '../src/registry/types.js';

const registryState = vi.hoisted(() => ({
  current: { schemaVersion: 1, providers: [] } as ProviderRegistry,
  locked: false,
}));
const stored = vi.hoisted(() => new Map<string, string>());

vi.mock('../src/ui.js', () => ({ printOAuthStepsPanel: vi.fn(), printOAuthBrowserPanel: vi.fn() }));
vi.mock('open', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('@clack/prompts', () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() },
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
  select: vi.fn(),
  isCancel: vi.fn(() => false),
}));
vi.mock('../src/oauth/openai.js', () => ({
  runOpenAiDeviceCodeFlow: vi.fn(async () => ({
    tokens: { access_token: 'codex-access', refresh_token: 'codex-refresh', expires_in: 3600 },
    accountId: 'acct-1',
  })),
  runOpenAiBrowserFlow: vi.fn(),
}));
vi.mock('../src/oauth/chatgpt-siwc.js', async original => ({
  ...await original<typeof import('../src/oauth/chatgpt-siwc.js')>(),
  runSiwcBrowserFlow: vi.fn(async (_onUrl: unknown, opts: { savedClientId?: string }) => ({
    tokens: { access_token: 'siwc-access', refresh_token: 'siwc-refresh', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' },
    clientId: opts.savedClientId ?? 'oaiapp_new_registration',
  })),
}));
vi.mock('../src/env.js', async original => {
  const actual = await original<typeof import('../src/env.js')>();
  const { parseStoredOAuthCredential } = await import('../src/oauth/types.js');
  const write = vi.fn(async (authRef: string, json: string) => { stored.set(authRef, json); return true; });
  return {
    ...actual,
    probeProviderCredentialStore: vi.fn(async () => true),
    provisionProviderCredential: write,
    saveProviderCredential: write,
    readStoredProviderOAuthCredential: vi.fn(async (authRef: string) => parseStoredOAuthCredential(stored.get(authRef) ?? null)),
    resolveProviderCredentialWithSource: vi.fn(async () => ({ credential: 'tok' })),
  };
});
vi.mock('../src/registry/io.js', () => ({
  loadRegistry: vi.fn(() => structuredClone(registryState.current)),
  loadRegistryStrict: vi.fn(() => structuredClone(registryState.current)),
  saveRegistry: vi.fn((registry: ProviderRegistry) => {
    if (!registryState.locked) throw new Error('registry write escaped its lock');
    registryState.current = structuredClone(registry);
  }),
}));
vi.mock('../src/registry/credential-cleanup-journal.js', () => ({
  isStoredCredentialRef: vi.fn(() => true),
  loadPendingCredentialDeletes: vi.fn(async () => []),
  queueCredentialDelete: vi.fn(async () => true),
  cancelCredentialDelete: vi.fn(async () => true),
}));
vi.mock('../src/registry/refresh-models.js', () => ({
  refreshProviderModelsWithCredential: vi.fn(async () => ({ id: 'chatgpt', name: 'ChatGPT', ok: true })),
}));
vi.mock('../src/registry/lock.js', () => ({
  withRegistryWriteLock: vi.fn(async <T>(operation: () => Promise<T> | T): Promise<T> => {
    registryState.locked = true;
    try { return await operation(); } finally { registryState.locked = false; }
  }),
  withCredentialMutationLock: vi.fn(async <T>(_ref: string, operation: () => Promise<T> | T) => operation()),
  withProviderMutationLock: vi.fn(async <T>(_slot: string, operation: () => Promise<T> | T) => operation()),
}));

import * as prompts from '@clack/prompts';
import { runOpenAiDeviceCodeFlow } from '../src/oauth/openai.js';
import { runSiwcBrowserFlow } from '../src/oauth/chatgpt-siwc.js';
import { authenticateProvider } from '../src/registry/provider-auth.js';

const deprecationNote = () => vi.mocked(prompts.log.info).mock.calls
  .some(([message]) => String(message).includes('Codex sign-in (clodex providers auth openai) is deprecated'));

beforeEach(() => {
  registryState.current = { schemaVersion: 1, providers: [] };
  stored.clear();
  vi.clearAllMocks();
});

describe('clodex providers auth chatgpt', () => {
  it('registers a first sign-in and stores the issued client id with the credential, not an account id', async () => {
    const result = await authenticateProvider('chatgpt', { method: 'browser' });
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[0]![1]).toEqual({ savedClientId: undefined });
    expect(result.registryProvider).toMatchObject({
      id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT', authType: 'oauth',
      api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' },
    });
    const credential = JSON.parse(stored.get(result.registryProvider.authRef)!);
    expect(credential).toMatchObject({ access: 'siwc-access', refresh: 'siwc-refresh', providerData: { clientId: 'oaiapp_new_registration' } });
    expect(credential).not.toHaveProperty('accountId');
    expect(runOpenAiDeviceCodeFlow).not.toHaveBeenCalled();
    expect(deprecationNote()).toBe(false);
  });

  it('re-authorizes the default sign-in with the client id it registered', async () => {
    await authenticateProvider('chatgpt');
    await authenticateProvider('chatgpt');
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[1]![1]).toEqual({ savedClientId: 'oaiapp_new_registration' });
  });

  it('gives a named slot its own registration, then re-authorizes that one', async () => {
    await authenticateProvider('chatgpt');
    vi.mocked(runSiwcBrowserFlow).mockResolvedValueOnce({
      tokens: { access_token: 'work-access', refresh_token: 'work-refresh', expires_in: 3600 },
      clientId: 'oaiapp_work_registration',
    });
    await authenticateProvider('chatgpt', { account: 'work' });
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[1]![1]).toEqual({ savedClientId: undefined });

    await authenticateProvider('chatgpt', { account: 'work' });
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[2]![1]).toEqual({ savedClientId: 'oaiapp_work_registration' });
    const entry = registryState.current.providers[0]!;
    expect(entry.authAccounts?.work?.authRef).not.toBe(entry.authRef);
  });

  it('refuses the device-code method before any ceremony', async () => {
    await expect(authenticateProvider('chatgpt', { method: 'native' })).rejects.toThrow('no device-code flow');
    expect(runSiwcBrowserFlow).not.toHaveBeenCalled();
    expect(runOpenAiDeviceCodeFlow).not.toHaveBeenCalled();
  });

  it('names chatgpt, not openai, when a named slot has no default sign-in', async () => {
    await expect(authenticateProvider('chatgpt', { account: 'work' }))
      .rejects.toThrow('clodex providers auth chatgpt');
  });

  it('keeps its record and credential apart from a Codex sign-in', async () => {
    await authenticateProvider('openai');
    await authenticateProvider('chatgpt');
    const ids = registryState.current.providers.map(provider => provider.id);
    expect(ids).toEqual(['openai-oauth', 'chatgpt']);
    const [codex, siwc] = registryState.current.providers;
    expect(codex!.authRef).not.toBe(siwc!.authRef);
    expect(JSON.parse(stored.get(codex!.authRef)!)).toMatchObject({ accountId: 'acct-1' });
    expect(JSON.parse(stored.get(codex!.authRef)!)).not.toHaveProperty('providerData');
  });
});

describe('clodex providers auth openai (deprecated)', () => {
  it('still signs in through the Codex flow, with a note recommending chatgpt', async () => {
    await authenticateProvider('openai');
    expect(runOpenAiDeviceCodeFlow).toHaveBeenCalledOnce();
    expect(runSiwcBrowserFlow).not.toHaveBeenCalled();
    expect(deprecationNote()).toBe(true);
    expect(registryState.current.providers[0]).toMatchObject({ id: 'openai-oauth', templateId: 'openai', name: 'OpenAI (ChatGPT)' });
  });
});
