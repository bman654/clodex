import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRegistry, RegistryProvider } from '../src/registry/types.js';

const registryState = vi.hoisted(() => ({
  current: { schemaVersion: 1, providers: [] } as ProviderRegistry,
  locked: false,
  providerLocked: false,
}));
const stored = vi.hoisted(() => new Map<string, string>());
const pending = vi.hoisted(() => new Set<string>());

vi.mock('../src/env.js', async original => {
  const actual = await original<typeof import('../src/env.js')>();
  const { parseStoredOAuthCredential } = await import('../src/oauth/types.js');
  return {
    ...actual,
    deleteProviderCredential: vi.fn(async (authRef: string) => stored.delete(authRef)),
    readStoredProviderOAuthCredential: vi.fn(async (authRef: string) => parseStoredOAuthCredential(stored.get(authRef) ?? null)),
  };
});
vi.mock('../src/oauth/chatgpt-siwc.js', async original => ({
  ...await original<typeof import('../src/oauth/chatgpt-siwc.js')>(),
  revokeSiwcRefreshToken: vi.fn(async () => true),
}));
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
  loadPendingCredentialDeletes: vi.fn(async () => [...pending]),
  queueCredentialDelete: vi.fn(async (authRef: string) => { pending.add(authRef); return true; }),
  cancelCredentialDelete: vi.fn(async (authRef: string) => pending.delete(authRef)),
}));
vi.mock('../src/registry/lock.js', () => ({
  withRegistryWriteLock: vi.fn(async <T>(operation: () => Promise<T> | T): Promise<T> => {
    registryState.locked = true;
    try { return await operation(); } finally { registryState.locked = false; }
  }),
  withRegistryWriteLockSync: vi.fn(<T>(operation: () => T): T => operation()),
  withCredentialMutationLock: vi.fn(async <T>(_ref: string, operation: () => Promise<T> | T) => operation()),
  withProviderMutationLock: vi.fn(async <T>(_slot: string, operation: () => Promise<T> | T): Promise<T> => {
    registryState.providerLocked = true;
    try { return await operation(); } finally { registryState.providerLocked = false; }
  }),
}));

import { revokeSiwcRefreshToken } from '../src/oauth/chatgpt-siwc.js';
import { removeProviderFromRegistry } from '../src/registry/crud.js';

function credential(refresh: string, clientId?: string): string {
  return JSON.stringify({
    type: 'oauth', access: 'a', refresh, expires: Date.now() + 3_600_000,
    ...(clientId ? { providerData: { clientId } } : {}),
  });
}

function provider(id: string, templateId: string, slots = false): RegistryProvider {
  return {
    id, templateId, name: id, enabled: true, authType: 'oauth',
    authRef: `keyring:oauth:provider:${id}`,
    ...(slots ? { authAccounts: { work: { authRef: `keyring:oauth:provider:${id}:account:work`, addedAt: 'now' } } } : {}),
    api: { npm: '@ai-sdk/openai' }, addedAt: 'now',
  };
}

beforeEach(() => {
  registryState.current = { schemaVersion: 1, providers: [] };
  stored.clear();
  pending.clear();
  vi.clearAllMocks();
  // clearAllMocks keeps implementations: a test's refused revocation must not leak into the next.
  vi.mocked(revokeSiwcRefreshToken).mockReset().mockResolvedValue(true);
});

