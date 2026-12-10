// The gateway's tag backstop scored against real Claude Code traffic: 198 `-p` runs on Claude
// Code 2.1.324 and 2.1.340, 33 scenarios, each with no mod, with a prototype routing mod, and with
// it inert.
// The requests are projected to what the rule and the labels need (fixtures/tag-backstop/
// project.mjs). The labels are hand-written per scripted agent in corpus-labels.json, before any
// rule ran: a request is a positive when its agent was tagged by the script AND its wire model is
// not a clodex route, so nothing routed it. A request that delivers the script's tagged later
// message to an agent (a SendMessage) is positive on the same condition.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tagBackstopRefusal } from '../src/model-refusals.js';

interface ProjectedRequest {
  version: string;
  modState: 'absent' | 'present' | 'inert';
  scenario: string;
  request: string;
  agent: boolean;
  model: unknown;
  markers: string[];
  messages: unknown[];
}
interface MarkerLabel { tagged: boolean; fork: boolean; inherits?: string[]; taggedFollowUp?: string }

const dir = join(import.meta.dirname, 'fixtures', 'tag-backstop');
const corpus = JSON.parse(readFileSync(join(dir, 'corpus-projection.json'), 'utf8')) as ProjectedRequest[];
const labels = (JSON.parse(readFileSync(join(dir, 'corpus-labels.json'), 'utf8')) as {
  scenarios: Record<string, { markers: Record<string, MarkerLabel> }>;
}).scenarios;

/** The wire models of the harness's clodex routes. */
const ROUTED = /^(sol|luna|clodex:)/;

/** The harness gateway's route lookup: each routed wire model is its own route. */
const harnessRoute = (id: string): string | undefined => (ROUTED.test(id) ? id : undefined);

/** The scripted agent a request belongs to: a fork's own marker wins over its parent's. */
function ownMarker(request: ProjectedRequest): string | undefined {
  const marks = labels[request.scenario]!.markers;
  const found = request.markers.filter(m => m in marks);
  if (!request.agent || found.length === 0) return undefined;
  const inherited = new Set(found.flatMap(m => marks[m]!.inherits ?? []));
  const mine = found.filter(m => !inherited.has(m));
  return mine.length > 0 ? mine.at(-1) : found.at(-1);
}

/** The text of the request's latest user message, tool results excluded. */
function latestUserText(request: ProjectedRequest): string {
  const latest = [...request.messages as Array<{ role: string; content: unknown }>].reverse().find(m => m.role === 'user');
  if (!latest) return '';
  if (typeof latest.content === 'string') return latest.content;
  return (latest.content as Array<{ type: string; text?: string }>)
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n');
}

/** Whether this request delivers the scripted tagged later message to its agent. */
function carriesTaggedFollowUp(request: ProjectedRequest, label: MarkerLabel): boolean {
  return label.taggedFollowUp !== undefined && latestUserText(request).includes(label.taggedFollowUp);
}

function truth(request: ProjectedRequest): boolean {
  const own = ownMarker(request);
  if (own === undefined || ROUTED.test(String(request.model))) return false;
  const label = labels[request.scenario]!.markers[own]!;
  return label.tagged || carriesTaggedFollowUp(request, label);
}

function refused(request: ProjectedRequest): boolean {
  const headers = request.agent ? { 'x-claude-code-agent-id': 'a4aa0e2850d1d0a1d' } : {};
  return tagBackstopRefusal({ model: request.model, messages: request.messages }, 'messages', headers, harnessRoute) !== undefined;
}

const scored = corpus.map(request => ({ request, truth: truth(request), refused: refused(request) }));

