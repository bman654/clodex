// What clodex's mod does where Claude Code would run an agent on another model than the one the hook
// passed: a model name Claude Code's agent resolver reads as its own, a resumed agent whose model
// Claude Code drops or resolves again, and a resumed agent's message as Claude Code delivers it.

import { describe, expect, it } from 'vitest';
import { resolverMeaning, resumeDropsModel } from '../claude-mod/hooks/tag.js';
import {
  agentMessage,
  PEER_HINT_HOST,
  PEER_NOTE_SESSION,
  PEER_OPENING,
  PEER_OPENING_LEGACY,
  peerFrame,
} from './helpers/claude-code-delivery.js';
import {
  type Event,
  type Route,
  denyOf,
  expectDeny,
  expectPassUnchanged,
  expectRouted,
  m,
  NOT_STARTED,
  ROUTES,
  spawnEvent,
} from './helpers/claude-mod-hooks-harness.js';

const NOT_RESUMED = 'The agent was NOT resumed';
const RESUME_TAG = 'a resumed agent keeps its model';

/** A standalone endpoint serving a custom provider's model ids verbatim, as `createGatewayModelCatalog` does. */
const served = (identity: string, advertise = true): Route => ({ label: identity, window: 200_000, advertise, identity });

describe('resolverMeaning: the model strings Claude Code\'s agent resolver reads as its own (2.1.323 – 2.1.335)', () => {
  it('reads inherit as the parent\'s model, each alias as a Claude model, each retired Opus id as the current Opus', () => {
    for (const id of ['inherit', 'INHERIT', ' inherit ', 'inherit[1m]', 'Inherit[2m]']) expect(resolverMeaning(id), id).toBe('parent');
    for (const id of ['sonnet', 'opus', 'haiku', 'fable', 'best', 'opusplan', 'Opus', 'sonnet[1m]', 'opus[1m]', 'fable[1m]', ' best ']) {
      expect(resolverMeaning(id), id).toBe('claude-alias');
    }
    for (const id of ['claude-opus-4-20250514', 'claude-opus-4-1-20250805', 'claude-opus-4-0', 'claude-opus-4-1', 'Claude-Opus-4-0[1m]']) {
      expect(resolverMeaning(id), id).toBe('retired-opus');
    }
  });

  it('gives no meaning to anything else, Claude ids and words it sends as they are included', () => {
    for (const id of ['default', 'sol', 'inherits', 'inherit-v2', 'claude-opus-4-5', 'claude-opus-4-2', 'claude-haiku-5-5', 'opus-mini', 'clodex:custom:inherit', '']) {
      expect(resolverMeaning(id), id).toBeUndefined();
    }
  });
});