describe('removing a Sign in with ChatGPT provider', () => {
  it('revokes every sign-in it held, after removing it, as each sign-in\'s own client', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt', true));
    stored.set('keyring:oauth:provider:chatgpt', credential('r-default', 'oaiapp_default'));
    stored.set('keyring:oauth:provider:chatgpt:account:work', credential('r-work', 'oaiapp_work'));
    vi.mocked(revokeSiwcRefreshToken).mockImplementation(async () => {
      // Removal is committed first; revocation can only follow it.
      expect(registryState.current.providers).toHaveLength(0);
      return true;
    });

    const result = await removeProviderFromRegistry('chatgpt');

    expect(result).toMatchObject({ removed: true, remoteSignOut: 'confirmed' });
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls.sort()).toEqual([
      ['r-default', 'oaiapp_default'],
      ['r-work', 'oaiapp_work'],
    ]);
    expect(stored.size).toBe(0);
  });

  it.each([
    ['a refused revocation', () => vi.mocked(revokeSiwcRefreshToken).mockResolvedValue(false), true],
    ['an unreadable credential', () => undefined, false],
  ])('still removes the provider, reporting the sign-out unconfirmed, on %s', async (_label, stage, readable) => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt'));
    if (readable) stored.set('keyring:oauth:provider:chatgpt', credential('r1', 'oaiapp_1'));
    stage();
    const result = await removeProviderFromRegistry('chatgpt');
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'unconfirmed' });
    expect(registryState.current.providers).toHaveLength(0);
  });

  it('never revokes for the Codex sign-in or any other provider', async () => {
    registryState.current.providers.push(provider('openai-oauth', 'openai'));
    stored.set('keyring:oauth:provider:openai-oauth', credential('r1', 'oaiapp_1'));
    const result = await removeProviderFromRegistry('openai-oauth');
    expect(result.removed).toBe(true);
    expect(result).not.toHaveProperty('remoteSignOut');
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
  });

  it('does not revoke when the credential is deliberately kept', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt'));
    stored.set('keyring:oauth:provider:chatgpt', credential('r1', 'oaiapp_1'));
    await removeProviderFromRegistry('chatgpt', { deleteCredential: false });
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
  });
});

describe('what a removal reports about the remote sign-out', () => {
  it('reports unconfirmed when one of two sign-ins could not be read, still revoking the other', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt', true));
    stored.set('keyring:oauth:provider:chatgpt', credential('r-default', 'oaiapp_default'));
    const result = await removeProviderFromRegistry('chatgpt');
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls).toEqual([['r-default', 'oaiapp_default']]);
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'unconfirmed' });
  });

  it('reports unconfirmed when OpenAI confirms only one of two sign-outs', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt', true));
    stored.set('keyring:oauth:provider:chatgpt', credential('r-default', 'oaiapp_default'));
    stored.set('keyring:oauth:provider:chatgpt:account:work', credential('r-work', 'oaiapp_work'));
    vi.mocked(revokeSiwcRefreshToken).mockImplementation(async refreshToken => refreshToken === 'r-default');
    const result = await removeProviderFromRegistry('chatgpt');
    expect(vi.mocked(revokeSiwcRefreshToken)).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'unconfirmed' });
  });

  it('reports unconfirmed when a sign-in has no issued client id to revoke as', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt', true));
    stored.set('keyring:oauth:provider:chatgpt', credential('r-default', 'oaiapp_default'));
    stored.set('keyring:oauth:provider:chatgpt:account:work', credential('r-work'));
    const result = await removeProviderFromRegistry('chatgpt');
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls).toEqual([['r-default', 'oaiapp_default']]);
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'unconfirmed' });
  });

  it('reports unconfirmed when reading a credential throws', async () => {
    const { readStoredProviderOAuthCredential } = await import('../src/env.js');
    registryState.current.providers.push(provider('chatgpt', 'chatgpt'));
    vi.mocked(readStoredProviderOAuthCredential).mockRejectedValueOnce(new Error('keychain locked'));
    const result = await removeProviderFromRegistry('chatgpt');
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'unconfirmed' });
  });

  it('reports nothing to sign out, and says nothing, when no sign-in holds a refresh token', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt'));
    stored.set('keyring:oauth:provider:chatgpt', credential('', 'oaiapp_1'));
    const onSigningOut = vi.fn();
    const result = await removeProviderFromRegistry('chatgpt', { onSigningOut });
    expect(result).toMatchObject({ removed: true, remoteSignOut: 'none' });
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
    expect(onSigningOut).not.toHaveBeenCalled();
  });

  it('announces the sign-out once before it starts, and revokes with the provider lock released', async () => {
    registryState.current.providers.push(provider('chatgpt', 'chatgpt', true));
    stored.set('keyring:oauth:provider:chatgpt', credential('r-default', 'oaiapp_default'));
    stored.set('keyring:oauth:provider:chatgpt:account:work', credential('r-work', 'oaiapp_work'));
    const order: string[] = [];
    const onSigningOut = vi.fn(() => { order.push('announce'); });
    vi.mocked(revokeSiwcRefreshToken).mockImplementation(async () => {
      order.push(registryState.providerLocked ? 'revoke-locked' : 'revoke');
      return true;
    });
    const result = await removeProviderFromRegistry('chatgpt', { onSigningOut });
    expect(order).toEqual(['announce', 'revoke', 'revoke']);
    expect(result.remoteSignOut).toBe('confirmed');
  });
});
