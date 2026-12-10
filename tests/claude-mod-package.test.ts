// Where clodex's Claude Code mod and the gateways' bridge files live on disk: publishing a folder by
// rename, materialising the shipped mod under $CLODEX_HOME, sweeping what no launch uses any more,
// and writing, removing and reading a bridge file.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishFolderByRename } from '../src/publish-folder.js';
import {
  BRIDGE_LEFTOVER_TTL_MS,
  CLAUDE_MOD_FOLDER_TTL_MS,
  CLAUDE_MOD_REQUIRED_FILES,
  materialiseClaudeMod,
  readShippedClaudeMod,
  sweepClaudeModHome,
  type ShippedClaudeMod,
} from '../src/claude-mod-package.js';
import {
  bridgeBaseWindow,
  bridgeFilePath,
  publishBridgeFile,
  readBridgeSeed,
  type BridgeFile,
  type BridgeRoute,
  type BridgeRoutes,
} from '../src/claude-mod-bridge.js';
import { VERSION } from '../src/constants.js';
import {
  buildClaudeMod,
  claudeModBuildId,
  CLAUDE_MOD_FILES,
  CLAUDE_MOD_ID_PLACEHOLDER,
} from '../scripts/build-claude-mod.mjs';

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'clodex-mod-package-')); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

const DAY = 24 * 60 * 60 * 1000;

