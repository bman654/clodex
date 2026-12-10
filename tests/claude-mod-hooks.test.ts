// The clodex Claude Code mod's hooks, driven through a fake engine: what each hook does with the
// event it is given, for every state the bridge file and the session's environment can be in. The
// tag grammar itself is covered by claude-mod-tag.test.ts; the rules for resumed agents, delivered
// messages and model names Claude Code reads as its own by claude-mod-hooks-resolve.test.ts.

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { register as sourceRegister } from '../claude-mod/hooks/register.js';
import { buildClaudeMod, CLAUDE_MOD_FILES, CLAUDE_MOD_ID_PLACEHOLDER } from '../scripts/build-claude-mod.mjs';
import {
  type Event,
  type RegisterFn,
  record,
  type World,
  engine,
  SOL,
  ROUTES,
  SERVABLE,
  PORT,
  OTHER_PORT,
  PID,
  type Setup,
  spawnEvent,
  mod,
  m,
  denyOf,
  expectDeny,
  expectPassUnchanged,
  expectRouted,
  NOT_STARTED,
} from './helpers/claude-mod-hooks-harness.js';

// ── Tests ──────────────────────────────────────────────────────────────

describe('clodex mod hooks', () => {
  it('registers exactly its five hooks, each failure-guarded where it must be', () => {
    const registrations = record(sourceRegister as RegisterFn);
    expect(registrations.map(r => [r.event, r.matcher, r.catchHandler !== undefined])).toEqual([
      ['tool.call', { tool: 'Agent' }, true],
      ['tool.describe', { tool: 'Agent' }, false],
      ['agent.spawn', undefined, true],
      ['session.start', undefined, true],
      ['classic.PostModelSwitch', undefined, true],
    ]);
  });

  // Claude Code refuses to load a hooks module whose `$.env.get`/`$.env.set` name is not a string
  // literal at the call (2.1.337: "takes a literal name as its first argument"); the fake engine
  // cannot see that, so the source is held to it here.
  it('names every environment variable it reads or writes with a literal, as Claude Code\'s loader requires', () => {
    const source = readFileSync(new URL('../claude-mod/hooks/register.ts', import.meta.url), 'utf8');
    const calls = [...source.matchAll(/\$\.env\.(?:get|set)\(\s*([^,)]*)/g)].map(match => match[1]!.trim());
    expect(calls.length).toBeGreaterThan(5);
    for (const argument of calls) expect(argument, argument).toMatch(/^'[A-Za-z_][A-Za-z0-9_]*'$/);
  });

  describe('identity', () => {
    // The named build is loaded too (it answered the roll call), or the switch is off.
    const inertSetups: Array<[string, Setup]> = [
      ['another build, loaded beside it', { id: 'aaaaaaaaaaaa', env: { CLODEX_MOD_LOADED: 'aaaaaaaaaaaa@0.0.1' } }],
      ['this build, with the switch off', { env: { CLODEX_CLAUDE_MOD: 'Off' } }],
      ['unset, with the switch off', { id: null, env: { CLODEX_CLAUDE_MOD: 'off' } }],
      ...['0', 'false', 'NO', ' off '].map((value): [string, Setup] => [`this build, with the switch ${JSON.stringify(value)}`, { env: { CLODEX_CLAUDE_MOD: value } }]),
    ];
    for (const [name, setup] of inertSetups) {
      it(`is inert when CLODEX_MOD_ID is ${name}`, async () => {
        const world = m.world({
          ...setup,
          env: { ...setup.env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000', CLODEX_MOD_SEED: '500000' },
        });
        const call = { prompt: 'go', model: 'sol' };
        const viaTool = await m.toolCall(world, call);
        expect(viaTool.next.calls).toEqual([call]);
        expect(viaTool.next.calls[0]).toBe(call);
        await expectPassUnchanged(world, spawnEvent('[model: sol]\ngo'));
        await expectPassUnchanged(world, spawnEvent('go', { model: 'clodex:chatgpt:gpt-6.2-sol' }));
        expect(await m.describe(world)).toBe('BASE');
        world.sessionModel = 'luna';
        const start = { source: 'startup' };
        expect((await m.drive('session.start', world, start)).next.calls[0]).toBe(start);
        const sw = { to_model: 'luna' };
        expect((await m.drive('classic.PostModelSwitch', world, sw)).next.calls[0]).toBe(sw);
        expect(world.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')).toBe('500000');
        expect(world.toasts).toEqual([]);
      });
    }
  });

  describe('bridge states', () => {
    const unbridged: Array<[string, Setup, string]> = [
      ['no CLODEX_MOD_DATA', { data: 'unset' }, 'this session is not connected to clodex'],
      ['bridge file missing', { data: 'missing' }, 'the clodex gateway for this session is not running'],
      ['bridge file unreadable', { bridgeText: '{not json' }, 'the clodex gateway for this session is not running'],
      ['bridge port differs from the session', { sessionPort: OTHER_PORT }, 'not connected to the clodex gateway'],
      ['endpoint session env unset', { sessionPort: null }, 'not connected to the clodex gateway'],
      ['unknown contract', { bridge: { contract: 2 } }, 'clodex was upgraded; restart this session'],
      ['dead gateway pid', { alive: false }, 'the clodex gateway for this session is not running'],
      ['proxy bridge, HTTPS_PROXY on another port', { mode: 'proxy', sessionPort: OTHER_PORT }, 'not connected to the clodex gateway'],
      ['proxy bridge, HTTPS_PROXY unset', { mode: 'proxy', sessionPort: null }, 'not connected to the clodex gateway'],
    ];
    for (const [name, setup, reason] of unbridged) {
      it(`${name}: a tagged spawn is refused and describe adds nothing`, async () => {
        const world = m.world(setup);
        await expectDeny(world, spawnEvent('[model: sol]\ngo'), reason, NOT_STARTED, "'sol'");
        expect(await m.describe(world)).toBe('BASE');
      });
    }

    it('a proxy bridge with HTTPS_PROXY on its port routes', async () => {
      const world = m.world({ mode: 'proxy' });
      await expectRouted(world, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      expect(await m.describe(world)).toContain('clodex-mod/1');
    });

    it('a proxy session read through lower-case https_proxy routes', async () => {
      const world = m.world({ mode: 'proxy', sessionPort: null, env: { https_proxy: `http://127.0.0.1:${PORT}` } });
      await expectRouted(world, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    });

    it('the dead-gateway rows', async () => {
      const dead = m.world({ alive: false });
      await expectDeny(dead, spawnEvent('[model: sol]\ngo'), 'not running');
      expect(dead.runs).toContainEqual(['/bin/kill', '-0', String(PID)]);

      const noKill = m.world({ noKill: 'throws' });
      await expectRouted(noKill, spawnEvent('[model: sol]\ngo'), 'sol', 'go');

      // Windows: cmd.exe runs the probe and exits 1 without saying the process is gone.
      const windows = m.world({ noKill: 'cmd' });
      await expectRouted(windows, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      expect(await m.describe(windows)).toContain('clodex-mod/1');

      const otherUser = m.world({ alive: false });
      otherUser.otherUser.add(PID);
      await expectRouted(otherUser, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    });
  });

  describe('agent.spawn', () => {
    it('refuses a key the gateway does not serve, suggesting the advertised ones', async () => {
      const text = await expectDeny(m.world(), spawnEvent('[model: astra]\ngo'), 'it is not a model clodex serves', NOT_STARTED);
      expect(text.slice(text.indexOf('Valid models: '))).toBe('Valid models: sol, luna, claude-review');
    });

    it('suggests every served key when the gateway advertises none', async () => {
      const unadvertised = Object.fromEntries(Object.entries(ROUTES).map(([key, route]) => (
        [key, 'window' in route ? { ...route, advertise: false } : route]
      )));
      const world = m.world({ routes: unadvertised });
      const text = await expectDeny(world, spawnEvent('[model: astra]\ngo'), 'it is not a model clodex serves');
      expect(text.slice(text.indexOf('Valid models: '))).toBe(`Valid models: ${SERVABLE.join(', ')}`);
    });

    it('refuses an unavailable route with its own reason', async () => {
      await expectDeny(m.world(), spawnEvent('[model: blue]\ngo'), 'this account has no Daybreak access', NOT_STARTED);
    });

    it('refuses an untagged model whose route is unavailable, with its reason', async () => {
      await expectDeny(m.world(), spawnEvent('go', { model: 'blue' }), 'this account has no Daybreak access');
      await expectDeny(m.world(), spawnEvent('go', { model: 'blue', resume: 'agent-1' }), 'this account has no Daybreak access');
    });

    it('refuses two tags', async () => {
      await expectDeny(m.world(), spawnEvent('[model: sol]\n[model: luna]\ngo'), 'two model tags');
    });

    it('routes a saved claude- alias and a canonical id', async () => {
      await expectRouted(m.world(), spawnEvent('[model: claude-review]\ngo'), 'claude-review', 'go');
      await expectRouted(m.world(), spawnEvent('[model: clodex:chatgpt:gpt-6.2-sol]\ngo'), 'clodex:chatgpt:gpt-6.2-sol', 'go');
    });

    it('refuses a Claude model in a tag', async () => {
      for (const key of ['opus', 'claude-opus-5-5']) {
        await expectDeny(m.world(), spawnEvent(`[model: ${key}]\ngo`), 'is a Claude model, not a clodex model');
      }
    });

    it('names the Agent tool model value a Claude model in a tag maps to', async () => {
      const values = "accepts only 'sonnet', 'opus', 'haiku', 'fable'";
      for (const [key, family] of [['claude-opus-5-5', 'opus'], ['claude-3-5-sonnet-20241022', 'sonnet'], ['haiku', 'haiku']]) {
        const text = await expectDeny(m.world(), spawnEvent(`[model: ${key}]\ngo`), `parameter to '${family}'`, values);
        expect(text).not.toContain('pass it in');
      }
      for (const key of ['claude-mythos-preview', 'opusplan', 'default']) {
        const text = await expectDeny(m.world(), spawnEvent(`[model: ${key}]\ngo`), values, 'leave it unset');
        expect(text).not.toMatch(/parameter to '/);
      }
    });

    it('passes an untagged Claude model untouched', async () => {
      await expectPassUnchanged(m.world(), spawnEvent('go', { model: 'opus' }));
    });

    it('refuses a tagged fork and passes an untagged one', async () => {
      await expectDeny(m.world(), spawnEvent('[model: sol]\ngo', { fork: true }), 'a fork always runs on its parent');
      await expectPassUnchanged(m.world(), spawnEvent('go', { fork: true }));
    });

    it('a routed prompt is exactly the text after the tag line', async () => {
      const rest = 'line one\n\n  line three [model: x]\n';
      await expectRouted(m.world(), spawnEvent(`[model: sol]\n${rest}`, { description: 'd' }), 'sol', rest);
    });
  });

  describe('resume', () => {
    const resume = (prompt: string, model: string) => spawnEvent(prompt, { resume: 'agent-1', model });

    it('passes a plain message to a served model', async () => {
      await expectPassUnchanged(m.world(), resume('keep going', 'sol'));
    });

    it('refuses a tag naming another model', async () => {
      await expectDeny(m.world(), resume('[model: luna]\nkeep going', 'sol'), 'a resumed agent keeps its model');
    });

    it('passes a tag naming its own model, unrewritten', async () => {
      await expectPassUnchanged(m.world(), resume('[model: sol]\nkeep going', 'sol'));
    });

    it('refuses its own tag when the bridge cannot serve it', async () => {
      const { sol: _sol, ...withoutSol } = ROUTES;
      await expectDeny(m.world({ routes: withoutSol }), resume('[model: sol]\nkeep going', 'sol'), 'a resumed agent keeps its model');
      await expectDeny(m.world({ data: 'unset' }), resume('[model: sol]\nkeep going', 'sol'), 'a resumed agent keeps its model');
    });

    it('refuses a stored model the bridge no longer serves', async () => {
      const { sol: _sol, ...withoutSol } = ROUTES;
      await expectDeny(m.world({ routes: withoutSol }), resume('keep going', 'sol'), 'does not serve it');
    });

    it('deleted claude- alias resume denied', async () => {
      const { 'claude-review': _gone, ...without } = ROUTES;
      await expectDeny(m.world({ routes: without }), resume('keep going', 'claude-review'), 'does not serve it');
      // Served, but Claude Code drops a saved model holding `claude` (claude-mod-hooks-resolve.test.ts).
      await expectDeny(m.world(), resume('keep going', 'claude-review'), 'NOT resumed');
      await expectPassUnchanged(m.world({ routes: without }), resume('keep going', 'claude-haiku-5-5'));
    });
  });

  describe('tool.call', () => {
    it('turns a clodex model into a tag and drops model', async () => {
      for (const model of ['sol', 'clodex:chatgpt:gpt-6.2-sol', 'claude-review']) {
        const { call, spawn } = await m.agent(m.world(), { description: 'd', prompt: 'go', model });
        expect(call.next.calls).toEqual([{ description: 'd', prompt: `[model: ${model}]\ngo` }]);
        expect(spawn?.next.calls).toEqual([spawnEvent('go', { model })]);
      }
    });

    it('translates an unknown non-Claude model, which the spawn then refuses', async () => {
      const { call, spawn } = await m.agent(m.world(), { prompt: 'go', model: 'astra' });
      expect(call.next.calls).toEqual([{ prompt: '[model: astra]\ngo' }]);
      expect(spawn?.next.called).toBe(false);
      expect(denyOf(spawn?.result)).toContain('it is not a model clodex serves');
    });

    it('does not tag twice', async () => {
      const { call } = await m.agent(m.world(), { prompt: '[model: sol]\ngo', model: 'sol' });
      expect(call.next.calls).toEqual([{ prompt: '[model: sol]\ngo' }]);
    });

    it('writes its tag over a different one, which the spawn then refuses', async () => {
      const { call, spawn } = await m.agent(m.world(), { prompt: '[model: luna]\ngo', model: 'sol' });
      expect(call.next.calls).toEqual([{ prompt: '[model: sol]\n[model: luna]\ngo' }]);
      expect(denyOf(spawn?.result)).toContain('two model tags');
    });

    it('leaves Claude models to the stock schema check', async () => {
      for (const model of ['opus', 'claude-opus-5-5']) {
        const input = { prompt: 'go', model };
        const { next } = await m.toolCall(m.world(), input);
        expect(next.calls[0]).toBe(input);
      }
    });

    it('translates without a bridge, and the spawn refuses it', async () => {
      const { call, spawn } = await m.agent(m.world({ data: 'unset' }), { prompt: 'go', model: 'sol' });
      expect(call.next.calls).toEqual([{ prompt: '[model: sol]\ngo' }]);
      expect(denyOf(spawn?.result)).toContain('this session is not connected to clodex');
    });

    it('is untouched when inert', async () => {
      const input = { prompt: 'go', model: 'sol' };
      const { next } = await m.toolCall(m.world({ id: 'other', env: { CLODEX_MOD_LOADED: 'other@1.0.0' } }), input);
      expect(next.calls[0]).toBe(input);
    });

    it('legacy sol[1m] routes as sol', async () => {
      const cases: Array<[string, string]> = [
        ['sol[1m]', 'sol'],
        ['sol[2m]', 'sol'],
        ['clodex:chatgpt:gpt-6.2-sol[1m]', 'clodex:chatgpt:gpt-6.2-sol'],
      ];
      for (const [model, key] of cases) {
        const { call, spawn } = await m.agent(m.world(), { prompt: 'go', model });
        expect(call.next.calls).toEqual([{ prompt: `[model: ${key}]\ngo` }]);
        expect(spawn?.next.calls).toEqual([spawnEvent('go', { model: key })]);
      }
    });

    it('untranslatable model refused in tool.call', async () => {
      const { result, next } = await m.toolCall(m.world(), { prompt: 'go', model: 'so]l' });
      expect(next.called).toBe(false);
      expect(denyOf(result)).toContain('it cannot be written as a routing tag');
    });
  });

  it('malformed tag never runs untagged', async () => {
    for (const prompt of ['[model: sol[1m]]\ngo', '[model: sol] please\ngo']) {
      await expectDeny(m.world(), spawnEvent(prompt), 'could not be used');
      await expectDeny(m.world(), spawnEvent(prompt, { resume: 'agent-1', model: 'sol' }), 'could not be used');
      await expectDeny(m.world(), spawnEvent(prompt, { fork: true }), 'could not be used');
      await expectDeny(m.world({ data: 'unset' }), spawnEvent(prompt), 'could not be used');
    }
  });

  it('deny scope follows the bridge', async () => {
    const workflow = { runId: 'wf_1', agentIndex: 1 };
    const none = m.world({ data: 'unset' });
    await expectPassUnchanged(none, spawnEvent('go', { model: 'custom-provider-model', workflow }));
    await expectPassUnchanged(none, spawnEvent('go', { model: 'my-custom' }));
    await expectDeny(none, spawnEvent('[model: sol]\ngo'), 'not connected');
    await expectDeny(none, spawnEvent('[model: sol] x\ngo'), 'could not be used');
    await expectDeny(none, spawnEvent('go', { model: 'clodex:chatgpt:gpt-6.2-sol' }), 'not connected');

    for (const model of ['custom-provider-model', 'claude-neptune-1']) {
      await expectDeny(m.world(), spawnEvent('go', { model, workflow }), 'does not serve it');
    }
    await expectPassUnchanged(m.world({ mode: 'proxy' }), spawnEvent('go', { model: 'claude-neptune-1', workflow }));
  });

  it('workflow model routes untagged', async () => {
    const workflow = { runId: 'wf_1', agentIndex: 1 };
    await expectPassUnchanged(m.world(), spawnEvent('go', { model: 'sol', workflow }));
    await expectDeny(m.world(), spawnEvent('go', { model: 'gone', workflow }), 'does not serve it');
  });

  describe('catch handlers', () => {
    it('agent.spawn refuses a tagged prompt it failed on, and passes the rest', async () => {
      const tagged = spawnEvent('[model: sol]\ngo');
      const failed = await m.driveCatch('agent.spawn', m.world(), tagged, false);
      expect(failed.next.called).toBe(false);
      expect(denyOf(failed.result)).toContain('the clodex mod failed');

      const malformed = await m.driveCatch('agent.spawn', m.world(), spawnEvent('[model: sol] x\ngo'), false);
      expect(denyOf(malformed.result)).toContain('the clodex mod failed');

      const untagged = spawnEvent('go');
      expect((await m.driveCatch('agent.spawn', m.world(), untagged, false)).next.calls[0]).toBe(untagged);
      expect((await m.driveCatch('agent.spawn', m.world(), tagged, true)).next.calls[0]).toBe(tagged);
    });

    it('tool.call passes the event unchanged', async () => {
      const input = { prompt: 'go', model: 'sol' };
      expect((await m.driveCatch('tool.call', m.world(), input, false)).next.calls[0]).toBe(input);
    });

    it('session.start and PostModelSwitch pass the event on', async () => {
      const start = { source: 'startup' };
      expect((await m.driveCatch('session.start', m.world(), start, false)).next.calls[0]).toBe(start);
      const sw = { to_model: 'luna' };
      expect((await m.driveCatch('classic.PostModelSwitch', m.world(), sw, false)).next.calls[0]).toBe(sw);
    });
  });

  it('tool.describe appends the advertised routes once', async () => {
    const text = await m.describe(m.world());
    expect(text.startsWith('BASE\n\nAdditional models (served through clodex):\n')).toBe(true);
    const listed = text.split('\n').filter(line => line.startsWith('- '));
    expect(listed).toEqual([
      `- sol = ${ROUTES['sol']!.label}`,
      `- luna = ${ROUTES['luna']!.label}`,
      `- claude-review = ${ROUTES['claude-review']!.label}`,
    ]);
    expect(text).not.toContain('clodex:chatgpt:gpt-6.2-sol');
    expect(text).not.toContain('blue');
    expect(text).toContain('exactly `[model: <alias>]`');
    expect(text).toContain("In a Workflow script pass `{ model: '<alias>' }` to `agent()`");
    expect(text.split('\n')).toContain('clodex-mod/1');
    expect(text.split('clodex-mod/1')).toHaveLength(2);
  });

  it('tool.describe adds nothing when nothing is advertised', async () => {
    const world = m.world({ routes: { x: { label: 'X', window: 1000, advertise: false } } });
    expect(await m.describe(world)).toBe('BASE');
  });

  describe('session window', () => {
    const seeded = (value: string, extra: Setup = {}) =>
      m.world({ ...extra, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: value, CLODEX_MOD_SEED: value, ...extra.env } });
    const windowOf = (world: World) => [world.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS'), world.env.get('CLODEX_MOD_SEED')];

    it('session.start follows the main model', async () => {
      const cases: Array<[string, string]> = [['luna', '272000'], ['opus', '500000'], ['sol[1m]', '500000']];
      for (const [model, expected] of cases) {
        const world = seeded('123000', { sessionModel: model });
        const start = { source: 'startup' };
        const { next } = await m.drive('session.start', world, start);
        expect(next.calls[0]).toBe(start);
        expect(windowOf(world), model).toEqual([expected, expected]);
      }
    });

    it('PostModelSwitch follows the new model', async () => {
      const world = seeded('500000');
      const sw = { to_model: 'luna' };
      const { next } = await m.drive('classic.PostModelSwitch', world, sw);
      expect(next.calls[0]).toBe(sw);
      expect(windowOf(world)).toEqual(['272000', '272000']);
    });

    it('leaves a caller-owned window alone', async () => {
      const differs = m.world({ sessionModel: 'luna', env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '123456', CLODEX_MOD_SEED: '500000' } });
      await m.drive('session.start', differs, {});
      expect(windowOf(differs)).toEqual(['123456', '500000']);

      const unseeded = m.world({ sessionModel: 'luna', env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '123456' } });
      await m.drive('classic.PostModelSwitch', unseeded, { to_model: 'luna' });
      expect(windowOf(unseeded)).toEqual(['123456', undefined]);
    });

    it('leaves the window alone when unbridged', async () => {
      for (const setup of [{ data: 'unset' }, { alive: false }] as Setup[]) {
        const world = seeded('500000', { ...setup, sessionModel: 'luna' });
        await m.drive('session.start', world, {});
        await m.drive('classic.PostModelSwitch', world, { to_model: 'luna' });
        expect(windowOf(world)).toEqual(['500000', '500000']);
      }
    });
  });

  describe('window notice', () => {
    it('says so when a routed model has a smaller window than the session', async () => {
      const world = m.world({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' } });
      await expectRouted(world, spawnEvent('[model: luna]\ngo'), 'luna', 'go');
      expect(world.toasts).toEqual([
        "clodex: Claude Code gives luna agents this session's 500k window, not luna's own 272k",
      ]);
    });

    it('stays silent when the session compacts before the routed window ends', async () => {
      // 300k less the 33k reserve is 267k, short of luna's 272k.
      const world = m.world({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '300000' } });
      await expectRouted(world, spawnEvent('[model: luna]\ngo'), 'luna', 'go');
      expect(world.toasts).toEqual([]);
      const past = m.world({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '306000' } });
      await expectRouted(past, spawnEvent('[model: luna]\ngo'), 'luna', 'go');
      expect(past.toasts).toHaveLength(1);
    });

    it('stays silent when the routed window is not smaller', async () => {
      const world = m.world({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' } });
      await expectRouted(world, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      expect(world.toasts).toEqual([]);
    });

    it('a failing toast does not stop routing', async () => {
      const world = m.world({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' } });
      world.toastThrows = true;
      await expectRouted(world, spawnEvent('[model: luna]\ngo'), 'luna', 'go');
      expect(world.toasts).toHaveLength(1);
    });
  });

  describe('ids as the gateway looks them up', () => {
    const exact = (setup: Setup = {}) => m.world({ ...setup, bridge: { lookup: 'exact' } });

    it('routes a Google-prefixed tag where the gateway drops the prefix, and refuses it where it does not', async () => {
      await expectRouted(m.world(), spawnEvent('[model: models/sol]\ngo'), 'models/sol', 'go');
      await expectDeny(exact(), spawnEvent('[model: models/sol]\ngo'), 'it is not a model clodex serves');
      await expectRouted(exact(), spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    });

    it('passes an untagged prefixed or decorated model the gateway serves', async () => {
      for (const model of ['models/sol', 'models/sol[1m]', 'sol[2m]', 'clodex:chatgpt:gpt-6.2-sol[1m]']) {
        await expectPassUnchanged(m.world(), spawnEvent('go', { model }));
      }
      await expectDeny(exact(), spawnEvent('go', { model: 'models/sol' }), 'does not serve it');
      await expectPassUnchanged(exact(), spawnEvent('go', { model: 'sol[1m]' }));
    });

    it('turns a prefixed Agent model into a tag that routes', async () => {
      const { call, spawn } = await m.agent(m.world(), { prompt: 'go', model: 'models/sol' });
      expect(call.next.calls).toEqual([{ prompt: '[model: models/sol]\ngo' }]);
      expect(spawn?.next.calls).toEqual([spawnEvent('go', { model: 'models/sol' })]);
    });

    it('lets a resumed agent keep a tag for its own route, however either is spelled', async () => {
      const resume = (prompt: string, model: string) => spawnEvent(prompt, { resume: 'agent-1', model });
      for (const [tag, stored] of [['sol', 'models/sol'], ['clodex:chatgpt:gpt-6.2-sol', 'sol'], ['models/sol', 'sol[1m]']]) {
        await expectPassUnchanged(m.world(), resume(`[model: ${tag}]\nkeep going`, stored!));
      }
      await expectDeny(m.world(), resume('[model: luna]\nkeep going', 'models/sol'), 'a resumed agent keeps its model');
      await expectDeny(exact(), resume('[model: sol]\nkeep going', 'models/sol'), 'a resumed agent keeps its model');
    });

    it('reads a route keyed __proto__ as a route, and inherits none', async () => {
      const routes = JSON.parse('{"__proto__":{"label":"Raw","window":100000,"advertise":true,"identity":"p:__proto__"}}');
      const world = m.world({ routes });
      await expectRouted(world, spawnEvent('[model: __proto__]\ngo'), '__proto__', 'go');
      await expectDeny(world, spawnEvent('[model: constructor]\ngo'), 'it is not a model clodex serves');
      expect(await m.describe(world)).toContain('- __proto__ = Raw');
    });
  });

  describe('a forced subagent model', () => {
    const forced = (env: Record<string, string>, setup: Setup = {}) =>
      m.world({ ...setup, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', ...env } });
    const FORCE = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE is on';
    /** Another alias for the sol route. */
    const compute = { label: 'Compute alias', window: 500_000, advertise: true, identity: SOL };

    it('refuses a tag for another model, naming the variable and the model every agent runs on', async () => {
      await expectDeny(forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'luna' }), spawnEvent('[model: sol]\ngo'), FORCE, "on 'luna'", NOT_STARTED);
      await expectDeny(forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' }), spawnEvent('[model: sol]\ngo'), FORCE, "on 'sonnet'");
    });

    it('routes only a tag that is exactly the forced value, never another spelling of its route', async () => {
      await expectRouted(forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'sol' }), spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      for (const value of ['clodex:chatgpt:gpt-6.2-sol', ' sol', 'SOL', 'models/sol', 'sol[1m]']) {
        await expectDeny(forced({ CLAUDE_CODE_SUBAGENT_MODEL: value }), spawnEvent('[model: sol]\ngo'), FORCE);
      }
    });

    it('refuses the reviewer repro: a forced alias of the tag\'s route, with the tag allowlisted', async () => {
      const world = forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'compute' }, {
        routes: { ...ROUTES, compute },
        settings: { availableModels: ['sol', 'luna'] },
        sessionModel: 'luna',
      });
      await expectDeny(world, spawnEvent('[model: sol]\ngo', { parentModel: 'luna' }), FORCE, "on 'compute'");
    });

    it('refuses every tag while the agent runs on its parent\'s model, even the parent\'s own', async () => {
      for (const env of [{}, { CLAUDE_CODE_SUBAGENT_MODEL: 'inherit' }, { CLAUDE_CODE_SUBAGENT_MODEL: '' }]) {
        const world = forced(env, { sessionModel: 'sol' });
        await expectDeny(world, spawnEvent('[model: sol]\ngo', { parentModel: 'sol' }), FORCE, 'its parent\'s model');
      }
    });

    it('holds model mix, which writes both variables, to the same rule', async () => {
      const mix = { CLAUDE_CODE_SUBAGENT_MODEL: 'luna', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: 'true' };
      await expectRouted(m.world({ env: mix }), spawnEvent('[model: luna]\ngo'), 'luna', 'go');
      await expectDeny(m.world({ env: mix }), spawnEvent('[model: sol]\ngo'), FORCE);
    });

    it('refuses a leftover Agent model for another model instead of running it on the forced one', async () => {
      const { call, spawn } = await m.agent(forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'luna' }), { prompt: 'go', model: 'sol' });
      expect(call.next.calls).toEqual([{ prompt: '[model: sol]\ngo' }]);
      expect(spawn?.next.called).toBe(false);
      expect(denyOf(spawn?.result)).toContain(FORCE);
    });

    it('is on exactly when Claude Code reads the value as true', async () => {
      for (const value of ['0', 'false', '', 'no', 'off']) {
        const world = m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: value, CLAUDE_CODE_SUBAGENT_MODEL: 'luna' } });
        await expectRouted(world, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      }
      for (const value of ['true', 'YES', ' on ']) {
        const world = m.world({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: value, CLAUDE_CODE_SUBAGENT_MODEL: 'luna' } });
        await expectDeny(world, spawnEvent('[model: sol]\ngo'), FORCE);
      }
    });

    it('describes the forcing instead of offering models it cannot route', async () => {
      const text = await m.describe(forced({ CLAUDE_CODE_SUBAGENT_MODEL: 'luna' }));
      expect(text).toContain(`${FORCE} in this session: every agent runs on 'luna'`);
      expect(text).not.toContain('- sol =');
      expect(text).not.toContain("{ model: '<alias>' }");
      expect(text.split('clodex-mod/1')).toHaveLength(2);
      expect(await m.describe(forced({}))).toContain('refuses every `[model: <alias>]` tag');
    });
  });

  describe('models Claude Code picks after the hook', () => {
    const WORKFLOW = 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL is set';
    const LIST = 'availableModels setting';
    const DENIED = 'set deniedModels';
    const UNREADABLE = 'could not read this session\'s settings';
    const workflowSpawn = (prompt: string, extra: Event = {}) =>
      spawnEvent(prompt, { workflow: { runId: 'r1', agentIndex: 0 }, ...extra });
    const nestedSpawn = (prompt: string, extra: Event = {}) => spawnEvent(prompt, { parentAgentId: 'agent-1', ...extra });

    it('refuses a Workflow agent tagged for another model than CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', async () => {
      const world = m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'luna' } });
      const text = await expectDeny(world, workflowSpawn('[model: sol]\ngo'), WORKFLOW, "on 'luna'", NOT_STARTED);
      expect(text).not.toContain('cannot tell');
      await expectDeny(m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'opus' } }), workflowSpawn('[model: sol]\ngo'), WORKFLOW);
    });

    it('routes a Workflow agent only when its tag is exactly that value', async () => {
      await expectRouted(m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'sol' } }), workflowSpawn('[model: sol]\ngo'), 'sol', 'go');
      for (const value of ['clodex:chatgpt:gpt-6.2-sol', 'sol[1m]', 'Sol', 'compute']) {
        const routes = { ...ROUTES, compute: { label: 'Compute', window: 500_000, advertise: true, identity: SOL } };
        await expectDeny(m.world({ routes, env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: value } }), workflowSpawn('[model: sol]\ngo'), WORKFLOW);
      }
    });

    it('treats an empty or inherit CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL as unset', async () => {
      for (const value of ['', 'inherit', 'INHERIT']) {
        const world = m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: value } });
        await expectRouted(world, workflowSpawn('[model: sol]\ngo'), 'sol', 'go');
        await expectRouted(world, nestedSpawn('[model: sol]\ngo'), 'sol', 'go');
      }
    });

    it('leaves the main conversation\'s own agents to their tag, and refuses agents other agents start', async () => {
      const world = m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'luna' } });
      await expectRouted(world, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      await expectRouted(world, spawnEvent('[model: sol]\ngo', { parentAgentId: '' }), 'sol', 'go');
      await expectDeny(world, nestedSpawn('[model: sol]\ngo'), WORKFLOW, 'cannot tell', NOT_STARTED);
      await expectRouted(world, nestedSpawn('[model: luna]\ngo'), 'luna', 'go');
    });

    it('under the force switch too, refuses a Workflow agent unless the tag is exactly both values', async () => {
      const both = (forced: string, workflow: string) => m.world({
        env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: forced, CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: workflow },
      });
      await expectDeny(both('luna', 'sol'), workflowSpawn('[model: sol]\ngo'), 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE is on');
      await expectDeny(both('sol', 'luna'), workflowSpawn('[model: sol]\ngo'), WORKFLOW);
      await expectRouted(both('sol', 'sol'), workflowSpawn('[model: sol]\ngo'), 'sol', 'go');
    });

    it('routes a tag only when every availableModels holds it exactly', async () => {
      await expectDeny(m.world({ settings: { availableModels: ['luna', 'opus'] } }), spawnEvent('[model: sol]\ngo'),
        LIST, "add 'sol'", NOT_STARTED);
      await expectRouted(m.world({ settings: { availableModels: ['luna', 'sol'] } }), spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      // No case folding, trimming, prefix or decoration matching: Claude Code's own matching is not copied.
      for (const entry of [' sol ', 'SOL', 'sol[1m]', 'sol[2m]', 'models/sol', 'clodex:chatgpt:gpt-6.2-sol']) {
        await expectDeny(m.world({ settings: { availableModels: [entry, 'luna'] } }), spawnEvent('[model: sol]\ngo'), LIST);
      }
      const mini = { label: 'Sol mini', window: 272_000, advertise: true, identity: 'clodex:chatgpt:sol-mini' };
      await expectDeny(m.world({ routes: { ...ROUTES, 'sol-mini': mini }, settings: { availableModels: ['sol'] } }),
        spawnEvent('[model: sol-mini]\ngo'), LIST);
      await expectDeny(m.world({ settings: { availableModels: [] } }), spawnEvent('[model: sol]\ngo'), LIST);
      // Set to something that is not a list: refused, not read as no allowlist.
      await expectDeny(m.world({ settings: { availableModels: 'sol' } }), spawnEvent('[model: sol]\ngo'), LIST);
    });

    it('refuses the reviewer repros where Claude Code\'s fallback differs from what the hook set', async () => {
      const compute = { label: 'Compute alias', window: 500_000, advertise: true, identity: SOL };
      const lunaFast = { label: 'Luna fast', window: 272_000, advertise: true, identity: 'clodex:chatgpt:luna-fast' };
      // A prefix entry admits luna-fast in Claude Code; the tag's own id is not listed.
      await expectDeny(m.world({
        routes: { ...ROUTES, compute, 'luna-fast': lunaFast },
        settings: { availableModels: ['compute', 'luna'] },
        sessionModel: 'compute',
        env: { CLAUDE_CODE_SUBAGENT_MODEL: 'luna-fast' },
      }), spawnEvent('[model: sol]\ngo', { parentModel: 'compute' }), LIST, "add 'sol'");
      // Claude Code strips only a trailing [1m]: sol[2m] does not admit sol.
      await expectDeny(m.world({ settings: { availableModels: ['sol[2m]', 'luna'] } }), spawnEvent('[model: sol]\ngo'), LIST);
    });

    it('checks every source, managed policy included, and names the one that refuses', async () => {
      const policy = m.world({ settings: { availableModels: ['sol', 'luna'] }, sources: { policy: { availableModels: ['luna'] } } });
      await expectDeny(policy, spawnEvent('[model: sol]\ngo'), 'the managed (policy) availableModels setting');
      const split = m.world({ sources: { user: { availableModels: ['sol'] }, project: { availableModels: ['luna'] } } });
      await expectDeny(split, spawnEvent('[model: sol]\ngo'), 'the project availableModels setting');
      const both = m.world({ settings: { availableModels: ['sol'] }, sources: { flag: { availableModels: ['sol', 'luna'] } } });
      await expectRouted(both, spawnEvent('[model: sol]\ngo'), 'sol', 'go');
      expect(both.settingsReads).toEqual(expect.arrayContaining([
        undefined, { source: 'user' }, { source: 'project' }, { source: 'local' }, { source: 'flag' }, { source: 'policy' },
      ]));
    });

    it('refuses every tag while any source sets deniedModels, even an allowlisted one', async () => {
      const repro = m.world({ settings: { availableModels: ['sol', 'luna'] }, sources: { policy: { deniedModels: ['sol'] } } });
      await expectDeny(repro, spawnEvent('[model: sol]\ngo'), 'the managed (policy) settings set deniedModels', NOT_STARTED);
      await expectDeny(m.world({ sources: { local: { deniedModels: ['opus'] } } }), spawnEvent('[model: luna]\ngo'),
        'the local project settings set deniedModels');
      await expectDeny(m.world({ settings: { deniedModels: 'sol' } }), spawnEvent('[model: luna]\ngo'), DENIED);
      await expectRouted(m.world({ settings: { deniedModels: [] }, sources: { policy: { deniedModels: [] } } }),
        spawnEvent('[model: sol]\ngo'), 'sol', 'go');
    });

    it('refuses when any settings read fails or answers no settings object', async () => {
      const refused = m.world();
      refused.settingsThrow = true;
      await expectDeny(refused, spawnEvent('[model: sol]\ngo'), UNREADABLE, NOT_STARTED);
      const policyOnly = m.world();
      policyOnly.settingsThrow = ['policy'];
      await expectDeny(policyOnly, spawnEvent('[model: sol]\ngo'), UNREADABLE);
      for (const answer of [null, 'x', ['sol']]) {
        await expectDeny(m.world({ sources: { policy: answer } }), spawnEvent('[model: sol]\ngo'), UNREADABLE);
      }
    });

    it('holds an untagged new agent on a clodex route to the settings, and nothing else', async () => {
      const listed = m.world({ settings: { availableModels: ['luna'] } });
      await expectDeny(listed, workflowSpawn('go', { model: 'sol' }), LIST);
      await expectPassUnchanged(listed, workflowSpawn('go', { model: 'luna' }));
      await expectDeny(m.world({ sources: { policy: { deniedModels: ['x'] } } }), workflowSpawn('go', { model: 'sol' }), DENIED);
      const unreadable = m.world();
      unreadable.settingsThrow = true;
      await expectDeny(unreadable, workflowSpawn('go', { model: 'sol' }), UNREADABLE);
      // A Claude model is Claude Code's own business; a resumed agent is held to every rule
      // (claude-mod-hooks-resolve.test.ts).
      await expectPassUnchanged(listed, spawnEvent('go', { model: 'opus' }));
      await expectPassUnchanged(unreadable, spawnEvent('go', { model: 'opus' }));
      await expectPassUnchanged(m.world(), workflowSpawn('go', { model: 'sol' }));
    });

    it('describes each: the Workflow model, and only the models the settings admit', async () => {
      const workflow = await m.describe(m.world({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'luna' } }));
      expect(workflow).toContain(`${WORKFLOW} in this session: Workflow agents, and agents that other agents start, run on 'luna'`);
      expect(workflow).not.toContain("{ model: '<alias>' }");
      expect(workflow).toContain('- sol = ');
      const listed = await m.describe(m.world({ settings: { availableModels: ['luna'] } }));
      expect(listed).toContain('- luna = ');
      expect(listed).not.toContain('- sol = ');
      expect(await m.describe(m.world({ settings: { availableModels: [] } }))).toBe('BASE');
      expect(await m.describe(m.world({ sources: { policy: { deniedModels: ['x'] } } }))).toBe('BASE');
      const unreadable = m.world();
      unreadable.settingsThrow = true;
      expect(await m.describe(unreadable)).toBe('BASE');
    });
  });

  describe('roll call', () => {
    let newer: ReturnType<typeof mod>;
    let newerId: string;
    let outDir: string;
    const start = { source: 'startup' };
    /** One session.start chain through the given builds, outermost first. */
    const startChain = async (world: World, ...builds: Array<ReturnType<typeof mod>>): Promise<void> => {
      const [first, ...rest] = builds;
      if (!first) return;
      await first.drive('session.start', world, start, () => startChain(world, ...rest));
    };
    /** One tool.describe chain through the given builds, outermost first, over Claude Code's text. */
    const describeChain = async (world: World, ...builds: Array<ReturnType<typeof mod>>): Promise<string> => {
      const run = async (index: number): Promise<{ description: string }> => {
        const build = builds[index];
        if (!build) return { description: 'BASE' };
        const { result } = await build.drive('tool.describe', world, { tool: 'Agent' }, () => run(index + 1));
        return result as { description: string };
      };
      return (await run(0)).description;
    };
    /**
     * One agent.spawn chain through the given builds, outermost first: what reached Claude Code
     * (the spawn every build passed on), or the refusal.
     */
    const spawnChain = async (world: World, e: Event, ...builds: Array<ReturnType<typeof mod>>) => {
      let started: Event | undefined;
      const run = async (index: number, arg: Event): Promise<unknown> => {
        const build = builds[index];
        if (!build) {
          started = arg;
          return { agentId: 'a1', model: arg['model'] };
        }
        return (await build.drive('agent.spawn', world, arg, next => run(index + 1, next as Event))).result;
      };
      const result = await run(0, e);
      return { result, started };
    };
    const additions = (description: string): number => description.split('clodex-mod/1').length - 1;

    beforeAll(async () => {
      outDir = mkdtempSync(join(tmpdir(), 'clodex-mod-build-'));
      // Another build: the same mod with one file changed, as the next release that changes it ships.
      const source = join(outDir, 'source');
      for (const file of CLAUDE_MOD_FILES) {
        mkdirSync(join(source, file, '..'), { recursive: true });
        writeFileSync(join(source, file), readFileSync(join(import.meta.dirname, '..', 'claude-mod', file)));
      }
      appendFileSync(join(source, 'hooks', 'tag.ts'), '\n// another build\n');
      newerId = buildClaudeMod({ sourceDir: source, outDir: join(outDir, 'out') });
      const loaded = await import(
        /* @vite-ignore */ join(outDir, 'out', `clodex-${newerId}`, 'hooks', 'register.ts')
      ) as { register: RegisterFn };
      newer = mod(record(loaded.register), newerId);
    });

    afterAll(() => {
      rmSync(outDir, { recursive: true, force: true });
    });

    it('answers on entry to every hook, once, with its id and the bridge contract', async () => {
      for (const [event, e] of [
        ['tool.call', { prompt: 'go' }],
        ['tool.describe', { tool: 'Agent' }],
        ['agent.spawn', spawnEvent('go')],
        ['session.start', start],
        ['classic.PostModelSwitch', { to_model: 'luna' }],
      ] as const) {
        const world = newer.world({ id: 'aaaaaaaaaaaa', env: { CLODEX_MOD_LOADED: 'bbbbbbbbbbbb@1.0.0' } });
        await newer.drive(event, world, e as Event, () => ({ description: 'BASE' }));
        await newer.drive(event, world, e as Event, () => ({ description: 'BASE' }));
        expect(world.env.get('CLODEX_MOD_LOADED'), event).toBe(`bbbbbbbbbbbb@1.0.0 ${newerId}@1`);
      }
    });

    it('answers in a form the builds of clodex 2.23.0 read, which skip an entry without an @', async () => {
      // 2.23.0's reader, verbatim: a later build that wrote a bare id would never show itself to a
      // 2.23.0 build loaded beside it, which would then refuse every tag in the session.
      const read = (text: string | undefined): string[] => (text ?? '').split(' ').flatMap(entry => {
        const at = entry.indexOf('@');
        return at > 0 ? [entry.slice(0, at)] : [];
      });
      const world = newer.world({ env: { CLODEX_MOD_LOADED: 'bbbbbbbbbbbb@2.23.0' } });
      await newer.drive('session.start', world, start, () => undefined);
      expect(read(world.env.get('CLODEX_MOD_LOADED'))).toEqual(['bbbbbbbbbbbb', newerId]);
    });

    it('never routes while the build the environment names has not shown itself: it refuses tags with the restart command', async () => {
      for (const id of ['aaaaaaaaaaaa', null]) {
        // A live gateway, and this build already answered: still not the build the launcher named.
        const world = m.world({ id, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '400000', CLODEX_MOD_SEED: '400000' } });
        world.sessionModel = 'luna';
        await startChain(world, m);
        await expectDeny(world, spawnEvent('[model: sol]\ngo'), 'claude daemon stop --any', NOT_STARTED);
        await expectDeny(world, spawnEvent('go', { model: 'clodex:chatgpt:gpt-6.2-sol' }), 'claude daemon stop --any');
        // A legacy `model` becomes a tag, which its spawn then refuses with the same reason.
        const legacy = await m.agent(world, { prompt: 'go', model: 'sol' });
        expect(denyOf(legacy.spawn?.result)).toContain('claude daemon stop --any');
        await expectPassUnchanged(world, spawnEvent('go', { model: 'sol' }));
        expect(await m.describe(world)).toBe('BASE');
        expect(world.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')).toBe('400000');
      }
    });

    it('names a pane teammate as a cause only when the environment names no build at all', async () => {
      // A teammate Claude Code opens in its own tmux pane carries the mod but no CLODEX_MOD_ID: it is
      // told what works (in-process teammates), not only the background-session restart.
      for (const id of [null, '']) {
        const teammate = m.world({ id, data: 'unset', env: { HTTPS_PROXY: 'http://127.0.0.1:17645' } });
        await startChain(teammate, m);
        const unnamed = [
          await expectDeny(teammate, spawnEvent('[model: sol]\ngo'), NOT_STARTED),
          denyOf((await m.agent(teammate, { prompt: 'go', model: 'sol' })).spawn?.result),
          await expectDeny(teammate, spawnEvent('go', { model: 'clodex:chatgpt:gpt-6.2-sol' })),
        ];
        for (const text of unnamed) {
          expect(text).toContain('missing the settings of the clodex launch');
          expect(text).toContain('`teammateMode` to `in-process`');
          expect(text).toContain('claude daemon stop --any');
        }
      }
      // An environment naming another build keeps the background-restart text alone.
      const stale = m.world({ id: 'aaaaaaaaaaaa' });
      await startChain(stale, m);
      const text = await expectDeny(stale, spawnEvent('[model: sol]\ngo'), 'claude daemon stop --any');
      expect(text).toContain('did not come from the clodex launch that loaded this mod');
      expect(text).not.toContain('teammate');
    });

    it('names the managed copy and both remedies where managed settings allow only managed mods', async () => {
      const limit = (key: string, value: unknown) => ({ pluginConfigs: { [key]: { options: { allowManagedModsOnly: value } } } });
      // Claude Code's check reads only the full name; the older one alone changes nothing.
      const both = (older: unknown, full: unknown) => ({ pluginConfigs: {
        'sec-default@builtin': { options: { allowManagedModsOnly: older } },
        'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: full } },
      } });
      // Under that policy Claude Code runs no copy but a managed one: the named build is never coming.
      for (const policy of [
        limit('cc-plugin-sec-default@builtin', true),
        limit('cc-plugin-sec-default@builtin', 'on'),
        both(false, true),
      ]) {
        const world = m.world({ id: 'aaaaaaaaaaaa', sources: { policy } });
        await startChain(world, m);
        const texts = [
          await expectDeny(world, spawnEvent('[model: sol]\ngo'), NOT_STARTED),
          denyOf((await m.agent(world, { prompt: 'go', model: 'sol' })).spawn?.result),
          await expectDeny(world, spawnEvent('go', { model: 'clodex:chatgpt:gpt-6.2-sol' })),
        ];
        for (const text of texts) {
          expect(text, JSON.stringify(policy)).toContain('(allowManagedModsOnly), which is clodex\'s mod build '
            + `${CLAUDE_MOD_ID_PLACEHOLDER}, but this session's Claude Code process names build aaaaaaaaaaaa.`);
          // A warm background process from before an upgrade, or an out-of-date managed copy.
          expect(text).toContain('run `claude daemon stop --any`');
          expect(text).toContain('otherwise ask your administrator to install build aaaaaaaaaaaa');
          expect(text).not.toContain('teammate');
        }
      }
      // Off, set only outside managed settings, or unreadable: the background-restart text stands.
      const off = [
        m.world({ id: 'aaaaaaaaaaaa', sources: { policy: limit('cc-plugin-sec-default@builtin', false) } }),
        m.world({ id: 'aaaaaaaaaaaa', sources: { policy: both(true, false) } }),
        m.world({ id: 'aaaaaaaaaaaa', sources: { policy: limit('sec-default@builtin', true) } }),
        m.world({ id: 'aaaaaaaaaaaa', sources: { policy: limit('cc-plugin-sec-default@builtin', null) } }),
        m.world({ id: 'aaaaaaaaaaaa', sources: { policy: { pluginConfigs: {} } } }),
        m.world({ id: 'aaaaaaaaaaaa', sources: { user: limit('cc-plugin-sec-default@builtin', true) } }),
        m.world({ id: 'aaaaaaaaaaaa', settings: limit('cc-plugin-sec-default@builtin', true) }),
      ];
      const unreadable = m.world({ id: 'aaaaaaaaaaaa', sources: { policy: limit('cc-plugin-sec-default@builtin', true) } });
      unreadable.settingsThrow = ['policy'];
      for (const world of [...off, unreadable]) {
        await startChain(world, m);
        const text = await expectDeny(world, spawnEvent('[model: sol]\ngo'), 'claude daemon stop --any');
        expect(text).not.toContain('allowManagedModsOnly');
        expect(text).not.toContain('administrator');
      }
      // A session no clodex launch named a build for keeps its own text under the policy too.
      const teammate = m.world({ id: null, data: 'unset', sources: { policy: limit('cc-plugin-sec-default@builtin', true) } });
      await startChain(teammate, m);
      expect(await expectDeny(teammate, spawnEvent('[model: sol]\ngo'))).toContain('`teammateMode` to `in-process`');
    });

    it('refuses a tag with the restart command when the environment names no gateway', async () => {
      for (const id of ['aaaaaaaaaaaa', null]) {
        const world = m.world({ id, data: 'unset' });
        await startChain(world, m);
        await expectDeny(world, spawnEvent('[model: sol]\ngo'), 'claude daemon stop --any', NOT_STARTED);
      }
    });

    it('leaves the session to the named build once it has shown itself, older or newer, in either order', async () => {
      const builds: Array<[ReturnType<typeof mod>, string]> = [[m, CLAUDE_MOD_ID_PLACEHOLDER], [newer, newerId]];
      for (const [named, namedId] of builds) {
        const other = named === m ? newer : m;
        for (const order of [[m, newer], [newer, m]]) {
          const world = named.world({ id: namedId });
          await startChain(world, ...order);
          await expectRoutedWith(named, world, 'sol');
          const e = spawnEvent('[model: sol]\ngo');
          expect((await other.spawn(world, e)).next.calls[0]).toBe(e);
          expect(await other.describe(world)).toBe('BASE');
        }
      }
    });

    // The named build is loaded late: its own session.start comes after hooks of the session's
    // other builds have run, and is waited for by nothing.
    it('interleaving 1: an unnamed build runs before the named build has shown itself, then after', async () => {
      for (const order of [[m, newer], [newer, m]] as const) {
        const world = newer.world();
        // Only the unnamed build was there when the session started.
        await startChain(world, m);
        // Its spawn hook first, alone: the named build has not been seen, so the tag is refused.
        await expectDeny(world, spawnEvent('[model: sol]\ngo'), 'claude daemon stop --any');
        expect(await m.describe(world)).toBe('BASE');
        // Then a description through both, in this order: exactly one addition, the named build's.
        const description = await describeChain(world, ...order);
        expect(additions(description)).toBe(1);
        expect(description).toContain('- sol = ');
        // From then on the unnamed build stays out, and the tag is routed exactly once.
        const { result, started } = await spawnChain(world, spawnEvent('[model: sol]\ngo'), ...order);
        expect(result).not.toHaveProperty('deny');
        expect(started).toEqual(spawnEvent('go', { model: 'sol' }));
      }
    });

    // The named build's hooks fire before its own session.start answers: its first hook shows it.
    it('interleaving 2: the named build is registered and fires before its session.start', async () => {
      for (const order of [[m, newer], [newer, m]] as const) {
        const world = newer.world();
        await startChain(world, m);
        expect(world.env.get('CLODEX_MOD_LOADED')).toBe(`${CLAUDE_MOD_ID_PLACEHOLDER}@1`);
        // The description chain through both builds, before the named build's session.start.
        expect(additions(await describeChain(world, ...order))).toBe(1);
        // A spawn chain through both before its session.start: one route, the tag stripped once.
        const fresh = newer.world();
        await startChain(fresh, m);
        const { result, started } = await spawnChain(fresh, spawnEvent('[model: sol]\ngo'), ...order);
        if (order[0] === m) {
          // The unnamed build is outermost and the named one has not shown itself yet: refused, never
          // routed twice and never passed on with its tag.
          expect(denyOf(result)).toContain('claude daemon stop --any');
          expect(started).toBeUndefined();
        } else {
          expect(result).not.toHaveProperty('deny');
          expect(started).toEqual(spawnEvent('go', { model: 'sol' }));
        }
        // Its late session.start changes nothing.
        await startChain(fresh, newer);
        const again = await spawnChain(fresh, spawnEvent('[model: sol]\ngo'), ...order);
        expect(again.started).toEqual(spawnEvent('go', { model: 'sol' }));
      }
    });

  });

  describe('the built mod', () => {
    let built: ReturnType<typeof mod>;
    let builtId: string;
    let outDir: string;

    beforeAll(async () => {
      outDir = mkdtempSync(join(tmpdir(), 'clodex-mod-build-'));
      builtId = buildClaudeMod({ outDir });
      const loaded = await import(
        /* @vite-ignore */ join(outDir, `clodex-${builtId}`, 'hooks', 'register.ts')
      ) as { register: RegisterFn };
      built = mod(record(loaded.register), builtId);
    });

    afterAll(() => {
      rmSync(outDir, { recursive: true, force: true });
    });

    it('answers to its stamped id and not to the placeholder', async () => {
      expect(builtId).toMatch(/^[0-9a-f]{12}$/);
      await expectRoutedWith(built, built.world(), 'sol');
      const placeholder = built.world({
        id: CLAUDE_MOD_ID_PLACEHOLDER,
        env: { CLODEX_MOD_LOADED: `${CLAUDE_MOD_ID_PLACEHOLDER}@1` },
      });
      const e = spawnEvent('[model: sol]\ngo');
      const { next } = await built.spawn(placeholder, e);
      expect(next.calls[0]).toBe(e);
      expect(placeholder.env.get('CLODEX_MOD_LOADED')).toContain(`${builtId}@`);
    });
  });
});

async function expectRoutedWith(harness: ReturnType<typeof mod>, world: World, key: string): Promise<void> {
  const e = spawnEvent(`[model: ${key}]\ngo`);
  const { result, next } = await harness.spawn(world, e);
  expect(result).not.toHaveProperty('deny');
  expect(next.calls).toEqual([{ ...e, model: key, prompt: 'go' }]);
}
