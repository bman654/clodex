# clodex release canary

Scripts that watch new Claude Code releases for breaks in clodex's Claude Code mod: every hour they
download the newest release's build for this Mac into a throwaway sandbox, run the packed gate
(`scripts/packed-gate.sh`) against it, and post one short Slack message with the verdict. A failure
also starts a T3 Code investigation thread.

From Claude Code 2.1.324 on, clodex's launchers load a Claude Code mod (`claude-mod/`,
`--plugin-dir`) instead of patching Claude Code, and from 2.1.339 every release is AOT-compiled, so
`clodex patch` cannot apply to it anyway. The canary therefore tests only the mod, and only on
releases from 2.1.324 on. It used to test `clodex patch` on all eight platform builds; that is gone,
along with its platform matrix, Docker legs, probe and AOT notices.

The files, the state folders and the launchd label still say `clodex-patch-canary`: `~/.local/bin`
and launchd point at them, and renaming them would orphan the installed job and its history.

They live here so they are versioned like everything else. They run from `~/.local/bin`, which
symlinks to this folder.

| File | What it is |
| --- | --- |
| `clodex-patch-canary.sh` | the canary itself; `--help` documents every flag |
| `clodex-patch-canary-platforms.sh` | which build is this Mac's, and how to download it — sourced by the canary |
| `clodex-patch-canary-mod.sh` | which release to test, the mod leg and its messages — sourced by the canary |
| `clodex-patch-canary-cron.sh` | launchd entry point (forces `HOME`/`PATH`) |
| `clodex-patch-canary-selftest.sh` | assertions over release choice, verdicts, messages, launch argv and the hourly flow; no downloads |
| `com.experoinc.brandon.clodex-patch-canary.plist` | the hourly launchd schedule |

State lives outside the repo: `~/.local/state/clodex-patch-canary/` (triage record `state.json`, one
log per run, and the gate's records under `mod/`) and `~/.cache/clodex-patch-canary/` (a private
clone hard-reset to `origin/main` each run, plus sandboxes: removed after a pass or an error, kept
after a failure for the investigation).

## Which releases are tested

Each run reads two dist-tags of `@anthropic-ai/claude-code`. `next` is the trigger: a release lands
there first, so it is tested there first. `latest` is the backstop, for a release that went straight
to `latest` without passing through `next`. A `next` tag older than `latest` is stale and ignored.
Set `CANARY_CHANNEL` to poll exactly one tag instead. `state.json` is keyed by version, so the channel
a version was seen on is not recorded.

A release is tested when it is 2.1.324 or later (`CANARY_MOD_MIN_CC`) and does not yet have a mod
verdict. Only `.versions[<version>].mod` decides that:

| Recorded mod verdict | What the run does |
| --- | --- |
| none | tests it |
| `pass` | nothing: settled |
| `fail` that paged | nothing: settled. A merged fix PR re-opens it (below). |
| `fail` that did not page (recorded before the mod shipped in clodex 2.23.0) | tests it: nobody was told |
| `error` | tests it again once it is `CANARY_ERROR_RETRY_HOURS` (6) old |

A release recorded before the canary tested only the mod keeps its old patch-era `status` (`pass`,
`partial`, `fail`, `aot-unpatchable`), per-platform results and notes; `--status` still prints them.
That status no longer decides anything. 2.1.345, recorded `partial` with a mod `pass`, is settled;
an `aot-unpatchable` release with no mod verdict is tested once for its mod. `--force` and
`--retriage` re-test a release whatever it holds, but never one older than 2.1.324.

The run tests the first candidate that is owed a verdict **and** has a build for this Mac. When this
Mac's build of a release is not published yet — the registry does not list it, or lists it but its
tarball still answers 404 — no verdict is recorded and nothing is posted: the release is not a
verdict yet, and nobody can update this Mac to it either. The run moves on to the other candidate at
once, and the next hourly run looks again. Any other download failure (the registry unreachable, an
integrity mismatch, a tarball without the binary) fails the run as before.

That is not allowed to stay silent forever. The first time a release's build for this Mac is missing
is recorded in `.unavailable[<version>].firstSeen`. Once it has been missing for
`CANARY_ERROR_RETRY_HOURS` (6), the release is recorded as a mod `error` whose warning says the Mac
build has never been downloadable, and it is retried on the error cadence like any other error. The
entry is cleared when the build downloads.

## The mod leg

