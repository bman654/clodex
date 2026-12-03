// REVIEW HARNESS — Claude Code 2.1.335 PATCH 10 anchor repair.
//
// 2.1.335 put a statement in front of the child-env builder's opening `let`. (The helper's fourth
// key, `personsValues`, is older: 2.1.323 and 2.1.325 already return it, as `Object.fromEntries(…)`
// over an always-empty list.) On darwin-arm64:
//
//   function ge(){let e=T.of(N().host),n=…gitTokenForChildren…,r=…cloudSessionIdForChildren…;
//     return{proxyEnv:e.getAgentProxyEnv?.()??{},settingsEnvForChildren:{...n,...Ce(),...r},
//            personsValues:Ie(),ownEnv:process.env}}
//   function qs(e){b();let{proxyEnv:n,settingsEnvForChildren:r,personsValues:i,ownEnv:a}=ge(),…
//
// `b()` adds the session access token (read through the typed env accessor) and the session ingress
// token to a redaction set unless an early-out skips both; it writes no environment, and it is
// STUBBED here, so the ordering scenario below
// pins the builder's statement order, not reads made inside `b()`. The patched
// builder opens `function qs(e){b();/*ccpatch:child-network-env*/let _clodexChildEnv=…` and the
// destructure becomes `_clodexOwnEnv:a=_clodexChildEnv`.
//
// This drives the REAL applyClodexPatches over EVERY REAL 2.1.335 bundle, extracts the patched
// builder AND the real helper it destructures, and EXECUTES them together. The helper is executed
// rather than stubbed, so `ownEnv` really is the bound `process.env`: a patch that rewrote only
// `process.env` reads would leave the copy branches holding the injected proxy.
//
// Every free identifier of helper + builder is found by a scope-aware acorn parse of the extracted
// source (not of the bundle, which is ESM) and must be exactly the stub table plus six globals, so
// a name the table misses fails loudly instead of throwing a ReferenceError on one branch only.
// Stubs are keyed by the darwin-arm64 build's spelling and mapped to the other builds by
// first-appearance token index; every build must share the token skeleton, which is asserted.
//
//   cat > /tmp/h335p10.config.ts <<'EOF2'
//   import { defineConfig } from 'vitest/config';
//   export default defineConfig({ test: { include: ['.claude/harnesses/cc335-patch10-*.harness.ts'], testTimeout: 600000 } });
//   EOF2
//   REVIEW_BUNDLE_DIR=<dir with the eight 2.1.335 bundles> CLAUDE_CODE_ENTRYPOINT=cli \
//     npx vitest run --root . --config /tmp/h335p10.config.ts
import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { applyClodexPatches } from '../../src/patch-transforms.js';
import { NETWORK_ENV_CONTRACT_VAR } from '../../src/network-env.js';

// acorn is not a direct dependency; pnpm hoists it into the virtual store's shared node_modules.
const acorn = createRequire(join(process.cwd(), 'node_modules/.pnpm/node_modules/'))('acorn') as {
  parse(src: string, opts: object): AstNode;
};

const BUNDLE_DIR = process.env['REVIEW_BUNDLE_DIR'] ?? '';
const VERSION = '2.1.335';
const MARKER = '/*ccpatch:child-network-env*/';
const CONFIG = { 'clodex:openai:gpt-5.6-sol': { alias: 'sol', display: 'GPT-5.6 Sol' } };
const REFERENCE = 'darwin-arm64.js';
// The pristine helper + builder read four globals; the injected restore adds `Array` and `JSON`.
const GLOBALS = ['Array', 'JSON', 'Object', 'Set', 'String', 'process'];

const PLATFORMS = [
  'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl',
  'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64',
];

function bundles(): string[] {
  if (!BUNDLE_DIR || !existsSync(BUNDLE_DIR)) return [];
  return readdirSync(BUNDLE_DIR).filter(f => f.endsWith('.js')).sort();
}
const FILES = bundles();