function setAge(path: string, now: number, ageMs: number): void {
  const seconds = (now - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
}

/** A pid that certainly names no running process: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  expect(child.status).toBe(0);
  return child.pid!;
}

// ── publishFolderByRename ──────────────────────────────────────────────

describe('publishFolderByRename', () => {
  it('lets two publishers racing for one name both end with the complete folder', () => {
    const target = join(scratch, 'abc');
    let inner: string | undefined;
    const outer = publishFolderByRename(target, folder => {
      writeFileSync(join(folder, 'payload'), 'same bytes');
      // The other publisher renames first, while this one is still filling its copy.
      inner = publishFolderByRename(target, other => writeFileSync(join(other, 'payload'), 'same bytes'));
    });
    expect(inner).toBe('published');
    expect(outer).toBe('existing');
    expect(readFileSync(join(target, 'payload'), 'utf8')).toBe('same bytes');
    // The loser deleted its own copy.
    expect(readdirSync(scratch)).toEqual(['abc']);
  });

  it('leaves a populated target untouched and never fills a copy for it', () => {
    const target = join(scratch, 'abc');
    mkdirSync(target);
    writeFileSync(join(target, 'payload'), 'theirs');
    const fill = vi.fn((folder: string) => writeFileSync(join(folder, 'payload'), 'ours'));
    expect(publishFolderByRename(target, fill)).toBe('existing');
    expect(fill).not.toHaveBeenCalled();
    expect(readFileSync(join(target, 'payload'), 'utf8')).toBe('theirs');
    expect(readdirSync(scratch)).toEqual(['abc']);
  });

  it('removes its temporary folder and rethrows when filling fails', () => {
    const target = join(scratch, 'abc');
    expect(() => publishFolderByRename(target, folder => {
      writeFileSync(join(folder, 'half'), 'x');
      throw new Error('disk full');
    })).toThrow('disk full');
    expect(readdirSync(scratch)).toEqual([]);
  });
});

// ── materialiseClaudeMod and the sweep ────────────────────────────────

const MOD_ID = '0123456789ab';

function shipped(): ShippedClaudeMod {
  return {
    id: MOD_ID,
    files: new Map([
      ['.claude-plugin/plugin.json', Buffer.from(`{"name":"clodex-${MOD_ID}"}\n`)],
      ['hooks/hooks.json', Buffer.from('{ "modules": ["./register.ts"] }\n')],
      ['hooks/register.ts', Buffer.from('export const register = () => {};\n')],
    ]),
  };
}

function expectHolds(folder: string, mod: ShippedClaudeMod): void {
  for (const [file, bytes] of mod.files) expect(readFileSync(join(folder, file)).equals(bytes), file).toBe(true);
}

describe('materialiseClaudeMod', () => {
  it('publishes the build under its id', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    expect(materialiseClaudeMod(mod, root)).toEqual({ id: MOD_ID, folder: join(root, MOD_ID) });
    expectHolds(join(root, MOD_ID), mod);
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('reuses a folder that already holds the build, without rewriting it', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    materialiseClaudeMod(mod, root);
    const file = join(root, MOD_ID, 'hooks/register.ts');
    const inode = statSync(file).ino;
    expect(materialiseClaudeMod(mod, root)).toEqual({ id: MOD_ID, folder: join(root, MOD_ID) });
    expect(statSync(file).ino).toBe(inode);
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('publishes <id>-1 beside a tampered copy and leaves the tampered one alone', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    materialiseClaudeMod(mod, root);
    const tampered = join(root, MOD_ID, 'hooks/register.ts');
    writeFileSync(tampered, 'edited by hand');
    const result = materialiseClaudeMod(mod, root);
    expect(result).toEqual({ id: MOD_ID, folder: join(root, `${MOD_ID}-1`) });
    expectHolds(join(root, `${MOD_ID}-1`), mod);
    expect(readFileSync(tampered, 'utf8')).toBe('edited by hand');
    // A truncated copy (a file missing) is not the build either.
    rmSync(join(root, `${MOD_ID}-1`, 'hooks/hooks.json'));
    expect(materialiseClaudeMod(mod, root)?.folder).toBe(join(root, `${MOD_ID}-2`));
  });

  it('does not count files Claude Code writes into the folder as tampering', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    materialiseClaudeMod(mod, root);
    mkdirSync(join(root, MOD_ID, '.claude-plugin', 'types'), { recursive: true });
    writeFileSync(join(root, MOD_ID, '.claude-plugin', 'types', 'x.d.ts'), 'declare const x: 1;');
    expect(materialiseClaudeMod(mod, root)?.folder).toBe(join(root, MOD_ID));
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('touches the folder it returns, so the sweep sees it as used', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    const now = Date.now();
    materialiseClaudeMod(mod, root, now);
    setAge(join(root, MOD_ID), now, 40 * DAY);
    const later = now + 1000;
    expect(materialiseClaudeMod(mod, root, later)?.folder).toBe(join(root, MOD_ID));
    expect(Math.abs(statSync(join(root, MOD_ID)).mtimeMs - later)).toBeLessThan(1000);
  });

  it('sweeps unused mod folders and leftovers past 30 days, keeping the used one, fresh ones and others', () => {
    const root = join(scratch, 'claude-mod');
    const now = Date.now();
    const old = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb-2', 'cccccccccccc.tmp-123-abc-xyz'];
    const fresh = ['dddddddddddd', 'eeeeeeeeeeee-1'];
    const unrelated = ['notes', 'ABCDEF012345'];
    for (const name of [...old, ...fresh, ...unrelated]) mkdirSync(join(root, name), { recursive: true });
    for (const name of [...old, ...unrelated]) setAge(join(root, name), now, CLAUDE_MOD_FOLDER_TTL_MS + DAY);
    setAge(join(root, 'dddddddddddd'), now, CLAUDE_MOD_FOLDER_TTL_MS - DAY);
    const mod = shipped();
    const result = materialiseClaudeMod(mod, root, now);
    expect(result?.folder).toBe(join(root, MOD_ID));
    expect(readdirSync(root).sort()).toEqual([MOD_ID, ...fresh, ...unrelated].sort());
  });

  it('never sweeps the folder it was told to keep, however old', () => {
    const root = join(scratch, 'claude-mod');
    const now = Date.now();
    for (const name of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']) {
      mkdirSync(join(root, name), { recursive: true });
      setAge(join(root, name), now, 90 * DAY);
    }
    sweepClaudeModHome(root, join(root, 'aaaaaaaaaaaa'), now);
    expect(readdirSync(root)).toEqual(['aaaaaaaaaaaa']);
  });

  it('removes bridge files whose gateway is gone and keeps live ones', () => {
    const root = join(scratch, 'claude-mod');
    const bridges = join(root, 'bridges');
    mkdirSync(bridges, { recursive: true });
    writeFileSync(join(bridges, 'endpoint-1.json'), JSON.stringify({ contract: 1, pid: deadPid() }));
    writeFileSync(join(bridges, 'proxy-2.json'), JSON.stringify({ contract: 1, pid: process.pid }));
    writeFileSync(join(bridges, 'endpoint-3.json'), 'not json');
    writeFileSync(join(bridges, 'README'), 'not a bridge');
    // An old bridges folder is never swept as a mod folder.
    setAge(bridges, Date.now(), 90 * DAY);
    materialiseClaudeMod(shipped(), root);
    expect(readdirSync(bridges).sort()).toEqual(['README', 'proxy-2.json']);
  });
});

// ── readShippedClaudeMod ──────────────────────────────────────────────

describe('readShippedClaudeMod', () => {
  const build = (): { out: string; id: string; plugin: string } => {
    const out = join(scratch, 'claude-mod');
    const id = buildClaudeMod({ outDir: out });
    return { out, id, plugin: join(out, `clodex-${id}`) };
  };
  const writeMarketplace = (out: string, manifest: unknown): void => {
    writeFileSync(join(out, '.claude-plugin', 'marketplace.json'), JSON.stringify(manifest));
  };

  it('reads back the id, every file and the marketplace of a mod the build wrote', () => {
    const { out, id } = build();
    const read = readShippedClaudeMod(out);
    expect(read?.id).toBe(id);
    expect(read?.marketplaceDir).toBe(out);
    expect([...read!.files.keys()].sort()).toEqual([...CLAUDE_MOD_FILES].sort());
    expect(read!.files.get('hooks/register.ts')!.toString()).toContain(`const OWN_ID = '${id}'`);
  });

  it.each([['clodex-XYZ'], ['clodex-0123456789abc'], ['other-0123456789ab'], [42]])(
    'carries no usable mod when the marketplace names the plugin %j',
    name => {
      const { out } = build();
      writeMarketplace(out, { name: 'clodex', owner: { name: 'clodex' }, plugins: [{ name, source: `./${String(name)}` }] });
      expect(readShippedClaudeMod(out)).toBeNull();
    },
  );

  it('carries no usable mod when the marketplace lists anything but its one plugin, from its own folder', () => {
    const { out, id } = build();
    const entry = { name: `clodex-${id}`, source: `./clodex-${id}` };
    for (const plugins of [[], [entry, entry], [{ ...entry, source: `clodex-${id}` }], [{ ...entry, source: './elsewhere' }]]) {
      writeMarketplace(out, { name: 'clodex', owner: { name: 'clodex' }, plugins });
      expect(readShippedClaudeMod(out), JSON.stringify(plugins)).toBeNull();
    }
    writeMarketplace(out, { name: 'clodex', owner: { name: 'clodex' }, plugins: [entry] });
    expect(readShippedClaudeMod(out)?.id).toBe(id);
  });

  it('carries no usable mod when the plugin manifest names another plugin', () => {
    const { out, plugin } = build();
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'clodex-0123456789ab' }));
    expect(readShippedClaudeMod(out)).toBeNull();
  });

  it('carries no usable mod from a plugin folder alone, without the marketplace around it', () => {
    const { plugin } = build();
    expect(readShippedClaudeMod(plugin)).toBeNull();
  });

  it('requires exactly the files the build ships', () => {
    expect([...CLAUDE_MOD_REQUIRED_FILES].sort()).toEqual([...CLAUDE_MOD_FILES].sort());
  });

  it.each(CLAUDE_MOD_FILES.filter(file => file !== '.claude-plugin/plugin.json'))(
    'carries no usable mod when %s is missing: a partial install',
    file => {
      const { out, plugin } = build();
      rmSync(join(plugin, file));
      expect(readShippedClaudeMod(out)).toBeNull();
    },
  );

  it('carries no usable mod where there is none', () => {
    expect(readShippedClaudeMod(join(scratch, 'missing'))).toBeNull();
  });
});

// ── The build ─────────────────────────────────────────────────────────

describe('buildClaudeMod', () => {
  const source = (): string => {
    const dir = join(scratch, 'source');
    for (const file of CLAUDE_MOD_FILES) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), readFileSync(join(import.meta.dirname, '..', 'claude-mod', file)));
    }
    return dir;
  };

  it('ships a directory marketplace: its manifest, a README, and the mod in clodex-<id>/', () => {
    const out = join(scratch, 'claude-mod');
    const id = buildClaudeMod({ outDir: out });
    expect(readdirSync(out).sort()).toEqual(['.claude-plugin', 'README.md', `clodex-${id}`]);
    expect(readdirSync(join(out, '.claude-plugin'))).toEqual(['marketplace.json']);
    const manifest = JSON.parse(readFileSync(join(out, '.claude-plugin', 'marketplace.json'), 'utf8'));
    expect(manifest).toMatchObject({
      name: 'clodex',
      owner: { name: 'clodex' },
      plugins: [{ name: `clodex-${id}`, source: `./clodex-${id}` }],
    });
    expect(manifest.plugins).toHaveLength(1);
    const readme = readFileSync(join(out, 'README.md'), 'utf8');
    expect(readme).toContain(`"clodex-${id}@clodex": true`);
    expect(readme).toContain('"source": { "source": "directory", "path": ');
    expect(readme).toContain('allowManagedModsOnly');
  });

  it('gives a mod the same id in every clodex release: the id hashes the mod files alone', () => {
    const dir = source();
    const id = claudeModBuildId(dir);
    // The id, recomputed here from the five files and nothing else: anything more in the hash (the
    // version of the package that builds it) gives another id.
    const independent = createHash('sha256');
    for (const file of ['.claude-plugin/plugin.json', 'env.sh', 'hooks/hooks.json', 'hooks/register.ts', 'hooks/tag.ts']) {
      independent.update(file).update('\0').update(readFileSync(join(dir, file))).update('\0');
    }
    expect(id).toBe(independent.digest('hex').slice(0, 12));
    expect(buildClaudeMod({ sourceDir: dir, outDir: join(scratch, 'a') })).toBe(id);
    expect(buildClaudeMod({ sourceDir: dir, outDir: join(scratch, 'b') })).toBe(id);
    // Nothing but the id is stamped: the version that ships it is not in the mod.
    const stamped = CLAUDE_MOD_FILES.map(file => readFileSync(join(scratch, 'a', `clodex-${id}`, file), 'utf8')).join('');
    expect(stamped).not.toContain(VERSION);
    expect(stamped).not.toContain(CLAUDE_MOD_ID_PLACEHOLDER);
    expect(stamped).not.toMatch(/__CLODEX_[A-Z_]+__/);
  });

  it.each(CLAUDE_MOD_FILES)('gives the mod a new id when %s changes', file => {
    const dir = source();
    const before = claudeModBuildId(dir);
    writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')}\n`);
    expect(claudeModBuildId(dir)).not.toBe(before);
  });
});

// ── The bridge file ───────────────────────────────────────────────────

const ROUTES: BridgeRoutes = new Map<string, BridgeRoute>([
  ['sol', { label: 'GPT-6 Sol', window: 1_050_000, advertise: true, identity: 'sol-route' }],
  ['luna', { label: 'GPT-6 Luna', window: 272_000, advertise: false, identity: 'luna-route' }],
  ['blue', { label: 'blue', unavailable: 'no Daybreak' }],
]);
const ROUTES_JSON = Object.fromEntries(ROUTES);

describe('publishBridgeFile', () => {
  beforeEach(() => rmSync(join(process.env.CLODEX_HOME!, 'claude-mod'), { recursive: true, force: true }));

  it('writes the file atomically with this contract and the given fields', () => {
    const published = publishBridgeFile({ mode: 'proxy', port: 4242, lookup: 'exact', routes: ROUTES, baseWindow: 300_000 });
    const path = bridgeFilePath('proxy', 4242);
    expect(published?.path).toBe(path);
    expect(path).toBe(join(process.env.CLODEX_HOME!, 'claude-mod', 'bridges', 'proxy-4242.json'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      contract: 1, clodexVersion: VERSION, pid: process.pid, instance: expect.stringMatching(/^[0-9a-f-]{36}$/),
      mode: 'proxy', port: 4242, lookup: 'exact', baseWindow: 300_000, routes: ROUTES_JSON,
    });
    // Nothing but the file: the temporary it was written through is gone.
    expect(readdirSync(join(process.env.CLODEX_HOME!, 'claude-mod', 'bridges'))).toEqual(['proxy-4242.json']);
    published!.remove();
    expect(existsSync(path)).toBe(false);
  });

  it('removes only its own file: a gateway that took the port since keeps its file', () => {
    const published = publishBridgeFile({ mode: 'endpoint', port: 4243, lookup: 'route-id', routes: ROUTES, baseWindow: 300_000 })!;
    const successor = { contract: 1, pid: process.pid + 1, mode: 'endpoint', port: 4243, baseWindow: 1, routes: {} };
    writeFileSync(published.path, JSON.stringify(successor));
    published.remove();
    expect(JSON.parse(readFileSync(published.path, 'utf8'))).toEqual(successor);
  });

  it('returns null, reports once and leaves no temporary when the final rename fails', () => {
    // A directory holds the file's name, so the write succeeds and the rename cannot.
    const path = bridgeFilePath('endpoint', 1);
    mkdirSync(join(path, 'occupied'), { recursive: true });
    const onError = vi.fn();
    expect(publishBridgeFile({ mode: 'endpoint', port: 1, lookup: 'route-id', routes: ROUTES, baseWindow: 1 }, onError)).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0]).toMatch(/^clodex: could not publish the routes for Claude Code agents/);
    expect(readdirSync(join(path, '..'))).toEqual(['endpoint-1.json']);
  });

  it('returns null and reports once when its home is under a regular file, without throwing', () => {
    const blocker = join(scratch, 'a-file');
    writeFileSync(blocker, 'x');
    process.env.CLODEX_HOME = join(blocker, 'home');
    const onError = vi.fn();
    expect(publishBridgeFile({ mode: 'endpoint', port: 1, lookup: 'route-id', routes: ROUTES, baseWindow: 1 }, onError)).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0]).toMatch(/^clodex: could not publish the routes for Claude Code agents/);
  });
});

describe('bridgeBaseWindow', () => {
  it('uses a configured window when it is a positive integer', () => {
    expect(bridgeBaseWindow(ROUTES, 123_456)).toBe(123_456);
  });

  it.each([[undefined], [0], [-1], [1.5]])('otherwise the largest served window (configured %j)', configured => {
    expect(bridgeBaseWindow(ROUTES, configured)).toBe(1_050_000);
  });

  it('ignores refused routes', () => {
    // A refused route has no window; a bogus one must not count either.
    const routes = new Map<string, BridgeRoute>([
      ['luna', { label: 'l', window: 272_000, advertise: true, identity: 'l' }],
      ['blue', { label: 'b', unavailable: 'no', window: 9_000_000 } as unknown as BridgeRoute],
    ]);
    expect(bridgeBaseWindow(routes)).toBe(272_000);
    expect(bridgeBaseWindow(new Map([['blue', { label: 'b', unavailable: 'no' }]]))).toBe(200_000);
    expect(bridgeBaseWindow(new Map())).toBe(200_000);
  });
});

/** The session a seed is read for: an endpoint session on the bridge's port. */
const SEED_PORT = 40_123;
const SEED_ENV = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${SEED_PORT}` };

describe('readBridgeSeed', () => {
  function writeBridge(contents: unknown): string {
    const path = join(scratch, 'bridge.json');
    writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return path;
  }
  const file = { contract: 1, pid: process.pid, mode: 'endpoint', port: SEED_PORT, lookup: 'route-id', baseWindow: 300_000, routes: ROUTES_JSON };

  it('seeds the main model\'s own window when it is a served route, decorations and all', () => {
    const path = writeBridge(file);
    expect(readBridgeSeed(path, SEED_ENV, 'sol')).toBe(1_050_000);
    expect(readBridgeSeed(path, SEED_ENV, 'sol[1m]')).toBe(1_050_000);
    expect(readBridgeSeed(path, SEED_ENV, 'luna')).toBe(272_000);
  });

  it('seeds the base window otherwise', () => {
    const path = writeBridge(file);
    expect(readBridgeSeed(path, SEED_ENV)).toBe(300_000);
    expect(readBridgeSeed(path, SEED_ENV, 'claude-opus-5-5')).toBe(300_000);
    expect(readBridgeSeed(path, SEED_ENV, 'blue')).toBe(300_000);
  });

  it('seeds nothing from a file it cannot read as this contract', () => {
    expect(readBridgeSeed(writeBridge({ ...file, contract: 2 }), SEED_ENV, 'sol')).toBeUndefined();
    expect(readBridgeSeed(writeBridge({ ...file, contract: undefined }), SEED_ENV, 'sol')).toBeUndefined();
    expect(readBridgeSeed(writeBridge('not json'), SEED_ENV, 'sol')).toBeUndefined();
    expect(readBridgeSeed(writeBridge({ ...file, baseWindow: 0 }), SEED_ENV)).toBeUndefined();
    expect(readBridgeSeed(join(scratch, 'missing.json'), SEED_ENV, 'sol')).toBeUndefined();
  });

  it('seeds nothing from a file the mod would not route by: one from before `lookup` and `identity`', () => {
    const { lookup: _lookup, ...withoutLookup } = file;
    expect(readBridgeSeed(writeBridge(withoutLookup), SEED_ENV, 'sol')).toBeUndefined();
    expect(readBridgeSeed(writeBridge(withoutLookup), SEED_ENV)).toBeUndefined();
    const withoutIdentity = { ...file, routes: { ...ROUTES_JSON, sol: { label: 'GPT-6 Sol', window: 1_050_000, advertise: true } } };
    expect(readBridgeSeed(writeBridge(withoutIdentity), SEED_ENV, 'sol')).toBeUndefined();
    expect(readBridgeSeed(writeBridge(withoutIdentity), SEED_ENV, 'luna')).toBeUndefined();
    for (const broken of [{ ...file, mode: 'socket' }, { ...file, pid: 0 }, { ...file, port: '1' }, { ...file, lookup: 'fuzzy' }]) {
      expect(readBridgeSeed(writeBridge(broken), SEED_ENV, 'sol')).toBeUndefined();
    }
  });
  it('seeds nothing from a file the mod would refuse in this session: another port, a dead writer', () => {
    const path = writeBridge(file);
    expect(readBridgeSeed(path, SEED_ENV, 'sol')).toBe(1_050_000);
    expect(readBridgeSeed(path, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${SEED_PORT + 1}` }, 'sol')).toBeUndefined();
    expect(readBridgeSeed(path, {}, 'sol')).toBeUndefined();
    // A proxy-mode session sends through HTTPS_PROXY, not ANTHROPIC_BASE_URL.
    expect(readBridgeSeed(path, { HTTPS_PROXY: `http://127.0.0.1:${SEED_PORT}` }, 'sol')).toBeUndefined();
    const proxy = writeBridge({ ...file, mode: 'proxy' });
    expect(readBridgeSeed(proxy, { HTTPS_PROXY: `http://127.0.0.1:${SEED_PORT}` }, 'sol')).toBe(1_050_000);
    expect(readBridgeSeed(proxy, { https_proxy: `http://127.0.0.1:${SEED_PORT}` }, 'sol')).toBe(1_050_000);
    expect(readBridgeSeed(proxy, SEED_ENV, 'sol')).toBeUndefined();
    // A writer that has exited: a child that has been reaped.
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    expect(readBridgeSeed(writeBridge({ ...file, pid: Number(dead.stdout) }), SEED_ENV, 'sol')).toBeUndefined();
  });
});

