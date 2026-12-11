import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Directory listings come back in descending name order here: most local filesystems already list
// by name, which would hide a reader that forgot to sort the drop-ins.
// `closeFails` makes closing a file fail after it has closed, as a failing disk can.
const faults = vi.hoisted(() => ({ closeFails: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readdirSync = ((...args: Parameters<typeof fs.readdirSync>) =>
    (fs.readdirSync(...args) as string[]).slice().sort().reverse()) as typeof fs.readdirSync;
  const closeSync = (fd: number) => {
    fs.closeSync(fd);
    if (faults.closeFails) throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
  };
  return { ...fs, default: { ...fs, readdirSync, closeSync }, readdirSync, closeSync };
});
// The home folder a leading `~` in a marketplace path expands to, so a test never touches the real one.
const home = vi.hoisted(() => ({ dir: '', fails: false }));
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>();
  const homedir = () => {
    if (home.fails) throw new Error('no home folder');
    return home.dir || os.homedir();
  };
  return { ...os, default: { ...os, homedir }, homedir };
});
import { buildClaudeMod } from '../scripts/build-claude-mod.mjs';
import { readShippedClaudeMod } from '../src/claude-mod-package.js';
import {
  managedModNotice,
  managedModPolicy,
  managedSettingsSources,
  marketplaceLacksPlugin,
  readManagedModPolicy,
  readManagedSettingsTiers,
  type ManagedSettingsSources,
  type ManagedSettingsTiers,
} from '../src/managed-mod-policy.js';

const ID = '0123456789ab';
const OLDER = 'aaaaaaaaaaaa';
const LIMIT = { pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: true } } } };
const limit = (value: unknown, key = 'cc-plugin-sec-default@builtin') =>
  ({ pluginConfigs: { [key]: { options: { allowManagedModsOnly: value } } } });
/** Marketplaces declared as git repositories, which clodex cannot look into and so takes on trust. */
const DECLARED = { extraKnownMarketplaces: Object.fromEntries(['clodex', 'corp'].map(name =>
  [name, { source: { source: 'github', repo: `example/${name}` } }])) };
const enable = (...ids: string[]) => ({
  ...DECLARED,
  enabledPlugins: Object.fromEntries(ids.map(id => [`clodex-${id}@clodex`, true])),
});
const tiers = (partial: Partial<ManagedSettingsTiers>): ManagedSettingsTiers => ({ remote: [], mdm: [], file: [], ...partial });

let scratch: string;
let sources: ManagedSettingsSources;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'clodex-managed-policy-'));
  sources = { managedDir: join(scratch, 'managed'), remoteFile: join(scratch, 'config', 'remote-settings.json'), plists: [] };
});
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

function write(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value));
}

describe('managedSettingsSources', () => {
  it('names the folders Claude Code reads managed settings from, per platform', () => {
    const env = { HOME: '/home/u' };
    expect(managedSettingsSources('linux', env)).toEqual({
      managedDir: '/etc/claude-code', remoteFile: '/home/u/.claude/remote-settings.json', plists: [],
    });
    expect(managedSettingsSources('win32', env).managedDir).toBe('C:\\Program Files\\ClaudeCode');
    const mac = managedSettingsSources('darwin', env);
    expect(mac.managedDir).toBe('/Library/Application Support/ClaudeCode');
    expect(mac.plists.at(-1)).toBe('/Library/Managed Preferences/com.anthropic.claudecode.plist');
    expect(mac.plists).toHaveLength(2);
    expect(mac.plists[0]).toMatch(/^\/Library\/Managed Preferences\/[^/]+\/com\.anthropic\.claudecode\.plist$/);
  });

  it('finds server-managed settings in CLAUDE_CONFIG_DIR as Claude Code does: as given, NFC-normalised', () => {
    expect(managedSettingsSources('linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg' }).remoteFile)
      .toBe('/cfg/remote-settings.json');
    expect(managedSettingsSources('linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg ' }).remoteFile)
      .toBe('/cfg /remote-settings.json');
    expect(managedSettingsSources('linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cafe\u0301' }).remoteFile)
      .toBe('/caf\u00e9/remote-settings.json');
  });
});