// ---------------------------------------------------------------------------------------------
// Scope-aware free-identifier analysis (acorn ESTree). Block-scoped: Program, BlockStatement,
// functions (params + name of a function expression), for/for-in/for-of heads, catch clauses.
// ---------------------------------------------------------------------------------------------
interface AstNode { type: string; [k: string]: unknown }
type Scope = Set<string>;

function declarePattern(p: AstNode | null | undefined, set: Scope): void {
  if (!p) return;
  switch (p.type) {
    case 'Identifier': set.add(p['name'] as string); return;
    case 'ObjectPattern':
      for (const pr of p['properties'] as AstNode[]) {
        declarePattern((pr.type === 'RestElement' ? pr['argument'] : pr['value']) as AstNode, set);
      }
      return;
    case 'ArrayPattern': for (const e of p['elements'] as AstNode[]) declarePattern(e, set); return;
    case 'AssignmentPattern': declarePattern(p['left'] as AstNode, set); return;
    case 'RestElement': declarePattern(p['argument'] as AstNode, set); return;
  }
}

function freeIdentifiers(src: string): Map<string, number> {
  const free = new Map<string, number>();
  const ref = (name: string, scopes: Scope[]): void => {
    if (!scopes.some(s => s.has(name))) free.set(name, (free.get(name) ?? 0) + 1);
  };
  const hoist = (stmts: AstNode[], set: Scope): void => {
    for (const s of stmts) {
      if (s.type === 'VariableDeclaration') {
        for (const d of s['declarations'] as AstNode[]) declarePattern(d['id'] as AstNode, set);
      }
      if (s.type === 'FunctionDeclaration') set.add((s['id'] as AstNode)['name'] as string);
    }
  };
  const visitPattern = (p: AstNode | null, scopes: Scope[]): void => {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': return;
      case 'ObjectPattern':
        for (const pr of p['properties'] as AstNode[]) {
          if (pr.type === 'RestElement') { visitPattern(pr['argument'] as AstNode, scopes); continue; }
          if (pr['computed']) visit(pr['key'] as AstNode, scopes);
          visitPattern(pr['value'] as AstNode, scopes);
        }
        return;
      case 'ArrayPattern': for (const e of p['elements'] as AstNode[]) visitPattern(e, scopes); return;
      case 'AssignmentPattern':
        visitPattern(p['left'] as AstNode, scopes); visit(p['right'] as AstNode, scopes); return;
      case 'RestElement': visitPattern(p['argument'] as AstNode, scopes); return;
      default: visit(p, scopes);
    }
  };
  function visit(n: AstNode | null | undefined, scopes: Scope[]): void {
    if (!n || typeof n.type !== 'string') return;
    switch (n.type) {
      case 'Program':
      case 'BlockStatement': {
        const s: Scope = new Set();
        hoist(n['body'] as AstNode[], s);
        for (const c of n['body'] as AstNode[]) visit(c, [...scopes, s]);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const s: Scope = new Set();
        if (n.type === 'FunctionExpression' && n['id']) s.add((n['id'] as AstNode)['name'] as string);
        for (const p of n['params'] as AstNode[]) declarePattern(p, s);
        for (const p of n['params'] as AstNode[]) visitPattern(p, [...scopes, s]);
        visit(n['body'] as AstNode, [...scopes, s]);
        return;
      }
      case 'ForStatement':
      case 'ForOfStatement':
      case 'ForInStatement': {
        const s: Scope = new Set();
        const init = (n['init'] ?? n['left']) as AstNode | undefined;
        if (init?.type === 'VariableDeclaration') {
          for (const d of init['declarations'] as AstNode[]) declarePattern(d['id'] as AstNode, s);
        }
        for (const k of ['init', 'left', 'test', 'update', 'right', 'body']) {
          visit(n[k] as AstNode, [...scopes, s]);
        }
        return;
      }
      case 'CatchClause': {
        const s: Scope = new Set();
        declarePattern(n['param'] as AstNode, s);
        visit(n['body'] as AstNode, [...scopes, s]);
        return;
      }
      case 'VariableDeclaration':
        for (const d of n['declarations'] as AstNode[]) {
          visitPattern(d['id'] as AstNode, scopes);
          visit(d['init'] as AstNode, scopes);
        }
        return;
      case 'Identifier': ref(n['name'] as string, scopes); return;
      case 'MemberExpression':
        visit(n['object'] as AstNode, scopes);
        if (n['computed']) visit(n['property'] as AstNode, scopes);
        return;
      case 'Property':
        if (n['computed']) visit(n['key'] as AstNode, scopes);
        visit(n['value'] as AstNode, scopes);
        return;
      case 'LabeledStatement': visit(n['body'] as AstNode, scopes); return;
      case 'BreakStatement':
      case 'ContinueStatement': return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      if (Array.isArray(v)) for (const c of v) visit(c as AstNode, scopes);
      else if (v && typeof (v as AstNode).type === 'string') visit(v as AstNode, scopes);
    }
  }
  visit(acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script' }), []);
  return free;
}

