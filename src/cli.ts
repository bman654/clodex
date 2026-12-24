// src/cli.ts
import pc from 'picocolors';
import { relayIntro, relayOutro, providerSelectOption, fmtModel, fmtEnabledStar, formatModelLabel } from './ui.js';
import * as p from '@clack/prompts';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { findClaudeBinary, launchClaude } from './launch.js';
import { detectConflicts, buildChildEnv, buildHttpProxyChildEnv } from './env.js';
import { claudeCodeClientModelId } from './context-model-id.js';
import {
  contextClampNotice,
  contextLimitsFrom,
  pricingBoundaryWarning,
  primeSavedContextStops,
  resolveContextStop,
  setSessionContextStops,
} from './context-modes.js';
import { lookupKnownContextWindow } from './context-window.js';
import {
  parseContextStopAssignments,
  savedStopsAfter,
  sessionStopsFrom,
  type ContextStopAssignment,
} from './context-stop-args.js';
import { buildModelMetadata, formatModelMetadata } from './model-metadata.js';
import { loadRegistry, loadRegistryStrict } from './registry/io.js';
import { loadRegistryProviders, previewDirectProviders } from './registry/load.js';
import type { ProviderRegistry } from './registry/types.js';
import { applySelectedOAuthAccounts, availableProviderModels, hasLegacyCustomAuth, projectProviderCachedModels } from './registry/materialize.js';
import { needsFirstRunSetup, runFirstRunWizard } from './first-run.js';
import { MAX_MODEL_CATALOG } from './constants.js';
import { singleModelProxyRoute, startProxyCatalog } from './proxy.js';
import { CONTEXT_GUARD_HELP_BODY, CONTEXT_GUARD_HELP_TITLE } from './context-guard.js';
import type { ProxyHandle, ProxyModelAlias, ProxyRoute } from './proxy.js';
import {
  buildCatalogRoutes,
  makeRouteResolver,
  oauthRouteRefreshToken,
  resolveCatalogModelAliases,
  singleModelAliases,
  singleModelSdkRoute,
} from './catalog.js';
import { endpointServerAnswersModelId, runServerCommand } from './server/index.js';
import { loadPreferences, savePreferences, recordLaunchSelection, resolveBridgeMode } from './config.js';
import {
  checkedLaunchPreferences, directWebFetchError, readWebFetchPreferences, readWebFetchRules,
  WebToolsConfigError, type WebFetchRules,
} from './web-tools.js';
import { pickLocalModel } from './prompts.js';
import {
  fetchProviderCatalog,
  providersForPicker,
  resolveLocalProviderApiKey,
  selectionWarningAlreadyPrinted,
  warnAccountSelectionOnce,
} from './provider-catalog.js';
import { VERSION } from './constants.js';
import type { ParsedArgs, FavoriteModel, LocalProvider, LocalProviderModel, ModelAlias } from './types.js';
import { daybreakProgramLabel } from './daybreak.js';
import { addFavorite, removeFavorite, isFavorite } from './favorites.js';
import {
  canonicalModelAliasName,
  modelAliasMatchesName,
  modelAliasMatchesStoredName,
  modelAliasTarget,
  parseModelAliasAssignment,
} from './model-aliases.js';
import {
  browseByProviderChoice,
  buildGlobalFavoriteIndex,
  pickGlobalFavoriteModel,
} from './favorites-picker.js';
import { favoriteProviderDisplayName } from './favorite-provider-display.js';
import { runProvidersCommand, providersHelpText } from './providers-command.js';
import { providerAuthHelpText } from './registry/provider-auth.js';
import { emitParentNotice } from './parent-notice.js';
import {
  getInferenceSessionLogPath,
  getSessionLogPath,
  prepareClaudeTraceLog,
  printTraceLog,
  writeProxyLifecycleLog,
  writeSecureLogLine,
} from './trace-log.js';
import { providersForTarget } from './target-compatibility.js';
import { refreshModelsDevCacheAsync } from './registry/models-dev.js';
import { setAgentStdoutMode, isAgentStdoutMode } from './agent-io.js';
import {
  findProviderAndModel,
  normalizeClaudeAgentArgs,
  planLaunchWizard,
  wantsCleanAgentStdout,
} from './launch-target.js';
import {
  loadHttpProxyRoutes,
  printHttpProxyModels,
  resolveDaybreakAliasCandidate,
  reportSkippedHttpProxyFavorites,
  startConfiguredHttpProxy,
} from './http-proxy/index.js';
import { runPatchCommand, runLaunchPatchCheck } from './patcher.js';
import { bridgeFilePath, readLiveBridge } from './claude-mod-bridge.js';
import {
  claudeModLaunchBase,
  claudeModLaunchEnv,
  launchWindowOf,
  planClaudeModLaunch,
  prepareClaudeModLaunch,
  proxyLaunchPickerArg,
  proxyLaunchSeed,
} from './claude-mod-launch.js';
import type { MaterialisedClaudeMod } from './claude-mod-package.js';
import { installOutboundDispatcher } from './outbound-proxy.js';
import { exitAfterDrain } from './process-exit.js';
import { runInstallVscodeLauncherCommand } from './vscode-launcher.js';
import { CHECKED_EDITORS_DESCRIPTION } from './editor-extension-version.js';
const STARTER_CLAUDE_FLAGS = new Set(['--dry-run', '--trace', '--fast', '--endpoint', '--proxy', '--save-mode', '--help', '-h', '--version', '-v']);
const CLODEX_LAUNCH_FLAGS = new Set(['--provider', '--model', '--context']);

function addContextStop(parsed: ParsedArgs, value: string): void {
  const stops = parsed.contextStops ?? [];
  stops.push(value);
  parsed.contextStops = stops;
}

function parseClodexLaunchFlag(
  arg: string,
  rest: string[],
  index: number,
  parsed: ParsedArgs,
): number | 'error' {
  if (arg === '--provider' || arg === '--model' || arg === '--context') {
    const value = rest[index + 1];
    if (!value || value.startsWith('-')) {
      parsed.error = `Missing value for ${arg}`;
      return 'error';
    }
    if (arg === '--provider') parsed.launchProvider = value;
    else if (arg === '--context') addContextStop(parsed, value);
    else parsed.launchModel = value;
    return index + 1;
  }
  if (arg.startsWith('--provider=')) {
    parsed.launchProvider = arg.slice('--provider='.length);
    return index;
  }
  if (arg.startsWith('--model=')) {
    parsed.launchModel = arg.slice('--model='.length);
    return index;
  }
  if (arg.startsWith('--context=')) {
    addContextStop(parsed, arg.slice('--context='.length));
    return index;
  }
  return index;
}

function tryConsumeClodexLaunchFlag(
  arg: string,
  rest: string[],
  index: number,
  parsed: ParsedArgs,
): { next: number } | { error: true } | null {
  const valueForms = ['--provider=', '--model=', '--context='];
  if (!CLODEX_LAUNCH_FLAGS.has(arg) && !valueForms.some(prefix => arg.startsWith(prefix))) {
    return null;
  }
  const next = parseClodexLaunchFlag(arg, rest, index, parsed);
  if (next === 'error') return { error: true };
  return { next };
}

function consumeServerOptionValue(
  arg: string,
  rest: string[],
  index: number,
  flag: string,
  parsed: ParsedArgs,
): { value: string; next: number } | null {
  if (arg.startsWith(`${flag}=`)) {
    return { value: arg.slice(flag.length + 1), next: index };
  }
  if (arg !== flag) return null;
  const value = rest[index + 1];
  if (!value || value.startsWith('--')) {
    parsed.error = `Missing value for ${flag}`;
    return null;
  }
  return { value, next: index + 1 };
}

function applyServerProvidersOption(value: string, parsed: ParsedArgs): void {
  const trimmed = value.trim();
  if (trimmed === 'all') {
    parsed.serverProvidersMode = 'all';
    parsed.serverProviderIds = undefined;
    return;
  }
  if (trimmed === 'favorites') {
    parsed.serverProvidersMode = 'favorites';
    parsed.serverProviderIds = undefined;
    return;
  }

  const ids = trimmed.split(',').map(id => id.trim()).filter(Boolean);
  if (ids.length === 0) {
    parsed.error = 'Missing provider ids for --providers';
    return;
  }
  parsed.serverProvidersMode = 'specific';
  parsed.serverProviderIds = ids;
}

function emptyParsed(command: ParsedArgs['command']): ParsedArgs {
  return {
    command,
    showHelp: false,
    showVersion: false,
    dryRun: false,
    trace: false,
    claudeArgs: [],
  };
}

function consumeBridgeModeFlag(arg: string, parsed: ParsedArgs): boolean {
  if (arg === '--endpoint') {
    parsed.bridgeMode = 'endpoint';
    return true;
  }
  if (arg === '--proxy') {
    parsed.bridgeMode = 'proxy';
    return true;
  }
  return false;
}

/** --save-mode is only meaningful together with an explicit --endpoint/--proxy. */
function validateSaveModeFlag(parsed: ParsedArgs): void {
  if (parsed.saveBridgeMode && !parsed.bridgeMode && !parsed.error) {
    parsed.error = '--save-mode saves a bridge mode as this command\'s default — combine it with --endpoint or --proxy (e.g. `clodex claude --proxy --save-mode`)';
  }
}

