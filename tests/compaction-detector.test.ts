import http from 'node:http';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { installParentNoticeSink } from '../src/parent-notice.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import {
  resetCompactPromptDriftWarningsForTests,
  translateRequest,
  type AnthropicRequest,
} from '../src/sdk-adapter.js';
import { startFakeOpenAiUpstream } from './helpers/fake-openai-upstream.js';

// The text rule: how clodex recognises a compaction request that does not carry Claude Code's
// `x-claude-code-compaction` header (tests/compaction-header.test.ts covers the header).
//
// Projections of compaction requests captured from real Claude Code runs against a fake upstream:
// the last three messages, with text trimmed. A compaction block keeps its opening paragraph and
// everything from its closing REMINDER line on; the instructions between are elided. Four
// projections do not keep every tool block — d208-none-sl-B5main/req-005, d3-208-B2-plan/req-018,
// b337-none-sl-B6main/req-017 and req-020: some tool results answer calls outside the
// three-message window, and some calls have no result in it. The text rule reads only the final
// user turn's text, so that does not change what these tests exercise. The `ordinary` requests
// are prompts that quote the compaction markers and ask for a tool.
interface CapturedRequest {
  version: string;
  capture: string;
  why?: string;
  body: AnthropicRequest;
}
const fixtures = JSON.parse(readFileSync(
  new URL('./fixtures/claude-code-compaction-requests.json', import.meta.url),
  'utf8',
)) as { compaction: CapturedRequest[]; ordinary: CapturedRequest[] };
// What Claude Code appends after the closing line, verbatim from its bundles.
const suffixes = (JSON.parse(readFileSync(
  new URL('./fixtures/claude-code-compaction-suffixes.json', import.meta.url),
  'utf8',
)) as { suffixes: Array<{ name: string; versions: string[]; text: string }> }).suffixes;

type Message = AnthropicRequest['messages'][number];

const tools = [
  { name: 'Bash', input_schema: { type: 'object' } },
  { name: 'Read', input_schema: { type: 'object' } },
];
const SYNTHETIC_TRAILING_SYSTEM: Message = {
  role: 'system',
  content: 'Available agent types for the Agent tool: general-purpose.',
};

interface Shape { name: string; diagnostics: boolean; trailingSystem: boolean }
const ENDPOINT_SHAPE: Shape = { name: 'endpoint', diagnostics: false, trailingSystem: false };
const FIRST_PARTY_SHAPES: Shape[] = [
  { name: 'diagnostics', diagnostics: true, trailingSystem: false },
  { name: 'trailing system', diagnostics: false, trailingSystem: true },
  { name: 'diagnostics + trailing system', diagnostics: true, trailingSystem: true },
];

/**
 * Re-shape a captured request: Claude Code 2.1.286+ adds `diagnostics` to every request to a
 * first-party base URL (proxy mode), and often appends a `system` message after the last turn.
 */
function shaped(body: AnthropicRequest, shape: Shape): AnthropicRequest {
  const messages = [...body.messages];
  const trailing: Message[] = [];
  while (messages.at(-1)?.role === 'system') trailing.unshift(messages.pop()!);
  if (shape.trailingSystem) messages.push(...(trailing.length > 0 ? trailing : [SYNTHETIC_TRAILING_SYSTEM]));
  const { diagnostics: _captured, ...rest } = body;
  return {
    ...rest,
    messages,
    ...(shape.diagnostics ? { diagnostics: { previous_message_id: 'msg_3' } } : {}),
    tools,
    tool_choice: { type: 'auto' },
  };
}

function toolChoiceFor(body: AnthropicRequest) {
  return translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true }).toolChoice;
}

function compactionText(body: AnthropicRequest): string {
  const content = body.messages.filter(message => message.role === 'user').at(-1)!.content;
  const texts = typeof content === 'string'
    ? [content]
    : content.filter(block => block.type === 'text').map(block => block.text ?? '');
  return texts.find(text => text.startsWith('CRITICAL: Respond with TEXT ONLY.'))!;
}

function withCompactionText(body: AnthropicRequest, text: string): AnthropicRequest {
  const lastUser = body.messages.map(message => message.role).lastIndexOf('user');
  return {
    ...body,
    messages: body.messages.map((message, index) => {
      if (index !== lastUser) return message;
      if (typeof message.content === 'string') return { ...message, content: text };
      return {
        ...message,
        content: message.content.map(block =>
          block.type === 'text' && block.text?.startsWith('CRITICAL: Respond with TEXT ONLY.')
            ? { ...block, text }
            : block),
      };
    }),
  };
}