// ---------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------
function patchedBuilderSource(patched: string): string {
  const at = patched.indexOf(MARKER);
  expect(at, 'patch marker present').toBeGreaterThan(-1);
  const declStart = patched.slice(0, at).lastIndexOf('function ');
  let depth = 0;
  const open = patched.indexOf('{', declStart);
  for (let i = open; i < patched.length; i++) {
    const ch = patched[i];
    if (ch === '"' || ch === "'") {
      for (i++; patched[i] !== ch; i++) if (patched[i] === '\\') i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return patched.slice(declStart, i + 1);
    }
  }
  throw new Error('unbalanced');
}

const TOKEN = /[A-Za-z_$][\w$]*/g;

function distinctTokens(src: string): string[] {
  const seen: string[] = [];
  const index = new Set<string>();
  for (const m of src.matchAll(TOKEN)) if (!index.has(m[0])) { index.add(m[0]); seen.push(m[0]); }
  return seen;
}

function canonical(src: string): string {
  const seen = new Map<string, number>();
  return src.replace(TOKEN, t => {
    if (!seen.has(t)) seen.set(t, seen.size);
    return `#${seen.get(t)}`;
  });
}

/**
 * The patched builder preceded by the REAL helper it destructures, found by the name on the
 * right of the redirected `ownEnv` pattern. Executing the helper is what makes `ownEnv` the bound
 * `process.env` rather than whatever a stub happens to return.
 */
function patchedHelperAndBuilder(patched: string): string {
  const builder = patchedBuilderSource(patched);
  // The helper is found whether or not the binding was redirected, so an un-redirected patch
  // still EXECUTES and fails in the scenarios (the redirect itself is asserted per build below).
  const rhs = builder.match(/(?:_clodexOwnEnv:[\w$]+=_clodexChildEnv|(?<![\w$])ownEnv:[\w$]+)\}=([\w$]+)\(\)/);
  expect(rhs, 'the builder destructures ownEnv from a helper call').not.toBeNull();
  const builderAt = patched.indexOf(builder);
  const helperAt = patched.lastIndexOf(`function ${rhs![1]}(){`, builderAt);
  expect(helperAt, 'helper declared before the builder').toBeGreaterThan(-1);
  const helper = patched.slice(helperAt, builderAt);
  // 2.1.335's helper has leading declarators with nested `{…}` (the git-token overlay), so the
  // shape is checked by a parse: exactly one zero-parameter function declaration, whose body is
  // one `let` followed by one `return {…}` of exactly the four keys, `ownEnv:process.env` last.
  const ast = acorn.parse(helper, { ecmaVersion: 'latest', sourceType: 'script' });
  const body = ast['body'] as AstNode[];
  expect(body, 'the helper sits immediately before the builder, alone').toHaveLength(1);
  expect(body[0]!.type).toBe('FunctionDeclaration');
  expect(body[0]!['params']).toEqual([]);
  const stmts = (body[0]!['body'] as AstNode)['body'] as AstNode[];
  expect(stmts.map(s => s.type)).toEqual(['VariableDeclaration', 'ReturnStatement']);
  const ret = stmts[1]!['argument'] as AstNode;
  expect(ret.type).toBe('ObjectExpression');
  expect((ret['properties'] as AstNode[]).map(p => ((p['key'] as AstNode)['name'])))
    .toEqual(['proxyEnv', 'settingsEnvForChildren', 'personsValues', 'ownEnv']);
  expect(helper).toContain('ownEnv:process.env}}');
  expect(helper).not.toMatch(/function [\w$]+\(\)\{[\s\S]*function /);
  return helper + builder;
}

