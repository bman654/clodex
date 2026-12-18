// The context guard sizes a request from the provider's count for the longest earlier request it
// extends, plus a local estimate of what came after.
import { describe, expect, it } from 'vitest';
import { estimateAnthropicInputTokens } from '../src/anthropic-endpoints.js';
import { ContextAnchors } from '../src/context-guard-anchor.js';

const pad = (tokens: number) => 'x'.repeat(tokens * 4);
const system = [{ type: 'text', text: 'You are Claude Code.' }];
const tools = [{ name: 'Bash', input_schema: { type: 'object' } }];
const toolUse = (id: string) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] });
const toolResult = (id: string, tokens: number) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: pad(tokens) }] });

const first = { system, tools, messages: [{ role: 'user', content: pad(40_000) }] };
const second = { system, tools, messages: [...first.messages, toolUse('t1'), toolResult('t1', 30_000)] };
const third = { system, tools, messages: [...second.messages, toolUse('t2'), toolResult('t2', 5_000)] };
const after = (body: { messages: unknown[] }, from: number) => estimateAnthropicInputTokens({ messages: body.messages.slice(from) });

describe('ContextAnchors', () => {
  it('has nothing to anchor on before a response reports a count', () => {
    const anchors = new ContextAnchors();
    expect(anchors.anchor('route', first).anchoredTokens).toBeUndefined();
    expect(anchors.anchor('route', second).anchoredTokens).toBeUndefined();
  });

  it('adds a local estimate of the newer messages to the provider\'s count', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', first).record(9_000);
    expect(anchors.anchor('route', second).anchoredTokens).toBe(9_000 + after(second, 1));
  });

  it('anchors a resent request on its own count', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', second).record(52_000);
    expect(anchors.anchor('route', second).anchoredTokens).toBe(52_000);
  });

  it('uses the longest recorded prefix', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', first).record(9_000);
    anchors.anchor('route', second).record(52_000);
    expect(anchors.anchor('route', third).anchoredTokens).toBe(52_000 + after(third, 3));
  });

  it('still matches when Claude Code has moved its cache_control markers', () => {
    const anchors = new ContextAnchors();
    const marked = {
      ...first,
      messages: [{ role: 'user', content: [{ type: 'text', text: pad(40_000), cache_control: { type: 'ephemeral' } }] }],
    };
    anchors.anchor('route', marked).record(9_000);
    const unmarked = {
      ...second,
      messages: [{ role: 'user', content: [{ type: 'text', text: pad(40_000) }] }, ...second.messages.slice(1)],
    };
    expect(anchors.anchor('route', unmarked).anchoredTokens).toBe(9_000 + after(unmarked, 1));
  });

  // Every round of a tool loop: the newest message is a tool result carrying the cache marker, and
  // the next request sends it without one.
  it('still matches a tool result once Claude Code has moved its cache marker on', () => {
    const anchors = new ContextAnchors();
    const marked = { ...second, messages: [...second.messages.slice(0, 2), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: pad(30_000), cache_control: { type: 'ephemeral' } }] }] };
    anchors.anchor('route', marked).record(41_000);
    expect(anchors.anchor('route', third).anchoredTokens).toBe(41_000 + after(third, 3));
  });

  // Captured from Claude Code 2.1.348: its newest message goes out as one text block carrying a
  // cache marker, then as a plain string in the next request.
  it('still matches a message sent as one text block, then as a plain string', () => {
    const anchors = new ContextAnchors();
    const reminder = 'SessionStart:startup hook success';
    const asBlock = { ...first, messages: [...first.messages, { role: 'system', content: [{ type: 'text', text: reminder, cache_control: { type: 'ephemeral' } }] }] };
    anchors.anchor('route', asBlock).record(9_000);
    const later = { ...first, messages: [...first.messages, { role: 'system', content: reminder }, toolUse('t1'), toolResult('t1', 1_000)] };
    expect(anchors.anchor('route', later).anchoredTokens).toBe(9_000 + after(later, 2));
    // Two blocks, or a block with more than text, are not the string.
    const twoBlocks = { ...first, messages: [...first.messages, { role: 'system', content: [{ type: 'text', text: 'Session' }, { type: 'text', text: 'Start:startup hook success' }] }] };
    const otherText = { ...first, messages: [...first.messages, { role: 'system', content: 'SessionStart:startup hook failed' }] };
    expect(anchors.anchor('route', { ...twoBlocks, messages: [...twoBlocks.messages, toolUse('t1')] }).anchoredTokens).toBeUndefined();
    expect(anchors.anchor('route', { ...otherText, messages: [...otherText.messages, toolUse('t1')] }).anchoredTokens).toBeUndefined();
    const cited = { ...first, messages: [...first.messages, { role: 'system', content: [{ type: 'text', text: reminder, citations: [{ cited_text: 'x' }] }] }] };
    anchors.anchor('route', cited).record(9_500);
    const plain = { ...first, messages: [...first.messages, { role: 'system', content: reminder }] };
    expect(anchors.anchor('route', { ...plain, messages: [...plain.messages, toolUse('t2')] }).anchoredTokens)
      .toBe(9_000 + after({ messages: [...plain.messages, toolUse('t2')] }, 2));
    // The rule is for a message's own content, not content nested in one of its blocks.
    const nestedBlock = { ...first, messages: [...first.messages, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: [{ type: 'text', text: 'out' }] }] }] };
    anchors.anchor('route', nestedBlock).record(9_700);
    const nestedString = { ...first, messages: [...first.messages, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: 'out' }] }, toolUse('t3')] };
    expect(anchors.anchor('route', nestedString).anchoredTokens).toBeUndefined();
  });

  it('does not anchor a request whose earlier messages changed (a compaction, an edit)', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', second).record(52_000);
    const compacted = { ...third, messages: [{ role: 'user', content: 'summary' }, ...third.messages.slice(1)] };
    expect(anchors.anchor('route', compacted).anchoredTokens).toBeUndefined();
    // With an older anchor still matching, that one is used.
    anchors.anchor('route', first).record(9_000);
    const edited = { ...third, messages: [...first.messages, toolUse('t1'), toolResult('t1', 1), ...third.messages.slice(3)] };
    expect(anchors.anchor('route', edited).anchoredTokens).toBe(9_000 + after(edited, 1));
  });

  it('keeps counts per route', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route-a', first).record(9_000);
    expect(anchors.anchor('route-b', second).anchoredTokens).toBeUndefined();
  });

  it('adds a change in the system prompt and tools to the count', () => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', first).record(9_000);
    const moreTools = { ...second, tools: [...tools, { name: 'Read', input_schema: { type: 'object', description: pad(2_000) } }] };
    const growth = estimateAnthropicInputTokens({ system, tools: moreTools.tools }) - estimateAnthropicInputTokens({ system, tools });
    expect(growth).toBeGreaterThan(1_900);
    expect(anchors.anchor('route', moreTools).anchoredTokens).toBe(9_000 + after(second, 1) + growth);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('records no count of %s', count => {
    const anchors = new ContextAnchors();
    anchors.anchor('route', first).record(count);
    expect(anchors.anchor('route', second).anchoredTokens).toBeUndefined();
  });

  it('forgets the least recently recorded anchor past its capacity', () => {
    const anchors = new ContextAnchors(2);
    anchors.anchor('a', first).record(1_000);
    anchors.anchor('b', first).record(2_000);
    anchors.anchor('a', first).record(1_500);
    anchors.anchor('c', first).record(3_000);
    expect(anchors.anchor('a', first).anchoredTokens).toBe(1_500);
    expect(anchors.anchor('b', first).anchoredTokens).toBeUndefined();
    expect(anchors.anchor('c', first).anchoredTokens).toBe(3_000);
  });
});

