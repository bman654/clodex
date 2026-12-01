import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRegistry } from '../src/registry/types.js';

const registryState = vi.hoisted(() => ({
  current: { schemaVersion: 1, providers: [] } as ProviderRegistry,
  locked: false,
}));
const stored = vi.hoisted(() => new Map<string, string>());
const providerLocks = vi.hoisted(() => new Map<string, Promise<void>>());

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
  revokeSiwcRefreshToken: vi.fn(async () => true),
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
  // Serialized per provider, like the real lock, so overlapping sign-ins queue.
  withProviderMutationLock: vi.fn(async <T>(slot: string, operation: () => Promise<T> | T): Promise<T> => {
    const previous = providerLocks.get(slot) ?? Promise.resolve();
    let release!: () => void;
    providerLocks.set(slot, previous.then(() => new Promise<void>(resolve => { release = resolve; })));
    await previous;
    try { return await operation(); } finally { release(); }
  }),
}));

import * as prompts from '@clack/prompts';
import { runOpenAiDeviceCodeFlow } from '../src/oauth/openai.js';
import { revokeSiwcRefreshToken, runSiwcBrowserFlow } from '../src/oauth/chatgpt-siwc.js';
import { authenticateProvider, providerAuthHelpText } from '../src/registry/provider-auth.js';
import { printOAuthBrowserPanel } from '../src/ui.js';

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
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[1]![1]).toEqual({ savedClientId: undefined, account: 'work' });

    await authenticateProvider('chatgpt', { account: 'work' });
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[2]![1]).toEqual({ savedClientId: 'oaiapp_work_registration', account: 'work' });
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

describe('sign-in guidance', () => {
  const infoLines = () => vi.mocked(prompts.log.info).mock.calls.map(([message]) => String(message));

  it('asks the user to approve clodex, not ChatGPT, in the sign-in panel', async () => {
    await authenticateProvider('chatgpt');
    expect(vi.mocked(printOAuthBrowserPanel).mock.calls[0]![2]).toBe('Approve clodex in ChatGPT');
  });

  it('tells a remote user to forward the port the redirect actually uses', async () => {
    vi.mocked(runSiwcBrowserFlow).mockImplementationOnce(async (onUrl, opts) => {
      onUrl({ url: `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:50123/auth/callback')}` });
      return { tokens: { access_token: 'a', refresh_token: 'r', expires_in: 3600 }, clientId: opts?.savedClientId ?? 'oaiapp_new' };
    });
    await authenticateProvider('chatgpt');
    const hint = infoLines().find(line => line.includes('ssh -L'));
    expect(hint).toContain('ssh -L 50123:127.0.0.1:50123 <host>');
    expect(hint).toContain('on this machine');
  });

  it('says where the browser must run when the device-code method is asked for', async () => {
    await expect(authenticateProvider('chatgpt', { method: 'native' }))
      .rejects.toThrow('ssh -L 1455:127.0.0.1:1455 <host>');
  });

  it('documents remote sign-in and --new-registration in the auth help', () => {
    const help = providerAuthHelpText();
    expect(help).toContain('ssh -L 1455:127.0.0.1:1455 <host>');
    expect(help).toContain('clodex providers auth chatgpt [--account work] --new-registration');
    expect(help).toContain('appear twice');
    expect(help.replace(/\s+/g, ' ')).toContain(
      'While it is disabled, model requests are refused with a usage-limit message; signing in and token refresh still work.',
    );
  });
});

