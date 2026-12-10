import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Directory listings come back in reverse name order here: most local filesystems already list by
// name, which would hide a reader that forgot to sort the drop-ins.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readdirSync = ((...args: Parameters<typeof fs.readdirSync>) =>
    (fs.readdirSync(...args) as unknown[]).slice().reverse()) as typeof fs.readdirSync;
  return { ...fs, default: { ...fs, readdirSync }, readdirSync };
});
import {
  managedModNotice,
  managedModPolicy,
  managedSettingsSources,
  readManagedSettingsTiers,
  type ManagedSettingsSources,
  type ManagedSettingsTiers,
} from '../src/managed-mod-policy.js';

const ID = '0123456789ab';
const OLDER = 'aaaaaaaaaaaa';
const LIMIT = { pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: true } } } };
const limit = (value: unknown, key = 'cc-plugin-sec-default@builtin') =>
  ({ pluginConfigs: { [key]: { options: { allowManagedModsOnly: value } } } });
const enable = (...ids: string[]) => ({ enabledPlugins: Object.fromEntries(ids.map(id => [`clodex-${id}@clodex`, true])) });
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

  it('finds server-managed settings in CLAUDE_CONFIG_DIR when it is set', () => {
    expect(managedSettingsSources('linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg' }).remoteFile)
      .toBe('/cfg/remote-settings.json');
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

  it('decodes a byte-order mark as Claude Code does, and skips a file over its 2 MiB limit', () => {
    const json = JSON.stringify(LIMIT);
    write(join(sources.managedDir, 'managed-settings.d', '10-utf8.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]));
    write(join(sources.managedDir, 'managed-settings.d', '20-utf16.json'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]));
    write(join(sources.managedDir, 'managed-settings.d', '30-huge.json'), `{"pad":"${'x'.repeat(2 * 1024 * 1024)}"}`);
    expect(readManagedSettingsTiers(sources, () => undefined).file).toEqual([LIMIT, LIMIT]);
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
      expect(policy, higher).toEqual({ modsLimited: true, enabled: [], enabledUnused: [ID] });
    }
    // The policy only in a lower source, under a higher one with other settings: not in force.
    expect(managedModPolicy(tiers({ remote: [{ model: 'x' }], file: [LIMIT] })).modsLimited).toBe(false);
    expect(managedModPolicy(tiers({ mdm: [{ model: 'x' }], file: [LIMIT] })).modsLimited).toBe(false);
    // A higher source holding only keys that are not settings does not take over.
    const behaviourOnly = managedModPolicy(tiers({ remote: [{ $schema: 'x', wslInheritsWindowsSettings: true }], file: [LIMIT, enable(ID)] }));
    expect(behaviourOnly).toEqual({ modsLimited: true, enabled: [ID], enabledUnused: [] });
  });

  it('combines every source when the first one at or above the one in use says "merge", the higher winning', () => {
    const merge = { managedSourcesBehavior: 'merge' };
    expect(managedModPolicy(tiers({ remote: [{ ...LIMIT, ...merge }], file: [enable(ID)] })))
      .toEqual({ modsLimited: true, enabled: [ID], enabledUnused: [] });
    expect(managedModPolicy(tiers({ remote: [merge], mdm: [LIMIT], file: [enable(ID)] })).enabled).toEqual([ID]);
    expect(managedModPolicy(tiers({ remote: [{ ...limit(false), ...merge }], file: [LIMIT] })).modsLimited).toBe(false);
    // "merge" only below the source in use does not count.
    expect(managedModPolicy(tiers({ remote: [LIMIT], file: [{ ...merge, ...enable(ID) }] })).enabled).toEqual([]);
  });

  it('lists the clodex builds enabledPlugins turns on with true, and nothing else', () => {
    const policy = managedModPolicy(tiers({ file: [
      { enabledPlugins: {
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
    ] }));
    expect(policy.enabled).toEqual([OLDER]);
  });
});

describe('managedModNotice', () => {
  const DIR = '/opt/clodex/dist/claude-mod';
  const policy = (enabled: string[], enabledUnused: string[] = []) => ({ modsLimited: true, enabled, enabledUnused });

  it('says nothing when the policy is off, or managed settings enable this very build', () => {
    expect(managedModNotice({ modsLimited: false, enabled: [], enabledUnused: [] }, ID, DIR)).toBeNull();
    expect(managedModNotice(policy([ID]), ID, DIR)).toBeNull();
    expect(managedModNotice(policy([OLDER, ID]), ID, DIR)).toBeNull();
  });

  it('names the policy, the folder to install and the entry to enable when nothing enables a clodex build', () => {
    const text = managedModNotice(policy([]), ID, DIR)!;
    expect(text).toContain('(allowManagedModsOnly), and they enable no build of clodex\'s mod, not this clodex\'s mod build');
    expect(text).toContain('so agents cannot use clodex models');
    expect(text).toContain(`install it from ${DIR} (README.md there)`);
    expect(text).toContain(`"clodex-${ID}@clodex": true in the managed settings Claude Code uses`);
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
    expect(text).toContain('they enable it only in a managed source Claude Code does not use here');
    expect(managedModNotice(policy([], [OLDER]), ID, DIR)).not.toContain('does not use here');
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
    expect(notice()).toContain('they enable it only in a managed source Claude Code does not use here');
  });
});
