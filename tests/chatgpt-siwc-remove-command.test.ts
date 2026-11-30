import { beforeEach, describe, expect, it, vi } from 'vitest';

// What `clodex providers remove chatgpt` tells the user about the remote sign-out. The
// removal itself is covered in chatgpt-siwc-revocation.test.ts; this is its wording.

const log = vi.hoisted(() => ({
  step: vi.fn(), info: vi.fn(), warn: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
const removal = vi.hoisted(() => ({ outcome: undefined as 'confirmed' | 'unconfirmed' | 'none' | undefined }));

vi.mock('@clack/prompts', async original => ({
  ...await original<typeof import('@clack/prompts')>(),
  log,
}));
vi.mock('../src/registry/io.js', async original => ({
  ...await original<typeof import('../src/registry/io.js')>(),
  loadRegistry: vi.fn(() => ({
    schemaVersion: 1,
    providers: [{ id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT', enabled: true, authType: 'oauth', authRef: 'keyring:oauth:provider:chatgpt', api: { npm: '@ai-sdk/openai' }, addedAt: 'now' }],
  })),
}));
vi.mock('../src/registry/crud.js', async original => ({
  ...await original<typeof import('../src/registry/crud.js')>(),
  removeProviderFromRegistry: vi.fn(async (_id: string, opts?: { onSigningOut?: () => void }) => {
    if (removal.outcome !== 'none') opts?.onSigningOut?.();
    log.info('revoking');
    return { removed: true, name: 'ChatGPT', remoteSignOut: removal.outcome };
  }),
}));

import { runProvidersRemove } from '../src/providers-command.js';

const said = () => [
  ...log.step.mock.calls.map(([message]) => `step:${String(message)}`),
  ...log.info.mock.calls.map(([message]) => `info:${String(message)}`),
  ...log.warn.mock.calls.map(([message]) => `warn:${String(message)}`),
];

beforeEach(() => vi.clearAllMocks());

describe('providers remove chatgpt', () => {
  it('says it is signing out before the revocation starts, then confirms it', async () => {
    removal.outcome = 'confirmed';
    await expect(runProvidersRemove('chatgpt')).resolves.toBe(0);
    const lines = said();
    expect(lines.indexOf('step:Signing clodex out of ChatGPT…')).toBe(0);
    expect(lines).toContain('info:Signed clodex out of ChatGPT.');
  });

  it('tells the user how to disconnect clodex when the sign-out is unconfirmed', async () => {
    removal.outcome = 'unconfirmed';
    await runProvidersRemove('chatgpt');
    expect(said().some(line => line.startsWith('warn:ChatGPT did not confirm the sign-out'))).toBe(true);
  });

  it('claims neither a sign-out nor a failure when there was nothing to sign out', async () => {
    removal.outcome = 'none';
    await runProvidersRemove('chatgpt');
    expect(said().filter(line => /sign(ed|ing)? ?(clodex )?out|sign-out/i.test(line))).toEqual([]);
  });
});
