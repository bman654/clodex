import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { readBunModuleTable, tweakccRecognizesModuleName } from '../src/bun-module-table.js';
import { BUNDLE_MODULE_SEPARATOR } from '../src/bun-bundle.js';
import {
  CLAUDE_CORE_FIXTURE,
  CLAUDE_FIXTURE,
  CLAUDE_PROXY_EFFORT_FIXTURE,
  CLAUDE_SPLIT_ENTRY_ID,
  CLAUDE_SPLIT_MODULES,
  CONTEXT_RESOLVER,
  contextResolver,
} from './fixtures/claude-bundle.js';
import {
  buildFakeElfClaude,
  buildFakeNativeClaude,
  ELF_POINTER_OFFSET,
  ELF_STAND_IN_OFFSET,
  MACHO_MAGIC,
  parseBunBlob,
  rebuildFakeNativeClaude,
  repackFakeElfClaude,
} from './bun-blob-fixture.js';
import { execFileSync } from 'node:child_process';
import * as p from '@clack/prompts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDesiredPatchConfig, buildPatchModelConfig } from '../src/claude-identities.js';
import {
  applyPatch,
  computePatchConfigHash,
  evaluatePatchState,
  getPatchManifestPath,
  reportRejectedModelAliases,
  summarizePatchResults,
  tryAcquirePatchLock,
  type PatchManifest,
} from '../src/patcher.js';
import {
  applyClodexPatches,
  PATCH_TRANSFORMS_VERSION,
  PatchApplyError,
  type PatchScriptModelConfig,
} from '../src/patch-transforms.js';
import {
  BUILT_IN_PATCH_PROOFS_VERSION,
  builtInPatchProofsChanged,
  captureBuiltInPatchProofs,
} from '../src/built-in-patch-proofs.js';
import { MAX_MODEL_CATALOG } from '../src/constants.js';
import { isModelAliasNameSyntax, isReservedModelAlias } from '../src/model-aliases.js';
import {
  NETWORK_ENV_CONTRACT_VAR,
  networkEnvBaseline,
} from '../src/network-env.js';

/**
 * The digest a pre-versioning clodex wrote into `patch-state.json`: the bare
 * key-sorted 4-field tuple, with no version wrapper. This is DELIBERATELY FROZEN
 * — it models bytes that already exist on real users' disks, so it must NOT be
 * updated to track future changes to the production canonical tuple. (The
 * "version participates in the digest" property is pinned by the
 * transform-set-version test below, which is immune to tuple drift.)
 */
function computeLegacyPatchConfigHash(config: PatchScriptModelConfig): string {
  const canonical = Object.keys(config).sort().map(key => {
    const entry = config[key]!;
    return [key, entry.alias ?? null, entry.context ?? null, entry.display ?? null];
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const tweakccMocks = vi.hoisted(() => ({
  tryDetectInstallation: vi.fn(),
  readContent: vi.fn(),
  writeContent: vi.fn(),
}));

vi.mock('tweakcc', () => tweakccMocks);

// The patcher signs and verifies a Mach-O candidate after repacking it; nothing here should ever
// shell out for real, and asserting on the calls discriminates the publication decision.
vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

describe('buildPatchModelConfig', () => {
  const favorites = [
    { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
    { providerId: 'openai', modelId: 'mystery-model' },
  ];
  const aliases = [
    { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
  ];
  const meta = new Map([
    ['openai-oauth:gpt-5.6-sol', {
      contextWindow: 272_000,
      displayName: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
      effort: {
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'medium',
      },
    }],
    ['openai-oauth:gpt-5.6-luna', {
      contextWindow: 272_000,
      displayName: 'GPT-5.6 Luna (OpenAI (ChatGPT))',
      effort: {
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'medium',
      },
    }],
  ]);
  const rejectedAliases = [
    { name: 'Orbit', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    { name: 'ORBIT', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
    { name: 'default', providerId: 'openai', modelId: 'davinci-002' },
    { name: 'bad:name', providerId: 'openai', modelId: 'mystery-model' },
    { name: 'ArChIvEd', providerId: 'openai', modelId: 'not-a-favorite' },
  ];
  const rejectedAliasRejections = [
    { alias: rejectedAliases[0]!, reason: 'conflicting-targets' as const },
    { alias: rejectedAliases[1]!, reason: 'conflicting-targets' as const },
    { alias: rejectedAliases[2]!, reason: 'reserved-name' as const },
    { alias: rejectedAliases[3]!, reason: 'invalid-name' as const },
    { alias: rejectedAliases[4]!, reason: 'target-not-favorite' as const },
  ];

  it('builds clodex-prefixed entries with aliases, context windows, and display labels', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      favorites,
      aliases,
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(config['clodex:openai-oauth:gpt-5.6-sol']).toEqual({
      alias: 'sol',
      context: 272_000,
      display: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'high',
      },
    });
    expect(config['clodex:openai-oauth:gpt-5.6-luna']).toEqual({
      context: 272_000,
      display: 'GPT-5.6 Luna (OpenAI (ChatGPT))',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'high',
      },
    });
    // Unknown window → no context (Claude Code's 200k default) + warning entry
    expect(config['clodex:openai:mystery-model']).toEqual({});
    expect(unknownWindows).toEqual(['clodex:openai:mystery-model']);
  });

  it('omits context when the window equals the 200k default', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 200_000 }),
    );
    expect(config['clodex:openai:davinci-002']).toEqual({});
    expect(unknownWindows).toEqual([]);
  });

  // Metadata that EXISTS but records no window is the shape a model gets once clodex
  // stops storing its invented 200,000. It must be reported as unknown, not silently
  // treated as a window of zero.
  it('reports a model whose metadata carries no window at all', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ displayName: 'Davinci' }),
    );
    expect(config['clodex:openai:davinci-002']).toEqual({ display: 'Davinci' });
    expect(unknownWindows).toEqual(['clodex:openai:davinci-002']);
  });

  it('does not report a model whose window is real', () => {
    const { unknownWindows } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 1_048_576 }),
    );
    expect(unknownWindows).toEqual([]);
  });

  // An absent window and a stored 200,000 already produce the same patch config, so
  // making a window absent cannot change the config hash and cannot mark a patched
  // install stale. Pinned because a silent re-patch of every install is the kind of
  // side effect nobody looks for.
  it('hashes an absent window and a stored 200k identically', () => {
    const absent = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({}),
    );
    const stored = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 200_000 }),
    );
    expect(computePatchConfigHash(absent.config)).toBe(computePatchConfigHash(stored.config));
    // Under-scope: a window that is not the default still changes the hash.
    const raised = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 1_048_576 }),
    );
    expect(computePatchConfigHash(raised.config)).not.toBe(computePatchConfigHash(absent.config));
  });

  it('omits a blank display label rather than baking an empty string', () => {
    const { config } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 272_000, displayName: '   ' }),
    );
    expect(config['clodex:openai:davinci-002']).toEqual({ context: 272_000 });
  });

  it.each([
    {
      name: 'an incomplete base',
      levels: ['high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      name: 'a transport-only default',
      levels: ['none', 'low', 'medium', 'high'],
      defaultLevel: 'none',
    },
  ])('omits client effort metadata for $name', ({ levels, defaultLevel }) => {
    const { config } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'reasoning-model' }],
      [],
      () => ({
        contextWindow: 200_000,
        effort: { levels, defaultLevel },
      }),
    );
    expect(config['clodex:openai:reasoning-model']).toEqual({});
  });

  it('canonicalizes aliases and omits ambiguous case-fold collisions', () => {
    const { config } = buildPatchModelConfig(
      favorites,
      [
        { name: 'Sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { name: 'LUNA', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
        { name: 'luna', providerId: 'openai', modelId: 'mystery-model' },
      ],
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(config['clodex:openai-oauth:gpt-5.6-sol']?.alias).toBe('sol');
    expect(config['clodex:openai-oauth:gpt-5.6-luna']?.alias).toBeUndefined();
    expect(config['clodex:openai:mystery-model']?.alias).toBeUndefined();
  });

  it('returns every rejected saved alias so the patch command can report it', () => {
    const desired = buildPatchModelConfig(
      favorites,
      rejectedAliases,
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(desired.rejectedAliases).toEqual(rejectedAliases);
    expect(desired.rejectedAliasRejections).toEqual(rejectedAliasRejections);
  });

  it('reports each rejected alias with its exact stored name and reason', () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    try {
      reportRejectedModelAliases(rejectedAliasRejections);

      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        'Saved model alias "Orbit" was not patched — conflicting targets. The saved entry was preserved.',
        'Saved model alias "ORBIT" was not patched — conflicting targets. The saved entry was preserved.',
        'Saved model alias "default" was not patched — reserved client name. The saved entry was preserved.',
        'Saved model alias "bad:name" was not patched — invalid name. The saved entry was preserved.',
        'Saved model alias "ArChIvEd" was not patched — target is not a saved favorite. The saved entry was preserved.',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('buildDesiredPatchConfig', () => {
  const previousHome = process.env.CLODEX_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clodex-desired-patch-'));
    process.env.CLODEX_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.CLODEX_HOME;
    else process.env.CLODEX_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function writeInputs(
    model: Record<string, unknown>,
    provider: {
      id?: string;
      templateId?: string;
      name?: string;
      npm?: string;
    } = {},
  ): void {
    const providerId = provider.id ?? 'openai';
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        favoriteModels: [{ providerId, modelId: model.id }],
      }),
    );
    writeFileSync(
      join(home, 'providers.json'),
      JSON.stringify({
        schemaVersion: 1,
        providers: [{
          id: providerId,
          templateId: provider.templateId ?? 'openai',
          name: provider.name ?? 'OpenAI',
          enabled: true,
          authRef: 'env:OPENAI_API_KEY',
          api: { npm: provider.npm ?? '@ai-sdk/openai' },
          modelsCache: {
            fetchedAt: '2026-07-27T00:00:00.000Z',
            models: [model],
          },
          addedAt: '2026-07-27T00:00:00.000Z',
        }],
      }),
    );
  }

  it('filters only stale retained favorites while preserving ordinary unknowns and input order', () => {
    const favorites = [
      { providerId: 'opencode-go', modelId: 'stale-future-model' },
      { providerId: 'imported-opencode', modelId: 'deepseek-v4-pro' },
      { providerId: 'custom-provider', modelId: 'custom-unknown-model' },
      { providerId: 'imported-opencode', modelId: 'stale-future-model' },
      { providerId: 'opencode-go', modelId: 'qwen3.8-max' },
    ];
    const aliases = [
      { name: 'stale', providerId: 'opencode-go', modelId: 'stale-future-model' },
      { name: 'deep', providerId: 'imported-opencode', modelId: 'deepseek-v4-pro' },
      { name: 'custom', providerId: 'custom-provider', modelId: 'custom-unknown-model' },
      { name: 'stale-imported', providerId: 'imported-opencode', modelId: 'stale-future-model' },
      { name: 'qwen', providerId: 'opencode-go', modelId: 'qwen3.8-max' },
    ];
    writeFileSync(join(home, 'config.json'), JSON.stringify({ favoriteModels: favorites, modelAliases: aliases }));
    writeFileSync(join(home, 'providers.json'), JSON.stringify({
      schemaVersion: 1,
      providers: [{
        id: 'opencode-go',
        templateId: 'opencode-go',
        name: 'OpenCode Go',
        enabled: true,
        authRef: 'keyring:provider:opencode-go',
        authType: 'api',
        api: { npm: '@ai-sdk/openai-compatible', url: 'https://opencode.ai/zen/go/v1' },
        modelsCache: {
          fetchedAt: '2026-08-12T00:00:00.000Z',
          models: [{
            id: 'qwen3.8-max',
            upstreamModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            modelFormat: 'openai',
          }, {
            id: 'stale-future-model',
            upstreamModelId: 'stale-future-model',
            name: 'Stale future model',
            modelFormat: 'openai',
          }],
        },
        addedAt: '2026-08-12T00:00:00.000Z',
      }, {
        id: 'imported-opencode',
        templateId: 'opencode-go',
        name: 'Imported OpenCode Go',
        enabled: true,
        authRef: 'keyring:provider:imported-opencode',
        authType: 'api',
        api: { npm: '@ai-sdk/openai-compatible', url: 'https://opencode.ai/zen/go/v1' },
        modelsCache: {
          fetchedAt: '2026-08-12T00:00:00.000Z',
          models: [{
            id: 'deepseek-v4-pro',
            upstreamModelId: 'deepseek-v4-pro',
            name: 'DeepSeek V4 Pro',
            modelFormat: 'openai',
          }, {
            id: 'stale-future-model',
            upstreamModelId: 'stale-future-model',
            name: 'Stale future model',
            modelFormat: 'openai',
          }],
        },
        addedAt: '2026-08-12T00:00:00.000Z',
      }, {
        id: 'custom-provider',
        templateId: 'custom-openai',
        name: 'Custom provider',
        enabled: true,
        authRef: 'keyring:provider:custom-provider',
        authType: 'api',
        api: { npm: '@ai-sdk/openai-compatible', url: 'https://custom.invalid/v1' },
        modelsCache: {
          fetchedAt: '2026-08-12T00:00:00.000Z',
          models: [{
            id: 'custom-unknown-model',
            upstreamModelId: 'custom-unknown-model',
            name: 'Custom unknown model',
            modelFormat: 'openai',
          }],
        },
        addedAt: '2026-08-12T00:00:00.000Z',
      }],
    }));
    const configBefore = readFileSync(join(home, 'config.json'), 'utf8');
    const providersBefore = readFileSync(join(home, 'providers.json'), 'utf8');

    const desired = buildDesiredPatchConfig();

    expect(Object.keys(desired.config)).toEqual([
      'clodex:imported-opencode:deepseek-v4-pro',
      'clodex:custom-provider:custom-unknown-model',
      'clodex:opencode-go:qwen3.8-max',
    ]);
    expect(desired.config['clodex:imported-opencode:deepseek-v4-pro']?.alias).toBe('deep');
    expect(desired.config['clodex:custom-provider:custom-unknown-model']?.alias).toBe('custom');
    expect(desired.config['clodex:opencode-go:qwen3.8-max']?.alias).toBe('qwen');
    expect(desired.config['clodex:opencode-go:stale-future-model']).toBeUndefined();
    expect(desired.config['clodex:imported-opencode:stale-future-model']).toBeUndefined();
    expect(desired.rejectedAliases).toEqual(expect.arrayContaining([
      aliases[0],
      aliases[3],
    ]));
    expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(home, 'providers.json'), 'utf8')).toBe(providersBefore);
  });

  // What a user gets after `clodex models --context <model>=1m --save` on a model
  // whose provider publishes no window: the stop has to survive into the patched
  // binary, and it used to be clamped to the 200,000 clodex had invented for it.
  it('bakes a saved stop above the invented default for a model with no window', () => {
    writeInputs({
      id: 'zz-house-model-9000',
      upstreamModelId: 'zz-house-model-9000',
      name: 'House Model',
      modelFormat: 'openai',
    });
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      favoriteModels: [{ providerId: 'openai', modelId: 'zz-house-model-9000' }],
      modelContextModes: { 'openai:zz-house-model-9000': 1_000_000 },
    }));

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:zz-house-model-9000']?.context).toBe(1_000_000);
    expect(desired.unknownWindows).toEqual([]);
  });

  // Under-scope for the above: a published window is still the ceiling, so the patch
  // never bakes a window the provider would reject.
  it('still clamps a saved stop to a published window', () => {
    writeInputs({
      id: 'gpt-5.6-sol',
      upstreamModelId: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      favoriteModels: [{ providerId: 'openai', modelId: 'gpt-5.6-sol' }],
      modelContextModes: { 'openai:gpt-5.6-sol': 5_000_000 },
    }));

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.6-sol']?.context).toBe(272_000);
  });

  it('preserves the native high default when provider metadata defaults to medium', () => {
    writeInputs({
      id: 'gpt-5.6-sol',
      upstreamModelId: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.6-sol']?.effort).toEqual({
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'high',
    });
  });

  it('does not leak provider-only extended levels through the production config path', () => {
    writeInputs({
      id: 'gpt-5.5',
      upstreamModelId: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.5']?.effort).toEqual({
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'high',
    });
  });

  it('uses the catalog id when an older cache entry lacks upstreamModelId', () => {
    writeInputs({
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.5']?.effort).toEqual({
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'high',
    });
  });

  it('omits effort when enriched catalog metadata explicitly disables reasoning', () => {
    writeInputs({
      id: 'kimi-k2',
      upstreamModelId: 'kimi-k2',
      name: 'Kimi K2',
      contextWindow: 128_000,
      modelFormat: 'openai',
    }, {
      id: 'qiniu-ai',
      templateId: 'qiniu-ai',
      name: 'Qiniu',
      npm: '@ai-sdk/openai-compatible',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:qiniu-ai:kimi-k2']?.effort).toBeUndefined();
  });
});

describe('computePatchConfigHash', () => {
  it('is stable across key ordering and sensitive to changes', () => {
    const a = { 'clodex:p:m1': { alias: 'x', context: 1000 }, 'clodex:p:m2': {} };
    const b = { 'clodex:p:m2': {}, 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(a)).toBe(computePatchConfigHash(b));
    expect(computePatchConfigHash(a)).not.toBe(
      computePatchConfigHash({ ...a, 'clodex:p:m1': { alias: 'y', context: 1000 } }),
    );
    expect(computePatchConfigHash(a)).not.toBe(
      computePatchConfigHash({ ...a, 'clodex:p:m1': { alias: 'x', context: 2000 } }),
    );
  });

  it('changes when only the display label changes (so an old patch reads as stale)', () => {
    const base = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(base)).not.toBe(
      computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } }),
    );
    expect(computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } })).not.toBe(
      computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (Q)' } }),
    );
  });

  it('changes when only the supported effort levels change', () => {
    const base = {
      'clodex:p:m1': {
        effort: {
          levels: ['low', 'medium', 'high'],
          defaultLevel: 'medium',
        },
      },
    };
    expect(computePatchConfigHash(base)).not.toBe(
      computePatchConfigHash({
        'clodex:p:m1': {
          effort: {
            levels: ['low', 'medium', 'high', 'xhigh'],
            defaultLevel: 'medium',
          },
        },
      }),
    );
  });

  it('changes when only the default effort level changes', () => {
    const base = {
      'clodex:p:m1': {
        effort: {
          levels: ['low', 'medium', 'high'],
          defaultLevel: 'medium',
        },
      },
    };
    expect(computePatchConfigHash(base)).not.toBe(
      computePatchConfigHash({
        'clodex:p:m1': {
          effort: {
            levels: ['low', 'medium', 'high'],
            defaultLevel: 'high',
          },
        },
      }),
    );
  });
  it('differs from the legacy model-config-only hash', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } };
    expect(computePatchConfigHash(config)).not.toBe(computeLegacyPatchConfigHash(config));
  });

  it('changes when the transform-set version changes', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(config)).toBe(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION));
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION + 1)).not.toBe(
      computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION),
    );
  });

  it('changes with enabled local patch bytes while preserving the disabled hash', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    const disabled = computePatchConfigHash(config);

    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, undefined)).toBe(disabled);
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first')).not.toBe(disabled);
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first')).not.toBe(
      computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:second'),
    );
  });

  // A proof fix changes what an install with local patches publishes, so those installs must read
  // as stale after the upgrade or they keep the binary the old proof produced. Spelled out here
  // rather than computed through the function, so a refactor cannot move both sides at once.
  it('marks local-patch installs stale when the proof set changes, and no others', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    const canonical = [['clodex:p:m1', 'x', 1000, null, null, null]];
    const sha = (payload: unknown) => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

    expect(computePatchConfigHash(config)).toBe(sha([PATCH_TRANSFORMS_VERSION, canonical]));
    // The shape every earlier clodex wrote for an install with local patches enabled.
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first')).not.toBe(
      sha([PATCH_TRANSFORMS_VERSION, canonical, ['local-patches', 'v1:first']]),
    );
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first')).toBe(
      sha([PATCH_TRANSFORMS_VERSION, canonical, ['local-patches', 'v1:first', BUILT_IN_PATCH_PROOFS_VERSION]]),
    );

    // And every later bump does the same, without touching an install that has no local patches.
    const next = BUILT_IN_PATCH_PROOFS_VERSION + 1;
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first', next)).not.toBe(
      computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, 'v1:first'),
    );
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION, undefined, next)).toBe(
      computePatchConfigHash(config),
    );
  });
});

describe('BUILT_IN_PATCH_PROOFS_VERSION', () => {
  // The same tripwire as PATCH_TRANSFORMS_VERSION's, for the file that decides whether local
  // patches publish. WHEN THIS FAILS: a proof changed. If it changed on its own and alters what a
  // local-patch install gets, bump BUILT_IN_PATCH_PROOFS_VERSION; if PATCH_TRANSFORMS_VERSION was
  // bumped in the same change, or the edit is comment-only, leave it. Re-pin the digest either way.
  it('is re-pinned deliberately whenever built-in-patch-proofs.ts changes', () => {
    const source = readFileSync(new URL('../src/built-in-patch-proofs.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const digest = createHash('sha256').update(source).digest('hex');
    expect({ version: BUILT_IN_PATCH_PROOFS_VERSION, digest }).toEqual({
      version: 1,
      digest: 'c136cbbcb79a0bb92b1fbfc4c8cd7344e4d6a8aee5b67fa02ec45d2cbf32efef',
    });
  });
});

describe('PATCH_TRANSFORMS_VERSION', () => {
  // Folding the version into the config hash only helps if somebody actually
  // bumps it. Nothing else couples an edit of the transform sources to the
  // constant, and a forgotten bump reproduces exactly the silent staleness this
  // mechanism exists to prevent — with a fully green suite. So pin the sources.
  //
  // WHEN THIS FAILS: a transform source changed. Decide, deliberately:
  //   * transform set changed materially (site added/removed, or a site's regex,
  //     replacement, or ordering changed) -> bump PATCH_TRANSFORMS_VERSION AND
  //     update the digest below, in the same commit;
  //   * comment/formatting/type-only edit -> update the digest below and leave
  //     the version alone (no need to make every install repatch).
  //
  // Scope caveat: this hashes the transform file, the constants that are
  // emitted into its child-network patch, and the effort projection that shapes
  // the effort patches. patch-transforms.ts also imports
  // `isReservedModelAlias`, so a change reaching the transforms from
  // model-aliases.ts will not trip this guard. That import feeds a `fail()` gate
  // only, so it can turn a patch into a hard PatchApplyError but cannot silently
  // alter the bytes of a patch that succeeds — the failure mode this guard exists
  // to prevent. It catches the common case (a direct edit), not every possible one.
  it('is re-pinned deliberately whenever a transform source changes', () => {
    // Normalize line endings: a Windows checkout with core.autocrlf=true would
    // otherwise fail this guard with zero source change, which is exactly the
    // "re-pin without thinking" reflex the guard is meant to avoid.
    const source = [
      '../src/patch-transforms.ts',
      '../src/network-env.ts',
      '../src/native-effort.ts',
    ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
      .join('\n');
    const digest = createHash('sha256').update(source).digest('hex');
    expect({ version: PATCH_TRANSFORMS_VERSION, digest }).toEqual({
      version: 21,
      digest: '989ba564a7c9d52e58807f3a46572b9c3d37cbcd827da7c521e19588113d67b8',
    });
  });
});

describe('evaluatePatchState', () => {
  const manifest: PatchManifest = {
    binaryPath: '/opt/claude/claude',
    claudeVersion: '2.1.183',
    configHash: 'hash-1',
    patchedSize: 1234,
    patchedSha256: 'sha',
    backupPath: '/backups/claude-2.1.183.orig',
    patchedAt: '2026-07-19T00:00:00.000Z',
  };

  it('reports unpatched without a manifest or for a different binary', () => {
    expect(evaluatePatchState(null, { binaryPath: '/opt/claude/claude', claudeVersion: '2.1.183', configHash: 'hash-1' })).toBe('unpatched');
    expect(evaluatePatchState(manifest, { binaryPath: '/other/claude', claudeVersion: '2.1.183', configHash: 'hash-1' })).toBe('unpatched');
  });

  it('reports current when version, size, and config hash match', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-1',
      binarySize: 1234,
    })).toBe('current');
  });

  it('reports stale-config when the desired config hash changed', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-2',
      binarySize: 1234,
    })).toBe('stale-config');
  });

  it('reports stale-config for a manifest hashed before transform-set versioning', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    const legacyManifest = { ...manifest, configHash: computeLegacyPatchConfigHash(config) };
    expect(evaluatePatchState(legacyManifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: computePatchConfigHash(config),
      binarySize: 1234,
    })).toBe('stale-config');
  });

  it('reports stale-binary when claude was updated or replaced', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.2.0',
      configHash: 'hash-1',
    })).toBe('stale-binary');
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-1',
      binarySize: 9999,
    })).toBe('stale-binary');
  });
});

