// The Bash env file: the mod's static `env.sh`, sourced by real shells with the environment a launch
// passes, and the launcher side that builds that environment and releases an inherited one.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BASH_RESTORED_VARIABLES,
  bashEnvReverts,
  launchTakesBashEnvFile,
  releaseInheritedBashEnv,
  withBashEnvFile,
} from '../src/bash-env-file.js';
import { recordNetworkEnvMutation } from '../src/network-env.js';

const modSource = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'claude-mod');
const scriptPath = join(modSource, 'env.sh');
const script = readFileSync(scriptPath, 'utf8');

const SHELLS = ['sh', 'bash', 'zsh', 'dash'].filter(shell => spawnSync('sh', ['-c', `command -v ${shell}`]).status === 0);

/** Values no quoting short cut survives. */
const AWKWARD = [
  'http://user:p@ss w0rd@corp:3128',
  `it's "quoted" $HOME \`id\` $(id) \\ back`,
  'two\nlines',
  '* ? [a] ~ ; & | > <',
];

const PROXY = 'http://127.0.0.1:45555';
const CA = '/clodex/ca.pem';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-bash-env-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/**
 * A proxy launch's environment as `clodex claude --proxy` builds it: `user` is the caller's, the
 * network values and the mod's variables are clodex's, and `settings` stands in for a settings
 * layer that changes values after the launch (Claude Code applies those before Bash runs).
 */
function proxyLaunch(user: NodeJS.ProcessEnv, settings: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'darwin'): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...user, HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, https_proxy: PROXY, http_proxy: PROXY, NODE_EXTRA_CA_CERTS: CA };
  delete child.NO_PROXY;
  recordNetworkEnvMutation(user, child);
  const modFolder = '/clodex/claude-mod/abcdefabcdef';
  const withMod: NodeJS.ProcessEnv = {
    ...child,
    CLAUDE_CODE_PLUGIN_DIRS: [user.CLAUDE_CODE_PLUGIN_DIRS, modFolder].filter(Boolean).join(':'),
    CLODEX_MOD_ID: 'abcdefabcdef',
    CLODEX_MOD_DATA: '/clodex/claude-mod/bridges/proxy-45555.json',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000',
    CLODEX_MOD_SEED: '500000',
  };
  const launched = withBashEnvFile(withMod, child, modSource, platform);
  return { ...launched, ...settings };
}

