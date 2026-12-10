import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  managedModNotice,
  managedModPolicy,
  managedSettingsSources,
  readManagedSettingsDocuments,
  type ManagedSettingsSources,
} from '../src/managed-mod-policy.js';

const ID = '0123456789ab';
const OLDER = 'aaaaaaaaaaaa';
const limit = (value: unknown, key = 'cc-plugin-sec-default@builtin') =>
  ({ pluginConfigs: { [key]: { options: { allowManagedModsOnly: value } } } });

let scratch: string;
let sources: ManagedSettingsSources;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'clodex-managed-policy-'));
  sources = { managedDir: join(scratch, 'managed'), remoteFile: join(scratch, 'config', 'remote-settings.json'), plists: [] };
});
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

function write(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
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

describe('readManagedSettingsDocuments', () => {
  it('reads the managed file, then its drop-ins by name, then MDM, then server-managed settings', () => {
    write(join(sources.managedDir, 'managed-settings.json'), { n: 'file' });
    write(join(sources.managedDir, 'managed-settings.d', '50-b.json'), { n: 'b' });
    write(join(sources.managedDir, 'managed-settings.d', '10-a.json'), { n: 'a' });
    write(join(sources.managedDir, 'managed-settings.d', 'notes.txt'), { n: 'not json' });
    write(join(sources.managedDir, 'managed-settings.d', '20-broken.json'), '{ nope');
    write(sources.remoteFile, { n: 'remote' });
    const read: string[] = [];
    const documents = readManagedSettingsDocuments(
      { ...sources, plists: ['/user.plist', '/device.plist'] },
      path => { read.push(path); return path === '/device.plist' ? { n: 'mdm' } : undefined; },
    );
    expect(documents).toEqual([{ n: 'file' }, { n: 'a' }, { n: 'b' }, { n: 'mdm' }, { n: 'remote' }]);
    expect(read).toEqual(['/user.plist', '/device.plist']);
  });

  it('takes the most specific MDM file that answers, and reads nothing where there is nothing', () => {
    const documents = readManagedSettingsDocuments(
      { ...sources, plists: ['/user.plist', '/device.plist'] },
      path => ({ n: path }),
    );
    expect(documents).toEqual([{ n: '/user.plist' }]);
    expect(readManagedSettingsDocuments(sources, () => undefined)).toEqual([]);
  });
});

describe('managedModPolicy', () => {
  it('turns on for any value but false, as Claude Code does', () => {
    for (const value of [true, 'yes', 1, 0, '', null, {}]) {
      expect(managedModPolicy([limit(value)]).modsLimited, JSON.stringify(value)).toBe(true);
    }
    expect(managedModPolicy([limit(false)]).modsLimited).toBe(false);
    expect(managedModPolicy([{ pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: {} } } }]).modsLimited).toBe(false);
    expect(managedModPolicy([{}, 'not settings', null, []]).modsLimited).toBe(false);
  });

  it('reads the older plugin name too, the full name winning when both are set', () => {
    expect(managedModPolicy([limit(true, 'sec-default@builtin')]).modsLimited).toBe(true);
    const both = (older: unknown, full: unknown) => ({ pluginConfigs: {
      'sec-default@builtin': { options: { allowManagedModsOnly: older } },
      'cc-plugin-sec-default@builtin': { options: { allowManagedModsOnly: full } },
    } });
    expect(managedModPolicy([both(true, false)]).modsLimited).toBe(false);
    expect(managedModPolicy([both(false, true)]).modsLimited).toBe(true);
  });

  it('lets a later document replace an earlier one, and one that does not set it leave it', () => {
    expect(managedModPolicy([limit(true), limit(false)]).modsLimited).toBe(false);
    expect(managedModPolicy([limit(false), limit(true)]).modsLimited).toBe(true);
    expect(managedModPolicy([limit(true), { enabledPlugins: {} }]).modsLimited).toBe(true);
  });

  it('lists the clodex builds enabledPlugins turns on with true, and nothing else', () => {
    const policy = managedModPolicy([
      { enabledPlugins: {
        [`clodex-${OLDER}@corp`]: true,
        [`clodex-${ID}@clodex`]: true,
        'clodex-bbbbbbbbbbbb@clodex': ['1.0.0'],
        'clodex-cccccccccccc@clodex': 'true',
        'clodex-dddddddddddd': true,
        'clodex-XYZ@clodex': true,
        'formatter@tools': true,
      } },
      { enabledPlugins: { [`clodex-${ID}@clodex`]: false } },
    ]);
    expect(policy.enabled).toEqual([{ id: OLDER, marketplace: 'corp' }]);
  });
});

describe('managedModNotice', () => {
  const DIR = '/opt/clodex/dist/claude-mod';

  it('says nothing when the policy is off, or managed settings enable this very build', () => {
    expect(managedModNotice({ modsLimited: false, enabled: [] }, ID, DIR)).toBeNull();
    expect(managedModNotice({ modsLimited: true, enabled: [{ id: ID, marketplace: 'corp' }] }, ID, DIR)).toBeNull();
    expect(managedModNotice(
      { modsLimited: true, enabled: [{ id: OLDER, marketplace: 'corp' }, { id: ID, marketplace: 'corp' }] }, ID, DIR,
    )).toBeNull();
  });

  it('names the policy, the folder to install and the entry to enable when nothing enables a clodex build', () => {
    const text = managedModNotice({ modsLimited: true, enabled: [] }, ID, DIR)!;
    expect(text).toContain('(allowManagedModsOnly)');
    expect(text).toContain('do not enable clodex\'s mod, so agents in this session cannot use clodex models');
    expect(text).toContain(`install it from ${DIR} (README.md there)`);
    expect(text).toContain(`"clodex-${ID}@clodex": true`);
  });

  it('names the out-of-date build, and keeps its marketplace, when managed settings enable another one', () => {
    const text = managedModNotice({ modsLimited: true, enabled: [{ id: OLDER, marketplace: 'corp' }] }, ID, DIR)!;
    expect(text).toContain(`they enable clodex-${OLDER}, not this clodex's mod build ${ID}`);
    expect(text).toContain(`"clodex-${ID}@corp": true`);
  });

  it('reads end to end from the managed folder: a drop-in that turns the policy on, and one that installs the build', () => {
    write(join(sources.managedDir, 'managed-settings.d', '10-policy.json'), limit(true));
    const notice = (): string | null =>
      managedModNotice(managedModPolicy(readManagedSettingsDocuments(sources, () => undefined)), ID, DIR);
    expect(notice()).toContain('(allowManagedModsOnly)');
    write(join(sources.managedDir, 'managed-settings.d', '50-clodex.json'), { enabledPlugins: { [`clodex-${ID}@clodex`]: true } });
    expect(notice()).toBeNull();
  });
});