export function parseArgs(args: string[]): ParsedArgs {
  if (args.length === 0) return { ...emptyParsed('root'), showHelp: true };

  const [first, ...rest] = args;

  if (first === '--help' || first === '-h') {
    return { ...emptyParsed('root'), showHelp: true };
  }
  if (first === '--version' || first === '-v') {
    return { ...emptyParsed('root'), showVersion: true };
  }

  if (first === 'server') {
    const parsed = emptyParsed('server');
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (consumeBridgeModeFlag(arg, parsed)) continue;
      else if (arg === '--save-mode') parsed.saveBridgeMode = true;
      else if (arg === '--ws-diagnostics') parsed.serverWsDiagnostics = true;
      else if (arg === '--no-discovery') parsed.serverNoDiscovery = true;
      else if (arg === '--quick' || arg === '--saved') parsed.serverQuick = true;
      else if (arg === '--mask-gateway-ids') parsed.serverMaskGatewayIds = true;
      else if (arg === '--no-mask-gateway-ids') parsed.serverMaskGatewayIds = false;
      else if (arg === '--listen' || arg.startsWith('--listen=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--listen', parsed);
        if (!consumed) return parsed;
        if (consumed.value !== 'local' && consumed.value !== 'network') {
          parsed.error = '--listen must be "local" or "network"';
          return parsed;
        }
        parsed.serverListenMode = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--providers' || arg.startsWith('--providers=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--providers', parsed);
        if (!consumed) return parsed;
        applyServerProvidersOption(consumed.value, parsed);
        if (parsed.error) return parsed;
        i = consumed.next;
      }
      else if (arg === '--password' || arg.startsWith('--password=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--password', parsed);
        if (!consumed) return parsed;
        parsed.serverPassword = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--port' || arg.startsWith('--port=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--port', parsed);
        if (!consumed) return parsed;
        const port = Number(consumed.value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          parsed.error = '--port must be an integer between 1 and 65535';
          return parsed;
        }
        parsed.serverPort = port;
        i = consumed.next;
      }
      else if (!parsed.error) parsed.error = `Unknown server option: ${arg}`;
    }
    validateSaveModeFlag(parsed);
    return parsed;
  }

  if (first === 'models' || first === 'favorites') {
    const parsed = emptyParsed('models');
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (arg === '--list') parsed.favoritesList = true;
      else if (arg === '--json') parsed.favoritesJson = true;
      else if (arg === '--save') parsed.contextSave = true;
      else if (arg === '--daybreak') parsed.favoritesDaybreak = true;
      else if (arg === '--context' || arg.startsWith('--context=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--context', parsed);
        if (!consumed) return parsed;
        addContextStop(parsed, consumed.value);
        i = consumed.next;
      }
      else if (arg === '--alias' || arg.startsWith('--alias=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--alias', parsed);
        if (!consumed) return parsed;
        parsed.favoritesAlias = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--unalias' || arg.startsWith('--unalias=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--unalias', parsed);
        if (!consumed) return parsed;
        parsed.favoritesUnalias = consumed.value;
        i = consumed.next;
      }
      else if (!parsed.error) parsed.error = `Unknown models option: ${arg}`;
    }
    return parsed;
  }

  if (first === 'providers') {
    const parsed = emptyParsed('providers');
    parsed.claudeArgs = [];
    for (const arg of rest) {
      if (arg === '--trace') parsed.trace = true;
      else if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else parsed.claudeArgs.push(arg);
    }
    return parsed;
  }

  if (first === 'patch') {
    const parsed = emptyParsed('patch');
    for (const arg of rest) {
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (arg === '--restore') parsed.patchRestore = true;
      else if (arg === '--enable-local-patches') {
        if (parsed.patchLocalPatches === false && !parsed.error) {
          parsed.error = '--enable-local-patches and --disable-local-patches cannot be combined';
        }
        parsed.patchLocalPatches = true;
      } else if (arg === '--disable-local-patches') {
        if (parsed.patchLocalPatches === true && !parsed.error) {
          parsed.error = '--enable-local-patches and --disable-local-patches cannot be combined';
        }
        parsed.patchLocalPatches = false;
      } else if (arg === '--trace') parsed.trace = true;
      else if (!parsed.error) parsed.error = `Unknown patch option: ${arg}`;
    }
    if (parsed.patchRestore && parsed.patchLocalPatches !== undefined && !parsed.error) {
      parsed.error = '--restore cannot be combined with local-patch settings';
    }
    return parsed;
  }

  if (first === 'install-vscode-launcher') {
    const parsed = emptyParsed('install-vscode-launcher');
    for (const arg of rest) {
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (!parsed.error) parsed.error = `Unknown install-vscode-launcher option: ${arg}`;
    }
    return parsed;
  }

  if (first !== 'claude') {
    return {
      ...emptyParsed('root'),
      error: first.startsWith('-') ? `Unknown root option: ${first}` : `Unknown command: ${first}`,
    };
  }

  const parsed = emptyParsed('claude');
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === '--') {
      parsed.claudeArgs.push(...rest.slice(i + 1));
      break;
    }

    const consumed = tryConsumeClodexLaunchFlag(arg, rest, i, parsed);
    if (consumed !== null) {
      if ('error' in consumed) return parsed;
      i = consumed.next;
      continue;
    }

    if (!STARTER_CLAUDE_FLAGS.has(arg)) {
      parsed.claudeArgs.push(arg);
      continue;
    }

    if (arg === '--dry-run') parsed.dryRun = true;
    if (arg === '--trace') parsed.trace = true;
    if (arg === '--fast') parsed.fast = true;
    consumeBridgeModeFlag(arg, parsed);
    if (arg === '--save-mode') parsed.saveBridgeMode = true;
    if (arg === '--help' || arg === '-h') parsed.showHelp = true;
    if (arg === '--version' || arg === '-v') parsed.showVersion = true;
  }

  validateSaveModeFlag(parsed);
  return parsed;
}

export function rootHelpText(): string {
  return `${pc.bold('clodex')} v${VERSION}
Bridge Claude Code to OpenAI, OpenCode Go, Ollama Cloud and custom OpenAI-compatible models.

${pc.bold('Usage:')}
  clodex claude [options] [claude-flags]
  clodex server [options]
  clodex patch [options]
  clodex models
  clodex favorites
  clodex providers
  clodex install-vscode-launcher
  clodex --help
  clodex --version

${pc.bold('Root options:')}
  -h, --help       Show this help
  -v, --version    Show version

${pc.bold('Commands:')}
  claude      Launch Claude Code bridged to configured model providers
  server      Run a foreground gateway (endpoint or proxy mode)
  patch       Deprecated: patch Claude Code below 2.1.324 so clodex models are
              first-class (2.1.324 and later use clodex's Claude Code mod)
  models      Manage favorite models and aliases (max ${MAX_MODEL_CATALOG})
  favorites   Alias for models
  providers   Add or sign in to model providers
  install-vscode-launcher
              Windows only: build the .exe the Claude Code VS Code extension
              needs to launch Claude through clodex

${pc.bold('Bridge modes (claude and server):')}
  --endpoint   Local Anthropic-format gateway; some single-model claude
               launches point ANTHROPIC_BASE_URL directly at the provider
  --proxy      Selective MITM of api.anthropic.com; Claude Code keeps its
               normal Anthropic auth, clodex: models route to configured providers
               (default when nothing is saved)
  --save-mode  Persist the mode given by --endpoint/--proxy as that
               command's default. Without --save-mode a mode flag applies
               to that run only.

${pc.bold('Examples:')}
  clodex claude
  clodex claude --proxy
  clodex models
  clodex server
  clodex claude -c
  clodex claude -- --print "hello"`;
}

export function claudeHelpText(): string {
  return `${pc.bold('clodex claude')} v${VERSION}
Launch Claude Code bridged to configured model providers.

${pc.bold('Usage:')}
  clodex claude [options] [claude-flags]
  clodex claude --help
  clodex claude --version

${pc.bold('Options:')}
  --endpoint   Set ANTHROPIC_BASE_URL to a local gateway or, for some
               single-model launches, the provider directly
  --proxy      Proxy bridge mode for this run: keep Claude Code's Anthropic auth;
               route clodex: models to configured providers (default when nothing is saved)
  --save-mode  With --endpoint/--proxy: save that mode as the claude default
  --dry-run    Run the wizard but show a preview instead of launching Claude Code
  --trace      Write debug logs to ~/.clodex/logs/ and show errors on exit
  --fast       Request fast mode (service_tier=priority) on ChatGPT-plan models
               (equivalent to CLODEX_SERVICE_TIER=fast; warns if the SDK omits it)
  --provider   Endpoint mode only: boot provider id (skip wizard when paired with
               --model or in print mode)
  --model      Endpoint mode only: boot model id (skip wizard when paired with
               --provider or in print mode)
  --context    <model=stop> use a different share of a model's window for this
               launch only (standard, max, default, or a token count). Nothing is
               saved. It reaches Claude Code through the exported catalog, so a
               binary patched by clodex patch keeps its baked window until you
               save the stop with clodex models --context <model=stop> --save
               and, below Claude Code 2.1.324, re-run clodex patch (from 2.1.324,
               run clodex patch --restore so the mod loads instead)
  --help       Show this command help
  --version    Show version

${pc.bold('Providers:')}
  chatgpt        ChatGPT plan, Sign in with ChatGPT — clodex providers auth chatgpt
                 (recommended; Claude Code only, per OpenAI's terms)
  openai         OpenAI API key (platform.openai.com)
  openai-oauth   ChatGPT plan through the Codex sign-in — clodex providers auth openai
                 (deprecated: use chatgpt)
  opencode-go    OpenCode Go API key — add with clodex providers add
  ollama-cloud   Ollama Cloud API key — add with clodex providers add
  custom-<name>  Any OpenAI-compatible server (OpenRouter, LM Studio, …) — add with clodex providers add

${pc.bold('Model switching:')}
  Run clodex models to save favorites (max ${MAX_MODEL_CATALOG}).
  With favorites, the interactive endpoint picker starts a local gateway
  with your starting model and favorites in /model. Skipping the picker
  or launching without favorites selects a single model.

${pc.bold('Proxy mode:')}
  clodex claude --proxy leaves ANTHROPIC_BASE_URL unset and launches
  Claude Code with its normal Anthropic login. Saved aliases and favorite
  clodex models are listed in /model, and typing
  /model clodex:<provider-id>:<model-id> switches to a favorite.
  Save short names with clodex models --alias, and run --list to print them.
  On Claude Code 2.1.324 and later, clodex loads its Claude Code mod so agents
  can use those names too. On older versions, run clodex patch to make them
  first-class inside Claude Code.

${pc.bold(CONTEXT_GUARD_HELP_TITLE)}
${CONTEXT_GUARD_HELP_BODY}

${pc.bold('Note:')}
  Claude Code may save the launched model to ~/.claude/settings.json.
  Bare claude later can still show that model — reset with claude --model sonnet.

${pc.bold('Examples:')}
  clodex claude
  clodex claude -c
  clodex claude --resume abc-123
  clodex claude --dry-run -c
  clodex claude --trace --resume abc-123
  clodex claude --endpoint
  clodex claude --endpoint --save-mode
  clodex claude --endpoint --provider chatgpt --model gpt-6-sol
  clodex claude -- --print "hello"
  clodex claude -- --dangerously-skip-permissions`;
}

