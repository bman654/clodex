// clodex's Claude Code mod: routes an agent to a clodex model by the `[model: <alias>]` tag on the
// first non-blank line of its prompt, and refuses, with a reason the model can relay, whatever it
// cannot route. It holds no state of its own: every hook re-reads the launcher's environment, the
// roll call the clodex mods in this process keep in it, and the bridge file the gateway serving this
// session published.
//
// Loader rules: a helper that receives `$` must be a top-level function of this file or an import
// from the mod's own files, and the second file is imported by its `.ts` name.

import type { EngineInterface, Register } from 'claude-code';
import {
  AGENT_NOT_STARTED,
  allowManagedModsOnlyOf,
  BRIDGE_CONTRACT,
  deliveredMessage,
  isClaudeName,
  judgeBridge,
  limitsModsToManaged,
  malformedTagText,
  parseTag,
  passesWithoutRoute,
  quote,
  readModSwitch,
  resolverMeaning,
  resumeDropsModel,
  routeKey,
  routeLookupKey,
  writeTag,
  type BridgeRead,
  type BridgeRouteEntry,
  type ResolverMeaning,
} from './tag.ts';

/**
 * This build's id, a hash of the mod's files. The build stamps it here and into the plugin name; the
 * launcher sets the same.
 */
const OWN_ID = '__CLODEX_MOD_ID__';

type Route = BridgeRouteEntry;
type ServedRoute = Extract<Route, { window: number }>;
type Bridge = BridgeRead;

const isServed = (route: Route): route is ServedRoute => !('unavailable' in route);

type ModState =
  | { kind: 'inert' }
  | { kind: 'unbridged'; why: string }
  | { kind: 'ok'; bridge: Bridge };

/**
 * This build's part in the session: the launcher named it; or it is unnamed and the named build has
 * not shown itself in the roll call, so this build only refuses (§roll call); or it stays out.
 */
type Standing = 'named' | 'orphaned' | 'inert';

type Engine = EngineInterface;

const NOT_CONNECTED = 'this session is not connected to clodex';
const NOT_RUNNING = 'the clodex gateway for this session is not running';
const OTHER_GATEWAY = 'this session is not connected to the clodex gateway';
const UPGRADED = 'clodex was upgraded; restart this session';
/**
 * A process whose environment names a clodex build that has not shown itself here. The one known
 * way to get there: a warm `claude --bg` process keeps the environment of an earlier launch (one
 * from before a clodex upgrade) while the launch that claims it loads this mod. Claude Code gives the
 * same command for a background process that is out of date.
 */
const STALE_BACKGROUND = 'this session\'s Claude Code process did not come from the clodex launch that '
  + 'loaded this mod (a background process started before clodex was upgraded keeps its old '
  + 'settings); run `claude daemon stop --any` (it ends running background sessions) and start the '
  + 'session again';
/**
 * A process whose environment names no clodex build at all, while this mod is loaded. Two known
 * ways: an agent-team teammate Claude Code opens in its own terminal pane (measured with tmux on
 * 2.1.341) gets the lead's plugin folders and model but none of the clodex variables, and a warm
 * `claude --bg` process started without the mod (no clodex launcher, or one from before the mod) is
 * claimed by a launch that loads it. The restart only helps the second, so the text names both.
 */
const NOT_FROM_LAUNCH = 'this session\'s Claude Code process is missing the settings of the clodex '
  + 'launch that loaded this mod. A teammate in its own terminal pane gets only part of its lead\'s '
  + 'settings, so clodex cannot route a model it names for an agent; set `teammateMode` to '
  + '`in-process` in the lead\'s settings and restart the lead so teammates can. A background session '
  + 'keeps the settings it started with; for '
  + 'one, run `claude daemon stop --any` (it ends running background sessions) and start it again '
  + 'through clodex';

/**
 * A build running where managed settings let Claude Code run only managed mods
 * (`allowManagedModsOnly`), in a session whose environment names another build. Under that policy
 * a build whose hooks run is a managed one, and Claude Code leaves every other copy's hooks out, so
 * the named build shows itself only if managed settings enable it too. Two known ways here, which
 * this build cannot tell apart (a build id says nothing about which is newer): the managed copy is
 * older than the clodex that launched the session, so an administrator has to install the named
 * build; or a warm background process kept the environment of a launch from before a clodex
 * upgrade, so the restart fixes it. The text gives both.
 */
function managedStaleText(named: string): string {
  return 'Claude Code here runs only the mods your organization\'s managed settings enable '
    + `(allowManagedModsOnly), which is clodex's mod build ${OWN_ID}, but this session's Claude Code `
    + `process names build ${named}. If the session runs in a background process started before `
    + 'clodex was upgraded, run `claude daemon stop --any` (it ends running background sessions) and '
    + `start it again; otherwise ask your administrator to install build ${named} (a \`clodex claude\` `
    + 'launch names the folder to copy)';
}

/** The Agent tool's `model` enum. Any other value fails its schema check. */
const AGENT_MODEL_ENUM: ReadonlySet<string> = new Set(['sonnet', 'opus', 'haiku', 'fable']);

// ── Texts ──────────────────────────────────────────────────────────────