describe('a clodex route named as Claude Code\'s own model', () => {
  const routes: Record<string, Route> = {
    ...ROUTES,
    inherit: served('custom:inherit'),
    'clodex:custom:inherit': served('custom:inherit', false),
    opus: served('custom:opus'),
    best: served('custom:best'),
    'claude-opus-4-0': served('custom:claude-opus-4-0'),
    default: served('custom:default'),
  };
  const world = () => m.world({ routes });

  it('refuses the tag, says why, and names another key for the same model', async () => {
    const text = await expectDeny(world(), spawnEvent('[model: inherit]\ngo'), 'Claude Code reads \'inherit\' as "run on the parent\'s model"',
      "tag the same model as 'clodex:custom:inherit'", NOT_STARTED);
    expect(text).not.toContain('Valid models');
  });

  it('refuses each alias and retired Opus id a provider exposes, pointing at an alias when there is no other key', async () => {
    await expectDeny(world(), spawnEvent('[model: opus]\ngo'), 'as its own name for a Claude model', 'clodex models --alias');
    await expectDeny(world(), spawnEvent('[model: best]\ngo'), 'as its own name for a Claude model');
    await expectDeny(world(), spawnEvent('[model: claude-opus-4-0]\ngo'), 'as a retired Claude Opus id');
    for (const key of ['Inherit', 'OPUS']) {
      await expectDeny(m.world({ routes: { ...ROUTES, [key]: served(`custom:${key}`) } }), spawnEvent(`[model: ${key}]\ngo`), 'Claude Code reads');
    }
  });

  it('routes a name the resolver sends as it is', async () => {
    await expectRouted(world(), spawnEvent('[model: default]\ngo'), 'default', 'go');
    await expectRouted(world(), spawnEvent('[model: clodex:custom:inherit]\ngo'), 'clodex:custom:inherit', 'go');
  });

  it('never turns such a legacy Agent model argument into a tag', async () => {
    for (const model of ['inherit', 'Inherit', 'inherit[1m]', 'best', 'claude-opus-4-0']) {
      const input = { prompt: 'go', model };
      const { next } = await m.toolCall(world(), input);
      expect(next.calls[0], model).toBe(input);
    }
    // The control: a served name the resolver sends as it is.
    const { next } = await m.toolCall(world(), { prompt: 'go', model: 'default' });
    expect(next.calls).toEqual([{ prompt: '[model: default]\ngo' }]);
  });

  it('neither advertises nor suggests it', async () => {
    const description = await m.describe(world());
    expect(description).toContain('- default = ');
    for (const key of ['inherit', 'opus', 'best', 'claude-opus-4-0']) expect(description).not.toContain(`- ${key} = `);
    const { result } = await m.spawn(world(), spawnEvent('[model: astra]\ngo'));
    const text = denyOf(result);
    expect(text.slice(text.indexOf('Valid models: '))).toBe('Valid models: sol, luna, claude-review, default');
  });

  it('leaves an untagged agent on such a name to Claude Code, whatever the gateway serves by it', async () => {
    const unavailable = m.world({ routes: { ...ROUTES, inherit: { label: 'x', unavailable: 'its route is unavailable' } } });
    await expectPassUnchanged(unavailable, spawnEvent('go', { model: 'inherit' }));
    const listed = m.world({ routes, settings: { availableModels: ['luna'] } });
    await expectPassUnchanged(listed, spawnEvent('go', { model: 'inherit' }));
    await expectPassUnchanged(listed, spawnEvent('go', { model: 'opus', resume: { agentId: 'a1' } }));
  });
});

describe('a resumed agent is held to every rule a tag meets', () => {
  const resume = (prompt: string, model: string | undefined, extra: Event = {}) =>
    spawnEvent(prompt, { resume: { agentId: 'a1' }, model, ...extra });
  const FORCE = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE is on';
  const WORKFLOW = 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL is set';

  it('refuses the reviewer repro: an agent started on sol, resumed while the force switch names luna', async () => {
    const world = m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'luna' } });
    const text = await expectDeny(world, resume('keep going', 'sol'), "clodex did not resume this agent on 'sol'", FORCE,
      "resumes every agent on 'luna'", NOT_RESUMED);
    expect(text).not.toContain('NOT started');
    await expectDeny(world, resume('[model: sol]\nkeep going', 'sol'), FORCE, NOT_RESUMED);
    await expectDeny(m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: 'true' } }), resume('keep going', 'sol'), FORCE, "its parent's model");
  });

  it('resumes under the force switch only on exactly CLAUDE_CODE_SUBAGENT_MODEL', async () => {
    await expectPassUnchanged(m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'sol' } }), resume('keep going', 'sol'));
    await expectPassUnchanged(m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '0', CLAUDE_CODE_SUBAGENT_MODEL: 'luna' } }), resume('keep going', 'sol'));
    for (const value of ['clodex:chatgpt:gpt-6.2-sol', 'SOL', 'sol[1m]']) {
      await expectDeny(m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: value } }), resume('keep going', 'sol'), FORCE);
    }
  });

  it('refuses while the Workflow model names another, wherever the agent was started', async () => {
    const world = m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'luna' } });
    await expectDeny(world, resume('keep going', 'sol'), WORKFLOW, "on 'luna'", 'cannot tell where a resumed agent was started', NOT_RESUMED);
    await expectDeny(world, resume('keep going', 'sol', { parentAgentId: 'agent-1' }), WORKFLOW);
    await expectPassUnchanged(m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'sol' } }), resume('keep going', 'sol'));
    await expectPassUnchanged(m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'inherit' } }), resume('keep going', 'sol'));
  });

  it('refuses unless every availableModels holds the model exactly', async () => {
    await expectDeny(m.world({ settings: { availableModels: ['luna'] } }), resume('keep going', 'sol'),
      "'sol' is not listed", 'could resume the agent on another model', NOT_RESUMED);
    await expectDeny(m.world({ settings: { availableModels: ['SOL', 'luna'] } }), resume('keep going', 'sol'), 'availableModels setting');
    await expectDeny(m.world({ sources: { policy: { availableModels: ['luna'] } } }), resume('keep going', 'sol'),
      'the managed (policy) availableModels setting');
    await expectPassUnchanged(m.world({ settings: { availableModels: ['sol', 'luna'] } }), resume('keep going', 'sol'));
  });

  it('refuses while any source sets deniedModels, and when the settings cannot be read', async () => {
    await expectDeny(m.world({ sources: { local: { deniedModels: ['opus'] } } }), resume('keep going', 'sol'),
      'the local project settings set deniedModels', NOT_RESUMED);
    const unreadable = m.world();
    unreadable.settingsThrow = ['policy'];
    await expectDeny(unreadable, resume('keep going', 'sol'), 'could not read this session\'s settings', NOT_RESUMED);
  });

  it('leaves a resumed Claude agent to Claude Code under every one of those settings', async () => {
    const world = m.world({
      env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'luna', CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'luna' },
      settings: { availableModels: ['luna'] },
      sources: { policy: { deniedModels: ['x'] } },
    });
    for (const model of ['claude-haiku-5-5', 'opus', undefined]) await expectPassUnchanged(world, resume('keep going', model));
  });
});

