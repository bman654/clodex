// The gateways' tag backstop reads this machine's managed settings for its cause by default: with
// the shipped mod and the policy stubbed, a refusal of an unread tag names them.

import http from 'node:http';
import net from 'node:net';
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
  readManagedModPolicy: () => ({ modsLimited: hoisted.limited, enabled: [], enabledUnused: [], stranded: [] }),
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
    expect(text).toContain('after copying /opt/clodex/dist/claude-mod (README.md there)');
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

describe('the endpoint server, by where it listens', () => {
  /** An unread tag through the real endpoint router; the reply's status and message. */
  async function refusalFrom(host: string): Promise<{ status: number; message: string }> {
    const { startServer } = await import('../src/server/router.js');
    const { createGatewayModelCatalog } = await import('../src/server/models.js');
    const { localProvidersToServerModels } = await import('../src/provider-catalog.js');
    // Listen on loopback whatever the host: the router decides by its `host` option, and a test
    // that bound every interface would raise a firewall prompt on a developer's machine.
    const listen = net.Server.prototype.listen;
    const spy = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
      return listen.apply(this, args.map(arg => (arg === '0.0.0.0' ? '127.0.0.1' : arg)) as Parameters<typeof listen>);
    });
    let handle: Awaited<ReturnType<typeof startServer>>;
    try {
      handle = await startServer({
        host, port: 0, apiKey: 'tok', serverPassword: null,
        catalog: createGatewayModelCatalog(localProvidersToServerModels([{
          id: 'test-provider', name: 'Test Provider', apiKey: 'k',
          models: [{ id: 'm', upstreamModelId: 'm', name: 'm', family: 'test', brand: 'Other', modelFormat: 'anthropic', baseUrl: 'http://127.0.0.1:9', contextWindow: 200_000 }],
        }]), {}, []),
      });
    } finally {
      spy.mockRestore();
    }
    expect(handle.server.address()).toMatchObject({ address: '127.0.0.1' });
    try {
      const payload = JSON.stringify({
        model: 'claude-opus-5-5', max_tokens: 16,
        messages: [{ role: 'user', content: [{ type: 'text', text: '[model: sol]\ngo' }] }],
      });
      return await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: handle.port, path: '/anthropic/v1/messages', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...AGENT },
        }, res => {
          let text = '';
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode!, message: JSON.parse(text).error.message }));
        });
        req.on('error', reject);
        req.end(payload);
      });
    } finally {
      await handle.close();
    }
  }

  it('gives the cause to clients on this machine, and not to a network server\'s', async () => {
    const local = await refusalFrom('127.0.0.1');
    expect(local.status).toBe(400);
    expect(local.message).toContain('The likely cause: on this machine');
    const network = await refusalFrom('0.0.0.0');
    expect(network.status).toBe(400);
    expect(network.message).toContain("nothing in this session read its [model: sol] tag");
    expect(network.message).not.toContain('likely cause');
    expect(network.message.endsWith('The agent was NOT started. Do not retry it on a different model; tell the user.')).toBe(true);
  });
});