export function serverHelpText(): string {
  return `${pc.bold('clodex server')} v${VERSION}
Run a foreground gateway bridging Anthropic-format requests to configured providers.
Two modes: ${pc.bold('endpoint')} (an Anthropic-format HTTP gateway you point clients at) and
${pc.bold('proxy')} (a selective api.anthropic.com MITM proxy; clients keep their Anthropic
auth while clodex: models route to configured providers).

${pc.bold('Usage:')}
  clodex server [--endpoint | --proxy] [options]
  clodex server --help
  clodex server --version

${pc.bold('Common options (both modes):')}
  --endpoint                   Endpoint mode for this run
  --proxy                      Proxy mode for this run (default when nothing is
                               saved; local only)
  --save-mode                  With --endpoint/--proxy: save that mode as the
                               server default
  --port <1-65535>             Listen port (default 17645)
  --no-discovery               Do not advertise this server in
                               ~/.clodex/server-runtime.json, so the
                               clodex-claude wrapper never bridges to it
                               (CLODEX_NO_DISCOVERY=1 works too)
  --ws-diagnostics             Log sanitized request envelopes, WebSocket
                               head decisions, and the server's usage-limit
                               reports verbatim (includes account credits)
  --help, --version            Help / version

${pc.bold('Endpoint mode only')} ${pc.dim('(error if combined with --proxy)')}:
  --quick, --saved             Start immediately from saved/default settings,
                               skipping the wizard
  --listen local|network       One-run listen mode override
  --providers all|favorites|id1,id2
                               One-run provider catalog override
  --mask-gateway-ids           Mask vendor names in discovery model ids (see below)
  --no-mask-gateway-ids        Expose unmasked discovery model ids
  --password <value>           One-run network-mode server password

${pc.bold('Proxy mode only:')}
  (no extra options — proxy mode takes only the common options above)

${pc.bold('Bare clodex server:')}
  Uses the saved default mode (proxy if none saved). Proxy mode starts
  immediately. Endpoint mode on a TTY opens a short wizard: start from saved
  settings, or configure — favorites-only catalog?, which providers to expose,
  discovery-id masking, listen local/network (network asks for a password).
  Without a TTY (or with --quick / any endpoint-mode option) it skips all
  prompts and starts from saved settings; network mode then needs a saved
  password or --password.

${pc.bold('--mask-gateway-ids explained:')}
  Endpoint-mode discovery ids look like anthropic-openai-oauth__gpt-5.6.
  Some Claude clients validate model names (Claude Desktop / Cowork pickers,
  Claude Code skill/agent "model:" frontmatter) and reject or filter ids that
  contain non-Anthropic vendor names. Masking reverses the provider and model
  segments (anthropic-htuao-ianepo__6.5-tpg) so vendor strings never appear
  literally; display names stay readable ("GPT 5.6 (OpenAI)"), and the
  gateway accepts both masked and unmasked ids in requests. Tradeoff: the ids
  are unreadable, so copy them exactly from the printed catalog. Masking is on
  by default; use --no-mask-gateway-ids for clients that don't need it.

${pc.bold('Proxy mode env:')}
  Start clodex server --proxy, then export the HTTPS_PROXY, HTTP_PROXY,
  and NODE_EXTRA_CA_CERTS values it prints. Do not set ANTHROPIC_BASE_URL.

${pc.bold(CONTEXT_GUARD_HELP_TITLE)}
${CONTEXT_GUARD_HELP_BODY}

${pc.bold('Gateway endpoints (endpoint mode):')}
  Anthropic-compatible:  ANTHROPIC_BASE_URL=http://127.0.0.1:17645/anthropic
  OpenAI-compatible:     OPENAI_BASE_URL=http://127.0.0.1:17645/openai/v1
  API key: use anything locally; use the server password in network mode.
  ChatGPT (Sign in with ChatGPT) models answer Claude Code only, and never on
  the OpenAI-compatible endpoint: OpenAI's terms for that sign-in require it.

${pc.bold('Examples:')}
  # Endpoint gateway serving only your favorites, no prompts, for a local client
  clodex server --endpoint --quick --providers favorites

  # Proxy mode for an existing-auth Claude Code (export the env it prints)
  clodex server --proxy`;
}

export function modelsHelpText(): string {
  return `${pc.bold('clodex favorites')} v${VERSION}
Manage favorite models for mid-session switching.

${pc.bold('Usage:')}
  clodex favorites
  clodex models --list
  clodex models --alias sol=clodex:chatgpt:gpt-6-sol
  clodex models --alias luna-blue=clodex:chatgpt:gpt-6-luna --daybreak
  clodex models --unalias sol
  clodex models --context sol=max --save
  clodex models --json
  clodex models
  clodex favorites --help
  clodex favorites --version

${pc.bold('Behavior:')}
  Opens an interactive manager to add or remove favorites.
  Search all providers at once (paginated results) or browse one provider at a time.
  Favorites are saved to ~/.clodex/config.json (max ${MAX_MODEL_CATALOG}).
  --list prints the exact clodex:<provider-id>:<model-id> names available in
  proxy mode, without opening the interactive manager.
  --alias <name=target> saves a short name for a proxy-mode favorite. The
  target is clodex:<provider-id>:<model-id> (the clodex: prefix is optional).
  Alias names are stored lowercase and cannot use client-reserved model names.
  --daybreak, with --alias, makes requests through that alias use OpenAI's
  Daybreak cybersecurity access program. ChatGPT sign-in only; the
  program comes from your account's model catalog, and the alias is refused
  if the model doesn't offer Daybreak to your account. Saving the alias again
  without --daybreak turns it off.
  --unalias <name> removes a saved short name.
  --context <model=stop> chooses how much of a model's window to use. Stops are
  standard (the provider's tuned default), max (its ceiling), default (clear a
  saved choice), or a token count such as 500k. Applies to this run only unless
  --save is given. The model is a saved alias or clodex:<provider-id>:<model-id>.
  --json prints the resolved metadata for saved favorites as JSON: ids, every
  saved alias, context stop and windows, output limit, pricing boundary, and
  effort levels. Diagnostics go to stderr so stdout stays parseable.

${pc.bold('How it works:')}
  claude and server use the global favorites list.
  Favorites appear in the /model switch menu (endpoint mode) and the /model
  picker (proxy mode), and are routable by name in proxy mode. On Claude Code 2.1.324 and later, clodex's Claude
  Code mod lets agents use them with no change to the binary. Below 2.1.324,
  the deprecated clodex patch bakes favorites + aliases into the Claude Code
  binary so they pass model validation and report real context.

${pc.bold('Context stops and cost:')}
  Some providers price large prompts in bands: GPT-5.6 and GPT-6 bill the full request at
  a higher rate above 272,000 input tokens. For ChatGPT-plan models whose
  catalog reports a 272,000-token window, standard stays at that line and a
  larger window is opt-in. GPT-6.1 Sol on a ChatGPT sign-in is the
  exception: OpenAI charges ChatGPT plans no long-context fee for its 500,000
  default, so its boundary sits at 500,000; API keys still pay the higher rate
  above 272,000. OpenAI API-key models retain their full window, so
  standard may already cross the boundary. Choose a smaller numeric stop such
  as 250k to limit exposure to the higher rate.

${pc.bold('Examples:')}
  clodex favorites
  clodex models --alias sol=clodex:chatgpt:gpt-6-sol
  clodex models --context sol=max --save
  clodex claude    # switch menu active when favorites are set`;
}

export function patchHelpText(): string {
  return `${pc.bold('clodex patch')} v${VERSION}
Patch the installed Claude Code binary so clodex favorites and aliases are
first-class: accepted by the Agent tool, listed in /model, resolved to their
real ids, and reporting the correct context window.

${pc.bold('Deprecated:')} clodex patch will be removed in a future release.
  From Claude Code 2.1.324, clodex claude and clodex-claude load clodex's
  Claude Code mod instead, which changes nothing in the binary, and leave it
  out of a binary that carries a clodex patch: run clodex patch --restore to
  return to stock. The mod can be switched off with "claudeMod": "off" in
  ~/.clodex/config.json or CLODEX_CLAUDE_MOD=off. From 2.1.339 Claude Code is
  compiled ahead of time and contains no JavaScript to patch, so clodex patch
  says so and changes nothing.

${pc.bold('Usage:')}
  clodex patch
  clodex patch --restore
  clodex patch --enable-local-patches
  clodex patch --disable-local-patches
  clodex patch --help

${pc.bold('Options:')}
  --restore                  Restore the pristine Claude Code binary
  --trace                    Show per-patch-site results (OK/SKIP/FAIL)
  --enable-local-patches     Persistently enable ~/.clodex/local-patches.mjs
  --disable-local-patches    Disable local patches and rebuild without them

${pc.bold('Behavior:')}
  The patch map is built automatically from your clodex favorites and aliases
  (clodex models); context windows come from provider metadata. A pristine
  per-version backup is kept, and a manifest (~/.clodex/patch-state.json)
  makes re-runs no-ops until your config or Claude Code version changes —
  then the binary is restored first and re-patched fresh.

  Local patches execute after the built-ins as an all-or-none set. Enabling
  them executes trusted JavaScript from local-patches.mjs with your full user
  permissions. Local failures are reported but never block the built-ins.
  Below Claude Code 2.1.324, run clodex patch again after every claude update.

  An editor launching Claude Code through clodex-claude runs this patched
  install only when its Claude Code extension is the same build. When an
  installed extension below 2.1.324 is a different version, clodex patch warns
  and prints the commands that align them. From 2.1.324 clodex-claude loads
  the mod into the extension's own Claude Code instead, so clodex patch says
  nothing, or, with the mod switched off, how to switch it back on.
  Editors checked:
    ${CHECKED_EDITORS_DESCRIPTION}`;
}

export function installVscodeLauncherHelpText(): string {
  return `${pc.bold('clodex install-vscode-launcher')} v${VERSION}
Windows only. Build a small native clodex-claude.exe that the Claude Code VS Code
extension can use as its claudeCode.claudeProcessWrapper, so chats in the editor
launch Claude Code through clodex.

${pc.bold('Usage:')}
  clodex install-vscode-launcher
  clodex install-vscode-launcher --help

${pc.bold('Behavior:')}
  The extension spawns its process wrapper without a shell, and on Windows npm
  installs clodex-claude as script shims (clodex-claude, .cmd, .ps1) with no .exe,
  so the setting fails with spawn EINVAL.
  This command compiles launcher/clodex-claude-launcher.cs from the clodex package
  with the C# compiler that ships inside the .NET Framework on Windows 10/11
  (csc.exe under %WINDIR%\\Microsoft.NET), writes the result to
  ~/.clodex/bin/clodex-claude.exe, and prints the VS Code setting to paste.
  Nothing is downloaded and no settings file is edited.

  The launcher runs node.exe with clodex's claude-wrapper.js and hands the
  extension's arguments through unchanged, so the wrapper bridges the session to
  a running clodex server --proxy. Node and Claude Code are tied to the launcher
  with a Windows job object so that cancelling a chat leaves no stray processes;
  if Windows refuses the job object the launcher says so on stderr and runs anyway.
  As on macOS and Linux, clodex-claude loads clodex's Claude Code mod into the
  extension's Claude Code 2.1.324 or later, so agents can use clodex models.
  When you have a clodex-patched install of the same build, it runs that in
  place of the bundled claude.exe instead, without the mod, so clodex models
  appear in the extension's model picker; below 2.1.324, re-run clodex patch
  after updates.
  Like clodex patch, it warns when an installed Claude Code extension is a
  different version from the Claude Code clodex last patched.

  The paths to node.exe and to the clodex install are compiled in: re-run this
  command after switching Node versions or moving the clodex install.
  On macOS and Linux it is not needed — point the setting at clodex-claude itself.

${pc.bold('Setup guide:')}
  docs/windows-setup.md in the clodex package (also on GitHub).`;
}

