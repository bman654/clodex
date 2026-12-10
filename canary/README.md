# clodex patch canary

Scripts that automate monitoring `clodex patch` against new Claude Code releases: every hour they
download the newest release for **every** published platform into a throwaway sandbox, run
`clodex patch` against it, and raise a Slack alert plus a T3 Code investigation thread when a
release does not patch cleanly. From Claude Code 2.1.324 on they also test clodex's Claude Code
mod, which replaces the patch there (see [The mod leg](#the-mod-leg)).

They live here so they are versioned like everything else. They run from `~/.local/bin`, which
symlinks to this folder.

| File | What it is |
| --- | --- |
| `clodex-patch-canary.sh` | the canary itself; `--help` documents every flag |
| `clodex-patch-canary-platforms.sh` | the platform matrix — sourced by the canary, not run directly |
| `clodex-patch-canary-mod.sh` | which release to test, and the mod leg — sourced by the canary |
| `clodex-patch-canary-cron.sh` | launchd entry point (forces `HOME`/`PATH`) |
| `clodex-patch-canary-selftest.sh` | assertions over report parsing, verdict logic and launch argv; no downloads |
| `com.experoinc.brandon.clodex-patch-canary.plist` | the hourly launchd schedule |

State lives outside the repo: `~/.local/state/clodex-patch-canary/` (triage record `state.json` and
one log per run) and `~/.cache/clodex-patch-canary/` (a private clone hard-reset to `origin/main`
each run, plus sandboxes — removed on success, kept on failure for the investigation).

## Which releases are tested

Each run reads two dist-tags of `@anthropic-ai/claude-code`. `next` is the trigger: a release lands
there first, so it is tested there first. `latest` is the backstop, for a release that went straight
to `latest` without passing through `next`. A `next` tag older than `latest` is stale and ignored.
The run tests the first of the two that is owed anything; the other waits for the next hour. A `next`
release waiting out a `partial` retry does not hold up an untested `latest`. Set `CANARY_CHANNEL` to
poll exactly one tag instead (`CANARY_CHANNEL=latest` restores the old behaviour). `state.json` is
keyed by version, as before, so the channel a version was seen on is not recorded.

## The mod leg

Since Claude Code 2.1.324, clodex's launchers load a Claude Code mod (`claude-mod/`,
`--plugin-dir`) instead of relying on `clodex patch`. The patch matrix says nothing about that mod,
so every tested release from 2.1.324 on also gets a **mod leg**, whatever the patch verdict:
`scripts/packed-gate.sh --from-commit <the commit the canary built> --claude <this Mac's build of the
release>`, run from the canary's clone. The packed gate packs that commit, installs the tarball into
a scratch prefix, and launches the real Claude Code only against a local stub upstream, with scratch
homes and its keychain/browser shim first on PATH. It downloads its own pristine copy of the build.
There is no Linux-container mod leg yet.

The result is recorded as `.versions[<version>].mod` beside the patch verdict: `status`, `summary`
(the gate's `summary.json`), `failedChecks`, the gate's `exit`, and `dir`, a folder under
`~/.local/state/clodex-patch-canary/mod/` holding the gate's records and log so they outlive the
sandbox.

| Packed gate | Mod verdict | What happens |
| --- | --- | --- |
| exit 0 with a passing `summary.json` | `pass` | said in the notice |
| exit 1 with a failing `mod-*` leg in `summary.json` | `fail` | see below |
| exit 1 whose summary fails only outside the `mod-*` legs (the install during an npm outage, say), exit 2 (setup error), a timeout, anything else | `error` | a coverage hole, disclosed in the notice with what the gate reported; the leg alone is retried after `CANARY_PARTIAL_RETRY_HOURS` |

Only a failing `mod-*` leg is evidence about the mod. A gate that never got that far says nothing
about it, so it is never a page.

**Paging waits for the mod to ship.** The first clodex release that ships the mod is 2.23.0
(`CANARY_MOD_SHIPS_IN`). While the newest published `@bman654/clodex` is older, a failing mod leg is
recorded and named in the run's informational notice, and nothing pages. Once 2.23.0 or later is
published, a failing mod leg is a failure exactly like a patch failure: an investigation thread is
started (its prompt gets the gate's evidence and how to reproduce it), and the re-test after a
`fix/patch-cc-` PR merges covers it. A registry lookup that fails counts as "not shipped".

A release triaged before the mod leg existed (an `aot-unpatchable` release, say) gets its mod leg
once: the next run that sees the release on `next` or `latest` runs only the mod leg and sends one
message about it. If that leg fails after the mod has shipped, the whole release is re-tested so the
investigation gets the full matrix as evidence. That re-test keeps the failure and the commit it
was found on: within one run the gate runs at most once per release, so a second, flaky attempt
cannot turn a confirmed `fail` into an `error` that settles the release quietly.

A mod failure that did not page because the mod had not shipped yet (or the registry lookup failed)
is owed once more as soon as a run sees the mod published: only its mod leg runs, against current
`main`. If that passes, the release is settled; if it fails, it pages like any failure after the
cutover, on the lookup that made it due, and is not re-run again. If it errors, it is retried
like any other `error`.

The gate's ceiling, `CANARY_MOD_TIMEOUT` (1800 s), is added to the 90 minutes the rest of a run is
allowed before its lock counts as stuck, so `CANARY_LOCK_STALE_MIN` defaults to 121.

The pass notification's update advice follows the same line: below 2.1.324 it says to re-run
`clodex patch` after updating; from 2.1.324 it says no patch is needed, because clodex loads its mod
at launch.

## The investigation thread

A failing release starts **one** T3 Code thread (`t3 thread start`, the `t3` command T3 Code
installs at `~/.t3/bin/t3`), in the clodex project, on `claude-opus-5-5` at high effort. `t3` has no
runtime-mode flag, so the thread gets T3 Code's default; that default must be full access, or the
unattended thread stops at its first approval prompt. `t3` authenticates through the local T3 Code
data directory rather than a stored login, so it cannot be logged out under launchd. T3 Code creates
the thread's worktree, under `~/.t3/worktrees/clodex/`, on branch `fix/patch-cc-<version>` (with a
timestamp suffix if that name is taken), at the exact `origin/main` commit the canary tested. The
canary first fetches that commit into the working copy from its own clone, so no GitHub credentials
are needed under launchd. T3 Code picks the worktree's path after the thread starts, so the prompt
and the Slack messages identify it by its branch.

The thread first checks for an open PR from an earlier investigation that already fixes the break,
then diagnoses, fixes, runs a review panel, opens a PR, and Slacks as it goes. It ends its turn by
linking and watching the PR, so T3 Code wakes it for failing checks or review feedback. It never
archives or settles itself.

While the thread is working, the canary holds off on newer releases. It reads the thread's status
from `t3 thread list --project <working copy> --json`: running, queued, preparing or waiting means
working; idle or completed means finished (watching a PR does not count as working); interrupted or
cancelled means stopped; failed means failed; a thread that is not listed means missing. `t3` lists
neither archived nor deleted threads, so archiving the thread ends the investigation too. It does
not report usage limits either, so a run cut off by one reads as failed even though T3 Code resumes
it after the reset. If T3 Code cannot be asked at all, that is *unknown*, which keeps the deferral
in place.

A thread still working after `CANARY_MAX_INFLIGHT_HOURS` (24) is not stopped: `t3` has no command
for that. Newer releases are tested anyway, but the thread stays recorded, so a failing one cannot
start a second investigation. A warning asks you to stop or archive it in T3 Code and repeats on the
usual escalation cadence until you do.

**The re-test after the fix is automatic, for the newest release.** A failed release is never
re-tested on its own. So while the newest release is recorded as failing, each run asks GitHub (one
unauthenticated request) for canary fix PRs merged into `main`. A canary fix PR is one whose branch
starts with `fix/patch-cc-`; it does not have to come from this release's own investigation. If one
merged that the failing test did not include, that run re-tests the release and posts the verdict.
"Did not include" is decided by git ancestry against the commit the release failed on, not by time,
so a fix that merged while the failing run's matrix was still going still counts. T3 Code does not
wake a watching thread when its PR merges (only when it is closed unmerged), so the canary checks
instead of the thread.

A failure whose investigation was held back only because another release's investigation still held
the slot is re-tested once that one is over, so it gets an investigation of its own.

An older failing release that a newer one has superseded is not re-tested; the newer one is tested on
current `main` anyway. Neither is a release fixed by a PR from some other branch. `--retriage VER`
covers both.

If `t3 thread start` fails and T3 Code cannot even be asked whether a thread appeared, the canary
records an `uncertainLaunch` marker, not an in-flight investigation. The likeliest cause is T3 Code
not running, and an in-flight record nobody can resolve would hold off every newer release. The
marker holds only the investigation slot, and it keeps its sandbox safe from the sweep. Every run
starts by looking the earlier thread up by its title. If it is still running, it becomes the tracked
investigation; if it is over or never existed, the marker is dropped and the slot is free. A failure
held back by the marker is then re-tested, as above. While T3 Code still cannot be asked, newer
releases are tested, but no new thread starts and a held-back failure is not re-tested.

## The three legs, and what each one actually proves

Only three of the eight published builds can go through the real `clodex patch`: `clodex patch`
resolves the version by **executing** the binary, so a foreign build needs either this Mac's own
architecture or a native-architecture container. That is `darwin-arm64` on this Mac, plus
`linux-arm64` and `linux-arm64-musl` in a container — the only two rows in `CANARY_PLATFORM_TABLE`
carrying an image. The other five get the probe,
`scripts/probe-patch-mechanism.mjs`, which works on any build from any host because it never
executes anything.

| Leg | Patch anchors checked | Binary repacked | Patched binary started |
| --- | --- | --- | --- |
| `host` — the real command on this Mac | yes | yes | **yes** |
| `container` — the real command in a Linux container | yes | yes | **yes** |
| `probe` — `probe-patch-mechanism.mjs` | yes | yes | no |

A probe **does** now prove: every clodex patch site matched an anchor in that specific build's
bundle exactly once; no site was ambiguous, missing or silently skipped; the transforms threw
nothing; and the bundle they produced survived the PE/ELF/Mach-O read-resize-publish-restore round
trip byte for byte, still carrying clodex's own `ccpatch:` markers. Since the write stopped
rebuilding the Bun blob, the resize is tweakcc's half and the publish is clodex's; the probe also
checks that the blob the resize produced is exactly the size clodex sized its placeholder for, which
is the only place that arithmetic meets a real repack.

A probe **does not** prove:

- **that the patched binary runs.** Nothing here starts it, so a repack that produces a PE
  Windows refuses to load, or an ELF the kernel rejects, would still pass. Only the `host` and
  `container` legs answer that, and only for `darwin-arm64`, `linux-arm64` and `linux-arm64-musl`.
- **that an anchor bound to the right code.** A regex that matches a lookalike function still
  emits valid JavaScript and reports `OK`. The probe checks that a site *applied*, never that it
  applied to the thing it was aimed at.

That distinction is why a probe leg's coverage line reads "native execution not checked" and why
the Slack alert never calls a probe pass "`clodex patch` applies cleanly". Before this existed a
probe exercised **zero** patch sites, and Claude Code 2.1.238 shipped with the `PATCH 5: model
picker options` anchor no longer matching its `linux-arm64`, `linux-arm64-musl` and `win32-arm64`
builds. The two Linux builds have container images and were reported as failures. `win32-arm64`
has none, so it was a probe — and it was reported as a clean pass.

## AOT-compiled releases

Claude Code 2.1.339 and later are AOT-compiled. Each binary still has a readable Bun module table
(about 155 modules instead of about 4,500), and it still names JavaScript modules, `cli` among them,
but every one of those modules is empty. There is no JavaScript bundle, so `clodex patch` cannot
work on these builds by design (issue #356). Without special handling, every such release would
fail, page you, and start an investigation that could only find #356 again.

The probe detects this from the build itself, never from the version number. When the module table
parses, lists at least one JavaScript module, and all of them hold zero bytes, the build has the AOT
shape. The probe calls it `aotCompiled: true` (with the counts under `bunModules`) only if the binary
also passed its artifact checks: the executable format matches the platform, and the version matches
the release. An AOT build carries its `--version` banner (`2.1.340 (Claude Code)`) as a literal, and
tweakcc cannot read the version from a bundle that is not there, so the probe reads the banner
instead. An empty-bundle binary of the wrong format or release is a real `fail`, not AOT. Either way
the probe stops there, and the canary does not run the real `clodex patch` on the build, in the host
leg or in a container. An AOT build's leg is marked `aot`.

An AOT row is never a failure clodex can fix, so it never feeds an investigation. The release is
judged on its other rows:

| Matrix | Verdict |
| --- | --- |
| any real `fail` row, with or without `aot` rows | failure: investigated, with the `aot` rows listed as expected and out of scope |
| at least one `aot` row, every other row `pass` with nothing untested, no non-AOT leg downgraded to a probe, and no regression | `aot-unpatchable` |
| `aot` rows beside a late, unpublished or errored row, or a downgraded non-AOT leg, and no real `fail` | incomplete or `partial`, exactly as without the `aot` rows |
| no `aot` row | unchanged |

`aot-unpatchable` marks the version as triaged, so the hourly run does not test it again. The
canary starts no investigation, does not count the release as a failure, and writes no baseline. It
sends one informational Slack message for the version naming the AOT builds: all of them, or the
few that are, with the rest patching cleanly. The message is sent at most once per version, recorded
in `aotNotices` in `state.json`. A forced run or `--retriage` never resends it, and if Slack did not
take it, each later run retries it until it is delivered.

An investigation into a release with `aot` rows must make every other downloaded row pass, and must
leave the `aot` rows still detected as AOT. The re-test after its fix merges judges by the same
rule, so a mixed release whose real failure is fixed settles as `aot-unpatchable`.

## When the alert is not an all-clear

The two container legs need a running Docker daemon. With Docker Desktop quit they fall back to the
probe, which establishes nothing about whether a patched Linux binary starts, so the run is recorded
as `partial` rather than `pass` and the notification withholds the green tick. `partial` does not
close a version off: the canary re-tries it every `CANARY_PARTIAL_RETRY_HOURS` (6 by default) until
a run achieves full coverage, so the same release is announced again — with the same verdict — for
as long as the hole persists.

Because that is a one-action fix, a **pass/partial** notification short of full coverage opens with
what to do about it, before any of the evidence. Every cause that applies is named, not just the
first: Docker being down, `--no-container`, a `--platforms` debug run, a host leg that did not pass,
and a platform package that has not published yet each get their own line.

A `--platforms` run is deduplicated before the matrix is built, and completeness compares distinct
platform names rather than row counts — otherwise naming one build eight times would reach the
published-platform count and be announced as a clean pass over seven builds nobody looked at.

A **failure** alert has no such line — it leads with which platforms broke and what the
investigation thread is doing about it. What it does share is the disclosure that a `--platforms`
run tested only a subset, because otherwise "breaks `clodex patch` on 1 of 1 builds" reads as a
statement about the release rather than about one hand-picked build.

## Install

```bash
ln -sfn "$PWD/canary/clodex-patch-canary.sh"           ~/.local/bin/clodex-patch-canary.sh
ln -sfn "$PWD/canary/clodex-patch-canary-platforms.sh" ~/.local/bin/clodex-patch-canary-platforms.sh
ln -sfn "$PWD/canary/clodex-patch-canary-mod.sh"       ~/.local/bin/clodex-patch-canary-mod.sh
ln -sfn "$PWD/canary/clodex-patch-canary-selftest.sh"  ~/.local/bin/clodex-patch-canary-selftest.sh
ln -sfn "$PWD/canary/clodex-patch-canary-cron.sh"      ~/.local/bin/clodex-patch-canary-cron.sh

cp canary/com.experoinc.brandon.clodex-patch-canary.plist ~/Library/LaunchAgents/
launchctl load  ~/Library/LaunchAgents/com.experoinc.brandon.clodex-patch-canary.plist
launchctl start com.experoinc.brandon.clodex-patch-canary   # run once now
```

The canary resolves its sibling scripts through `${BASH_SOURCE[0]}`, which does **not** follow the
symlink — so all five must be symlinked together, not just the entry point. The one exception is
`clodex-patch-canary-mod.sh`, which came later: if it is not linked, the canary looks for it next to
the file its own symlink points at.

Uninstall: `launchctl unload ~/Library/LaunchAgents/com.experoinc.brandon.clodex-patch-canary.plist`.
Pause without unloading: uncomment the `exit 0` near the top of `clodex-patch-canary-cron.sh`.

## Before changing anything here

```bash
./canary/clodex-patch-canary-selftest.sh     # must be green; tests the canary next to it
./canary/clodex-patch-canary.sh --status     # triage state
```

The selftest drives the real functions against fixtures and stand-ins, so it needs no network and
touches no real install. Besides the helpers, it runs the real hourly flow end to end with every
external effect stood in. It mocks `t3` and GitHub, which means it cannot see bugs in how the canary
invokes the *real* CLI. The launch tests record exactly what reached the stand-in (the prompt on
stdin, the commit and branch the worktree is made from) because one such bug shipped: under
`claude --bg`, the variadic `--add-dir` swallowed the prompt and cost a day of coverage. The `t3`
invocations were checked against T3 Code 0.1.12-nightly.20261125: a thread started in a worktree
from a raw commit, on the requested branch; `list` omitting archived threads; `list` failing with a
non-zero exit when T3 Code is not running. Re-check them after a T3 Code upgrade that changes the
`t3 thread` commands or thread statuses.

The probe has automated coverage on both sides of the repo boundary:

```bash
pnpm vitest run tests/probe-patch-sites.test.ts   # the patch-site half, against a bundle fixture
./canary/clodex-patch-canary-selftest.sh          # the verdict half, against captured probe.json
```

`tests/probe-patch-sites.test.ts` is also what stops the probe from paging you over a *clodex*
change: it pins the probe's synthetic config and its list of expected patch sites against the real
transform set, so adding or renaming a `PATCH` site reddens `pnpm test` instead of failing five
platforms at 03:00. Bump `PATCH_TRANSFORMS_VERSION` and that file is the one that tells you the
probe needs updating too.

Neither of those touches a real Claude Code binary, so neither can see a break specific to one
executable format. For that, run the probe by hand against a build of each — it needs no Linux or
Windows host:

```bash
node scripts/probe-patch-mechanism.mjs /path/to/claude.exe --label win32-arm64
```
