// The gateways' tag backstop reads this machine's managed settings for its cause by default: with
// the shipped mod and the policy stubbed, a refusal of an unread tag names them.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  shipped: null as { id: string; marketplaceDir: string } | null,
  limited: false,
}));

vi.mock('../src/claude-mod-package.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/claude-mod-package.js')>(),
  readShippedClaudeMod: () => (hoisted.shipped === null ? null : { ...hoisted.shipped, files: new Map() }),
}));

vi.mock('../src/managed-mod-policy.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/managed-mod-policy.js')>(),
  readManagedModPolicy: () => ({ modsLimited: hoisted.limited, enabled: [], enabledUnused: [] }),
}));

const { tagBackstopRefusal } = await import('../src/model-refusals.js');

const AGENT = { 'x-claude-code-agent-id': 'a4aa0e2850d1d0a1d' };
const identify = (id: string): string | undefined => (id === 'sol' ? id : undefined);
const refuse = () => tagBackstopRefusal({
  model: 'claude-opus-5-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: '[model: sol]\ngo' }] }],
}, 'messages', AGENT, identify);

beforeEach(() => {
  hoisted.shipped = { id: '0123456789ab', marketplaceDir: '/opt/clodex/dist/claude-mod' };
  hoisted.limited = true;
});

describe('tag backstop, default cause', () => {
  it('names the policy, the folder and the entry from this machine and this package, as the likely cause', () => {
    const text = refuse()!;
    expect(text).toContain("instead. The likely cause: on this machine Claude Code runs only the mods your organization's");
    expect(text).toContain('(allowManagedModsOnly)');
    expect(text).toContain('install it from /opt/clodex/dist/claude-mod (README.md there)');
    expect(text).toContain('"clodex-0123456789ab@clodex": true');
    expect(text.endsWith('The agent was NOT started. Do not retry it on a different model; tell the user.')).toBe(true);
  });

  it('gives no cause when the policy is off, or the package carries no mod', () => {
    hoisted.limited = false;
    expect(refuse()).not.toContain('allowManagedModsOnly');
    hoisted.limited = true;
    hoisted.shipped = null;
    expect(refuse()).not.toContain('allowManagedModsOnly');
  });
});

describe('which gateways give the cause', () => {
  it('only one whose clients are all on this machine', async () => {
    const { servesOnlyThisMachine } = await import('../src/server/router.js');
    for (const host of ['127.0.0.1', '::1', 'localhost']) expect(servesOnlyThisMachine(host), host).toBe(true);
    for (const host of ['0.0.0.0', '::', '192.168.1.20']) expect(servesOnlyThisMachine(host), host).toBe(false);
  });
});