describe('estimateAnthropicInputTokens', () => {
  it('leaves thinking signatures out and keeps the thinking text', () => {
    const thinking = (signature?: string) => ({
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: pad(100), ...(signature === undefined ? {} : { signature }) }] }],
    });
    const envelope = `clodex:openai-thinking:v1:${JSON.stringify({ parts: [{ itemId: 'rs_1', text: pad(100), encryptedContent: 'g'.repeat(40_000) }] })}`;
    expect(estimateAnthropicInputTokens(thinking(envelope))).toBe(estimateAnthropicInputTokens(thinking()));
    expect(estimateAnthropicInputTokens(thinking('EqQBCkYIBxgC'))).toBe(estimateAnthropicInputTokens(thinking()));
    expect(estimateAnthropicInputTokens(thinking())).toBeGreaterThan(100);
    // Only an assistant's own thinking blocks lose their signature: not a block of another kind,
    // not a user message, and not data shaped like one inside a tool call's input.
    const long = 'g'.repeat(4_000);
    const other = { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hi', signature: long }] }] };
    const fromUser = { messages: [{ role: 'user', content: [{ type: 'thinking', thinking: 'hi', signature: long }] }] };
    const inToolInput = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'mcp', input: { type: 'thinking', signature: long } }] }] };
    for (const body of [other, fromUser, inToolInput]) expect(estimateAnthropicInputTokens(body)).toBeGreaterThan(1_000);
  });
});
