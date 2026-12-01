import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as p from '@clack/prompts';
import type { ModelInfo } from '../src/types.js';
import type { ServerModelInfo } from '../src/server/models.js';
import { loadRegistryProviders } from '../src/registry/load.js';

const originalStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const originalSetRawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');

const state = vi.hoisted(() => ({
  apiKey: 'real-key',
  savedPassword: null as string | null,
  listenMode: 'local' as 'local' | 'network' | null,
  savedListenMode: 'local' as 'local' | 'network',
  serverPassword: 'typed-password' as string | null,
  savedChoice: null as 'use-saved' | 'new-password' | null,
  savePassword: false as boolean | null,
  favoritesOnly: false,
  maskGatewayIds: true,
  startMode: 'quick' as 'configure' | 'quick' | null,
  modelAliases: [] as Array<{ name: string; providerId: string; modelId: string }>,
  startServerOptions: null as any,
  close: vi.fn<() => Promise<void>>(async () => undefined),
  askServerStartMode: vi.fn(async () => 'quick' as 'configure' | 'quick' | null),
  askFavoritesOnly: vi.fn(async () => false as boolean | null),
  askMaskGatewayIds: vi.fn(async () => true as boolean | null),
  askListenMode: vi.fn(async () => 'local' as 'local' | 'network' | null),
  askServerPassword: vi.fn(async () => 'typed-password' as string | null),
  askUseSavedServerPassword: vi.fn(async () => null as 'use-saved' | 'new-password' | null),
  askSaveServerPassword: vi.fn(async () => false as boolean | null),
}));

const models: ModelInfo[] = [{
  id: 'claude-test',
  name: 'Claude Test',
  isFree: false,
  brand: 'Claude',
  sourceBackend: 'zen',
  modelFormat: 'anthropic',
}];

vi.mock('../src/env.js', () => ({
  resolveApiKey: () => state.apiKey,
}));

vi.mock('../src/config.js', () => ({
  getSavedServerPassword: () => state.savedPassword,
  getServerExposedProviders: () => null,
  getServerMaskGatewayIds: () => true,
  getServerFavoritesOnly: () => false,
  getServerFreeModelsOnly: () => false,
  getServerListenMode: () => state.savedListenMode,
  loadPreferences: () => ({
    favoriteModels: [],
    modelAliases: state.modelAliases,
  }),
  setSavedServerPassword: (password: string) => {
    state.savedPassword = password;
  },
  setServerExposedProviders: vi.fn(),
  setServerMaskGatewayIds: vi.fn(),
  setServerFavoritesOnly: vi.fn(),
  setServerFreeModelsOnly: vi.fn(),
  setServerListenMode: vi.fn((mode: 'local' | 'network') => {
    state.savedListenMode = mode;
  }),
}));

vi.mock('../src/models.js', () => ({
  getModels: vi.fn(async () => ({ models, fromCache: false })),
}));

vi.mock('../src/registry/load.js', () => ({
  loadRegistryProviders: vi.fn(async () => [
    {
      id: 'zen',
      name: 'OpenCode Zen',
      apiKey: 'real-key',
      models: [
        {
          id: 'claude-test',
          name: 'Claude Test',
          family: 'claude',
          brand: 'Claude',
          modelFormat: 'anthropic' as const,
          upstreamModelId: 'claude-test',
          baseUrl: 'https://api.anthropic.com',
          contextWindow: 200000,
        },
      ],
    },
  ]),
}));

vi.mock('../src/registry/io.js', () => ({
  loadRegistry: vi.fn(() => ({ schemaVersion: 1, providers: [] })),
}));

vi.mock('../src/server/prompts.js', () => ({
  askServerStartMode: state.askServerStartMode,
  askFavoritesOnly: state.askFavoritesOnly,
  askFreeModelsOnly: async () => false,
  askMaskGatewayIds: state.askMaskGatewayIds,
  askListenMode: state.askListenMode,
  askSaveServerPassword: state.askSaveServerPassword,
  askServerPassword: state.askServerPassword,
  askUseSavedServerPassword: state.askUseSavedServerPassword,
}));

vi.mock('../src/server/provider-select.js', () => ({
  selectServerProviders: vi.fn(async () => []),
}));

// Keep runServerCommand's discovery registration away from the real
// ~/.clodex/server-runtime.json (a live server may be advertised there).
const discovery = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn(),
}));

vi.mock('../src/server-runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/server-runtime.js')>();
  return {
    ...actual,
    registerServerRuntimeState: discovery.register,
    unregisterServerRuntimeState: discovery.unregister,
  };
});

