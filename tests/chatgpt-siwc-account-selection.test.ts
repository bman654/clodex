import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRegistry, RegistryProvider } from '../src/registry/types.js';

// CLODEX_OAUTH_ACCOUNT is one process-wide name, and both ChatGPT sign-ins can hold
// named slots. Selecting a slot only one of them has must not take the other down with it.

const state = vi.hoisted(() => ({
  registry: { schemaVersion: 1, providers: [] } as ProviderRegistry,
}));
const credential = vi.hoisted(() => ({ resolve: vi.fn() }));

vi.mock('../src/env.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/env.js')>(),
  resolveProviderCredentialWithSource: credential.resolve,
  resolveProviderOAuthAccountId: vi.fn(async () => undefined),
  resolveProviderOAuthProviderData: vi.fn(async () => undefined),
}));
vi.mock('../src/registry/io.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/registry/io.js')>(),
  loadRegistry: vi.fn(() => structuredClone(state.registry)),
}));

import { loadRegistryProviders, loadRegistryProvidersSync } from '../src/registry/load.js';
import { fetchProviderCatalog, selectionWarningAlreadyPrinted } from '../src/provider-catalog.js';

const at = '2026-11-30T00:00:00.000Z';
const models = {
  fetchedAt: at,
  models: [{ id: 'gpt-6-sol', name: 'GPT-6 Sol', upstreamModelId: 'gpt-6-sol', modelFormat: 'openai' as const, npm: '@ai-sdk/openai' }],
};
const slot = (provider: string, name: string) => ({
  [name]: { authRef: `keyring:oauth:provider:${provider}:account:${name}::credential::v1:${name}`, addedAt: at, modelsCache: models },
});
const codex = (authAccounts?: RegistryProvider['authAccounts']): RegistryProvider => ({
  id: 'openai-oauth', templateId: 'openai', name: 'OpenAI (ChatGPT)', enabled: true,
  authRef: 'keyring:oauth:provider:openai-oauth::credential::v1:default', authType: 'oauth',
  api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' }, addedAt: at, modelsCache: models,
  ...(authAccounts ? { authAccounts } : {}),
});
const chatgpt = (authAccounts?: RegistryProvider['authAccounts']): RegistryProvider => ({
  id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT', enabled: true,
  authRef: 'keyring:oauth:provider:chatgpt::credential::v1:default', authType: 'oauth',
  api: { npm: '@ai-sdk/openai', url: 'https://api.openai.com/v1' }, addedAt: at, modelsCache: models,
  ...(authAccounts ? { authAccounts } : {}),
});

beforeEach(() => {
  credential.resolve.mockReset().mockImplementation(async (_id: string, authRef: string) => ({ credential: `tok:${authRef}` }));
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', 'work');
});
afterEach(() => vi.unstubAllEnvs());

describe('CLODEX_OAUTH_ACCOUNT across both ChatGPT sign-ins', () => {
  it('leaves out a provider without the slot, with one warning naming it and the account', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'work')), chatgpt(slot('chatgpt', 'personal'))] };
    const warnings: string[] = [];
    const loaded = await loadRegistryProviders(undefined, { warn: message => warnings.push(message) });

    expect(loaded.map(provider => provider.id)).toEqual(['openai-oauth']);
    expect(loaded[0]!.authRef).toContain(':account:work');
    expect([...loaded.blockedProviders.keys()]).toEqual(['chatgpt']);
    const chatgptWarnings = warnings.filter(message => message.includes('"chatgpt"'));
    expect(chatgptWarnings).toHaveLength(1);
    expect(chatgptWarnings[0]).toContain('CLODEX_OAUTH_ACCOUNT=work');
    expect(chatgptWarnings[0]).toContain('clodex providers auth chatgpt --account work');
    // Left out means never run as another identity: no credential of it is read.
    expect(credential.resolve.mock.calls.map(([id]) => id)).toEqual(['openai-oauth']);
  });

  it('works the same way round: the Codex sign-in lacks the slot the chatgpt one has', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'personal')), chatgpt(slot('chatgpt', 'work'))] };
    const loaded = await loadRegistryProviders(undefined, { warn: () => {} });
    expect(loaded.map(provider => provider.id)).toEqual(['chatgpt']);
    expect([...loaded.blockedProviders.keys()]).toEqual(['openai-oauth']);
  });

  it('keeps a provider with no named slots, on its default identity', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'work')), chatgpt()] };
    const loaded = await loadRegistryProviders(undefined, { warn: () => {} });
    expect(loaded.map(provider => provider.id).sort()).toEqual(['chatgpt', 'openai-oauth']);
    expect(loaded.blockedProviders.size).toBe(0);
  });

  it('still refuses the launch when no provider has the slot', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'home')), chatgpt(slot('chatgpt', 'personal'))] };
    await expect(loadRegistryProviders(undefined, { warn: () => {} })).rejects.toThrow(/"work"/);
    expect(() => loadRegistryProvidersSync(() => 'k')).toThrow(/"work"/);
    expect(credential.resolve).not.toHaveBeenCalled();
  });

  // A disabled provider is not in the launch, so its slot cannot make the selection valid.
  it('does not count a disabled provider\'s account as satisfying the selection', async () => {
    state.registry = {
      schemaVersion: 1,
      providers: [{ ...codex(slot('openai-oauth', 'work')), enabled: false }, chatgpt(slot('chatgpt', 'personal'))],
    };
    await expect(loadRegistryProviders(undefined, { warn: () => {} })).rejects.toThrow(/"work"/);
  });

  it('ignores the variable when no provider has named accounts at all', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(), chatgpt()] };
    const warnings: string[] = [];
    const loaded = await loadRegistryProviders(undefined, { warn: message => warnings.push(message) });
    expect(loaded.map(provider => provider.id).sort()).toEqual(['chatgpt', 'openai-oauth']);
    expect(loaded.every(provider => !provider.authRef.includes(':account:'))).toBe(true);
    expect(loaded.blockedProviders.size).toBe(0);
    expect(warnings.filter(message => message.includes('ignored'))).toHaveLength(2);
  });

  it('applies the same scoping on the synchronous load', () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'work')), chatgpt(slot('chatgpt', 'personal'))] };
    expect(loadRegistryProvidersSync(() => 'k').map(provider => provider.id)).toEqual(['openai-oauth']);
  });
});

describe('the exclusion warning', () => {
  it('is printed once per process, however often a launch loads the catalog', async () => {
    state.registry = { schemaVersion: 1, providers: [codex(slot('openai-oauth', 'work')), chatgpt(slot('chatgpt', 'personal'))] };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fetchProviderCatalog({ agent: 'server' });
      await fetchProviderCatalog({ agent: 'server' });
      const printed = warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes('"chatgpt"'));
      expect(printed).toHaveLength(1);
      // …and a launch that names the left-out provider can point back to it.
      expect(selectionWarningAlreadyPrinted(printed[0]!)).toBe(true);
      expect(selectionWarningAlreadyPrinted('something else')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
