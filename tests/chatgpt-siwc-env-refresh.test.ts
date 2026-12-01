import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real refresh module runs; only the credential store and the network are fake.
const store = vi.hoisted(() => new Map<string, string>());
vi.mock('../src/credential-helper.js', () => ({
  credentialAccountBase: (account: string) => account,
  deleteCredentialHelperAccount: vi.fn(),
  isCredentialAccountInstance: vi.fn(() => false),
  readCredentialHelperAccount: vi.fn(async (account: string) => store.get(account) ?? null),
  writeCredentialHelperAccount: vi.fn(async (account: string, value: string) => { store.set(account, value); }),
}));
vi.mock('../src/registry/lock.js', () => ({
  withCredentialMutationLock: vi.fn(async (_authRef: string, operation: () => Promise<unknown>) => operation()),
}));

import { readStoredProviderOAuthCredential, resolveProviderCredential } from '../src/env.js';

const HELPER = 'c'.repeat(64);
const originalFetch = global.fetch;

function stale(providerData?: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: Date.now() - 1,
    ...(providerData ? { providerData } : {}),
  });
}

beforeEach(() => {
  store.clear();
  global.fetch = vi.fn(async () => new Response(JSON.stringify({
    access_token: 'new-access', refresh_token: 'rotated-refresh', expires_in: 3600,
  }), { status: 200 }));
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe('refresh of a stored Sign in with ChatGPT credential', () => {
  it.each([
    ['the default sign-in', 'oauth:provider:chatgpt'],
    ['a named slot', 'oauth:provider:chatgpt:account:work'],
  ])('refreshes %s against the SIWC endpoint as its issued client and persists the rotation', async (_label, account) => {
    store.set(account, stale({ clientId: 'oaiapp_slot' }));
    const authRef = `helper:v1:${HELPER}:${account}`;

    await expect(resolveProviderCredential('chatgpt', authRef)).resolves.toBe('new-access');

    const [url, init] = vi.mocked(global.fetch).mock.calls[0]!;
    expect(url).toBe('https://auth.openai.com/api/accounts/oauth/token');
    const body = new URLSearchParams(String((init as RequestInit).body));
    expect(body.get('client_id')).toBe('oaiapp_slot');
    expect(body.get('refresh_token')).toBe('old-refresh');
    expect(body.has('scope')).toBe(false);
    const saved = await readStoredProviderOAuthCredential(authRef);
    expect(saved).toMatchObject({ access: 'new-access', refresh: 'rotated-refresh', providerData: { clientId: 'oaiapp_slot' } });
  });

  it('keeps the Codex sign-in on the Codex endpoint', async () => {
    const account = 'oauth:provider:openai-oauth';
    store.set(account, stale());
    await resolveProviderCredential('openai-oauth', `helper:v1:${HELPER}:${account}`);
    expect(vi.mocked(global.fetch).mock.calls[0]![0]).toBe('https://auth.openai.com/oauth/token');
  });
});

// A helper id of its own: the earlier refreshes left these accounts' tokens cached.
const FRESH_HELPER = 'd'.repeat(64);

describe('a refused refresh names the sign-in to repeat', () => {
  it.each([
    ['the default sign-in', 'oauth:provider:chatgpt', 'run clodex providers auth chatgpt'],
    ['a named slot', 'oauth:provider:chatgpt:account:work', 'run clodex providers auth chatgpt --account work'],
  ])('points %s at its own sign-in command', async (_label, account, hint) => {
    store.set(account, stale({ clientId: 'oaiapp_slot' }));
    vi.mocked(global.fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
    const error = await resolveProviderCredential('chatgpt', `helper:v1:${FRESH_HELPER}:${account}`).catch(err => err as Error);
    // A suffix check, not a regex: the hint must END the message, so the default
    // sign-in's hint is not satisfied by a message that goes on to name a slot.
    expect(error.message.endsWith(hint), error.message).toBe(true);
    // A refresh refusal is fixed by signing in again, not by registering anew.
    expect(error.message).not.toContain('--new-registration');
  });

  it('names the slot when its credential has no issued client id to refresh as', async () => {
    const account = 'oauth:provider:chatgpt:account:work';
    store.set(account, stale());
    const error = await resolveProviderCredential('chatgpt', `helper:v1:${FRESH_HELPER}:${account}`).catch(err => err as Error);
    expect(error.message).toContain('run clodex providers auth chatgpt --account work');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