describe('tryAcquirePatchLock', () => {
  let dir: string;
  let lockPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clodex-patch-lock-'));
    lockPath = join(dir, 'patch.lock');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('acquires and releases the lock', () => {
    const release = tryAcquirePatchLock(lockPath);
    expect(release).not.toBeNull();
    expect(existsSync(lockPath)).toBe(true);
    const content = JSON.parse(readFileSync(lockPath, 'utf8'));
    expect(content.pid).toBe(process.pid);
    release!();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('refuses the lock while a live process holds it', () => {
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    expect(tryAcquirePatchLock(lockPath, { isAlive: () => true })).toBeNull();
    release!();
  });

  it('steals a lock left by a dead process', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }));
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => false });
    expect(release).not.toBeNull();
    release!();
  });

  it('steals a stale lock older than the timeout even when the pid is alive', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 11 * 60 * 1000 }));
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    release!();
  });

  it('steals an unreadable lock file', () => {
    writeFileSync(lockPath, 'not-json');
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    release!();
  });
});

describe('applyClodexPatches input validation', () => {
  it('rejects an empty model config', () => {
    expect(() => applyClodexPatches('var x = 1;', {})).toThrow(/MODEL_CONFIG is empty/);
  });

  it('rejects unsafe aliases', () => {
    expect(() => applyClodexPatches('var x = 1;', {
      'clodex:openai:model': { alias: 'Bad Alias!' },
    })).toThrow(/not a safe lowercase alias/);
  });

  it('rejects reserved aliases', () => {
    expect(() => applyClodexPatches('var x = 1;', {
      'clodex:openai:model': { alias: 'sonnet' },
    })).toThrow(/reserved alias/);
  });

  it('rejects an explicit context on a [1m]-suffixed id (the suffix already forces 1M)', () => {
    expect(() => applyClodexPatches('var x = 1;', {
      'clodex:openai:model[1m]': { context: 1_000_000 },
    })).toThrow(/keeps the \[1m\] suffix/);
  });

  it.each([
    {
      levels: ['low', 'high'],
      defaultLevel: 'high',
    },
    {
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'max',
    },
  ])('rejects effort metadata outside the native client contract', effort => {
    expect(() => applyClodexPatches('var x = 1;', {
      'clodex:openai:model': { effort },
    })).toThrow(/must include low, medium, and high with a native default/);
  });

  it('throws PatchApplyError carrying per-site results when a required anchor is missing', () => {
    let caught: unknown;
    try {
      applyClodexPatches('var x = 1;', { 'clodex:openai:model': { alias: 'mm' } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PatchApplyError);
    expect((caught as Error).message).toContain('required patch failed: PATCH 1');
    expect((caught as PatchApplyError).results).toEqual([
      { status: 'FAIL', name: 'PATCH 1: Agent tool model enum', extra: 'anchor not found' },
    ]);
  });
});

/**
 * PATCH 6 reads the "is this alias already present?" region from `case"best":{` forward, bounded by
 * 2000 characters of drift headroom PLUS the bytes of the cases it injects itself. That bound GROWS
 * with the alias config, and growing it is only safe because `case"best":{` is unique.
 *
 * The lazy quantifier is NOT what makes it safe: laziness fixes where the region ends only once its
 * START is fixed. Given two anchors — an early one whose `default:return` is far away and the real
 * resolver later — a small bound selects the real resolver and a large bound selects the decoy, so
 * both ends of the region move and an alias present in the resolver drops out of the region and is
 * injected a second time. What forecloses that is `applyOnce`'s `count > 1` refusal with
 * `required: true`: a second viable region start implies a second anchor match, so the patch aborts
 * before anything the mis-aimed region decided can be written. (The region IS consulted first —
 * PATCH 6 matches it and builds its `cases` string before `applyOnce` runs — but that work is
 * thrown away unused when the anchor count refusal fires.)
 *
 * Deleting that refusal (or PATCH 6's `required: true`) turns both aborts below into silent
 * successes.
 */
describe('PATCH 6 refuses an ambiguous resolver anchor', () => {
  const CONFIG = { 'clodex:openai-oauth:gpt-5.6-sol': { alias: 'sol' } };

  /**
   * An anchor-shaped decoy whose own `default:return` sits 2500 characters away — out of reach of
   * the bound a small alias config produces (2000 + 23), within reach of the bound the largest
   * config the favorites UI can produce does (2000 + 20 * 145 = 4900).
   */
  const DECOY = `function D(e){switch(e){case"best":{return 0}${'z'.repeat(2500)}default:return null}}`;

  /** 20 aliases at the 64-character `MODEL_ALIAS_PATTERN` maximum. */
  const MAX_LEGAL_CONFIG = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [
      `clodex:openai:m${i}`,
      { alias: `a${String(i).padStart(2, '0')}`.padEnd(64, 'x') },
    ]),
  ) as PatchScriptModelConfig;

  it('aborts the whole patch rather than choosing between two case"best":{ anchors', () => {
    let caught: unknown;
    try {
      applyClodexPatches(`${DECOY}\n${CLAUDE_FIXTURE}`, CONFIG);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PatchApplyError);
    expect((caught as Error).message)
      .toBe('clodex patch: ambiguous anchor: PATCH 6: alias resolver switch');
    expect((caught as PatchApplyError).results).toContainEqual({
      status: 'FAIL',
      name: 'PATCH 6: alias resolver switch',
      extra: 'anchor matched 2 times (expected 1)',
    });
  });

  it('aborts at the alias budget that would otherwise re-aim the region at the decoy', () => {
    expect(() => applyClodexPatches(`${DECOY}\n${CLAUDE_FIXTURE}`, MAX_LEGAL_CONFIG))
      .toThrow(/ambiguous anchor: PATCH 6/);
  });

  it('does not fire on the single anchor a real bundle carries, at either budget', () => {
    for (const config of [CONFIG, MAX_LEGAL_CONFIG]) {
      const out = applyClodexPatches(CLAUDE_FIXTURE, config);
      expect(out.results.find(r => r.name.startsWith('PATCH 6'))!.status).toBe('OK');
    }
    expect(applyClodexPatches(CLAUDE_FIXTURE, CONFIG).content)
      .toContain('case"sol":return "sol";');
  });
});

/**
 * PATCH 6's region bound is DYNAMIC — 2000 bytes of drift headroom PLUS exactly the bytes of the
 * cases PATCH 6 injects itself (`case"<a>":return "<a>";`, i.e. `2 * a.length + 17` each). Every
 * term is load-bearing, and NONE of them is pinned by a fixture whose `default:return` sits
 * adjacent to the anchor: there the lazy match stops at byte 0 and the size of the bound is never
 * consulted, so any coefficient at all passes.
 *
 * Each configuration below puts the region EXACTLY on the boundary — the bytes PATCH 6 really
 * injected (read back off a real patch, never computed from the formula under test) plus exactly
 * the documented 2000 of headroom — and then one byte past it. A bound one byte short loses the
 * region on the RE-RUN `applyPatch`'s built-in verification performs, every alias reads as
 * missing, the cases go in a second time, and the local patch set is rolled back.
 *
 * ONE configuration pins only one total: `1000 + Σ(2·len + 67)` also totals 4900 at 20 × 64 and
 * passed a single-config version of this block, while cutting one short alias's headroom to 1050.
 * The formula has three unknowns — headroom, per-alias constant, per-character slope — so there are
 * three configurations with independent (count, total length) rows: 20 × 64, 1 × 64 and 1 × 1.
 * Pinned on both sides at all three, no other linear formula survives.
 *
 * GROWING any term reds the "one byte past" tests, deliberately: if the headroom is intentionally
 * raised, update `DRIFT_HEADROOM` here in the same commit.
 */
describe('PATCH 6 resolver budget on its exact boundary', () => {
  /** The headroom literal in `RESOLVER_BUDGET` (src/patch-transforms.ts). */
  const DRIFT_HEADROOM = 2000;

  /** The anchor as src/patch-transforms.ts spells it; used only to LOCATE the site. */
  const RESOLVER_ANCHOR = /case"best":\{[^{}]*\}/;
  const ANCHOR = CLAUDE_FIXTURE.match(RESOLVER_ANCHOR)![0];

  /**
   * The longest alias `MODEL_ALIAS_PATTERN` accepts, measured through the real validator rather
   * than restated, so a change to the pattern moves this fixture with it.
   */
  const ALIAS_MAX_LENGTH = (() => {
    let n = 1;
    while (n < 4096 && isModelAliasNameSyntax('a'.repeat(n + 1))) n++;
    return n;
  })();

  const aliasesOf = (count: number, length: number) =>
    count === 1 && length < 3
      ? ['q'.repeat(length)]
      : Array.from({ length: count }, (_, i) => `a${String(i).padStart(2, '0')}`.padEnd(length, 'x'));
  const configOf = (aliases: string[]) => Object.fromEntries(
    aliases.map((alias, i) => [`clodex:openai-oauth:m${i}`, { alias }]),
  ) as PatchScriptModelConfig;

  const CONFIGS = [
    // The largest alias set the favorites UI can produce: MAX_MODEL_CATALOG at the maximum length.
    { label: `${MAX_MODEL_CATALOG} x ${ALIAS_MAX_LENGTH}-char aliases`, aliases: aliasesOf(MAX_MODEL_CATALOG, ALIAS_MAX_LENGTH) },
    { label: `1 x ${ALIAS_MAX_LENGTH}-char alias`, aliases: aliasesOf(1, ALIAS_MAX_LENGTH) },
    { label: '1 x 1-char alias', aliases: aliasesOf(1, 1) },
  ];

  const p6 = (out: { results: Array<{ name: string; status: string }> }) =>
    out.results.find(r => r.name.startsWith('PATCH 6'))!.status;

  const needle = (a: string) => `case${JSON.stringify(a)}:return ${JSON.stringify(a)};`;

  /** The bytes between the anchor and the switch's own `default:return`, in `js`. */
  function regionBody(js: string): string {
    const at = js.indexOf(ANCHOR) + ANCHOR.length;
    return js.slice(at, js.indexOf('default:return', at));
  }

  /**
   * `bytes` of plausible upstream churn to sit between the injected cases and `default:return`.
   * Native-looking cases, none of which can collide with an alias name, and no second anchor.
   */
  function driftOf(bytes: number): string {
    let out = '';
    for (let i = 0; ; i++) {
      const tag = String(i).padStart(3, '0');
      const one = `case"drift${tag}":return "native${tag}";`;
      if (out.length + one.length > bytes) break;
      out += one;
    }
    const left = bytes - out.length;
    if (left >= 4) out += `/*${'d'.repeat(left - 4)}*/`;
    else out += ';'.repeat(left);
    return out;
  }

  /** CLAUDE_FIXTURE with `bytes` of drift inserted before the resolver's own `default:return`. */
  const fixtureWithDrift = (bytes: number) =>
    CLAUDE_FIXTURE.replace(ANCHOR + 'default:return', ANCHOR + driftOf(bytes) + 'default:return');

  it('builds the fixtures out of the real caps, and the drift really is drift', () => {
    expect(ALIAS_MAX_LENGTH).toBe(64);
    expect(isModelAliasNameSyntax('a'.repeat(ALIAS_MAX_LENGTH))).toBe(true);
    expect(isModelAliasNameSyntax('a'.repeat(ALIAS_MAX_LENGTH + 1))).toBe(false);
    for (const { aliases } of CONFIGS) {
      expect(aliases.every(a => isModelAliasNameSyntax(a) && !isReservedModelAlias(a))).toBe(true);
      expect(new Set(aliases).size).toBe(aliases.length);
    }
    // The three (count, total length) rows are linearly independent: (20, 1280), (1, 64), (1, 1).
    expect(CONFIGS.map(c => [c.aliases.length, c.aliases.join('').length]))
      .toEqual([[20, 1280], [1, 64], [1, 1]]);

    // The drift is exactly the size asked for, is not a second anchor, and does not end the region
    // early — otherwise the fixture would not test the bound at all.
    for (const bytes of [DRIFT_HEADROOM, DRIFT_HEADROOM + 1]) {
      const drift = driftOf(bytes);
      expect(drift.length).toBe(bytes);
      expect(drift).not.toContain('default:return');
      expect(fixtureWithDrift(bytes).match(new RegExp(RESOLVER_ANCHOR.source, 'g'))).toHaveLength(1);
      expect(regionBody(fixtureWithDrift(bytes))).toBe(drift);
    }
  });

  describe.each(CONFIGS)('$label', ({ aliases }) => {
    const config = configOf(aliases);
    /**
     * What PATCH 6 actually injects for this config, READ BACK off a real run rather than
     * recomputed from the formula under test.
     */
    const injected = regionBody(applyClodexPatches(CLAUDE_FIXTURE, config).content);

    it('injects exactly one case per alias, and nothing else, into the region', () => {
      expect(injected).toBe(aliases.map(needle).join(''));
    });

    it('re-patches as a no-op with the region sitting exactly on the budget', () => {
      const once = applyClodexPatches(fixtureWithDrift(DRIFT_HEADROOM), config);
      expect(p6(once)).toBe('OK');
      // The injected cases plus the whole headroom — the boundary, by construction.
      expect(regionBody(once.content).length).toBe(injected.length + DRIFT_HEADROOM);

      const twice = applyClodexPatches(once.content, config);
      expect(p6(twice)).toBe('SKIP');
      expect(twice.content).toBe(once.content);
      for (const a of aliases) expect(twice.content.split(needle(a))).toHaveLength(2);
      expect(() => captureBuiltInPatchProofs(twice.content, config, twice.results)).not.toThrow();
    });

    it('stops being a no-op one byte past the headroom — the bound is not larger than documented', () => {
      const once = applyClodexPatches(fixtureWithDrift(DRIFT_HEADROOM + 1), config);
      expect(p6(once)).toBe('OK');
      expect(regionBody(once.content).length).toBe(injected.length + DRIFT_HEADROOM + 1);

      const twice = applyClodexPatches(once.content, config);
      expect(p6(twice)).toBe('OK');                     // not SKIP: every alias reads as missing
      expect(twice.content).not.toBe(once.content);
      for (const a of aliases) expect(twice.content.split(needle(a))).toHaveLength(3);
    });
  });
});

/**
 * Why a region that swallows a mixed-case native case cannot cost an alias its case. It rests on a
 * CONJUNCTION, and each half is pinned here in CI, not only in the bundle harness:
 *
 *  * PATCH 6 lowercases every alias before it builds anything from it, so however the alias was
 *    spelled in the config, the needle it tests for is lowercase; and
 *  * the presence test matches CASE-SENSITIVELY, so a lowercase needle does not match the
 *    camelCase `case"projectSettings":return` / `case"policySettings":return` that older Claude
 *    Code builds carry within reach of the largest region.
 *
 * "Aliases are lowercased, so match case-insensitively" is a well-meant change that would break the
 * second half, and it reds the first test below.
 */
describe('PATCH 6 presence test is case-sensitive over lowercased aliases', () => {
  const ANCHOR = 'case"best":{return "opus"}';
  /** A native case inside the region, spelled the way the real swallowed labels are spelled. */
  const withNative = (label: string) =>
    CLAUDE_FIXTURE.replace(ANCHOR, `${ANCHOR}case${JSON.stringify(label)}:return 1;`);

  it('injects a lowercase alias whose name matches a camelCase native case only ignoring case', () => {
    const config = { 'clodex:openai-oauth:m': { alias: 'projectsettings' } };
    const out = applyClodexPatches(withNative('projectSettings'), config);
    expect(out.results.find(r => r.name.startsWith('PATCH 6'))!.status).toBe('OK');
    expect(out.content).toContain('case"projectsettings":return "projectsettings";');
    expect(() => captureBuiltInPatchProofs(out.content, config, out.results)).not.toThrow();
  });

  it('lowercases a mixed-case alias before injecting it', () => {
    const config = { 'clodex:openai-oauth:m': { alias: 'ProjectSettings' } };
    const out = applyClodexPatches(withNative('projectSettings'), config);
    expect(out.content).toContain('case"projectsettings":return "projectsettings";');
    expect(out.content).not.toContain('case"ProjectSettings":return');
  });

  it('control: the same native case, spelled exactly as the alias, IS read as present', () => {
    // Proves the native case sits inside the region PATCH 6 reads, so the first test is not green
    // merely because the region never reached it.
    const out = applyClodexPatches(withNative('projectsettings'), {
      'clodex:openai-oauth:m': { alias: 'projectsettings' },
    });
    expect(out.content).not.toContain('case"projectsettings":return "projectsettings";');
  });
});

describe('summarizePatchResults', () => {
  it('formats per-site lines plus the applied/skipped/failed summary', () => {
    expect(summarizePatchResults([
      { status: 'OK', name: 'PATCH 1: Agent tool model enum' },
      { status: 'SKIP', name: 'PATCH 6: alias resolver switch', extra: 'no aliases configured' },
      { status: 'FAIL', name: 'PATCH 5: model picker options', extra: 'anchor not found' },
    ])).toEqual([
      '  OK   PATCH 1: Agent tool model enum',
      '  SKIP PATCH 6: alias resolver switch — no aliases configured',
      '  FAIL PATCH 5: model picker options — anchor not found',
      'clodex patch: 1 applied, 1 skipped, 1 failed',
      'clodex patch: FAILED patches: PATCH 5: model picker options',
    ]);
  });
});


const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The re-patch tests below all start from the same state: a live binary holding
 * a previous clodex patch, plus an ESTABLISHED pristine backup — content-addressed
 * (so no version probe is needed to trust it) and recorded in the manifest. That
 * is what makes `applyPatch` plan a `restore`, i.e. seed the candidate from the
 * backup rather than from the patched binary. Spelling it out matters: with a
 * manifest that does not identify the live bytes as clodex's own patch, the
 * planner would fall through to inspecting them and could snapshot a PATCHED
 * binary as "pristine" — the exact thing the backup rules exist to prevent.
 */
const PATCHED_BINARY = 'previously-patched-native';
const PRISTINE_BINARY = 'pristine-native';
const PRISTINE_BACKUP_NAME = `claude-test-version-${digestOf(PRISTINE_BINARY).slice(0, 16)}.orig`;