describe('tag backstop over the captured corpus', () => {
  it.each(['2.1.324', '2.1.340'])('%s: no false positive, and misses only the known shapes', version => {
    const rows = scored.filter(row => row.request.version === version);
    expect(rows).toHaveLength(637);
    const falsePositives = rows.filter(row => row.refused && !row.truth);
    const falseNegatives = rows.filter(row => !row.refused && row.truth);
    const truePositives = rows.filter(row => row.refused && row.truth);

    expect(falsePositives.map(row => `${row.request.modState}-${row.request.scenario}/${row.request.request}`)).toEqual([]);
    expect(truePositives).toHaveLength(152);
    // Prompts whose tag follows blank lines (`blank`, `blankcrlf`) are caught like any other: the
    // tag is the first non-blank line.
    for (const [scenario, marker] of [['blank', 'MARK_b1'], ['blankcrlf', 'MARK_b3']]) {
      const tagged = rows.filter(row => row.request.scenario === scenario && ownMarker(row.request) === marker && row.truth);
      expect(tagged.length, scenario).toBeGreaterThan(0);
      for (const row of tagged) expect(row.refused, `${scenario}/${row.request.request}`).toBe(true);
    }
    // The one known miss, with no mod to consume the tag: a workflow agent() whose prompt is
    // tagged. Catching it means reading inside the workflow frame, which rejected routed agents
    // before.
    expect(falseNegatives).toHaveLength(6);
    for (const row of falseNegatives) {
      expect([row.request.scenario, ownMarker(row.request)]).toEqual(['wf', 'MARK_w1']);
      expect(row.request.modState).not.toBe('present');
    }
    // Nothing a mod already routed to a clodex model is refused.
    expect(rows.filter(row => row.refused && ROUTED.test(String(row.request.model)))).toEqual([]);
  });

  it('a tagged later message to an untagged agent is refused when no mod routed it', () => {
    // res-plain-tag: the agent started untagged on the session model; the coordinator's later
    // message opens with [model: sol]. With the mod present, the mod denies it before any request.
    for (const modState of ['absent', 'inert'] as const) {
      const rows = scored.filter(row => (
        row.request.scenario === 'res-plain-tag' && row.request.modState === modState
        && carriesTaggedFollowUp(row.request, labels['res-plain-tag']!.markers.MARK_r3!)
      ));
      expect(rows.map(row => `${row.request.version}/${row.request.request}`), modState)
        .toEqual(['2.1.324/req-007.json', '2.1.340/req-007.json']);
      for (const row of rows) expect(row.refused, `${modState} ${row.request.version}`).toBe(true);
    }
    // An agent the mod routed to sol, told again to use sol, is served.
    const routed = scored.filter(row => (
      row.request.scenario === 'res-tag-tag' && row.request.modState === 'present'
      && carriesTaggedFollowUp(row.request, labels['res-tag-tag']!.markers.MARK_r2!)
    ));
    expect(routed).toHaveLength(2);
    for (const row of routed) {
      expect(row.request.model).toBe('sol');
      expect(row.refused).toBe(false);
    }
  });

  it('a routed agent whose prompt quotes a tagged fork block is served', () => {
    // The agent was routed (its tag consumed) and its remaining prompt quotes a fork frame whose
    // sample directive begins with [model: sol]. Quoted text is not a fork.
    const rows = scored.filter(row => row.request.scenario === 'sol-quoted-routed' && row.request.modState === 'present');
    const agentRows = rows.filter(row => ownMarker(row.request) === 'MARK_q1');
    expect(agentRows.length).toBeGreaterThan(0);
    for (const row of agentRows) {
      expect(row.request.model).toBe('sol');
      expect(row.refused, row.request.request).toBe(false);
    }
  });

  it('a real tagged fork behind a quoted fork block in the first message is refused', () => {
    // The user's first message opens with a quoted fork frame; the real fork comes later and its
    // directive is tagged. The rule reads the fork's Agent-call prompt, not the quoted block.
    for (const modState of ['absent', 'inert'] as const) {
      const forkRows = scored.filter(row => (
        row.request.scenario === 'sol-quoted-fork'
        && row.request.modState === modState
        && ownMarker(row.request) === 'MARK_q2'
      ));
      expect(forkRows.length, modState).toBeGreaterThan(0);
      for (const row of forkRows) {
        expect(row.request.model, modState).not.toMatch(ROUTED);
        expect(row.refused, `${modState} ${row.request.version} ${row.request.request}`).toBe(true);
      }
    }
  });

  it('refuses nothing that is not an agent request', () => {
    const mainLoop = scored.filter(row => !row.request.agent);
    expect(mainLoop.length).toBeGreaterThan(0);
    // The umain scenario's own first line is a tag; the main loop is never refused for it.
    expect(mainLoop.some(row => row.request.scenario === 'umain')).toBe(true);
    expect(mainLoop.filter(row => row.refused)).toEqual([]);
  });
});