`scripts/packed-gate.sh --from-commit <the commit the canary synced to> --claude <this Mac's build
of the release>`, run from the canary's clone after it is synced to `origin/main`. The canary does
not build the clone: the gate exports that commit, installs and builds it, packs it, installs the
tarball into a scratch prefix, and launches the real Claude Code only
against a local stub upstream, with scratch homes and its keychain/browser shim first on PATH.

The result is recorded as `.versions[<version>].mod` (and mirrored in `.versions[<version>].status`):
`status`, `summary` (the gate's `summary.json`), `failedChecks`, the gate's `exit`, `paged`, and
`dir`, a folder under `~/.local/state/clodex-patch-canary/mod/` holding the gate's records and log so
they outlive the sandbox.

| Packed gate | Mod verdict | What happens |
| --- | --- | --- |
| exit 0 with a passing `summary.json` | `pass` | one line in Slack |
| exit 1 with a failing `mod-*` leg and a passing structural leg in `summary.json` | `fail` | Slack alert, and an investigation (below) |
| exit 1 whose summary fails only outside the `mod-*` legs (the install during an npm outage, say), exit 2 (setup error, including a commit that does not build), a timeout, anything else | `error` | one `:warning:` line the first time; retried after `CANARY_ERROR_RETRY_HOURS` |

Only a failing `mod-*` leg is evidence about the mod. A gate that never got that far says nothing
about it, so it is never a page. A `fail` always pages: nothing asks npm whether clodex has shipped
the mod any more.

`CANARY_LOCK_STALE_MIN` is the default warning and stale-owner threshold: 60 minutes for the sync
and a download with its retries, plus the gate's ceiling, `CANARY_MOD_TIMEOUT` (1800 s), so 91 by
default. It is not a hard maximum: the sync is unbounded and a run may download for both tags. A lock
whose owner has died is taken over only once it is that old. A lock held by a live canary run is
never taken over; past that age the canary only says how long the lock has been held, and later how
long ago it first warned, which is not proof that the run hung. Its advice to kill the run is
conditional on `ps` showing it stuck and its run log not moving.

## What it posts

One message per verdict, plus at most one first-error warning before it: a release whose gate could
not run gets that warning once, and then the message of the verdict it eventually gets. None of them
mentions patching or platform builds.

- **pass:** `:white_check_mark: clodex canary: Claude Code *2.1.346* works with clodex's mod on this
  Mac (darwin-arm64), tested against clodex main `abcd1234`.`
- **fail:** leads with what to do — *you are already on it* (your clodex launches may be affected) or
  *do not update to it yet* — then the failed checks, what the investigation is doing (or why there
  is none), that the failure was found testing clodex main `<sha>` rather than your installed clodex
  release, and the run log, gate records and gate log paths. Which Claude Code you are on comes from
  `~/.local/bin/claude`'s link target, and only when that is an x.y.z version; otherwise the alert
  says it is unknown.
- **error:** one `:warning:` line saying the mod could not be tested, what the gate reported, when it
  retries, and the gate log. It is sent for the **first** error a release gets only, remembered in
  `.warnedErrors[<version>]` apart from the verdict, so the release stays quiet when it errors again
  later, even after a different verdict in between (a re-test after a fix merged, say). A gate that
  stays broken still surfaces once with every new release, roughly daily. A retry that passes posts
  the pass line.

A failure alert says what happened to the investigation: a thread was started, the slot was held by
another investigation (or an unconfirmed launch), or the launch failed. Any later re-test is stated
as a condition, never a promise: it happens only if the release is still the newest (after a fix
merges) or still polled (when a held slot frees). A failure whose investigation was held back can
therefore get a second alert, when its re-test starts a thread: that is a new fact.

**No message is lost.** A verdict's message is composed first and saved with the verdict, in the
same write, as `.notices[<version>]` in `state.json`: `text`, `delivered: false`. It is then sent,
and marked delivered only once Slack has taken it. Every run sends any message still owed right after
it takes the lock and validates the state, before the release-testing checks, housekeeping, the
in-flight deferral or any "nothing to do" exit, and without running the gate again. Only an
unreadable state, a lock another run holds, and `--status`/`--help` come before it. `--no-slack` is
not delivery: the message stays owed to the next run that may post.

Delivery is at least once. A run that dies after Slack took a message but before marking it sends it
again, and so does a send whose acknowledgement was lost (Slack posted it, `slack.py` reported a
failure). Neither `slack.py` nor its transport takes an idempotency key, so such a repeat is accepted.

There is one slot per release, and **the newest verdict wins it**: a message still owed for an older
verdict on the same release is replaced, not queued, because only the release's current state is
worth telling. If the replaced message was a failure alert whose investigation was started, the new
message adds one clause naming that thread, so its existence is not lost. A release recorded before
the outbox existed has no entry and counts as delivered, so upgrading replays nothing; the retired
AOT outbox, `.aotNotices`, is not read.

Messages about the canary itself (it broke, a run has held its lock unusually long, the network is
down, a newer release is held off behind a running investigation) go out directly, on their own
cadence (`warn_persisting`).

## The investigation thread

A failing release starts **one** T3 Code thread (`t3 thread start`, the `t3` command T3 Code
installs at `~/.t3/bin/t3`), in the clodex project, on `claude-opus-5-5` at high effort. `t3` has no
runtime-mode flag, so the thread gets T3 Code's default; that default must be full access, or the
unattended thread stops at its first approval prompt. `t3` authenticates through the local T3 Code
data directory rather than a stored login, so it cannot be logged out under launchd. T3 Code creates
the thread's worktree, under `~/.t3/worktrees/clodex/`, on branch `fix/patch-cc-<version>` (with a
timestamp suffix if that name is taken), at the exact `origin/main` commit the canary tested. The
branch prefix predates the mod and stays, because the re-test after a fix keys on it. The canary
first fetches that commit into the working copy from its own clone, so no GitHub credentials are
needed under launchd.

