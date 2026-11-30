import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPreferences, savePreferences } from '../src/config.js';
import { emptyRegistry, loadRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { resetContextStops } from '../src/context-modes.js';
import { main, runModelsCommand } from '../src/cli.js';
import type { ProviderRegistry } from '../src/registry/types.js';

/**
 * These drive the real command against an isolated CLODEX_HOME rather than
 * asserting the flags appear in help text. A help-text pin proves a flag is
 * documented; it cannot notice the feature behind it being deleted.
 */

let tempHome: string;

function seedRegistry(): void {
  const registry = emptyRegistry();
  registry.providers.push({
    id: 'openai-oauth',
    templateId: 'openai',
    name: 'OpenAI (ChatGPT)',
    enabled: true,
    authRef: 'keyring:provider:openai-oauth',
    authType: 'oauth',
    api: { npm: '@ai-sdk/openai' },
    addedAt: '2026-08-21T00:00:00.000Z',
    modelsCache: {
      fetchedAt: '2026-08-21T00:00:00.000Z',
      models: [
        {
          id: 'gpt-5.6-sol',
          name: 'GPT-5.6 Sol',
          upstreamModelId: 'gpt-5.6-sol',
          contextWindow: 272_000,
          modelFormat: 'openai',
          npm: '@ai-sdk/openai',
        },
        // A server that lists its models without saying how much context each one
        // takes, and an id no heuristic rule claims. Left out of the favorites the
        // other tests read, so only the tests that ask for it see it.
        {
          id: 'zz-house-model-9000',
          name: 'House Model',
          upstreamModelId: 'zz-house-model-9000',
          modelFormat: 'openai',
          npm: '@ai-sdk/openai',
        },
      ],
    },
  } as unknown as ProviderRegistry['providers'][number]);
  withRegistryWriteLockSync(() => saveRegistry(registry));
}

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'clodex-context-command-'));
  process.env['CLODEX_HOME'] = tempHome;
  resetContextStops();
  seedRegistry();
  savePreferences({
    favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    modelAliases: [{ name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
  });
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
  delete process.env['CLODEX_HOME'];
  resetContextStops();
});

function captureJson(): { stdout: string[]; stderr: string[]; restore: () => void } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation(msg => { stdout.push(String(msg)); });
  const err = vi.spyOn(console, 'error').mockImplementation(msg => { stderr.push(String(msg)); });
  return { stdout, stderr, restore: () => { log.mockRestore(); err.mockRestore(); } };
}