function denyText(target: string, reason: string, valid: readonly string[] = []): string {
  const list = valid.length > 0 ? ` Valid models: ${valid.map(quote).join(', ')}` : '';
  return `clodex could not route this agent to '${quote(target)}': ${reason}. ${AGENT_NOT_STARTED}${list}`;
}

/** The Agent tool's `model` value for a Claude name, when it has one: its family word. */
function agentModelFor(key: string): string | undefined {
  const lower = routeKey(key).toLowerCase();
  if (AGENT_MODEL_ENUM.has(lower)) return lower;
  // A stock id names its family as one dash-separated word: claude-opus-5-5, claude-3-5-sonnet-….
  const words = lower.split('-');
  return words[0] === 'claude' ? [...AGENT_MODEL_ENUM].find(family => words.includes(family)) : undefined;
}

function claudeModelText(key: string): string {
  const family = agentModelFor(key);
  const values = [...AGENT_MODEL_ENUM].map(value => `'${value}'`).join(', ');
  const instead = family !== undefined
    ? `remove the tag and set the Agent tool's \`model\` parameter to '${family}' (it accepts only ${values})`
    : `remove the tag; the Agent tool's \`model\` parameter accepts only ${values}, or leave it unset for `
      + 'the default model';
  return denyText(key, `'${quote(key)}' is a Claude model, not a clodex model; ${instead}`);
}

/** The variable that pins every agent's model, as Claude Code names it. */
const FORCE_ENV = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE';

/** What a refusal is about: a new agent's tag, or the model a resumed agent was started on. */
type Act = 'start' | 'resume';

const AGENT_NOT_RESUMED = 'The agent was NOT resumed. Do not retry it on a different model; tell the user.';

/** A refused resume: the agent exists, keeps its model, and gets no turn. */
function resumeDenyText(model: string, reason: string): string {
  return `clodex did not resume this agent on '${quote(model)}': ${reason}. ${AGENT_NOT_RESUMED}`;
}

/** Why an agent on `key` cannot be resumed (`resumeDropsModel`). */
const CLAUDE_NAMED_RESUME = 'Claude Code can drop a resumed agent\'s model when its name contains a Claude '
  + 'model name, and resume it on its parent\'s model without saying so; start a new agent on it instead';

const refuseFor = (act: Act, key: string, reason: string): string =>
  act === 'start' ? denyText(key, reason) : resumeDenyText(key, reason);

function forcedModelText(act: Act, key: string, forced: string | undefined): string {
  const runsOn = forced === undefined ? 'its parent\'s model' : `'${quote(forced)}'`;
  return act === 'start'
    ? denyText(key, `${FORCE_ENV} is on in this session, so Claude Code starts every agent on ${runsOn} `
      + 'whatever its tag says, and clodex routes only a tag that is exactly CLAUDE_CODE_SUBAGENT_MODEL; '
      + `unset ${FORCE_ENV} to choose a model per agent`)
    : resumeDenyText(key, `${FORCE_ENV} is on in this session, so Claude Code resumes every agent on `
      + `${runsOn} whatever model it was started on, and clodex resumes an agent only when that is exactly `
      + `CLAUDE_CODE_SUBAGENT_MODEL; unset ${FORCE_ENV}, or start a new agent`);
}

/** The variable that starts every agent inside a Workflow run on one model, as Claude Code names it. */
const WORKFLOW_ENV = 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL';

function workflowModelText(act: Act, key: string, model: string, inWorkflow: boolean): string {
  if (act === 'resume') {
    return resumeDenyText(key, `${WORKFLOW_ENV} is set in this session, so Claude Code resumes an agent that `
      + `was started inside a Workflow run on '${quote(model)}' whatever model it was started on, and clodex `
      + 'cannot tell where a resumed agent was started, so it resumes an agent only on exactly that value; '
      + `unset ${WORKFLOW_ENV}, or start a new agent`);
  }
  const where = inWorkflow
    ? 'starts every Workflow agent'
    : 'starts every agent inside a Workflow run, and clodex cannot tell whether an agent started by another '
      + 'agent is inside one, so it starts this one';
  return denyText(key, `${WORKFLOW_ENV} is set in this session, so Claude Code ${where} on '${quote(model)}' `
    + `whatever its tag says, and clodex routes only a tag that is exactly that value; start it from the main `
    + `conversation, or unset ${WORKFLOW_ENV}`);
}

/** How a refusal names each settings source `$.settings.read` takes; the merged read has none. */
const SOURCE_NAMES: Readonly<Record<string, string>> = {
  merged: 'this session\'s',
  user: 'the user',
  project: 'the project',
  local: 'the local project',
  flag: 'the --settings',
  policy: 'the managed (policy)',
};

function availableModelsText(act: Act, key: string, source: string): string {
  return refuseFor(act, key, `'${quote(key)}' is not listed, spelled exactly so, in ${SOURCE_NAMES[source]} `
    + `availableModels setting, so Claude Code could ${act} the agent on another model; add '${quote(key)}' `
    + 'to availableModels');
}

