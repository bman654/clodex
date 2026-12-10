// What the README and both commands' help say about the context guard.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { claudeHelpText, serverHelpText } from '../src/cli.js';

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ');
const readmeText = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
/** The README's own section on the guard, from its heading to the next one. */
const readme = plain(/#### The context guard\n[\s\S]*?(?=\n#{2,4} )/.exec(readmeText)![0]);

describe('the context guard is documented as on by default, with its enforce limits', () => {
  it.each([
    ['README', readme],
    ['clodex claude --help', plain(claudeHelpText())],
    ['clodex server --help', plain(serverHelpText())],
  ])('%s', (_where, text) => {
    expect(text).toContain('CLODEX_CONTEXT_GUARD');
    expect(text).toMatch(/enforce`? \(default\)/);
    expect(text).toMatch(/CLODEX_CONTEXT_GUARD=off/);
    expect(text).not.toMatch(/opt[- ]?in|off unless|off`? \(default\)/i);
    expect(text).toMatch(/33,?000|33k/);
    expect(text).toMatch(/estimate/i);
    expect(text).toMatch(/does nothing for windows below (113,000|113k)/i);
    expect(text).toMatch(/just after (a )?compaction can (itself )?be refused/i);
    expect(text).toMatch(/summary plus the rounds Claude Code kept exceed `?min\(threshold \/ 2, (100,000|100k)\)/);
    expect(text).not.toMatch(/shadow|context-guard\.jsonl|gates?\b/i);
  });
});