describe('a resumed agent\'s message as Claude Code delivers it', () => {
  const resume = (prompt: string, model = 'luna') => spawnEvent(prompt, { resume: { agentId: 'a1' }, model });

  it('refuses another agent\'s SendMessage tagged for another model, and passes one tagged for its own', async () => {
    await expectDeny(m.world(), resume(agentMessage('[model: sol]\nNow check the tests.')), RESUME_TAG);
    await expectPassUnchanged(m.world(), resume(agentMessage('[model: luna]\nNow check the tests.')));
    await expectPassUnchanged(m.world(), resume(agentMessage('Now check the tests.')));
    await expectDeny(m.world(), resume(agentMessage('[model: sol] now\nNow check the tests.')), 'could not be used');
  });

  it('reads the tag inside the whole peer frame, and inside the coordinator\'s', async () => {
    const shapes = [
      peerFrame(agentMessage('[model: sol]\nGo.')),
      peerFrame(agentMessage('[model: sol]\nGo.'), { opening: PEER_OPENING, note: PEER_NOTE_SESSION, hint: '' }),
      peerFrame(agentMessage('[model: sol]\nGo.'), { opening: PEER_OPENING_LEGACY, hint: PEER_HINT_HOST }),
      // Inside the peer frame, text that is not exactly an agent message is read as it is.
      peerFrame('[model: sol]\nGo.'),
      'The coordinator sent a message while you were working:\n[model: sol]\nGo.\n\nAddress this before completing your current task.',
    ];
    for (const prompt of shapes) await expectDeny(m.world(), resume(prompt), RESUME_TAG);
    await expectPassUnchanged(m.world(), resume(peerFrame(agentMessage('[model: luna]\nGo.'))));
  });

  it('does not unwrap text that only looks like a delivered message', async () => {
    const lookalikes = [
      '<agent-message from="agent-a1">[model: sol]\nGo.\n</agent-message>',
      '<agent-message from="agent-a1">\n[model: sol]\nGo.',
      '<agent-message from="agent-a1">\n[model: sol]\nGo.\n</agent-message >',
      '<agent-message>\n[model: sol]\nGo.\n</agent-message>',
      '<agent-message from="agent-a1" to="agent-b2">\n[model: sol]\nGo.\n</agent-message>',
      ' <agent-message from="agent-a1">\n[model: sol]\nGo.\n</agent-message>',
      peerFrame(agentMessage('[model: sol]\nGo.')).replace(/address\)\.$/, 'ADDRESS).'),
      `${peerFrame(agentMessage('[model: sol]\nGo.'))}\n`,
    ];
    for (const prompt of lookalikes) await expectPassUnchanged(m.world(), resume(prompt));
  });

  it('reads only a resumed agent\'s message this way, never a new agent\'s prompt', async () => {
    await expectPassUnchanged(m.world(), spawnEvent(agentMessage('[model: sol]\nGo.')));
  });

  it('refuses a delivered tag when the hook fails, as it refuses a plain one', async () => {
    const { result } = await m.driveCatch('agent.spawn', m.world(), resume(agentMessage('[model: sol]\nGo.')), false);
    expect(denyOf(result)).toContain('the clodex mod failed');
    const untagged = resume(agentMessage('Go.'));
    const passed = await m.driveCatch('agent.spawn', m.world(), untagged, false);
    expect(passed.next.calls[0]).toBe(untagged);
  });
});