function modelOverridesText(act: Act, key: string, source: string): string {
  return refuseFor(act, key, `${SOURCE_NAMES[source]} settings set modelOverrides, which can make Claude Code `
    + `${act} the agent on another model, so clodex routes no agent while it is set; remove modelOverrides`);
}

function deniedModelsText(act: Act, key: string, source: string): string {
  return refuseFor(act, key, `${SOURCE_NAMES[source]} settings set deniedModels, which can make Claude Code `
    + `${act} the agent on another model, so clodex routes no agent while it is set; remove deniedModels`);
}

function unreadableSettingsText(act: Act, key: string): string {
  return refuseFor(act, key, 'clodex could not read this session\'s settings to check availableModels, '
    + `deniedModels and modelOverrides, any of which can make Claude Code ${act} the agent on another model; `
    + 'restart the session, or check that the settings files are readable');
}

/** Why Claude Code would not run an agent on the clodex route a tag names `key` (`resolverMeaning`). */
function resolverMeaningText(key: string, meaning: ResolverMeaning, others: readonly string[]): string {
  const reads = meaning === 'parent'
    ? 'as "run on the parent\'s model"'
    : meaning === 'claude-alias'
      ? 'as its own name for a Claude model'
      : 'as a retired Claude Opus id, and runs the current Claude Opus instead';
  const instead = others.length > 0
    ? `tag the same model as ${others.map(other => `'${quote(other)}'`).join(' or ')}`
    : 'give that model a clodex alias with `clodex models --alias` and tag the alias';
  return denyText(key, `Claude Code reads '${quote(key)}' ${reads}, so the agent would not run on the clodex `
    + `model of that name; ${instead}`);
}

const RESUME_TEXT = `a resumed agent keeps its model; start a new agent with the tag instead. ${AGENT_NOT_RESUMED}`;
const MOD_FAILED_TEXT = `clodex could not route this agent: the clodex mod failed. ${AGENT_NOT_STARTED}`;

/** What the session's own settings change about the models agents run on, for the description. */
interface Overrides {
  forced: Forced | undefined;
  /** `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`, while Claude Code honours it. */
  workflowModel: string | undefined;
  lists: ModelLists;
}

function describeText(bridge: Bridge, overrides: Overrides): string | undefined {
  const { forced, workflowModel, lists } = overrides;
  if (forced !== undefined) {
    const runsOn = forced.model === undefined
      ? 'its parent\'s model, so clodex cannot run agents on other models and refuses every '
        + '`[model: <alias>]` tag'
      : `'${quote(forced.model)}', so clodex refuses a \`[model: <alias>]\` tag for any other model`;
    return `\n\n${FORCE_ENV} is on in this session: every agent runs on ${runsOn}, and a Workflow `
      + '`agent()` ignores `model`.'
      + `\nclodex-mod/${BRIDGE_CONTRACT}`;
  }
  const keys = advertised(bridge).filter(key => listsRefusal(lists, key) === undefined);
  if (keys.length === 0) return undefined;
  const workflowNote = workflowModel === undefined
    ? ' In a Workflow script pass `{ model: \'<alias>\' }` to `agent()` instead.'
    : ` ${WORKFLOW_ENV} is set in this session: Workflow agents, and agents that other agents start, run `
      + `on '${quote(workflowModel)}', so a tag for another model there is refused, and a Workflow \`agent()\` `
      + 'ignores `model`.';
  return '\n\nAdditional models (served through clodex):\n'
    + keys.map(key => `- ${key} = ${bridge.routes.get(key)?.label ?? key}`).join('\n')
    + '\nTo run an agent on one of these, leave `model` unset and make the FIRST line of `prompt` '
    + `exactly \`[model: <alias>]\`.${workflowNote} `
    + 'If clodex cannot route it the agent is not started; do not substitute another model.'
    + `\nclodex-mod/${BRIDGE_CONTRACT}`;
}

// ── State ──────────────────────────────────────────────────────────────

/**
 * Whether the gateway that wrote the bridge is still running. Only `kill -0` reporting that no such
 * process exists counts as dead; a live process exits 0, and one owned by another user fails with
 * "Operation not permitted" and is alive too. Where the probe cannot run at all the bridge counts,
 * and a dead gateway then shows as a connection error instead. That is every Windows session:
 * Claude Code runs `/bin/kill` through cmd.exe there, which does not fail to start but exits 1 with
 * "The system cannot find the path specified." Reading that as "dead" refused every tag on Windows.
 */
async function gatewayAlive($: Engine, pid: number): Promise<boolean> {
  try {
    const result = await $.process.run(['/bin/kill', '-0', String(pid)], { timeoutMs: 5000 });
    return result.exitCode === 0 || !/no such process|ESRCH/i.test(result.stderr);
  } catch {
    return true;
  }
}