describe('--new-registration', () => {
  const registration = (clientId: string, refresh: string) => ({
    tokens: { access_token: `${clientId}-access`, refresh_token: refresh, expires_in: 3600, scope: 'chatgpt.tokens.use.direct' },
    clientId,
  });
  const retiredNote = () => vi.mocked(prompts.log.info).mock.calls
    .filter(([message]) => String(message).includes('earlier clodex entry stays listed'));

  it('registers anew, then signs the replaced registration out and says where it stays listed', async () => {
    vi.mocked(runSiwcBrowserFlow)
      .mockResolvedValueOnce(registration('oaiapp_OLD', 'R-old'))
      .mockResolvedValueOnce(registration('oaiapp_NEW', 'R-new'));
    await authenticateProvider('chatgpt');
    // Recorded, not asserted, inside the mock: the production call swallows a throw there.
    let heldWhenRevoked: string | undefined;
    vi.mocked(revokeSiwcRefreshToken).mockImplementationOnce(async () => {
      const entry = registryState.current.providers[0]!;
      heldWhenRevoked = JSON.parse(stored.get(entry.authRef)!).refresh;
      return true;
    });
    await authenticateProvider('chatgpt', { newRegistration: true });
    // After the save: the slot already holds the new sign-in when the old one is revoked.
    expect(heldWhenRevoked).toBe('R-new');

    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[1]![1]).toEqual({ savedClientId: undefined, heldClientId: 'oaiapp_OLD' });
    const entry = registryState.current.providers[0]!;
    expect(JSON.parse(stored.get(entry.authRef)!).providerData).toEqual({ clientId: 'oaiapp_NEW' });
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls).toEqual([['R-old', 'oaiapp_OLD']]);
    expect(retiredNote()).toHaveLength(1);
  });

  it('does the same for a named slot, leaving the default sign-in alone', async () => {
    vi.mocked(runSiwcBrowserFlow)
      .mockResolvedValueOnce(registration('oaiapp_DEFAULT', 'R-default'))
      .mockResolvedValueOnce(registration('oaiapp_WORK_OLD', 'R-work-old'))
      .mockResolvedValueOnce(registration('oaiapp_WORK_NEW', 'R-work-new'));
    await authenticateProvider('chatgpt');
    await authenticateProvider('chatgpt', { account: 'work' });
    await authenticateProvider('chatgpt', { account: 'work', newRegistration: true });
    expect(vi.mocked(runSiwcBrowserFlow).mock.calls[2]![1]).toEqual({ savedClientId: undefined, account: 'work', heldClientId: 'oaiapp_WORK_OLD' });
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls).toEqual([['R-work-old', 'oaiapp_WORK_OLD']]);
  });

  // Two --new-registration runs overlapping on one slot: each must retire the sign-in its own
  // save displaced. Captured before the browser step, both would revoke the original twice
  // and the intermediate registration would stay live.
  it('retires the sign-in each overlapping run actually displaced', async () => {
    vi.mocked(runSiwcBrowserFlow).mockResolvedValueOnce(registration('oaiapp_A', 'R-A'));
    await authenticateProvider('chatgpt');
    let finishFirst!: () => void;
    vi.mocked(runSiwcBrowserFlow)
      .mockImplementationOnce(() => new Promise(resolve => {
        finishFirst = () => resolve(registration('oaiapp_B', 'R-B'));
      }))
      .mockResolvedValueOnce(registration('oaiapp_C', 'R-C'));
    const first = authenticateProvider('chatgpt', { newRegistration: true });
    await vi.waitFor(() => expect(finishFirst).toBeDefined());
    // The second run finishes its browser step and saves C while the first is still waiting.
    await authenticateProvider('chatgpt', { newRegistration: true });
    finishFirst();
    await first;

    const entry = registryState.current.providers[0]!;
    expect(JSON.parse(stored.get(entry.authRef)!).refresh).toBe('R-B');
    expect(vi.mocked(revokeSiwcRefreshToken).mock.calls).toEqual([
      ['R-A', 'oaiapp_A'],
      ['R-C', 'oaiapp_C'],
    ]);
  });

  it('revokes nothing when OpenAI hands back the same registration', async () => {
    vi.mocked(runSiwcBrowserFlow)
      .mockResolvedValueOnce(registration('oaiapp_SAME', 'R-1'))
      .mockResolvedValueOnce(registration('oaiapp_SAME', 'R-2'));
    await authenticateProvider('chatgpt');
    await authenticateProvider('chatgpt', { newRegistration: true });
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
    expect(retiredNote()).toHaveLength(0);
  });

  // A revoked token is dead at once (measured live), so revoking before a save that then
  // fails would leave the slot with neither sign-in.
  it('revokes nothing when saving the new sign-in fails', async () => {
    // One fake backs both store writes.
    const { saveProviderCredential } = await import('../src/env.js');
    vi.mocked(runSiwcBrowserFlow)
      .mockResolvedValueOnce(registration('oaiapp_OLD', 'R-old'))
      .mockResolvedValueOnce(registration('oaiapp_NEW', 'R-new'));
    await authenticateProvider('chatgpt');
    vi.mocked(saveProviderCredential).mockResolvedValueOnce(false);
    await expect(authenticateProvider('chatgpt', { newRegistration: true })).rejects.toThrow('Could not save OAuth tokens');
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
    expect(retiredNote()).toHaveLength(0);
    const entry = registryState.current.providers[0]!;
    expect(JSON.parse(stored.get(entry.authRef)!).refresh).toBe('R-old');
  });

  it('revokes nothing on an ordinary re-authorization', async () => {
    await authenticateProvider('chatgpt');
    await authenticateProvider('chatgpt');
    expect(revokeSiwcRefreshToken).not.toHaveBeenCalled();
  });

  it('still succeeds when the old registration cannot be signed out', async () => {
    vi.mocked(runSiwcBrowserFlow)
      .mockResolvedValueOnce(registration('oaiapp_OLD', 'R-old'))
      .mockResolvedValueOnce(registration('oaiapp_NEW', 'R-new'));
    vi.mocked(revokeSiwcRefreshToken).mockRejectedValueOnce(new Error('network down'));
    await authenticateProvider('chatgpt');
    await expect(authenticateProvider('chatgpt', { newRegistration: true })).resolves.toBeDefined();
    expect(retiredNote()).toHaveLength(1);
  });

  it('is refused for any provider other than chatgpt, before any sign-in', async () => {
    await expect(authenticateProvider('openai', { newRegistration: true }))
      .rejects.toThrow('--new-registration applies only to clodex providers auth chatgpt');
    expect(runOpenAiDeviceCodeFlow).not.toHaveBeenCalled();
  });
});