function printHelp(text: string): void {
  console.log(`\n${text}\n`);
}

export function reportInactiveCatalogAliases(modelAliases: ProxyModelAlias[]): void {
  const unavailableAliases = modelAliases.filter(alias => alias.unavailableReason !== undefined);
  if (unavailableAliases.length === 0) return;
  const warningLines = unavailableAliases.flatMap(alias => (
    alias.sourceNames?.length
      ? alias.sourceNames.map(name => (
          `  ${JSON.stringify(name)} — ${alias.unavailableReason}`
        ))
      : [
          `  ${JSON.stringify(alias.savedName ?? alias.name)} — ${alias.unavailableReason}`,
        ]
  ));

  p.log.warn(
    `${warningLines.length} saved model alias${warningLines.length === 1 ? '' : 'es'} inactive. `
    + 'Saved entries were preserved.\n'
    + warningLines.join('\n'),
  );
}

/**
 * The private gateway of a one-model `clodex claude --endpoint` launch, translated or
 * Anthropic-format. Both go through here so neither can start without the saved aliases: an alias
 * for the launched model is served on it, and one for another model is refused as configured but
 * not served, never answered by the launch model.
 */
function startSingleModelGateway(
  route: ProxyRoute,
  savedAliases: unknown,
  providerId: string,
  modelId: string,
  trace: boolean,
  webFetch?: WebFetchRules,
): Promise<ProxyHandle> {
  return startProxyCatalog(
    [webFetch ? { ...route, catalogModelId: modelId } : route],
    route.aliasId,
    trace,
    undefined,
    undefined,
    undefined,
    singleModelAliases(savedAliases, route, { providerId, modelId }),
    ...(webFetch ? [{ webFetch }] : []),
  );
}

/** Where a launch reports a problem: its terminal log, or stderr when stdout belongs to an agent protocol. */
function reportLaunchProblem(agentStdout: boolean): (message: string) => void {
  return message => {
    if (agentStdout) emitParentNotice(message);
    else p.log.warn(message);
  };
}