// ── Roll call ──────────────────────────────────────────────────────────
//
// The launcher names the build that acts (`CLODEX_MOD_ID`), so two clodex builds loaded in one
// session never both route: the named one acts and any other stays out of the way, in either load
// order. A warm `claude --bg` process keeps the environment of the launch that started it, while the
// launch that claims it brings its own plugin folders, so the environment can name a build that is
// not loaded at all.
//
// Claude Code does not tell a mod which other mods are loaded, and a mod loaded after the session
// started runs its hooks before its own late `session.start`, which nothing waits for. So no build
// can ever know that the named one is absent rather than not yet seen, and an unnamed build never
// routes: while the named build has not shown itself it refuses a tag with the restart command (and,
// where managed settings allow only managed mods, the administrator's remedy too), and once it has,
// it stays out. Every build adds `<id>@<contract>` to `CLODEX_MOD_LOADED` on entry to
// every hook, before it judges anything, so the named build shows itself at its first hook, whatever
// fires first. One build routes, or none does and tags are refused; never two, and never a tag let
// through untouched. Launchers remove an inherited roll call with the rest of the mod's variables.

const ROLL_CALL_SEPARATOR = ' ';

/**
 * Ids in the roll call. Each entry is `<id>@<label>`: builds before the id stopped hashing the
 * clodex version wrote the version there and skip an entry without an `@`, so every build writes one.
 */
function rollCallIds(text: string | undefined): string[] {
  return (text ?? '').split(ROLL_CALL_SEPARATOR).flatMap(entry => {
    const at = entry.indexOf('@');
    return at > 0 ? [entry.slice(0, at)] : [];
  });
}

/**
 * Add this build to the roll call, once. Runs on entry to every hook. Best effort: a build that
 * cannot answer leaves the others refusing tags, never routing.
 */
async function answerRollCall($: Engine): Promise<void> {
  try {
    const current = await $.env.get('CLODEX_MOD_LOADED');
    if (rollCallIds(current).includes(OWN_ID)) return;
    const own = `${OWN_ID}@${BRIDGE_CONTRACT}`;
    await $.env.set('CLODEX_MOD_LOADED', current ? `${current}${ROLL_CALL_SEPARATOR}${own}` : own);
  } catch {
    // the others go on refusing
  }
}

async function standing($: Engine): Promise<Standing> {
  // The launcher's switch: a mod loaded some other way stays out of a session that turned it off.
  if (readModSwitch(await $.env.get('CLODEX_CLAUDE_MOD')) === 'off') return 'inert';
  const named = await $.env.get('CLODEX_MOD_ID');
  if (named === OWN_ID) return 'named';
  if (named !== undefined && rollCallIds(await $.env.get('CLODEX_MOD_LOADED')).includes(named)) return 'inert';
  return 'orphaned';
}

/** Whether Claude Code's policy settings let only managed mods run. A read that fails counts as no. */
async function onlyManagedMods($: Engine): Promise<boolean> {
  try {
    return limitsModsToManaged(allowManagedModsOnlyOf(await $.settings.read({ source: 'policy' })));
  } catch {
    return false;
  }
}

async function readState($: Engine): Promise<ModState> {
  const own = await standing($);
  if (own === 'inert') return { kind: 'inert' };
  // An unnamed build only ever refuses: it cannot know that the named build is not loaded.
  if (own === 'orphaned') {
    const named = await $.env.get('CLODEX_MOD_ID');
    if (!named) return { kind: 'unbridged', why: NOT_FROM_LAUNCH };
    return { kind: 'unbridged', why: await onlyManagedMods($) ? managedStaleText(named) : STALE_BACKGROUND };
  }
  const path = await $.env.get('CLODEX_MOD_DATA');
  if (!path) return { kind: 'unbridged', why: NOT_CONNECTED };
  let text: string;
  try {
    text = await $.fs.read(path);
  } catch {
    return { kind: 'unbridged', why: NOT_RUNNING };
  }
  const read = judgeBridge(text, {
    proxy: (await $.env.get('HTTPS_PROXY')) ?? (await $.env.get('https_proxy')),
    endpoint: await $.env.get('ANTHROPIC_BASE_URL'),
  });
  if (read.kind === 'contract') return { kind: 'unbridged', why: UPGRADED };
  if (read.kind === 'invalid') return { kind: 'unbridged', why: NOT_RUNNING };
  if (read.kind === 'other-gateway') return { kind: 'unbridged', why: OTHER_GATEWAY };
  const { bridge } = read;
  if (!(await gatewayAlive($, bridge.pid))) return { kind: 'unbridged', why: NOT_RUNNING };
  return { kind: 'ok', bridge };
}

/** The route a gateway would serve `id` on: its key looked up exactly as that gateway looks it up. */
const lookupRoute = (bridge: Bridge, id: string): Route | undefined =>
  bridge.routes.get(routeLookupKey(id, bridge.lookup));

/** Whether two ids are served by the same route of this gateway. */
function sameRoute(bridge: Bridge, a: string, b: string): boolean {
  const left = lookupRoute(bridge, a);
  const right = lookupRoute(bridge, b);
  return left !== undefined && right !== undefined && isServed(left) && isServed(right)
    && left.identity === right.identity;
}

/** Keys a tag can route by: served, and not a string Claude Code's resolver reads as its own. */
const taggable = (bridge: Bridge): Array<[string, ServedRoute]> =>
  [...bridge.routes].flatMap(([key, route]): Array<[string, ServedRoute]> => (
    isServed(route) && resolverMeaning(key) === undefined ? [[key, route]] : []));
const advertised = (bridge: Bridge): string[] =>
  taggable(bridge).filter(([, route]) => route.advertise).map(([key]) => key);