const ALL_SHAPES = [ENDPOINT_SHAPE, ...FIRST_PARTY_SHAPES];
const compactionCases = fixtures.compaction.flatMap(fixture =>
  ALL_SHAPES.map(shape => ({ label: `${fixture.version} ${fixture.capture} (${shape.name})`, fixture, shape })));

describe('Claude Code compaction requests are sent with tools disabled', () => {
  it('includes captures where the carried-marker reminder came before the prompt or after the turn', () => {
    const captures = fixtures.compaction.map(fixture => fixture.capture);
    expect(captures.filter(capture => capture.startsWith('reminder-'))).toHaveLength(4);
  });

  it('covers each release the detector has to recognise, in both captured shapes', () => {
    expect([...new Set(fixtures.compaction.map(fixture => fixture.version))])
      .toEqual(['2.1.208', '2.1.286', '2.1.337', '2.1.340']);
    expect(fixtures.compaction.some(fixture => fixture.body.diagnostics !== undefined)).toBe(true);
    expect(fixtures.compaction.some(fixture => fixture.body.messages.at(-1)?.role === 'system')).toBe(true);
  });

  it.each(compactionCases)('$label', ({ fixture, shape }) => {
    expect(toolChoiceFor(shaped(fixture.body, shape))).toBe('none');
  });

  // Variants Claude Code builds but no capture holds, taken from its bundles: the reply shape is a
  // parameter, and compaction appends paragraphs after the closing line.
  const base = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;
  const baseText = compactionText(base.body);
  const ANALYSIS_SHAPE = 'an <analysis> block followed by a <summary> block';
  const byName = (name: string) => suffixes.find(suffix => suffix.name === name)!.text;
  const bundleVariants: Array<[string, string]> = [
    ['the summary-only reply shape', baseText.replaceAll(ANALYSIS_SHAPE, 'a <summary> block')],
    ...suffixes.map(({ name, text }): [string, string] => [`then: ${name}`, baseText + text]),
    // The order the reactive builder appends them in, every optional paragraph present.
    ['then: every reactive paragraph, in order', baseText + byName('tool results left out')
      + byName('asking once more for the summary')
      + byName('marker line <artifact-content-authored-by-others/>')
      + byName('marker line <remote-control-device-report/>')],
  ];
  it('takes every appended paragraph from the bundles', () => {
    expect(suffixes.map(suffix => suffix.name)).toHaveLength(9);
    for (const { text } of suffixes) expect(text.startsWith('\n\n')).toBe(true);
  });
  it.each(bundleVariants.flatMap(([name, text]) =>
    FIRST_PARTY_SHAPES.map(shape => ({ label: `${name} (${shape.name})`, text, shape }))))(
    'recognises $label',
    ({ text, shape }) => {
      expect(text).not.toBe(baseText);
      expect(toolChoiceFor(shaped(withCompactionText(base.body, text), shape))).toBe('none');
    },
  );
});