async function launchClaudeViaCatalog(
  catalogRoutes: ProxyRoute[],
  startingRoute: ProxyRoute,
  modelAliases: ProxyModelAlias[],
  contextWindow: number | undefined,
  trace: boolean,
  claudeArgs: string[],
  mod: MaterialisedClaudeMod | null,
  webFetch?: WebFetchRules,
): Promise<number> {
  reportInactiveCatalogAliases(modelAliases);
  let proxyHandle: ProxyHandle;
  try {
    proxyHandle = await startProxyCatalog(
      catalogRoutes,
      startingRoute.aliasId,
      trace,
      undefined,
      undefined,
      undefined,
      modelAliases,
      ...(webFetch ? [{ webFetch }] : []),
    );
    p.log.info(
      `Switch menu active — proxy on port ${proxyHandle.port} ` +
      pc.dim(`(${catalogRoutes.length} model${catalogRoutes.length !== 1 ? 's' : ''} in /model)`),
    );
  } catch (err) {
    p.log.error(`Failed to start proxy: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const childEnv = buildChildEnv(
    `http://127.0.0.1:${proxyHandle.port}`,
    startingRoute.aliasId,
    proxyHandle.token,
    proxyHandle.port,
    contextWindow,
    true,
    claudeModLaunchBase(),
  );

  const debugLogPath = prepareClaudeTraceLog();
  const traceArgs = trace ? ['--debug-file', debugLogPath] : [];
  if (trace) p.log.info(`Debug log: ${debugLogPath}`);

  const exitCode = await launchClaude(
    claudeModLaunchEnv(childEnv, mod, {
      path: bridgeFilePath('endpoint', proxyHandle.port),
      seed: launchWindowOf(childEnv),
      launchSetWindow: true,
    }),
    claudeCodeClientModelId(startingRoute.aliasId, contextWindow),
    [...traceArgs, ...claudeArgs],
    { modFolder: mod?.folder },
  );
  proxyHandle.close();
  if (trace) printTraceLog(debugLogPath);
  return exitCode;
}

/**
 * Report each `--context` assignment against the model's real limits, then persist
 * when asked. Reporting is the point: the larger stops cross a provider pricing
 * boundary, so the numbers and the warning belong at selection time.
 */
interface ContextStopReporter {
  info: (message: string) => void;
  warn: (message: string) => void;
  success: (message: string) => void;
}

const CLACK_CONTEXT_REPORTER: ContextStopReporter = {
  info: message => p.log.info(message),
  warn: message => p.log.warn(message),
  success: message => p.log.success(message),
};

/**
 * Diagnostics go to stderr so `--json` keeps stdout to the JSON a
 * launcher captures. The messages still appear; they just stop being data.
 */
const STDERR_CONTEXT_REPORTER: ContextStopReporter = {
  info: message => console.error(message),
  warn: message => console.error(message),
  success: message => console.error(message),
};

function applyContextStopAssignments(
  assignments: readonly ContextStopAssignment[],
  save: boolean,
  report: ContextStopReporter,
  // `--save` is only consumed by the `models` branch; on the launch path it would
  // fall through to the child, which ignores it silently.
  saveHint = 'Add --save to make it the default.',
  registry = loadRegistry(),
): number {
  const modelsByProvider = new Map(
    registry.providers.map(provider => [provider.id, projectProviderCachedModels(provider)]),
  );

  for (const assignment of assignments) {
    const cached = modelsByProvider
      .get(assignment.providerId)
      ?.find(model => model.id === assignment.modelId);
    if (!cached) {
      p.log.error(
        `${modelAliasTarget(assignment)} is not in the saved provider catalog. `
        + 'Add the provider and refresh its models first.',
      );
      return 1;
    }

    const limits = contextLimitsFrom(cached, lookupKnownContextWindow(assignment.modelId));
    const resolved = resolveContextStop(limits, assignment.stop ?? 'standard');
    const target = modelAliasTarget(assignment);
    // An alias earns the parenthesised target; spelling the full id already showed it.
    const label = assignment.label === target ? target : `${assignment.label} (${target})`;

    const clamp = contextClampNotice(assignment.label, resolved);
    if (clamp) report.warn(clamp);

    const window = `${resolved.effective.toLocaleString('en-US')} tokens`;
    report.info(
      assignment.stop === null
        ? `${label}: cleared, back to standard: ${window}.`
        : `${label}: ${assignment.stop}: ${window}.`,
    );

    const warning = pricingBoundaryWarning(assignment.label, limits, resolved);
    if (warning) report.warn(warning);
  }

  if (save) {
    const prefs = loadPreferences();
    savePreferences({
      modelContextModes: savedStopsAfter(prefs.modelContextModes, assignments),
    });
    report.success(
      assignments.length === 1
        ? 'Saved the context stop.'
        : `Saved ${assignments.length} context stops.`,
    );
  } else {
    report.info(`Applies to this run only. ${saveHint}`);
  }
  return 0;
}

interface FavoritesCommandOptions {
  list?: boolean;
  alias?: string;
  unalias?: string;
  daybreak?: boolean;
  json?: boolean;
  contextAssignments?: ContextStopAssignment[];
  saveContext?: boolean;
}

export async function runModelsCommand(opts: FavoritesCommandOptions = {}): Promise<number> {
  const changesAlias = opts.alias !== undefined || opts.unalias !== undefined;
  if (changesAlias && (opts.list || (opts.alias !== undefined && opts.unalias !== undefined))) {
    p.log.error('--alias/--unalias apply one at a time to proxy-mode favorites.');
    return 1;
  }
  if (opts.daybreak && opts.alias === undefined) {
    p.log.error('--daybreak applies to --alias.');
    return 1;
  }
  const assignments = opts.contextAssignments ?? [];
  if (changesAlias && (opts.json || assignments.length > 0)) {
    p.log.error('--alias/--unalias run on their own, without --json or --context.');
    return 1;
  }
  if (opts.saveContext && assignments.length === 0) {
    p.log.error('--save applies to --context assignments; none were given.');
    return 1;
  }
  if (assignments.length > 0) {
    const applied = applyContextStopAssignments(
      assignments,
      Boolean(opts.saveContext),
      opts.json ? STDERR_CONTEXT_REPORTER : CLACK_CONTEXT_REPORTER,
    );
    if (applied !== 0) return applied;
    if (opts.saveContext && !opts.list && !opts.json) return 0;
  }
  if (opts.json) {
    console.log(formatModelMetadata(buildModelMetadata()));
    return 0;
  }
  if (opts.alias !== undefined) {
    const parsed = parseModelAliasAssignment(opts.alias);
    if ('error' in parsed) {
      p.log.error(parsed.error);
      return 1;
    }
    const prefs = loadPreferences();
    const isSavedFavorite = (prefs.favoriteModels ?? []).some(
      favorite => favorite.providerId === parsed.providerId && favorite.modelId === parsed.modelId,
    );
    if (!isSavedFavorite) {
      p.log.error(`${modelAliasTarget(parsed)} is not a saved favorite.`);
      p.log.info('Add it with `clodex models`, then save the alias.');
      return 1;
    }
    if (prefs.modelAliases !== undefined && !Array.isArray(prefs.modelAliases)) {
      p.log.error('Saved model aliases are malformed: "modelAliases" must be an array.');
      return 1;
    }
    const alias: ModelAlias = opts.daybreak ? { ...parsed, daybreak: true } : parsed;
    let programLabel = '';
    if (alias.daybreak && await endpointServerAnswersModelId(alias.name)) {
      p.log.error(
        `Daybreak can't be enabled on ${alias.name}: the endpoint server answers that name as a model id, `
        + 'so requests there would not use Daybreak. Choose another alias name.',
      );
      return 1;
    }
    if (alias.daybreak) {
      const daybreak = await resolveDaybreakAliasCandidate(alias);
      if (daybreak.kind !== 'on') {
        p.log.error(`Daybreak can't be enabled on ${alias.name}: ${
          daybreak.kind === 'unavailable' ? daybreak.reason : 'its target has no usable proxy route'
        }.`);
        return 1;
      }
      programLabel = ` (${daybreakProgramLabel(daybreak.accessPrograms.cyber)})`;
    }
    const aliases = prefs.modelAliases ?? [];
    const modelAliases = aliases.filter(saved => !modelAliasMatchesName(saved, alias.name));
    modelAliases.push(alias);
    savePreferences({ modelAliases });
    p.log.success(`Saved model alias ${alias.name} → ${modelAliasTarget(alias)}${programLabel}.`);
    return 0;
  }
  if (opts.unalias !== undefined) {
    const requestedName = opts.unalias.trim();
    const name = canonicalModelAliasName(requestedName);
    const prefs = loadPreferences();
    if (prefs.modelAliases !== undefined && !Array.isArray(prefs.modelAliases)) {
      p.log.error('Saved model aliases are malformed: "modelAliases" must be an array.');
      return 1;
    }
    const aliases = prefs.modelAliases ?? [];
    const modelAliases = aliases.filter(alias => !modelAliasMatchesStoredName(alias, requestedName));
    const removedCount = aliases.length - modelAliases.length;
    if (removedCount === 0) {
      p.log.error(`No model alias named ${JSON.stringify(requestedName)} is saved.`);
      return 1;
    }
    savePreferences({ modelAliases });
    p.log.success(
      removedCount === 1
        ? `Removed model alias ${name || JSON.stringify(requestedName)}.`
        : `Removed ${removedCount} model aliases named ${name || JSON.stringify(requestedName)}.`,
    );
    return 0;
  }
  if (opts.list) {
    try {
      const loaded = await loadHttpProxyRoutes();
      printHttpProxyModels(loaded.routes, loaded.aliases);
      reportSkippedHttpProxyFavorites(loaded);
      return 0;
    } catch (err) {
      p.log.error(`Could not load proxy models: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  const maxFavorites = MAX_MODEL_CATALOG;
  const scopeName = 'Favorite Models';
  relayIntro(scopeName);

  const spinner = p.spinner();
  spinner.start('Loading providers...');

  const catalog = await fetchProviderCatalog();
  spinner.stop('');

  const allProviders = providersForPicker(catalog);
  const favoriteProviders = allProviders.map(provider => ({
    ...provider,
    name: favoriteProviderDisplayName(provider),
  }));

  if (favoriteProviders.length === 0) {
    p.log.warn('No providers found.');
    p.log.info(`${pc.dim('Add a provider with ')}${pc.cyan('clodex providers')}${pc.dim('.')}`);
    relayOutro('Done');
    return 0;
  }

  // Build a flat name lookup: "providerId:modelId" → display label
  const modelLookup = new Map<string, { modelName: string; providerName: string }>();
  for (const ap of favoriteProviders) {
    for (const m of ap.models) {
      modelLookup.set(`${ap.id}:${m.id}`, { modelName: m.name || m.id, providerName: ap.name });
    }
  }

  const prefs = loadPreferences();
  let favorites = prefs.favoriteModels ?? [];
  let favoritesDirty = false;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    type MenuChoice = string;
    const options: Array<{ value: MenuChoice; label: string; hint: string }> = [];

    // One entry per saved favorite; selecting it removes it
    for (let i = 0; i < favorites.length; i++) {
      const fav = favorites[i]!;
      const entry = modelLookup.get(`${fav.providerId}:${fav.modelId}`);
      const label = entry
        ? `${fmtEnabledStar(true)} ${fmtModel(entry.modelName)} ${pc.dim(`(${entry.providerName})`)}`
        : pc.dim(`★ ${fav.modelId} — provider gone`);
      options.push({ value: `fav-${i}`, label, hint: 'select to remove' });
    }

    const atCap = favorites.length >= maxFavorites;
    options.push({
      value: '__add__',
      label: atCap ? pc.dim(`+ Add a model → (limit of ${maxFavorites} reached)`) : pc.cyan('+ Add a model →'),
      hint: atCap
        ? 'Remove a favorite first to make room'
        : `${allProviders.length} provider${allProviders.length !== 1 ? 's' : ''} available`,
    });
    options.push({ value: '__done__', label: 'Done', hint: '' });

    const header = favorites.length === 0
      ? `${scopeName} (0/${maxFavorites})`
      : `${scopeName} (${favorites.length}/${maxFavorites}) — select to remove`;

    const choice = await p.select<string>({
      message: header,
      options,
      initialValue: '__done__',
    });

    if (p.isCancel(choice) || choice === '__done__') break;

    if (choice === '__add__') {
      if (atCap) {
        p.log.warn(`Limit of ${maxFavorites} favorites reached — remove one first.`);
        continue;
      }

      const globalCount = buildGlobalFavoriteIndex(favoriteProviders).length;
      const addPath = await p.select<string>({
        message: 'Add a favorite',
        options: [
          {
            value: 'global',
            label: pc.cyan('Search all providers'),
                hint: `${globalCount} models · ${favoriteProviders.length} provider${favoriteProviders.length !== 1 ? 's' : ''}`,
          },
          {
            value: 'provider',
            label: pc.cyan('Browse by provider →'),
            hint: 'Pick one provider first',
          },
        ],
      });
      if (p.isCancel(addPath)) continue;

      let provider: LocalProvider | undefined;
      let browsedMultiple: LocalProviderModel[] = [];

      if (addPath === 'global') {
        const globalPick = await pickGlobalFavoriteModel(favoriteProviders, favorites);
        if (globalPick === null) continue;
        if (globalPick !== browseByProviderChoice) {
          provider = favoriteProviders.find(ap => ap.id === globalPick.providerId);
          browsedMultiple = [globalPick.model];
        }
      }

      if (browsedMultiple.length === 0) {
        let currentInitialProvider: string | undefined = undefined;
        while (true) {
          const providerOptions = favoriteProviders.map(ap => providerSelectOption(ap));
          const pickedProviderId: string | symbol = await p.select({
            message: 'Which provider?',
            options: providerOptions,
            initialValue: currentInitialProvider,
          });
          if (p.isCancel(pickedProviderId)) break;

          provider = favoriteProviders.find(ap => ap.id === pickedProviderId)!;

          const options = provider.models.map(m => {
            const favorited = isFavorite(favorites, { providerId: provider!.id, modelId: m.id });
            const label = formatModelLabel(m);
            return {
              value: m.id,
              label: fmtModel(label, m.id),
              hint: favorited ? pc.yellow('★ already favorite') : '',
            };
          });

          const pickedModelIds = await p.multiselect({
            message: `Select models to add from ${provider.name} ${pc.dim('(Space to select, Enter to confirm)')}`,
            options,
            required: false,
          });

          if (p.isCancel(pickedModelIds)) {
            currentInitialProvider = provider.id;
            continue;
          }

          if (pickedModelIds.length === 0) {
            currentInitialProvider = provider.id;
            continue;
          }

          browsedMultiple = provider.models.filter(m => (pickedModelIds as string[]).includes(m.id));
          break;
        }
        if (browsedMultiple.length === 0) continue;
      }

      const addedModels: LocalProviderModel[] = [];
      let duplicateCount = 0;
      let limitReached = false;

      for (const model of browsedMultiple) {
        const fav: FavoriteModel = { providerId: provider!.id, modelId: model.id };
        const result = addFavorite(favorites, fav, maxFavorites);
        if (!result.ok) {
          if (result.reason === 'duplicate') {
            duplicateCount++;
          } else {
            limitReached = true;
            break;
          }
        } else {
          favorites = result.list;
          favoritesDirty = true;
          addedModels.push(model);
        }
      }

      if (addedModels.length > 0) {
        if (addedModels.length === 1) {
          const modelName = addedModels[0].name || addedModels[0].id;
          p.log.success(`Added ${modelName} (${provider!.name}) to favorites.`);
        } else {
          p.log.success(`Added ${addedModels.length} models from ${provider!.name} to favorites.`);
        }
      }
      if (duplicateCount > 0) {
        p.log.warn(`${duplicateCount} selected model(s) were already in your favorites.`);
      }
      if (limitReached) {
        p.log.warn(`Limit of ${maxFavorites} favorites reached — some selected models could not be added.`);
      }
    } else if ((choice as string).startsWith('fav-')) {
      const idx = parseInt((choice as string).slice(4), 10);
      const fav = favorites[idx]!;
      const entry = modelLookup.get(`${fav.providerId}:${fav.modelId}`);
      const label = entry ? `${entry.modelName} (${entry.providerName})` : fav.modelId;
      const confirmed = await p.confirm({ message: `Remove ${label} from favorites?` });
      if (p.isCancel(confirmed) || !confirmed) continue;
      favorites = removeFavorite(favorites, fav);
      favoritesDirty = true;
      p.log.success(`Removed ${label} from favorites.`);
    }
  }

  if (favoritesDirty) {
    savePreferences({ favoriteModels: favorites });
  }

  relayOutro(
    favorites.length === 0
      ? 'No favorites saved'
      : `${favorites.length} favorite${favorites.length !== 1 ? 's' : ''} saved`,
    favorites.length === 0
      ? pc.dim('Launch uses single-model mode')
      : pc.cyan('/model menu ready on next launch'),
  );
  return 0;
}

async function runClaudeHttpProxyCommand(
  parsed: ParsedArgs,
  claudeArgs: string[],
  agentStdout: boolean,
  mod: MaterialisedClaudeMod | null,
  /** The binary answered with a Claude Code version: only then does it get `/model` picker rows. */
  versionKnown: boolean,
  webFetch?: WebFetchRules,
): Promise<number> {
  if (parsed.launchProvider || parsed.launchModel) {
    p.log.error('--provider/--model select endpoint-mode routes and cannot be combined with --proxy.');
    p.log.info('Use `-- --model clodex:<provider-id>:<model-id>` to start on a listed proxy-mode favorite.');
    return 1;
  }

  if (!agentStdout) relayIntro('Claude Code — Proxy Mode');

  if (parsed.dryRun) {
    try {
      // Resolving a favorite can migrate the registry or refresh its OAuth token.
      const loaded = webFetch ? undefined : await loadHttpProxyRoutes();
      console.log('');
      console.log(pc.bold(pc.cyan('  DRY RUN — proxy bridge mode')));
      console.log('  ANTHROPIC_BASE_URL is not set by clodex.');
      console.log('  HTTPS_PROXY/HTTP_PROXY=http://127.0.0.1:<random-port>');
      console.log('  NODE_EXTRA_CA_CERTS=~/.clodex/http-proxy/clodex-ca.pem');
      console.log('');
      if (loaded) {
        printHttpProxyModels(loaded.routes, loaded.aliases);
        reportSkippedHttpProxyFavorites(loaded);
      } else {
        console.log('  WebFetch rules loaded. Favorites and credentials were not checked.');
      }
      console.log('');
      return 0;
    } catch (err) {
      p.log.error(`Could not load proxy models: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const inferenceLogPath = getInferenceSessionLogPath('claude-http-proxy');
  const proxyDebugLogPath = parsed.trace ? getSessionLogPath('claude-proxy-debug') : undefined;
  let started: Awaited<ReturnType<typeof startConfiguredHttpProxy>>;
  try {
    started = await startConfiguredHttpProxy(0, parsed.trace, inferenceLogPath, proxyDebugLogPath, undefined, webFetch);
  } catch (err) {
    p.log.error(`Failed to start proxy: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const { handle, loaded, caWarning } = started;
  if (caWarning) {
    // Background-agent runs hand stdout to the agent protocol, so the notice
    // channel is the only way this reaches anyone there.
    if (agentStdout) emitParentNotice(`clodex: ${caWarning}`);
    else p.log.warn(caWarning);
  }
  const inheritedProxyPort = (() => {
    const value = process.env['HTTPS_PROXY'] ?? process.env['HTTP_PROXY']
      ?? process.env['https_proxy'] ?? process.env['http_proxy'];
    if (!value) return undefined;
    try {
      const parsedUrl = new URL(value);
      return (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost') && parsedUrl.port
        ? Number(parsedUrl.port)
        : undefined;
    } catch {
      return undefined;
    }
  })();
  writeProxyLifecycleLog(inferenceLogPath, {
    event: 'proxy_started',
    pid: process.pid,
    parentPid: process.ppid,
    host: handle.host,
    port: handle.port,
    inheritedProxyPort,
  });
  let cleanlyStopped = false;
  const onProcessExit = (exitCode: number) => {
    if (cleanlyStopped) return;
    writeProxyLifecycleLog(inferenceLogPath, {
      event: 'proxy_process_exit',
      pid: process.pid,
      parentPid: process.ppid,
      port: handle.port,
      exitCode,
      reason: 'process exited before proxy cleanup completed',
    });
  };
  process.once('exit', onProcessExit);
  if (!agentStdout) {
    p.log.info(`Proxy started on port ${handle.port}; Claude Code's Anthropic auth remains active.`);
    p.log.info(`Inference request log: ${handle.inferenceLogPath}`);
    printHttpProxyModels(loaded.routes, loaded.aliases);
    reportSkippedHttpProxyFavorites(loaded);
    if (loaded.routes.length > 0) {
      p.log.info('Switch with `/model <listed-name>`.');
    }
  }

  const childEnv = buildHttpProxyChildEnv(handle.port, handle.caCertPath, claudeModLaunchBase());
  const debugLogPath = parsed.trace
    ? prepareClaudeTraceLog(getSessionLogPath('claude-debug'))
    : undefined;
  const traceArgs = debugLogPath ? ['--debug-file', debugLogPath] : [];
  if (debugLogPath && !agentStdout) {
    p.log.info(`Claude debug log: ${debugLogPath}`);
    if (proxyDebugLogPath) p.log.info(`Adapter debug log: ${proxyDebugLogPath}`);
  }

  try {
    const bridgePath = bridgeFilePath('proxy', handle.port);
    const bridge = readLiveBridge(bridgePath, childEnv);
    const traceLaunch = proxyDebugLogPath === undefined
      ? undefined
      : (message: string) => writeSecureLogLine(proxyDebugLogPath, `${new Date().toISOString()} ${message}`);
    const exitCode = await launchClaude(
      claudeModLaunchEnv(childEnv, mod, { path: bridgePath, seed: proxyLaunchSeed(bridge, claudeArgs) }, true),
      undefined,
      [...traceArgs, ...claudeArgs],
      { modFolder: mod?.folder, ...(mod && versionKnown ? { settings: proxyLaunchPickerArg(bridge, childEnv, traceLaunch) } : {}) },
    );
    if (debugLogPath) printTraceLog(debugLogPath);
    return exitCode;
  } finally {
    writeProxyLifecycleLog(inferenceLogPath, {
      event: 'proxy_stopping',
      pid: process.pid,
      parentPid: process.ppid,
      port: handle.port,
      reason: 'Claude child exited',
    });
    await handle.close();
    cleanlyStopped = true;
    process.off('exit', onProcessExit);
    writeProxyLifecycleLog(inferenceLogPath, {
      event: 'proxy_stopped',
      pid: process.pid,
      parentPid: process.ppid,
      port: handle.port,
    });
  }
}

function usesDirectEndpoint(authType: LocalProvider['authType'], model: LocalProviderModel): boolean {
  return model.modelFormat === 'anthropic' && authType !== 'oauth' && authType !== 'none'
    && model.compatibility?.supportsCountTokens !== false;
}

function endpointLaunchPlan(parsed: ParsedArgs, prefs: ReturnType<typeof loadPreferences>) {
  const plan = planLaunchWizard({
    explicit: { providerId: parsed.launchProvider, modelId: parsed.launchModel },
    childArgs: parsed.claudeArgs, agent: 'claude', prefs,
  });
  if (!plan.error && !plan.skip && process.stdin.isTTY !== true) {
    const saved = parsed.dryRun ? loadPreferences() : prefs;
    if (!saved.lastProvider || !saved.lastModel) {
      plan.error = 'interactive wizard requires a TTY. Pass --provider and --model, or run once interactively.';
    } else {
      plan.skip = true;
      plan.target = { providerId: saved.lastProvider, modelId: saved.lastModel };
    }
  }
  return plan;
}

interface CheckedEndpointLaunch {
  rules: WebFetchRules;
  registry: ProviderRegistry;
  previewRegistry: ProviderRegistry;
}

// Keep rejected launches out of registry migrations, unrelated OAuth refreshes and client probes.
function webFetchPreflight(parsed: ParsedArgs, rules: WebFetchRules): CheckedEndpointLaunch | string {
  const prefs = loadPreferences();
  const { target, error } = endpointLaunchPlan(parsed, prefs);
  if (error) return error;
  try {
    const registry = loadRegistryStrict();
    // Account selection applies to the entire registry before narrowing it to this launch.
    let selection;
    try {
      selection = applySelectedOAuthAccounts(registry.providers, undefined, warnAccountSelectionOnce);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return error.message;
    }
    const providers = selection.providers.filter(provider =>
      provider.enabled && (!target || provider.id === target.providerId) && !hasLegacyCustomAuth(provider)
      && availableProviderModels(provider, 'claude').some(model => !target || model.id === target.modelId),
    );
    if (!providers.length) {
      return target
        ? 'Provider/model not found or unavailable. Check --provider and --model against clodex providers.'
        : 'No providers available. Run clodex providers to configure or refresh your models.';
    }
    if ((target || !prefs.favoriteModels?.length) && providers.every(provider => availableProviderModels(provider, 'claude')
      .every(model => (target && model.id !== target.modelId) || usesDirectEndpoint(provider.authType, model)))) {
      const source = target?.providerId && target.modelId
        ? { providerId: target.providerId, modelId: target.modelId } : undefined;
      const error = directWebFetchError(rules, parsed.claudeArgs, source);
      if (error) return error;
    }
    return { rules, registry, previewRegistry: { ...registry, providers } };
  } catch {
    return 'Cannot verify the WebFetch route in providers.json. Check the file and its permissions.';
  }
}

function launchBridgeMode(command: 'claude' | 'server', parsed: ParsedArgs, proxyRules?: WebFetchRules) {
  try {
    return resolveBridgeMode(command, parsed.bridgeMode, {
      persist: Boolean(parsed.saveBridgeMode) && !parsed.dryRun,
      ...(proxyRules ? { read: readWebFetchPreferences } : {}),
    });
  } catch (error) {
    if (!(error instanceof WebToolsConfigError)) throw error;
    console.error(pc.red(`\nError: ${error.message}\n`));
    return;
  }
}

async function prepareClaudeClient(parsed: ParsedArgs, claudeArgs: string[], agentStdout: boolean, proxyRules?: WebFetchRules) {
  const { dryRun } = parsed;
  // Prerequisite: claude binary
  const claudePath = findClaudeBinary();
  if (!claudePath) {
    console.error(pc.red('\nError: claude binary not found on PATH.\n'));
    console.error('Install Claude Code:');
    console.error('  npm install -g @anthropic-ai/claude-code\n');
    return;
  }

  const bridgeMode = launchBridgeMode('claude', parsed, proxyRules);
  if (bridgeMode === undefined) return;
  // Checking a patch can migrate the registry even when no patch is applied.
  if (proxyRules && dryRun) return { bridgeMode, mod: null, claudeVersion: null };

  // clodex's Claude Code mod, from this package, on Claude Code 2.1.324 and later. It replaces the
  // patch, so the launch-time patch check never offers the patch from the mod's floor: it is put in
  // place first, and a mod that could not be written has its own warning. A dry run writes nothing,
  // so its preview follows the plan.
  const { plan: modPlan, version: claudeVersion, versionFile } = await planClaudeModLaunch(claudePath, { dryRun, args: claudeArgs });
  const mod = dryRun ? null : prepareClaudeModLaunch(modPlan, reportLaunchProblem(agentStdout));
  await runLaunchPatchCheck({
    agentStdout,
    dryRun,
    mod: modPlan,
    modLoaded: dryRun ? modPlan.kind === 'inject' : mod !== null,
    args: claudeArgs,
    claudePath,
    versionFile,
  });

  return { bridgeMode, mod, claudeVersion };
}

export async function runClaudeCommand(parsed: ParsedArgs, checked?: CheckedEndpointLaunch, proxyRules?: WebFetchRules): Promise<number> {
  const { dryRun, trace } = parsed;
  const rules = checked?.rules;
  // --fast: Codex fast mode for this launch. The proxy runs in this process
  // and the env inherits into every request; an explicit flag outranks any
  // ambient CLODEX_SERVICE_TIER. Compose it before prerequisite/dry-run handling
  // so launch previews and real launches resolve the same environment. Tier
  // semantics (OAuth-only, post-resolution) live in sdk-adapter's resolver.
  if (parsed.fast) process.env.CLODEX_SERVICE_TIER = 'fast';
  const claudeArgs = normalizeClaudeAgentArgs(parsed.claudeArgs);
  const agentStdout = wantsCleanAgentStdout('claude', claudeArgs);
  setAgentStdoutMode(agentStdout);

  // With endpoint rules, even --save-mode and the client's version probe must wait for the actual selection.
  let client;
  if (!rules) {
    client = await prepareClaudeClient(parsed, claudeArgs, agentStdout, proxyRules);
    if (!client) return 1;
    if (client.bridgeMode === 'proxy') {
      return runClaudeHttpProxyCommand(parsed, claudeArgs, agentStdout, client.mod, client.claudeVersion !== null, proxyRules);
    }
  }

  const prefs = dryRun && !rules ? {} as ReturnType<typeof loadPreferences> : loadPreferences();
  const conflicts = detectConflicts().map(item => rules ? { ...item, value: '[redacted]' } : item);

  const favorites = prefs.favoriteModels ?? [];
  const launchPlan = endpointLaunchPlan(parsed, prefs);
  if (launchPlan.error) {
    console.error(pc.red(`\nError: ${launchPlan.error}\n`));
    return 1;
  }
  const switchMenuActive = favorites.length > 0 && !launchPlan.skip;

  if (!agentStdout) relayIntro('Claude Code');

  if (!checked && !dryRun && await needsFirstRunSetup()) {
    const firstRun = await runFirstRunWizard(trace);
    if (firstRun === 'cancel') return 0;
  }

  let catalog: Awaited<ReturnType<typeof fetchProviderCatalog>>;
  if (checked) {
    catalog = previewDirectProviders(checked.previewRegistry);
  } else if (agentStdout) {
    try {
      catalog = await fetchProviderCatalog();
    } catch (err) {
      console.error(pc.red(String(err instanceof Error ? err.message : err)));
      return 1;
    }
  } else {
    const catalogSpinner = p.spinner();
    catalogSpinner.start('Loading your providers...');
    try {
      catalog = await fetchProviderCatalog();
    } catch (err) {
      catalogSpinner.stop('');
      console.error(pc.red(String(err instanceof Error ? err.message : err)));
      return 1;
    }
    catalogSpinner.stop('');
  }

  const allProviders = providersForTarget(providersForPicker(catalog), 'claude');
  const blockedReason = launchPlan.skip && launchPlan.target?.providerId
    ? catalog.blockedProviders.get(launchPlan.target.providerId)
    : undefined;
  // An account-selection exclusion was already explained as a warning while the catalog
  // loaded; say once why the launch stops instead of repeating the explanation.
  const blockedLaunchReason = blockedReason !== undefined && selectionWarningAlreadyPrinted(blockedReason)
    ? `Provider "${launchPlan.target!.providerId}" is left out of this launch — see the warning above.`
    : blockedReason;
  if (allProviders.length === 0) {
    if (blockedLaunchReason) {
      p.log.error(blockedLaunchReason);
      return 1;
    }
    if (checked && catalog.blockedProviders.size) {
      for (const reason of catalog.blockedProviders.values()) p.log.error(reason);
      return 1;
    }
    p.log.warn('No providers available.');
    p.log.info(pc.dim('Run clodex providers to get started.'));
    return 0;
  }

  const providerOptions = allProviders.map(lp => providerSelectOption(lp));

  if (switchMenuActive) {
    providerOptions.unshift({
      value: '__favorites__',
      label: '⭐ Favorites Catalog',
      hint: `${favorites.length} saved favorites`,
    });
  }

  const initialProvider =
    prefs.lastProvider && providerOptions.some(o => o.value === prefs.lastProvider)
      ? prefs.lastProvider
      : providerOptions[0]!.value;

  let activeProvider: LocalProvider;
  let selectedModel: LocalProviderModel;

  if (launchPlan.skip && launchPlan.target) {
    const resolved = findProviderAndModel(allProviders, launchPlan.target);
    if (!resolved) {
      p.log.error(
        blockedLaunchReason
          ?? `Provider/model not found: ${launchPlan.target.providerId} / ${launchPlan.target.modelId}`,
      );
      return 1;
    }
    activeProvider = resolved.provider;
    selectedModel = resolved.model;
    if (!agentStdout) {
      p.log.step(`Using ${selectedModel.name || selectedModel.id} (${activeProvider.name})`);
    }
  } else {
    let currentInitialProvider = initialProvider;
    while (true) {
      const chosen = await p.select<string>({
        message: 'Which provider?',
        options: providerOptions,
        initialValue: currentInitialProvider,
      });

      if (p.isCancel(chosen)) {
        p.cancel('Cancelled.');
        return 0;
      }

      const providerChoice = chosen as string;

      if (providerChoice === '__favorites__') {
        const available: Array<{ provider: LocalProvider; model: LocalProviderModel }> = [];
        for (const fav of favorites) {
          const prov = allProviders.find(lp => lp.id === fav.providerId);
          const mod = prov?.models.find(m => m.id === fav.modelId);
          if (prov && mod) available.push({ provider: prov, model: mod });
        }
        if (available.length === 0) {
          p.log.warn('No saved favorites are currently available.');
          return 0;
        }
        const favOptions = available.map((f, i) => ({
          value: String(i),
          label: `${f.model.name || f.model.id} — ${f.provider.name}`,
          hint: f.model.id,
        }));
        const pickedIdx = await p.select<string>({
          message: 'Starting model?',
          options: favOptions,
          initialValue: '0',
        });
        if (p.isCancel(pickedIdx)) { p.cancel('Cancelled.'); return 0; }
        const sel = available[Number(pickedIdx)]!;
        activeProvider = sel.provider;
        selectedModel = sel.model;
        break;
      } else {
        activeProvider = allProviders.find(lp => lp.id === providerChoice)!;
        let pickerPrefs = prefs;
        if (checked) {
          try {
            pickerPrefs = checkedLaunchPreferences(prefs, activeProvider.id);
          } catch (error) {
            if (!(error instanceof WebToolsConfigError)) throw error;
            console.error(pc.red(`\nError: ${error.message}\n`));
            return 1;
          }
        }
        const pickedModelResult = await pickLocalModel(activeProvider, conflicts, pickerPrefs);
        if (pickedModelResult === 'back') {
          currentInitialProvider = activeProvider.id;
          continue;
        }
        if (!pickedModelResult) return 0;
        selectedModel = pickedModelResult;

        break;
      }
    }
  }

  const direct = !switchMenuActive && usesDirectEndpoint(activeProvider.authType, selectedModel);
  if (checked) {
    const source = { providerId: activeProvider.id, modelId: selectedModel.id };
    const error = direct
      ? directWebFetchError(checked.rules, claudeArgs, source)
      : undefined;
    if (error) {
      console.error(pc.red(`\nError: ${error}\n`));
      return 1;
    }
    if (!dryRun) {
      // Persist OAuth selections only after admission, and never use a stale preflight after a concurrent edit.
      try {
        if (!isDeepStrictEqual(loadRegistry().providers, checked.registry.providers)) {
          console.error(pc.red('\nError: providers.json changed during model selection. Check your providers and retry.\n'));
          return 1;
        }
      } catch {
        // A parse error from the locked reread can quote part of the registry.
        console.error(pc.red('\nError: Could not safely persist the selected OAuth account before launch. '
          + 'Check permissions and repair or restore providers.json, then retry.\n'));
        return 1;
      }
      const providers = checked.previewRegistry.providers.filter(provider => provider.id === source.providerId
        || (switchMenuActive && favorites.some(fav => fav.providerId === provider.id)));
      catalog = await loadRegistryProviders(undefined, { registry: { ...checked.registry, providers }, agent: 'claude' });
      const resolved = findProviderAndModel(catalog, source);
      if (!resolved || (!switchMenuActive && direct !== usesDirectEndpoint(resolved.provider.authType, resolved.model))) {
        console.error(pc.red(`\nError: No ${direct ? 'direct connection' : 'gateway route'} available. Check your provider credentials.\n`));
        return 1;
      }
      activeProvider = resolved.provider;
      selectedModel = resolved.model;
      client = await prepareClaudeClient({ ...parsed, bridgeMode: 'endpoint', saveBridgeMode: false }, claudeArgs, agentStdout);
      if (!client) return 1;
      refreshModelsDevCacheAsync();
    }
  }
  const mod = client?.mod ?? null;
  if (!dryRun) {
    // Save both choices from the same checked read under the preferences lock.
    try {
      recordLaunchSelection('claude', activeProvider.id, selectedModel.id, prefs, checked ? {
        read: path => readWebFetchPreferences(path, activeProvider.id), mode: parsed.saveBridgeMode ? parsed.bridgeMode : undefined,
      } : undefined);
    } catch (error) {
      if (!(error instanceof WebToolsConfigError)) throw error;
      console.warn(`Launch choices not saved. ${error.message}`);
    }
  }
  const localProviders = catalog.length > 0 ? catalog : null;
  if (switchMenuActive) {
    const resolveRoute = makeRouteResolver(
      localProviders,
    );
    const startingRoute = resolveRoute(activeProvider.id, selectedModel.id) ?? null;
    if (!startingRoute) {
      p.log.error('Could not resolve a proxy route for the selected model.');
      return 1;
    }
    const { routes: catalogRoutes, droppedFavorites } = buildCatalogRoutes(startingRoute, favorites, resolveRoute);
    if (droppedFavorites.length > 0) {
      p.log.warn(
        `Skipping ${droppedFavorites.length} favorite${droppedFavorites.length === 1 ? '' : 's'} `
        + 'that are no longer available in /model',
      );
    }

    if (dryRun) {
      const endpoint = selectedModel.baseUrl ?? selectedModel.completionsUrl ?? '(unknown)';
      console.log('');
      console.log(pc.bold(pc.cyan('  DRY RUN — would execute (switch-menu mode):')));
      console.log('');
      console.log(`  ${pc.bold('Provider:')}      ${activeProvider.name}`);
      console.log(`  ${pc.bold('Starting model:')} ${selectedModel.id}`);
      console.log(`  ${pc.bold('Endpoint:')}      ${endpoint}`);
      console.log(`  ${pc.bold('/model catalog:')} ${catalogRoutes.length} model(s)`);
      catalogRoutes.forEach(r => console.log(`    ${pc.dim(r.displayName)}`));
      console.log('');
      console.log(pc.dim('  (dry run complete — Claude Code was NOT launched)'));
      console.log('');
      return 0;
    }

    return launchClaudeViaCatalog(
      catalogRoutes,
      startingRoute,
      resolveCatalogModelAliases(
        prefs.modelAliases,
        resolveRoute,
        catalogRoutes,
      ),
      selectedModel.contextWindow,
      trace,
      claudeArgs,
      mod,
      rules,
    );
  }

  // ── Single-model path ──

  const anonymousProvider = activeProvider.authType === 'none';
  const usesAnthropicProxy = selectedModel.modelFormat === 'anthropic' && !direct;

  if (dryRun) {
    const formatDesc = usesAnthropicProxy
      ? 'via local passthrough proxy'
      : selectedModel.modelFormat === 'anthropic'
        ? 'direct passthrough'
        : 'via SDK adapter proxy';
    const endpoint = selectedModel.modelFormat === 'anthropic'
      ? (selectedModel.baseUrl ?? '(unknown)')
      : (selectedModel.npm ?? 'SDK');
    console.log('');
    console.log(pc.bold(pc.cyan('  DRY RUN — would execute:')));
    console.log('');
    console.log(`  ${pc.bold('Provider:')}  ${activeProvider.name}`);
    console.log(`  ${pc.bold('Model:')}     ${selectedModel.id}`);
    console.log(`  ${pc.bold('Format:')}    ${selectedModel.modelFormat} (${formatDesc})`);
    console.log(`  ${pc.bold(selectedModel.modelFormat === 'anthropic' ? 'Endpoint:' : 'SDK npm:')} ${endpoint}`);
    console.log(`  ${pc.bold('Key:')}       ${activeProvider.name} provider key`);
    console.log('');
    console.log(pc.dim('  (dry run complete — Claude Code was NOT launched)'));
    console.log('');
    return 0;
  }

  const launchApiKey = await resolveLocalProviderApiKey(activeProvider);
  if (!anonymousProvider && !launchApiKey?.trim()) {
    p.log.error(
      `No credential found for ${activeProvider.name}. Add a key or sign in with clodex providers.`,
    );
    return 1;
  }

  let proxyHandle: ProxyHandle | null = null;
  let childEnv: NodeJS.ProcessEnv;

  // Static provider headers remain part of the proxied endpoint contract,
  // including OAuth routes. Anonymous dispatch filters credential-bearing
  // names at the final boundary while retaining non-credential metadata.
  if (usesAnthropicProxy) {
    // The passthrough proxy owns upstream authentication for OAuth and strips it
    // entirely for explicitly anonymous Anthropic endpoints.
    try {
      const route = singleModelProxyRoute(
        selectedModel.baseUrl ?? 'https://api.anthropic.com',
        selectedModel.id,
        selectedModel.contextWindow,
        {
          providerId: activeProvider.id,
          authType: activeProvider.authType,
          refreshToken: oauthRouteRefreshToken(activeProvider),
          oauthAccountId: activeProvider.oauthAccountId,
          providerData: activeProvider.providerData,
          modelFormat: 'anthropic',
          compatibility: selectedModel.compatibility,
          headers: activeProvider.headers,
          pricingBoundary: selectedModel.pricingBoundary,
        },
        launchApiKey ?? '',
      );
      proxyHandle = await startSingleModelGateway(route, prefs.modelAliases, activeProvider.id, selectedModel.id, trace, rules);
      if (!isAgentStdoutMode()) p.log.info(`Anthropic proxy started on port ${proxyHandle.port}`);
    } catch (err) {
      p.log.error(`Failed to start Anthropic proxy: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    childEnv = buildChildEnv(
      `http://127.0.0.1:${proxyHandle.port}`,
      selectedModel.id,
      proxyHandle.token,
      proxyHandle.port,
      selectedModel.contextWindow,
      undefined,
      claudeModLaunchBase(),
    );
  } else if (selectedModel.modelFormat === 'anthropic') {
    childEnv = buildChildEnv(
      selectedModel.baseUrl!,
      selectedModel.id,
      launchApiKey ?? '',
      undefined,
      selectedModel.contextWindow,
      undefined,
      claudeModLaunchBase(),
    );
  } else {
    try {
      const route = singleModelSdkRoute(activeProvider, selectedModel, launchApiKey ?? '');
      proxyHandle = await startSingleModelGateway(route, prefs.modelAliases, activeProvider.id, selectedModel.id, trace, rules);
      if (!isAgentStdoutMode()) {
        p.log.info(
          `SDK adapter proxy started on port ${proxyHandle.port}` +
          (selectedModel.npm ? pc.dim(` (${selectedModel.npm})`) : ''),
        );
      }
    } catch (err) {
      p.log.error(`Failed to start SDK adapter proxy: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    childEnv = buildChildEnv(
      `http://127.0.0.1:${proxyHandle.port}`,
      selectedModel.id,
      proxyHandle.token,
      proxyHandle.port,
      selectedModel.contextWindow,
      undefined,
      claudeModLaunchBase(),
    );
  }

  if (selectedModel.modelFormat === 'anthropic' && !usesAnthropicProxy) {
    childEnv['CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'] = '1';
  }

  const debugLogPath = prepareClaudeTraceLog();
  const traceArgs = trace ? ['--debug-file', debugLogPath] : [];
  if (trace) p.log.info(`Debug log: ${debugLogPath}`);

  // A gateway in this process serves the launch, except on the direct Anthropic-format branch, where
  // the mod is loaded with no bridge and only refuses what clodex would have routed.
  const exitCode = await launchClaude(
    claudeModLaunchEnv(childEnv, mod, {
      ...(proxyHandle ? { path: bridgeFilePath('endpoint', proxyHandle.port) } : {}),
      seed: launchWindowOf(childEnv),
      launchSetWindow: true,
    }),
    claudeCodeClientModelId(selectedModel.id, selectedModel.contextWindow),
    [...traceArgs, ...claudeArgs],
    { modFolder: mod?.folder },
  );
  proxyHandle?.close();
  if (trace) printTraceLog(debugLogPath);
  return exitCode;
}

function serverRunOptions(parsed: ParsedArgs) {
  return {
    quick: parsed.serverQuick,
    listenMode: parsed.serverListenMode,
    providersMode: parsed.serverProvidersMode,
    providerIds: parsed.serverProviderIds,
    maskGatewayIds: parsed.serverMaskGatewayIds,
    password: parsed.serverPassword,
  };
}

export async function main(args: string[] = process.argv.slice(2)): Promise<number> {
  // Pin clodex's fetch calls to HTTP/1.1 so Node 26 cannot retain a destroyed
  // HTTP/2 session, while still honoring HTTP_PROXY/HTTPS_PROXY/NO_PROXY.
  // Installation is idempotent and warns rather than throwing on failure.
  await installOutboundDispatcher();

  const parsed = parseArgs(args);

  if (parsed.error) {
    console.error(pc.red(`\nError: ${parsed.error}\n`));
    printHelp(rootHelpText());
    return 1;
  }

  // Both launch paths can save preferences before they start a gateway.
  let checked: CheckedEndpointLaunch | undefined;
  let gatewayRules: WebFetchRules | undefined;
  if ((parsed.command === 'claude' || parsed.command === 'server') && !parsed.showHelp && !parsed.showVersion) {
    try {
      const rules = readWebFetchRules();
      const mode = rules && resolveBridgeMode(parsed.command, parsed.bridgeMode);
      if (rules && (mode === 'proxy' || parsed.command === 'server')) {
        parsed.bridgeMode = mode;
        gatewayRules = rules;
      } else if (rules) {
        const result = webFetchPreflight(parsed, rules);
        if (typeof result === 'string') {
          console.error(pc.red(`\nError: ${result}\n`));
          return 1;
        }
        checked = result;
      }
    } catch (error) {
      if (!(error instanceof WebToolsConfigError)) throw error;
      console.error(pc.red(`\nError: ${error.message}\n`));
      return 1;
    }
  }

  // The registry layer does not read configuration, so saved stops are handed to it
  // once here. Session overrides from --context are applied on top and never saved.
  const preferences = loadPreferences();
  primeSavedContextStops(preferences.modelContextModes);
  let contextAssignments: ContextStopAssignment[] = [];
  // Asking for help or version does no work: a malformed `--context` must not
  // suppress the very text that explains how to spell it.
  if (parsed.contextStops?.length && !parsed.showHelp && !parsed.showVersion) {
    const resolved = parseContextStopAssignments(parsed.contextStops, preferences.modelAliases);
    if ('error' in resolved) {
      console.error(pc.red(`\nError: ${resolved.error}\n`));
      return 1;
    }
    contextAssignments = resolved.assignments;
    if (!parsed.contextSave) setSessionContextStops(sessionStopsFrom(contextAssignments));
  }

  if (!parsed.showVersion && !checked && !(gatewayRules && parsed.dryRun)) {
    refreshModelsDevCacheAsync();
  }

  if (parsed.command === 'root') {
    if (parsed.showVersion) {
      console.log(VERSION);
    } else {
      printHelp(rootHelpText());
    }
    return 0;
  }

  if (parsed.command === 'server') {
    if (parsed.showVersion) {
      console.log(VERSION);
      return 0;
    }
    if (parsed.showHelp) {
      printHelp(serverHelpText());
      return 0;
    }
    const checkedEndpoint = gatewayRules && parsed.bridgeMode === 'endpoint';
    const bridgeMode = checkedEndpoint ? 'endpoint' : launchBridgeMode('server', parsed, gatewayRules);
    if (bridgeMode === undefined) return 1;
    return runServerCommand({
      httpProxy: bridgeMode === 'proxy',
      ...(gatewayRules ? { webFetch: gatewayRules } : {}),
      ...(checkedEndpoint && parsed.saveBridgeMode ? { saveEndpointMode: true } : {}),
      ...serverRunOptions(parsed),
      wsDiagnostics: parsed.serverWsDiagnostics,
      port: parsed.serverPort,
      noDiscovery: parsed.serverNoDiscovery,
    });
  }

  if (parsed.command === 'models') {
    if (parsed.showVersion) {
      console.log(VERSION);
      return 0;
    }
    if (parsed.showHelp) {
      printHelp(modelsHelpText());
      return 0;
    }
    return runModelsCommand({
      list: parsed.favoritesList,
      alias: parsed.favoritesAlias,
      unalias: parsed.favoritesUnalias,
      daybreak: parsed.favoritesDaybreak,
      json: parsed.favoritesJson,
      contextAssignments,
      saveContext: parsed.contextSave,
    });
  }

  if (parsed.command === 'providers') {
    if (parsed.showVersion) {
      console.log(VERSION);
      return 0;
    }
    if (parsed.showHelp) {
      // `providers auth --help` documents the sign-in flags, which the overview does not.
      printHelp(parsed.claudeArgs[0] === 'auth' ? providerAuthHelpText() : providersHelpText());
      return 0;
    }
    if (parsed.trace) {
      process.env.CLODEX_TRACE = '1';
    }
    return runProvidersCommand(parsed.claudeArgs);
  }

  if (parsed.command === 'patch') {
    if (parsed.showVersion) {
      console.log(VERSION);
      return 0;
    }
    if (parsed.showHelp) {
      printHelp(patchHelpText());
      return 0;
    }
    return runPatchCommand({
      restore: parsed.patchRestore,
      trace: parsed.trace,
      localPatches: parsed.patchLocalPatches,
    });
  }

  if (parsed.command === 'install-vscode-launcher') {
    if (parsed.showVersion) {
      console.log(VERSION);
      return 0;
    }
    if (parsed.showHelp) {
      printHelp(installVscodeLauncherHelpText());
      return 0;
    }
    return runInstallVscodeLauncherCommand();
  }

  if (parsed.showVersion) {
    console.log(VERSION);
    return 0;
  }
  if (parsed.showHelp) {
    printHelp(claudeHelpText());
    return 0;
  }

  // After the short-circuits, so `--help` is not preceded by a stop report, and a
  // bad target cannot suppress help. A launch-scoped stop still gets the same cost
  // accounting the `models` form gives, so reaching the higher-rate band is never
  // silent.
  if (contextAssignments.length > 0) {
    let registry = checked?.registry;
    if (gatewayRules && parsed.dryRun) {
      try {
        registry = loadRegistryStrict();
      } catch {
        console.error(pc.red('Cannot preview context settings. Check providers.json and its permissions.'));
        return 1;
      }
    }
    const code = applyContextStopAssignments(
      contextAssignments,
      false,
      STDERR_CONTEXT_REPORTER,
      'Save it with clodex models --context <model=stop> --save.',
      registry,
    );
    if (code !== 0) return code;
  }

  return runClaudeCommand(parsed, checked, gatewayRules);
}

function isCliEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isCliEntryPoint()) {
  const exitOptions = { trace: Boolean(parseArgs(process.argv.slice(2)).trace) };
  main().then((exitCode) => exitAfterDrain(exitCode, exitOptions), (err: unknown) => {
    const cancelled = err === Symbol.for('clack:cancel');
    if (!cancelled) console.error(pc.red('\nUnexpected error:'), err);
    exitAfterDrain(cancelled ? 0 : 1, exitOptions);
  });
}