describe('readManagedSettingsTiers', () => {
  it('reads each source: the managed file then its drop-ins by name, the first MDM file that answers, server-managed settings', () => {
    write(join(sources.managedDir, 'managed-settings.json'), { n: 'file' });
    write(join(sources.managedDir, 'managed-settings.d', '50-b.json'), { n: 'b' });
    write(join(sources.managedDir, 'managed-settings.d', '10-a.json'), { n: 'a' });
    write(join(sources.managedDir, 'managed-settings.d', 'notes.txt'), { n: 'not json' });
    write(join(sources.managedDir, 'managed-settings.d', '.hidden.json'), { n: 'hidden' });
    write(join(sources.managedDir, 'managed-settings.d', '20-broken.json'), '{ nope');
    mkdirSync(join(sources.managedDir, 'managed-settings.d', '30-folder.json'));
    write(sources.remoteFile, { n: 'remote' });
    const read: string[] = [];
    const result = readManagedSettingsTiers(
      { ...sources, plists: ['/user.plist', '/device.plist', '/never.plist'] },
      path => { read.push(path); return path === '/device.plist' ? { n: 'mdm' } : undefined; },
    );
    expect(result).toEqual({ remote: [{ n: 'remote' }], mdm: [{ n: 'mdm' }], file: [{ n: 'file' }, { n: 'a' }, { n: 'b' }] });
    // The first MDM file that answers is the one used; nothing after it is converted.
    expect(read).toEqual(['/user.plist', '/device.plist']);
    expect(readManagedSettingsTiers(sources, () => undefined).mdm).toEqual([]);
  });

  it('decodes a byte-order mark as Claude Code does, and skips a file over its size limit', () => {
    const json = JSON.stringify(LIMIT);
    write(join(sources.managedDir, 'managed-settings.d', '10-utf8.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]));
    write(join(sources.managedDir, 'managed-settings.d', '20-utf16.json'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]));
    const big = JSON.stringify({ ...LIMIT, pad: 'x'.repeat(3 * 1024 * 1024) });
    write(join(sources.managedDir, 'managed-settings.d', '30-huge.json'), big);
    // The server-managed cache has a larger limit, 8 MiB.
    write(sources.remoteFile, big);
    const read = readManagedSettingsTiers(sources, () => undefined);
    expect(read.file).toEqual([LIMIT, LIMIT]);
    expect(read.remote).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('skips a FIFO without waiting for a writer to open it', () => {
    mkdirSync(sources.managedDir, { recursive: true });
    expect(spawnSync('mkfifo', [join(sources.managedDir, 'managed-settings.json')]).status).toBe(0);
    expect(readManagedSettingsTiers(sources, () => undefined).file).toEqual([]);
  });

  it('reads nothing where there is nothing', () => {
    expect(readManagedSettingsTiers(sources, () => undefined)).toEqual({ remote: [], mdm: [], file: [] });
  });
});

describe('managedModPolicy', () => {
  it('turns on for any value the settings schema takes but false, and off for one it rejects', () => {
    for (const value of [true, 'yes', 'false', 1, 0, '', ['a']]) {
      expect(managedModPolicy(tiers({ file: [limit(value)] })).modsLimited, JSON.stringify(value)).toBe(true);
    }
    for (const value of [false, null, {}, [1], undefined]) {
      expect(managedModPolicy(tiers({ file: [limit(value)] })).modsLimited, JSON.stringify(value)).toBe(false);
    }
    expect(managedModPolicy(tiers({ file: [{}, 'not settings', null, []] })).modsLimited).toBe(false);
  });

  it('reads only the full plugin name, as Claude Code\'s check does', () => {
    expect(managedModPolicy(tiers({ file: [limit(true, 'sec-default@builtin')] })).modsLimited).toBe(false);
  });

  it('lets a later drop-in replace an earlier one, and one that does not set it leave it', () => {
    expect(managedModPolicy(tiers({ file: [limit(true), limit(false)] })).modsLimited).toBe(false);
    expect(managedModPolicy(tiers({ file: [limit(false), limit(true)] })).modsLimited).toBe(true);
    expect(managedModPolicy(tiers({ file: [LIMIT, { enabledPlugins: {} }] })).modsLimited).toBe(true);
  });

  it('uses only the highest source with settings: server-managed, then MDM, then the managed folder', () => {
    // The policy from a higher source, the entry only in a lower one: Claude Code ignores the entry.
    for (const higher of ['remote', 'mdm'] as const) {
      const policy = managedModPolicy(tiers({ [higher]: [LIMIT], file: [enable(ID)] }));
      expect(policy, higher).toEqual({ modsLimited: true, enabled: [], enabledUnused: [ID], stranded: [] });
    }
    // The policy only in a lower source, under a higher one with other settings: not in force.
    expect(managedModPolicy(tiers({ remote: [{ model: 'x' }], file: [LIMIT] })).modsLimited).toBe(false);
    expect(managedModPolicy(tiers({ mdm: [{ model: 'x' }], file: [LIMIT] })).modsLimited).toBe(false);
    // A higher source holding no setting, only composition keys or empty maps, does not take over.
    for (const empty of [{ wslInheritsWindowsSettings: true }, { enabledPlugins: {} }, { pluginConfigs: { x: { options: {} } } }]) {
      const policy = managedModPolicy(tiers({ remote: [empty], mdm: [empty], file: [LIMIT, enable(ID)] }));
      expect(policy, JSON.stringify(empty)).toEqual({ modsLimited: true, enabled: [ID], enabledUnused: [], stranded: [] });
    }
    // An empty list is a setting, though: that source takes over.
    expect(managedModPolicy(tiers({ remote: [{ deniedModels: [] }], file: [LIMIT] })).modsLimited).toBe(false);
  });

  it('combines every source when the first one at or above the one in use says "merge", the higher winning', () => {
    const merge = { managedSourcesBehavior: 'merge' };
    expect(managedModPolicy(tiers({ remote: [{ ...LIMIT, ...merge }], file: [enable(ID)] })))
      .toEqual({ modsLimited: true, enabled: [ID], enabledUnused: [], stranded: [] });
    expect(managedModPolicy(tiers({ remote: [merge], mdm: [LIMIT], file: [enable(ID)] })).enabled).toEqual([ID]);
    expect(managedModPolicy(tiers({ remote: [{ ...limit(false), ...merge }], file: [LIMIT] })).modsLimited).toBe(false);
    // "merge" only below the source in use does not count.
    expect(managedModPolicy(tiers({ remote: [LIMIT], file: [{ ...merge, ...enable(ID) }] })).enabled).toEqual([]);
    // A value the schema rejects is not a directive, so it does not hide a valid one below it.
    expect(managedModPolicy(tiers({ remote: [{ managedSourcesBehavior: 'MERGE' }], mdm: [{ ...LIMIT, ...merge }], file: [enable(ID)] })).enabled)
      .toEqual([ID]);
  });

  it('reads each unused source on its own when saying an entry there has no effect', () => {
    // A false in the source in use, a true in an unused one: that entry is the one to point at, and
    // a false in another unused source does not cancel it.
    const policy = managedModPolicy(tiers({
      remote: [{ ...LIMIT, enabledPlugins: { [`clodex-${ID}@clodex`]: false } }],
      mdm: [enable(ID)],
      file: [{ enabledPlugins: { [`clodex-${ID}@clodex`]: false } }],
    }));
    expect(policy).toEqual({ modsLimited: true, enabled: [], enabledUnused: [ID], stranded: [] });
  });

  it('lists the clodex builds enabledPlugins turns on with true, and nothing else', () => {
    const policy = managedModPolicy(tiers({ file: [
      { ...DECLARED, enabledPlugins: {
        [`clodex-${OLDER}@corp`]: true,
        [`clodex-${ID}@clodex`]: true,
        'clodex-bbbbbbbbbbbb@clodex': ['1.0.0'],
        'clodex-cccccccccccc@clodex': 'true',
        'clodex-dddddddddddd': true,
        'clodex-XYZ@clodex': true,
        'formatter@tools': true,
      } },
      // false turns one off; a malformed value does not replace the earlier entry.
      { enabledPlugins: { [`clodex-${ID}@clodex`]: false, [`clodex-${OLDER}@corp`]: 'yes' } },
      { enabledPlugins: { [`clodex-${OLDER}@corp`]: [1] } },
    ] }));
    expect(policy.enabled).toEqual([OLDER]);
    // A list of versions is a valid entry, and leaves the plugin off.
    expect(managedModPolicy(tiers({ file: [enable(ID), { enabledPlugins: { [`clodex-${ID}@clodex`]: ['1.0.0'] } }] })).enabled)
      .toEqual([]);
  });

  it('strands a build only when a folder the settings certainly declare plainly lacks it', () => {
    const shipped = join(scratch, 'shipped');
    buildClaudeMod({ outDir: shipped });
    const id = readShippedClaudeMod(shipped)!.id;
    const directory = (path: string) => ({ source: { source: 'directory', path } });
    const entry = { [`clodex-${id}@corp`]: true };
    const policy = (settings: Record<string, unknown>, extra: Partial<ManagedSettingsTiers> = {}) =>
      managedModPolicy(tiers({ file: [LIMIT, { enabledPlugins: entry, ...settings }], ...extra }));
    const empty = join(scratch, 'empty');
    mkdirSync(empty);
    // The shipped folder, copied where the declaration says: Claude Code can load it.
    expect(policy({ extraKnownMarketplaces: { corp: directory(shipped) } })).toMatchObject({ enabled: [id], stranded: [] });
    // Declared as a folder that does not hold it, under either name for the declarations.
    for (const key of ['extraKnownMarketplaces', 'additionalMarketplaces']) {
      expect(policy({ [key]: { corp: directory(empty) } }), key)
        .toMatchObject({ enabled: [], stranded: [{ id, marketplace: 'corp', folder: empty }] });
    }
    // The newer name wins where both are given.
    expect(policy({ extraKnownMarketplaces: { corp: directory(shipped) }, additionalMarketplaces: { corp: directory(empty) } }))
      .toMatchObject({ enabled: [id] });
    // A leading ~ is the home folder, as Claude Code expands it.
    home.dir = scratch;
    expect(policy({ extraKnownMarketplaces: { corp: directory('~/shipped') } })).toMatchObject({ enabled: [id], stranded: [] });
    expect(policy({ extraKnownMarketplaces: { corp: directory('~/empty') } })).toMatchObject({ stranded: [{ id, folder: empty }] });
    home.dir = '';
    // What clodex cannot settle is taken on trust: no declaration (a strict allowlist and a
    // registered marketplace can stand in for one), another kind of source, a relative path, or
    // sources in use that disagree about the folder.
    expect(policy({})).toMatchObject({ enabled: [id], stranded: [] });
    expect(policy({ extraKnownMarketplaces: { corp: { source: { source: 'git', url: 'https://example.com/m.git' } } } }))
      .toMatchObject({ enabled: [id] });
    expect(policy({ extraKnownMarketplaces: { corp: directory('mods/corp') } })).toMatchObject({ enabled: [id] });
    const merged = policy(
      { extraKnownMarketplaces: { corp: directory(shipped) } },
      { remote: [{ managedSourcesBehavior: 'merge', extraKnownMarketplaces: { corp: directory(empty) } }] },
    );
    expect(merged).toMatchObject({ enabled: [id], stranded: [] });
    const mergedTheOtherWay = policy(
      { extraKnownMarketplaces: { corp: directory(empty) } },
      { remote: [{ managedSourcesBehavior: 'merge', extraKnownMarketplaces: { corp: directory(shipped) } }] },
    );
    expect(mergedTheOtherWay).toMatchObject({ enabled: [id], stranded: [] });
    // A plugin folder with no manifest of its own can still load; a missing folder cannot.
    rmSync(join(shipped, `clodex-${id}`, '.claude-plugin', 'plugin.json'));
    expect(policy({ extraKnownMarketplaces: { corp: directory(shipped) } })).toMatchObject({ enabled: [id] });
    rmSync(join(shipped, `clodex-${id}`), { recursive: true });
    expect(policy({ extraKnownMarketplaces: { corp: directory(shipped) } })).toMatchObject({ stranded: [{ id, folder: shipped }] });
  });

  it('takes a marketplace manifest it cannot read as holding the build, however large', () => {
    const shipped = join(scratch, 'big');
    buildClaudeMod({ outDir: shipped });
    const id = readShippedClaudeMod(shipped)!.id;
    const manifest = join(shipped, '.claude-plugin', 'marketplace.json');
    // Claude Code reads a marketplace manifest of any size: past clodex's settings limit, it holds.
    appendFileSync(manifest, ' '.repeat(3 * 1024 * 1024));
    const policy = () => managedModPolicy(tiers({ file: [LIMIT, {
      extraKnownMarketplaces: { corp: { source: { source: 'directory', path: shipped } } },
      enabledPlugins: { [`clodex-${id}@corp`]: true },
    }] }));
    expect(policy()).toMatchObject({ enabled: [id], stranded: [] });
    // Unparseable: not settled either.
    writeFileSync(manifest, '{ not json');
    expect(policy()).toMatchObject({ enabled: [id], stranded: [] });
  });

  it('ignores what Claude Code\'s schema drops before choosing a source', () => {
    // A higher source whose only setting is a malformed plugin list does not take over.
    expect(managedModPolicy(tiers({ mdm: [{ enabledPlugins: { [`clodex-${ID}@corp`]: [1] } }], file: [LIMIT] })).modsLimited)
      .toBe(true);
  });

  it('reads a document nested past any sensible depth without failing, empty all the way down', () => {
    let deep: unknown = {};
    for (let level = 0; level < 12_000; level++) deep = { x: deep };
    // Empty maps however deep are no settings, so the source below stays in use.
    expect(managedModPolicy(tiers({ remote: [{ extraKnownMarketplaces: deep }], file: [LIMIT] })).modsLimited).toBe(true);
  });

  it('reads a document with more keys than a call takes arguments, empty all the way down', () => {
    const wide = Object.fromEntries(Array.from({ length: 160_000 }, (_, key) => [`m${key}`, {}]));
    expect(managedModPolicy(tiers({ remote: [{ extraKnownMarketplaces: wide }], file: [LIMIT] })).modsLimited).toBe(true);
  });

  it('counts anything going wrong while reading this machine\'s settings as no policy', () => {
    const config = join(scratch, 'config');
    mkdirSync(config);
    writeFileSync(join(config, 'remote-settings.json'), JSON.stringify({
      ...LIMIT,
      extraKnownMarketplaces: { corp: { source: { source: 'directory', path: '~/mods' } } },
      enabledPlugins: { [`clodex-${ID}@corp`]: true },
    }));
    const inherited = process.env['CLAUDE_CONFIG_DIR'];
    process.env['CLAUDE_CONFIG_DIR'] = config;
    try {
      home.dir = scratch;
      expect(readManagedModPolicy().modsLimited).toBe(true);
      // Expanding `~` fails: the launch goes on as if there were no managed settings.
      home.fails = true;
      expect(readManagedModPolicy()).toEqual({ modsLimited: false, enabled: [], enabledUnused: [], stranded: [] });
    } finally {
      home.fails = false;
      home.dir = '';
      if (inherited === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = inherited;
    }
  });
});

describe('marketplaceLacksPlugin', () => {
  const NAME = `clodex-${ID}`;
  let market: string;
  let manifest: string;
  beforeEach(() => {
    market = join(scratch, 'market');
    manifest = join(market, '.claude-plugin', 'marketplace.json');
    mkdirSync(join(market, '.claude-plugin'), { recursive: true });
  });
  afterEach(() => { faults.closeFails = false; });
  const catalog = (plugins: unknown) => writeFileSync(manifest, JSON.stringify({ name: 'corp', owner: { name: 'Corp' }, plugins }));

  it('finds the build missing from a catalog that lists named plugins without it, or no catalog', () => {
    catalog([]);
    expect(marketplaceLacksPlugin(market, NAME)).toBe(true);
    catalog([{ name: 'other', source: './other' }]);
    expect(marketplaceLacksPlugin(market, NAME)).toBe(true);
    rmSync(manifest);
    expect(marketplaceLacksPlugin(market, NAME)).toBe(true);
  });

  it('takes a catalog of another shape, or one it cannot reach, as holding the build', () => {
    for (const plugins of [{}, [null], [{ source: './other' }], [{ name: 7, source: './other' }]]) {
      catalog(plugins);
      expect(marketplaceLacksPlugin(market, NAME), JSON.stringify(plugins)).toBe(false);
    }
    rmSync(manifest);
    symlinkSync('marketplace.json', manifest);
    expect(marketplaceLacksPlugin(market, NAME), 'a manifest that links to itself').toBe(false);
    const file = join(scratch, 'not-a-folder');
    writeFileSync(file, '');
    expect(marketplaceLacksPlugin(file, NAME), 'a marketplace path that is a file').toBe(false);
  });

  it('finds the build missing only when nothing at all is where its entry points', () => {
    const at = (source: string) => {
      catalog([{ name: NAME, source }]);
      return marketplaceLacksPlugin(market, NAME);
    };
    expect(at('./nothing')).toBe(true);
    writeFileSync(join(market, 'file'), '');
    expect(at('./file'), 'a file where the folder belongs').toBe(false);
    expect(at('./file/inside'), 'a file in the way').toBe(false);
    symlinkSync('loop', join(market, 'loop'));
    expect(at('./loop'), 'a link to itself').toBe(false);
    mkdirSync(join(market, 'folder'));
    expect(at('./folder')).toBe(false);
  });

  it('reads a catalog past the settings limit, and stops at its own', () => {
    const padded = (bytes: number) => {
      const head = JSON.stringify({ name: 'corp', owner: { name: 'Corp' }, plugins: [] });
      writeFileSync(manifest, Buffer.concat([Buffer.from(head), Buffer.alloc(bytes - head.length, ' ')]));
    };
    padded(3 * 1024 * 1024);
    expect(marketplaceLacksPlugin(market, NAME)).toBe(true);
    padded(64 * 1024 * 1024 + 1);
    expect(marketplaceLacksPlugin(market, NAME), 'past 64 MiB').toBe(false);
  });

  it('keeps a failure to close the catalog to itself', () => {
    faults.closeFails = true;
    catalog([]);
    expect(marketplaceLacksPlugin(market, NAME)).toBe(true);
    writeFileSync(manifest, '{ not json');
    expect(marketplaceLacksPlugin(market, NAME)).toBe(false);
  });
});

describe('managedModNotice', () => {
  const DIR = '/opt/clodex/dist/claude-mod';
  const policy = (enabled: string[], enabledUnused: string[] = [], stranded: Array<{ id: string; marketplace: string; folder: string }> = []) =>
    ({ modsLimited: true, enabled, enabledUnused, stranded });

  it('says nothing when the policy is off, or managed settings enable this very build', () => {
    expect(managedModNotice({ modsLimited: false, enabled: [], enabledUnused: [], stranded: [] }, ID, DIR)).toBeNull();
    expect(managedModNotice(policy([ID]), ID, DIR)).toBeNull();
    expect(managedModNotice(policy([OLDER, ID]), ID, DIR)).toBeNull();
  });

  it('names the policy, the folder to install and the entry to enable when nothing enables a clodex build', () => {
    const text = managedModNotice(policy([]), ID, DIR)!;
    expect(text).toContain('(allowManagedModsOnly), and they enable no build of clodex\'s mod, not this clodex\'s mod build');
    expect(text).toContain('so agents cannot use clodex models');
    expect(text).toContain(`enable "clodex-${ID}@clodex": true in the managed settings Claude Code uses, `
      + `after copying ${DIR} (README.md there).`);
    expect(text).not.toContain('does not use here');
  });

  it('names out-of-date builds, at most three, and always the shipped marketplace\'s entry', () => {
    const one = managedModNotice(policy([OLDER]), ID, DIR)!;
    expect(one).toContain(`they enable clodex-${OLDER}, not this clodex's mod build ${ID}`);
    expect(one).toContain(`"clodex-${ID}@clodex": true`);
    const many = managedModNotice(policy(['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(12))), ID, DIR)!;
    expect(many).toContain('they enable clodex-aaaaaaaaaaaa, clodex-bbbbbbbbbbbb, clodex-cccccccccccc and 2 more, not');
  });

  it('says when this build is enabled only in a managed source Claude Code does not use', () => {
    const text = managedModNotice(policy([], [ID]), ID, DIR)!;
    expect(text).toContain(`they enable this clodex's mod build ${ID} only in a managed source Claude Code does not use here`);
    expect(managedModNotice(policy([], [OLDER]), ID, DIR)).not.toContain('does not use here');
  });

  it('says when this build is enabled but Claude Code cannot load it', () => {
    expect(managedModNotice(policy([], [], [{ id: ID, marketplace: 'corp', folder: '/srv/mods' }]), ID, DIR))
      .toContain(`and they enable "clodex-${ID}@corp", but marketplace "corp" (/srv/mods) does not hold that build, so`);
  });

  it('reads end to end from the managed folder: a drop-in that turns the policy on, and one that installs the build', () => {
    write(join(sources.managedDir, 'managed-settings.d', '10-policy.json'), LIMIT);
    const notice = (): string | null =>
      managedModNotice(managedModPolicy(readManagedSettingsTiers(sources, () => undefined)), ID, DIR);
    expect(notice()).toContain('(allowManagedModsOnly)');
    write(join(sources.managedDir, 'managed-settings.d', '50-clodex.json'), enable(ID));
    expect(notice()).toBeNull();
    // Server-managed settings that set anything take over from the folder, entry and all.
    write(sources.remoteFile, LIMIT);
    expect(notice()).toContain('only in a managed source Claude Code does not use here');
  });
});