describe('prompts that only quote the compaction prompt keep their tools', () => {
  // The bare endpoint shape is left to the original rule, which predates this check and matches
  // any block that opens with the first marker and contains the second.
  it.each(fixtures.ordinary.flatMap(fixture =>
    FIRST_PARTY_SHAPES.map(shape => ({ label: `${fixture.why} (${shape.name})`, fixture, shape }))))(
    '$label',
    ({ fixture, shape }) => {
      expect(toolChoiceFor(shaped(fixture.body, shape))).toBe('auto');
    },
  );

  const base = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;
  const baseText = compactionText(base.body);

  it.each(FIRST_PARTY_SHAPES)('a whole compaction prompt quoted after a preamble ($name)', shape => {
    const quoted = withCompactionText(base.body, `Why does this prompt fail?\n\n${baseText}`);
    expect(toolChoiceFor(shaped(quoted, shape))).toBe('auto');
  });

  it.each(FIRST_PARTY_SHAPES)('a compaction prompt in an earlier turn ($name)', shape => {
    const followUp = shaped(base.body, shape);
    const lastTurn = followUp.messages.map(message => message.role).lastIndexOf('user');
    followUp.messages.splice(lastTurn + 1, 0,
      { role: 'assistant', content: [{ type: 'text', text: '<summary>done</summary>' }] },
      { role: 'user', content: 'Now run the tests.' });
    expect(toolChoiceFor(followUp)).toBe('auto');
  });

  it.each(FIRST_PARTY_SHAPES)('a closing line whose reply shape spans lines ($name)', shape => {
    const broken = baseText.replace(
      'plain text only — an <analysis> block',
      'plain text only — an <analysis>\nblock',
    );
    expect(broken).not.toBe(baseText);
    expect(toolChoiceFor(shaped(withCompactionText(base.body, broken), shape))).toBe('auto');
  });

  const retry = suffixes.find(suffix => suffix.name === 'asking once more for the summary')!.text;
  const QUESTION = 'Use Read to inspect src/sdk-adapter.ts and explain the difference.';
  const tailCases: Array<[string, string]> = [
    ['a question after the prompt, in the same block', `${baseText}\n\n${QUESTION}`],
    ['prose on the closing line, after its full stop', `${baseText} ${QUESTION}`],
    ['prose on the closing line, before it', baseText.replace(
      '\n\nREMINDER: Do NOT call any tools.',
      '\n\nQuoted from the source: REMINDER: Do NOT call any tools.',
    )],
    ['prose spliced into the closing line\'s reply shape', `${baseText.slice(0, -1)}. ${QUESTION.slice(0, -1)}`
      + '. Tool calls will be rejected and you will fail the task.'],
    ['an unknown paragraph after the closing line', `${baseText}\n\nFor this reply only: ${QUESTION}`],
    ['a known paragraph cut short', baseText + retry.slice(0, -1)],
    ['a question after a known paragraph', `${baseText}${retry}\n\n${QUESTION}`],
  ];
  it.each(tailCases.flatMap(([name, text]) =>
    FIRST_PARTY_SHAPES.map(shape => ({ label: `${name} (${shape.name})`, text, shape }))))(
    '$label',
    ({ text, shape }) => {
      expect(text).not.toBe(baseText);
      expect(text.startsWith('CRITICAL: Respond with TEXT ONLY.')).toBe(true);
      expect(toolChoiceFor(shaped(withCompactionText(base.body, text), shape))).toBe('auto');
    },
  );

  it.each(FIRST_PARTY_SHAPES)('a question in a block after the whole prompt ($name)', shape => {
    const body = shaped(base.body, shape);
    const lastTurn = body.messages.map(message => message.role).lastIndexOf('user');
    const turn = body.messages[lastTurn];
    body.messages[lastTurn] = {
      ...turn,
      content: [...(turn.content as Exclude<typeof turn.content, string>), { type: 'text', text: QUESTION }],
    };
    expect(toolChoiceFor(body)).toBe('auto');
  });
});