/**
 * The models a refusal suggests: the advertised ones, as the Agent description lists them. A
 * gateway that advertises nothing still serves its keys, so then all of them.
 */
const servable = (bridge: Bridge): string[] => {
  const shown = advertised(bridge);
  return shown.length > 0 ? shown : taggable(bridge).map(([key]) => key);
};
const isClodexId = (id: string): boolean => routeKey(id).startsWith('clodex:');

// ── Decisions ──────────────────────────────────────────────────────────

/**
 * Whether an untagged spawn's model must be refused, and why. With no bridge only clodex's own
 * namespace is refused: anything else goes to the session's endpoint as it would without clodex.
 * With a bridge, exactly what that gateway refuses.
 */
function modelRefusal(state: ModState, model: string | undefined): string | undefined {
  if (!model || state.kind === 'inert') return undefined;
  // Claude Code's own word: Claude Code resolves it itself, whatever a gateway calls by that name.
  if (resolverMeaning(model) !== undefined) return undefined;
  if (state.kind === 'unbridged') return isClodexId(model) ? denyText(model, state.why) : undefined;
  const route = lookupRoute(state.bridge, model);
  if (route) return isServed(route) ? undefined : denyText(model, route.unavailable, servable(state.bridge));
  if (passesWithoutRoute(state.bridge.mode, routeLookupKey(model, state.bridge.lookup))) return undefined;
  return denyText(model, 'clodex does not serve it (the alias may have been removed)', servable(state.bridge));
}

/**
 * Whether an Agent-tool `model` is clodex's to answer. A session created under `clodex patch` keeps
 * its frozen tool definition with clodex aliases in the enum, so its model still sends them.
 */
function isClodexModelArgument(state: ModState, model: unknown): model is string {
  if (typeof model !== 'string' || model === '' || AGENT_MODEL_ENUM.has(model)) return false;
  // A tag naming it would be refused, and left alone the schema check refuses or serves it as Claude Code's.
  if (resolverMeaning(model) !== undefined) return false;
  if (state.kind === 'ok' && lookupRoute(state.bridge, model) !== undefined) return true;
  return !isClaudeName(model);
}

/** In the header bar. Not a literal at the call: 2.1.324's toast options have no `place`. */
const WINDOW_TOAST = { place: 'bar', key: 'clodex-window', timeoutMs: 4000 } as const;

const thousands = (tokens: number): string => `${Math.round(tokens / 1000)}k`;

/**
 * Subagents compact at the session's window, not their own. Say so while it happens, when the
 * session's compaction point (its window less Claude Code's 33k reserve) lies past the routed
 * model's own window with default settings. The notice states only the window the agent gets: when
 * it compacts also depends on Claude Code's auto-compact settings and on clodex's context guard,
 * which the mod cannot see. A notice never changes routing.
 */