const SENTINEL_PROXY_VALUE = '\u0000clodex-harness-proxy-sentinel';

interface Scenario {
  scrub?: boolean;
  denyKey?: string;
  settingsEnv?: Record<string, string>;
  persons?: Record<string, string | undefined>;
  base?: Record<string, string>;
  platform?: string;
  remote?: boolean;
  onB?: () => void;
}

/**
 * What the darwin-arm64 2.1.335 helper and builder read from the rest of the bundle, by their own
 * spelling. Each was identified by its declaration in the builder's own module (split on the
 * bundle reader's module separator) or, for imports, in the module whose export list carries the
 * imported names. Every CONFIGURABLE stub answers "no", as in cc304/cc321. `scrub` flips the flag
 * that gates the credential tail; `denyKey` makes the tail's credential-name predicate answer yes
 * for exactly that name; `platform` is what the platform probe returns. `zS`, `he` and `Qx` are
 * small pure helpers and are given their REAL semantics, so the Windows case-insensitive key
 * resolution is exercised rather than stubbed to identity.
 */
function referenceBindings(o: Required<Omit<Scenario, 'base' | 'denyKey'>> & { denyKey?: string }): Record<string, unknown> {
  const zS = (e: Record<string, unknown>, n: string): string => {
    if (o.platform !== 'windows' || Object.hasOwn(e, n)) return n;
    const r = n.toUpperCase();
    return Object.keys(e).find(i => i.toUpperCase() === r) ?? n;
  };
  return {
    // --- the helper's inputs (`ge` itself is the REAL helper, extracted beside the builder) ---
    // `var T=new j(()=>new pe)`: per-host registry; `pe` holds getAgentProxyEnv,
    // settingsEnvForChildren, gitTokenForChildren, cloudSessionIdForChildren, …
    T: {
      of: () => ({
        getAgentProxyEnv: () => ({}),
        settingsEnvForChildren: o.settingsEnv,
        gitTokenForChildren: undefined,
        cloudSessionIdForChildren: undefined,
      }),
    },
    N: () => ({ host: 'default' }),          // host resolver (imported from chunk-6m13bff0)
    Ce: () => ({}),                          // shell-MCP-servers env: `{}` when none announced
    Ie: () => ({ ...o.persons }),            // personsValues: fromEntries([...aWn(),...Bmn()])
    // --- the builder's inputs ---
    b: () => { o.onB(); return new Set(); }, // registers session tokens in the redaction set
    zS,                                      // case-insensitive key resolver (Windows only), real
    he: (e: Record<string, unknown>, n: string, r: unknown) => { // set-or-delete via zS, real
      const i = zS(e, n);
      if (r === undefined) delete e[i]; else e[i] = r;
    },
    s: o.remote ? { CLAUDE_CODE_REMOTE: true } : {}, // typed env accessor (every flag unset)
    // remote-mode proxy derivation: the real one copies HTTP(S)_PROXY of ITS ARGUMENT into
    // YARN_/npm_config_/GLOBAL_AGENT_/DOCKER_ … keys not already set. Two of them, faithfully.
    Swi: (e: Record<string, string | undefined>) => {
      const r = e['HTTPS_PROXY'] || e['https_proxy'] || e['CLAUDE_CODE_HTTPS_PROXY'];
      const d: Record<string, string> = {};
      if (r && e['YARN_HTTPS_PROXY'] === undefined) d['YARN_HTTPS_PROXY'] = r;
      if (r && e['npm_config_https_proxy'] === undefined) d['npm_config_https_proxy'] = r;
      return d;
    },
    jfs: () => o.scrub,                      // credential-scrub flag (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB…)
    de: new Set<string>(),                   // uppercased static credential-name set (rnt)
    YVt: () => false,                        // artifact-base-url / OTEL / GIt name predicate
    Yf: () => false,                         // BYOC-remote predicate
    s5e: () => [],                           // host-managed-provider names to drop
    h8a: () => [],                           // bridge-carrier names to drop
    url: () => [],                           // session-ingress-token names to drop
    _un: () => false,                        // HIPAA-tier withholding predicate
    Oe: new Set<string>(),                   // HIPAA-tier withheld-name set
    Qx: (e: string) => e.toUpperCase().replaceAll('-', '_'), // name normaliser, real
    hun: [],                                 // static session-kind/bg names list (iterated twice)
    EU: () => false,                         // remote-tools pinned-login predicate
    uw: {},                                  // second typed accessor (tool-server shape)
    le: () => false,                         // CLAUDE_CODE_RELAUNCH_PROACTIVITY_ predicate
    Se: () => false,                         // BUN_JSC_/BUN_AOT_ predicate
    k: () => o.platform,                     // platform probe
    yMe: () => [],                           // credential names to drop (rnt minus kept)
    v: () => false,                          // "keep this OAuth token" predicate
    Awi: () => false,                        // FORCE_COLOR gate
    jn: () => new Set<string>(),             // post-scrub deny set
    bjn: () => [],                           // dynamic (GitHub-Actions) deny list
    Ese: SENTINEL_PROXY_VALUE,               // "proxy-injected" sentinel value
    Plr: /(?!)/,                             // BUNDLE_*__ credential pattern that never matches
    Sfn: (k: string) => o.denyKey !== undefined && k === o.denyKey, // credential-name predicate
    kwi: () => false,                        // HIPAA extra-name predicate
    Bzt: () => false,                        // proxy-name predicate (skips value sanitising)
    wjn: () => false,                        // "registry URL var" predicate
    xlr: (_k: string, v: string) => ({ value: v, cut: false }), // URL credential stripper
    mJa: () => undefined,                    // spill-over name builder
    pJa: () => false,                        // spill-over collision check
    Ilr: () => undefined,                    // flag-value sanitiser: not a flag var
    z2: () => false,                         // "looks like a credential URL" predicate
  };
}
const REFERENCE_STUB_NAMES = Object.keys(referenceBindings({
  scrub: false, settingsEnv: {}, persons: {}, platform: 'macos', remote: false, onB: () => {},
}));