describe('a resumed agent whose model Claude Code drops as a retired Claude model (2.1.334, 2.1.335)', () => {
  // Each key but the last is one Claude Code 2.1.335's own `S1()` drops (run from the bundle with
  // /tmp/rv/exec-bundle.mjs): by substring, `.` read as `-`, any case, and `claude-` put in front of a
  // bare name on a first-party session (`Ys()`). `claude-review` is kept by Claude Code; clodex
  // refuses it anyway, because it refuses the whole shape rather than track which names retire.
  const TRIGGERS = [
    'clodex:requesty:anthropic/claude-sonnet-4-5',
    'clodex:vercel:anthropic/claude-opus-4.1',
    'my-claude-3-opus',
    'clodex:x:Claude-Sonnet-4-5',
    'sonnet-4-5',
    '3-opus',
    'claude-review',
  ];
  const routes: Record<string, Route> = {
    ...ROUTES,
    ...Object.fromEntries(TRIGGERS.map(key => [key, served(`custom:${key}`)])),
    'anthropic/sonnet-4-5': served('custom:anthropic/sonnet-4-5'),
  };
  const world = () => m.world({ routes });
  const resume = (prompt: string, model: string) => spawnEvent(prompt, { resume: { agentId: 'a1' }, model });
  const DROPS = 'Claude Code can drop a resumed agent\'s model when its name contains a Claude model name';

  it('reads the shape, not a list of retired names', () => {
    for (const key of [...TRIGGERS, 'CLAUDE-3-OPUS', 'claude-sonnet-4-6', 'opus-4-1', 'sonnet-4.5[1m]', ' 3-7-sonnet ', 'anthropic.claude-x']) {
      expect(resumeDropsModel(key), key).toBe(true);
    }
    for (const key of ['sol', 'luna', 'clodex:chatgpt:gpt-6.2-sol', 'gpt-6.2-sol', 'anthropic/sonnet-4-5', 'clodex:x:sonnet-4.5', 'opus', 'sonnet-mini']) {
      expect(resumeDropsModel(key), key).toBe(false);
    }
  });

  it('refuses to resume an agent on each such route, saying to start a new one', async () => {
    for (const key of TRIGGERS) {
      const text = await expectDeny(world(), resume('keep going', key), `clodex did not resume this agent on '${key}'`, DROPS,
        'start a new agent on it instead', NOT_RESUMED);
      expect(text).not.toContain('NOT started');
      await expectDeny(world(), resume(`[model: ${key}]\nkeep going`, key), DROPS, NOT_RESUMED);
    }
  });

  it('still resumes sol, and a provider-prefixed name Claude Code keeps', async () => {
    await expectPassUnchanged(world(), resume('keep going', 'sol'));
    await expectPassUnchanged(world(), resume('[model: sol]\nkeep going', 'sol'));
    await expectPassUnchanged(world(), resume('keep going', 'anthropic/sonnet-4-5'));
  });

  it('leaves a resumed agent on Claude Code\'s own Claude model alone', async () => {
    for (const model of ['claude-sonnet-4-5', 'claude-haiku-5-5', 'opus']) await expectPassUnchanged(world(), resume('keep going', model));
  });

  it('still starts a new agent on such a route, and tells the user it cannot be resumed', async () => {
    for (const key of TRIGGERS) {
      const w = world();
      await expectRouted(w, spawnEvent(`[model: ${key}]\ngo`), key, 'go');
      expect(w.toasts, key).toEqual([
        `clodex: this ${key} agent cannot be resumed (Claude Code can resume such a model on its parent's model, so clodex refuses it); start a new agent instead`,
      ]);
    }
    const w = world();
    await expectRouted(w, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    expect(w.toasts).toEqual([]);
  });

  it('tells the user too when a Workflow starts such an agent by model, without a tag', async () => {
    const key = 'clodex:requesty:anthropic/claude-sonnet-4-5';
    const w = world();
    const direct = spawnEvent('go', { model: key });
    await expectPassUnchanged(w, direct);
    expect(w.toasts).toEqual([
      `clodex: this ${key} agent cannot be resumed (Claude Code can resume such a model on its parent's model, so clodex refuses it); start a new agent instead`,
    ]);
    const sol = world();
    await expectPassUnchanged(sol, spawnEvent('go', { model: 'sol' }));
    expect(sol.toasts).toEqual([]);
  });

  it('tells the user when the Workflow or force variable puts a new agent on such a route', async () => {
    const key = 'claude-review';
    const toast = `clodex: this ${key} agent cannot be resumed (Claude Code can resume such a model on its parent's model, so clodex refuses it); start a new agent instead`;
    const inWorkflow = world();
    inWorkflow.env.set('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', key);
    await expectPassUnchanged(inWorkflow, spawnEvent('go', { workflow: {} }));
    expect(inWorkflow.toasts).toEqual([toast]);
    // The main conversation's own agents are not moved by the Workflow model.
    const main = world();
    main.env.set('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', key);
    await expectPassUnchanged(main, spawnEvent('go'));
    expect(main.toasts).toEqual([]);
    const forced = world();
    forced.env.set('CLAUDE_CODE_SUBAGENT_MODEL_FORCE', '1');
    forced.env.set('CLAUDE_CODE_SUBAGENT_MODEL', key);
    await expectPassUnchanged(forced, spawnEvent('go'));
    expect(forced.toasts).toEqual([toast]);
    const sol = world();
    sol.env.set('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', 'sol');
    await expectPassUnchanged(sol, spawnEvent('go', { workflow: {} }));
    expect(sol.toasts).toEqual([]);
  });

  it('says nothing about the Workflow model where Claude Code does not apply it', async () => {
    const key = 'claude-review';
    // Under the force switch the forced model wins (sol here), so no warning for claude-review.
    const forced = world();
    forced.env.set('CLAUDE_CODE_SUBAGENT_MODEL_FORCE', '1');
    forced.env.set('CLAUDE_CODE_SUBAGENT_MODEL', 'sol');
    forced.env.set('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', key);
    await expectPassUnchanged(forced, spawnEvent('go', { workflow: {} }));
    expect(forced.toasts).toEqual([]);
    // An ordinary nested agent outside a Workflow run is not moved by the Workflow model.
    const nested = world();
    nested.env.set('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', key);
    await expectPassUnchanged(nested, spawnEvent('go', { parentAgentId: 'p1' }));
    expect(nested.toasts).toEqual([]);
  });

  it('a failing resume notice does not stop routing', async () => {
    const w = world();
    w.toastThrows = true;
    await expectRouted(w, spawnEvent('[model: sonnet-4-5]\ngo'), 'sonnet-4-5', 'go');
  });
});

describe('modelOverrides, which can move an agent to another model at a spawn and at a resume', () => {
  const resume = (prompt: string, model: string | undefined) => spawnEvent(prompt, { resume: { agentId: 'a1' }, model });
  const OVERRIDES = { 'claude-sonnet-4-5': 'sol' };

  it('refuses to resume an agent on a clodex route while any source sets it', async () => {
    await expectDeny(m.world({ settings: { modelOverrides: OVERRIDES } }), resume('keep going', 'sol'),
      "clodex did not resume this agent on 'sol'", "this session's settings set modelOverrides", NOT_RESUMED);
    for (const source of ['user', 'project', 'local', 'flag', 'policy']) {
      await expectDeny(m.world({ sources: { [source]: { modelOverrides: { 'claude-opus-4-8': 'luna' } } } }), resume('keep going', 'sol'),
        'settings set modelOverrides', NOT_RESUMED);
    }
  });

  it('refuses a tag and an untagged clodex model while it is set', async () => {
    const w = m.world({ settings: { modelOverrides: OVERRIDES } });
    await expectDeny(w, spawnEvent('[model: sol]\ngo'), 'settings set modelOverrides', NOT_STARTED);
    await expectDeny(w, spawnEvent('go', { model: 'sol' }), 'settings set modelOverrides', NOT_STARTED);
    expect(await m.describe(w)).toBe('BASE');
  });

  it('ignores an empty map, and leaves Claude agents to Claude Code', async () => {
    await expectPassUnchanged(m.world({ settings: { modelOverrides: {} } }), resume('keep going', 'sol'));
    await expectRouted(m.world({ sources: { user: { modelOverrides: {} } } }), spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    const w = m.world({ settings: { modelOverrides: OVERRIDES } });
    for (const model of ['claude-sonnet-4-5', 'opus', undefined]) await expectPassUnchanged(w, resume('keep going', model));
    await expectPassUnchanged(w, spawnEvent('go', { model: 'claude-haiku-5-5' }));
  });
});