async function noticeSessionWindow($: Engine, key: string, route: ServedRoute): Promise<void> {
  try {
    const current = Number(await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS'));
    // Only when the session's compaction point lies past the model's own window.
    if (!(current - 33_000 > route.window)) return;
    $.ui.toast(
      `clodex: Claude Code gives ${key} agents this session's ${thousands(current)} window, not `
        + `${key}'s own ${thousands(route.window)}`,
      WINDOW_TOAST,
    );
  } catch {
    // a notice must never change routing
  }
}

/** In the header bar, beside the window notice. */
const RESUME_TOAST = { place: 'bar', key: 'clodex-resume', timeoutMs: 6000 } as const;

/**
 * A new agent on a Claude-named route runs on it, but clodex refuses to resume it
 * (`resumeDropsModel`): Claude Code drops many such saved models on resume, and clodex refuses the
 * whole shape rather than track which ones. The hook's rewrite carries no text for the model, so
 * only the user is told, in a toast.
 */
function noticeNoResume($: Engine, key: string): void {
  if (!resumeDropsModel(key)) return;
  try {
    $.ui.toast(`clodex: this ${key} agent cannot be resumed (Claude Code can resume such a model on its `
      + 'parent\'s model, so clodex refuses it); start a new agent instead', RESUME_TOAST);
  } catch {
    // a notice must never change routing
  }
}

/**
 * Point the session's window at `model`'s, or the bridge's base window. Only while the value is
 * clodex's: the launcher seeds the window and `CLODEX_MOD_SEED` together, so a value a caller set
 * no longer equals the seed and is left alone.
 */
async function applyWindow($: Engine, model: string | undefined): Promise<void> {
  const state = await readState($);
  if (state.kind !== 'ok') return;
  if ((await $.env.get('CLODEX_MOD_SEED')) !== (await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS'))) return;
  const route = model ? lookupRoute(state.bridge, model) : undefined;
  const window = String(route && isServed(route) ? route.window : state.bridge.baseWindow);
  await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', window);
  await $.env.set('CLODEX_MOD_SEED', window);
}

/** What a hook does with the event: pass it on unchanged, pass it on rewritten, or refuse it. */
type Decision<Rewrite> =
  | { kind: 'pass' }
  | { kind: 'rewrite'; rewrite: Rewrite }
  | { kind: 'deny'; text: string };

const PASS = { kind: 'pass' } as const;
const deny = (text: string) => ({ kind: 'deny', text }) as const;

/** An Agent tool call whose `model` is clodex's: drop `model` and tag the prompt instead. */
async function decideAgentCall($: Engine, model: unknown, prompt: unknown): Promise<Decision<{ prompt: string }>> {
  const state = await readState($);
  if (state.kind === 'inert' || !isClodexModelArgument(state, model)) return PASS;
  const key = routeKey(model);
  const text = typeof prompt === 'string' ? prompt : '';
  const parsed = parseTag(text);
  const tagged = parsed.kind === 'tag' && parsed.key === key ? text : writeTag(key, text);
  if (tagged === undefined) {
    return deny(denyText(model, 'it cannot be written as a routing tag', state.kind === 'ok' ? servable(state.bridge) : []));
  }
  return { kind: 'rewrite', rewrite: { prompt: tagged } };
}

interface SpawnFacts {
  prompt: string;
  model: string | undefined;
  fork: boolean;
  resume: boolean;
  /** A Workflow `agent()` spawn: Claude Code's event carries `workflow`. */
  workflow: boolean;
  /** Started by another agent (`parentAgentId`), which may be inside a Workflow run. */
  nested: boolean;
}

/** The model Claude Code starts every agent on while it forces one; `model` unset means the parent's. */
interface Forced {
  /** `CLAUDE_CODE_SUBAGENT_MODEL` exactly as set, when Claude Code reads it as a model. */
  model: string | undefined;
}

/** Claude Code's boolean reading of an environment value. */
const isTruthy = (value: string | undefined): boolean =>
  value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());

/**
 * What Claude Code does while `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is on (2.1.324 – 2.1.340): every
 * agent's own model (the Agent tool's `model`, a definition's, the one a hook sets, a Workflow
 * `agent()`'s) is dropped, and the agent runs on `CLAUDE_CODE_SUBAGENT_MODEL`, read as set (`Yue()`:
 * any value but empty or `inherit`), or else its parent's model. Model mix writes both variables.
 */
async function forcedModel($: Engine): Promise<Forced | undefined> {
  if (!isTruthy(await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL_FORCE'))) return undefined;
  const configured = await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL');
  return { model: configured && configured !== 'inherit' ? configured : undefined };
}

/**
 * `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` as Claude Code reads it (2.1.323 – 2.1.340, `cEt()` in
 * 2.1.335): unset, empty or `inherit` (any case) is none. Inside a Workflow run it replaces every
 * agent's own model, the one a hook sets included, after the hooks have run; a Workflow `agent()`'s
 * `{ model }` is cleared before them. It does not reach the main conversation's own agents. Under the
 * force switch Claude Code honours it only when managed policy sets the same value, so then a tag
 * must be exactly both variables.
 */
async function workflowSubagentModel($: Engine): Promise<string | undefined> {
  // The loader takes only a literal name here (it lists every variable a module reads).
  const value = await $.env.get('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL');
  return !value || value.toLowerCase() === 'inherit' ? undefined : value;
}

/**
 * The settings that make Claude Code start an agent on another model than the one this hook sets,
 * from every source `$.settings.read` takes: the merged settings (plugin settings included) and each
 * file source, managed policy included (`AUt("policy")`, 2.1.323 – 2.1.335). Claude Code's own check
 * (`pr()` in 2.1.335) refuses a model `deniedModels` matches, or one `availableModels` does not
 * admit, and the subagent resolver then picks another model. `modelOverrides` reaches the same check
 * for a new agent: `pr()` refuses a model the account is not entitled to (`EJ()`), and `D0()` counts
 * any model that `modelOverrides` maps a non-entitled Claude model to, so `{"claude-x": "sol"}` can
 * move a `sol` agent. A resume also reverse-maps the saved model through it before deciding whether
 * to drop it (`S1()` → `wt()` → `ad()`), so `{"claude-sonnet-4-5": "sol"}` drops a saved `sol`.
 * The mod cannot read the account's entitlements, so any `modelOverrides` refuses every clodex agent.
 */
type ModelLists =
  | { kind: 'unreadable' }
  | {
    kind: 'read';
    /** Each `availableModels` that is set, with the source that sets it. */
    allowlists: ReadonlyArray<{ source: string; value: unknown }>;
    /** The first source with a `deniedModels` that is set and not an empty list. */
    deniedBy: string | undefined;
    /** The first source with a `modelOverrides` that is set and not an empty object. */
    overriddenBy: string | undefined;
  };

const SETTINGS_SOURCES = ['merged', 'user', 'project', 'local', 'flag', 'policy'] as const;

const ownValue = (layer: object, key: string): unknown =>
  Object.hasOwn(layer, key) ? (layer as Record<string, unknown>)[key] : undefined;

/** Every source's model lists, or `unreadable` when any read fails or answers no settings object. */
async function modelLists($: Engine): Promise<ModelLists> {
  let layers: unknown[];
  try {
    layers = await Promise.all(SETTINGS_SOURCES.map(source =>
      source === 'merged' ? $.settings.read() : $.settings.read({ source })));
  } catch {
    return { kind: 'unreadable' };
  }
  const allowlists: Array<{ source: string; value: unknown }> = [];
  let deniedBy: string | undefined;
  let overriddenBy: string | undefined;
  for (const [index, layer] of layers.entries()) {
    if (typeof layer !== 'object' || layer === null || Array.isArray(layer)) return { kind: 'unreadable' };
    const source = SETTINGS_SOURCES[index]!;
    const allowed = ownValue(layer, 'availableModels');
    if (allowed !== undefined) allowlists.push({ source, value: allowed });
    const denied = ownValue(layer, 'deniedModels');
    if (deniedBy === undefined && denied !== undefined && !(Array.isArray(denied) && denied.length === 0)) {
      deniedBy = source;
    }
    const overrides = ownValue(layer, 'modelOverrides');
    if (overriddenBy === undefined && overrides !== undefined && !isEmptyObject(overrides)) overriddenBy = source;
  }
  return { kind: 'read', allowlists, deniedBy, overriddenBy };
}

const isEmptyObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;

/**
 * Why the session's settings refuse `key`, by literal rules rather than a copy of Claude Code's
 * matching: settings that cannot be read, any `deniedModels`, any `modelOverrides`, and every
 * `availableModels` that does not hold exactly `key` refuse it.
 */
function listsRefusal(lists: ModelLists, key: string, act: Act = 'start'): string | undefined {
  if (lists.kind === 'unreadable') return unreadableSettingsText(act, key);
  if (lists.deniedBy !== undefined) return deniedModelsText(act, key, lists.deniedBy);
  if (lists.overriddenBy !== undefined) return modelOverridesText(act, key, lists.overriddenBy);
  const unlisted = lists.allowlists.find(({ value }) => !Array.isArray(value) || !value.includes(key));
  return unlisted === undefined ? undefined : availableModelsText(act, key, unlisted.source);
}

/**
 * Why Claude Code could run an agent on another model than `key` after this hook has passed it, or
 * undefined when it cannot: a new agent routed to `key`, or a resumed one started on `key`. Every
 * setting that can was enumerated from the subagent resolver (`hQn()` in 2.1.335): the force switch,
 * the Workflow model, and the settings `pr()` checks. A resume hands the resolver the saved model
 * only when it did not drop it first (`resumeDropsModel`); then the agent runs on its parent's. The
 * rules are literal, never a prediction of Claude Code's matching: an agent routes past a forcing
 * variable only when `key` is exactly that variable's value.
 *
 * A resume is held to the Workflow model whenever it is set, because a resume event does not say
 * whether the agent was started inside a Workflow run. That is stricter than 2.1.335 needs: its
 * resume passes the resolver no Workflow run (`JW()`'s `inWorkflowRun` is false for `run: "resume"`),
 * so the variable does not reach a resume there. Kept, so that a release that applies it fails closed.
 */
async function runsElsewhere($: Engine, key: string, spawn: SpawnFacts): Promise<string | undefined> {
  const act: Act = spawn.resume ? 'resume' : 'start';
  if (spawn.resume && resumeDropsModel(key)) return resumeDenyText(key, CLAUDE_NAMED_RESUME);
  const forced = await forcedModel($);
  if (forced !== undefined && forced.model !== key) return forcedModelText(act, key, forced.model);
  const workflowModel = await workflowSubagentModel($);
  if (workflowModel !== undefined && (spawn.resume || spawn.workflow || spawn.nested) && workflowModel !== key) {
    return workflowModelText(act, key, workflowModel, spawn.workflow);
  }
  return listsRefusal(await modelLists($), key, act);
}

async function decideSpawn($: Engine, spawn: SpawnFacts): Promise<Decision<{ prompt: string; model: string }>> {
  const state = await readState($);
  if (state.kind === 'inert') return PASS;
  // A resumed agent's message can arrive as Claude Code delivers it (another agent's SendMessage
  // comes wrapped as an agent message): its tag is on the first line of the message it carries.
  const parsed = parseTag(spawn.resume ? deliveredMessage(spawn.prompt) ?? spawn.prompt : spawn.prompt);
  if (parsed.kind === 'malformed') return deny(malformedTagText(parsed.key));
  if (spawn.resume) {
    // A resumed agent keeps the model it was started with; a hook can only refuse.
    if (parsed.kind === 'tag') {
      if (state.kind !== 'ok' || spawn.model === undefined || !sameRoute(state.bridge, parsed.key, spawn.model)) {
        return deny(RESUME_TEXT);
      }
    }
  } else if (parsed.kind === 'tag') {
    const key = parsed.key;
    if (spawn.fork) {
      return deny(denyText(key, 'a fork always runs on its parent\'s model; start a normal agent to choose a model'));
    }
    if (state.kind === 'unbridged') return deny(denyText(key, state.why));
    const valid = servable(state.bridge);
    if (parseTag(parsed.rest).kind !== 'none') return deny(denyText(key, 'the prompt has two model tags; keep one', valid));
    const route = lookupRoute(state.bridge, key);
    if (!route) {
      return deny(isClaudeName(key) ? claudeModelText(key) : denyText(key, 'it is not a model clodex serves', valid));
    }
    if (!isServed(route)) return deny(denyText(key, route.unavailable, valid));
    const meaning = resolverMeaning(key);
    if (meaning !== undefined) {
      const others = taggable(state.bridge).filter(([, other]) => other.identity === route.identity).map(([other]) => other);
      return deny(resolverMeaningText(key, meaning, others));
    }
    const elsewhere = await runsElsewhere($, key, spawn);
    if (elsewhere !== undefined) return deny(elsewhere);
    await noticeSessionWindow($, key, route);
    noticeNoResume($, key);
    return { kind: 'rewrite', rewrite: { prompt: parsed.rest, model: key } };
  }
  // Every spawn without a tag: a new agent's model, a workflow `{ model }`, a resumed agent's own.
  const refusal = modelRefusal(state, spawn.model);
  if (refusal !== undefined) return deny(refusal);
  // An agent on a clodex route is held to the settings like a tagged one. A new agent: the force
  // switch and the Workflow model clear such a model before any hook runs, so only the settings are
  // left. A resumed agent: after this hook Claude Code drops the saved model or resolves it again
  // (`runsElsewhere`), so every rule a tag meets applies to it, and a Claude-named one is refused.
  const model = spawn.model;
  if (model !== undefined && state.kind === 'ok' && resolverMeaning(model) === undefined) {
    const route = lookupRoute(state.bridge, model);
    if (route !== undefined && isServed(route)) {
      const refused = spawn.resume ? await runsElsewhere($, model, spawn) : listsRefusal(await modelLists($), model);
      if (refused !== undefined) return deny(refused);
      // A new untagged agent (a Workflow `{ model }`) on a Claude-named route gets the same warning.
      if (!spawn.resume) noticeNoResume($, model);
    }
  }
  // A new agent can also land on a variable's model after this hook. Under the force switch it is
  // the forced model (the Workflow model then counts only where managed policy sets the same value,
  // which a tag check enforces; a notice does not guess). Otherwise, for a Workflow `agent()` spawn,
  // the Workflow model. Warn when that model is a Claude-named clodex route; a notice that cannot be
  // sure stays silent rather than warn about a model the agent does not run on.
  if (!spawn.resume && state.kind === 'ok') {
    const forced = await forcedModel($);
    const runsOn = forced !== undefined ? forced.model : spawn.workflow ? await workflowSubagentModel($) : undefined;
    if (runsOn !== undefined && runsOn !== model) {
      const route = lookupRoute(state.bridge, runsOn);
      if (route !== undefined && isServed(route)) noticeNoResume($, runsOn);
    }
  }
  return PASS;
}

/** The text the Agent tool's description gains, when a live gateway serves this session. */
async function describeAddition($: Engine): Promise<string | undefined> {
  const state = await readState($);
  if (state.kind !== 'ok') return undefined;
  return describeText(state.bridge, {
    forced: await forcedModel($),
    workflowModel: await workflowSubagentModel($),
    lists: await modelLists($),
  });
}

export const register: Register = on => {
  // Runs before the Agent tool's schema check, so a `model` outside its enum can still be turned
  // into a tag. If this hook fails, the unchanged call reaches that check, which refuses it.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    await answerRollCall($);
    const decision = await decideAgentCall($, e.model, e.prompt);
    if (decision.kind === 'pass') return next(e);
    if (decision.kind === 'deny') return { deny: decision.text };
    const { model: _model, ...rest } = e;
    return next({ ...rest, prompt: decision.rewrite.prompt });
  }).catch(($, e, next) => next(e));

  on('tool.describe', { tool: 'Agent' }, async ($, e, next) => {
    await answerRollCall($);
    const described = await next(e);
    const addition = await describeAddition($);
    return addition === undefined ? described : { ...described, description: described.description + addition };
  });

  // A failure must not let a tagged agent run untagged on its parent's model.
  on('agent.spawn', async ($, e, next) => {
    await answerRollCall($);
    const decision = await decideSpawn($, {
      prompt: e.prompt,
      model: e.model,
      fork: e.fork,
      resume: e.resume !== undefined,
      workflow: e.workflow !== undefined,
      nested: typeof e.parentAgentId === 'string' && e.parentAgentId !== '',
    });
    if (decision.kind === 'pass') return next(e);
    if (decision.kind === 'deny') return { deny: decision.text };
    return next({ ...e, ...decision.rewrite });
  }).catch(($, e, next) => {
    if (next.called) return next(e);
    const text = e.resume !== undefined ? deliveredMessage(e.prompt) ?? e.prompt : e.prompt;
    return parseTag(text).kind === 'none' ? next(e) : { deny: MOD_FAILED_TEXT };
  });

  // Every clodex build answers the roll call first, then lets the rest of the chain answer before
  // it judges anything, so the window is set with every build present.
  on('session.start', async ($, e, next) => {
    await answerRollCall($);
    const result = await next(e);
    await applyWindow($, await $.session.model());
    return result;
  }).catch(($, e, next) => next(e));

  on('classic.PostModelSwitch', async ($, e, next) => {
    await answerRollCall($);
    await applyWindow($, e.to_model);
    return next(e);
  }).catch(($, e, next) => next(e));
};