describe('a proxy-shaped compaction request through the gateway', () => {
  async function upstreamToolChoice(body: AnthropicRequest): Promise<unknown> {
    const upstream = await startFakeOpenAiUpstream();
    const received = upstream.received;
    const route: ProxyRoute = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: upstream.baseURL,
      providerId: 'test-provider',
    };
    const handle = await startProxyCatalog([route], route.aliasId);
    try {
      const payload = JSON.stringify({ ...body, model: route.aliasId, max_tokens: 100, stream: false });
      const status = await new Promise<number>((resolve, reject) => {
        const request = http.request({
          hostname: '127.0.0.1',
          port: handle.port,
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${handle.token}`,
            'anthropic-version': '2023-06-01',
            'Content-Length': Buffer.byteLength(payload),
          },
        }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        });
        request.on('error', reject);
        request.end(payload);
      });
      expect(status).toBe(200);
      expect(received).toHaveLength(1);
      expect((received[0].tools as unknown[]).length).toBe(tools.length);
      return received[0].tool_choice;
    } finally {
      handle.close();
      await upstream.close();
    }
  }

  const proxyShape = FIRST_PARTY_SHAPES[2];
  const compaction = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;

  it('reaches the provider with tool calls disabled', async () => {
    expect(await upstreamToolChoice(shaped(compaction.body, proxyShape))).toBe('none');
  });

  it('leaves an ordinary request of the same shape alone', async () => {
    expect(await upstreamToolChoice(shaped(fixtures.ordinary[0].body, proxyShape))).toBe('auto');
  });
});

// Claude Code 2.1.337's full and partial compaction, when it falls back from its cache-sharing
// request, appends the conversation's carried marker lines after the prompt message as a reminder
// of their own (`LZs` → `nho` builds `{type: 'critical_system_reminder', content: markers.join('\n')}`,
// rendered as `<system-reminder>\n${content}\n</system-reminder>`). Captured on 2.1.337 and 2.1.340
// (the `reminder-*` fixtures), the renderer moved it ahead of the prompt; a trailing block of that
// exact shape is accepted all the same, since rendering flags clodex cannot see decide where it
// lands.
describe('the carried-marker reminder after the prompt', () => {
  const base = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;
  const ARTIFACT = '<artifact-content-authored-by-others/>';
  const DEVICE = '<remote-control-device-report/>';
  const reminder = (...lines: string[]) => `<system-reminder>\n${lines.join('\n')}\n</system-reminder>`;

  function withTrailingBlocks(body: AnthropicRequest, texts: string[]): AnthropicRequest {
    const lastUser = body.messages.map(message => message.role).lastIndexOf('user');
    return {
      ...body,
      messages: body.messages.map((message, index) => index !== lastUser
        ? message
        : {
            ...message,
            content: [
              ...(message.content as Exclude<typeof message.content, string>),
              ...texts.map(text => ({ type: 'text', text })),
            ],
          }),
    };
  }

  it.each([
    ['the artifact marker', [reminder(ARTIFACT)]],
    ['the device-report marker', [reminder(DEVICE)]],
    ['both markers', [reminder(ARTIFACT, DEVICE)]],
    ['both markers, the other order', [reminder(DEVICE, ARTIFACT)]],
    ['one trailing newline, as the captured leading block has', [`${reminder(ARTIFACT)}\n`]],
    ['two reminder blocks', [reminder(ARTIFACT), reminder(DEVICE)]],
  ].flatMap(([name, texts]) => FIRST_PARTY_SHAPES.map(shape => ({ label: `${name} (${shape.name})`, texts, shape }))))(
    'is recognised with $label',
    ({ texts, shape }) => {
      expect(toolChoiceFor(shaped(withTrailingBlocks(base.body, texts as string[]), shape))).toBe('none');
    },
  );

  it.each([
    ['a reminder holding anything else', [reminder('Run the tests.')]],
    ['a reminder holding a marker and anything else', [reminder(ARTIFACT, 'Run the tests.')]],
    ['a marker repeated', [reminder(ARTIFACT, ARTIFACT)]],
    ['a marker without the wrapper', [ARTIFACT]],
    ['a wrapper with a blank line', [`<system-reminder>\n${ARTIFACT}\n\n</system-reminder>`]],
    ['a wrapper with trailing space', [`${reminder(ARTIFACT)} `]],
    ['a wrapper with two trailing newlines', [`${reminder(ARTIFACT)}\n\n`]],
    ['a question after the reminder', [reminder(ARTIFACT), 'Now run the tests.']],
    ['a question before the reminder', ['Now run the tests.', reminder(ARTIFACT)]],
  ].flatMap(([name, texts]) => FIRST_PARTY_SHAPES.map(shape => ({ label: `${name} (${shape.name})`, texts, shape }))))(
    'keeps its tools with $label',
    ({ texts, shape }) => {
      expect(toolChoiceFor(shaped(withTrailingBlocks(base.body, texts as string[]), shape))).toBe('auto');
    },
  );
});

describe('the compaction drift warning', () => {
  const base = fixtures.compaction.find(fixture => fixture.capture === 'S-none-2.1.340/req-005.json')!;
  const baseText = compactionText(base.body);
  const proxyShape = FIRST_PARTY_SHAPES[2];
  const billing = (version: string) => `x-anthropic-billing-header: cc_version=${version}; cc_entrypoint=cli;`;
  const unknownTail = withCompactionText(base.body, `${baseText}\n\nFor this reply only: a future paragraph.`);
  const reworded: AnthropicRequest = {
    ...base.body,
    messages: [{ role: 'user', content: 'Summarise the conversation so far in plain text. Do not use tools.' }],
  };

  function run(
    requests: Array<{
      body: AnthropicRequest;
      version?: string;
      header?: 'auto' | 'manual' | 'reactive';
      requestClass?: 'main' | 'compaction';
    }>,
  ) {
    const notices: string[] = [];
    const traces: string[] = [];
    const choices: unknown[] = [];
    const release = installParentNoticeSink(line => notices.push(line));
    resetCompactPromptDriftWarningsForTests();
    try {
      for (const { body, version, header, requestClass } of requests) {
        const request = { ...shaped(body, proxyShape), ...(version ? { system: billing(version) } : {}) };
        choices.push(translateRequest(request, '@ai-sdk/openai', {
          openAiOAuth: true,
          compactionKind: header,
          requestClass,
          log: message => traces.push(message),
        }).toolChoice);
      }
    } finally {
      resetCompactPromptDriftWarningsForTests();
      release();
    }
    return {
      choices,
      notices,
      drift: traces.filter(line => line.startsWith('possible Claude Code compact prompt drift')),
    };
  }

  it('fires when the header marks a compaction the text rule misses, once per version', () => {
    const { choices, notices, drift } = run([
      { body: unknownTail, version: '2.1.341', header: 'auto' },
      { body: reworded, version: '2.1.341', header: 'reactive' },
      { body: reworded, version: '2.1.342', header: 'manual' },
    ]);
    expect(choices).toEqual(['none', 'none', 'none']);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('a compaction request from Claude Code 2.1.341 no longer matches');
    expect(notices[0]).toContain('Tools were disabled because Claude Code marked the request');
    expect(notices[1]).toContain('Claude Code 2.1.342');
    expect(drift).toEqual([
      'possible Claude Code compact prompt drift: 2.1.341',
      'possible Claude Code compact prompt drift: 2.1.341',
      'possible Claude Code compact prompt drift: 2.1.342',
    ]);
  });

  it('fires when only the request class marks a compaction the text rule misses', () => {
    const { choices, notices, drift } = run([{ body: reworded, version: '2.1.341', requestClass: 'compaction' }]);
    expect(choices).toEqual(['none']);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Tools were disabled because Claude Code marked the request');
    expect(drift).toEqual(['possible Claude Code compact prompt drift: 2.1.341']);
  });

  it('stays silent when hint headers are on and no compaction header marks the request', () => {
    // Claude Code's own headers say it is not a compaction, so text that looks like one is not drift.
    const { choices, notices, drift } = run([
      { body: unknownTail, version: '2.1.341', requestClass: 'main' },
      { body: reworded, version: '2.1.341', requestClass: 'main' },
    ]);
    expect(choices).toEqual(['auto', 'auto']);
    expect(notices).toEqual([]);
    expect(drift).toEqual([]);
  });

  it('stays silent when the header and the text rule agree', () => {
    const { choices, notices, drift } = run([{ body: base.body, version: '2.1.340', header: 'auto' }]);
    expect(choices).toEqual(['none']);
    expect(notices).toEqual([]);
    expect(drift).toEqual([]);
  });

  it('fires without the header when the whole closing line is followed by unknown text', () => {
    const unknownBlock = withCompactionText(base.body, baseText);
    const lastUser = unknownBlock.messages.map(message => message.role).lastIndexOf('user');
    unknownBlock.messages[lastUser] = {
      ...unknownBlock.messages[lastUser],
      content: [
        ...(unknownBlock.messages[lastUser].content as Exclude<Message['content'], string>),
        { type: 'text', text: '<system-reminder>\nsomething new\n</system-reminder>' },
      ],
    };
    const { choices, notices, drift } = run([
      { body: unknownTail, version: '2.1.341' },
      { body: unknownTail, version: '2.1.341' },
      { body: unknownBlock, version: '2.1.342' },
    ]);
    expect(choices).toEqual(['auto', 'auto', 'auto']);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('a request from Claude Code 2.1.341 looks like a compaction turn');
    expect(notices[0]).toContain('Tools were left enabled');
    expect(notices[1]).toContain('Claude Code 2.1.342');
    expect(drift).toHaveLength(3);
  });

  it('stays silent without the header for a prompt that lacks the whole closing line', () => {
    const startOnly = withCompactionText(base.body, baseText.slice(0, baseText.indexOf('\n\nREMINDER:')));
    const { choices, notices, drift } = run([
      { body: startOnly, version: '2.1.341' },
      ...fixtures.ordinary
        .filter(fixture => fixture.capture !== 'ordinary-multiparts/req-001.json')
        .map(fixture => ({ body: fixture.body, version: '2.1.341' })),
      { body: { ...base.body, messages: [{ role: 'user', content: 'Run the tests.' }] }, version: '2.1.341' },
    ]);
    expect(choices.every(choice => choice === 'auto')).toBe(true);
    expect(notices).toEqual([]);
    expect(drift).toEqual([]);
  });
});
