import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { needsFirstRunSetup, runFirstRunWizard } from '../src/first-run.js';
import { promptOAuthMethod, runProvidersAuth } from '../src/providers-command.js';
import * as p from '@clack/prompts';

vi.mock('@clack/prompts', async importOriginal => ({
  ...await importOriginal<typeof import('@clack/prompts')>(),
  select: vi.fn(),
  log: { success: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), message: vi.fn(), step: vi.fn() },
}));
vi.mock('../src/ui.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/ui.js')>(),
  printWelcomePanel: vi.fn(),
}));
vi.mock('../src/providers-command.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/providers-command.js')>(),
  promptOAuthMethod: vi.fn(async () => 'native'),
  runProvidersAuth: vi.fn(async () => 1),
  runProvidersAdd: vi.fn(async () => 1),
}));
import { emptyRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';

describe('needsFirstRunSetup', () => {
  let home: string;
  const prevHome = process.env.CLODEX_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clodex-first-run-'));
    process.env.CLODEX_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.CLODEX_HOME;
    else process.env.CLODEX_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns true when the registry is empty', async () => {
    expect(await needsFirstRunSetup()).toBe(true);
  });

  it('returns false when registry has providers', async () => {
    const registry = emptyRegistry();
    registry.providers.push({
      id: 'openai-oauth',
      templateId: 'openai',
      name: 'OpenAI (ChatGPT)',
      enabled: true,
      authRef: 'keyring:oauth:provider:openai-oauth',
      authType: 'oauth',
      api: { npm: '@ai-sdk/openai' },
      addedAt: new Date().toISOString(),
    });
    withRegistryWriteLockSync(() => saveRegistry(registry));
    expect(await needsFirstRunSetup()).toBe(false);
  });
});

describe('runFirstRunWizard', () => {
  afterEach(() => vi.clearAllMocks());

  it('recommends Sign in with ChatGPT and signs in by browser without a method question', async () => {
    vi.mocked(p.select).mockResolvedValueOnce('chatgpt');
    await runFirstRunWizard();
    const call = vi.mocked(p.select).mock.calls[0]![0] as { initialValue?: string; options: Array<{ value: string; label: string }> };
    expect(call.initialValue).toBe('chatgpt');
    expect(call.options.map(option => option.value)).toEqual(['chatgpt', 'oauth', 'apikey']);
    expect(call.options[1]!.label).toContain('deprecated');
    expect(runProvidersAuth).toHaveBeenCalledWith('chatgpt', 'browser');
    expect(promptOAuthMethod).not.toHaveBeenCalled();
  });

  it('still offers the Codex sign-in with its method question', async () => {
    vi.mocked(p.select).mockResolvedValueOnce('oauth');
    await runFirstRunWizard();
    expect(promptOAuthMethod).toHaveBeenCalledOnce();
    expect(runProvidersAuth).toHaveBeenCalledWith('openai', 'native');
  });
});