Its prompt is about the mod alone: the failed checks, the gate's records and log, the pristine build
the gate tested (kept in the sandbox), and how to reproduce with
`scripts/packed-gate.sh --from-commit HEAD --claude <that build>` from the worktree. The thread first
checks for an open PR from an earlier investigation that already fixes the break, then diagnoses,
fixes, runs a review panel, opens a PR, and Slacks as it goes. It ends its turn by linking and
watching the PR, so T3 Code wakes it for failing checks or review feedback. It never archives or
settles itself.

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
re-tested on its own. So while the newest release is recorded as a mod failure that paged, each run
asks GitHub (one unauthenticated request) for canary fix PRs merged into `main`. A canary fix PR is
one whose branch starts with `fix/patch-cc-`; it does not have to come from this release's own
investigation. If one merged that the failing test did not include, that run re-tests the release
and posts the verdict. "Did not include" is decided by git ancestry against the commit the release
failed on, not by time. T3 Code does not wake a watching thread when its PR merges (only when it is
closed unmerged), so the canary checks instead of the thread.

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

Whatever happened to the launch is said in the failure alert itself; launching posts nothing of its
own.

## What it never touches

The canary never installs Claude Code and never starts it: only the packed gate does, with scratch
homes. Around the gate it fingerprints the installed Claude Code (`~/.local/bin/claude` and its
target) and `~/.clodex/config.json` and `providers.json`, and warns if they changed while the gate
ran. It checks the same fingerprint again when an investigation ends, since the thread ran with full
access. `~/.clodex/claude-mod` is left out on purpose: every running clodex gateway writes its bridge
file there.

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
external effect stood in, and records what reached each stand-in: the registry, this Mac's download,
the packed gate, GitHub, Slack and `t3`. `docker`, a probe script and the clone's `dist/cli.js` are
booby-trapped, so a run that reached for any of them would show. It mocks `t3` and GitHub, which
means it cannot see bugs in how the canary invokes the *real* CLI. The launch tests record exactly
what reached the stand-in (the prompt on stdin, the commit and branch the worktree is made from)
because one such bug shipped: under `claude --bg`, the variadic `--add-dir` swallowed the prompt and
cost a day of coverage. The `t3` invocations were checked against T3 Code 0.1.12-nightly.20261125: a
thread started in a worktree from a raw commit, on the requested branch; `list` omitting archived
threads; `list` failing with a non-zero exit when T3 Code is not running. Re-check them after a T3
Code upgrade that changes the `t3 thread` commands or thread statuses.

To exercise the real thing without touching the installed canary, point it at scratch state:

```bash
CANARY_STATE_DIR=$(mktemp -d) CANARY_CACHE_DIR=$(mktemp -d) T3_BIN=/usr/bin/false \
  ./canary/clodex-patch-canary.sh --version 2.1.345 --no-slack --no-launch
```