// Patched once: every other build is compared against it and mapped through its names.
const REFERENCE_SOURCE = FILES.includes(REFERENCE)
  ? patchedHelperAndBuilder(
    applyClodexPatches(readFileSync(join(BUNDLE_DIR, REFERENCE), 'utf8'), CONFIG).content,
  )
  : '';
const REFERENCE_NAMES = distinctTokens(REFERENCE_SOURCE);

/** Execute the patched helper + builder with `process.env` bound to `env`. */
function runBuilder(
  source: string,
  env: Record<string, string>,
  opts: Scenario = {},
  processBinding: object = { env },
): Record<string, string> {
  const names = distinctTokens(source);
  const bindings: Record<string, unknown> = { process: processBinding };
  const byName = referenceBindings({
    scrub: opts.scrub ?? false,
    denyKey: opts.denyKey,
    settingsEnv: opts.settingsEnv ?? {},
    persons: opts.persons ?? {},
    platform: opts.platform ?? 'macos',
    remote: opts.remote ?? false,
    onB: opts.onB ?? (() => {}),
  });
  for (const [refName, value] of Object.entries(byName)) {
    const index = REFERENCE_NAMES.indexOf(refName);
    expect(index, `reference build has no token ${refName}`).toBeGreaterThan(-1);
    const name = names[index];
    expect(name, `no token at canonical index ${index}`).toBeDefined();
    bindings[name!] = value;
  }
  const builderName = source.match(/\}function ([\w$]+)\(/)![1]!;
  const params = Object.keys(bindings);
  const fn = new Function(...params, `${source};return ${builderName}`)(
    ...params.map(p => bindings[p]),
  ) as (base?: Record<string, string>) => Record<string, string>;
  return fn(opts.base);
}

