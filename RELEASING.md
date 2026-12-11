# Releasing clodex

Maintainer-facing. Contributors do not need anything in this file — see
[`CONTRIBUTING.md`](./CONTRIBUTING.md) for the commit format, and
[`CLAUDE.md`](./CLAUDE.md#commit-messages) for how to write the summary line that becomes a
changelog entry.

## How a release happens

Releases are managed by release-please from conventional commits. Write conventional commits,
then push or merge them to `main`.

`.github/workflows/release-please.yml` has two jobs:

1. **`test`** — typecheck + tests + build on Node 24 with pnpm. This workflow triggers only on
   pushes to `main`; pull requests are covered by the separate `ci.yml`.
2. **`release`** — `needs: test`, so nothing is tagged on a red build.

release-please maintains a release PR accumulating the generated changelog and the
`package.json` version bump. Merging that PR creates the `vX.Y.Z` tag and GitHub Release; the
release job then rebuilds `dist/` and **stages** the npm release via trusted publishing (OIDC,
`id-token: write` — no npm secret anywhere) with `npm stage publish`.

**Nothing goes live from CI.** A maintainer approves the staged version with 2FA: npmjs.com →
package → "Staged Packages" → Approve, or `npm stage approve <stage-id>` (inspect first with
`npm stage list` / `npm stage view` / `npm stage download`).

> `npm stage` needs **npm >= 11.15.0**, which is newer than the npm bundled with Node 24 — on the
> pinned toolchain `npm stage` fails with `Unknown command: "stage"`. Run `npm install -g npm@latest`
> first, or just use the npmjs.com web UI. The release workflow upgrades npm for the same reason.

> Ordering matters: an earlier design ran tests *after* release-please tagged, so a flaky test
> left a dangling `v1.0.1` tag with nothing on npm. The tag-then-test ordering is fixed —
> don't reintroduce it.

Publishing happens inside the release-please job deliberately: a tag created by the default
`GITHUB_TOKEN` does not trigger another workflow.

### When staging fails after the tag

The release job tags first and stages last, so a staging failure leaves the tag and the GitHub
Release in place with nothing on npm. v2.23.0 hit this: Sigstore answered `npm stage publish` with
`TLOG_CREATE_ENTRY_ERROR (409) an equivalent entry already exists in the transparency log`.

**"Re-run failed jobs" alone does nothing.** release-please has already labelled the release PR
`autorelease: tagged`, so on the re-run it finds no release to create, and the staging steps run
only on a run that created one. To stage again with the same workflow at the same commit:

1. Check npm first (`npm stage list @bman654/clodex`, or the package's "Staged Packages" tab): a
   failure late in the step may have staged the version after all.
2. Delete the GitHub Release, **not the tag**: `gh release delete vX.Y.Z --yes`. Copy any notes you
   added to it first; release-please recreates it with the generated changelog only.
3. Put the release PR back to pending:
   `gh pr edit <n> --remove-label "autorelease: tagged" --add-label "autorelease: pending"`.
4. Re-run the failed `release` job (Actions → the run → Re-run jobs → Re-run failed jobs).
   release-please creates the Release on the existing tag, which sets `release_created`, and the job
   rebuilds and stages from the tag. The provenance names the original release commit.

## Before approving: the packed gate

`scripts/packed-gate.sh` checks the package as npm will publish it, not the working tree: it installs
a tarball into a scratch npm prefix and runs the installed `clodex` and `clodex-claude`. Run it on
the staged tarball itself before you approve, and attach `summary.json` and the leg records to the
approval.

```bash
git checkout vX.Y.Z                       # the gate recomputes the mod's build id with this checkout's
                                          # scripts/build-claude-mod.mjs, so match the release
mkdir /tmp/stage && cd /tmp/stage
npm stage download <stage-id>             # npm >= 11.15; use the tarball as downloaded
cd -
scripts/packed-gate.sh --tarball /tmp/stage/<file>.tgz \
  --claude <claude-code-2.1.324> --claude <claude-code-2.1.337> --claude <claude-code-2.1.340> \
  --previous 2.22.1 \
  --out /tmp/stage/gate
```

`--tarball` is never repacked. `--from-commit <rev>` is the other input: it builds and packs that
commit in a scratch folder (what CI does). The legs, each written to `--out` as `<leg>.json` with
the tarball's sha256:

- **structural** (always; CI's `packed` job runs only this): the package ships `dist/claude-mod/` as a
  marketplace (`.claude-plugin/marketplace.json`, named `clodex`, with an owner) naming one plugin,
  `clodex-<id>`, and holding nothing else but its README; the build id is the same in the
  marketplace, `plugin.json`, the mod's `OWN_ID` constant, and a hash of the shipped files with the
  stamp put back; both bins start; and both launchers, run against a stand-in Claude Code, pass
  `CLAUDE_CODE_PLUGIN_DIRS` and `CLODEX_MOD_ID` for that build, and `--plugin-dir` except on Windows,
  where the stand-in starts through cmd.exe and gets the environment only, and materialise it
  under `CLODEX_HOME`.
- **`mod-<n>-<hash>`** (each `--claude`; `n` is its position, `hash` a hash of its path, and the record
  carries the version it reports): a real Claude Code, launched by `clodex claude --proxy`
  and by `clodex-claude` against `clodex server --endpoint`, talks to a scripted OpenAI-compatible stub
  configured as a custom provider with aliases `main` and `sol`. The mod's marker is in the Agent tool
  description; an agent tagged `[model: sol]` reaches the stub as `stub-sol` with the tag line
  removed; and with `CLODEX_CLAUDE_MOD=off` (the rollback) the same tagged agent is refused with
  "The agent was NOT started" and the stub sees no agent request. Every launch must exit 0 with a
  successful result; a launch that prints the right text and then fails is a failure.
- **skew** (`--previous`): a session created under the mod is resumed by the new `clodex-claude`,
  with a caller `--settings` override, against an older release's `clodex server` in a fresh clodex
  home (no mod folder, no bridge file). That older release must predate the mod: pass 2.22.1, the
  last one before it, not the release before this one; a release that ships the mod publishes a
  bridge file, and the leg fails. The tagged agent must be refused by the mod, the
  wrapper must print its restart notice, and the stub must see no agent request.

The summary exits 0 only when every leg that began wrote a record and every record passed; a leg id
used twice stops the gate. Claude Code binaries: `npm pack
@anthropic-ai/claude-code-<platform>@<version>` into a folder of its own and unpack it; the binary is
`package/claude` (`claude.exe` on Windows). The gate gives every launch its own scratch `HOME`,
`CLAUDE_CONFIG_DIR`, `CLODEX_HOME` and `TMPDIR`, so no launch touches your own Claude Code or clodex
configuration. npm and pnpm run with `env -i` plus `PATH`, a scratch `HOME`, npm cache and user
config, in a scratch working directory, and with `--ignore-scripts`: nothing in clodex's dependency
tree has an install script, and the structural leg's `no install scripts` check fails the day one
does. The `--from-commit` build reuses your corepack and pnpm store folders so nothing is downloaded
again.

Every launch uses a placeholder API key and loopback-only networking (the outbound proxy variables
point at a closed port), and puts the gate's `security`/`open`/`xdg-open` stand-ins first on `PATH`.
Before each launch the gate resolves all three in that launch's own environment and stops unless
each is the stand-in; a missing stand-in stops it at setup. On macOS Claude Code asks `security` for
credentials at startup, which with a scratch home would show a "Keychain Not Found" dialog per
launch; each launch logs its stand-in calls to a file of its own. If a launch made none, no further
launch starts: the gate ends there with that leg failed (exit 1), since a Claude Code that never
asked for credentials either failed before it got that far or read them some other way. Every process runs in its own process group, killed when it ends, when it times out, and
when the gate exits or is interrupted. It never uses port 17645, so a running `clodex server` is
unaffected.

`scripts/packed-gate.sh --self-test` runs the gate's own mutation fixtures in a few seconds, with no
Claude Code and no network: a failed leg hidden by a passing one of the same version, a half-copied
mod folder, a crash that printed the right text, a missing or bypassed keychain stand-in, a parser
error read as "absent", orphaned processes, and an install script seeing the caller's environment.
Run it after changing anything under `scripts/packed-gate*`.

**Windows** is a separate, manually dispatched workflow, `packed-gate-windows.yml` (Actions →
"Packed gate (Windows)" → Run workflow on the release tag, with a Claude Code version). It packs the
dispatched commit on Linux, runs the structural leg there, and then runs the structural and mod legs
on `windows-latest` with the native `claude.exe` from `@anthropic-ai/claude-code-win32-x64`. That
tarball is packed from the same commit, not the staged download.

## Hard rules

- **Do NOT run `npm publish` locally.** `.github/workflows/release-please.yml` is the only
  release path; manually pushing a `v*` tag publishes nothing.
- **Never hardcode a version string.** `package.json` is the single source of truth
  (`src/constants.ts::VERSION` reads `pkg.version`).
- **Never commit `dist/`.** It is gitignored; `prepublishOnly` and release CI rebuild it.

## Before releasing a patcher change

`clodex patch` rewrites the user's own Claude Code binary, so a bad patcher release is the most
expensive thing this project can ship. Two checks belong in every patcher release. Neither is
covered by CI, and both exist because the obvious signal lied.

- **A green probe is not evidence that a patched binary runs.** `scripts/probe-patch-mechanism.mjs`
  reads, patches and repacks, but it never *executes* what it produced — that is by design, and it
  is what lets one Mac cover the ELF and PE builds. It reports only what it can see. On Claude Code
  2.1.246 the probe reported a clean pass against the real ELF build whose patched form segfaulted
  before it could print its version.

- **`claude --version` cannot tell a working patch from a silent no-op.** Run the patched binary
  against a **pristine control** and diff something only the patch changes. The Agent-tool model
  enum does it: patched offers the clodex aliases (`...,"luna","sol","terra"`), pristine offers only
  Claude's own. That the binary starts, and that it reports the expected version, prove neither — a
  2.1.246 binary patched by clodex 2.8.1 did both while running entirely unpatched code, because
  Bun 1.4.1 runs a module's cached bytecode rather than the patched source beside it.

Both are the same failure shape, and it is the dangerous one: the patch appears to apply and does
nothing. `.claude/docs/patcher.md` covers why 2.1.246 made it reachable and what the fix relies on.

## Version bumping

Normal conventional-commit bumping applies (the repo is past 1.0). To force a specific
version, land a commit on `main` whose body contains `Release-As: X.Y.Z` on its own line.

## Repository setup (one-time; already done)

Kept for reference — this is not repeatable and should not be re-run.

The release job is guarded by `if: vars.CLODEX_PUBLISH_ENABLED == 'true'`. **Commitlint is
deliberately ungated** — it once carried the same gate, but repository variables do not resolve for
`pull_request` runs from a fork, so the job reported "skipped" for exactly the contributors who need
it: a green check that never ran. Linting commit messages publishes nothing, so there is nothing to
gate. Do not re-add that condition.

1. `@bman654/clodex` is **scoped** because npm's name-similarity guard rejects unscoped
   `clodex`; `publishConfig.access: public` keeps publishes public. The package was created by
   a one-time manual `npm publish` of 0.1.0 — neither trusted publishing nor staging can do a
   package's *first* publish. That was the sole exception to the no-local-publish rule; the
   commit is tagged `v0.1.0`.
2. On npmjs.com, the package's Trusted Publisher is GitHub Actions, owner `bman654`, repo
   `clodex`, workflow filename `release-please.yml`. No npm token secret exists or is needed.
3. Repository variable `CLODEX_PUBLISH_ENABLED=true`.

`.release-please-manifest.json` records the released version. `bootstrap-sha` (a fallback used
only if the release tag is missing) fences off the inherited relay-ai fork history so pre-fork
commits are never scanned. Release-please's changelog updater prepends generated entries above
the hand-written 0.1.0 fork entry rather than replacing it.

## Commitlint

Husky v9 was chosen for its small, standard `prepare`-based pnpm integration. Setup exits
successfully when `.git` is unavailable, so CI and non-git installs are not broken. Commitlint
runs on the `commit-msg` hook locally and again in CI over pull-request/push commit ranges.