describe('readBridgeSeed: the gateway\'s own lookup', () => {
  function writeBridge(contents: unknown): string {
    const path = join(scratch, 'bridge.json');
    writeFileSync(path, JSON.stringify(contents));
    return path;
  }
  const file = { contract: 1, pid: process.pid, mode: 'endpoint', port: SEED_PORT, baseWindow: 300_000, routes: ROUTES_JSON };

  it('finds a Google models/ id under its bare key only where the gateway does (route-id)', () => {
    expect(readBridgeSeed(writeBridge({ ...file, lookup: 'route-id' }), SEED_ENV, 'models/sol')).toBe(1_050_000);
    // The standalone endpoint looks the id up as sent: models/sol is not sol there.
    expect(readBridgeSeed(writeBridge({ ...file, lookup: 'exact' }), SEED_ENV, 'models/sol')).toBe(300_000);
    expect(readBridgeSeed(writeBridge({ ...file, lookup: 'exact' }), SEED_ENV, 'sol[1m]')).toBe(1_050_000);
  });

  it('reads own keys only: Object.prototype names are not routes, and __proto__ can be one', () => {
    const path = join(scratch, 'bridge.json');
    // JSON.parse defines "__proto__" as an own key, exactly as the gateway writes it.
    writeFileSync(path, JSON.stringify({ ...file, lookup: 'route-id', routes: {} }).replace('"routes":{}',
      '"routes":{"__proto__":{"label":"p","window":123456,"advertise":true,"identity":"p"}}'));
    expect(readBridgeSeed(path, SEED_ENV, '__proto__')).toBe(123_456);
    for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(readBridgeSeed(writeBridge({ ...file, lookup: 'route-id' }), SEED_ENV, name), name).toBe(300_000);
    }
  });
});

