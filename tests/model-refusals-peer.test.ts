// The gateway's follow-up rule on another agent's message: Claude Code delivers a SendMessage from
// one agent to another inside its peer frame, around an agent-message wrapper, bare or queued in a
// reminder. The rule must read the tag on the message's first line there as it does in the
// coordinator's frame. Frames are Claude Code's literal text (tests/helpers/claude-code-delivery.ts).

import { describe, expect, it } from 'vitest';
import { tagBackstopRefusal } from '../src/model-refusals.js';
import {
  agentMessage,
  PEER_HINT_HOST,
  PEER_NOTE_SESSION,
  PEER_OPENING,
  PEER_OPENING_LEGACY,
  peerFrame,
} from './helpers/claude-code-delivery.js';

const AGENT = { 'x-claude-code-agent-id': 'a4aa0e2850d1d0a1d' };
/** The gateway's route lookup: `sol` and `luna` are routes of their own. */
const identify = (id: string): string | undefined => (['sol', 'luna'].includes(id) ? id : undefined);

/** The refusal for a later message to a `luna` agent, given the latest user message's text blocks. */
function refusal(...texts: string[]): string | undefined {
  return tagBackstopRefusal({
    model: 'luna',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Review the diff.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, ...texts.map(text => ({ type: 'text', text }))] },
    ],
  }, 'messages', AGENT, identify);
}

const MOVED = "clodex refused this message to an agent that runs on 'luna': it opens with a [model: sol] routing tag";
const reminder = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;

describe('tag backstop on another agent\'s message', () => {
  it('refuses a peer-framed message tagged for another model, in every frame Claude Code writes', () => {
    const tagged = agentMessage('[model: sol]\nNow check the tests.');
    const shapes = [
      peerFrame(tagged),
      peerFrame(tagged, { opening: PEER_OPENING, note: PEER_NOTE_SESSION, hint: '' }),
      peerFrame(tagged, { opening: PEER_OPENING_LEGACY, hint: PEER_HINT_HOST }),
      reminder(peerFrame(tagged)),
      tagged,
    ];
    for (const text of shapes) expect(refusal(text), text).toContain(MOVED);
    expect(refusal(peerFrame(agentMessage('[model: sol] now\nGo.')))).toContain("clodex did not deliver this message to an agent that runs on 'luna'");
  });

  it('serves a peer-framed message tagged for the agent\'s own model, and an untagged one', () => {
    expect(refusal(peerFrame(agentMessage('[model: luna]\nNow check the tests.')))).toBeUndefined();
    expect(refusal(peerFrame(agentMessage('Now check the tests.')))).toBeUndefined();
    expect(refusal(reminder(peerFrame(agentMessage('[model: luna]\nGo.'))))).toBeUndefined();
  });

  it('does not unwrap text that only looks like a peer frame or an agent message', () => {
    const lookalikes = [
      // The opening and the wrapper without the note: not a frame, so its first line is the opening.
      `Another Claude session sent a message while you were working:\n${agentMessage('[model: sol]\nGo.')}`,
      // The right frame with its hint's last word in another case: the ending text decides.
      peerFrame(agentMessage('[model: sol]\nGo.')).replace(/address\)\.$/, 'ADDRESS).'),
      '<agent-message from="agent-a1">[model: sol]\nGo.\n</agent-message>',
      '<agent-message from="agent-a1">\n[model: sol]\nGo.',
      '<agent-message>\n[model: sol]\nGo.\n</agent-message>',
      '<agent-message from="agent-a1" to="agent-b2">\n[model: sol]\nGo.\n</agent-message>',
      // A reminder that is not a delivery is not a message to the agent.
      reminder('[model: sol]\nGo.'),
    ];
    for (const text of lookalikes) expect(refusal(text), text).toBeUndefined();
  });
});

describe('tag backstop cause', () => {
  const tagged = (prompt: string) => ({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  });
  const CAUSE = 'Claude Code here runs only mods your organization\'s managed settings enable (allowManagedModsOnly).';

  it('names what managed settings say about the mod when a tag went unread', () => {
    const asked: string[] = [];
    const cause = () => { asked.push('asked'); return CAUSE; };
    const text = tagBackstopRefusal(tagged('[model: sol]\ngo'), 'messages', AGENT, identify, cause);
    expect(text).toContain(`instead. ${CAUSE} The agent was NOT started.`);
    expect(tagBackstopRefusal(tagged('[model: sol]\ngo'), 'messages', AGENT, identify, () => null))
      .toContain("instead. The agent was NOT started.");
    // Only an unread tag asks: an untagged or malformed prompt never reads the managed settings.
    asked.length = 0;
    expect(tagBackstopRefusal(tagged('go'), 'messages', AGENT, identify, cause)).toBeUndefined();
    expect(tagBackstopRefusal(tagged('[model: ]\ngo'), 'messages', AGENT, identify, cause)).not.toContain(CAUSE);
    expect(asked).toEqual([]);
  });
});