/** What a command sees after `shell` sources `CLAUDE_ENV_FILE`, behind `prelude`. */
function bashSees(shell: string, env: NodeJS.ProcessEnv, prelude = ''): { env: Record<string, string>; leaks: string } {
  const result = spawnSync(shell, ['-c', `${prelude}
. "$CLAUDE_ENV_FILE"
for __name in __clodex_set __clodex_launched __clodex_had __clodex_was __clodex_has __clodex_now __clodex_own __clodex_xtrace __clodex_verbose; do
  eval "[ -z \\"\\\${\$__name+x}\\" ] || printf '%s ' \$__name"
done
printf '|'
command -v __clodex_revert >/dev/null 2>&1 && printf 'function'
printf '\\n'
exec "$1" -e 'process.stdout.write(JSON.stringify(process.env))'`, shell, process.execPath], {
    env: Object.fromEntries(Object.entries({ PATH: process.env.PATH, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    encoding: 'utf8',
    // A socket on stdin makes bash read ~/.bashrc, as for rsh.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const newline = result.stdout.indexOf('\n');
  return { leaks: result.stdout.slice(0, newline), env: JSON.parse(result.stdout.slice(newline + 1)) as Record<string, string> };
}

const CLODEX_NAMES = ['HTTP_PROXY', 'https_proxy', 'http_proxy', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_CLODEX_NETWORK_ENV',
  'CLODEX_MOD_ID', 'CLODEX_MOD_DATA', 'CLODEX_MOD_SEED', 'CLODEX_MOD_LOADED', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'];

describe.each(SHELLS)('env.sh sourced by %s', shell => {
  it.each(AWKWARD)('puts back the user\'s own values exactly: %j', value => {
    const own = join(root, `my "env" ${shell}'s.sh`);
    writeFileSync(own, 'export USER_MARK=from-user-file\n');
    const env = proxyLaunch({ HTTPS_PROXY: value, NO_PROXY: `${value},internal`, CLAUDE_CODE_PLUGIN_DIRS: `/my ${value}`, CLAUDE_ENV_FILE: own });
    const { env: sees, leaks } = bashSees(shell, { ...env, CLODEX_MOD_LOADED: 'abcdefabcdef@1.0.0' });
    expect(sees).toMatchObject({
      HTTPS_PROXY: value,
      NO_PROXY: `${value},internal`,
      CLAUDE_CODE_PLUGIN_DIRS: `/my ${value}`,
      CLAUDE_ENV_FILE: own,
      USER_MARK: 'from-user-file',
    });
    for (const name of CLODEX_NAMES) expect(sees).not.toHaveProperty(name);
    expect(Object.keys(sees).filter(name => name.startsWith('CLODEX_BASH_'))).toEqual([]);
    expect(leaks).toBe('|');
  });

  it('keeps a value a settings layer or the user\'s own env file changed', () => {
    const own = join(root, 'own.sh');
    writeFileSync(own, 'export HTTP_PROXY=http://from-own-file:1\n');
    const env = proxyLaunch(
      { HTTPS_PROXY: 'http://corp:3128', NO_PROXY: 'corp', CLAUDE_ENV_FILE: own },
      { HTTPS_PROXY: 'http://settings:1', NO_PROXY: 'settings', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000' },
    );
    expect(bashSees(shell, env).env).toMatchObject({
      HTTPS_PROXY: 'http://settings:1',
      HTTP_PROXY: 'http://from-own-file:1',
      NO_PROXY: 'settings',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000',
    });
  });

  it('puts back a value clodex removed only while it is still unset', () => {
    const env = proxyLaunch({ NO_PROXY: 'corp' });
    expect(env).not.toHaveProperty('NO_PROXY');
    expect(bashSees(shell, env).env).toMatchObject({ NO_PROXY: 'corp' });
  });

  it('runs under set -eu, and with no caller\'s file to source', () => {
    const env = proxyLaunch({ HTTPS_PROXY: 'http://corp:3128' });
    const { env: sees } = bashSees(shell, env, 'set -eu');
    expect(sees).toMatchObject({ HTTPS_PROXY: 'http://corp:3128' });
    expect(sees).not.toHaveProperty('CLAUDE_ENV_FILE');
  });

  it('skips a caller\'s file that is gone', () => {
    const env = proxyLaunch({ CLAUDE_ENV_FILE: join(root, 'missing.sh') });
    expect(bashSees(shell, env).env).toMatchObject({ CLAUDE_ENV_FILE: join(root, 'missing.sh') });
  });

  it('changes nothing it was not told about', () => {
    const { env: sees } = bashSees(shell, { CLAUDE_ENV_FILE: scriptPath, HTTPS_PROXY: PROXY, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '9' });
    expect(sees).toMatchObject({ CLAUDE_ENV_FILE: scriptPath, HTTPS_PROXY: PROXY, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '9' });
  });
});

/** `shell` sourcing `CLAUDE_ENV_FILE` behind `prelude`, then printing `$-` and HTTPS_PROXY: what it wrote to stderr too. */
function tracedRun(shell: string, env: NodeJS.ProcessEnv, prelude: string): { flags: string; proxy: string; stderr: string } {
  const result = spawnSync(shell, ['-c', `${prelude}
. "$CLAUDE_ENV_FILE"
__flags=$-
set +xv
printf '%s\\n%s' "$__flags" "\${HTTPS_PROXY-}"`], {
    env: Object.fromEntries(Object.entries({ PATH: process.env.PATH, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  expect(result.status, result.stderr).toBe(0);
  const [flags = '', proxy = ''] = result.stdout.split('\n');
  return { flags, proxy, stderr: result.stderr };
}

const SECRET = 'hunter2';
const CREDENTIALED = `http://user:${SECRET}@corp:3128`;

describe.each(SHELLS)('env.sh under %s tracing', shell => {
  it.each([['set -x', 'x'], ['set -v', 'v'], ['set -xv', 'x']])('prints no value it puts back after `%s`, and leaves tracing on', (prelude, flag) => {
    const env = proxyLaunch({ HTTPS_PROXY: CREDENTIALED, NO_PROXY: `${SECRET}.internal` });
    const run = tracedRun(shell, env, prelude);
    expect(run.proxy).toBe(CREDENTIALED);
    expect(run.stderr).not.toContain(SECRET);
    expect(run.flags).toContain(flag);
    if (prelude === 'set -xv') expect(run.flags).toContain('v');
  });

  it('leaves tracing off when it was off', () => {
    const run = tracedRun(shell, proxyLaunch({ HTTPS_PROXY: CREDENTIALED }), '');
    expect(run.flags).not.toMatch(/[xv]/);
    expect(run.stderr).toBe('');
  });

  it('puts values back before the user\'s own file runs, so its `set -x` traces none of them', () => {
    const own = join(root, 'own.sh');
    writeFileSync(own, 'set -x\nexport USER_MARK=1\n');
    const run = tracedRun(shell, proxyLaunch({ HTTPS_PROXY: CREDENTIALED, CLAUDE_ENV_FILE: own }), '');
    expect(run.proxy).toBe(CREDENTIALED);
    expect(run.stderr).toContain('USER_MARK');
    expect(run.stderr).not.toContain(SECRET);
  });

  it('runs the user\'s own file with the caller\'s tracing back on', () => {
    const own = join(root, 'own.sh');
    writeFileSync(own, 'export USER_MARK=1\n');
    const run = tracedRun(shell, proxyLaunch({ HTTPS_PROXY: CREDENTIALED, CLAUDE_ENV_FILE: own }), 'set -x');
    expect(run.stderr).toContain('USER_MARK');
    expect(run.stderr).not.toContain(SECRET);
  });

  it('runs the user\'s own file on the environment it put back', () => {
    const own = join(root, 'own.sh');
    writeFileSync(own, 'export SAW_PROXY="${HTTPS_PROXY-}"\n');
    const { env: sees } = bashSees(shell, proxyLaunch({ HTTPS_PROXY: 'http://corp:3128', CLAUDE_ENV_FILE: own }));
    expect(sees).toMatchObject({ SAW_PROXY: 'http://corp:3128' });
  });
});

describe('env.sh text', () => {
  it('holds none of a launch\'s values: Claude Code copies it into every Bash command line', () => {
    const env = proxyLaunch({ HTTPS_PROXY: 'http://user:hunter2@corp:3128', NO_PROXY: 'secret.internal', CLAUDE_ENV_FILE: join(root, 'mine.sh') });
    const text = readFileSync(env.CLAUDE_ENV_FILE!, 'utf8');
    for (const value of ['hunter2', 'secret.internal', root, '45555', CA, 'abcdefabcdef']) expect(text).not.toContain(value);
  });

  it('puts back exactly the variables a launch can pass', () => {
    const named = [...script.matchAll(/^__clodex_revert (\S+)$/gm)].map(match => match[1]);
    expect(named).toEqual([...BASH_RESTORED_VARIABLES]);
  });
});

describe('withBashEnvFile', () => {
  it('passes what to put back under private names, and only what changed', () => {
    const env = proxyLaunch({ HTTPS_PROXY: 'http://corp:3128', CLAUDE_ENV_FILE: 'relative.sh' });
    expect(Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('CLODEX_BASH_')))).toEqual({
      CLODEX_BASH_SET_HTTPS_PROXY: PROXY,
      CLODEX_BASH_WAS_HTTPS_PROXY: 'http://corp:3128',
      CLODEX_BASH_SET_HTTP_PROXY: PROXY,
      CLODEX_BASH_SET_https_proxy: PROXY,
      CLODEX_BASH_SET_http_proxy: PROXY,
      CLODEX_BASH_SET_NODE_EXTRA_CA_CERTS: CA,
      CLODEX_BASH_SET_CLAUDE_CODE_PLUGIN_DIRS: '/clodex/claude-mod/abcdefabcdef',
      CLODEX_BASH_SET_CLODEX_MOD_ID: 'abcdefabcdef',
      CLODEX_BASH_SET_CLODEX_MOD_DATA: '/clodex/claude-mod/bridges/proxy-45555.json',
      CLODEX_BASH_SET_CLAUDE_ENV_FILE: scriptPath,
      CLODEX_BASH_WAS_CLAUDE_ENV_FILE: resolve('relative.sh'),
    });
    expect(env.CLAUDE_ENV_FILE).toBe(scriptPath);
  });

  it('gives a Windows launch none: the PowerShell tool would drop the user\'s hook exports', () => {
    const env = proxyLaunch({ CLAUDE_ENV_FILE: '/mine.sh' }, {}, 'win32');
    expect(env.CLAUDE_ENV_FILE).toBe('/mine.sh');
    expect(Object.keys(env).filter(name => name.startsWith('CLODEX_BASH_'))).toEqual([]);
  });

  it.each([
    ['1', false], ['TRUE', false], [' yes ', false], ['on', false],
    ['0', true], ['false', true], ['', true], ['maybe', true], [undefined, true],
  ] as const)('with CLAUDE_CODE_USE_POWERSHELL_TOOL=%j, takes the file: %s', (value, takes) => {
    expect(launchTakesBashEnvFile({ CLAUDE_CODE_USE_POWERSHELL_TOOL: value }, 'linux')).toBe(takes);
  });
});

describe('bashEnvReverts', () => {
  it('lists a mod variable only where the mod changed it', () => {
    const before = { CLAUDE_CODE_PLUGIN_DIRS: '/mine', CLODEX_MOD_ID: 'x' };
    expect(bashEnvReverts({ CLAUDE_CODE_PLUGIN_DIRS: '/mine:/mod', CLODEX_MOD_ID: 'x' }, before)).toEqual([
      { name: 'CLAUDE_CODE_PLUGIN_DIRS', launched: '/mine:/mod', restore: '/mine' },
    ]);
  });
});

describe('releaseInheritedBashEnv', () => {
  let home: string;
  let outer: string;
  beforeEach(() => {
    home = join(root, 'home');
    outer = join(home, 'claude-mod', 'aaaaaaaaaaaa', 'env.sh');
  });
  const homeEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ CLODEX_HOME: home, ...env });

  it('puts the caller\'s own file back and drops every private variable', () => {
    const inherited = homeEnv({
      CLAUDE_ENV_FILE: outer, CLODEX_BASH_SET_CLAUDE_ENV_FILE: outer, CLODEX_BASH_WAS_CLAUDE_ENV_FILE: '/mine.sh',
      CLODEX_BASH_WAS_HTTPS_PROXY: 'http://corp:1', CLODEX_BASH_SET_HTTPS_PROXY: PROXY, KEEP: 'k',
    });
    expect(releaseInheritedBashEnv(inherited)).toEqual(homeEnv({ CLAUDE_ENV_FILE: '/mine.sh', KEEP: 'k' }));
  });

  it('recognises a clodex script by its place once its private variables are gone, and removes it', () => {
    expect(releaseInheritedBashEnv(homeEnv({ CLAUDE_ENV_FILE: outer }))).toEqual(homeEnv({}));
  });

  it('recognises another home\'s mod folder by its plugin name', () => {
    const elsewhere = join(root, 'other', 'bbbbbbbbbbbb');
    mkdirSync(join(elsewhere, '.claude-plugin'), { recursive: true });
    writeFileSync(join(elsewhere, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'clodex-bbbbbbbbbbbb' }));
    expect(releaseInheritedBashEnv(homeEnv({ CLAUDE_ENV_FILE: join(elsewhere, 'env.sh') }))).toEqual(homeEnv({}));
  });

  it('recognises a clodex script by its private variable where its place says nothing (another home, swept)', () => {
    const gone = join(root, 'other-home', 'claude-mod', 'cccccccccccc', 'env.sh');
    const inherited = homeEnv({ CLAUDE_ENV_FILE: gone, CLODEX_BASH_SET_CLAUDE_ENV_FILE: gone, CLODEX_BASH_WAS_CLAUDE_ENV_FILE: '/mine.sh' });
    expect(releaseInheritedBashEnv(inherited)).toEqual(homeEnv({ CLAUDE_ENV_FILE: '/mine.sh' }));
  });

  it('never chains a clodex script, even one named as the caller\'s', () => {
    const inherited = homeEnv({ CLAUDE_ENV_FILE: outer, CLODEX_BASH_SET_CLAUDE_ENV_FILE: outer, CLODEX_BASH_WAS_CLAUDE_ENV_FILE: outer });
    expect(releaseInheritedBashEnv(inherited)).toEqual(homeEnv({}));
  });

  it('keeps a caller\'s own file, and one a launch has already replaced', () => {
    expect(releaseInheritedBashEnv(homeEnv({ CLAUDE_ENV_FILE: join(root, 'env.sh') }))).toEqual(homeEnv({ CLAUDE_ENV_FILE: join(root, 'env.sh') }));
    const inherited = homeEnv({ CLAUDE_ENV_FILE: outer, CLODEX_BASH_SET_CLAUDE_ENV_FILE: outer });
    expect(releaseInheritedBashEnv({ ...inherited, CLAUDE_ENV_FILE: '/new.sh' }, inherited)).toEqual(homeEnv({ CLAUDE_ENV_FILE: '/new.sh' }));
  });
});