describe('models --json', () => {
  // CLODEX_OAUTH_ACCOUNT=work with the work account on the Codex sign-in only: a launch
  // leaves the chatgpt provider out, so its models are not reported as usable either.
  it('leaves out the models of a provider this session\'s account selection excludes', async () => {
    const registry = loadRegistry();
    const codex = registry.providers[0]!;
    const slot = (provider: string, name: string) => ({
      [name]: { authRef: `keyring:oauth:provider:${provider}:account:${name}`, addedAt: '2026-08-21T00:00:00.000Z' },
    });
    codex.authAccounts = slot('openai-oauth', 'work');
    registry.providers.push({
      ...codex, id: 'chatgpt', templateId: 'chatgpt', name: 'ChatGPT',
      authRef: 'keyring:oauth:provider:chatgpt', authAccounts: slot('chatgpt', 'personal'),
    });
    withRegistryWriteLockSync(() => saveRegistry(registry));
    savePreferences({
      favoriteModels: [
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { providerId: 'chatgpt', modelId: 'gpt-5.6-sol' },
      ],
    });
    const ids = async () => {
      const cap = captureJson();
      try {
        expect(await runModelsCommand({ json: true })).toBe(0);
      } finally {
        cap.restore();
      }
      return (JSON.parse(cap.stdout.join('')) as Array<{ id: string }>).map(entry => entry.id);
    };
    const previous = process.env['CLODEX_OAUTH_ACCOUNT'];
    try {
      delete process.env['CLODEX_OAUTH_ACCOUNT'];
      expect(await ids()).toEqual(['clodex:openai-oauth:gpt-5.6-sol', 'clodex:chatgpt:gpt-5.6-sol']);
      process.env['CLODEX_OAUTH_ACCOUNT'] = 'work';
      expect(await ids()).toEqual(['clodex:openai-oauth:gpt-5.6-sol']);
      process.env['CLODEX_OAUTH_ACCOUNT'] = 'personal';
      expect(await ids()).toEqual(['clodex:chatgpt:gpt-5.6-sol']);
    } finally {
      if (previous === undefined) delete process.env['CLODEX_OAUTH_ACCOUNT'];
      else process.env['CLODEX_OAUTH_ACCOUNT'] = previous;
    }
  });

  it('emits the resolved catalog rather than an empty array', async () => {
    const cap = captureJson();
    try {
      expect(await runModelsCommand({ json: true })).toBe(0);
    } finally {
      cap.restore();
    }
    const parsed = JSON.parse(cap.stdout.join('')) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!['id']).toBe('clodex:openai-oauth:gpt-5.6-sol');
    expect(parsed[0]!['alias']).toBe('sol');
    expect(parsed[0]!['aliases']).toEqual(['sol']);
    const context = parsed[0]!['context'] as Record<string, unknown>;
    expect(context['effective']).toBe(272_000);
    expect(context['max']).toBe(872_000);
    expect(parsed[0]!['pricingBoundary']).toBe(272_000);
  });

  // Several saved aliases can name one model — a follow-latest name and a pin that
  // currently agree — and Claude Code is patched to accept every one of them. The
  // scalar `alias` can carry only one, so `aliases` lists them all.
  it('lists every saved alias of a model in saved order, and none for an unaliased model', async () => {
    savePreferences({
      favoriteModels: [
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { providerId: 'openai-oauth', modelId: 'zz-house-model-9000' },
      ],
    });
    // Saved through the real command, after `sol`. `gpt56` sorts before `sol`, so a
    // list that came back sorted rather than in saved order would put it first.
    expect(await main(['models', '--alias', 'gpt56=clodex:openai-oauth:gpt-5.6-sol'])).toBe(0);

    const cap = captureJson();
    try {
      expect(await main(['models', '--json'])).toBe(0);
    } finally {
      cap.restore();
    }
    const parsed = JSON.parse(cap.stdout.join('')) as Array<Record<string, unknown>>;
    const sol = parsed.find(m => m['id'] === 'clodex:openai-oauth:gpt-5.6-sol');
    expect(sol!['aliases']).toEqual(['sol', 'gpt56']);
    // The scalar keeps naming the first saved alias, for consumers that read one name.
    expect(sol!['alias']).toBe('sol');
    const house = parsed.find(m => m['id'] === 'clodex:openai-oauth:zz-house-model-9000');
    expect(house).toBeDefined();
    expect(house).not.toHaveProperty('alias');
    expect(house).not.toHaveProperty('aliases');
  });

  // Two output surfaces of one command, in one process, must not disagree: stdout
  // is machine-read and stderr is what the user is shown.
  it('reports the session stop on stdout, matching its own stderr', async () => {
    const cap = captureJson();
    try {
      expect(await main(['models', '--context', 'sol=max', '--json'])).toBe(0);
    } finally {
      cap.restore();
    }
    const parsed = JSON.parse(cap.stdout.join('')) as Array<Record<string, unknown>>;
    const context = parsed[0]!['context'] as Record<string, unknown>;
    expect(context['stop']).toBe('max');
    expect(context['effective']).toBe(872_000);
    expect(cap.stderr.join('\n')).toContain('872,000');
    // Session-scoped: nothing was written to preferences.
    expect(loadPreferences().modelContextModes ?? {}).toEqual({});
  });
});

