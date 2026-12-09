// tests/cli.test.ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import * as p from '@clack/prompts';
import { parseArgs, rootHelpText, claudeHelpText, serverHelpText, modelsHelpText, patchHelpText, installVscodeLauncherHelpText, main, runClaudeCommand } from '../src/cli.js';
import { VERSION } from '../src/constants.js';
import { fetchProviderCatalog, resolveLocalProviderApiKey, selectionWarningAlreadyPrinted } from '../src/provider-catalog.js';
import { startProxyCatalog } from '../src/proxy.js';
import { launchClaude } from '../src/launch.js';

vi.mock('../src/launch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/launch.js')>();
  return {
    ...actual,
    findClaudeBinary: vi.fn(() => '/fake/claude'),
    launchClaude: vi.fn(async () => 0),
  };
});

vi.mock('../src/proxy.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/proxy.js')>();
  return { ...actual, startProxyCatalog: vi.fn(actual.startProxyCatalog) };
});

vi.mock('../src/first-run.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/first-run.js')>();
  return { ...actual, needsFirstRunSetup: vi.fn(async () => false) };
});

vi.mock('../src/patcher.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/patcher.js')>();
  return { ...actual, runLaunchPatchCheck: vi.fn(async () => undefined) };
});

vi.mock('../src/provider-catalog.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/provider-catalog.js')>();
  return {
    ...actual,
    fetchProviderCatalog: vi.fn(),
    resolveLocalProviderApiKey: vi.fn(),
    selectionWarningAlreadyPrinted: vi.fn(() => false),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseArgs', () => {
  it('parses bare root command without launching claude', () => {
    expect(parseArgs([])).toEqual({
      command: 'root',
      showHelp: true,
      showVersion: false,
      dryRun: false,
      trace: false,
      claudeArgs: [],
    });
  });

  it('parses root help and version', () => {
    expect(parseArgs(['--help'])).toMatchObject({ command: 'root', showHelp: true });
    expect(parseArgs(['-h'])).toMatchObject({ command: 'root', showHelp: true });
    expect(parseArgs(['--version'])).toMatchObject({ command: 'root', showVersion: true });
    expect(parseArgs(['-v'])).toMatchObject({ command: 'root', showVersion: true });
  });

  it('parses claude command with no passthrough args', () => {
    expect(parseArgs(['claude'])).toMatchObject({
      command: 'claude',
      showHelp: false,
      dryRun: false,
      trace: false,
      claudeArgs: [],
    });
  });

  it('parses bridge-mode flags on claude and server', () => {
    expect(parseArgs(['claude', '--proxy', '-c'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'proxy',
      claudeArgs: ['-c'],
    });
    expect(parseArgs(['claude', '--endpoint'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'endpoint',
    });
    expect(parseArgs(['server', '--proxy'])).toMatchObject({
      command: 'server',
      bridgeMode: 'proxy',
    });
    expect(parseArgs(['server', '--endpoint'])).toMatchObject({
      command: 'server',
      bridgeMode: 'endpoint',
    });
    // bare commands leave bridgeMode undefined so the saved default applies
    expect(parseArgs(['claude']).bridgeMode).toBeUndefined();
    expect(parseArgs(['server']).bridgeMode).toBeUndefined();
  });

  it('rejects the removed --http-proxy alias', () => {
    // claude passes unknown flags through to Claude Code rather than erroring
    expect(parseArgs(['claude', '--http-proxy'])).toMatchObject({
      command: 'claude',
      claudeArgs: ['--http-proxy'],
    });
    expect(parseArgs(['claude', '--http-proxy']).bridgeMode).toBeUndefined();
    expect(parseArgs(['server', '--http-proxy'])).toMatchObject({
      error: 'Unknown server option: --http-proxy',
    });
  });

  it('parses --save-mode only together with a bridge-mode flag', () => {
    expect(parseArgs(['claude', '--proxy', '--save-mode'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'proxy',
      saveBridgeMode: true,
    });
    expect(parseArgs(['server', '--endpoint', '--save-mode'])).toMatchObject({
      command: 'server',
      bridgeMode: 'endpoint',
      saveBridgeMode: true,
    });
    // order does not matter
    expect(parseArgs(['server', '--save-mode', '--proxy'])).toMatchObject({
      bridgeMode: 'proxy',
      saveBridgeMode: true,
    });
    // --save-mode without a mode flag is an error with guidance
    expect(parseArgs(['claude', '--save-mode']).error).toContain('--endpoint or --proxy');
    expect(parseArgs(['server', '--save-mode']).error).toContain('--endpoint or --proxy');
  });

  it('parses claude dry-run, trace, and passthrough flags', () => {
    expect(parseArgs(['claude', '--dry-run', '-c'])).toMatchObject({
      command: 'claude',
      dryRun: true,
      claudeArgs: ['-c'],
    });
    expect(parseArgs(['claude', '--trace', '--resume', 'abc-123'])).toMatchObject({
      command: 'claude',
      trace: true,
      claudeArgs: ['--resume', 'abc-123'],
    });
    expect(parseArgs(['claude', '--', '--print', 'hello'])).toMatchObject({
      command: 'claude',
      claudeArgs: ['--print', 'hello'],
    });
    // --fast is a clodex launch flag (Codex fast mode), never forwarded to the child CLI.
    expect(parseArgs(['claude', '--fast', '-c'])).toMatchObject({
      command: 'claude',
      fast: true,
      claudeArgs: ['-c'],
    });
  });

  it('parses claude boot provider/model flags', () => {
    expect(parseArgs(['claude', '--provider', 'openai-oauth', '--model', 'gpt-5.6-sol'])).toMatchObject({
      command: 'claude',
      launchProvider: 'openai-oauth',
      launchModel: 'gpt-5.6-sol',
      claudeArgs: [],
    });
    expect(parseArgs(['claude', '--provider=openai', '--model=gpt-5.5'])).toMatchObject({
      launchProvider: 'openai',
      launchModel: 'gpt-5.5',
    });
    expect(parseArgs(['claude', '--provider'])).toMatchObject({
      error: 'Missing value for --provider',
    });
  });

  it('parses server options', () => {
    expect(parseArgs(['server', '--quick'])).toMatchObject({ command: 'server', serverQuick: true });
    expect(parseArgs(['server', '--listen', 'network'])).toMatchObject({ serverListenMode: 'network' });
    expect(parseArgs(['server', '--listen=bogus'])).toMatchObject({ error: '--listen must be "local" or "network"' });
    expect(parseArgs(['server', '--providers', 'favorites'])).toMatchObject({ serverProvidersMode: 'favorites' });
    expect(parseArgs(['server', '--providers=openai,openai-oauth'])).toMatchObject({
      serverProvidersMode: 'specific',
      serverProviderIds: ['openai', 'openai-oauth'],
    });
    expect(parseArgs(['server', '--password', 'pw'])).toMatchObject({ serverPassword: 'pw' });
    expect(parseArgs(['server', '--port', '8080'])).toMatchObject({ serverPort: 8080 });
    expect(parseArgs(['server', '--port', '99999'])).toMatchObject({ error: '--port must be an integer between 1 and 65535' });
    expect(parseArgs(['server', '--no-discovery'])).toMatchObject({ command: 'server', serverNoDiscovery: true });
    const proxyNoDiscovery = parseArgs(['server', '--proxy', '--no-discovery']);
    expect(proxyNoDiscovery).toMatchObject({ bridgeMode: 'proxy', serverNoDiscovery: true });
    expect(proxyNoDiscovery.error).toBeUndefined();
    expect(parseArgs(['server', '--bogus'])).toMatchObject({ error: 'Unknown server option: --bogus' });
  });

  it('parses models/favorites options', () => {
    expect(parseArgs(['models'])).toMatchObject({ command: 'models' });
    expect(parseArgs(['favorites'])).toMatchObject({ command: 'models' });
    expect(parseArgs(['models', '--list'])).toMatchObject({ favoritesList: true });
    expect(parseArgs(['models', '--alias', 'sol=clodex:openai-oauth:gpt-5.6-sol'])).toMatchObject({
      favoritesAlias: 'sol=clodex:openai-oauth:gpt-5.6-sol',
    });
    expect(parseArgs(['models', '--unalias', 'sol'])).toMatchObject({ favoritesUnalias: 'sol' });
    expect(parseArgs(['models', '--agy'])).toMatchObject({ error: 'Unknown models option: --agy' });
  });

  it('parses the patch command', () => {
    expect(parseArgs(['patch'])).toMatchObject({ command: 'patch', showHelp: false });
    expect(parseArgs(['patch', '--restore'])).toMatchObject({ command: 'patch', patchRestore: true });
    expect(parseArgs(['patch', '--enable-local-patches'])).toMatchObject({
      command: 'patch',
      patchLocalPatches: true,
    });
    expect(parseArgs(['patch', '--disable-local-patches'])).toMatchObject({
      command: 'patch',
      patchLocalPatches: false,
    });
    expect(parseArgs([
      'patch',
      '--enable-local-patches',
      '--disable-local-patches',
    ])).toMatchObject({
      error: '--enable-local-patches and --disable-local-patches cannot be combined',
    });
    expect(parseArgs(['patch', '--restore', '--enable-local-patches'])).toMatchObject({
      error: '--restore cannot be combined with local-patch settings',
    });
    expect(parseArgs(['patch', '--help'])).toMatchObject({ command: 'patch', showHelp: true });
    expect(parseArgs(['patch', '--bogus'])).toMatchObject({ error: 'Unknown patch option: --bogus' });
  });

  it('rejects stripped commands', () => {
    for (const cmd of ['ui', 'gemini', 'codex', 'codex-app', 'chatgpt', 'agy', 'antigravity', 'antigravity-ide', 'claude-app']) {
      expect(parseArgs([cmd]).error, cmd).toBe(`Unknown command: ${cmd}`);
    }
  });

  it('rejects unknown root options', () => {
    expect(parseArgs(['--ai']).error).toBe('Unknown root option: --ai');
  });
});

describe('runClaudeCommand', () => {
  it('composes --fast before the dry-run preview and overrides the ambient tier', async () => {
    const previousClaudePath = process.env.CLODEX_CLAUDE_PATH;
    const previousTier = process.env.CLODEX_SERVICE_TIER;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      process.env.CLODEX_CLAUDE_PATH = process.execPath;
      process.env.CLODEX_SERVICE_TIER = 'flex';

      const code = await runClaudeCommand(parseArgs(['claude', '--fast', '--dry-run']));

      expect(code).toBe(0);
      expect(process.env.CLODEX_SERVICE_TIER).toBe('fast');
      expect(log.mock.calls.some(call => String(call[0]).includes('DRY RUN'))).toBe(true);
    } finally {
      if (previousClaudePath === undefined) delete process.env.CLODEX_CLAUDE_PATH;
      else process.env.CLODEX_CLAUDE_PATH = previousClaudePath;
      if (previousTier === undefined) delete process.env.CLODEX_SERVICE_TIER;
      else process.env.CLODEX_SERVICE_TIER = previousTier;
    }
  });
});

describe('help text', () => {
  const helps = [rootHelpText(), claudeHelpText(), serverHelpText(), modelsHelpText(), patchHelpText(), installVscodeLauncherHelpText()];

  it('brands every help screen as clodex', () => {
    for (const help of helps) {
      expect(help).toContain('clodex');
      expect(help).not.toContain('relay-ai');
      expect(help).not.toContain('relay:');
      expect(help).not.toContain('Relay AI');
    }
    expect(rootHelpText()).toContain(`v${VERSION}`);
  });

  it('mentions no stripped features anywhere in help', () => {
    for (const help of helps) {
      expect(help).not.toContain('antigravity');
      expect(help).not.toContain('Gemini');
      expect(help).not.toContain('Zen');
      expect(help).not.toContain('--vertex');
      expect(help).not.toContain('subscription tier');
    }
  });

  it('documents the kept commands and bridge modes', () => {
    const root = rootHelpText();
    expect(root).toContain('clodex claude');
    expect(root).toContain('clodex server');
    expect(root).toContain('clodex patch');
    expect(root).toContain('clodex models');
    expect(root).toContain('clodex providers');
    expect(root).toContain('clodex install-vscode-launcher');
    expect(root).toContain('OpenCode Go');
    expect(root).toContain('--endpoint');
    expect(root).toContain('--proxy');
    expect(root).toContain('--save-mode');
    expect(claudeHelpText()).toContain('--save-mode');
    expect(claudeHelpText()).toContain('--fast');
    expect(claudeHelpText()).toContain('warns if the SDK omits it');
    expect(serverHelpText()).toContain('--save-mode');
    expect(claudeHelpText()).toContain('clodex:<provider-id>:<model-id>');
    expect(claudeHelpText()).toContain('--context');
    expect(modelsHelpText()).toContain('--context');
    expect(modelsHelpText()).toContain('--save');
    expect(modelsHelpText()).toContain('--json');
    expect(serverHelpText()).toContain('--no-discovery');
    expect(patchHelpText()).toContain('--restore');
    expect(patchHelpText()).toContain('--enable-local-patches');
    expect(patchHelpText()).toContain('--disable-local-patches');
    expect(patchHelpText()).toContain('local-patches.mjs');
    expect(patchHelpText()).toContain('executes trusted JavaScript');
  });

  it('describes clodex patch as deprecated and the mod as its replacement', () => {
    // Help text is hard-wrapped, so compare with every run of whitespace collapsed.
    const flat = (text: string) => stripVTControlCharacters(text).replace(/\s+/g, ' ');
    const patch = flat(patchHelpText());
    expect(patch).toContain('Deprecated: clodex patch will be removed in a future release.');
    expect(patch).toContain('From Claude Code 2.1.324, clodex claude and clodex-claude load clodex\'s '
      + 'Claude Code mod instead, which changes nothing in the binary, and leave it out of a binary that '
      + 'carries a clodex patch: run clodex patch --restore to return to stock.');
    expect(patch).toContain('"claudeMod": "off"');
    expect(patch).toContain('CLODEX_CLAUDE_MOD=off');
    expect(patch).toContain('From 2.1.339 Claude Code is compiled ahead of time and contains no '
      + 'JavaScript to patch, so clodex patch says so and changes nothing.');
    expect(patch).toContain('Below Claude Code 2.1.324, run clodex patch again after every claude update.');
    expect(flat(rootHelpText())).toContain('patch Deprecated: patch Claude Code below 2.1.324 so clodex '
      + 'models are first-class (2.1.324 and later use clodex\'s Claude Code mod)');
    expect(rootHelpText()).not.toMatch(/Examples:[\s\S]*clodex patch/);
    const claude = flat(claudeHelpText());
    expect(claude).toContain('On Claude Code 2.1.324 and later, clodex loads its Claude Code mod so agents '
      + 'can use those names too. On older versions, run clodex patch');
    expect(claude).not.toContain('Run clodex patch to make those names first-class');
    expect(flat(modelsHelpText())).toContain('On Claude Code 2.1.324 and later, clodex\'s Claude Code mod '
      + 'lets agents use them with no change to the binary. Below 2.1.324, the deprecated clodex patch');
    const vscode = flat(installVscodeLauncherHelpText());
    expect(vscode).toContain('clodex-claude loads clodex\'s Claude Code mod into the extension\'s Claude '
      + 'Code 2.1.324 or later');
    expect(vscode).toContain('instead, without the mod');
    expect(vscode).toContain('below 2.1.324, re-run clodex patch after updates');
  });

  it('marks direct provider/model launches as endpoint mode', () => {
    const help = claudeHelpText();
    expect(help).toContain('--provider   Endpoint mode only');
    expect(help).toContain('--model      Endpoint mode only');
    expect(help).toContain('clodex claude --endpoint --provider chatgpt --model gpt-6-sol');
  });

  it('no longer mentions the removed --http-proxy alias', () => {
    for (const help of helps) {
      expect(help).not.toContain('--http-proxy');
    }
  });
});

describe('main dispatch', () => {
  it('prints version for --version', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['--version']);
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(VERSION);
  });

  it('prints root help for unknown commands and returns 1', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['gemini']);
    expect(code).toBe(1);
    expect(error.mock.calls.some(call => String(call[0]).includes('Unknown command: gemini'))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).includes('clodex'))).toBe(true);
  });

  // The CLODEX_OAUTH_ACCOUNT exclusion is explained by the warning printed while the catalog
  // loaded (stderr); the launch error must not repeat it on stdout.
  it('does not repeat an account-selection exclusion already printed as a warning', async () => {
    const reason = 'CLODEX_OAUTH_ACCOUNT=work: provider "chatgpt" has no account named "work" (available: personal), '
      + 'so its models are unavailable for this launch.';
    vi.mocked(fetchProviderCatalog).mockResolvedValue(Object.assign([{
      id: 'groq', name: 'Groq', apiKey: 'k', authType: 'api' as const,
      models: [{ id: 'llama-test', name: 'Llama Test', family: 'llama', brand: 'Meta', modelFormat: 'openai' as const, upstreamModelId: 'llama-test', npm: '@ai-sdk/openai-compatible' }],
    }], { blockedProviders: new Map([['chatgpt', reason]]) }));
    vi.mocked(selectionWarningAlreadyPrinted).mockImplementation(message => message === reason);
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(main(['claude', '--endpoint', '--dry-run', '--provider', 'chatgpt', '--model', 'gpt-6-sol'])).resolves.toBe(1);
      const printed = error.mock.calls.flat().join('\n');
      expect(printed).not.toContain('has no account named');
      expect(printed).toContain('Provider "chatgpt" is left out of this launch — see the warning above.');
    } finally {
      vi.mocked(selectionWarningAlreadyPrinted).mockImplementation(() => false);
    }
  });

  it('keeps an unrelated provider launchable while preserving a blocked provider diagnostic', async () => {
    const blockedReason = 'CLODEX_KEY_OPENAI_OAUTH is a process-scoped credential with no isolated model catalog for provider "openai-oauth".';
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
    ], { blockedProviders: new Map([['openai-oauth', blockedReason]]) });
    vi.mocked(fetchProviderCatalog).mockResolvedValue(catalog);
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(main([
      'claude',
      '--endpoint',
      '--dry-run',
      '--provider', 'openai-oauth',
      '--model', 'gpt-test',
    ])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(blockedReason);
    expect(error.mock.calls.flat().join('\n')).not.toContain('Provider/model not found');

    await expect(main([
      'claude',
      '--endpoint',
      '--dry-run',
      '--provider', 'groq',
      '--model', 'llama-test',
    ])).resolves.toBe(0);
    expect(log.mock.calls.flat().join('\n')).toContain('DRY RUN — would execute');
  });

  it('routes API-key Anthropic models without count_tokens support through the local estimator proxy', async () => {
    vi.clearAllMocks();
    const compatibility = { supportsCountTokens: false };
    const model = {
      id: 'opencode-go/qwen3.8-max',
      name: 'Qwen 3.8 Max',
      family: 'qwen',
      brand: 'Qwen',
      modelFormat: 'anthropic' as const,
      upstreamModelId: 'qwen3.8-max',
      baseUrl: 'https://api.opencode.ai',
      compatibility,
    };
    const provider = {
      id: 'opencode-go',
      name: 'OpenCode Go',
      apiKey: 'catalog-api-key',
      authType: 'api' as const,
      models: [model],
    };
    const catalog = Object.assign([provider], { blockedProviders: new Map() });
    const close = vi.fn();
    vi.mocked(fetchProviderCatalog).mockResolvedValue(catalog);
    vi.mocked(resolveLocalProviderApiKey).mockResolvedValue('opencode-api-key');
    vi.mocked(startProxyCatalog).mockResolvedValueOnce({ port: 43123, token: 'proxy-token', close });
    vi.mocked(launchClaude).mockResolvedValue(0);

    const code = await runClaudeCommand(parseArgs([
      'claude',
      '--endpoint',
      '--provider', 'opencode-go',
      '--model', 'opencode-go/qwen3.8-max',
    ]));

    expect(code).toBe(0);
    // One route to the provider, plus the saved aliases (none here) like every one-model launch.
    expect(startProxyCatalog).toHaveBeenCalledWith(
      [expect.objectContaining({
        aliasId: 'opencode-go/qwen3.8-max',
        upstreamUrl: 'https://api.opencode.ai',
        apiKey: 'opencode-api-key',
        authType: 'api',
        modelFormat: 'anthropic',
        compatibility,
      })],
      'opencode-go/qwen3.8-max',
      false,
      undefined,
      undefined,
      undefined,
      [],
    );
    expect(launchClaude).toHaveBeenCalledWith(
      expect.objectContaining({
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:43123',
        ANTHROPIC_API_KEY: 'proxy-token',
      }),
      'opencode-go/qwen3.8-max',
      [],
      // No mod ships beside the sources, so this launch carries none.
      { modFolder: undefined },
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps API-key Anthropic models with unset count_tokens capability direct and beta-gated', async () => {
    vi.clearAllMocks();
    const model = {
      id: 'anthropic-direct-model',
      name: 'Anthropic Direct Model',
      family: 'claude',
      brand: 'Anthropic',
      modelFormat: 'anthropic' as const,
      upstreamModelId: 'anthropic-direct-model',
      baseUrl: 'https://api.anthropic.com',
    };
    const provider = {
      id: 'anthropic-api',
      name: 'Anthropic API',
      apiKey: 'anthropic-api-key',
      authType: 'api' as const,
      models: [model],
    };
    const catalog = Object.assign([provider], { blockedProviders: new Map() });
    vi.mocked(fetchProviderCatalog).mockResolvedValue(catalog);
    vi.mocked(resolveLocalProviderApiKey).mockResolvedValue('anthropic-api-key');
    vi.mocked(launchClaude).mockResolvedValue(0);

    const code = await runClaudeCommand(parseArgs([
      'claude',
      '--endpoint',
      '--provider', 'anthropic-api',
      '--model', 'anthropic-direct-model',
    ]));

    expect(code).toBe(0);
    expect(startProxyCatalog).not.toHaveBeenCalled();
    expect(launchClaude).toHaveBeenCalledWith(
      expect.objectContaining({
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        ANTHROPIC_API_KEY: 'anthropic-api-key',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      }),
      'anthropic-direct-model',
      [],
      // No mod ships beside the sources, so this launch carries none.
      { modFolder: undefined },
    );
  });

  it('prints the sign-in help for providers auth --help, not the providers overview', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['providers', 'auth', '--help'])).toBe(0);
    const printed = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(printed).toContain('--new-registration');
    expect(printed).toContain('ssh -L 1455:127.0.0.1:1455 <host>');
    log.mockClear();
    expect(await main(['providers', '--help'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('--new-registration');
  });

  it('prints patch help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['patch', '--help']);
    expect(code).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes('clodex patch'))).toBe(true);
  });
});