vi.mock('../src/server/router.js', () => ({
  startServer: vi.fn(async (options: any) => {
    state.startServerOptions = options;
    return {
      host: options.host,
      port: 17645,
      url: `http://${options.host}:17645`,
      close: state.close,
    };
  }),
}));

describe('runServerCommand', () => {
  beforeEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdin, 'setRawMode', { value: vi.fn(), configurable: true });
    state.apiKey = 'real-key';
    state.savedPassword = null;
    state.listenMode = 'local';
    state.savedListenMode = 'local';
    state.serverPassword = 'typed-password';
    state.savedChoice = null;
    state.savePassword = false;
    state.favoritesOnly = false;
    state.maskGatewayIds = true;
    state.startMode = 'configure';
    state.modelAliases = [];
    state.startServerOptions = null;
    state.close.mockClear();
    state.askServerStartMode.mockClear();
    state.askServerStartMode.mockImplementation(async () => state.startMode);
    state.askFavoritesOnly.mockClear();
    state.askFavoritesOnly.mockImplementation(async () => state.favoritesOnly);
    state.askMaskGatewayIds.mockClear();
    state.askMaskGatewayIds.mockImplementation(async () => state.maskGatewayIds);
    state.askListenMode.mockClear();
    state.askListenMode.mockImplementation(async () => state.listenMode);
    state.askServerPassword.mockClear();
    state.askServerPassword.mockImplementation(async () => state.serverPassword);
    state.askUseSavedServerPassword.mockClear();
    state.askUseSavedServerPassword.mockImplementation(async () => state.savedChoice);
    state.askSaveServerPassword.mockClear();
    state.askSaveServerPassword.mockImplementation(async () => state.savePassword);
    discovery.register.mockClear();
    discovery.unregister.mockClear();
    delete process.env['CLODEX_NO_DISCOVERY'];
  });

  afterEach(() => {
    delete process.env['CLODEX_NO_DISCOVERY'];
    if (originalStdinIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', originalStdinIsTTY);
    } else {
      delete (process.stdin as typeof process.stdin & { isTTY?: boolean }).isTTY;
    }
    if (originalSetRawMode) {
      Object.defineProperty(process.stdin, 'setRawMode', originalSetRawMode);
    } else {
      delete (process.stdin as typeof process.stdin & { setRawMode?: (mode: boolean) => void }).setRawMode;
    }
  });

  it('starts local mode on 127.0.0.1 without server password auth', async () => {
    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand();
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(state.startServerOptions).toMatchObject({
      host: '127.0.0.1',
      port: 17645,
      apiKey: 'registry-local',
      serverPassword: null,
    });
    expect(state.close).toHaveBeenCalledOnce();
    expect(discovery.register).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'endpoint',
      port: 17645,
      pid: process.pid,
    }));
    expect(discovery.unregister).toHaveBeenCalledOnce();
  });

  it('starts with an unrelated provider when another provider catalog is blocked', async () => {
    const catalog = Object.assign([
      {
        id: 'groq',
        name: 'Groq',
        apiKey: 'stored-groq-key',
        authType: 'api' as const,
        models: [{
          id: 'llama-test',
          name: 'Llama Test',
          family: 'llama',
          brand: 'Meta',
          modelFormat: 'openai' as const,
          upstreamModelId: 'llama-test',
          npm: '@ai-sdk/openai-compatible',
        }],
      },
    ], {
      blockedProviders: new Map([
        ['openai-oauth', 'CLODEX_KEY_OPENAI_OAUTH has no isolated model catalog'],
      ]),
    });

    const loader = vi.mocked(loadRegistryProviders);
    const previousImplementation = loader.getMockImplementation();
    loader.mockResolvedValue(catalog);
    try {
      const { runServerCommand } = await import('../src/server/index.js');
      const result = runServerCommand({ quick: true, noDiscovery: true });
      await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
      process.emit('SIGINT');

      await expect(result).resolves.toBe(0);
      const exposed = state.startServerOptions.catalog.list() as ServerModelInfo[];
      expect(exposed).toEqual([
        expect.objectContaining({ providerId: 'groq', id: 'llama-test' }),
      ]);
    } finally {
      if (previousImplementation) loader.mockImplementation(previousImplementation);
    }
  });

  it('keeps an alias valid on the OpenAI-format endpoint when it collides only with a Sign in with ChatGPT id', async () => {
    const model = (id: string) => ({
      id, name: id, family: 'gpt', brand: 'OpenAI', modelFormat: 'openai' as const, upstreamModelId: id, npm: '@ai-sdk/openai',
    });
    const catalog = Object.assign([
      { id: 'openai-oauth', name: 'OpenAI (ChatGPT)', apiKey: 't', authType: 'oauth' as const, chatGptBackend: 'codex' as const, models: [model('gpt-6-sol'), model('gpt-6-luna')] },
      { id: 'chatgpt', name: 'ChatGPT', apiKey: 't', authType: 'oauth' as const, chatGptBackend: 'siwc' as const, models: [model('gpt-6-sol'), model('gpt-6.2-sol'), model('gpt-6.3-sol')] },
    ], { blockedProviders: new Map() });
    state.modelAliases = [
      { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-6-sol' },
      // Named like a model only the chatgpt provider has.
      { name: 'gpt-6.2-sol', providerId: 'openai-oauth', modelId: 'gpt-6-luna' },
      // Also a chatgpt-only id, but aimed at a chatgpt model: the OpenAI side cannot serve it.
      { name: 'gpt-6.3-sol', providerId: 'chatgpt', modelId: 'gpt-6-sol' },
    ];
    const loader = vi.mocked(loadRegistryProviders);
    const previousImplementation = loader.getMockImplementation();
    loader.mockResolvedValue(catalog as never);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    try {
      const { runServerCommand } = await import('../src/server/index.js');
      const result = runServerCommand({ quick: true, noDiscovery: true });
      await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
      process.emit('SIGINT');
      await expect(result).resolves.toBe(0);
      const served = state.startServerOptions.catalog;
      // Anthropic side: the id wins, as before.
      expect(served.get('gpt-6.2-sol')).toMatchObject({ providerId: 'chatgpt' });
      // OpenAI side: the alias, to the Codex model, instead of a refused chatgpt model.
      expect(served.openAi.get('gpt-6.2-sol')).toMatchObject({ providerId: 'openai-oauth', id: 'gpt-6-luna' });
      expect(served.openAi.get('sol')).toMatchObject({ providerId: 'openai-oauth', id: 'gpt-6-sol' });
      // Echoed verbatim on the side where it is an alias, and warned about only for the other.
      expect(state.startServerOptions.openAiAliasNames).toEqual(new Set(['sol', 'gpt-6.2-sol', 'gpt-6.3-sol']));
      expect(state.startServerOptions.aliasNames).toEqual(new Set(['sol']));
      const warned = warn.mock.calls.flat().join('\n');
      expect(warned).toContain(
        '"gpt-6.2-sol" — conflicts with a catalog model id on the Anthropic endpoint (still active on the OpenAI endpoint)',
      );
      expect(warned).toMatch(/"gpt-6\.3-sol" — conflicts with a catalog model id$/m);
      expect(warned).not.toContain('"gpt-6.3-sol" — conflicts with a catalog model id on the Anthropic endpoint');
      expect(served.openAi.get('gpt-6.3-sol')).toBeUndefined();
    } finally {
      warn.mockRestore();
      if (previousImplementation) loader.mockImplementation(previousImplementation);
    }
  });

  it('reports exact inactive aliases and passes only accepted names to the server', async () => {
    state.modelAliases = [
      { name: 'Active', providerId: 'zen', modelId: 'claude-test' },
      { name: 'Orbit', providerId: 'zen', modelId: 'claude-test' },
      { name: 'ORBIT', providerId: 'other', modelId: 'model-b' },
      { name: 'default', providerId: 'zen', modelId: 'claude-test' },
      { name: 'ArChIvEd', providerId: 'missing', modelId: 'gone' },
      { name: 'ARCHIVED', providerId: 'missing', modelId: 'gone' },
      { name: 'CLAUDE-TEST', providerId: 'zen', modelId: 'claude-test' },
    ];
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    try {
      const { runServerCommand } = await import('../src/server/index.js');
      const result = runServerCommand({ quick: true, noDiscovery: true });
      await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
      process.emit('SIGINT');

      await expect(result).resolves.toBe(0);
      expect(warn).toHaveBeenCalledWith(
        '6 saved model aliases inactive. Saved entries were preserved.\n'
        + '  "Orbit" — conflicting targets\n'
        + '  "ORBIT" — conflicting targets\n'
        + '  "default" — reserved client name\n'
        + '  "ArChIvEd" — target unavailable\n'
        + '  "ARCHIVED" — target unavailable\n'
        + '  "CLAUDE-TEST" — conflicts with a catalog model id',
      );
      expect(state.startServerOptions.aliasNames).toEqual(new Set(['active']));
      expect(state.startServerOptions.catalog.get('active')).toMatchObject({
        id: 'claude-test',
        providerId: 'zen',
      });
      expect(state.startServerOptions.catalog.get('orbit')).toBeUndefined();
      expect(state.startServerOptions.catalog.get('archived')).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('--no-discovery starts the server without registering it for wrapper discovery', async () => {
    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand({ noDiscovery: true });
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(discovery.register).not.toHaveBeenCalled();
    expect(discovery.unregister).not.toHaveBeenCalled();
  });

  it('CLODEX_NO_DISCOVERY=1 also skips discovery registration', async () => {
    process.env['CLODEX_NO_DISCOVERY'] = '1';
    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand();
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(discovery.register).not.toHaveBeenCalled();
  });

  it('starts network mode on 0.0.0.0 and saves a typed password only when requested', async () => {
    state.listenMode = 'network';
    state.savePassword = true;

    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand();
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGTERM');

    await expect(result).resolves.toBe(0);
    expect(state.startServerOptions).toMatchObject({
      host: '0.0.0.0',
      serverPassword: 'typed-password',
    });
    expect(state.savedPassword).toBe('typed-password');
  });

  it('can reuse a saved server password without prompting to save it again', async () => {
    state.listenMode = 'network';
    state.savedPassword = 'saved-password';
    state.savedChoice = 'use-saved';

    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand();
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(state.startServerOptions).toMatchObject({
      host: '0.0.0.0',
      serverPassword: 'saved-password',
    });
    expect(state.savedPassword).toBe('saved-password');
  });

  it('quick starts from saved settings without prompting for start mode or listen mode', async () => {
    state.savedListenMode = 'local';

    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand({ quick: true } as any);
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(state.askServerStartMode).not.toHaveBeenCalled();
    expect(state.askListenMode).not.toHaveBeenCalled();
    expect(state.startServerOptions).toMatchObject({
      host: '127.0.0.1',
      serverPassword: null,
    });
  });

  it('quick network launch can use a one-run password flag without password prompts', async () => {
    const { runServerCommand } = await import('../src/server/index.js');
    const result = runServerCommand({ quick: true, listenMode: 'network', password: 'one-run-secret' } as any);
    await vi.waitFor(() => expect(state.startServerOptions).not.toBeNull());
    process.emit('SIGINT');

    await expect(result).resolves.toBe(0);
    expect(state.askServerStartMode).not.toHaveBeenCalled();
    expect(state.askListenMode).not.toHaveBeenCalled();
    expect(state.askServerPassword).not.toHaveBeenCalled();
    expect(state.askUseSavedServerPassword).not.toHaveBeenCalled();
    expect(state.startServerOptions).toMatchObject({
      host: '0.0.0.0',
      serverPassword: 'one-run-secret',
    });
  });

  it('quick network launch fails clearly when no saved or one-run password is available', async () => {
    state.listenMode = 'network';
    state.savedPassword = null;
    state.serverPassword = null;

    const { runServerCommand } = await import('../src/server/index.js');
    const result = await runServerCommand({ quick: true, listenMode: 'network' } as any);

    expect(result).toBe(1);
    expect(state.askServerStartMode).not.toHaveBeenCalled();
    expect(state.askListenMode).not.toHaveBeenCalled();
    expect(state.askServerPassword).not.toHaveBeenCalled();
    expect(state.startServerOptions).toBeNull();
  });
});

describe('formatModelCatalogLines', () => {
  it('formats models as compact one-line rows and hides exact duplicate rows', async () => {
    const { formatModelCatalogLines } = await import('../src/server/index.js');
    const catalogModels: ServerModelInfo[] = [
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        isFree: false,
        brand: 'DeepSeek',
        sourceBackend: 'go',
        modelFormat: 'openai',
      },
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        isFree: false,
        brand: 'DeepSeek',
        sourceBackend: 'go',
        modelFormat: 'openai',
      },
      {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        isFree: false,
        brand: 'GLM',
        sourceBackend: 'go',
        modelFormat: 'openai',
      },
    ];

    const lines = formatModelCatalogLines(catalogModels);

    expect(lines).toContain('  go (2, 1 duplicate hidden)');
    expect(lines.some(line => line.includes('#') && line.includes('Model') && line.includes('Anthropic ID') && line.includes('OpenAI ID'))).toBe(true);
    expect(lines.some(line => line.includes('DeepSeek V4 Flash') && line.includes('anthropic-go__deepseek-v4-flash') && line.includes('deepseek-v4-flash'))).toBe(true);
    expect(lines.filter(line => line.includes('DeepSeek V4 Flash'))).toHaveLength(1);
  });
});