function priorPatchManifest(binaryPath: string, backupPath: string): PatchManifest {
  return {
    binaryPath,
    claudeVersion: 'test-version',
    configHash: 'previous-config-hash',
    patchedSize: Buffer.byteLength(PATCHED_BINARY),
    patchedSha256: digestOf(PATCHED_BINARY),
    backupPath,
    pristineSha256: digestOf(PRISTINE_BINARY),
    patchedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('applyPatch', () => {
  it('does not write the binary or a current manifest when effort anchors fail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-effort-anchor-failure-'));
    const binaryPath = join(dir, 'claude');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    writeFileSync(binaryPath, 'pristine-native');
    process.env.CLODEX_HOME = join(dir, 'app-home');
    process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => {
        expect(path).not.toBe(binaryPath);
        expect(readFileSync(path, 'utf8')).toBe('pristine-native');
        return {
          path,
          version: 'test-version',
          kind: 'native',
        };
      },
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_CORE_FIXTURE);

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('required effort patches failed');
      expect(outcome.detailLines).toContain(
        'clodex patch: FAILED patches: PATCH 8a: effort capability; '
          + 'PATCH 8b: xhigh effort capability; '
          + 'PATCH 8c: max effort capability; PATCH 9: default effort',
      );
      expect(tweakccMocks.writeContent).not.toHaveBeenCalled();
      expect(readFileSync(binaryPath, 'utf8')).toBe('pristine-native');
      expect(existsSync(getPatchManifestPath())).toBe(false);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the working binary and manifest when a re-patch fails validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-validation-failure-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => {
        expect(path).not.toBe(binaryPath);
        expect(readFileSync(path, 'utf8')).toBe('pristine-native');
        return {
          path,
          version: 'test-version',
          kind: 'native',
        };
      },
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_CORE_FIXTURE);

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('required effort patches failed');
      expect(tweakccMocks.writeContent).not.toHaveBeenCalled();
      expect(readFileSync(binaryPath, 'utf8')).toBe('previously-patched-native');
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(getPatchManifestPath(), 'utf8')).toBe(previousManifest);
      expect(readFileSync(join(tweakccHome, 'native-binary.backup'), 'utf8')).toBe('pristine-native');
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the working binary and manifest when candidate repacking fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-write-failure-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({
        path,
        version: 'test-version',
        kind: 'native',
      }),
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_FIXTURE);
    tweakccMocks.writeContent.mockRejectedValue(new Error('candidate repack failed'));

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('candidate repack failed');
      expect(tweakccMocks.writeContent).toHaveBeenCalledOnce();
      expect(readFileSync(binaryPath, 'utf8')).toBe('previously-patched-native');
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(getPatchManifestPath(), 'utf8')).toBe(previousManifest);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('publishes the replacement and updates the manifest after a successful re-patch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-success-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    const replacement = 'newly-patched-native';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({
        path,
        version: 'test-version',
        kind: 'native',
      }),
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_FIXTURE);
    tweakccMocks.writeContent.mockImplementation(
      async ({ path }: { path: string }) => {
        writeFileSync(path, replacement);
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      const manifestBytes = readFileSync(getPatchManifestPath(), 'utf8');
      const manifest = JSON.parse(manifestBytes) as PatchManifest;
      expect(outcome.ok).toBe(true);
      expect(readFileSync(binaryPath, 'utf8')).toBe(replacement);
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(join(tweakccHome, 'native-binary.backup'), 'utf8')).toBe('pristine-native');
      expect(manifestBytes).not.toBe(previousManifest);
      expect(manifest).toMatchObject({
        binaryPath,
        claudeVersion: 'test-version',
        configHash: 'desired-config-hash',
        patchedSize: Buffer.byteLength(replacement),
        patchedSha256: createHash('sha256').update(replacement).digest('hex'),
        backupPath: pristinePath,
      });
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A failed sign or verify must leave the installed binary and manifest untouched on both
  // the bundle repack and tweakcc's single-module fallback path.
  it.each([
    ['sign', 'bundle'], ['verify', 'bundle'],
    ['sign', 'fallback'], ['verify', 'fallback'],
  ] as const)(
    'refuses to publish a Mach-O when codesign %s fails via %s', async (failing, layout) => {
      const dir = mkdtempSync(join(tmpdir(), 'clodex-signing-failure-'));
      const binaryPath = join(dir, 'claude');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const previousAppHome = process.env.CLODEX_HOME;
      const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
      const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude('test-version', [
        { name: '/$bunfs/root/cli', contents: CLAUDE_FIXTURE },
        { name: '/$bunfs/root/image-processor.js', contents: layout === 'fallback'
          ? `native helper${BUNDLE_MODULE_SEPARATOR}` : 'native helper' },
      ])]);
      mkdirSync(join(dir, 'tweakcc-home'));
      writeFileSync(binaryPath, pristine, { mode: 0o755 });
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      process.env.CLODEX_HOME = dir;
      process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');

      tweakccMocks.tryDetectInstallation.mockReset().mockImplementation(
        async ({ path }: { path: string }) => ({ path, version: 'test-version', kind: 'native' }),
      );
      tweakccMocks.readContent.mockReset().mockImplementation(async ({ path }: { path: string }) => {
        const parsed = parseBunBlob(readFileSync(path));
        const index = parsed.names.findIndex(tweakccRecognizesModuleName);
        if (index < 0) throw new Error('tweakcc could not read the entry module');
        return parsed.contents[index]!;
      });
      tweakccMocks.writeContent.mockReset().mockImplementation(
        async ({ path }: { path: string }, content: string) => {
          const parsed = parseBunBlob(readFileSync(path));
          writeFileSync(path, Buffer.concat([MACHO_MAGIC, rebuildFakeNativeClaude(
            readFileSync(path), 'test-version',
            (index, previous) => tweakccRecognizesModuleName(parsed.names[index]!)
              ? content : previous,
          )]), { mode: 0o755 });
        },
      );
      vi.mocked(execFileSync).mockReset().mockImplementation(((command: string, args: string[]) => {
        if (command === 'codesign' && (args[0] === '--verify') === (failing === 'verify')) {
          throw Object.assign(new Error('fake codesign exited 42'), { status: 42 });
        }
        return '';
      }) as unknown as typeof execFileSync);

      try {
        const outcome = await applyPatch(binaryPath, 'test-version', {
          config: { 'clodex:test:extended': { alias: 'extended' } },
          unknownWindows: [],
        }, 'desired-config-hash', { trace: false, manifest: null });
        expect(outcome.ok).toBe(false);
        expect(outcome.message).toContain(`Mach-O signing or verification failed for ${binaryPath}:`);
        expect(outcome.message).toContain('fake codesign exited 42');
        expect(outcome.message).toContain('Claude Code was left unchanged.');
        expect(tweakccMocks.readContent).toHaveBeenCalledTimes(layout === 'fallback' ? 1 : 0);
        expect(readFileSync(binaryPath)).toEqual(pristine);
        expect(existsSync(getPatchManifestPath())).toBe(false);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
        else process.env.CLODEX_HOME = previousAppHome;
        if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
        else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(['claude', '2.1.281'])('refuses an unknown entry before tweakcc detection (%s install)', async filename => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-unknown-entry-'));
    const binaryPath = join(dir, filename);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude('test-version', [
      { name: '/$bunfs/root/entry', contents: CLAUDE_FIXTURE },
      { name: '/$bunfs/root/image-processor.js', contents: 'native helper' },
    ])]);
    mkdirSync(join(dir, 'tweakcc-home'));
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');
    tweakccMocks.tryDetectInstallation.mockReset().mockRejectedValue(new Error('tweakcc extraction failed'));
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();

    try {
      const outcome = await applyPatch(binaryPath, 'test-version', {
        config: { 'clodex:test:extended': { alias: 'extended' } },
        unknownWindows: [],
      }, 'desired-config-hash', { trace: false, manifest: null });
      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('entry module "/$bunfs/root/entry" is not recognized by tweakcc');
      expect(outcome.message).toContain('Update clodex and try again. Claude Code was left unchanged.');
      expect(tweakccMocks.tryDetectInstallation).not.toHaveBeenCalled();
      expect(readFileSync(binaryPath)).toEqual(pristine);
      expect(existsSync(getPatchManifestPath())).toBe(false);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a recognized sibling when the entry itself has an unknown name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-sibling-entry-'));
    const binaryPath = join(dir, 'claude');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude('test-version', [
      { name: '/$bunfs/root/entry', contents: CLAUDE_FIXTURE },
      { name: '/$bunfs/root/claude', contents: 'recognized sibling' },
    ])]);
    mkdirSync(join(dir, 'tweakcc-home'));
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');
    tweakccMocks.tryDetectInstallation.mockReset().mockRejectedValue(new Error('tweakcc extraction failed'));
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();

    try {
      const outcome = await applyPatch(binaryPath, 'test-version', {
        config: { 'clodex:test:extended': { alias: 'extended' } },
        unknownWindows: [],
      }, 'desired-config-hash', { trace: false, manifest: null });
      expect(tweakccMocks.tryDetectInstallation).toHaveBeenCalledOnce();
      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('tweakcc extraction failed');
      expect(readFileSync(binaryPath)).toEqual(pristine);
      expect(existsSync(getPatchManifestPath())).toBe(false);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses if a candidate loses its writable name after the seed check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-entry-after-seed-'));
    const binaryPath = join(dir, 'claude');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude('test-version', [
      { name: '/$bunfs/root/cli', contents: CLAUDE_FIXTURE },
      { name: '/$bunfs/root/image-processor.js', contents: 'native helper' },
    ])]);
    const patched = Buffer.from('previously-patched-native');
    const backupPath = join(dir, 'tweakcc-home',
      `claude-test-version-${createHash('sha256').update(pristine).digest('hex').slice(0, 16)}.orig`);
    mkdirSync(join(dir, 'tweakcc-home'));
    writeFileSync(binaryPath, patched, { mode: 0o755 });
    writeFileSync(backupPath, pristine);
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');
    tweakccMocks.tryDetectInstallation.mockReset().mockImplementation(
      async ({ path }: { path: string }) => {
        // Simulate a change between the early seed check and the publish-time writable check.
        const table = readBunModuleTable(path)!;
        const candidate = readFileSync(path);
        candidate.write('/$bunfs/root/foo', table.offsets[table.entryPointId]!);
        writeFileSync(path, candidate);
        return { path, version: 'test-version', kind: 'native' };
      },
    );
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();

    try {
      const outcome = await applyPatch(binaryPath, 'test-version', {
        config: { 'clodex:test:extended': { alias: 'extended' } },
        unknownWindows: [],
      }, 'desired-config-hash', { trace: false, manifest: {
        binaryPath,
        claudeVersion: 'test-version',
        configHash: 'previous-config-hash',
        patchedSize: patched.length,
        patchedSha256: createHash('sha256').update(patched).digest('hex'),
        backupPath,
        pristineSha256: createHash('sha256').update(pristine).digest('hex'),
        patchedAt: '2026-01-01T00:00:00.000Z',
      } });
      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('no module of the patch candidate carries a name tweakcc can write to');
      expect(readFileSync(binaryPath)).toEqual(patched);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * tweakcc 4.3.3 recognizes Claude Code's /cli entry directly. Drive the patcher with a
   * renamed-entry binary and a name-selecting tweakcc stand-in, including the repack.
   */
  it('patches a renamed /cli entry directly without modifying the pristine backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-entry-module-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const RENAMED_ENTRY = '/$bunfs/root/cli';
    const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude('test-version', [
      { name: RENAMED_ENTRY, contents: CLAUDE_FIXTURE },
      { name: '/$bunfs/root/image-processor.js', contents: 'native helper' },
    ])]);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(execFileSync).mockReset().mockImplementation((() => '') as unknown as typeof execFileSync);
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({ path, version: 'test-version', kind: 'native' }),
    );
    tweakccMocks.readContent.mockImplementation(async ({ path }: { path: string }) => {
      const parsed = parseBunBlob(readFileSync(path));
      const index = parsed.names.findIndex(tweakccRecognizesModuleName);
      if (index < 0) {
        throw new Error(`Failed to extract JavaScript from native installation: ${path}`);
      }
      return parsed.contents[index]!;
    });
    tweakccMocks.writeContent.mockImplementation(
      async ({ path }: { path: string }, content: string) => {
        const parsed = parseBunBlob(readFileSync(path));
        const target = parsed.names.findIndex(tweakccRecognizesModuleName);
        writeFileSync(
          path,
          Buffer.concat([MACHO_MAGIC, rebuildFakeNativeClaude(
            readFileSync(path),
            'test-version',
            (index, previous) => (index === target ? content : previous),
          )]),
          { mode: 0o755 },
        );
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok).toBe(true);
      const published = parseBunBlob(readFileSync(binaryPath));
      // The published binary must carry Claude Code's own module name: its sibling native modules
      // resolve against the entry module's directory.
      expect(published.names[published.entryPointId]).toBe(RENAMED_ENTRY);
      expect(published.names.some(name => name.includes('clodex'))).toBe(false);
      // ...and the bundle inside it must actually be the patched one, not just a repacked stub.
      expect(published.contents[published.entryPointId]).toContain('/*ccpatch:');
      expect(published.contents[published.entryPointId]).not.toBe(CLAUDE_FIXTURE);
      // The untouched sibling survives the round trip.
      expect(published.contents[1]).toBe('native helper');

      // The pristine backup is the install's own bytes, not a shimmed or re-signed variant.
      const backup = readFileSync(join(tweakccHome, 'native-binary.backup'));
      expect(backup.equals(pristine)).toBe(true);
      const manifest = JSON.parse(readFileSync(getPatchManifestPath(), 'utf8')) as PatchManifest;
      expect(readFileSync(manifest.backupPath).equals(pristine)).toBe(true);
      expect(manifest.pristineSha256).toBe(createHash('sha256').update(pristine).digest('hex'));

      // Sign and verify after the repack, never during the pristine read. A signature written
      // during extraction would change the content-addressed backup above.
      const signings = vi.mocked(execFileSync).mock.calls.filter(([command]) => command === 'codesign');
      expect(signings.map(([, args]) => args)).toEqual([
        ['-s', '-', '-f', expect.any(String)],
        ['--verify', '--strict', expect.any(String)],
      ]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Claude Code 2.1.242 code-split its bundle. What used to be one module became a small entry that
   * imports ~1,370 `chunk-*.js` siblings, and tweakcc reads and writes only the module it
   * recognizes by name — so `clodex patch` saw a stub with none of its anchors in it and PATCH 1
   * failed on every platform and every executable format at once.
   *
   * The stand-in below reproduces the shape exactly, including the part that makes the write hard:
   * `writeContent` puts the WHOLE buffer into the one module it recognizes, whatever that buffer
   * is. Since the write stopped rebuilding the blob that buffer is a placeholder, and the patched
   * sources are published over it — so a regression that drops the publish leaves the entry module
   * holding the placeholder rather than its patched source, which the entry assertion below
   * catches.
   */
  it('patches a code-split binary whose anchors live in chunks tweakcc never returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-split-bundle-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const pristine = Buffer.concat([MACHO_MAGIC, buildFakeNativeClaude(
      'test-version',
      CLAUDE_SPLIT_MODULES,
      { entryPointId: CLAUDE_SPLIT_ENTRY_ID },
    )]);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(execFileSync).mockReset();
    // What the binary looked like at the moment it was signed. A signature taken BEFORE the
    // pointer edit covers bytes the published file no longer has, and macOS refuses to start it —
    // a failure that counting `codesign` calls cannot see, because the count is the same.
    let signedBytes: Buffer | null = null;
    vi.mocked(execFileSync).mockImplementation(((command: string, args: string[]) => {
      if (command === 'codesign') signedBytes = readFileSync(args[args.length - 1]!);
      return '';
    }) as unknown as typeof execFileSync);
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({ path, version: 'test-version', kind: 'native' }),
    );
    tweakccMocks.readContent.mockImplementation(async ({ path }: { path: string }) => {
      const parsed = parseBunBlob(readFileSync(path));
      const index = parsed.names.findIndex(tweakccRecognizesModuleName);
      if (index < 0) {
        throw new Error(`Failed to extract JavaScript from native installation: ${path}`);
      }
      return parsed.contents[index]!;
    });
    tweakccMocks.writeContent.mockImplementation(
      async ({ path }: { path: string }, content: string) => {
        const parsed = parseBunBlob(readFileSync(path));
        writeFileSync(
          path,
          Buffer.concat([MACHO_MAGIC, rebuildFakeNativeClaude(
            readFileSync(path),
            'test-version',
            // EVERY recognized module, exactly as tweakcc does — it has no way to say "this one".
            (index, previous) => (tweakccRecognizesModuleName(parsed.names[index]!)
              ? content
              : previous),
          )]),
          { mode: 0o755 },
        );
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              context: 272_000,
              display: 'Extended (test)',
              effort: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'high' },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok ? 'ok' : outcome.message).toBe('ok');

      const published = parseBunBlob(readFileSync(binaryPath));
      expect(published.names[published.entryPointId]).toBe('/$bunfs/root/cli');
      // Every chunk got its OWN patch — the enum in one module, the alias resolver in another,
      // the context and effort tables in a third.
      expect(published.contents[0]).toContain('"extended"');
      expect(published.contents[0]).toContain('Additional custom models: extended = Extended (test).');
      expect(published.contents[2]).toContain('case"extended":return "extended";');
      expect(published.contents[6]).toContain('/*ccpatch:ctx*/');
      expect(published.contents[6]).toContain('/*ccpatch:effort*/');
      // ...and the entry module is still the entry module, not every chunk concatenated into it.
      expect(published.contents[CLAUDE_SPLIT_ENTRY_ID])
        .toBe(CLAUDE_SPLIT_MODULES[CLAUDE_SPLIT_ENTRY_ID]!.contents);
      // The modules Bun does not execute as JavaScript are untouched — including the vendored one
      // at index 1 that carries a copy of the enum anchor. Patch it and the anchor matches twice
      // and the whole patch refuses, which is the only thing keeping the bundle selection honest.
      // Index 5 is different in kind: a real JavaScript helper that IS in the bundle and carries a
      // near-miss, so it proves the transforms left it alone rather than that it was excluded.
      for (const untouched of [1, 4, 5]) {
        expect(published.contents[untouched]).toBe(CLAUDE_SPLIT_MODULES[untouched]!.contents);
      }

      // The pristine backup is the install's own bytes, never re-signed during extraction.
      expect(readFileSync(join(tweakccHome, 'native-binary.backup')).equals(pristine)).toBe(true);
      // Sign and verify the fully repointed binary before publication.
      const signings = vi.mocked(execFileSync).mock.calls.filter(([command]) => command === 'codesign');
      expect(signings.map(([, args]) => args)).toEqual([
        ['-s', '-', '-f', expect.any(String)],
        ['--verify', '--strict', expect.any(String)],
      ]);
      expect(signedBytes).not.toBeNull();
      const atSigning = parseBunBlob(signedBytes!);
      expect(atSigning.contents[0]).toContain('"extended"');
      expect(atSigning.contents[CLAUDE_SPLIT_ENTRY_ID])
        .toBe(CLAUDE_SPLIT_MODULES[CLAUDE_SPLIT_ENTRY_ID]!.contents);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The ELF half of the same write path. A Bun standalone ELF keeps its blob's address in an
   * 8-byte global; tweakcc's repack moves the blob and rewrites that global, but finds it by
   * scanning only 16384-aligned addresses. Claude Code 2.1.257 moved it off a boundary on all four
   * ELF builds and the repack threw, so `clodex patch` failed there while macOS and Windows — which
   * assign the section in place and rewrite no pointer — stayed green.
   *
   * `src/bun-compiled-pointer.ts` has its own tests. This one exists because those call it
   * directly: every other fake install in this file starts with a `#!/bin/sh` shim, so the module
   * is a silent no-op and BOTH production call sites could be deleted with the suite green.
   */
  it('repoints the ELF blob pointer that tweakcc cannot find on its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-elf-pointer-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const pristine = buildFakeElfClaude(CLAUDE_SPLIT_MODULES, { entryPointId: CLAUDE_SPLIT_ENTRY_ID });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(execFileSync).mockReset();
    vi.mocked(execFileSync).mockImplementation((() => '') as unknown as typeof execFileSync);
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;

    // Where the fixture's repack relocates the blob to. Any address the pristine binary does not
    // already carry will do; the point is that the published global must end up holding THIS.
    const RELOCATED_BUN_ADDR = 0x900000;

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({ path, version: 'test-version', kind: 'native' }),
    );
    tweakccMocks.readContent.mockImplementation(async ({ path }: { path: string }) => {
      const parsed = parseBunBlob(readFileSync(path));
      const index = parsed.names.findIndex(tweakccRecognizesModuleName);
      if (index < 0) throw new Error(`Failed to extract JavaScript from native installation: ${path}`);
      return parsed.contents[index]!;
    });
    // Throws exactly as `repackELFSection` throws when its strided scan finds nothing, so a fixture
    // that stopped reproducing 2.1.257 fails loudly instead of passing for the wrong reason.
    tweakccMocks.writeContent.mockImplementation(
      async ({ path }: { path: string }, content: string) => {
        const parsed = parseBunBlob(readFileSync(path));
        writeFileSync(
          path,
          repackFakeElfClaude(
            readFileSync(path),
            (index, previous) => (tweakccRecognizesModuleName(parsed.names[index]!) ? content : previous),
            RELOCATED_BUN_ADDR,
          ),
          { mode: 0o755 },
        );
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: { 'clodex:test:extended': { alias: 'extended', context: 272_000, display: 'Extended (test)' } },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok ? 'ok' : outcome.message).toBe('ok');

      const published = readFileSync(binaryPath);
      // The real global holds the relocated address. Read at its FILE OFFSET, which the fixture
      // keeps distinct from its virtual address — the two are 0x202000 apart on a real linux-x64.
      expect(published.readBigUInt64LE(ELF_POINTER_OFFSET)).toBe(BigInt(RELOCATED_BUN_ADDR));
      // ...and the slot the stand-in borrowed holds what it held before, byte for byte.
      expect(published.readBigUInt64LE(ELF_STAND_IN_OFFSET))
        .toBe(pristine.readBigUInt64LE(ELF_STAND_IN_OFFSET));
      // The patch itself still landed, so this is not passing on a binary nothing was done to.
      expect(parseBunBlob(published).contents[0]).toContain('"extended"');
      expect(parseBunBlob(published).contents[6]).toContain('/*ccpatch:ctx*/');
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The same thing on the OTHER write path. `applyPatch` falls back to tweakcc's single-module
   * write whenever `readClaudeBundle` returns null — an npm `cli.js` install, or a blob whose
   * modules do not round-trip. An npm install is not an ELF, so the stand-in is a no-op there and
   * that call site could be deleted with everything else still green; this is the case where the
   * fallback and a native ELF meet, which is what makes it a second call site rather than a
   * decoration.
   */
  it('repoints the ELF blob pointer on the single-module write path too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-elf-fallback-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    // Loader 5 is a vendored asset, not JavaScript Bun executes, so `readClaudeBundle` finds no
    // bundle at all and returns null — which is what selects the fallback write.
    const modules = [{ name: '/$bunfs/root/src/entrypoints/cli.js', contents: CLAUDE_FIXTURE, loader: 5 }];
    const pristine = buildFakeElfClaude(modules);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(execFileSync).mockReset();
    vi.mocked(execFileSync).mockImplementation((() => '') as unknown as typeof execFileSync);
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, pristine, { mode: 0o755 });
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;

    const RELOCATED_BUN_ADDR = 0x900000;

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({ path, version: 'test-version', kind: 'native' }),
    );
    tweakccMocks.readContent.mockImplementation(
      async ({ path }: { path: string }) => parseBunBlob(readFileSync(path)).contents[0]!,
    );
    tweakccMocks.writeContent.mockImplementation(
      async ({ path }: { path: string }, content: string) => {
        writeFileSync(
          path,
          repackFakeElfClaude(readFileSync(path), () => content, RELOCATED_BUN_ADDR),
          { mode: 0o755 },
        );
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: { 'clodex:test:extended': { alias: 'extended', context: 272_000, display: 'Extended (test)' } },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok ? 'ok' : outcome.message).toBe('ok');

      const published = readFileSync(binaryPath);
      expect(published.readBigUInt64LE(ELF_POINTER_OFFSET)).toBe(BigInt(RELOCATED_BUN_ADDR));
      expect(published.readBigUInt64LE(ELF_STAND_IN_OFFSET))
        .toBe(pristine.readBigUInt64LE(ELF_STAND_IN_OFFSET));
      // Went through the fallback, and the patch landed in the one module tweakcc names.
      expect(parseBunBlob(published).contents[0]).toContain('"extended"');
      expect(parseBunBlob(published).contents[0]).toContain('/*ccpatch:ctx*/');
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


function runPatchScript(config: Parameters<typeof applyClodexPatches>[1], source = CLAUDE_FIXTURE): string {
  return applyClodexPatches(source, config).content;
}

function executeChildEnv(
  source: string,
  env: NodeJS.ProcessEnv,
  extraEnv: NodeJS.ProcessEnv = {},
  settingsEnvForChildren: NodeJS.ProcessEnv = {},
  // 2.1.304's optional base env parameter; earlier fixtures take no parameter and ignore it.
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const declaration = source
    .split('\n')
    .find(line => line.startsWith('function childEnv('));
  expect(declaration).toBeDefined();
  const childEnv = Function(
    'process',
    'extra',
    'flag',
    'remote',
    // Only the 2.1.228-, 2.1.239- and 2.1.260-shaped fixtures read this; the base
    // fixture ignores it. `getExtra` is the fixture's stand-in for the optional
    // registry call; `getAgentProxyEnv` is the real property name every measured
    // builder from 2.1.246 on spells inline, and what the anchor's head pins on.
    'settings',
    // The typed env accessor 2.1.260 reads the remote-mode flag from instead of
    // `process.env`. Empty, so remote mode is off exactly as `flag` reports.
    'accessor',
    `${declaration};return childEnv;`,
  )(
    { env },
    () => extraEnv,
    () => false,
    () => ({}),
    {
      settingsColorEnv: {},
      // 2.1.290's settings env for children, laid over the base copy before the passthrough.
      settingsEnvForChildren,
      getExtra: () => extraEnv,
      getAgentProxyEnv: () => extraEnv,
    },
    {},
  ) as (base?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  return childEnv(baseEnv);
}

type CapabilityFunctionName = 'OI' | 'I_e' | 'eqe';

function executeCapability(
  source: string,
  functionName: CapabilityFunctionName,
  modelId: string,
  nativeFallback: boolean,
  denied = false,
): boolean {
  const declaration = source
    .split('\n')
    .find(line => line.startsWith(`function ${functionName}(`));
  expect(declaration).toBeDefined();
  const capability = Function(
    'SNr',
    'Ede',
    'proxyMode',
    `${declaration};return ${functionName};`,
  )(
    () => denied,
    () => undefined,
    () => nativeFallback,
  ) as (id: string) => boolean;
  return capability(modelId);
}

function executeDefaultEffort(
  source: string,
  modelId: string,
  nativeDefault: string,
): string {
  const declaration = source
    .split('\n')
    .find(line => line.startsWith('function ait('));
  expect(declaration).toBeDefined();
  const defaultEffort = Function(
    'lo',
    'ww',
    `${declaration};return ait;`,
  )(
    (id: string) => id,
    () => ({ default_effort: nativeDefault }),
  ) as (id: string) => string;
  return defaultEffort(modelId);
}

/**
 * Run the patched /model picker builder and return the option values it yields.
 * Reading the injected snippet is not evidence it runs: the snippet names the
 * options array, and a build that calls that array something other than `e` is
 * exactly where a hardcoded name becomes a ReferenceError inside the picker.
 */
function executePicker(source: string, functionName = 'opts'): string[] {
  // Sliced by brace matching, not by line prefix: the decoy fixture puts a second
  // function on the same line as the real one.
  const start = source.indexOf(`function ${functionName}(`);
  expect(start, `${functionName} present`).toBeGreaterThan(-1);
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  expect(end, `${functionName} is balanced`).toBeGreaterThan(start);
  const declaration = source.slice(start, end);
  const build = Function(
    'cur',
    'Dlh',
    `${declaration};return ${functionName};`,
  )(
    () => 'opus',
    (options: { value: string }[], name: string) => options.push({ value: name }),
  ) as (options: { value: string }[], ctx: unknown, current: unknown) => { value: string }[];
  return build([], 'ctx', 'opus').map(option => option.value);
}

const CAPABILITY_GATES: Array<{
  name: string;
  functionName: CapabilityFunctionName;
}> = [
  { name: 'base effort', functionName: 'OI' },
  { name: 'xhigh effort', functionName: 'I_e' },
  { name: 'max effort', functionName: 'eqe' },
];

describe('patch script identity naming', () => {
  const config = {
    'clodex:openai-oauth:gpt-5.6-sol': {
      alias: 'sol',
      context: 272_000,
      display: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
      effort: {
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'medium',
      },
    },
    'clodex:openai:mystery': { context: 128_000, display: 'Mystery (OpenAI)' },
  };

  const capabilityConfig = {
    'clodex:openai:gpt-5.5': {
      alias: 'standard',
      effort: {
        levels: ['low', 'medium', 'high'],
        defaultLevel: 'high',
      },
    },
    'clodex:openai:gpt-5.6-sol': {
      alias: 'extended',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'high',
      },
    },
    'clodex:openai:no-effort': {
      alias: 'disabled',
    },
  };

  function runCapabilityPatch(): string {
    return runPatchScript(capabilityConfig, CLAUDE_PROXY_EFFORT_FIXTURE);
  }

  it('injects the ALIAS — not the canonical id — as the model identity', () => {
    const out = runPatchScript(config);

    // PATCH 1: Agent-tool zod enum (the same enum agent/skill `model:` frontmatter
    // is validated against) gets "sol", never the canonical id.
    expect(out).toContain('.enum(["sonnet","opus","haiku","fable","sol","clodex:openai:mystery"]).optional().describe(');
    // PATCH 3: known-alias validator list.
    expect(out).toContain('["sonnet","opus","haiku","fable","opusplan","sol","clodex:openai:mystery"]');
    // The aliased model's canonical id never appears as an identity in either
    // list (it survives only as an extra key in the context table).
    expect(out).not.toMatch(/\.enum\(\[[^\]]*gpt-5\.6-sol/);
    expect(out).not.toMatch(/KNOWN=\[[^\]]*gpt-5\.6-sol/);
  });

  it('resolves an alias to ITSELF so the sent name and the context-map key stay identical', () => {
    const out = runPatchScript(config);
    // PATCH 6 must emit the case (not skip it — default: returns null) but map
    // the alias to itself rather than to the canonical id.
    expect(out).toContain('case"sol":return "sol";');
    expect(out).not.toContain('case"sol":return "clodex:openai-oauth:gpt-5.6-sol"');
  });

  it('keys the context-window table by the alias (and still by the canonical id)', () => {
    const out = runPatchScript(config);
    const table = out.match(/\/\*ccpatch:ctx\*\/var _ccw=\((\{[^}]*\})\)/)?.[1];
    expect(table).toBeTruthy();
    const parsed = JSON.parse(table!) as Record<string, number>;
    expect(parsed['sol']).toBe(272_000);
    expect(parsed['clodex:openai-oauth:gpt-5.6-sol']).toBe(272_000);
    expect(parsed['clodex:openai:mystery']).toBe(128_000);
  });

  it('enables GPT-5.6 effort, xhigh, max, and the native high default for its alias', () => {
    const out = runPatchScript(config);
    expect(out).toContain('/*ccpatch:effort*/');
    expect(out).toContain('/*ccpatch:xhigh-effort*/');
    expect(out).toContain('/*ccpatch:max-effort*/');
    expect(out).toContain('/*ccpatch:default-effort*/');
    expect(out).toContain('"sol":"high"');
  });

  it.each([
    {
      name: 'base only',
      levels: ['low', 'medium', 'high'],
      xhigh: false,
      max: false,
    },
    {
      name: 'xhigh',
      levels: ['low', 'medium', 'high', 'xhigh'],
      xhigh: true,
      max: false,
    },
    {
      name: 'max',
      levels: ['low', 'medium', 'high', 'max'],
      xhigh: false,
      max: true,
    },
  ])('exposes $name effort capabilities independently', ({ levels, xhigh, max }) => {
    const out = runPatchScript({
      'clodex:openai:reasoning-model': {
        effort: { levels, defaultLevel: 'high' },
      },
    });
    expect(out).toContain('/*ccpatch:effort*/');
    expect(out).toContain('/*ccpatch:default-effort*/');
    const xhighVerdicts = out.match(
      /\/\*ccpatch:xhigh-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/,
    )?.[1];
    const maxVerdicts = out.match(
      /\/\*ccpatch:max-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/,
    )?.[1];
    expect(JSON.parse(xhighVerdicts!)).toEqual({
      'clodex:openai:reasoning-model': xhigh,
      'clodex:openai:reasoning-model[1m]': xhigh,
    });
    expect(JSON.parse(maxVerdicts!)).toEqual({
      'clodex:openai:reasoning-model': max,
      'clodex:openai:reasoning-model[1m]': max,
    });
  });

  it.each([
    { name: 'xhigh effort', functionName: 'I_e' as const },
    { name: 'max effort', functionName: 'eqe' as const },
  ])('overrides native true with an explicit false $name verdict', ({ functionName }) => {
    expect(executeCapability(runCapabilityPatch(), functionName, 'standard', true)).toBe(false);
  });

  it.each(CAPABILITY_GATES)(
    'overrides native false with an explicit true $name verdict',
    ({ functionName }) => {
      expect(executeCapability(runCapabilityPatch(), functionName, 'extended', false)).toBe(true);
      expect(executeCapability(runCapabilityPatch(), functionName, 'extended[1m]', false)).toBe(true);
    },
  );

  it.each(CAPABILITY_GATES)(
    'keeps configured no-effort identities false at the $name gate',
    ({ functionName }) => {
      const out = runCapabilityPatch();
      expect(executeCapability(out, functionName, 'disabled', true)).toBe(false);
      expect(executeCapability(out, functionName, 'clodex:openai:no-effort', true)).toBe(false);
      expect(executeCapability(out, functionName, 'clodex:openai:no-effort[1m]', true)).toBe(false);
    },
  );

  it.each(CAPABILITY_GATES)(
    'falls through only for an unconfigured identity at the $name gate',
    ({ functionName }) => {
      const out = runCapabilityPatch();
      expect(executeCapability(out, functionName, 'unconfigured', false)).toBe(false);
      expect(executeCapability(out, functionName, 'unconfigured', true)).toBe(true);
    },
  );

  it.each(['constructor', 'toString', '__proto__'])(
    'falls through for unconfigured object prototype identity %s',
    modelId => {
      const out = runCapabilityPatch();
      for (const { functionName } of CAPABILITY_GATES) {
        expect(executeCapability(out, functionName, modelId, false)).toBe(false);
        expect(executeCapability(out, functionName, modelId, true)).toBe(true);
      }
      expect(executeDefaultEffort(out, modelId, 'medium')).toBe('medium');
    },
  );

  it.each(CAPABILITY_GATES)(
    'keeps the native denylist ahead of the configured $name verdict',
    ({ functionName }) => {
      const out = runCapabilityPatch();
      for (const modelId of ['extended', 'extended[1m]']) {
        expect(executeCapability(
          out,
          functionName,
          modelId,
          false,
          true,
        )).toBe(false);
      }
    },
  );

  it.each([
    'sol',
    'sol[1m]',
    'clodex:openai-oauth:gpt-5.6-sol',
    'clodex:openai-oauth:gpt-5.6-sol[1m]',
  ])('returns high for configured default key %s against native medium', modelId => {
    expect(executeDefaultEffort(runPatchScript(config), modelId, 'medium')).toBe('high');
  });

  it('falls through to the native default for an unconfigured identity', () => {
    expect(executeDefaultEffort(runPatchScript(config), 'unconfigured', 'medium')).toBe('medium');
  });

  // Claude Code 2.1.228 hoisted the settings-colour env into its own declarator
  // inside the child builder's `let` statement, between the first
  // `Object.keys(...).length>0` binding and the CLAUDE_CODE_REMOTE ternary. An
  // anchor that counted declarators reported "anchor not found", and because
  // PATCH 10 is required, `clodex patch` refused to patch 2.1.228 at all.
  const CLAUDE_FIXTURE_228 = CLAUDE_FIXTURE.replace(
    'let e=extra(),t=Object.keys(e).length>0,n=Object.keys(e).length>0,',
    'let e=extra(),t=Object.keys(e).length>0,c=settings.settingsColorEnv,n=Object.keys(c).length>0,',
  );

  // Claude Code 2.1.239 moved BOTH ends of the same builder in one release, and
  // `clodex patch` refused every one of the eight published builds:
  //   * head — the agent-proxy env moved behind an optional call on a registry
  //     lookup (`e.getAgentProxyEnv?.()??{}`) and the settings-colour env became
  //     a DESTRUCTURING declarator, so the opening `let` now carries braces;
  //   * tail — the GitHub-Actions input scrub (``delete v[`INPUT_${k}`]``) that
  //     the anchor ended on was deleted outright.
  const CLAUDE_FIXTURE_239 = CLAUDE_FIXTURE
    .replace(
      'let e=extra(),t=Object.keys(e).length>0,n=Object.keys(e).length>0,',
      'let h=settings,e=h.getExtra?.()??{},t=Object.keys(e).length>0,'
      + '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,',
    )
    .replace('delete v[k],delete v[`INPUT_${k}`];return v}', 'delete v[k];return v}');

  // Claude Code 2.1.260 rewrote the remote-mode check the head anchor ended on.
  // Through 2.1.259 it was a call wrapping a `process.env` read whose result fed a
  // ternary — `<fn>(process.env.CLAUDE_CODE_REMOTE)?` — and the anchor spelled that
  // shape out. 2.1.260 reads the flag off the typed env accessor and compares it
  // inline (`i=a.CLAUDE_CODE_REMOTE===!0`), keeping neither the call nor the
  // `process.env.` prefix, so the anchor found nothing and `clodex patch` refused
  // all eight published builds. Other child-filtering behaviour changed in 2.1.260
  // too; this fixture models only the head shape that caused the failure.
  // The head can now reach `getAgentProxyEnv` instead — the agent-proxy env this
  // builder folds into the child's environment, an unminified property name in
  // every bundle measured so far, though that is an observation and not a promise
  // about future builds — so this fixture must spell the real name, not a stand-in.
  const CLAUDE_FIXTURE_260 = CLAUDE_FIXTURE
    .replace(
      'let e=extra(),t=Object.keys(e).length>0,n=Object.keys(e).length>0,'
      + 's=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};',
      'let h=settings,e=h.getAgentProxyEnv?.()??{},t=Object.keys(e).length>0,'
      + '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,'
      + 'g=accessor.CLAUDE_CODE_REMOTE===!0,s=g?remote():{};',
    )
    .replace('delete v[k],delete v[`INPUT_${k}`];return v}', 'delete v[k];return v}');

  // Two shapes the head must survive, because upstream has already made this exact move
  // once: 2.1.239 turned the settings-colour env — the SIBLING property on the same
  // registry entry the head now pins on — into a destructuring declarator. If
  // `getAgentProxyEnv` follows it, the pin sits inside a `{...}` group, and a run that can
  // only consume a group WHOLE can never stop there. `let{` is the same move again with the
  // pattern first, where the minifier drops the space (each measured Darwin 2.1.260 bundle
  // carries 4784 `let{` occurrences and opens 84 named zero-arg functions `function X(){let{`).
  // Neither shape occurs in the 27 measured bundles; both refuse without the tolerances, and
  // adding them changes nothing on those 27.
  const CLAUDE_FIXTURE_260_DESTRUCTURED = CLAUDE_FIXTURE_260.replace(
    'let h=settings,e=h.getAgentProxyEnv?.()??{},t=Object.keys(e).length>0,'
    + '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,',
    'let h=settings,{getAgentProxyEnv:x,settingsColorEnv:c}=h,e=x?.()??{},'
    + 't=Object.keys(e).length>0,n=Object.keys(c).length>0,',
  );

  const CLAUDE_FIXTURE_260_LET_PATTERN = CLAUDE_FIXTURE_260.replace(
    'let h=settings,e=h.getAgentProxyEnv?.()??{},t=Object.keys(e).length>0,'
    + '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,',
    'let{getAgentProxyEnv:x,settingsColorEnv:c}=settings,e=x?.()??{},'
    + 't=Object.keys(e).length>0,n=Object.keys(c).length>0,',
  );

  // An ARRAY pattern gets the same treatment for the same reason — a minifier drops the
  // space before either kind. Leaving `let[` out would have left the stated rationale
  // half-applied, and every measured 2.1.260 build already opens 17 named zero-arg
  // functions with it.
  const CLAUDE_FIXTURE_260_LET_ARRAY = CLAUDE_FIXTURE_260.replace(
    'let h=settings,e=h.getAgentProxyEnv?.()??{},t=Object.keys(e).length>0,'
    + '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,',
    'let[h]=[settings],{settingsColorEnv:c}=h,e=h.getAgentProxyEnv?.()??{},'
    + 't=Object.keys(e).length>0,n=Object.keys(c).length>0,',
  );

  // Claude Code 2.1.290 restructured the TAIL of the same builder. Through 2.1.289 the
  // statement after the passthrough early-out declared the merged copy first and the
  // builder returned it (`let E={...process.env,...s,...r,...d},…return E}`). 2.1.290
  // lays the settings env for children over a base copy BEFORE the passthrough, then
  // declares an overlay first and the copy second (`let Z={...r,...m},E={...i};…return E}`),
  // so the back-referenced tail looked for `return Z}`, found none, and `clodex patch`
  // refused all eight published builds.
  const CLAUDE_FIXTURE_290 = CLAUDE_FIXTURE_260
    .replace(
      '{settingsColorEnv:c}=h,n=Object.keys(c).length>0,'
      + 'g=accessor.CLAUDE_CODE_REMOTE===!0,s=g?remote():{};',
      '{settingsEnvForChildren:c}=h,n=Object.keys(c).length>0,i=process.env;'
      + 'if(n){i={...process.env};for(let[p,A]of Object.entries(c))i[p]=A}'
      + 'let g=accessor.CLAUDE_CODE_REMOTE===!0,s=g?remote():{};',
    )
    .replace('let v={...process.env,...e,...s};', 'let z={...e,...s},v={...i};Object.assign(v,z);');

  // Claude Code 2.1.304 gave the same builder an optional parameter, a base env the
  // parent's `process.env` is spread over (`function is(e){…i={...e,...process.env}…`),
  // and made the passthrough early-out require it to be absent. The head admitted only a
  // zero-arg `function X(){` and the body check required a literal `{...process.env`, so
  // `clodex patch` refused the release.
  const CLAUDE_FIXTURE_304 = CLAUDE_FIXTURE_290
    .replace('function childEnv(){', 'function childEnv(x){')
    .replace('if(n){i={...process.env};', 'if(n||x!==void 0){i={...x,...process.env};')
    .replace('if(!t&&!n&&!o[0])return process.env;', 'if(x===void 0&&!t&&!n&&!o[0])return process.env;');

  // The copy is preferred FIRST, so every builder through 2.1.289 binds exactly as before.
  // Here the second declarator is also returned — from a nested block — so taking it first
  // would end the match on that nested `return z}` and the brace walk would refuse.
  const CLAUDE_FIXTURE_290_FIRST_DECLARATOR = CLAUDE_FIXTURE_260.replace(
    'let v={...process.env,...e,...s};',
    'let v={...process.env,...e,...s},z={};if(!u.length){return z}',
  );

  // The tolerated run admits `[^;{}]` characters or one balanced `{...}` group,
  // so it cannot reach out of the `let` statement it starts in — consuming the
  // enclosing function's closing brace would need an UNMATCHED one. Widen it to
  // `[\s\S]` and the anchor starts at the NEAREST preceding function whose head
  // happens to fit, swallowing everything up to the real builder's tail — so a
  // decoy that opens with the same two bindings must not be able to steal the
  // match. Without this fixture the only test that reddens on that mutation is
  // the sha256 transform-source pin, which is a tripwire, not a behavioural test.
  const CLAUDE_FIXTURE_DECOY = CLAUDE_FIXTURE_228.replace(
    'function childEnv(){',
    'function zzDecoy(){let q=extra(),w=Object.keys(q).length>0,z=w?1:2;return z}'
    + 'function childEnv(){',
  );

  it('does not let a preceding decoy with the same opening bindings steal the match', () => {
    expect(CLAUDE_FIXTURE_DECOY, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE_228);

    const out = runPatchScript(config, CLAUDE_FIXTURE_DECOY);

    expect(out.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(out).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    expect(out, 'the decoy is left exactly as it was').toContain(
      'function zzDecoy(){let q=extra(),w=Object.keys(q).length>0,z=w?1:2;return z}',
    );
  });

  it('patches a child builder that declares extra bindings before the remote check', () => {
    expect(CLAUDE_FIXTURE_228, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(CLAUDE_FIXTURE_228, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // The added declarator survives, and the body still reads the local copy.
    expect(result.content).toContain('c=settings.settingsColorEnv');
    expect(result.content).toContain('let v={..._clodexChildEnv,...e,...s}');
  });

  it('restores the original network environment through the extra-binding builder', () => {
    const out = runPatchScript(config, CLAUDE_FIXTURE_228);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://corp-proxy.example:8080',
          NODE_EXTRA_CA_CERTS: null,
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://corp-proxy.example:8080',
    });
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('patches a child builder whose opening let destructures and whose tail lost a scrub', () => {
    expect(CLAUDE_FIXTURE_239, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);
    expect(CLAUDE_FIXTURE_239, 'the 2.1.239 head rewrite must be present')
      .toContain('{settingsColorEnv:c}=h');
    expect(CLAUDE_FIXTURE_239, 'the 2.1.239 tail rewrite must be present')
      .not.toContain('INPUT_$');

    const result = applyClodexPatches(CLAUDE_FIXTURE_239, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // The rewritten head survives verbatim and the body reads the local copy.
    expect(result.content).toContain('let h=settings,e=h.getExtra?.()??{}');
    expect(result.content).toContain('let v={..._clodexChildEnv,...e,...s}');
  });

  it('patches a child builder that reads the remote flag off the typed env accessor', () => {
    expect(CLAUDE_FIXTURE_260, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);
    expect(CLAUDE_FIXTURE_260, 'the 2.1.260 head must spell the real agent-proxy accessor')
      .toContain('e=h.getAgentProxyEnv?.()??{}');
    expect(CLAUDE_FIXTURE_260, 'no `<fn>(process.env.CLAUDE_CODE_REMOTE)?` ternary may survive')
      .not.toContain('(process.env.CLAUDE_CODE_REMOTE)?');

    const result = applyClodexPatches(CLAUDE_FIXTURE_260, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // The accessor read is left alone — it is not a `process.env` read, and
    // CLAUDE_CODE_REMOTE is not one of the network variables clodex reverts.
    expect(result.content).toContain('g=accessor.CLAUDE_CODE_REMOTE===!0');
    expect(result.content).toContain('let v={..._clodexChildEnv,...e,...s}');
  });

  it('restores the original network environment through the typed-accessor builder', () => {
    const env = executeChildEnv(runPatchScript(config, CLAUDE_FIXTURE_260), {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://corp-proxy.example:8080',
          NODE_EXTRA_CA_CERTS: null,
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://corp-proxy.example:8080',
    });
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('patches a child builder that returns a copy declared after an overlay', () => {
    expect(CLAUDE_FIXTURE_290, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE_260);
    expect(CLAUDE_FIXTURE_290, 'the 2.1.290 tail must declare the overlay first')
      .toContain('return process.env;let z={...e,...s},v={...i};');

    const result = applyClodexPatches(CLAUDE_FIXTURE_290, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // Both sides of the settings branch read the restored env, and the tail is intact.
    expect(result.content).toContain('i=_clodexChildEnv;if(n){i={..._clodexChildEnv};');
    expect(result.content).toContain('return _clodexChildEnv;let z={...e,...s},v={...i};');
  });

  // The parent env as clodex's wrapper leaves it: injected proxy and CA, plus the contract
  // recording what they replaced. Shared by the 2.1.290- and 2.1.304-shaped scenarios.
  const injectedContract = JSON.stringify({
    version: 1,
    original: {
      HTTPS_PROXY: 'http://corp-proxy.example:8080',
      NODE_EXTRA_CA_CERTS: null,
    },
    injected: {
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
    },
  });
  const injectedEnv = (): NodeJS.ProcessEnv => ({
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:3457',
    NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
    [NETWORK_ENV_CONTRACT_VAR]: injectedContract,
  });

  describe('through the 2.1.290-shaped builder', () => {
    it('restores the original network environment when no settings env is set', () => {
      const env = executeChildEnv(runPatchScript(config, CLAUDE_FIXTURE_290), injectedEnv());

      expect(env).toMatchObject({ PATH: '/usr/bin', HTTPS_PROXY: 'http://corp-proxy.example:8080' });
      expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
    });

    it('restores it on the settings-env branch and still lays the settings on top', () => {
      const parent = injectedEnv();
      const env = executeChildEnv(
        runPatchScript(config, CLAUDE_FIXTURE_290),
        parent,
        {},
        { FROM_SETTINGS: 'yes' },
      );

      expect(env).toMatchObject({
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://corp-proxy.example:8080',
        FROM_SETTINGS: 'yes',
      });
      expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
      expect(parent, 'the parent environment is never mutated').toEqual(injectedEnv());
    });

    it('keeps a settings-level proxy authoritative over the restore', () => {
      const env = executeChildEnv(
        runPatchScript(config, CLAUDE_FIXTURE_290),
        injectedEnv(),
        {},
        { HTTPS_PROXY: 'http://settings-level.example:9999' },
      );

      expect(env['HTTPS_PROXY']).toBe('http://settings-level.example:9999');
      expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    });
  });

  it('patches a child builder that takes a base env parameter', () => {
    expect(CLAUDE_FIXTURE_304, 'the 2.1.304 head must take a parameter')
      .toContain('function childEnv(x){');
    expect(CLAUDE_FIXTURE_304, 'the 2.1.304 base copy must spread the parameter first')
      .toContain('i={...x,...process.env}');
    expect(CLAUDE_FIXTURE_304, 'no literal `{...process.env` may survive')
      .not.toContain('{...process.env');

    const result = applyClodexPatches(CLAUDE_FIXTURE_304, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(x){/*ccpatch:child-network-env*/');
    expect(result.content).toContain('i={...x,..._clodexChildEnv}');
    expect(result.content).toContain('if(x===void 0&&!t&&!n&&!o[0])return _clodexChildEnv;');
  });

  describe('through the 2.1.304-shaped builder', () => {
    it('restores the original network environment when no base env is passed', () => {
      const env = executeChildEnv(runPatchScript(config, CLAUDE_FIXTURE_304), injectedEnv());

      expect(env).toMatchObject({ PATH: '/usr/bin', HTTPS_PROXY: 'http://corp-proxy.example:8080' });
      expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
    });

    it('lets the restored env win over a base env that carries the injected proxy', () => {
      const parent = injectedEnv();
      const env = executeChildEnv(
        runPatchScript(config, CLAUDE_FIXTURE_304),
        parent,
        {},
        {},
        { FROM_BASE: 'yes', HTTPS_PROXY: 'http://127.0.0.1:3457' },
      );

      expect(env).toMatchObject({
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://corp-proxy.example:8080',
        FROM_BASE: 'yes',
      });
      expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
      expect(parent, 'the parent environment is never mutated').toEqual(injectedEnv());
    });
  });

  // The head admits exactly one plain parameter, the shape every 2.1.304 build has. A wider
  // signature is a shape no build has shown yet, so it refuses loudly rather than binding.
  it('refuses a child builder with two parameters', () => {
    const source = CLAUDE_FIXTURE_304.replace('function childEnv(x){', 'function childEnv(x,y){');
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_304);

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: required patch failed: PATCH 10: child network environment',
    );
  });

  // A one-parameter function that opens with the same agent-proxy read must not steal the
  // match now that the head admits a parameter: the body run cannot cross `}function `.
  it('does not let a preceding one-parameter decoy with the same opening read steal the match', () => {
    const source = CLAUDE_FIXTURE_304.replace(
      'function childEnv(x){',
      'function zzDecoy(h){let e=h.getAgentProxyEnv?.()??{},z=Object.keys(e).length>0;return z}'
      + 'function childEnv(x){',
    );
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_304);

    const out = runPatchScript(config, source);

    expect(out.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(out).toContain('function childEnv(x){/*ccpatch:child-network-env*/');
    expect(out, 'the decoy is left exactly as it was').toContain(
      'function zzDecoy(h){let e=h.getAgentProxyEnv?.()??{},z=Object.keys(e).length>0;return z}',
    );
  });

  it('ties the tail to the FIRST declarator after the passthrough when it is the one returned', () => {
    expect(CLAUDE_FIXTURE_290_FIRST_DECLARATOR, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE_260);

    const result = applyClodexPatches(CLAUDE_FIXTURE_290_FIRST_DECLARATOR, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content).toContain(
      'let v={..._clodexChildEnv,...e,...s},z={};if(!u.length){return z}',
    );
  });

  // The count and the tail must accept the same passthroughs. Here the overlay is built by a
  // call rather than an object literal, which the tail can skip; a count still requiring the
  // FIRST declarator to be `={` sees zero sites and refuses a builder the anchor binds.
  it('patches a builder whose first declarator after the passthrough is a call', () => {
    const source = CLAUDE_FIXTURE_290.replace(
      'let z={...e,...s},v={...i};',
      'let z=Object.assign({},e,s),v={...i};',
    );
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_290);

    const result = applyClodexPatches(source, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content).toContain('return _clodexChildEnv;let z=Object.assign({},e,s),v={...i};');
  });

  // And the converse: a second passthrough the tail could bind must be COUNTED, so it refuses
  // as ambiguous instead of being bound when the real builder's own tail stops matching.
  it('counts a second passthrough whose first declarator is a call', () => {
    const twin = 'function twinEnv(){let e=settings.getAgentProxyEnv?.()??{};if(cond)return process.env;'
      + 'let n=extra(),w={...process.env,...n};delete w.CLAUDE_CODE_OAUTH_TOKEN;return w}';
    const source = CLAUDE_FIXTURE_290
      .replace('let z={...e,...s},v={...i};', 'let z={...e,...s};let v={...i};')
      .replace('function mcpAllow(){', twin + 'function mcpAllow(){');
    expect(source, 'fixture drifted from the shape this test mutates').toContain(twin);

    let thrown: unknown;
    try {
      applyClodexPatches(source, config);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PatchApplyError);
    expect((thrown as PatchApplyError).results.at(-1)).toEqual({
      status: 'FAIL',
      name: 'PATCH 10: child network environment',
      extra: 'child env passthrough appears 2 times (expected 1)',
    });
  });

  it('refuses a returned copy declared outside the statement after the passthrough', () => {
    const source = CLAUDE_FIXTURE_290.replace(
      'let z={...e,...s},v={...i};',
      'let z={...e,...s};let w=0,v={...i};',
    );
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_290);

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: required patch failed: PATCH 10: child network environment',
    );
  });

  it('restores the original network environment through the destructuring builder', () => {
    const env = executeChildEnv(runPatchScript(config, CLAUDE_FIXTURE_239), {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://corp-proxy.example:8080',
          NODE_EXTRA_CA_CERTS: null,
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://corp-proxy.example:8080',
    });
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  // The passthrough early-out identifies the builder, so a bundle carrying two
  // of them means clodex can no longer tell which function it is looking at.
  // `js.match` would silently hand the leftmost one to the anchor.
  it('refuses to guess when a second child-env passthrough appears in the bundle', () => {
    const twin = 'function twinEnv(){if(cond)return process.env;let w={...process.env};return w}';
    const source = CLAUDE_FIXTURE_239.replace('function mcpAllow(){', twin + 'function mcpAllow(){');

    expect(source, 'fixture drifted from the shape this test mutates').toContain(twin);
    // Without the twin the very same fixture patches, so the refusal below is
    // attributable to the second passthrough and not to an unrelated mismatch.
    expect(runPatchScript(config, CLAUDE_FIXTURE_239)).toContain(
      'function childEnv(){/*ccpatch:child-network-env*/',
    );

    let thrown: unknown;
    try {
      applyClodexPatches(source, config);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PatchApplyError);
    expect((thrown as PatchApplyError).message).toBe(
      'clodex patch: required patch failed: PATCH 10: child network environment',
    );
    expect((thrown as PatchApplyError).results.at(-1)).toEqual({
      status: 'FAIL',
      name: 'PATCH 10: child network environment',
      extra: 'child env passthrough appears 2 times (expected 1)',
    });
  });

  // Swallowing a NEIGHBOUR is the other direction, and the `}<space>function`
  // guard in the anchor does not stop it: a neighbour introduced as
  // `};var x=()=>{` never matches that guard. If upstream ever minifies the
  // builder's own `return <copy>}` into the comma form `return f(),<copy>}` —
  // a shape that already occurs 400+ times elsewhere in the real 2.1.239
  // bundle — the lazy tail runs past the true end and rewrites the neighbour's
  // `process.env` to a name that is out of scope there, which throws at
  // runtime. Walking the block is what catches it; without that it reports OK.
  it('refuses to run past the builder into a neighbouring arrow function', () => {
    const source = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'for(let k of u)delete v[k];return finalize(),v};var zzNext=()=>{let v={...process.env};return v}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    expect(source, 'the neighbour must not be introduced by `function`, or the anchor guard hides the case')
      .toContain('};var zzNext=()=>{');

    // Pin the DIRECTION, not just the refusal. Overrunning and truncating are
    // different bugs with different fixes, and the message is the only place a
    // canary report says which one happened.
    expect(() => runPatchScript(config, source)).toThrow(
      /target validation failed: match ends \d+ characters after the end of the function it started in/,
    );
  });

  // The count identifies the builder, so it has to be taken over Claude Code's
  // own bytes. Earlier sites splice the user's model DISPLAY text into the
  // bundle, so counting the partly-patched buffer lets a model label decide
  // whether clodex can patch at all.
  it('counts the passthrough over the release, not over spliced-in model labels', () => {
    const withHostileLabel = {
      'clodex:openai:gpt-5.6-sol': {
        alias: 'sol',
        display: 'Sol )return process.env;let x={ (OpenAI)',
      },
    };

    const out = applyClodexPatches(CLAUDE_FIXTURE_239, withHostileLabel);

    expect(out.content, 'the label really does reach the bundle')
      .toContain(')return process.env;let x={');
    expect(out.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(out.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
  });

  // A `}` inside a string literal is not a closing brace. Counting `{`/`}` as
  // characters says otherwise and refuses a builder clodex can patch perfectly
  // well, so the end-of-function check walks the block instead of tallying.
  it('patches a child builder that carries a closing brace inside a string', () => {
    const source = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'let z="}";for(let k of u)delete v[k];return v}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);

    const result = applyClodexPatches(source, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // The whole function was rewritten: nothing after the string brace kept a
    // live `process.env`, which is what a truncated match would leave behind.
    expect(result.content).toContain('let v={..._clodexChildEnv,...e,...s}');
  });

  // The pair that defeats a character tally: a string brace offsets the `{` of a
  // nested `return <copy>}`, so the tally reads a truncated match as balanced and
  // the patch reports OK while leaving the rest of the function unrewritten.
  it('refuses a truncated match that a brace tally would read as balanced', () => {
    const source = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'let z="}";if(o[0]){return v}for(let k of u)delete v[k];return v}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    // Prove the tally really is fooled, so this test cannot pass for some other
    // reason: over the region a truncated match would capture, `{` and `}` balance.
    const truncated = source.slice(
      source.indexOf('function childEnv(){') + 'function childEnv(){'.length,
      source.indexOf('if(o[0]){return v}') + 'if(o[0]){return v'.length,
    );
    expect([...truncated].reduce((d, c) => d + (c === '{' ? 1 : c === '}' ? -1 : 0), 0)).toBe(0);

    // The mirror of the overrun case above: this one stops SHORT, and the message
    // has to say so.
    expect(() => runPatchScript(config, source)).toThrow(
      /target validation failed: match ends \d+ characters before the end of the function it started in/,
    );
  });

  // The tail is found lazily, so a nested `return <copy>}` earlier in the body
  // would end the match inside the function and the replacement would truncate
  // it into unparseable JavaScript. Walking the block turns that into a loud
  // refusal instead.
  it('refuses a match that would end at a nested return of the merged copy', () => {
    const source = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'if(o[0]){delete v.CLAUDE_CODE_OAUTH_TOKEN;return v}for(let k of u)delete v[k];return v}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: child network environment target validation failed',
    );
  });

  // The tail is `return <copy>}` with <copy> BACK-REFERENCED from the merged copy
  // the builder declares. Spell it `return [\w$]+` instead and a nested return of
  // any OTHER variable ends the match early, which the brace-balance check then
  // refuses — so a builder clodex can patch today would stop being patchable.
  it('skips a nested return of a different variable to reach the real tail', () => {
    const source = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'if(o[0]){delete v.CLAUDE_CODE_OAUTH_TOKEN;return e}for(let k of u)delete v[k];return v}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);

    const result = applyClodexPatches(source, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    // The nested early return is inside the patched body, so the match ran past it
    // to the builder's own closing brace rather than stopping short.
    expect(result.content).toContain('if(o[0]){delete v.CLAUDE_CODE_OAUTH_TOKEN;return e}');
  });

  // The names the builder scrubs are a smell test, not the identity proof, and
  // each one is only as durable as the line that happens to spell it. Claude Code
  // 2.1.257 replaced a run of per-name `process.env.CLAUDE_BG_*!==void 0` reads
  // with a set-membership test and stopped spelling those names at all — a
  // refactor that changed nothing about what clodex rewrites. Requiring every
  // name made `clodex patch` refuse that release on all eight published builds.
  const SCRUBBED_ENV_NAMES: [string, string, string][] = [
    ['the OAuth credential it scrubs', 'CLAUDE_CODE_OAUTH_TOKEN', 'SOMETHING_ELSE_TOKEN'],
    ['the subscription type it scrubs', 'CLAUDE_CODE_SUBSCRIPTION_TYPE', 'SOMETHING_ELSE_TYPE'],
    ['the background PTY token it scrubs', 'CLAUDE_BG_PTY_AUTH', 'SOMETHING_ELSE_AUTH'],
    ['the OTEL prefix it strips', '"OTEL_"', '"UNRELATED_"'],
    ['the OTEL diagnostic flag it strips', 'CLAUDE_CODE_OTEL_DIAG_STDERR', 'SOMETHING_ELSE_DIAG'],
  ];

  /** Every occurrence, so one surviving mention cannot keep the guard satisfied. */
  function withoutScrubbedNames(source: string, names: [string, string, string][]): string {
    return names.reduce((acc, [, literal, replacement]) => acc.split(literal).join(replacement), source);
  }

  it.each(SCRUBBED_ENV_NAMES)(
    'still patches a child builder that stopped spelling %s',
    (_name, literal, replacement) => {
      const source = withoutScrubbedNames(CLAUDE_FIXTURE_239, [['', literal, replacement]]);

      expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
      expect(source, 'no occurrence of the literal may survive').not.toContain(literal);

      const result = applyClodexPatches(source, config);

      expect(result.results.at(-1)).toEqual({
        status: 'OK',
        name: 'PATCH 10: child network environment',
      });
      expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    },
  );

  // Exactly ON the floor, which is the case neither the five positives above nor
  // the negative below can see: they leave four names and none. Without this, an
  // off-by-one — `<=` instead of `<` — refuses a builder clodex can patch, on
  // every platform, with every other assertion here still green.
  it('still patches a child builder down to a single known name', () => {
    const source = withoutScrubbedNames(CLAUDE_FIXTURE_239, SCRUBBED_ENV_NAMES.slice(0, 4));

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    const survivors = SCRUBBED_ENV_NAMES.filter(([, literal]) => source.includes(literal));
    expect(survivors, 'exactly one name may survive, or this is not the boundary').toHaveLength(1);

    const result = applyClodexPatches(source, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
  });

  // The floor still has to mean something: a body that spells none of them is not
  // the child-env builder and must be refused, not rewritten.
  //
  // "spells", not "scrubs": the check is a substring test over the matched body,
  // so a builder that scrubs the same names through a table declared elsewhere
  // reads as zero here. Saying "scrubs" sent the next reader looking for deletion
  // logic the check never inspects.
  it('refuses a child builder that spells none of the known names', () => {
    const source = withoutScrubbedNames(CLAUDE_FIXTURE_239, SCRUBBED_ENV_NAMES);

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    for (const [, literal] of SCRUBBED_ENV_NAMES) expect(source).not.toContain(literal);

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: child network environment target validation failed: '
      + 'body spells only 0 of the 5 known child-env names (expected at least 1)',
    );
  });

  // Every refusal names the check that produced it. A bare "target validation
  // failed" covers four unrelated conditions, and telling them apart from a
  // canary report meant extracting a 32 MB bundle by hand.
  it('says which check refused the target', () => {
    const nested = CLAUDE_FIXTURE.replace(
      's=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};let o=',
      's=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};function nested(){}let o=',
    );
    expect(() => runPatchScript(config, nested)).toThrow(
      'clodex patch: child network environment target validation failed: '
      + 'body declares a nested function',
    );

    const noMerge = CLAUDE_FIXTURE.replace('let v={...process.env,...e,...s}', 'let v={...te,...e,...s}');
    expect(() => runPatchScript(config, noMerge)).toThrow(
      'clodex patch: child network environment target validation failed: '
      + 'body does not contain ...process.env',
    );

    // The brace walk reads `/` as division, never as the start of a regex literal — telling those
    // apart needs the grammar. An unmatched `{` inside one therefore runs the walk off the end of
    // the source. Reported as a distance, that is a bundle-sized negative number naming nothing.
    const runawayBrace = CLAUDE_FIXTURE_239.replace(
      'for(let k of u)delete v[k];return v}',
      'var re=/{/;for(let k of u)delete v[k];return v}',
    );
    expect(runawayBrace, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_239);
    expect(() => runPatchScript(config, runawayBrace)).toThrow(
      'clodex patch: child network environment target validation failed: '
      + "the brace walk never reached the function's closing brace",
    );
  });

  it('targets the child builder when a token-bearing function follows it', () => {
    const source = CLAUDE_FIXTURE.replace(
      '}function mcpAllow(){',
      '}function adjacent(){let e=process.env.CLAUDE_CODE_REMOTE;'
      + 'return process.env.CLAUDE_CODE_OAUTH_TOKEN}function mcpAllow(){',
    );
    const out = runPatchScript(config, source);

    expect(out.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(out).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    expect(out).toContain('function adjacent(){let e=process.env.CLAUDE_CODE_REMOTE;');
    expect(out).not.toContain('function adjacent(){/*ccpatch:child-network-env*/');
  });

  it.each([
    ['named', 'function nested(){}'],
    ['anonymous', 'let nested=function(){};'],
  ])('rejects a %s nested function in the child-environment patch target', (_name, nested) => {
    const source = CLAUDE_FIXTURE.replace(
      's=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};let o=',
      `s=flag(process.env.CLAUDE_CODE_REMOTE)?remote():{};${nested}let o=`,
    );

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: child network environment target validation failed',
    );
  });

  // The head pins on one of two names, so each has to be shown to carry its own weight:
  // widen either to something the builder does not mean and the site must refuse rather
  // than bind to whatever function happens to be nearby. `CLAUDE_CODE_REMOTE` is the
  // pre-2.1.239 alternative and is not in the required-literal list, because the anchor
  // is what requires it; on the base fixture nothing else pins it.
  it('rejects a pre-2.1.239 child builder whose head consults a different environment variable', () => {
    const source = CLAUDE_FIXTURE.replace(
      'flag(process.env.CLAUDE_CODE_REMOTE)?remote():{}',
      'flag(process.env.CLAUDE_CODE_ELSEWHERE)?remote():{}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE);
    expect(source).not.toContain('CLAUDE_CODE_REMOTE');
    expect(source, 'the other alternative must not rescue this mutation')
      .not.toContain('getAgentProxyEnv');

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: required patch failed: PATCH 10: child network environment',
    );
  });

  it.each([
    ['destructures the agent-proxy property beside the settings-colour one',
      () => CLAUDE_FIXTURE_260_DESTRUCTURED],
    ['destructures the agent-proxy property in an opening `let{` pattern',
      () => CLAUDE_FIXTURE_260_LET_PATTERN],
    ['reads the agent-proxy property after an opening `let[` pattern',
      () => CLAUDE_FIXTURE_260_LET_ARRAY],
  ])('patches a child builder that %s', (_label, build) => {
    const source = build();
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_260);
    expect(source, 'the other alternative must not rescue this shape')
      .not.toContain('(process.env.CLAUDE_CODE_REMOTE)?');

    const result = applyClodexPatches(source, config);

    expect(result.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
    expect(result.content.match(/\/\*ccpatch:child-network-env\*\//g)).toHaveLength(1);
    expect(result.content).toContain('function childEnv(){/*ccpatch:child-network-env*/');
    expect(result.content).toContain('let v={..._clodexChildEnv,...e,...s}');

    // A patched builder is not the same claim as a correct one: run it.
    const env = executeChildEnv(result.content, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://corp-proxy.example:8080',
          NODE_EXTRA_CA_CERTS: null,
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    });
    expect(env).toMatchObject({ PATH: '/usr/bin', HTTPS_PROXY: 'http://corp-proxy.example:8080' });
    expect(env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('rejects a 2.1.260-shaped child builder that folds in some other env', () => {
    const source = CLAUDE_FIXTURE_260.replace(
      'e=h.getAgentProxyEnv?.()??{}',
      'e=h.getSomeOtherEnv?.()??{}',
    );

    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE_260);
    expect(source).not.toContain('getAgentProxyEnv');
    expect(source, 'the other alternative must not rescue this mutation')
      .not.toContain('(process.env.CLAUDE_CODE_REMOTE)?');

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: required patch failed: PATCH 10: child network environment',
    );
  });

  it('rejects a child builder whose merge spread no longer reads process.env', () => {
    const source = CLAUDE_FIXTURE.replace(
      'let v={...process.env,...e,...s}',
      'let v={...te,...e,...s}',
    );

    expect(() => runPatchScript(config, source)).toThrow(
      'clodex patch: child network environment target validation failed',
    );
  });

  it('restores the original network environment for child commands', () => {
    const out = runPatchScript(config);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      HTTP_PROXY: 'http://127.0.0.1:3457',
      https_proxy: 'http://127.0.0.1:3457',
      http_proxy: 'http://127.0.0.1:3457',
      NO_PROXY: 'localhost',
      no_proxy: 'localhost',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://corp-proxy.example:8080',
          HTTP_PROXY: null,
          https_proxy: null,
          http_proxy: null,
          NO_PROXY: '.internal.example',
          no_proxy: null,
          NODE_EXTRA_CA_CERTS: '/tmp/corporate-ca.pem',
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          HTTP_PROXY: 'http://127.0.0.1:3457',
          https_proxy: 'http://127.0.0.1:3457',
          http_proxy: 'http://127.0.0.1:3457',
          NO_PROXY: 'localhost',
          no_proxy: 'localhost',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://corp-proxy.example:8080',
      NO_PROXY: '.internal.example',
      NODE_EXTRA_CA_CERTS: '/tmp/corporate-ca.pem',
    });
    expect(env['HTTP_PROXY']).toBeUndefined();
    expect(env['https_proxy']).toBeUndefined();
    expect(env['http_proxy']).toBeUndefined();
    expect(env['no_proxy']).toBeUndefined();
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('restores the original network environment on the merge branch', () => {
    const out = runPatchScript(config);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: {
          HTTPS_PROXY: 'http://proxy.example.test:8080',
          NODE_EXTRA_CA_CERTS: '/tmp/external-ca.pem',
        },
        injected: {
          HTTPS_PROXY: 'http://127.0.0.1:3457',
          NODE_EXTRA_CA_CERTS: '/tmp/local-ca.pem',
        },
      }),
    }, {
      CHILD_ENV_MARKER: 'merge-branch',
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      CHILD_ENV_MARKER: 'merge-branch',
      HTTPS_PROXY: 'http://proxy.example.test:8080',
      NODE_EXTRA_CA_CERTS: '/tmp/external-ca.pem',
    });
    expect(env[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('keeps the native child environment unchanged without a wrapper snapshot', () => {
    const out = runPatchScript(config);
    const env = {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://proxy.example:8080',
    };

    expect(executeChildEnv(out, env)).toBe(env);
  });

  it('preserves a network value replaced after the bridge was injected', () => {
    const out = runPatchScript(config);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://settings-proxy.example:9000',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: { HTTPS_PROXY: 'http://corp-proxy.example:8080' },
        injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
      }),
    });

    expect(env).toEqual({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://settings-proxy.example:9000',
    });
  });

  it('removes a matching bridge value when the external environment had none', () => {
    const out = runPatchScript(config);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify({
        version: 1,
        original: { HTTPS_PROXY: null },
        injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
      }),
    });

    expect(env).toEqual({ PATH: '/usr/bin' });
  });

  it.each([
    ['array', '[]'],
    ['null', 'null'],
    ['non-string value', JSON.stringify({
      version: 1,
      original: { HTTPS_PROXY: null },
      injected: { HTTPS_PROXY: 42 },
    })],
    ['invalid JSON', '{'],
  ])('fails open for %s child-network metadata', (_name, contract) => {
    const out = runPatchScript(config);
    const env = executeChildEnv(out, {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      [NETWORK_ENV_CONTRACT_VAR]: contract,
    });

    expect(env).toEqual({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
    });
  });

  // Every malformed case carries a SECOND, well-formed `HTTP_PROXY` pair that would be
  // reverted if the contract were accepted piecemeal. Without it these cases pass for the
  // wrong reason — a missing or wrongly-typed injected value can never equal the live one,
  // so nothing is restored whether the guard rejects the contract or not, and deleting the
  // rejection left the sha256 transform-source pin as the only red. The valid pair makes
  // partial acceptance observable: the host reader rejects the whole contract, so the patch
  // must too.
  const WELL_FORMED_PAIR = {
    original: { HTTP_PROXY: 'http://corp.example.test:3128' },
    injected: { HTTP_PROXY: 'http://127.0.0.1:3457' },
  };
  const alsoValid = (contract: {
    version: number;
    original: Record<string, unknown>;
    injected: Record<string, unknown>;
  }) => ({
    version: contract.version,
    original: { ...contract.original, ...WELL_FORMED_PAIR.original },
    injected: { ...contract.injected, ...WELL_FORMED_PAIR.injected },
  });

  it.each([
    ['valid pair', {
      version: 1,
      original: { HTTPS_PROXY: 'http://proxy.example.test:8080' },
      injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
    }],
    ['missing injected key', alsoValid({
      version: 1,
      original: { HTTPS_PROXY: null },
      injected: {},
    })],
    ['missing original key', alsoValid({
      version: 1,
      original: {},
      injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
    })],
    ['unknown original key', alsoValid({
      version: 1,
      original: { HTTPS_PROXY: null, EXTRA_PROXY: null },
      injected: { HTTPS_PROXY: 'http://127.0.0.1:3457', EXTRA_PROXY: null },
    })],
    ['unknown injected key', alsoValid({
      version: 1,
      original: { EXTRA_PROXY: null },
      injected: { EXTRA_PROXY: 'http://127.0.0.1:3457' },
    })],
    ['invalid original value', alsoValid({
      version: 1,
      original: { HTTPS_PROXY: 42 },
      injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
    })],
    ['invalid injected value', alsoValid({
      version: 1,
      original: { HTTPS_PROXY: null },
      injected: { HTTPS_PROXY: false },
    })],
    ['invalid version', alsoValid({
      version: 2,
      original: { HTTPS_PROXY: null },
      injected: { HTTPS_PROXY: 'http://127.0.0.1:3457' },
    })],
  ])('matches the host contract reader for %s', (_name, contract) => {
    const out = runPatchScript(config);
    const baseEnv = {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:3457',
      // Live value of the well-formed second pair, so a contract accepted piecemeal
      // would visibly revert it to the corporate proxy above.
      HTTP_PROXY: 'http://127.0.0.1:3457',
      [NETWORK_ENV_CONTRACT_VAR]: JSON.stringify(contract),
    };

    expect(executeChildEnv(out, baseEnv, { CHILD_ENV_MARKER: 'merge-branch' })).toEqual({
      ...networkEnvBaseline(baseEnv),
      CHILD_ENV_MARKER: 'merge-branch',
    });
  });

  it('falls back to the canonical id as the identity when a model has no alias', () => {
    const out = runPatchScript({ 'clodex:openai:mystery': { context: 128_000 } });
    expect(out).toContain('.enum(["sonnet","opus","haiku","fable","clodex:openai:mystery"])');
    expect(out).toContain('"clodex:openai:mystery"');
    // No alias → nothing to resolve and no picker entry.
    expect(out).not.toContain('case"clodex:openai:mystery":return');
    expect(out).not.toContain('value:"clodex:openai:mystery"');
  });

  it('patches the 2.1.224+ minified enum shape (model:xr([...]))', () => {
    const modern = CLAUDE_FIXTURE.replace(
      '.enum(["sonnet","opus","haiku","fable"])',
      'model:xr(["sonnet","opus","haiku","fable"])',
    );
    expect(modern).not.toBe(CLAUDE_FIXTURE);
    const out = runPatchScript({ 'clodex:openai:mystery': { context: 128_000 } }, modern);
    expect(out).toContain('model:xr(["sonnet","opus","haiku","fable","clodex:openai:mystery"]).optional().describe(');
  });

  it('supports a configured alias that matches an object prototype name', () => {
    const out = runPatchScript({
      'clodex:openai:model': { alias: 'constructor' },
    });
    expect(out).toContain('case"constructor":return "constructor";');
    for (const { functionName } of CAPABILITY_GATES) {
      expect(executeCapability(out, functionName, 'constructor', true)).toBe(false);
    }
  });

  it('uses the real display label in the /model picker and the Agent tool description', () => {
    const out = runPatchScript(config);
    expect(out).toContain('{value:"sol",label:"Sol",description:"GPT-5.6 Sol (OpenAI (ChatGPT))"}');
    expect(out).not.toContain('Custom model (');
    expect(out).toContain('Additional custom models: sol = GPT-5.6 Sol (OpenAI (ChatGPT)); '
      + 'clodex:openai:mystery = Mystery (OpenAI).');
  });

  it('falls back to the old "Custom model (id)" description when no label is known', () => {
    const out = runPatchScript({ 'clodex:openai-oauth:gpt-5.6-sol': { alias: 'sol', context: 272_000 } });
    expect(out).toContain('{value:"sol",label:"Sol",description:"Custom model (clodex:openai-oauth:gpt-5.6-sol)"}');
    expect(out).toContain('Additional custom models: sol.');
  });

  const PICKER_STD =
    'function opts(e,t,r){let n=cur(),o=(n==="opus"||n==="sonnet")&&n!==r?[n,r]:[r];for(let i of o)Dlh(e,i,t);return e}';
  const pickerSite = (result: ReturnType<typeof applyClodexPatches>) =>
    result.results.find(site => site.name.startsWith('PATCH 5'));

  // Claude Code 2.1.238 shipped per-platform builds whose minifier named this
  // same function differently: `(e,t,r){let n=...}` on five of the eight published
  // builds, but `(e,t,n){let r=...}` on linux-arm64, linux-arm64-musl and
  // win32-arm64. An anchor that spelled those identifiers out silently dropped the
  // picker entries on the other three.
  const CLAUDE_FIXTURE_238_ARM = CLAUDE_FIXTURE.replace(
    PICKER_STD,
    'function opts(e,t,n){let r=cur(),o=(r==="opus"||r==="sonnet")&&r!==n?[r,n]:[n];for(let i of o)Dlh(e,i,t);return e}',
  );

  // The same build shape, but with the OPTIONS ARRAY itself renamed. Nothing in
  // the bundle guarantees it is called `e` — the injected snippet has to use the
  // name this build gave it, or the picker throws a ReferenceError at runtime
  // while `clodex patch` still reports OK.
  const CLAUDE_FIXTURE_238_RENAMED_ARRAY = CLAUDE_FIXTURE.replace(
    PICKER_STD,
    'function opts(a,t,n){let r=cur(),o=(r==="opus"||r==="sonnet")&&r!==n?[r,n]:[n];for(let i of o)Dlh(a,i,t);return a}',
  );

  // The strongest competitor: the exact ternary → loop → three-argument-appender
  // shape AND its own opus/sonnet selection, so nothing in the anchor itself can
  // tell it from the picker. A review put one of these immediately before the real
  // builder and moved the real builder out of the match with a single space
  // (`for(` → `for (`); PATCH 5 reported OK and injected into the impostor. The
  // whole-bundle selection count is what turns that into a refusal.
  const DECOY_SELECTING =
    'function zzTwin(a,b,c){let d=cur(),f=(d==="opus"||d==="sonnet")&&d!==c?[d,c]:[c];for(let g of f)Dlh(a,g,b);return a}';
  const CLAUDE_FIXTURE_TWIN = CLAUDE_FIXTURE.replace(PICKER_STD, DECOY_SELECTING + PICKER_STD);
  const CLAUDE_FIXTURE_TWIN_DRIFTED = CLAUDE_FIXTURE_TWIN.replace(
    'for(let i of o)Dlh(e,i,t);return e}',
    'for (let i of o)Dlh(e,i,t);return e}',
  );

  // A competitor with the same shape but selecting on something that is not a
  // model family: rejected by the discriminator rather than by the count.
  const DECOY_GENERIC =
    'function zzGeneric(a,b,c){let d=cur(),f=(d==="fast")&&d!==c?[d,c]:[c];for(let g of f)Dlh(a,g,b);return a}';
  const CLAUDE_FIXTURE_GENERIC_DECOY = CLAUDE_FIXTURE.replace(
    PICKER_STD,
    DECOY_GENERIC + PICKER_STD,
  );
  // The same competitor, with the real picker put cosmetically out of reach.
  const CLAUDE_FIXTURE_DECOY_ONLY = CLAUDE_FIXTURE_GENERIC_DECOY.replace(
    'for(let i of o)Dlh(e,i,t);return e}',
    'for (let i of o)Dlh(e,i,t);return e}',
  );

  it('patches a build whose picker builder minified to different identifiers', () => {
    expect(CLAUDE_FIXTURE_238_ARM, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(CLAUDE_FIXTURE_238_ARM, config);

    expect(pickerSite(result)).toEqual({ status: 'OK', name: 'PATCH 5: model picker options' });
    expect(executePicker(result.content)).toContain('sol');
  });

  it('binds the injected entries to the options array this build actually named', () => {
    expect(CLAUDE_FIXTURE_238_RENAMED_ARRAY, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(CLAUDE_FIXTURE_238_RENAMED_ARRAY, config);

    expect(pickerSite(result)?.status).toBe('OK');
    expect(result.content).toContain('a.push(_o)');
    expect(result.content).not.toContain('e.push(_o)');
    // The proof that matters: the patched builder RUNS and yields the entries.
    // `cur()` and the third argument both stub to "opus", so the builder appends
    // that one built-in before our entries; the unaliased model gets no picker
    // entry.
    expect(executePicker(result.content)).toEqual(['opus', 'sol']);
  });

  it.each([
    ['alongside the picker', () => CLAUDE_FIXTURE_TWIN],
    ['while the picker itself drifts out of the match', () => CLAUDE_FIXTURE_TWIN_DRIFTED],
  ])('refuses to patch anything when a second builder also selects a model, %s', (_case, fixture) => {
    const source = fixture();
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(source, config);

    expect(pickerSite(result)).toEqual({
      status: 'FAIL',
      name: 'PATCH 5: model picker options',
      extra: 'model selection appears 2 times (expected 1)',
    });
    // PATCH 11 injects at the picker's entry point, which these fixtures do not touch, so the row
    // is present once. What must NOT happen is a second copy — PATCH 5 patching a builder it
    // cannot identify.
    expect(result.content.match(/\{value:"sol",label:"Sol"/g), 'only the entry point was patched')
      .toHaveLength(1);
    expect(result.content, 'the competitor is left exactly as it was').toContain(DECOY_SELECTING);
  });

  it('ignores a same-shaped builder that does not select between opus and sonnet', () => {
    expect(CLAUDE_FIXTURE_GENERIC_DECOY, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(CLAUDE_FIXTURE_GENERIC_DECOY, config);

    expect(pickerSite(result)?.status).toBe('OK');
    // Twice: the legacy builder (PATCH 5) and the picker's entry point (PATCH 11). The decoy is
    // neither.
    expect(result.content.match(/\{value:"sol",label:"Sol"/g)).toHaveLength(2);
    expect(result.content, 'the competitor is left exactly as it was').toContain(DECOY_GENERIC);
    expect(executePicker(result.content)).toContain('sol');
    expect(executePicker(result.content, 'zzGeneric'), 'the competitor gained no entries')
      .not.toContain('sol');
  });

  it('reports a miss rather than patching a same-shaped builder when the picker drifts', () => {
    expect(CLAUDE_FIXTURE_DECOY_ONLY, 'fixture drifted from the shape this test mutates')
      .not.toBe(CLAUDE_FIXTURE_GENERIC_DECOY);

    const result = applyClodexPatches(CLAUDE_FIXTURE_DECOY_ONLY, config);

    // A structure-only anchor reports OK here, having patched zzGeneric.
    expect(pickerSite(result)).toEqual({
      status: 'FAIL',
      name: 'PATCH 5: model picker options',
      extra: 'anchor not found',
    });
    expect(result.content.match(/\{value:"sol",label:"Sol"/g), 'only the entry point was patched')
      .toHaveLength(1);
    expect(result.content, 'the competitor is left exactly as it was').toContain(DECOY_GENERIC);
  });

  // The back-references decide WHICH variable is captured as the options array.
  // Loosen them and each of these builders matches, with the capture landing on a
  // variable that is not the list — so the patch must refuse them. The selection
  // count cannot catch these: each fixture still has exactly one selection.
  it.each([
    [
      'the loop variable is not the appender\'s middle argument',
      'function opts(e,t,r){let n=cur(),o=(n==="opus"||n==="sonnet")&&n!==r?[n,r]:[r];for(let i of o)Dlh(e,t,i);return e}',
    ],
    [
      'the fallback array does not repeat the pair',
      'function opts(e,t,r){let n=cur(),o=(n==="opus"||n==="sonnet")&&n!==r?[n,r]:[t];for(let i of o)Dlh(e,i,t);return e}',
    ],
  ])('refuses a builder whose shape does not line up: %s', (_case, builder) => {
    const source = CLAUDE_FIXTURE.replace(PICKER_STD, builder);
    expect(source, 'fixture drifted from the shape this test mutates').not.toBe(CLAUDE_FIXTURE);

    const result = applyClodexPatches(source, config);

    expect(pickerSite(result)).toEqual({
      status: 'FAIL',
      name: 'PATCH 5: model picker options',
      extra: 'anchor not found',
    });
    expect(result.content.match(/\{value:"sol",label:"Sol"/g), 'only the entry point was patched')
      .toHaveLength(1);
  });

  it('supports aliases that match object prototype property names', () => {
    const out = runPatchScript({
      'clodex:openai:model': {
        alias: 'constructor',
        context: 128_000,
        display: 'Model',
      },
    });

    expect(out).toContain('case"constructor":return "constructor";');
    expect(out).toContain('{value:"constructor",label:"Constructor",description:"Model"}');
  });

  it('splices the model list at the template\'s real close even when it holds an escaped backtick', () => {
    // The anchor ends at the template's closing backtick and deliberately says nothing about what
    // FOLLOWS it — requiring `)` is exactly what drifted when 2.1.242 started concatenating a
    // conditional sentence onto the same string. But a wildcard that stops at the first backtick
    // BYTE stops mid-escape on a description containing `` \` ``, and splicing there turns the
    // once-escaped backtick into a live terminator: a syntax error in a module Bun loads at
    // startup. The wildcard skips backslash pairs so it cannot stop there.
    //
    // No shipped release has an escaped backtick here, so this pins a corner that must stay
    // fail-safe rather than one that fires today.
    const escaped = CLAUDE_FIXTURE.replace(
      'Optional model override for this agent',
      'Optional model override for this agent, or \\` inherit \\` instead',
    );
    expect(escaped, 'fixture drifted from the shape this test rewrites').not.toBe(CLAUDE_FIXTURE);

    const out = applyClodexPatches(escaped, config);
    expect(out.results.find(r => r.name.startsWith('PATCH 4'))!.status).toBe('OK');
    // The addition lands after the LAST segment of the description, not after the backslash.
    expect(out.content).toContain('inherit \\` instead. Defaults to inherit. Additional custom models:');
    // ...and the result is still parseable JavaScript: the template still has exactly one opener
    // and one closer, so nothing after it became live tokens.
    const described = /describe\(`(?:[^`\\]|\\.)*`/.exec(out.content)![0];
    expect(() => new Function('describe', `return ${described});`)).not.toThrow();
  });

  it('is idempotent — re-running the same patch changes nothing', () => {
    const once = runPatchScript(config);
    expect(runPatchScript(config, once)).toBe(once);
  });

  it('reports OK per site on a fresh run and SKIP/refresh on a re-run', () => {
    const fresh = applyClodexPatches(CLAUDE_FIXTURE, config);
    expect(fresh.results.map(r => [r.name, r.status])).toEqual([
      ['PATCH 1: Agent tool model enum', 'OK'],
      ['PATCH 3: known-alias validator list', 'OK'],
      ['PATCH 6: alias resolver switch', 'OK'],
      ['PATCH 5: model picker options', 'OK'],
      ['PATCH 11: catalog picker options', 'OK'],
      ['PATCH 4: Agent tool model description', 'OK'],
      ['PATCH 7: per-model context window', 'OK'],
      ['PATCH 8a: effort capability', 'OK'],
      ['PATCH 8b: xhigh effort capability', 'OK'],
      ['PATCH 8c: max effort capability', 'OK'],
      ['PATCH 9: default effort', 'OK'],
      ['PATCH 10: child network environment', 'OK'],
    ]);
    const rerun = applyClodexPatches(fresh.content, config);
    expect(rerun.results.map(r => [r.name, r.status])).toEqual([
      ['PATCH 1: Agent tool model enum', 'SKIP'],
      ['PATCH 3: known-alias validator list', 'SKIP'],
      ['PATCH 6: alias resolver switch', 'SKIP'],
      ['PATCH 5: model picker options', 'SKIP'],
      ['PATCH 11: catalog picker options', 'SKIP'],
      ['PATCH 4: Agent tool model description', 'SKIP'],
      // PATCH 7 re-runs through the in-place refresh path; an unchanged config
      // rewrites the identical table, which reports as already patched.
      ['PATCH 7: per-model context window (refresh)', 'SKIP'],
      ['PATCH 8a: effort capability (refresh)', 'SKIP'],
      ['PATCH 8b: xhigh effort capability (refresh)', 'SKIP'],
      ['PATCH 8c: max effort capability (refresh)', 'SKIP'],
      ['PATCH 9: default effort (refresh)', 'SKIP'],
      ['PATCH 10: child network environment', 'SKIP'],
    ]);
  });

  it('captures every successful built-in postcondition before local patches run', () => {
    const patched = applyClodexPatches(CLAUDE_FIXTURE, config);
    const proofs = captureBuiltInPatchProofs(patched.content, config, patched.results);

    expect(proofs).toHaveLength(patched.results.length);
    expect(builtInPatchProofsChanged(patched.content, proofs)).toBe(false);
    expect(builtInPatchProofsChanged(
      patched.content.replace('"fable","sol"', '"sol"'),
      proofs,
    )).toBe(true);
  });

  it('refreshes the baked context table in place when only the window changes', () => {
    const once = runPatchScript(config);
    const updated = runPatchScript(
      { ...config, 'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' } },
      once,
    );
    const table = updated.match(/\/\*ccpatch:ctx\*\/var _ccw=\((\{[^}]*\})\)/)?.[1];
    const parsed = JSON.parse(table!) as Record<string, number>;
    expect(parsed['clodex:openai:mystery']).toBe(131_072);
    expect(parsed['sol']).toBe(272_000);
  });

  // ---------------------------------------------------------------------------
  // PATCH 7's anchor and the parameter names Claude Code's minifier picks.
  //
  // 2.1.252 minified the context-window resolver as `(e,t)` and 2.1.257 minified
  // the same function as `(e,n)`. The anchor required the literal `(e,t)`, so the
  // site reported "anchor not found" on all eight published 2.1.257 builds and
  // `clodex patch` aborted — no context windows, no auto-compaction, on every
  // platform at once. Nothing below is 2.1.257-specific: the resolver is spelled
  // through a helper so a name the minifier has not chosen yet is covered too.
  // ---------------------------------------------------------------------------
  describe('PATCH 7 against a resolver whose parameters the minifier renamed', () => {
    /** The patched resolver, pulled back out of the bundle so it can be RUN. */
    function resolverFrom(patched: string): (model: unknown, opts?: unknown) => unknown {
      const declaration = patched
        .split('\n')
        .find(line => line.startsWith('function RS(') && line.includes('/*ccpatch:ctx*/'));
      expect(declaration).toBeDefined();
      // The resolver's own callees are stubbed to the shape the real ones have:
      // no env override, no 1M gate, and a native window for anything unbaked.
      const make = new Function(
        'FAc',
        'EHi',
        'Dve',
        '$Ac',
        `${declaration}; return RS;`,
      ) as (
        FAc: () => undefined,
        EHi: () => boolean,
        Dve: number,
        $Ac: () => number,
      ) => (model: unknown, opts?: unknown) => unknown;
      return make(() => undefined, () => false, 200_000, () => 200_000);
    }

    it.each([
      { spelling: '(e,t)', model: 'e', window: 't' },
      { spelling: '(e,n)', model: 'e', window: 'n' },
      { spelling: '(a,i)', model: 'a', window: 'i' },
    ])('applies to a resolver minified as $spelling', ({ model, window }) => {
      const source = CLAUDE_FIXTURE.replace(CONTEXT_RESOLVER, contextResolver(model, window));
      // Guards the substitution itself: a fixture edit that stopped this from
      // landing would leave every case below testing the same `(e,t)` spelling.
      expect(source).toContain(contextResolver(model, window));

      const patched = applyClodexPatches(source, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      // The lookup has to read the parameter THIS build declares. Reading a name
      // that is not in scope would either throw or silently pick up an unrelated
      // binding from the module around it, and every model would fall through to
      // the 200k clamp with nothing reported as failed.
      expect(patched.content).toContain(`[String(${model}||"").trim().toLowerCase()]`);

      const resolve = resolverFrom(patched.content);
      expect(resolve('sol')).toBe(272_000);
      expect(resolve('  SOL  ')).toBe(272_000);
      expect(resolve('clodex:openai:mystery')).toBe(128_000);
      expect(resolve('sonnet')).toBe(200_000);
    });

    // What still pins the site once the names are wildcarded is that BOTH parameters are threaded
    // unchanged into both calls. Drop that and the anchor is "any two-parameter function with this
    // statement shape", which a minifier can produce more than once — so the decoy below has the
    // resolver's exact shape and differs only in what it passes.
    it('does not bind a lookalike that threads different arguments', () => {
      const decoy = 'function Dcy(p,q){let z=Q1();if(z!==void 0)return z;'
        + 'if(R1(p,9))return S1;return T1(p,q)}';
      const source = `${CLAUDE_FIXTURE}\n${decoy}`;

      const patched = applyClodexPatches(source, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      // The marker went into the resolver, and the lookalike came through untouched. An anchor that
      // stopped proving the threading would match both and refuse the whole patch as ambiguous.
      expect(patched.content).toContain(`function RS(e,t){${'/*ccpatch:ctx*/'}`);
      expect(patched.content).toContain(decoy);
      expect(patched.content.match(/\/\*ccpatch:ctx\*\//g)).toHaveLength(1);
    });

    it('keeps the build\'s own parameter name when a later run refreshes the table', () => {
      const source = CLAUDE_FIXTURE.replace(CONTEXT_RESOLVER, contextResolver('a', 'i'));
      const once = applyClodexPatches(source, config).content;

      const updated = applyClodexPatches(once, {
        ...config,
        'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' },
      });

      expect(updated.results).toContainEqual({
        status: 'OK',
        name: 'PATCH 7: per-model context window (refresh)',
      });
      // Scoped to the context snippet: the effort patches legitimately read `e`,
      // because THEIR anchors are single-parameter functions of that name.
      expect(updated.content).toMatch(
        /\/\*ccpatch:ctx\*\/var _ccw=\(\{[^{}]*\}\)\[String\(a\|\|""\)\.trim\(\)\.toLowerCase\(\)\]/,
      );
      expect(updated.content).not.toMatch(
        /\/\*ccpatch:ctx\*\/var _ccw=\(\{[^{}]*\}\)\[String\(e\|\|""\)/,
      );

      const resolve = resolverFrom(updated.content);
      expect(resolve('clodex:openai:mystery')).toBe(131_072);
      expect(resolve('sol')).toBe(272_000);
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH 7 against the resolver split Claude Code 2.1.325 ships.
  //
  // 2.1.325 moved the env override into the inner resolver and left the function
  // every consumer calls as a three-parameter wrapper whose defaulted options
  // object feeds the long-context-credits clamp. The two-parameter anchor matched
  // nothing and `clodex patch` refused all eight published builds.
  // ---------------------------------------------------------------------------
  describe('PATCH 7 against a resolver split into a wrapper and an inner function', () => {
    // Verbatim from the 2.1.325 darwin-arm64 bundle. The inner function is cut
    // down to its env-override head and a native-window fall-through; the other
    // seven builds differ only in minified names.
    const WRAPPER = 'function Bg(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
      + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}';
    const INNER = 'function T1(e,n,r){let s=IC();if(s!==void 0)return s;return xC(e,r)}';
    // The model-facts adapter that applies the same clamp to a stored window, with the
    // selector it reads through and the one consumer between them. Verbatim from the
    // same bundle, where the three are adjacent.
    const ADAPTER = 'function pTn(e){return oat(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}'
      + 'function Cj(e){return SFt(e)?cD:pTn(e)}function SFt(e){return qYs(pTn(e))}';
    const source = CLAUDE_FIXTURE.replace(CONTEXT_RESOLVER, `${WRAPPER}\n${INNER}\n${ADAPTER}`);
    // Every test below reuses `source`; without this, a fixture edit that stopped the
    // substitution from landing would leave them testing the old resolver shape.
    beforeAll(() => {
      expect(source, 'the fixture must carry the 2.1.325 resolver').toContain(WRAPPER);
      expect(source).not.toContain(CONTEXT_RESOLVER);
    });

    /** The patched wrapper, pulled back out of the bundle and RUN against stubbed callees. */
    function wrapperFrom(patched: string, inner: (...a: unknown[]) => number) {
      const declaration = patched
        .split('\n')
        .find(line => line.startsWith('function Bg(') && line.includes('/*ccpatch:ctx*/'));
      expect(declaration).toBeDefined();
      const make = new Function('oat', 'XDe', 'T1', 'qYs', 'cD', `${declaration}; return Bg;`) as (
        oat: () => boolean,
        XDe: () => boolean,
        T1: (...a: unknown[]) => number,
        qYs: (window: number, blocked: boolean) => boolean,
        cD: number,
      ) => (model: unknown, betas?: unknown, opts?: unknown) => unknown;
      // Credits blocked, and 2.1.325's clamp: anything over 200k comes back as 200k.
      return make(() => false, () => true, inner, (w, blocked) => blocked && w > 200_000, 200_000);
    }

    it('applies at the wrapper, ahead of the env override and the credits clamp', () => {
      const patched = applyClodexPatches(source, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      expect(patched.content).toContain(
        'function Bg(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){/*ccpatch:ctx*/',
      );
      expect(patched.content).toContain(INNER);
      const calls: unknown[][] = [];
      const resolve = wrapperFrom(patched.content, (...a) => { calls.push(a); return 400_000; });
      // A baked window wins even though the clamp would have cut it to 200k.
      expect(resolve('sol', [])).toBe(272_000);
      expect(resolve('  SOL  ', [])).toBe(272_000);
      expect(resolve('clodex:openai:mystery', [])).toBe(128_000);
      expect(calls).toHaveLength(0);
      // An unbaked model is Claude Code's business, clamp included.
      expect(resolve('claude-sonnet-4-6', [])).toBe(200_000);
      expect(resolve('claude-sonnet-4-6', [], { context1mBeta: false, longContextCredits: false })).toBe(400_000);
      expect(calls).toEqual([
        ['claude-sonnet-4-6', [], false],
        ['claude-sonnet-4-6', [], false],
      ]);
    });

    it('reads the model from whatever this build named the first parameter', () => {
      const renamed = source.replace(
        WRAPPER,
        'function Hg(a,i,o={context1mBeta:Vit(a),longContextCredits:VDe()}){'
          + 'let u=N1(a,i,o.context1mBeta);return h7s(u,o.longContextCredits)?lD:u}',
      ).replace('function SFt(e){return qYs(pTn(e))}', 'function uUt(a){return h7s(pTn(a))}');
      const once = applyClodexPatches(renamed, config).content;
      expect(once).toContain('{/*ccpatch:ctx*/var _ccw=');
      expect(once).toContain('[String(a||"").trim().toLowerCase()]');
      expect(once).toContain('function uUt(a){/*ccpatch:ctx-credits*/');
      expect(once).toContain('[String(a.model||"").trim().toLowerCase()]');

      const updated = applyClodexPatches(once, {
        ...config,
        'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' },
      });
      expect(updated.results).toContainEqual({
        status: 'OK',
        name: 'PATCH 7: per-model context window (refresh)',
      });
      expect(updated.content.match(/\/\*ccpatch:ctx\*\//g)).toHaveLength(1);
      expect(updated.content).toContain('[String(a||"").trim().toLowerCase()]');
      expect(updated.content).toContain('"clodex:openai:mystery":131072');
      expect(updated.content).toContain('function uUt(a){/*ccpatch:ctx-credits*/');
      expect(updated.content).toContain('[String(a.model||"").trim().toLowerCase()]');
      expect(updated.content).not.toContain('String(e.model');
    });

    // What pins the wrapper is that all three parameters reach the inner call
    // unchanged, the clamp reads the bound result and the options object, the
    // unclamped branch returns the bound result, and the two option keys are the
    // ones Claude Code spells. Each decoy breaks exactly one of those links; beside
    // the real wrapper it must neither be patched nor make the site ambiguous.
    it.each([
      {
        link: 'the model reaches the inner call',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(n,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the betas reach the inner call',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,e,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the options object feeds the inner call',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,q.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the clamp reads the bound result',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(t,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the clamp reads the options object',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(s,q.longContextCredits)?cD:s}',
      },
      {
        link: 'the unclamped branch returns the bound result',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:t}',
      },
      {
        link: 'the default names context1mBeta',
        decoy: 'function Dcy(e,n,r={context2mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the default names longContextCredits',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),shortContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the inner call reads context1mBeta',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context2mBeta);return qYs(s,r.longContextCredits)?cD:s}',
      },
      {
        link: 'the clamp reads longContextCredits',
        decoy: 'function Dcy(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
          + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.shortContextCredits)?cD:s}',
      },
    ])('does not bind a lookalike in which $link fails', ({ decoy }) => {
      const patched = applyClodexPatches(`${source}\n${decoy}`, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      expect(patched.content).toContain(decoy);
      expect(patched.content.match(/\/\*ccpatch:ctx\*\//g)).toHaveLength(1);
    });

    /** The patched adapter and its consumer, RUN with the 2.1.325 clamp and selector. */
    function adapterFrom(patched: string) {
      const line = patched.split('\n').find(l => l.includes('function SFt(e){/*ccpatch:ctx-credits*/'));
      expect(line).toBeDefined();
      const make = new Function('oat', 'qYs', 'cD', `${line}; return { Cj, SFt };`) as (
        oat: (model: unknown) => boolean,
        qYs: (window: number) => boolean,
        cD: number,
      ) => { Cj: (facts: unknown) => number; SFt: (facts: unknown) => boolean };
      // Credits blocked: the clamp fires for anything over 200k.
      return make(() => false, w => w > 200_000, 200_000);
    }

    const facts = (model: string, window: number) => ({
      model,
      modelContextWindow: window,
      modelContextWindowWithoutContext1m: window,
    });

    it('exempts a table model from the clamp applied to its stored window', () => {
      const patched = applyClodexPatches(source, config);

      expect(patched.content).toContain('function SFt(e){/*ccpatch:ctx-credits*/');
      expect(patched.content.match(/\/\*ccpatch:ctx-credits\*\//g)).toHaveLength(1);
      const { Cj, SFt } = adapterFrom(patched.content);
      expect(SFt(facts('sol', 272_000))).toBe(false);
      expect(Cj(facts('sol', 272_000))).toBe(272_000);
      expect(Cj(facts('  SOL  ', 272_000))).toBe(272_000);
      expect(Cj(facts('clodex:openai:mystery', 1_000_000))).toBe(1_000_000);
      // Anything else is still Claude Code's to clamp.
      expect(SFt(facts('claude-opus-4-7', 1_000_000))).toBe(true);
      expect(Cj(facts('claude-opus-4-7', 1_000_000))).toBe(200_000);
      expect(Cj(facts('claude-sonnet-4-6', 180_000))).toBe(180_000);
    });

    it('refreshes the adapter\'s copy of the table with the resolver\'s', () => {
      const once = applyClodexPatches(source, config).content;
      const updated = applyClodexPatches(once, {
        ...config,
        'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' },
      });

      expect(updated.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window (refresh)' });
      expect(updated.content.match(/\/\*ccpatch:ctx-credits\*\//g)).toHaveLength(1);
      const tables = [...updated.content.matchAll(/\/\*ccpatch:ctx(?:-credits)?\*\/(?:var _ccw=\(|if\(\()(\{[^{}]*\})\)/g)]
        .map(m => JSON.parse(m[1]!) as Record<string, number>);
      expect(tables).toHaveLength(2);
      for (const t of tables) expect(t['clodex:openai:mystery']).toBe(131_072);

      const unchanged = applyClodexPatches(updated.content, {
        ...config,
        'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' },
      });
      expect(unchanged.results).toContainEqual({
        status: 'SKIP',
        name: 'PATCH 7: per-model context window (refresh)',
        extra: 'already patched',
      });
      expect(unchanged.content).toBe(updated.content);
    });

    it('refuses to refresh a bundle that carries the adapter exemption twice', () => {
      const once = applyClodexPatches(source, config).content;
      const snippet = /\/\*ccpatch:ctx-credits\*\/[^;]*;/.exec(once)![0];
      const doubled = once.replace(snippet, snippet + snippet);

      expect(() => applyClodexPatches(doubled, config)).toThrow(
        'clodex patch: ambiguous anchor: PATCH 7: per-model context window (refresh)',
      );
    });

    it('protects the adapter exemption from local patches', () => {
      const patched = applyClodexPatches(source, config);
      const proofs = captureBuiltInPatchProofs(patched.content, config, patched.results);
      const credits = proofs.filter(p => p.name === 'PATCH 7: per-model context window (credits clamp)');

      expect(credits).toHaveLength(1);
      expect(credits[0]!.protectedText).toMatch(/^\/\*ccpatch:ctx-credits\*\/if\(\(\{"sol":272000/);
      expect(builtInPatchProofsChanged(patched.content, proofs)).toBe(false);
      const stripped = patched.content.replace(/\/\*ccpatch:ctx-credits\*\/[^;]*;/, '');
      expect(stripped).not.toBe(patched.content);
      expect(builtInPatchProofsChanged(stripped, proofs)).toBe(true);
      // An old-shape bundle carries no exemption and no proof of one.
      const old = applyClodexPatches(CLAUDE_FIXTURE, config);
      expect(captureBuiltInPatchProofs(old.content, config, old.results).map(p => p.name))
        .not.toContain('PATCH 7: per-model context window (credits clamp)');
    });

    it('refuses a split resolver without its adapter rather than patch half of it', () => {
      const bare = source.replace(ADAPTER, '');
      expect(bare).not.toContain('function SFt(');

      expect(() => applyClodexPatches(bare, config)).toThrow(
        'clodex patch: required patch failed: PATCH 7: per-model context window',
      );
    });

    it.each([
      {
        what: 'a second adapter',
        extra: 'function Dcy(e){return qYs(pTn(e))}',
      },
      {
        what: 'a second selector',
        extra: 'function Sel(e){return oat(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}',
      },
    ])('refuses $what rather than guess which one feeds the clamp', ({ extra }) => {
      expect(() => applyClodexPatches(`${source}\n${extra}`, config)).toThrow(
        'clodex patch: required patch failed: PATCH 7: per-model context window',
      );
    });

    it.each([
      { link: 'selector reads .model', from: 'oat(e.model)', to: 'oat(e.mode)' },
      { link: 'selector .model is its param', from: 'oat(e.model)', to: 'oat(n.model)' },
      {
        link: 'selector reads ...WithoutContext1m',
        from: '?e.modelContextWindowWithoutContext1m:',
        to: '?e.modelContextWindowWithout1m:',
      },
      {
        link: 'selector 1st window is its param',
        from: '?e.modelContextWindowWithoutContext1m:',
        to: '?n.modelContextWindowWithoutContext1m:',
      },
      { link: 'selector reads modelContextWindow', from: ':e.modelContextWindow}', to: ':e.contextWindow}' },
      {
        link: 'selector 2nd window is its param',
        from: ':e.modelContextWindow}',
        to: ':n.modelContextWindow}',
      },
    ])('binds no adapter unless $link', ({ from, to }) => {
      const selector = 'function pTn(e){return oat(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}';
      const altered = source.replace(selector, selector.replace(from, to));
      expect(altered).not.toContain(selector);

      expect(() => applyClodexPatches(altered, config)).toThrow(
        'clodex patch: required patch failed: PATCH 7: per-model context window',
      );
    });

    it.each([
      { link: 'it calls the wrapper\'s clamp', decoy: 'function SFt(e){return qZs(pTn(e))}' },
      { link: 'it passes its own parameter', decoy: 'function SFt(e){return qYs(pTn(n))}' },
      { link: 'it reads through the selector', decoy: 'function SFt(e){return qYs(pTm(e))}' },
    ])('binds no adapter unless $link', ({ decoy }) => {
      const altered = source.replace('function SFt(e){return qYs(pTn(e))}', decoy);
      expect(altered).toContain(decoy);

      expect(() => applyClodexPatches(altered, config)).toThrow(
        'clodex patch: required patch failed: PATCH 7: per-model context window',
      );
    });

    it('writes no adapter exemption on a bundle whose resolver is not split', () => {
      const patched = applyClodexPatches(`${CLAUDE_FIXTURE}\n${ADAPTER}`, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      expect(patched.content).not.toContain('/*ccpatch:ctx-credits*/');
      expect(patched.content).toContain(ADAPTER);
    });

    it('refuses a bundle that carries both resolver shapes rather than guess', () => {
      expect(() => applyClodexPatches(`${source}\n${CONTEXT_RESOLVER}`, config)).toThrow(
        'clodex patch: ambiguous anchor: PATCH 7: per-model context window',
      );
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH 7 against the wrapper Claude Code 2.1.335 ships.
  //
  // 2.1.335 dropped the default on the wrapper's options object and reads it
  // through optional chaining: the beta flag falls back to a call on the model,
  // the credits flag to the clamp's own default parameter. The anchor required
  // the default, matched nothing, and `clodex patch` refused all eight builds.
  // ---------------------------------------------------------------------------
  describe('PATCH 7 against a wrapper whose options object has no default', () => {
    // Verbatim from the 2.1.335 darwin-arm64 bundle, as are the clamp and the adapter
    // trio. The inner function is cut down to its env-override head and a fall-through;
    // the other seven builds differ only in minified names.
    const WRAPPER = 'function jh(e,n,r){let g=sB(e,n,r?.context1mBeta??qft(e));'
      + 'return mVa(g,r?.longContextCredits)?Bx:g}';
    const INNER = 'function sB(e,n,r){let g=Nk();if(g!==void 0)return g;return Mk(e,r)}';
    const ADAPTER = 'function Zzn(e){return qft(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}'
      + 'function jw(e){return LXt(e)?Bx:Zzn(e)}function LXt(e){return mVa(Zzn(e))}';
    const source = CLAUDE_FIXTURE.replace(CONTEXT_RESOLVER, `${WRAPPER}\n${INNER}\n${ADAPTER}`);
    beforeAll(() => {
      expect(source, 'the fixture must carry the 2.1.335 wrapper').toContain(WRAPPER);
      expect(source).not.toContain(CONTEXT_RESOLVER);
    });

    // 2.1.335's clamp, `function mVa(e,n=Lgt()){return n&&Nk()===void 0&&e>Bx}`, with the
    // latch set and no env override: a caller that passes no flag gets the latch.
    const clamp = (window: number, blocked: boolean = true) => blocked && window > 200_000;

    /** The patched wrapper, pulled back out of the bundle and RUN against stubbed callees. */
    function wrapperFrom(patched: string, inner: (...a: unknown[]) => number, fallback: (m: unknown) => boolean) {
      const declaration = patched
        .split('\n')
        .find(line => line.startsWith('function jh(') && line.includes('/*ccpatch:ctx*/'));
      expect(declaration).toBeDefined();
      const make = new Function('qft', 'sB', 'mVa', 'Bx', `${declaration}; return jh;`) as (
        qft: (m: unknown) => boolean,
        sB: (...a: unknown[]) => number,
        mVa: typeof clamp,
        Bx: number,
      ) => (model: unknown, betas?: unknown, opts?: unknown) => unknown;
      return make(fallback, inner, clamp, 200_000);
    }

    it('applies at the wrapper, ahead of the env override and the credits clamp', () => {
      const patched = applyClodexPatches(source, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      expect(patched.content).toContain('function jh(e,n,r){/*ccpatch:ctx*/');
      expect(patched.content).toContain(INNER);
      const calls: unknown[][] = [];
      const fallbacks: unknown[] = [];
      const resolve = wrapperFrom(
        patched.content,
        (...a) => { calls.push(a); return 400_000; },
        m => { fallbacks.push(m); return false; },
      );
      // Consumers pass no options object. A baked window wins even though the clamp would cut it.
      expect(resolve('sol', [])).toBe(272_000);
      expect(resolve('  SOL  ', [])).toBe(272_000);
      expect(resolve('clodex:openai:mystery', [])).toBe(128_000);
      expect(calls).toHaveLength(0);
      expect(fallbacks).toHaveLength(0);
      // An unbaked model is Claude Code's business: the fallback picks the beta flag and the
      // clamp's own default applies the latch; explicit flags reach both unchanged.
      expect(resolve('claude-sonnet-4-6', [])).toBe(200_000);
      expect(resolve('claude-sonnet-4-6', [], { context1mBeta: true, longContextCredits: false })).toBe(400_000);
      expect(calls).toEqual([
        ['claude-sonnet-4-6', [], false],
        ['claude-sonnet-4-6', [], true],
      ]);
      expect(fallbacks).toEqual(['claude-sonnet-4-6']);
    });

    it('exempts a table model from the clamp applied to its stored window', () => {
      const patched = applyClodexPatches(source, config);

      expect(patched.content).toContain('function LXt(e){/*ccpatch:ctx-credits*/');
      expect(patched.content.match(/\/\*ccpatch:ctx-credits\*\//g)).toHaveLength(1);
      const line = patched.content.split('\n').find(l => l.includes('function LXt(e){/*ccpatch:ctx-credits*/'));
      const { jw } = new Function('qft', 'mVa', 'Bx', `${line}; return { jw };`)(
        () => false, clamp, 200_000,
      ) as { jw: (facts: unknown) => number };
      const facts = (model: string, window: number) => ({
        model,
        modelContextWindow: window,
        modelContextWindowWithoutContext1m: window,
      });
      expect(jw(facts('sol', 272_000))).toBe(272_000);
      expect(jw(facts('clodex:openai:mystery', 1_000_000))).toBe(1_000_000);
      expect(jw(facts('claude-opus-4-7', 1_000_000))).toBe(200_000);
      expect(jw(facts('claude-sonnet-4-6', 180_000))).toBe(180_000);
    });

    it('refreshes both copies of the table and keeps the build\'s parameter names', () => {
      const renamed = source
        .replace(WRAPPER, 'function Kh(a,i,o){let u=tB(a,i,o?.context1mBeta??Wft(a));'
          + 'return nVa(u,o?.longContextCredits)?Cx:u}')
        .replace('function LXt(e){return mVa(Zzn(e))}', 'function LXt(a){return nVa(Zzn(a))}');
      const once = applyClodexPatches(renamed, config).content;
      expect(once).toContain('function Kh(a,i,o){/*ccpatch:ctx*/');
      expect(once).toContain('[String(a||"").trim().toLowerCase()]');
      expect(once).toContain('function LXt(a){/*ccpatch:ctx-credits*/');

      const updated = applyClodexPatches(once, {
        ...config,
        'clodex:openai:mystery': { context: 131_072, display: 'Mystery (OpenAI)' },
      });
      expect(updated.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window (refresh)' });
      expect(updated.content.match(/\/\*ccpatch:ctx\*\//g)).toHaveLength(1);
      expect(updated.content.match(/\/\*ccpatch:ctx-credits\*\//g)).toHaveLength(1);
      const tables = [...updated.content.matchAll(/\/\*ccpatch:ctx(?:-credits)?\*\/(?:var _ccw=\(|if\(\()(\{[^{}]*\})\)/g)]
        .map(m => JSON.parse(m[1]!) as Record<string, number>);
      expect(tables).toHaveLength(2);
      for (const t of tables) expect(t['clodex:openai:mystery']).toBe(131_072);
      expect(updated.content).toContain('[String(a||"").trim().toLowerCase()]');
      expect(updated.content).toContain('[String(a.model||"").trim().toLowerCase()]');
    });

    // Without the default, what pins the wrapper is the body alone: all three parameters
    // reach the inner call, the beta flag's fallback reads the model, the clamp reads the
    // bound result and the options object, the unclamped branch returns the bound result,
    // and the two option keys are the ones Claude Code spells. Each decoy breaks one link.
    it.each([
      { link: 'the model reaches the inner call', from: 'sB(e,n,', to: 'sB(n,n,' },
      { link: 'the betas reach the inner call', from: 'sB(e,n,', to: 'sB(e,e,' },
      { link: 'the options object feeds the inner call', from: 'r?.context1mBeta', to: 'q?.context1mBeta' },
      { link: 'the beta fallback reads the model', from: '??qft(e)', to: '??qft(n)' },
      { link: 'the optional-chained beta flag has a fallback', from: '??qft(e)', to: '' },
      { link: 'the inner call reads context1mBeta', from: 'r?.context1mBeta', to: 'r?.context2mBeta' },
      { link: 'the clamp reads the bound result', from: 'mVa(g,', to: 'mVa(t,' },
      { link: 'the clamp reads the options object', from: 'r?.longContextCredits', to: 'q?.longContextCredits' },
      { link: 'the clamp reads longContextCredits', from: 'r?.longContextCredits', to: 'r?.shortContextCredits' },
      { link: 'the unclamped branch returns the bound result', from: '?Bx:g}', to: '?Bx:t}' },
    ])('does not bind a lookalike in which $link fails', ({ from, to }) => {
      const decoy = WRAPPER.replace('function jh(', 'function Dcy(').replace(from, to);
      expect(decoy).not.toContain(from);

      const patched = applyClodexPatches(`${source}\n${decoy}`, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 7: per-model context window' });
      expect(patched.content).toContain(decoy);
      expect(patched.content.match(/\/\*ccpatch:ctx\*\//g)).toHaveLength(1);
      expect(patched.content).toContain('function jh(e,n,r){/*ccpatch:ctx*/');
    });

    it('refuses a bundle that carries both wrapper spellings rather than guess', () => {
      const older = 'function Bg(e,n,r={context1mBeta:oat(e),longContextCredits:XDe()}){'
        + 'let s=T1(e,n,r.context1mBeta);return qYs(s,r.longContextCredits)?cD:s}';
      expect(() => applyClodexPatches(`${source}\n${older}`, config)).toThrow(
        'clodex patch: ambiguous anchor: PATCH 7: per-model context window',
      );
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH 8a against the effort gate Claude Code 2.1.323 ships.
  //
  // 2.1.323 let the plain effort gate take a `{model,capabilities}` entry as well
  // as a model id, so the gate binds the id before its denylist check. The old
  // anchor required the denylist check to open the body and reported "anchor not
  // found" on all eight published builds, which made `clodex patch` refuse the
  // install. The xhigh and max gates kept the old shape in the same release.
  // ---------------------------------------------------------------------------
  describe('PATCH 8a against a gate that normalizes its model argument first', () => {
    // Verbatim from the 2.1.323 darwin-arm64 bundle, up to the override lookup; the
    // rest of the body is the fixture's usual fall-through. The other seven builds
    // differ only in minified names.
    const NORMALIZING_GATE = 'function db(e){let n=hge(e);if(Gqr(n))return!1;let r=Bqe(n,"effort");'
      + 'if(r!==void 0)return r;return!1}';
    const PLAIN_GATE = 'function OI(e){if(SNr(e))return!1;let t=Ede(e,"effort");if(t!==void 0)return t;return!1}';
    // The normalizer, verbatim from the same bundle.
    const NORMALIZER = 'function hge(e){return typeof e==="string"?e:e.model}';
    const source = CLAUDE_FIXTURE.replace(PLAIN_GATE, `${NORMALIZER}\n${NORMALIZING_GATE}`);

    /** The patched gate, pulled back out of the bundle and RUN against stubbed callees. */
    function gateFrom(patched: string, denied: ReadonlySet<string> = new Set()): (model: unknown) => unknown {
      const declaration = patched
        .split('\n')
        .find(line => line.startsWith('function db(') && line.includes('/*ccpatch:effort*/'));
      expect(declaration).toBeDefined();
      const make = new Function('hge', 'Gqr', 'Bqe', `${declaration}; return db;`) as (
        hge: (entry: unknown) => unknown,
        Gqr: (model: unknown) => boolean,
        Bqe: (model: unknown, capability: string) => unknown,
      ) => (model: unknown) => unknown;
      // hge is 2.1.323's own normalizer; Bqe answers "native" so a fall-through is visible.
      return make(
        entry => (typeof entry === 'string' ? entry : (entry as { model: unknown }).model),
        model => denied.has(String(model)),
        () => 'native',
      );
    }

    it('applies, and reads the model id the gate binds rather than its raw argument', () => {
      expect(source, 'the fixture must carry the 2.1.323 gate').toContain(NORMALIZING_GATE);

      const patched = applyClodexPatches(source, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 8a: effort capability' });
      expect(patched.content).toContain(
        'function db(e){let n=hge(e);if(Gqr(n))return!1;/*ccpatch:effort*/',
      );
      const gate = gateFrom(patched.content);
      expect(gate('sol')).toBe(true);
      expect(gate('  SOL  ')).toBe(true);
      // The case the raw argument gets wrong: String(entry) is "[object Object]".
      expect(gate({ model: 'sol', capabilities: {} })).toBe(true);
      expect(gate('clodex:openai:mystery')).toBe(false);
      expect(gate({ model: 'sonnet' })).toBe('native');
    });

    it('still lets the native denylist refuse a model before the table is consulted', () => {
      const gate = gateFrom(applyClodexPatches(source, config).content, new Set(['sol']));
      expect(gate('sol')).toBe(false);
      expect(gate({ model: 'sol' })).toBe(false);
    });

    // What pins the site once a leading statement is allowed is that the binding is made from
    // the parameter and that the denylist check and the override lookup both read it. Each
    // decoy below breaks exactly one of those links. Alongside the real gate it must neither be
    // patched nor make the site ambiguous.
    it.each([
      {
        link: 'the denylist check reads the binding',
        decoy: 'function Dcy(e){let n=hge(e);if(Gqr(e))return!1;let r=Bqe(n,"effort");',
      },
      {
        link: 'the override lookup reads the binding',
        decoy: 'function Dcy(e){let n=hge(e);if(Gqr(n))return!1;let r=Bqe(e,"effort");',
      },
      {
        link: 'the binding is made from the parameter',
        decoy: 'function Dcy(e){let n=hge(x);if(Gqr(n))return!1;let r=Bqe(n,"effort");',
      },
    ])('does not bind a lookalike that breaks the rule that $link', ({ decoy: head }) => {
      const decoy = `${head}if(r!==void 0)return r;return!1}`;
      const patched = applyClodexPatches(`${source}\n${decoy}`, config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 8a: effort capability' });
      expect(patched.content).toContain(decoy);
      expect(patched.content.match(/\/\*ccpatch:effort\*\//g)).toHaveLength(1);
    });

    // 2.1.323 normalizes only the plain effort gate, but the xhigh and max gates share the
    // anchor builder, so the same shape there must patch the same way.
    it('patches an xhigh gate of the same shape through its binding', () => {
      const plainXhigh = 'function I_e(e){if(SNr(e))return!1;let t=Ede(e,"xhigh_effort");'
        + 'if(t!==void 0)return t;return!1}';
      const normalizedXhigh = 'function I_e(e){let n=hge(e);if(SNr(n))return!1;let t=Ede(n,"xhigh_effort");'
        + 'if(t!==void 0)return t;return!1}';
      expect(source).toContain(plainXhigh);

      const patched = applyClodexPatches(source.replace(plainXhigh, normalizedXhigh), config);

      expect(patched.results).toContainEqual({ status: 'OK', name: 'PATCH 8b: xhigh effort capability' });
      expect(patched.content).toMatch(
        /function I_e\(e\)\{let n=hge\(e\);if\(SNr\(n\)\)return!1;\/\*ccpatch:xhigh-effort\*\/var _ccv=[^;]*\[String\(n\|\|""\)/,
      );
    });

    // The same 2.1.323 module also ships the opposite helper, `cqn`, which turns an id INTO an
    // entry. A gate bound through that would key the table on an object and never match, while
    // the site still reported OK. It has to fail instead, so the release canary sees it.
    it('refuses a gate whose binding comes from a helper that does not return the id', () => {
      const entryNormalizer = source
        .replace(NORMALIZER, 'function cqn(e){return typeof e==="string"?{model:e,canonical:at(e)}:e}')
        .replace('let n=hge(e);', 'let n=cqn(e);');
      expect(entryNormalizer).toContain('let n=cqn(e);');

      const patched = applyClodexPatches(entryNormalizer, config);

      expect(patched.results).toContainEqual({
        status: 'FAIL',
        name: 'PATCH 8a: effort capability',
        extra: 'cqn is not a model-id normalizer',
      });
      expect(patched.content).not.toContain('/*ccpatch:effort*/');
    });

    it('keeps reading the bound id when a later run refreshes the table', () => {
      const once = applyClodexPatches(source, config).content;
      const updated = applyClodexPatches(once, {
        ...config,
        'clodex:openai:mystery': {
          ...config['clodex:openai:mystery'],
          effort: { levels: ['low', 'medium', 'high'], defaultLevel: 'high' },
        },
      });

      expect(updated.results).toContainEqual({
        status: 'OK',
        name: 'PATCH 8a: effort capability (refresh)',
      });
      const gate = gateFrom(updated.content);
      expect(gate({ model: 'clodex:openai:mystery' })).toBe(true);
      expect(gate({ model: 'sol' })).toBe(true);
    });
  });

  it('keeps identity and context patches when every effort anchor drifts', () => {
    const patched = applyClodexPatches(CLAUDE_CORE_FIXTURE, config);

    expect(patched.content).toContain('.enum(["sonnet","opus","haiku","fable","sol","clodex:openai:mystery"])');
    expect(patched.content).toContain('/*ccpatch:ctx*/');
    expect(patched.results.slice(0, 7).map(result => [result.name, result.status])).toEqual([
      ['PATCH 1: Agent tool model enum', 'OK'],
      ['PATCH 3: known-alias validator list', 'OK'],
      ['PATCH 6: alias resolver switch', 'OK'],
      ['PATCH 5: model picker options', 'OK'],
      ['PATCH 11: catalog picker options', 'OK'],
      ['PATCH 4: Agent tool model description', 'OK'],
      ['PATCH 7: per-model context window', 'OK'],
    ]);
    expect(patched.results.slice(7, -1)).toEqual([
      { status: 'FAIL', name: 'PATCH 8a: effort capability', extra: 'anchor not found' },
      { status: 'FAIL', name: 'PATCH 8b: xhigh effort capability', extra: 'anchor not found' },
      { status: 'FAIL', name: 'PATCH 8c: max effort capability', extra: 'anchor not found' },
      { status: 'FAIL', name: 'PATCH 9: default effort', extra: 'anchor not found' },
    ]);
    expect(patched.results.at(-1)).toEqual({
      status: 'OK',
      name: 'PATCH 10: child network environment',
    });
  });

  it('refreshes every baked effort table when extended capabilities are removed', () => {
    const once = runPatchScript(config);
    const updatedConfig: Parameters<typeof applyClodexPatches>[1] = {
      ...config,
      'clodex:openai-oauth:gpt-5.6-sol': {
        ...config['clodex:openai-oauth:gpt-5.6-sol'],
        effort: {
          levels: ['low', 'medium', 'high'],
          defaultLevel: 'high',
        },
      },
    };
    const updated = runPatchScript(updatedConfig, once);

    const base = updated.match(/\/\*ccpatch:effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const xhigh = updated.match(/\/\*ccpatch:xhigh-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const max = updated.match(/\/\*ccpatch:max-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const defaults = updated.match(/\/\*ccpatch:default-effort\*\/var _cce=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];

    expect(JSON.parse(base!)).toEqual({
      sol: true,
      'sol[1m]': true,
      'clodex:openai-oauth:gpt-5.6-sol': true,
      'clodex:openai-oauth:gpt-5.6-sol[1m]': true,
      'clodex:openai:mystery': false,
      'clodex:openai:mystery[1m]': false,
    });
    expect(JSON.parse(xhigh!)).toEqual({
      sol: false,
      'sol[1m]': false,
      'clodex:openai-oauth:gpt-5.6-sol': false,
      'clodex:openai-oauth:gpt-5.6-sol[1m]': false,
      'clodex:openai:mystery': false,
      'clodex:openai:mystery[1m]': false,
    });
    expect(JSON.parse(max!)).toEqual({
      sol: false,
      'sol[1m]': false,
      'clodex:openai-oauth:gpt-5.6-sol': false,
      'clodex:openai-oauth:gpt-5.6-sol[1m]': false,
      'clodex:openai:mystery': false,
      'clodex:openai:mystery[1m]': false,
    });
    expect(JSON.parse(defaults!)).toEqual({
      sol: 'high',
      'sol[1m]': 'high',
      'clodex:openai-oauth:gpt-5.6-sol': 'high',
      'clodex:openai-oauth:gpt-5.6-sol[1m]': 'high',
    });
  });

  it('keeps capability denials and clears defaults when effort is removed', () => {
    const once = runPatchScript(config);
    const { effort: _effort, ...withoutEffort } = config['clodex:openai-oauth:gpt-5.6-sol'];
    const updated = runPatchScript({
      ...config,
      'clodex:openai-oauth:gpt-5.6-sol': withoutEffort,
    }, once);

    const base = updated.match(/\/\*ccpatch:effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const xhigh = updated.match(/\/\*ccpatch:xhigh-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const max = updated.match(/\/\*ccpatch:max-effort\*\/var _ccv=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];
    const defaults = updated.match(/\/\*ccpatch:default-effort\*\/var _cce=Object\.assign\(Object\.create\(null\),(\{[^{}]*\})\)/)?.[1];

    const disabledVerdicts = {
      sol: false,
      'sol[1m]': false,
      'clodex:openai-oauth:gpt-5.6-sol': false,
      'clodex:openai-oauth:gpt-5.6-sol[1m]': false,
      'clodex:openai:mystery': false,
      'clodex:openai:mystery[1m]': false,
    };
    expect(JSON.parse(base!)).toEqual(disabledVerdicts);
    expect(JSON.parse(xhigh!)).toEqual(disabledVerdicts);
    expect(JSON.parse(max!)).toEqual(disabledVerdicts);
    expect(JSON.parse(defaults!)).toEqual({});

    for (const { functionName } of CAPABILITY_GATES) {
      expect(executeCapability(updated, functionName, 'sol', true)).toBe(false);
      expect(executeCapability(updated, functionName, 'sol[1m]', true)).toBe(false);
      expect(executeCapability(
        updated,
        functionName,
        'clodex:openai-oauth:gpt-5.6-sol',
        true,
      )).toBe(false);
      expect(executeCapability(
        updated,
        functionName,
        'clodex:openai-oauth:gpt-5.6-sol[1m]',
        true,
      )).toBe(false);
    }
    expect(executeDefaultEffort(updated, 'sol', 'medium')).toBe('medium');
    expect(executeDefaultEffort(updated, 'sol[1m]', 'medium')).toBe('medium');
    expect(executeDefaultEffort(
      updated,
      'clodex:openai-oauth:gpt-5.6-sol',
      'medium',
    )).toBe('medium');
    expect(executeDefaultEffort(
      updated,
      'clodex:openai-oauth:gpt-5.6-sol[1m]',
      'medium',
    )).toBe('medium');
  });
});

describe('several saved aliases naming one model', () => {
  const aliases = [
    { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' },
    { name: 'sol61', providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' },
  ];
  const favorites = [{ providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' }];
  const meta = () => ({ contextWindow: 872_000 });

  it('keeps every alias, the first saved one as the primary', () => {
    const { config } = buildPatchModelConfig(favorites, aliases, meta);
    expect(config['clodex:openai-oauth:gpt-6.1-sol']).toEqual({
      alias: 'sol',
      moreAliases: ['sol61'],
      context: 872_000,
    });
  });

  it('gives each alias the context window and resolution, not only the last one', () => {
    const { config } = buildPatchModelConfig(favorites, aliases, meta);
    const out = applyClodexPatches(CLAUDE_FIXTURE, config).content;
    expect(out).toContain('"sol":872000');
    expect(out).toContain('"sol61":872000');
    expect(out).toContain('case"sol":return "sol";');
    expect(out).toContain('case"sol61":return "sol61";');
  });

  it('leaves the config hash of a one-alias-per-model config unchanged', () => {
    const single = { 'clodex:openai-oauth:gpt-6.1-sol': { alias: 'sol', context: 872_000 } };
    const withEmpty = { 'clodex:openai-oauth:gpt-6.1-sol': { alias: 'sol', context: 872_000, moreAliases: undefined } };
    expect(computePatchConfigHash(withEmpty)).toBe(computePatchConfigHash(single));
    const multi = buildPatchModelConfig(favorites, aliases, meta).config;
    expect(computePatchConfigHash(multi)).not.toBe(computePatchConfigHash(single));
  });

  // Each table below is fed by its own loop over a model's aliases, so each can drop the second
  // alias on its own while the context window and resolver above stay intact. These run the
  // patched functions for every alias rather than reading the emitted text.
  describe('every table the patch writes', () => {
    const SOL_LABEL = 'GPT-6.1 Sol (OpenAI (ChatGPT))';
    const PLAIN_LABEL = 'Plain (OpenAI)';
    // A reasoning model and a model without effort controls, each saved under two names.
    const twoModels = [
      { providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' },
      { providerId: 'openai', modelId: 'plain' },
    ];
    const fourAliases = [
      { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' },
      { name: 'sol61', providerId: 'openai-oauth', modelId: 'gpt-6.1-sol' },
      { name: 'plain', providerId: 'openai', modelId: 'plain' },
      { name: 'plain2', providerId: 'openai', modelId: 'plain' },
    ];
    const config = () => buildPatchModelConfig(twoModels, fourAliases, (_provider, model) => (
      model === 'gpt-6.1-sol'
        ? {
            contextWindow: 872_000,
            displayName: SOL_LABEL,
            effort: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
          }
        : { contextWindow: 128_000, displayName: PLAIN_LABEL }
    )).config;

    /** The values the patched Agent-tool `model` enum is built from, by running its expression. */
    function agentToolModels(source: string): string[] {
      const line = source.split('\n').find(candidate => candidate.startsWith('.enum('));
      expect(line).toBeDefined();
      let values: string[] = [];
      const schema = { optional: () => schema, describe: () => schema };
      Function('z', 'hint', `return z${line};`)(
        { enum: (members: string[]) => { values = members; return schema; } },
        () => false,
      );
      return values;
    }

    /** The patched known-model list, by running its declaration. */
    function knownModels(source: string): string[] {
      const line = source.split('\n').find(candidate => candidate.startsWith('var KNOWN='));
      expect(line).toBeDefined();
      return Function(`${line};return KNOWN;`)() as string[];
    }

    it('gives every alias its model\'s effort levels and default, with or without [1m]', () => {
      const out = runPatchScript(config(), CLAUDE_PROXY_EFFORT_FIXTURE);
      for (const name of ['sol', 'sol61', 'sol[1m]', 'sol61[1m]']) {
        // A native answer of false, so only the baked verdict can say true.
        expect(
          CAPABILITY_GATES.map(({ functionName }) => executeCapability(out, functionName, name, false)),
          name,
        ).toEqual([true, true, true]);
        // A native default that disagrees, so only the baked default answers high.
        expect(executeDefaultEffort(out, name, 'medium'), name).toBe('high');
      }
      // A model without effort controls is still a configured model under every name: the native
      // answer of true must not leak through for its second alias either.
      for (const name of ['plain', 'plain2', 'plain2[1m]']) {
        expect(
          CAPABILITY_GATES.map(({ functionName }) => executeCapability(out, functionName, name, true)),
          name,
        ).toEqual([false, false, false]);
        expect(executeDefaultEffort(out, name, 'medium'), name).toBe('medium');
      }
      // Under-scope: a name nobody saved still gets the native answer.
      expect(executeCapability(out, 'OI', 'unconfigured', true)).toBe(true);
    });

    it('accepts every alias as an Agent-tool model and a known model, and describes each', () => {
      const out = runPatchScript(config(), CLAUDE_PROXY_EFFORT_FIXTURE);
      const agentModels = agentToolModels(out);
      const known = knownModels(out);
      for (const name of ['sol', 'sol61', 'plain', 'plain2']) {
        expect(agentModels.filter(model => model === name), name).toHaveLength(1);
        expect(known.filter(model => model === name), name).toHaveLength(1);
      }
      expect(agentModels).not.toContain('unconfigured');
      expect(known).not.toContain('unconfigured');
      // An aliased model is known by its aliases, never its canonical id.
      expect(agentModels).not.toContain('clodex:openai-oauth:gpt-6.1-sol');
      expect(out).toContain(
        `Additional custom models: sol = ${SOL_LABEL}; sol61 = ${SOL_LABEL}; `
        + `plain = ${PLAIN_LABEL}; plain2 = ${PLAIN_LABEL}.`,
      );
    });

    // Local patches are checked against these proofs. A local edit that redirects only the
    // second alias leaves its case label in place, so re-running the resolver patch is a no-op
    // and cannot notice it: the proof of that alias's own case is what does.
    it('protects each alias\'s resolver case on its own before local patches run', () => {
      const desired = config();
      const patched = applyClodexPatches(CLAUDE_FIXTURE, desired);
      const proofs = captureBuiltInPatchProofs(patched.content, desired, patched.results);
      expect(builtInPatchProofsChanged(patched.content, proofs)).toBe(false);
      expect(builtInPatchProofsChanged(
        patched.content.replace('case"sol61":return "sol61";', 'case"sol61":return "sol";'),
        proofs,
      )).toBe(true);
    });
  });
});
