import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveActiveAccount, resolveProvidersForDisplay } from '../src/provider-catalog.js';
import { accountSwitchHint, accountSwitchOutcome } from '../src/providers-command.js';
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import type { RegistryProvider } from '../src/registry/types.js';

// With CLODEX_OAUTH_ACCOUNT=work and the work account on only one ChatGPT sign-in, a launch
// leaves the other out rather than failing. The provider list and account menus must say
// that, not "every launch fails".

const at = '2026-11-30T00:00:00.000Z';
const slot = (provider: string, name: string) => ({
  [name]: { authRef: `keyring:oauth:provider:${provider}:account:${name}`, addedAt: at },
});
function oauth(id: string, templateId: string, accounts: string[], enabled = true): RegistryProvider {
  return {
    id, templateId, name: id === 'chatgpt' ? 'ChatGPT' : 'OpenAI (ChatGPT)', enabled, authType: 'oauth',
    authRef: `keyring:oauth:provider:${id}`, api: { npm: '@ai-sdk/openai' }, addedAt: at,
    authAccounts: Object.assign({}, ...accounts.map(name => slot(id, name))),
  };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-account-display-'));
  vi.stubEnv('CLODEX_HOME', home);
  vi.stubEnv('CLODEX_OAUTH_ACCOUNT', 'work');
  vi.stubEnv('CLODEX_KEY_OPENAI_OAUTH', '');
  vi.stubEnv('CLODEX_KEY_CHATGPT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('resolveActiveAccount', () => {
  const codex = oauth('openai-oauth', 'openai', ['work']);
  const chatgpt = oauth('chatgpt', 'chatgpt', ['personal']);

  it('marks a provider left out when another enabled provider has the account', () => {
    expect(resolveActiveAccount(chatgpt, process.env, [codex, chatgpt]))
      .toMatchObject({ kind: 'broken', name: 'work', fromEnvironment: true, leftOut: true });
    expect(resolveActiveAccount(codex, process.env, [codex, chatgpt])).toMatchObject({ kind: 'slot', name: 'work' });
  });

  it('does not, when no other provider has it, or only a disabled one does', () => {
    expect(resolveActiveAccount(chatgpt, process.env, [chatgpt])).not.toHaveProperty('leftOut');
    expect(resolveActiveAccount(chatgpt, process.env, [{ ...codex, enabled: false }, chatgpt])).not.toHaveProperty('leftOut');
    expect(resolveActiveAccount(chatgpt, process.env)).not.toHaveProperty('leftOut');
  });
});

describe('the provider list', () => {
  it('says a left-out provider is left out, not that every launch fails', async () => {
    withRegistryWriteLockSync(() => saveRegistry({
      ...emptyRegistry(),
      providers: [oauth('openai-oauth', 'openai', ['work']), oauth('chatgpt', 'chatgpt', ['personal'])],
    }));
    const entries = await resolveProvidersForDisplay();
    const chatgptLabel = entries.find(entry => entry.id === 'chatgpt')!.authLabel;
    expect(chatgptLabel).toContain('work (selected via CLODEX_OAUTH_ACCOUNT, MISSING — left out of launches; its models are unavailable)');
    expect(chatgptLabel).not.toContain('every launch fails');
    expect(entries.find(entry => entry.id === 'openai-oauth')!.authLabel).toContain('work (active, from CLODEX_OAUTH_ACCOUNT)');
  });

  it('still says every launch fails when no provider has the account', async () => {
    withRegistryWriteLockSync(() => saveRegistry({
      ...emptyRegistry(),
      providers: [oauth('openai-oauth', 'openai', ['home']), oauth('chatgpt', 'chatgpt', ['personal'])],
    }));
    const label = (await resolveProvidersForDisplay()).find(entry => entry.id === 'chatgpt')!.authLabel;
    expect(label).toContain('MISSING — every launch fails');
  });
});

describe('the account menu', () => {
  const leftOut = { kind: 'broken' as const, name: 'work', fromEnvironment: true, leftOut: true as const };

  it('describes a left-out provider in the hint and after a switch', () => {
    const hint = accountSwitchHint({ activeAuthAccount: undefined }, leftOut);
    expect(hint).toContain('left out of launches');
    expect(hint).not.toContain('every launch fails');
    const outcome = accountSwitchOutcome('ChatGPT', undefined, leftOut);
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('left out of launches while the variable is set');
    expect(outcome.message).not.toContain('every launch fails');
  });

  it('describes it for a disabled provider too', () => {
    const disabled = { ...leftOut, inactiveReason: 'disabled' as const };
    expect(accountSwitchHint({ activeAuthAccount: undefined }, disabled)).toContain('if enabled, this provider is left out of launches');
    expect(accountSwitchOutcome('ChatGPT', undefined, disabled).message).toContain('left out of launches');
  });

  it('keeps the failure wording when nothing else has the account', () => {
    const broken = { kind: 'broken' as const, name: 'work', fromEnvironment: true };
    expect(accountSwitchHint({ activeAuthAccount: undefined }, broken)).toContain('every launch fails');
    expect(accountSwitchOutcome('ChatGPT', undefined, broken).message).toContain('every launch fails');
  });
});