describe('a route called __proto__', () => {
  beforeEach(() => rmSync(join(process.env.CLODEX_HOME!, 'claude-mod'), { recursive: true, force: true }));

  it('is written as an own key and read back as a route', () => {
    const routes = new Map<string, BridgeRoute>([
      ['__proto__', { label: 'Proto', window: 777_000, advertise: true, identity: 'proto' }],
    ]);
    const published = publishBridgeFile({ mode: 'endpoint', port: 4250, lookup: 'route-id', routes, baseWindow: 300_000 })!;
    const text = readFileSync(published.path, 'utf8');
    expect(text).toContain('"__proto__": {');
    const parsed = JSON.parse(text) as BridgeFile;
    expect(Object.hasOwn(parsed.routes, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(parsed.routes)).toBe(Object.prototype);
    expect(readBridgeSeed(published.path, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4250' }, '__proto__')).toBe(777_000);
    published.remove();
  });
});

// ── Removal that another process can overtake ─────────────────────────

describe('removing a bridge file only while it is the one judged', () => {
  beforeEach(() => rmSync(join(process.env.CLODEX_HOME!, 'claude-mod'), { recursive: true, force: true }));

  /** A replacement gateway on the same port publishes: same pid here, but a new instance. */
  const replace = (port: number) => publishBridgeFile({ mode: 'endpoint', port, lookup: 'route-id', routes: ROUTES, baseWindow: 1 })!;
  const bridgesDir = () => join(process.env.CLODEX_HOME!, 'claude-mod', 'bridges');

  it.each(['judged', 'aside'] as const)('remove(): a replacement written at %s survives', point => {
    const ours = publishBridgeFile({ mode: 'endpoint', port: 4260, lookup: 'route-id', routes: ROUTES, baseWindow: 300_000 })!;
    let replacement = '';
    ours.remove(at => {
      if (at === point) replacement = readFileSync(replace(4260).path, 'utf8');
    });
    expect(replacement).not.toBe('');
    expect(readFileSync(ours.path, 'utf8')).toBe(replacement);
    expect(readdirSync(bridgesDir())).toEqual(['endpoint-4260.json']);
  });

  it('remove(): of two replacements, the newer one holds the name', () => {
    const ours = publishBridgeFile({ mode: 'endpoint', port: 4261, lookup: 'route-id', routes: ROUTES, baseWindow: 300_000 })!;
    let newest = '';
    ours.remove(at => {
      // The first is taken aside in place of ours; the second lands while it is aside.
      if (at === 'judged') replace(4261);
      if (at === 'aside') newest = readFileSync(replace(4261).path, 'utf8');
    });
    expect(readFileSync(ours.path, 'utf8')).toBe(newest);
    expect(readdirSync(bridgesDir())).toEqual(['endpoint-4261.json']);
  });

  it.each(['judged', 'aside'] as const)('sweep: a replacement for a dead gateway written at %s survives', point => {
    const root = join(process.env.CLODEX_HOME!, 'claude-mod');
    mkdirSync(bridgesDir(), { recursive: true });
    const path = bridgeFilePath('endpoint', 4262);
    writeFileSync(path, JSON.stringify({ contract: 1, pid: deadPid(), instance: 'dead', mode: 'endpoint', port: 4262 }));
    let replacement = '';
    sweepClaudeModHome(root, join(root, 'none'), Date.now(), (at, where) => {
      if (at === path && where === point) replacement = readFileSync(replace(4262).path, 'utf8');
    });
    expect(replacement).not.toBe('');
    expect(readFileSync(path, 'utf8')).toBe(replacement);
    expect(readdirSync(bridgesDir())).toEqual(['endpoint-4262.json']);
  });

  it('sweep: removes bridge temporaries and asides past an hour and keeps fresh ones', () => {
    const root = join(process.env.CLODEX_HOME!, 'claude-mod');
    mkdirSync(bridgesDir(), { recursive: true });
    const now = Date.now();
    const stale = ['endpoint-1.json.tmp-123-abc', 'proxy-2.json.aside-123-abc-def'];
    const fresh = ['endpoint-3.json.tmp-456-abc', 'proxy-4.json.aside-456-abc-def'];
    for (const name of [...stale, ...fresh]) writeFileSync(join(bridgesDir(), name), '{}');
    for (const name of stale) setAge(join(bridgesDir(), name), now, BRIDGE_LEFTOVER_TTL_MS + 60_000);
    for (const name of fresh) setAge(join(bridgesDir(), name), now, BRIDGE_LEFTOVER_TTL_MS - 60_000);
    sweepClaudeModHome(root, join(root, 'none'), now);
    expect(readdirSync(bridgesDir()).sort()).toEqual([...fresh].sort());
  });
});

describe('sweeping a mod folder only while it is unused', () => {
  it('keeps a folder another launcher reused after the sweep judged it old', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    const now = Date.now();
    materialiseClaudeMod(mod, root, now);
    const folder = join(root, MOD_ID);
    setAge(folder, now, 40 * DAY);
    sweepClaudeModHome(root, join(root, 'none'), now, (path, point) => {
      // The other launcher's check and touch (materialiseClaudeMod), just after the sweep's stat.
      if (path === folder && point === 'judged') expect(materialiseClaudeMod(mod, root, now)?.folder).toBe(folder);
    });
    expectHolds(folder, mod);
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('a launcher that finds the folder gone mid-sweep publishes it again', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    const now = Date.now();
    materialiseClaudeMod(mod, root, now);
    const folder = join(root, MOD_ID);
    setAge(folder, now, 40 * DAY);
    sweepClaudeModHome(root, join(root, 'none'), now, (path, point) => {
      // While the old folder is aside, the name is free: the launcher republishes the build there.
      if (path === folder && point === 'aside') expect(materialiseClaudeMod(mod, root, now)?.folder).toBe(folder);
    });
    expectHolds(folder, mod);
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('a launcher whose folder is swept between its check and its touch publishes it again', () => {
    const root = join(scratch, 'claude-mod');
    const mod = shipped();
    materialiseClaudeMod(mod, root);
    const folder = join(root, MOD_ID);
    // The check reads every file of the build; once it has, a sweep removes the folder before the
    // touch that would have claimed it.
    let swept = false;
    const files = mod.files;
    const racing: ShippedClaudeMod = {
      id: mod.id,
      files: new (class extends Map<string, Buffer> {
        *[Symbol.iterator](): MapIterator<[string, Buffer]> {
          yield* files;
          if (!swept) {
            swept = true;
            rmSync(folder, { recursive: true, force: true });
          }
        }
      })(files),
    };
    expect(materialiseClaudeMod(racing, root)).toEqual({ id: MOD_ID, folder });
    expect(swept).toBe(true);
    expectHolds(folder, mod);
    expect(readdirSync(root)).toEqual([MOD_ID]);
  });

  it('still removes an unused folder, leaving no aside behind', () => {
    const root = join(scratch, 'claude-mod');
    mkdirSync(join(root, 'aaaaaaaaaaaa'), { recursive: true });
    const now = Date.now();
    setAge(join(root, 'aaaaaaaaaaaa'), now, 40 * DAY);
    const points: string[] = [];
    sweepClaudeModHome(root, join(root, 'none'), now, (_path, point) => points.push(point));
    expect(points).toEqual(['judged', 'aside']);
    expect(readdirSync(root)).toEqual([]);
  });
});