const CONTRACT = JSON.stringify({
  version: 1,
  original: { HTTPS_PROXY: 'http://corp-proxy:3128', NODE_EXTRA_CA_CERTS: null },
  injected: { HTTPS_PROXY: 'http://127.0.0.1:49653', NODE_EXTRA_CA_CERTS: '/home/u/.clodex/ca.pem' },
});

const injected = (): Record<string, string> => ({
  PATH: '/usr/bin',
  HTTPS_PROXY: 'http://127.0.0.1:49653',
  NODE_EXTRA_CA_CERTS: '/home/u/.clodex/ca.pem',
  [NETWORK_ENV_CONTRACT_VAR]: CONTRACT,
});

function expectRestored(out: Record<string, string>): void {
  expect(out['HTTPS_PROXY']).toBe('http://corp-proxy:3128');
  expect(out['NODE_EXTRA_CA_CERTS']).toBeUndefined();
  expect(out[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  expect(out['PATH']).toBe('/usr/bin');
}

// Without bundles every suite below is skipped and the run exits 0, which reads as a pass.
it('was given the bundles to check', () => {
  expect(FILES.length, 'set REVIEW_BUNDLE_DIR to the directory of extracted bundles').toBeGreaterThan(0);
});

describe.runIf(BUNDLE_DIR)('bundle availability', () => {
  it(`finds one ${VERSION} bundle per published platform`, () => {
    expect(
      PLATFORMS.filter(p => !FILES.includes(`${p}.js`)),
      `missing platform bundles in ${BUNDLE_DIR}`,
    ).toEqual([]);
  });

  it(`every bundle is ${VERSION}`, () => {
    for (const f of FILES) {
      expect(readFileSync(join(BUNDLE_DIR, f), 'utf8').slice(0, 2_000_000), f).toContain(`// Version: ${VERSION}\n`);
    }
  });

  it('the stub table is exactly the reference build\'s free identifiers (scope-aware parse)', () => {
    const free = [...freeIdentifiers(REFERENCE_SOURCE).keys()].sort();
    expect(free).toEqual([...REFERENCE_STUB_NAMES, ...GLOBALS].sort());
  });
});

describe.skipIf(FILES.length === 0)(`Claude Code ${VERSION} — the patched builder, executed`, () => {
  for (const file of FILES) {
    describe(file, () => {
      const { results, markers, bundleRefs, source } = (() => {
        const outcome = applyClodexPatches(readFileSync(join(BUNDLE_DIR, file), 'utf8'), CONFIG);
        const patched = outcome.content;
        return {
          results: outcome.results,
          markers: patched.match(/\/\*ccpatch:child-network-env\*\//g)?.length ?? 0,
          bundleRefs: patched.split('_clodexChildEnv').length - 1,
          source: patchedHelperAndBuilder(patched),
        };
      })();

      it('applies every patch site, PATCH 10 included', () => {
        expect(results.filter(r => r.status !== 'OK')).toEqual([]);
        expect(markers).toBe(1);
      });

      it('produces a helper + builder that still compiles', () => {
        expect(() => new Function(source)).not.toThrow();
      });

      it('binds the helper-fed builder, and nothing escapes it', () => {
        const builder = source.slice(source.indexOf('}function ') + 1);
        // The leading call stays first; the restore is inserted after it, before the `let`.
        expect(builder).toMatch(
          /^function [\w$]+\(([\w$]+)\)\{[\w$]+\(\);\/\*ccpatch:child-network-env\*\/let _clodexChildEnv=process\.env,/,
        );
        expect(builder, 'the builder itself spells neither the proxy getter nor a process.env spread')
          .not.toMatch(/getAgentProxyEnv|\.\.\.process\.env/);
        expect(builder).toMatch(
          /let\{proxyEnv:[\w$]+,settingsEnvForChildren:[\w$]+,personsValues:[\w$]+,_clodexOwnEnv:[\w$]+=_clodexChildEnv\}=/,
        );
        expect(builder.match(/(?<![\w$])ownEnv/g), 'no read of the helper\'s own ownEnv survives').toBeNull();
        expect(bundleRefs).toBe(builder.split('_clodexChildEnv').length - 1);
        expect(builder.match(/process\.env/g)).toHaveLength(1);
        expect(builder).toContain('return _clodexChildEnv;');
      });

      it('has the same identifier-token skeleton as the reference build', () => {
        expect(canonical(source), `${file} and ${REFERENCE} have different token skeletons`)
          .toBe(canonical(REFERENCE_SOURCE));
      });

      it('has exactly the reference build\'s free identifiers, under its own names', () => {
        const names = distinctTokens(source);
        const mapped = [...freeIdentifiers(source).keys()]
          .map(n => REFERENCE_NAMES[names.indexOf(n)])
          .sort();
        expect(mapped).toEqual([...REFERENCE_STUB_NAMES, ...GLOBALS].sort());
      });

      it('early-return branch: reverts to the external proxy and drops the CA + contract', () => {
        expectRestored(runBuilder(source, injected()));
      });

      // No parameter, no settings env and no persons values, so the copy is taken straight from
      // the helper's `ownEnv`. A rewrite of `process.env` reads alone leaves the injected proxy here.
      for (const platform of ['macos', 'windows']) {
        it(`ownEnv-copy branch (credential scrub, ${platform}): reverts and still scrubs`, () => {
          const env = { ...injected(), SCRUBBED: 'secret', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' };
          const out = runBuilder(source, env, { scrub: true, denyKey: 'SCRUBBED', platform });
          expectRestored(out);
          expect(out['CLAUDE_CODE_SUBSCRIPTION_TYPE'], 'native filtering still runs').toBeUndefined();
          expect(out['SCRUBBED'], 'the credential-scrub tail ran').toBeUndefined();
          expect(env[NETWORK_ENV_CONTRACT_VAR], 'the parent env is never mutated').toBe(CONTRACT);
        });
      }

      // Remote mode derives tool-specific proxy keys from the copy (`X=Swi(W)`, W being the
      // ownEnv copy) and lays them over the result. They must come from the RESTORED proxy.
      it('ownEnv-copy branch (remote mode): proxy keys derived from the copy carry the external proxy', () => {
        const out = runBuilder(source, injected(), { remote: true });
        expectRestored(out);
        expect(out['YARN_HTTPS_PROXY']).toBe('http://corp-proxy:3128');
        expect(out['npm_config_https_proxy']).toBe('http://corp-proxy:3128');
      });

      it('base-env branch: the restored env wins over a base carrying the injected proxy', () => {
        const parent = injected();
        const out = runBuilder(source, parent, {
          base: { FROM_BASE: 'yes', HTTPS_PROXY: 'http://127.0.0.1:49653' },
        });
        expectRestored(out);
        expect(out['FROM_BASE'], 'base-only keys reach the child').toBe('yes');
        expect(parent, 'the parent environment is never mutated').toEqual(injected());
      });

      it('settings-env branch: reverts the injection and still lays settings on top', () => {
        const out = runBuilder(source, injected(), { settingsEnv: { FROM_SETTINGS: 'yes' } });
        expectRestored(out);
        expect(out['FROM_SETTINGS'], 'settings env reaches the child').toBe('yes');
      });

      it('settings-env branch: a settings-level proxy stays authoritative over the revert', () => {
        const out = runBuilder(source, injected(), {
          settingsEnv: { HTTPS_PROXY: 'http://settings-level:9999' },
        });
        expect(out['HTTPS_PROXY']).toBe('http://settings-level:9999');
        expect(out['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      });

      // New in 2.1.335: values Claude Code itself holds for its children (`Ie()`), laid over the
      // copy after settings. `undefined` deletes; a value overrides.
      it('personsValues branch: reverts the injection and still applies persons values', () => {
        const parent = injected();
        const out = runBuilder(source, { ...parent, HELD: 'parent' }, {
          persons: { FROM_PERSONS: 'yes', HELD: undefined },
        });
        expectRestored(out);
        expect(out['FROM_PERSONS'], 'persons values reach the child').toBe('yes');
        expect(out['HELD'], 'an undefined persons value removes the key').toBeUndefined();
      });

      it('personsValues branch on windows: a differently-cased persons key replaces the restored one', () => {
        const out = runBuilder(source, injected(), {
          platform: 'windows', persons: { https_proxy: 'http://persons-level:7777' },
        });
        expect(out['HTTPS_PROXY'], 'resolved case-insensitively onto the restored key').toBe('http://persons-level:7777');
        expect(out['https_proxy']).toBeUndefined();
        expect(out['NODE_EXTRA_CA_CERTS']).toBeUndefined();
      });

      it('calls the token-registration statement exactly once, BEFORE reading the env', () => {
        for (const opts of [{}, { scrub: true }, { settingsEnv: { X: '1' } }] as Scenario[]) {
          const order: string[] = [];
          const env = injected();
          const proc = { get env() { order.push('env'); return env; } };
          const out = runBuilder(source, env, { ...opts, onB: () => order.push('b') }, proc);
          expectRestored(out);
          expect(order.filter(e => e === 'b'), JSON.stringify(opts)).toHaveLength(1);
          expect(order[0], `${JSON.stringify(opts)}: ${order.join(',')}`).toBe('b');
          expect(order.length, 'the env was read at all').toBeGreaterThan(1);
        }
      });

      it('no contract: hands back the parent env untouched', () => {
        const env = { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:49653' };
        expect(runBuilder(source, env)).toBe(env);
        expect(runBuilder(source, env, { scrub: true })).toEqual(env);
      });

      const hostile = [
        'not json', '[]', 'null', '{}', '{"version":2,"original":{"HTTPS_PROXY":"http://corp-proxy:3128"},"injected":{"HTTPS_PROXY":"http://127.0.0.1:49653"}}',
        '{"version":1,"original":{"HTTPS_PROXY":1},"injected":{"HTTPS_PROXY":"x"}}',
        '{"version":1,"original":{"__proto__":"x"},"injected":{"__proto__":"y"}}',
      ];
      for (const raw of hostile) {
        it(`hostile contract ${JSON.stringify(raw).slice(0, 46)} never throws and never reverts`, () => {
          const out = runBuilder(source, {
            PATH: '/usr/bin',
            HTTPS_PROXY: 'http://127.0.0.1:49653',
            [NETWORK_ENV_CONTRACT_VAR]: raw,
          }, { scrub: true });
          expect(out['HTTPS_PROXY']).toBe('http://127.0.0.1:49653');
          expect(out[NETWORK_ENV_CONTRACT_VAR], 'contract never reaches the child').toBeUndefined();
        });
      }
    });
  }
});