describe('--context assignments', () => {
  it('saves a stop that reaches preferences and the resolved catalog', async () => {
    const cap = captureJson();
    try {
      expect(await main(['models', '--context', 'sol=max', '--save'])).toBe(0);
    } finally {
      cap.restore();
    }
    expect(loadPreferences().modelContextModes)
      .toEqual({ 'openai-oauth:gpt-5.6-sol': 'max' });

    const after = captureJson();
    try {
      expect(await runModelsCommand({ json: true })).toBe(0);
    } finally {
      after.restore();
    }
    const parsed = JSON.parse(after.stdout.join('')) as Array<Record<string, unknown>>;
    expect((parsed[0]!['context'] as Record<string, unknown>)['effective']).toBe(872_000);
  });

  it('warns when the selected stop can reach the higher-rate band', async () => {
    const cap = captureJson();
    try {
      await main(['models', '--context', 'sol=max', '--json']);
    } finally {
      cap.restore();
    }
    expect(cap.stderr.join('\n')).toMatch(/272,000-token pricing boundary|pricing boundary/);
  });

  // GPT-6.1 Sol has no long-context fee up to its 500K default on a ChatGPT plan, so only
  // a larger stop warns, against 500K. The row carries the old 272K band exactly as a
  // cache refreshed before the change did.
  it.each([
    ['standard', '500,000', false],
    ['max', '872,000', true],
  ] as const)('warns for GPT-6.1 Sol on a ChatGPT plan only past 500K (%s)', async (stop, window, warns) => {
    const registry = loadRegistry();
    registry.providers[0]!.modelsCache!.models.push({
      id: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      upstreamModelId: 'gpt-6.1-sol',
      contextWindow: 500_000,
      maxContextWindow: 872_000,
      pricingBoundary: 272_000,
      pricingBoundaryNote: 'Above it, OpenAI prices the full request at 2x input and 1.5x output.',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai',
    });
    withRegistryWriteLockSync(() => saveRegistry(registry));
    savePreferences({
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' }],
      modelAliases: [{ name: 'sol61', providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' }],
    });

    const cap = captureJson();
    try {
      expect(await main(['models', '--context', `sol61=${stop}`, '--json'])).toBe(0);
    } finally {
      cap.restore();
    }
    const reported = cap.stderr.join('\n');
    expect(reported).toContain(window);
    expect(reported).not.toContain('272,000');
    expect(reported.includes('500,000-token pricing boundary')).toBe(warns);
    const [sol] = JSON.parse(cap.stdout.join('')) as Array<Record<string, unknown>>;
    expect(sol!['pricingBoundary']).toBe(500_000);
  });

  // The reported bug: `clodex models --context <model>=1m --save` on a model whose
  // provider publishes no window was clamped straight back to the 200,000 clodex had
  // invented, so the user could not reach the rest of a real window.
  it('honours a saved stop on a model whose provider publishes no window', async () => {
    savePreferences({
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'zz-house-model-9000' }],
      modelAliases: [{ name: 'house', providerId: 'openai-oauth', modelId: 'zz-house-model-9000' }],
    });

    const cap = captureJson();
    try {
      expect(await main(['models', '--context', 'house=1000k', '--save', '--json'])).toBe(0);
    } finally {
      cap.restore();
    }
    const reported = cap.stderr.join('\n');
    expect(reported).toContain('1,000,000');
    expect(reported).not.toContain('above the model ceiling');

    const after = captureJson();
    try {
      expect(await runModelsCommand({ json: true })).toBe(0);
    } finally {
      after.restore();
    }
    const parsed = JSON.parse(after.stdout.join('')) as Array<Record<string, unknown>>;
    const entry = parsed.find(m => m['id'] === 'clodex:openai-oauth:zz-house-model-9000');
    expect((entry!['context'] as Record<string, unknown>)['effective']).toBe(1_000_000);
  });

  // Under-scope: the loosening must not reach a model that DOES publish a window.
  it('still clamps a saved stop above a published window and says so', async () => {
    const cap = captureJson();
    try {
      expect(await main(['models', '--context', 'sol=5000k', '--save', '--json'])).toBe(0);
    } finally {
      cap.restore();
    }
    const reported = cap.stderr.join('\n');
    expect(reported).toContain('above the model ceiling');
    expect(reported).toContain('872,000');

    const after = captureJson();
    try {
      expect(await runModelsCommand({ json: true })).toBe(0);
    } finally {
      after.restore();
    }
    const parsed = JSON.parse(after.stdout.join('')) as Array<Record<string, unknown>>;
    expect((parsed[0]!['context'] as Record<string, unknown>)['effective']).toBe(872_000);
  });

  it('rejects an unknown target rather than silently continuing', async () => {
    const cap = captureJson();
    try {
      expect(await main(['models', '--context', 'nope=max', '--json'])).toBe(1);
    } finally {
      cap.restore();
    }
    expect(loadPreferences().modelContextModes ?? {}).toEqual({});
  });

  // `--save` is consumed by the models branch only; on the launch path it would be
  // forwarded to the child, which ignores it, so a user following the hint gets
  // no error and no saved stop.
  it('names a command that works when a launch-scoped stop is applied', async () => {
    const cap = captureJson();
    try {
      await main(['claude', '--context', 'sol=max', '--dry-run']);
    } finally {
      cap.restore();
    }
    const all = [...cap.stdout, ...cap.stderr].join('\n');
    expect(all).toContain('872,000');
    expect(all).not.toContain('Add --save');
    expect(all).toContain('clodex models --context');
  });

  // Help is the whole point of `--help`; a stop report must not precede it, and a
  // bad target must not suppress it.
  it('prints claude help without a stop report in front of it', async () => {
    const cap = captureJson();
    try {
      expect(await main(['claude', '--context', 'sol=max', '--help'])).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.stderr.join('\n')).not.toContain('872,000');
    expect(cap.stdout.join('\n')).toContain('--context');
  });

  it('still prints claude help when the target is unknown', async () => {
    const cap = captureJson();
    try {
      expect(await main(['claude', '--context', 'nope=max', '--help'])).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.stdout.join('\n')).toContain('--context');
  });
});
