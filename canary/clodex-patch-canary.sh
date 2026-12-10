#!/usr/bin/env bash
#
# clodex-patch-canary.sh — early warning for "the next Claude Code release breaks clodex's mod".
#
# From Claude Code 2.1.324 on, clodex's launchers load a Claude Code mod (claude-mod/) instead of
# patching Claude Code. Each run:
#   1. asks the npm registry for the Claude Code releases on the `next` dist-tag (the trigger) and
#      `latest` (the backstop, for a release that skipped `next`); CANARY_CHANNEL names one instead
#   2. stops immediately if those releases already have a mod verdict, or if a previous failure is
#      still being investigated by a T3 Code thread. Releases older than 2.1.324 are not tested.
#   3. downloads this Mac's build of the first release still owed a verdict. A build that has not
#      been published yet is not a verdict: nothing is recorded and the next hourly run looks again.
#   4. syncs a private clone of clodex to a freshly fetched origin/main and runs the mod leg:
#      scripts/packed-gate.sh, which builds and packs that commit itself, against that build
#      (clodex-patch-canary-mod.sh)
#   5. saves one short Slack message with the verdict, then sends it; a message Slack did not take
#      is sent by a later run. A failure also starts ONE T3 Code thread, in a worktree of its own,
#      to fix it and open a PR; a later run re-tests it once the fix merges (README)
#
# It never installs Claude Code and never starts it itself: only the packed gate does, with scratch
# homes and against a local stub upstream. It never writes to ~/.clodex or ~/.claude.
#
# The file names, the state dir and the launchd label still say "patch canary": ~/.local/bin and
# launchd point at them (README: Install).
#
# Usage: clodex-patch-canary.sh [options]
#   --status            print triage state and exit
#   --version VER       test this Claude Code version instead of the dist-tags'
#   --retriage VER      forget VER's recorded verdict, then run
#   --force             ignore the recorded verdicts and the in-flight deferral
#   --no-launch         report a failure but do not start the investigation thread
#   --no-slack          never post to Slack
#   --keep-work         keep the sandbox even when the run passes
#   --help
#
set -Eeuo pipefail

# ---------------------------------------------------------------- configuration

CANARY_NAME=clodex-patch-canary
STATE_DIR="${CANARY_STATE_DIR:-$HOME/.local/state/$CANARY_NAME}"
CACHE_DIR="${CANARY_CACHE_DIR:-$HOME/.cache/$CANARY_NAME}"
REPO_DIR="$CACHE_DIR/repo"
LOG_DIR="$STATE_DIR/logs"
STATE_FILE="$STATE_DIR/state.json"
LOCK_DIR="$STATE_DIR/lock"

CANARY_REPO_URL="${CANARY_REPO_URL:-https://github.com/bman654/clodex.git}"
CANARY_BRANCH="${CANARY_BRANCH:-main}"
# Empty: poll `next` and `latest` (release_candidates). Set: poll only that dist-tag.
CANARY_CHANNEL="${CANARY_CHANNEL:-}"
CANARY_PKG="${CANARY_PKG:-@anthropic-ai/claude-code}"
CANARY_REGISTRY="${CANARY_REGISTRY:-https://registry.npmjs.org}"

# The T3 Code project the investigation thread is started in: the real working copy, not the
# canary clone. The thread itself works in a new worktree of it, never in the working copy.
CLODEX_WORKING_COPY="${CLODEX_WORKING_COPY:-$HOME/dev/general/clodex}"
# The `t3` command T3 Code installs, which runs the CLI bundled in the app. It authenticates through
# the local T3 Code data directory, so unlike a stored login it cannot expire under launchd.
T3_BIN="${T3_BIN:-$HOME/.t3/bin/t3}"
# Investigation branches are named <prefix><version>. A merged PR from any branch with this prefix is
# what tells the canary a fix for a failing release has landed (see merged_canary_fix_pr). The prefix
# predates the mod and stays: PRs already merged under it are recognised by it.
CANARY_FIX_BRANCH_PREFIX="fix/patch-cc-"
# Where that is looked up. Unauthenticated: one request per run, and only while the newest release
# is recorded as failing.
CANARY_GITHUB_API="${CANARY_GITHUB_API:-https://api.github.com}"
SLACK_PY="${SLACK_PY:-$HOME/.claude-expero/expero/bin/slack.py}"
SLACK_PYTHON="${SLACK_PYTHON:-$HOME/.claude-expero/expero/bin/python3}"
CANARY_SLACK_TO="${CANARY_SLACK_TO:-@brandon@experoinc.com}"

# The real clodex state the run must never change (real_state_fingerprint).
REAL_CLODEX_HOME="${CLODEX_HOME:-$HOME/.clodex}"

# An investigation older than this is treated as abandoned so the canary can resume.
CANARY_MAX_INFLIGHT_HOURS="${CANARY_MAX_INFLIGHT_HOURS:-24}"
# CANARY_LOCK_STALE_MIN, when a held lock counts as stuck, is set once the mod leg's ceiling is
# known: see below the libraries.
CANARY_KEEP_LOGS="${CANARY_KEEP_LOGS:-200}"
# How a condition that stops the canary working (a network outage, a stuck lock) is escalated:
# reported once when it appears, again and more loudly once it has lasted this long, then a reminder
# on the slower cadence until it clears. See warn_persisting.
CANARY_ESCALATE_HOURS="${CANARY_ESCALATE_HOURS:-6}"
CANARY_REMIND_HOURS="${CANARY_REMIND_HOURS:-24}"
# A failing run keeps its sandbox (this Mac's ~200 MB build) for the investigation; a passing one
# removes it. This many of the newest are kept, plus any an investigation still reads.
CANARY_KEEP_SANDBOXES="${CANARY_KEEP_SANDBOXES:-2}"

# The write that records a release's verdict, held here rather than inlined at its call site so the
# self-test can drive the real expression. The mod leg's result is the verdict: it is the record's
# `.mod` and its `.status` alike, and it replaces whatever the release was recorded with before. A
# `fail` carries the investigation and the sandbox it reads. Any other verdict, written while this
# release's own investigation still runs (a forced re-test), keeps the sandbox pointer it had:
# housekeeping finds a live sandbox through it.
#
# The message the verdict owes is saved in the same write, in `.notices[v]` (the outbox): a run that
# records a verdict and then loses its Slack message, to an outage or a crash, would otherwise leave a
# settled release nobody was ever told about. deliver_notice marks it delivered once Slack takes it;
# until then every run starts by sending it again (retry_notices). A verdict that owes no message (a
# repeated error) leaves the outbox alone. A release recorded before the outbox has no entry, which
# counts as delivered, so nothing old is replayed.
#
# One slot per release, and the newest verdict wins it: a message still owed for an older verdict on
# the same release is replaced, not queued, because only the release's current state is worth
# telling. The one thing a replaced message may carry that the new one would lose — that a failure
# started an investigation thread — is added to the new message (superseded_notice_clause), so the
# thread is not left unannounced. `verdict` and `investigationThread` are kept for that.
#
# `.warnedErrors[v]` records that a release got its one first-error warning. It is kept apart from
# the verdict, which later runs replace, so a release that errors again after a different verdict
# (a re-test after a fix merged, say) stays quiet.
CANARY_VERDICT_FILTER='((.inflight.version // "") == $v and (.versions[$v].sandbox | type) == "string") as $live
  | .versions[$v].sandbox as $sandbox
  | .versions[$v] = ({status: $st, at: $t, atEpoch: $te, clodexSha: $sha, log: $l,
                      mod: {status: $st, at: $t, atEpoch: $te, clodexSha: $sha, platform: $p, exit: $x,
                            summary: $sum, dir: $d, failedChecks: $failed, paged: ($st == "fail")}}
                     + (if $st == "fail" then {sandbox: $w, investigation: $inv,
                                               investigationThreadId: $tid, investigationHeldBy: $held}
                        elif $live then {sandbox: $sandbox} else {} end))
  | .deferred = ((.deferred // {}) | del(.[$v]))
  | .pending = ((.pending // {}) | del(.[$v]))
  | (if $inv == "started" then .realStateAtInvestigation = $fp else . end)
  | (.notices[$v] // {}) as $owed
  | (if $notice != "" then .notices[$v] = {text: $notice, delivered: false, at: $t, verdict: $st,
                                           investigationThread: (if $inv == "started" then $title
                                                                 elif $owed.delivered == false
                                                                 then ($owed.investigationThread // null)
                                                                 else null end)}
     else . end)
  | (if $st == "error" and $notice != "" then .warnedErrors[$v] = $t else . end)'

opt_status=0 opt_force=0 opt_launch=1 opt_slack=1 opt_keep=0 opt_version="" opt_retriage=""

# This Mac's build and how to fetch it, and the mod leg, live next door.
CANARY_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=clodex-patch-canary-platforms.sh
. "$CANARY_LIB_DIR/$CANARY_NAME-platforms.sh"
# The mod leg's library came after the install instructions, so an install that symlinks only the
# older files must still find it: next to the script as run, else next to the file it links to.
# Failing to source it would stop the launchd job before it could log or Slack anything.
CANARY_MOD_LIB="$CANARY_LIB_DIR/$CANARY_NAME-mod.sh"
if [ ! -f "$CANARY_MOD_LIB" ] && [ -L "${BASH_SOURCE[0]}" ]; then
  CANARY_MOD_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" &&
                    cd "$(dirname "$(readlink "${BASH_SOURCE[0]}")")" && pwd)/$CANARY_NAME-mod.sh"
fi
# shellcheck source=clodex-patch-canary-mod.sh
. "$CANARY_MOD_LIB"

# How long a run normally takes at most. It decides two things: a lock whose owner is DEAD is only
# taken over once it is this old, and a lock whose owner is a LIVE canary run is never taken over,
# only reported once it is this old — as a run taking longer than usual, which is not proof of a
# hang. 60 minutes covers the sync and one download with its retries, plus the mod leg's own ceiling
# and timeout(1)'s 30 s kill grace. With the default 1800 s ceiling that is 91. CANARY_MOD_TIMEOUT
# goes to timeout(1), which also takes a unit; the arithmetic needs seconds. A value neither
# understands stops every run at once with a reason, rather than at the lock.
case "$CANARY_MOD_TIMEOUT" in
  *[!0-9smh]*|''|[smh]*|*[smh]?*)
    printf 'clodex-patch-canary: CANARY_MOD_TIMEOUT must be whole seconds, or a whole number followed by s, m or h: %s\n' \
      "$CANARY_MOD_TIMEOUT" >&2
    exit 1 ;;
esac
case "$CANARY_MOD_TIMEOUT" in
  *h) CANARY_MOD_TIMEOUT_S=$(( ${CANARY_MOD_TIMEOUT%h} * 3600 )) ;;
  *m) CANARY_MOD_TIMEOUT_S=$(( ${CANARY_MOD_TIMEOUT%m} * 60 )) ;;
  *s) CANARY_MOD_TIMEOUT_S=${CANARY_MOD_TIMEOUT%s} ;;
  *)  CANARY_MOD_TIMEOUT_S=$CANARY_MOD_TIMEOUT ;;
esac
CANARY_LOCK_STALE_MIN="${CANARY_LOCK_STALE_MIN:-$(( 60 + (10#$CANARY_MOD_TIMEOUT_S + 30 + 59) / 60 ))}"

# ---------------------------------------------------------------------- helpers

now_iso()   { date -u +%Y-%m-%dT%H:%M:%SZ; }
now_epoch() { date +%s; }
log()  { printf '[%s] %s\n' "$(now_iso)" "$*"; }
die()  { log "ERROR: $*"; exit 1; }

usage() { sed -n '2,/^set -Eeuo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

# Post to Slack. Never fatal: a broken notifier must not take the canary down. Returns non-zero
# when the message did NOT go out, so a caller that records "already told them" can tell the
# difference between a delivered notice and a swallowed one.
slack() {
  local text="$1"
  if [ "$opt_slack" -ne 1 ]; then log "slack (suppressed): $text"; return 0; fi
  if [ ! -x "$SLACK_PYTHON" ] || [ ! -f "$SLACK_PY" ]; then
    log "WARN: slack CLI not found ($SLACK_PYTHON $SLACK_PY); message not sent:"
    log "$text"
    return 1
  fi
  if ! "$SLACK_PYTHON" "$SLACK_PY" notify "$CANARY_SLACK_TO" "$text" >/dev/null 2>&1; then
    log "WARN: slack notify failed; message was:"
    log "$text"
    return 1
  fi
  return 0
}

state_read() {
  if [ -s "$STATE_FILE" ]; then
    cat "$STATE_FILE"
  else
    printf '{"versions":{},"inflight":null,"deferred":{}}\n'
  fi
}

# Never quietly fall back to empty history: an unreadable state.json would otherwise be replaced by
# a fresh one on the next write, re-triaging every version and forgetting a live investigation.
validate_state() {
  [ -s "$STATE_FILE" ] || return 0
  # `jq -e .` also accepts a stream of several concatenated documents, which would make every
  # later read ambiguous — require exactly one object.
  jq -e -s 'length == 1 and (.[0] | type == "object")' "$STATE_FILE" >/dev/null 2>&1 && return 0
  slack ":warning: clodex canary is halted: \`$STATE_FILE\` is not valid JSON, so it cannot tell which Claude Code releases were already triaged or whether an investigation is running. Move the file aside to reset it." || true
  die "state file $STATE_FILE is not valid JSON — refusing to run with unknown triage history"
}

# state_update <jq filter> [jq args...] — atomically rewrite state.json. state.json is what stops a
# version being triaged twice, so a half-written one is worse than a failed run: the temp file is
# validated before it replaces the real thing.
state_update() {
  local filter="$1"; shift
  local tmp
  tmp="$(mktemp "$STATE_DIR/.state.XXXXXX")"
  if ! state_read | jq "$@" "$filter" > "$tmp" ||
     ! jq -e -s 'length == 1 and (.[0] | type == "object")' "$tmp" >/dev/null 2>&1; then
    rm -f "$tmp"
    die "refusing to write a corrupt state.json (filter: $filter)"
  fi
  mv "$tmp" "$STATE_FILE"
}

# Say something the first time a condition appears, then keep the volume honest. Repeating a
# warning every hour trains you to ignore it; saying it exactly once and then going quiet forever is
# worse, because a canary that has silently stopped testing releases looks identical to a canary
# with nothing to report. So every condition here follows one cadence: once when it appears, again
# and more loudly once it has persisted for CANARY_ESCALATE_HOURS, then a reminder at most every
# CANARY_REMIND_HOURS until it clears. clear_warning resets the whole cycle.
#
#   $1  key
#   $2  message for the first sighting
#   $3  message for "this still has not resolved" — {hours} expands to how long the condition has
#       been unbroken, {since} to when it started
#
# Sentinel files rather than state.json because the stuck-lock warning fires from a run that does
# NOT hold the lock, and an unsynchronised read-modify-write of state.json could erase the verdict
# the lock holder is in the middle of recording. Each holds "<first-seen> <last-spoken>" as epochs,
# stamped only once a message is delivered so a Slack outage cannot swallow one.
warn_persisting() {
  local key="$1" first_msg="$2" persist_msg="$3" flag="$STATE_DIR/.warned-$1"
  local now first spoke age_h due_h
  now="$(now_epoch)"
  first="$(awk 'NR==1{print $1+0}' "$flag" 2>/dev/null || echo 0)"; first="${first:-0}"
  spoke="$(awk 'NR==1{print $2+0}' "$flag" 2>/dev/null || echo 0)"; spoke="${spoke:-0}"

  if [ "$first" -le 0 ]; then
    if slack "$first_msg"; then printf '%s %s\n' "$now" "$now" > "$flag"; fi
    return 0
  fi

  age_h=$(( (now - first) / 3600 ))
  # Nothing said since the first sighting means the escalation is still pending; once it has gone
  # out, the slower reminder cadence takes over.
  if [ "$spoke" -gt "$first" ]; then due_h="$CANARY_REMIND_HOURS"; else due_h="$CANARY_ESCALATE_HOURS"; fi

  if [ $(( (now - spoke) / 3600 )) -ge "$due_h" ]; then
    persist_msg="${persist_msg//\{hours\}/$age_h}"
    persist_msg="${persist_msg//\{since\}/$(date -r "$first" '+%a %H:%M' 2>/dev/null || echo "$first")}"
    if slack "$persist_msg"; then printf '%s %s\n' "$first" "$now" > "$flag"; fi
    return 0
  fi

  log "($key unresolved for ${age_h}h, already reported) $first_msg"
}

clear_warning() {
  rm -f "$STATE_DIR/.warned-$1"
}


# Runs on EVERY path, including the hourly no-ops, because the paths that exit early are the common
# ones and they are what let logs and abandoned sandboxes accumulate.
housekeeping() {
  local keep old live_sandboxes
  # Newline-delimited, with delimiters on both ends so the match below is a whole-line match: an
  # entry that merely appears in the middle of the list must count as kept too.
  keep="
$(state_read | jq -r '[(.versions | to_entries[]? | .value.log), .inflight.log, .uncertainLaunch.log]
                      | map(select(type == "string")) | .[]' 2>/dev/null || true)
"
  # `ls` on an unmatched glob exits non-zero; with pipefail that would abort the whole run.
  { ls -1t "$LOG_DIR"/*.log 2>/dev/null || true; } | tail -n +"$((CANARY_KEEP_LOGS + 1))" |
  while read -r old; do
    [ -f "$old" ] || continue
    [ "$old" = "${RUN_LOG:-}" ] && continue
    # Never delete a log some triage record still points at.
    case "$keep" in *"
$old
"*) continue ;; esac
    rm -f "$old"
  done

  # The mod leg's records, one small folder per run: kept as long as logs are, and never one a
  # version's mod verdict still points at.
  keep="
$(state_read | jq -r '[.versions | to_entries[]? | .value.mod.dir] | map(select(type == "string")) | .[]' \
    2>/dev/null || true)
"
  { ls -1dt "$STATE_DIR/mod"/*/ 2>/dev/null || true; } | tail -n +"$((CANARY_KEEP_LOGS + 1))" |
  while read -r old; do
    old="${old%/}"
    [ -d "$old" ] || continue
    case "$keep" in *"
$old
"*) continue ;; esac
    rm -rf "$old"
  done

  # An investigation that is, or may be, running reads its sandbox — those are never swept. An
  # unconfirmed launch carries its own path: a later run may have replaced its version's record.
  live_sandboxes="
$(state_read | jq -r '[((.inflight.version // "") as $v | .versions[$v].sandbox), .inflight.sandbox,
                       .uncertainLaunch.sandbox] | map(select(type == "string" and . != "")) | .[]' \
    2>/dev/null || true)
"
  { ls -1dt "$CACHE_DIR"/work.* 2>/dev/null || true; } | tail -n +"$((CANARY_KEEP_SANDBOXES + 1))" |
  while read -r old; do
    [ -d "$old" ] || continue
    case "$live_sandboxes" in *"
$old
"*) continue ;; esac
    log "removing old sandbox $old ($(du -sh "$old" 2>/dev/null | awk '{print $1}' || echo '?'))"
    rm -rf "$old"
  done
  return 0
}

# `kill -0` alone is not proof the lock's owner is still ours: claude's daemon recycles pids, and a
# crashed run's pid can be reissued to anything. Check what the process actually is.
lock_holder_is_canary() {
  ps -p "$1" -o command= 2>/dev/null | grep -q "$CANARY_NAME"
}

acquire_lock() {
  local pid age_min stale_dir
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    echo $$ > "$LOCK_DIR/pid"
    return 0
  fi
  age_min=$(( ( $(now_epoch) - $(stat -f %m "$LOCK_DIR" 2>/dev/null || echo 0) ) / 60 ))
  pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || echo "")"

  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && lock_holder_is_canary "$pid"; then
    # A live holder is normally a run that just started. One older than the usual run time may be
    # slow or may be hung, and every later run quietly yields to it, which looks exactly like "no new
    # releases". Never kill it, but say how long it has held the lock.
    if [ "$age_min" -ge "$CANARY_LOCK_STALE_MIN" ]; then
      warn_persisting stuck-lock \
":warning: clodex canary: a run (pid $pid) has held its lock for ${age_min} minutes, past the ${CANARY_LOCK_STALE_MIN}-minute warning threshold, and no other run can test a release until it lets go. It may just be slow. If \`ps -p $pid\` shows it stuck and its run log in \`$LOG_DIR\` has not moved, kill it and \`rm -rf $LOCK_DIR\`." \
":rotating_light: *clodex canary: a run has now held its lock for ${age_min} minutes* (pid $pid). The first warning about it went out {hours}h ago ({since}), and no other hourly run has tested a Claude Code release since. If \`ps -p $pid\` shows it stuck and its run log in \`$LOG_DIR\` has not moved, kill it and \`rm -rf $LOCK_DIR\`. Until then, treat any Claude Code update as untested."
    fi
    log "another canary run (pid $pid) holds the lock (${age_min}m) — exiting"
    exit 0
  fi

  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    log "lock pid $pid is alive but is not a canary process (recycled pid) — taking the lock over"
  elif [ "$age_min" -lt "$CANARY_LOCK_STALE_MIN" ]; then
    # Possibly a run that has created the dir but not yet written its pid.
    log "lock held by pid ${pid:-?} (${age_min}m old, not yet stale) — exiting"
    exit 0
  else
    log "WARN: breaking stale lock (pid ${pid:-?}, ${age_min}m old)"
  fi

  # Claim the takeover with a rename: two runs racing on the same stale lock cannot both win, so
  # they cannot both go on to test the same version.
  stale_dir="$LOCK_DIR.stale.$$"
  mv "$LOCK_DIR" "$stale_dir" 2>/dev/null || { log "another run claimed the stale lock first — exiting"; exit 0; }
  rm -rf "$stale_dir"
  mkdir "$LOCK_DIR" 2>/dev/null || { log "another run recreated the lock first — exiting"; exit 0; }
  echo $$ > "$LOCK_DIR/pid"
}

WORK=""
KEEP_WORK=0

# Set while a step is running whose failure means "the canary could not reach the network", not
# "something is broken" — the value is that step in plain language. Only steps that are
# unambiguously a fetch set it: a failed `pnpm install` can equally be a lockfile problem, and
# calling that transient would talk you out of looking at a real breakage. Assignments must happen
# in the parent shell (a `$(...)` runs in a subshell and its variables die with it), so each site
# sets it before the fetch and clears it on the line after.
TRANSIENT_STEP=""

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    # The canary itself broke (network, clone, bad state). Nobody is watching a launchd job's
    # exit code, so say so out loud — but never let the notifier change the exit status.
    log "canary run failed with exit $rc${TRANSIENT_STEP:+ (network step: $TRANSIENT_STEP)}"
    # stdout goes through an asynchronous `tee`, so the line just logged is not necessarily in the
    # file yet. Wait for it before quoting the tail, or the alert arrives with a stale excerpt.
    local waited=0
    while [ -n "${RUN_LOG:-}" ] && [ "$waited" -lt 20 ] &&
          ! grep -Fq "canary run failed with exit $rc" "$RUN_LOG" 2>/dev/null; do
      waited=$((waited + 1)); sleep 0.05
    done
    local tail_lines
    tail_lines="$( [ -n "${RUN_LOG:-}" ] && tail -12 "$RUN_LOG" 2>/dev/null || echo "(no log)" )"
    if [ -n "$TRANSIENT_STEP" ]; then
      warn_persisting transient \
":cloud: *clodex canary: skipped a run, nothing for you to do* — it failed while $TRANSIENT_STEP, so this is a network problem on this machine, not a problem with clodex or with Claude Code.
No Claude Code release was tested and no verdict was recorded, so nothing is lost: the next hourly run picks up where this one left off. This is the only message you get for a passing blip — if it is still failing ${CANARY_ESCALATE_HOURS}h from now I will tell you again and say so plainly. Log: \`${RUN_LOG:-none}\`
\`\`\`
$tail_lines
\`\`\`" \
":rotating_light: *clodex canary has been down for {hours}h* — every run since {since} has failed while $TRANSIENT_STEP. That is no longer a passing blip, so something is actually wrong: check this machine's network and DNS (\`fix-dns\` if the gateway is hijacking port 53).
Meanwhile *no Claude Code release is being tested at all* — if one shipped in the last {hours}h you have no verdict on whether clodex's mod works with it, so hold off updating Claude Code until this clears. It re-checks hourly and goes quiet on its own the moment a run completes. Log: \`${RUN_LOG:-none}\`
\`\`\`
$tail_lines
\`\`\`" || true
    else
      slack ":warning: *clodex canary run failed* (exit $rc) — this is the canary breaking, not necessarily clodex. Log: \`${RUN_LOG:-none}\`
Last lines:
\`\`\`
$tail_lines
\`\`\`" || true
    fi
  else
    # Any run that reached its own exit — including the hourly "already triaged, nothing to do" —
    # proves the network came back, so the next blip gets reported instead of being swallowed.
    clear_warning transient
  fi
  if [ -n "$WORK" ] && [ -d "$WORK" ] && [ "$KEEP_WORK" = "0" ]; then
    rm -rf "$WORK" || log "WARN: could not remove $WORK"
  fi
  if [ -d "$LOCK_DIR" ] && [ "$(cat "$LOCK_DIR/pid" 2>/dev/null || echo)" = "$$" ]; then
    rm -rf "$LOCK_DIR" || log "WARN: could not remove my own lock $LOCK_DIR"
  fi
  return $rc
}

# Fingerprint of the real state the canary must never touch: the installed Claude Code and the
# clodex config a launch reads and writes. The packed gate gives every launch a scratch HOME and
# CLODEX_HOME, so a change here while it ran means that fence leaked, or you changed something at the
# same time. Size alone would miss a same-length edit, so this stats each entry explicitly.
# ~/.clodex/claude-mod is deliberately left out: every running clodex gateway, including your own
# server, writes its bridge file there.
real_state_fingerprint() {
  {
    printf 'claude-symlink %s\n' "$(readlink "$HOME/.local/bin/claude" 2>/dev/null || echo none)"
    if [ -e "$HOME/.local/bin/claude" ]; then
      stat -f '%N %z %m' "$(readlink "$HOME/.local/bin/claude" 2>/dev/null || echo "$HOME/.local/bin/claude")" 2>/dev/null || true
    fi
    for f in config.json providers.json; do
      stat -f '%N %z %m' "$REAL_CLODEX_HOME/$f" 2>/dev/null || echo "no $f"
    done
  } | shasum -a 256 | awk '{print $1}'
}

# ------------------------------------------------------------------ toolchain

resolve_node_bin_dir() {
  local dir=""
  if [ -n "${CANARY_NODE_BIN:-}" ] && [ -x "$CANARY_NODE_BIN/node" ]; then
    echo "$CANARY_NODE_BIN"; return 0
  fi
  # Honour the repo's .nvmrc when fnm can (matches what CI and the maintainer use).
  if command -v fnm >/dev/null 2>&1 && [ -f "$REPO_DIR/.nvmrc" ]; then
    dir="$(cd "$REPO_DIR" && fnm exec -- node -e \
      'process.stdout.write(require("path").dirname(process.execPath))' 2>/dev/null || echo "")"
    if [ -n "$dir" ] && [ -x "$dir/node" ]; then echo "$dir"; return 0; fi
  fi
  if [ -x "$HOME/.local/share/fnm/aliases/default/bin/node" ]; then
    echo "$HOME/.local/share/fnm/aliases/default/bin"; return 0
  fi
  if command -v node >/dev/null 2>&1; then
    dirname "$(command -v node)"; return 0
  fi
  return 1
}

# What reading and writing state and taking the lock need. Checked before the lock, so a run that
# cannot even do that stops before touching anything.
preflight_state() {
  local missing=""
  # BSD stat flags, ~/.local/bin/claude, launchd — this is a macOS script and should say so rather
  # than half-work somewhere else.
  [ "$(uname -s)" = "Darwin" ] || die "clodex-patch-canary supports macOS only (found $(uname -s))"
  for t in jq awk sed; do
    command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
  done
  [ -z "$missing" ] || die "missing required tools:$missing"
}

# What testing a release needs. Checked after owed messages are sent, so a run that cannot test
# anything still delivers them.
preflight() {
  local missing=""
  for t in curl git tar shasum openssl; do
    command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
  done
  [ -z "$missing" ] || die "missing required tools:$missing"
  TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || echo "")"
  [ -n "$TIMEOUT_BIN" ] || log "WARN: no timeout(1) — a hung packed gate will not be cut short"
  # host_platform dies on an arch it does not know, but every later caller reads it through a
  # `$(...)` or an `if`, both of which swallow that exit — so it is resolved once, here, in the
  # parent shell, where the failure can actually stop the run.
  HOST_PLATFORM_NAME="$(host_platform)" || die "cannot determine this machine's platform"
  [ -n "$(platform_member "$HOST_PLATFORM_NAME")" ] ||
    die "this machine is $HOST_PLATFORM_NAME, which Claude Code does not publish a build for"
}

with_timeout() {
  local secs="$1"; shift
  if [ -n "${TIMEOUT_BIN:-}" ]; then "$TIMEOUT_BIN" -k 30 "$secs" "$@"; else "$@"; fi
}

# ------------------------------------------------------------- registry access

registry_doc() {
  local pkg="$1" encoded
  encoded="$(printf '%s' "$pkg" | sed 's|/|%2f|')"
  # --retry alone only covers curl's "transient" set (timeouts and a few 5xx). A dropped TLS
  # handshake — `curl: (35) Recv failure` — is not in that set, so a single blip on the way to the
  # registry used to fail the whole run without one retry. --retry-all-errors is what makes those
  # retryable; the cost is that a genuine 404 now takes three attempts, which does not happen here
  # because both packages this is called for always exist.
  curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors --retry-connrefused --max-time 120 \
    -H 'Accept: application/vnd.npm.install-v1+json' "$CANARY_REGISTRY/$encoded"
}

# --------------------------------------------------------------------- the repo

sync_repo() {
  if [ ! -d "$REPO_DIR/.git" ]; then
    log "cloning $CANARY_REPO_URL -> $REPO_DIR"
    mkdir -p "$(dirname "$REPO_DIR")"
    TRANSIENT_STEP="cloning the clodex repository from GitHub"
    git clone --quiet --no-tags "$CANARY_REPO_URL" "$REPO_DIR" || die "clone failed"
    TRANSIENT_STEP=""
  fi
  git -C "$REPO_DIR" remote set-url origin "$CANARY_REPO_URL"
  log "fetching origin/$CANARY_BRANCH"
  TRANSIENT_STEP="fetching the latest clodex source from GitHub"
  git -C "$REPO_DIR" fetch --quiet --prune --no-tags origin "$CANARY_BRANCH" || die "git fetch failed"
  TRANSIENT_STEP=""
  git -C "$REPO_DIR" checkout --quiet --force --detach "origin/$CANARY_BRANCH" || die "git checkout failed"
  git -C "$REPO_DIR" clean --quiet -fd
  MAIN_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
  MAIN_SUBJECT="$(git -C "$REPO_DIR" log -1 --pretty=%s)"
  log "origin/$CANARY_BRANCH is $MAIN_SHA — $MAIN_SUBJECT"
}


# ------------------------------------------------------------------ investigate

# Reads MAIN_SHA, MAIN_SUBJECT, MOD_DIR, WORK, REPO_DIR and the configuration above.
investigation_prompt() { # investigation_prompt <version> <failed-checks> <logfile> <branch>
  local version="$1" failed="$2" logfile="$3" branch="$4" platform binary
  platform="$(host_platform)"
  binary="$WORK/mod/$platform/$(platform_member "$platform")"
  cat <<EOF
You are triaging an automated canary failure. Be rigorous: this may end in a pull request that
changes how clodex's Claude Code mod is built, shipped or loaded.

This is an unattended T3 Code thread started by the canary: do not ask questions. Nobody is
watching until you post to Slack.

WHAT HAPPENED
Claude Code $version was published. From Claude Code $CANARY_MOD_MIN_CC on, clodex's launchers load a
Claude Code mod (claude-mod/, src/claude-mod-*.ts) with --plugin-dir. The canary tested that mod
against this Mac's ($platform) build of $version, from freshly fetched origin/main
($MAIN_SHA — $MAIN_SUBJECT), by running

  scripts/packed-gate.sh --from-commit $MAIN_SHA --claude $binary --out <records>

and the gate's mod leg failed. Failed checks: $failed

The packed gate packs that commit, installs the tarball into a scratch npm prefix, and launches the
real Claude Code only against a local stub upstream, with scratch homes and its keychain/browser
shim first on PATH. A failing \`mod-*\` leg beside a passing structural leg is evidence about the mod
itself: the install worked, and Claude Code with the mod loaded did not do what clodex needs.

EVIDENCE (read these first)
- The gate's JSON records, one per leg, and summary.json: $MOD_DIR/records
- The gate's own log: $MOD_DIR/packed-gate.log
- The canary's run log: $logfile
- The pristine $platform binary the gate tested: $binary
  The canary keeps this sandbox ($WORK) for you, but only its newest sandboxes survive.
- The clodex clone the canary tested: $REPO_DIR (detached at origin/main)

REPRODUCE
Read scripts/packed-gate.sh's header and .claude/docs/launch-and-wrapper.md first. Then, from
inside your worktree:

  scripts/packed-gate.sh --from-commit HEAD --claude $binary --out "\$(mktemp -d)"

It builds a COMMIT, not your working tree, so commit your fix before re-running it. It exits 0 when
every leg passed.

HARD CONSTRAINTS
- The packed gate is the only safe way to start that binary. Never run it, or any \`claude\`,
  directly: an unfenced launch can sign in, open a browser, or touch the human's real install.
- Never write to ~/.claude, ~/.claude.json, ~/.clodex, ~/.local/bin/claude or ~/.local/share/claude,
  and never touch the clodex server on port 17645: other sessions route through it.
- This thread already runs in a git worktree T3 Code made for it — your starting directory — on
  branch $branch, at the exact origin/main commit the canary tested ($MAIN_SHA). Do all work
  there. It has no node_modules yet: run \`pnpm install --frozen-lockfile\` in it first.
- Do NOT work in the $CLODEX_WORKING_COPY working copy — it belongs to a human and may hold
  unrelated in-progress work.

WHAT TO DO
1. Post a Slack message the moment you have a first read on the cause (see NOTIFY below). Then check
   for an open PR from an earlier canary investigation (\`gh pr list --state open --search
   "head:$CANARY_FIX_BRANCH_PREFIX"\`). If one already fixes this, verify it against this release
   with the gate and report that in Slack and on that PR instead of opening a duplicate.
2. Diagnose the root cause: what Claude Code $version changed that the mod, or the way clodex
   loads it, depends on. Read .claude/docs/launch-and-wrapper.md and
   .claude/docs/claude-code-internals.md first; assert nothing about Claude Code's behaviour you
   have not checked against this build.
3. Fix it, following CLAUDE.md and .claude/skills/pr-verification/SKILL.md in full, including a test
   that fails before the fix and passes after.
4. Verify: \`pnpm typecheck && pnpm test && pnpm build\`, commit, then re-run the gate command
   above against the pristine $version binary. It must pass.
5. Run an adversarial review panel over your own change before pushing, per the pr-verification
   skill. Fix what it finds; re-review after changes.
6. Push $branch, open a PR against main with \`gh pr create\`, and send the Slack message with its
   URL (NOTIFY). Write the summary line for a user who has never read the source, per the
   commit-message rules in CLAUDE.md. Keep the branch name: the canary recognises its own fix PRs by
   the $CANARY_FIX_BRANCH_PREFIX prefix, and once one merges it re-tests the newest Claude Code
   release on its own, if that release is still recorded as failing, and posts the verdict. Do not
   run the canary yourself; a human re-triages an older release by hand if they want its verdict.
7. Link this thread to the PR with the t3-code MCP tools (\`link_pull_request\`; load them with
   ToolSearch first if they are deferred). Then, as your last action, \`watch_pull_request\` and end
   your turn. A human reviews and merges it; never merge it yourself. If T3 Code wakes you for
   failing checks or review feedback, fix that to the same bar (re-review after changes), push, and
   keep watching. If $WORK is gone by then, re-download the pristine build into a scratch folder
   rather than reaching for an installed Claude Code.

THIS THREAD
Never archive or settle this thread; a human reviews it with the PR. While it is working, for up to
$CANARY_MAX_INFLIGHT_HOURS hours, the canary holds off on newer Claude Code releases.

NOTIFY (both of these are required)
Post to Slack with:
  $SLACK_PYTHON $SLACK_PY notify $CANARY_SLACK_TO "<message>"
- At the start: one line on what you think broke and that you are on it.
- When you open the PR or stop short of one, whichever applies: the PR URL, or the obstacle that
  stopped you and what you need. If you cannot fix it, still report the diagnosis — a precise "here
  is why it broke and why the fix is not obvious" is a good outcome.
Do not end your first turn without sending that message. If you are woken because the PR was
closed without merging, Slack one line saying so.
EOF
}

# The investigation thread works in a new worktree of the working copy that T3 Code creates, on a
# branch of its own. Sets INVESTIGATION_BRANCH; creates nothing.
choose_investigation_branch() {
  local version="$1"
  INVESTIGATION_BRANCH="$CANARY_FIX_BRANCH_PREFIX$version"
  # A re-triaged release that fails again finds the name taken by its first investigation.
  if git -C "$CLODEX_WORKING_COPY" show-ref --verify --quiet "refs/heads/$INVESTIGATION_BRANCH"; then
    INVESTIGATION_BRANCH="$INVESTIGATION_BRANCH-$(date +%Y%m%d%H%M)"
  fi
}

# The worktree starts at the exact commit this run tested, fetched from the canary's own clone: the
# thread begins from the code that failed rather than whatever main has become since, and nothing
# here needs GitHub credentials, which a launchd job may not have. The fetch only adds objects, so
# the working copy itself does not change; T3 Code then branches the new worktree from that commit.
fetch_tested_commit() {
  # --no-write-fetch-head: the working copy is a human's, and its FETCH_HEAD is theirs.
  git -C "$CLODEX_WORKING_COPY" fetch --quiet --no-tags --no-write-fetch-head "$REPO_DIR" "$MAIN_SHA"
}

launch_investigation() {
  local version="$1" reasons="$2" logfile="$3"
  local thread_title prompt out thread_id threads rc
  thread_title="clodex canary $version $(date +%Y%m%d%H%M)"
  SESSION_NAME="$thread_title"
  THREAD_ID=""
  # started | suppressed (another investigation is tracked) | uncertain (a thread may exist but
  # could not be confirmed) | not started. The failure alert tells the reader which, and
  # LAUNCH_DETAIL why: that alert is the one message a failing release gets, so nothing here posts.
  LAUNCH_OUTCOME="not started"
  LAUNCH_DETAIL=""
  LAUNCH_HELD_BY=""
  choose_investigation_branch "$version"
  prompt="$(investigation_prompt "$version" "$reasons" "$logfile" "$INVESTIGATION_BRANCH")"

  if [ "$opt_launch" -ne 1 ]; then
    log "--no-launch: skipping the investigation thread. Prompt would have been:"
    printf '%s\n' "$prompt"
    return 1
  fi
  # One investigation at a time is the whole point of the deferral; --force must not break it by
  # starting a second one alongside a thread that is still tracked.
  if [ "$(state_read | jq -r '.inflight // "null"')" != "null" ]; then
    log "WARN: an investigation is already tracked — not launching a second one"
    LAUNCH_OUTCOME=suppressed
    LAUNCH_HELD_BY="$(state_read | jq -r '.inflight.version // ""')"
    return 1
  fi
  reconcile_uncertain_launch || return 1
  if [ ! -x "$T3_BIN" ]; then
    log "WARN: $T3_BIN not executable — cannot start the investigation"
    LAUNCH_DETAIL="\`$T3_BIN\` is missing"
    return 1
  fi
  # Under `claude --bg` a session that got no prompt sat idle yet counted as in flight, blocking every
  # later investigation for 24h. A T3 thread with no prompt reads as finished at the next run
  # instead, which leaves the release recorded as failing with nobody working on it.
  if [ -z "${prompt//[[:space:]]/}" ]; then
    log "WARN: refusing to launch an investigation with an empty prompt"
    LAUNCH_DETAIL="the canary built an EMPTY investigation prompt, which is a canary bug"
    return 1
  fi
  if ! fetch_tested_commit; then
    log "WARN: could not fetch the tested commit $MAIN_SHA into $CLODEX_WORKING_COPY"
    LAUNCH_DETAIL="fetching the tested commit into \`$CLODEX_WORKING_COPY\` failed, so there was nothing to branch its worktree from"
    return 1
  fi

  # The prompt goes in on stdin, never as an argument, so no option parsing can swallow it.
  log "starting T3 Code thread: $thread_title, in a new worktree on $INVESTIGATION_BRANCH at $MAIN_SHA"
  set +e
  out="$(printf '%s\n' "$prompt" | "$T3_BIN" thread start "$CLODEX_WORKING_COPY" - \
        --worktree "$MAIN_SHA" --branch "$INVESTIGATION_BRANCH" --title "$thread_title" \
        --provider claudeAgent --model claude-opus-5-5 --option effort=high --json)"
  rc=$?
  set -e
  printf '%s\n' "$out"
  thread_id=""
  [ $rc -ne 0 ] || thread_id="$(printf '%s' "$out" | jq -r '.threadId // empty' 2>/dev/null || true)"
  # The start can fail after T3 Code already created the thread, with only the reply lost. Its title
  # is unique to this launch, so look for it before deciding nobody is working on this.
  threads=""
  if [ -z "$thread_id" ]; then
    threads="$(t3_project_threads)"
    thread_id="$(thread_id_by_title "${threads:-[]}" "$thread_title")"
    [ -z "$thread_id" ] || log "t3 thread start did not report a thread id, but $thread_id exists with this launch's title — tracking it"
  fi
  if [ -z "$thread_id" ] && [ $rc -ne 0 ]; then
    log "WARN: t3 thread start failed (exit $rc)"
    if [ -n "$threads" ]; then
      LAUNCH_DETAIL="t3 thread start exit $rc"
    else
      # Not recorded as in flight: the likeliest reason neither call got through is T3 Code not
      # running, and an in-flight record nobody can resolve would hold off every newer release. A
      # separate marker instead blocks only the next launch, until reconcile_uncertain_launch has
      # seen whether the thread exists.
      LAUNCH_OUTCOME=uncertain
      LAUNCH_DETAIL="t3 thread start exit $rc, and T3 Code could not be asked whether a thread exists — is T3 Code running? No second investigation starts until the canary has seen whether it did"
      state_update '.uncertainLaunch = {version: $v, threadTitle: $n, branch: $b,
                                        sandbox: $s, startedAt: $t, startedEpoch: $e, log: $l}' \
        --arg v "$version" --arg n "$thread_title" --arg s "${WORK:-}" \
        --arg b "$INVESTIGATION_BRANCH" \
        --arg t "$(now_iso)" --argjson e "$(now_epoch)" --arg l "$logfile"
    fi
    return 1
  fi
  if [ -z "$thread_id" ]; then
    log "WARN: t3 thread start returned no thread id"
    LAUNCH_DETAIL="t3 thread start returned no thread id, so the canary cannot track it"
    LAUNCH_OUTCOME=uncertain
    return 1
  fi
  THREAD_ID="$thread_id"
  LAUNCH_OUTCOME=started
  log "investigation thread id: $thread_id"

  state_update '.inflight = {version: $v, threadTitle: $n, threadId: $i, branch: $b,
                             startedAt: $t, startedEpoch: $e, log: $l}' \
    --arg v "$version" --arg n "$thread_title" --arg i "$thread_id" \
    --arg b "$INVESTIGATION_BRANCH" \
    --arg t "$(now_iso)" --argjson e "$(now_epoch)" --arg l "$logfile"
}

# An earlier launch that may or may not have created a thread (.uncertainLaunch) holds the
# investigation slot, and nothing else, until T3 Code can say which. Resolved at the start of every
# run, so a slot that frees up is noticed without waiting for the next failing release. Sets
# UNCERTAIN_RESOLUTION to one of:
#   none     — there is no such marker
#   kept     — T3 Code still cannot be asked; the marker stays and keeps holding the slot
#   adopted  — the thread exists and is still working: it is now the in-flight investigation
#   cleared  — it is over, or never existed: the marker is gone and the slot is free
resolve_uncertain_launch() {
  local pending threads id state pv pn
  UNCERTAIN_RESOLUTION=none
  pending="$(state_read | jq -c '.uncertainLaunch // null')"
  [ "$pending" != "null" ] || return 0
  pv="$(printf '%s' "$pending" | jq -r '.version // ""')"
  pn="$(printf '%s' "$pending" | jq -r '.threadTitle // ""')"
  threads="$(t3_project_threads)"
  if [ -z "$threads" ]; then
    log "the $pv launch is still unconfirmed and T3 Code cannot be asked about it"
    UNCERTAIN_RESOLUTION=kept
    return 0
  fi
  id="$(thread_id_by_title "$threads" "$pn")"
  state="missing"
  [ -z "$id" ] || state="$(thread_state "$threads" "$id")"
  if [ "$state" = "working" ]; then
    log "the unconfirmed $pv launch did start ($id) and is still working — tracking it"
    state_update '.inflight = (.uncertainLaunch + {threadId: $i}) | del(.uncertainLaunch)' --arg i "$id"
    UNCERTAIN_RESOLUTION=adopted
    return 0
  fi
  log "the unconfirmed $pv launch is $state — clearing it"
  state_update 'del(.uncertainLaunch)'
  UNCERTAIN_RESOLUTION=cleared
}

# Before a launch: refuses (non-zero) while an earlier unconfirmed launch still holds the slot,
# saying why in LAUNCH_DETAIL.
reconcile_uncertain_launch() {
  local pv pn
  pv="$(state_read | jq -r '.uncertainLaunch.version // ""')"
  pn="$(state_read | jq -r '.uncertainLaunch.threadTitle // ""')"
  resolve_uncertain_launch
  case "$UNCERTAIN_RESOLUTION" in
    kept)
      LAUNCH_DETAIL="an earlier investigation launch for $pv (\`$pn\`) is still unconfirmed and T3 Code cannot be asked about it" ;;
    adopted)
      LAUNCH_DETAIL="the earlier investigation launch for $pv that could not be confirmed did start (\`$pn\`) and is still running" ;;
    *) return 0 ;;
  esac
  LAUNCH_OUTCOME=suppressed; LAUNCH_HELD_BY="$pv"
  return 1
}

# The clodex project's threads as a JSON array, newest first; empty when T3 Code cannot be asked.
# `t3` lists neither archived nor deleted threads, so a thread a human archived reads as missing,
# which ends the investigation just as stopping it would.
t3_project_threads() {
  local raw
  [ -x "$T3_BIN" ] || return 0
  raw="$("$T3_BIN" thread list --project "$CLODEX_WORKING_COPY" --json 2>/dev/null || true)"
  printf '%s' "$raw" | jq -e 'type == "array"' >/dev/null 2>&1 && printf '%s\n' "$raw"
  return 0
}

thread_id_by_title() { # thread_id_by_title <threads-json> <title> — the newest match, or nothing
  printf '%s' "$1" | jq -r --arg t "$2" 'map(select(.title == $t)) | first | .threadId // empty' \
    2>/dev/null || true
}

# Is the recorded investigation thread still working? Echoes one of:
#   working  — the thread is running, queued, or waiting on an answer
#   stopped  — its run was stopped before it finished
#   failed   — its run failed
#   finished — it ended its turn. Watching its PR for a merge is not work in flight.
#   missing  — the query worked and the thread is not there any more
#   unknown  — the query itself failed; we cannot tell
# "unknown" must never be collapsed into "missing": T3 Code being closed or restarting would then
# release the deferral and let a second investigation start alongside the first.
inflight_status() {
  local thread_id="$1" raw
  [ -n "$thread_id" ] || { echo unknown; return 0; }
  raw="$(t3_project_threads)"
  [ -n "$raw" ] || { echo unknown; return 0; }
  thread_state "$raw" "$thread_id"
}

thread_state() { # thread_state <threads-json> <thread-id> — the mapping inflight_status documents
  local raw="$1" thread_id="$2" entry status
  entry="$(printf '%s' "$raw" |
    jq -c --arg i "$thread_id" 'map(select(.threadId == $i)) | first' 2>/dev/null ||
    echo null)"
  if [ -z "$entry" ] || [ "$entry" = "null" ]; then echo missing; return 0; fi
  status="$(printf '%s' "$entry" | jq -r '.status // ""')"
  case "$status" in
    idle|completed|rolled_back) echo finished ;;
    interrupted|cancelled) echo stopped ;;
    # This includes a run cut off by a usage limit, which T3 Code resumes after the reset: `t3`
    # does not report the limit, so it cannot be told apart from a run that really failed.
    failed) echo failed ;;
    # Anything unrecognised is still working: an unknown status must not release the deferral.
    *) echo working ;;
  esac
}

# A merged canary fix PR that the failing test of <version> did not include: echoes its URL, or
# nothing — including when GitHub cannot be asked, which must never block a run. "Did not include"
# is decided by ancestry, not by time: a fix that merged while the gate was still running is
# missing from the tested commit, yet older than the verdict. A merge commit this clone has never
# fetched cannot be in the tested commit either. Any investigation's PR counts, not only the one
# this release started: a newer release that fails on the same break while an older
# investigation's PR is still open is fixed by that PR's merge.
merged_canary_fix_pr() { # merged_canary_fix_pr <version>
  local tested slug url sha
  release_failed "$1" || return 0
  tested="$(state_read | jq -r --arg v "$1" '.versions[$v] | .mod.clodexSha // .clodexSha // ""')"
  [ -n "$tested" ] || return 0
  slug="$(printf '%s' "$CANARY_REPO_URL" | sed -E 's#^(https://github\.com/|git@github\.com:)##; s#\.git$##')"
  case "$slug" in */*) ;; *) return 0 ;; esac
  { curl -fsS --max-time 20 --get "$CANARY_GITHUB_API/repos/$slug/pulls" \
      -H 'Accept: application/vnd.github+json' \
      --data-urlencode "state=closed" --data-urlencode "base=$CANARY_BRANCH" \
      --data-urlencode "sort=updated" --data-urlencode "direction=desc" \
      --data-urlencode "per_page=50" 2>/dev/null |
    jq -r --arg prefix "$CANARY_FIX_BRANCH_PREFIX" '
      if type == "array" then
        map(select(.merged_at != null and (.merge_commit_sha // "") != ""
                   and ((.head.ref // "") | startswith($prefix))))
        | sort_by(.merged_at) | reverse | .[] | "\(.html_url) \(.merge_commit_sha)"
      else empty end' 2>/dev/null || true; } |
  while read -r url sha; do
    git -C "$REPO_DIR" merge-base --is-ancestor "$sha" "$tested" 2>/dev/null && continue
    printf '%s\n' "$url"
    break
  done
}

# A failed release (a mod failure that paged, release_failed) is never re-tested on its own, and
# re-triaging it by hand is exactly the step that gets forgotten. Two things re-open it instead,
# exactly as --retriage would (PREV is set to match):
#   - a canary fix PR merged that its failing test did not include. The merge does not wake the
#     investigation thread, so the canary is what has to notice.
#   - its investigation was held back only because another release's investigation still held the
#     slot, and that one is gone now. Re-testing gives the new investigation fresh evidence.
reopen_failed_release() { # reopen_failed_release <version>
  local why held_by fix_pr
  [ "$PREV" != retriage ] && release_failed "$1" || return 0
  held_by="$(state_read | jq -r --arg v "$1" '.versions[$v].investigationHeldBy // ""')"
  if [ -n "$held_by" ] && [ "$held_by" != "$1" ] &&
     [ "$(state_read | jq -r '(.inflight // .uncertainLaunch) // "null"')" = "null" ]; then
    why="its investigation was held back while the one into $held_by ran, and that one is over"
  else
    fix_pr="$(merged_canary_fix_pr "$1")"
    [ -n "$fix_pr" ] || return 0
    why="a canary fix it was not tested with has merged ($fix_pr)"
  fi
  log "$1 failed, and $why — re-testing it"
  state_update '.versions[$v] = (.versions[$v] + {status: "retriage", previousStatus: $prev,
                                                  retriageReason: $why})' \
    --arg v "$1" --arg why "$why" --arg prev "$PREV"
  PREV=retriage
}

# ------------------------------------------------------------------ the verdict

# Write this run's verdict for VERSION through CANARY_VERDICT_FILTER, with the message it owes
# (NOTICE, empty for none). Reads MOD_*, MAIN_SHA, RUN_LOG, WORK, FINGERPRINT_AFTER and, for a
# failure, the launch's outcome.
record_verdict() {
  state_update "$CANARY_VERDICT_FILTER" \
    --arg v "$VERSION" --arg st "$MOD_STATUS" --arg t "$(now_iso)" --argjson te "$(now_epoch)" \
    --arg sha "${MAIN_SHA:-}" --arg l "$RUN_LOG" --arg p "$(host_platform)" --arg x "$MOD_EXIT" \
    --arg sum "$MOD_DIR/records/summary.json" --arg d "$MOD_DIR" --argjson failed "$MOD_FAILED" \
    --arg w "$WORK" --arg inv "${INVESTIGATION_STATUS:-}" --arg tid "${THREAD_ID:-}" \
    --arg held "${LAUNCH_HELD_BY:-}" --arg fp "${FINGERPRINT_AFTER:-}" --arg notice "${NOTICE:-}" \
    --arg title "${SESSION_NAME:-}"
}

# What happens about a failure next, for the alert: what the investigation is doing, or why there
# is none. Reads INVESTIGATION_STATUS and what launch_investigation left behind.
next_step_text() {
  local detail=""
  [ -z "${LAUNCH_DETAIL:-}" ] || detail=" ($LAUNCH_DETAIL)"
  if [ "$INVESTIGATION_STATUS" = "started" ]; then
    printf '%s' ":mag: *A T3 Code thread was started to investigate* — \`$SESSION_NAME\` in the clodex project, on branch \`$INVESTIGATION_BRANCH\`. It was told to Slack a diagnosis, then a PR or the obstacle. If $VERSION is still the newest release when that thread's fix PR merges, the canary re-tests it."
  elif [ "$INVESTIGATION_STATUS" = "suppressed" ] &&
       [ "$(state_read | jq -r '.inflight // "null"')" = "null" ]; then
    printf '%s' ":hourglass_flowing_sand: *No investigation was started for this one*$detail. If $VERSION is still a release the canary polls once T3 Code can be asked and that launch is resolved, the canary re-tests it then."
  elif [ "$INVESTIGATION_STATUS" = "suppressed" ]; then
    printf '%s' ":hourglass_flowing_sand: *No investigation was started for this one* — the one into *$(state_read | jq -r '.inflight.version // "?"')* (T3 Code thread \`$(state_read | jq -r '.inflight.threadTitle // "?"')\`) still holds the slot. If $VERSION is still a release the canary polls when that one is over, the canary re-tests it then."
  elif [ "$INVESTIGATION_STATUS" = "uncertain" ]; then
    printf '%s' ":grey_question: *An investigation may have started, but the canary could not confirm it*$detail — check T3 Code for the thread \`$SESSION_NAME\` on branch \`$INVESTIGATION_BRANCH\`."
  elif [ "$opt_launch" -ne 1 ]; then
    printf '%s' ":no_entry_sign: No investigation was started (--no-launch). Nothing else will happen unless you act."
  else
    printf '%s' ":bangbang: *The investigation could NOT be started*$detail. Nobody is working on this; it is yours to pick up."
  fi
}

# This run's message for VERSION, composed from its verdict. Composition failing is a broken canary
# and has to be fatal: a half-rendered message must never be saved, let alone sent. Each composer's
# own command substitutions carry `|| return 1` for that reason, because `set -e` does not fire for
# a failing assignment inside a function running in a command substitution.
compose_verdict_text() {
  case "$MOD_STATUS" in
    pass)  NOTICE="$(pass_notification_text)" ;;
    fail)  NOTICE="$(fail_notification_text)" ;;
    error) NOTICE="$(error_notification_text)" ;;
    *) die "no verdict to announce for $VERSION ($MOD_STATUS)" ;;
  esac || die "could not compose the $VERSION message — refusing to save or post a partial one"
}

# Has <version> already had its one first-error warning? Recorded apart from the verdict
# (.warnedErrors); a release whose recorded mod verdict is an error from before that record existed
# counts too, so upgrading posts nothing new.
error_already_warned() { # error_already_warned <version>
  [ "$(state_read | jq -r --arg v "$1" 'if .warnedErrors[$v] != null or .versions[$v].mod.status == "error"
                                         then "yes" else "no" end')" = yes ]
}

# The clause a new message carries when it replaces an undelivered message for the same release that
# still owes word of an investigation thread: a failure alert whose investigation was started, or a
# later message that replaced one and inherited its thread (CANARY_VERDICT_FILTER carries it), so
# the owner still learns a thread exists however many replacements Slack missed. Empty otherwise.
superseded_notice_clause() { # superseded_notice_clause <version>
  local thread
  thread="$(state_read | jq -r --arg v "$1" '.notices[$v] // {}
                                             | select(.delivered == false)
                                             | .investigationThread // empty')"
  [ -z "$thread" ] || printf 'An earlier failure on this release started an investigation (thread `%s`).' "$thread"
}

# Record this run's verdict for VERSION and tell: compose its message (none for a release whose
# error was already warned about), save both in one write, then send. Reads the MOD_* verdict and,
# for a failure, the launch's outcome and NEXT_STEP.
settle_verdict() {
  local clause
  NOTICE=""
  if [ "$MOD_STATUS" = error ] && error_already_warned "$VERSION"; then
    log "$VERSION already had its warning about the gate not running — no new message"
  else
    compose_verdict_text
    clause="$(superseded_notice_clause "$VERSION")"
    [ -z "$clause" ] || NOTICE="$NOTICE
$clause"
  fi
  record_verdict
  [ -z "$NOTICE" ] || deliver_notice "$VERSION"
}

# This Mac's build of <version> has not been downloadable for <hours> (<why>): not a verdict on the
# mod, but not silence forever either. Recorded as the release's mod `error`, which warns once and is
# retried on the error cadence like any other.
record_unavailable() { # record_unavailable <version> <hours> <why>
  VERSION="$1"
  MOD_STATUS=error MOD_EXIT=unavailable MOD_FAILED='[]'
  MOD_UNAVAILABLE_HOURS="$2" MOD_UNAVAILABLE_WHY="$3"
  MOD_DIR="$STATE_DIR/mod/$1-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$MOD_DIR/records"
  printf '%s for %s has not been downloadable for %sh: %s. The gate did not run.\n' \
    "$(platform_pkg "$(host_platform)")" "$1" "$2" "$3" > "$MOD_DIR/packed-gate.log"
  INVESTIGATION_STATUS="" THREAD_ID="" LAUNCH_HELD_BY="" SESSION_NAME=""
  settle_verdict
  VERSION=""
}

# Send <version>'s saved message unless Slack already took it, and mark it delivered only once Slack
# has. --no-slack is not delivery: the message stays owed to the next run that may post. Delivery is
# at least once, which is the cheaper failure than never: a run that dies after Slack took the
# message but before marking it sends it again next hour, and so does a send whose acknowledgement
# was lost — Slack posted it, but slack.py reported a failure (a timeout on the reply, say). Neither
# slack.py nor its transport takes an idempotency key, so such a repeat cannot be suppressed.
deliver_notice() { # deliver_notice <version>
  local text
  # Owed only when an entry says so: `false // true` is true in jq, so no `//` here. No entry at all
  # (a release recorded before the outbox existed) is delivered.
  [ "$(state_read | jq -r --arg v "$1" 'if .notices[$v].delivered == false then "owed" else "done" end')" = owed ] ||
    return 0
  text="$(state_read | jq -r --arg v "$1" '.notices[$v].text')"
  if [ "$opt_slack" -ne 1 ]; then
    log "slack (suppressed, stays owed): $text"
    return 0
  fi
  if slack "$text"; then
    state_update '.notices[$v] += {delivered: true, deliveredAt: $t}' --arg v "$1" --arg t "$(now_iso)"
  else
    log "the message for $1 was not delivered — the next run sends it again"
  fi
}

# Every run, before anything can exit early or defer: send the messages earlier runs saved but Slack
# did not take. Only the outbox is read; no gate runs again.
retry_notices() {
  local v
  [ "$opt_slack" -eq 1 ] || return 0
  for v in $(state_read | jq -r '(.notices // {}) | to_entries[] | select(.value.delivered == false) | .key'); do
    log "sending the undelivered message for $v"
    deliver_notice "$v"
  done
  return 0
}

# ------------------------------------------------------------------------ main

# Sourcing the script gives you the helpers above and nothing else — that is how the self-test
# drives them without running anything.
if [ "${CANARY_SOURCE_ONLY:-0}" = "1" ]; then return 0 2>/dev/null || exit 0; fi

while [ $# -gt 0 ]; do
  case "$1" in
    --status) opt_status=1 ;;
    --force) opt_force=1 ;;
    --no-launch) opt_launch=0 ;;
    --no-slack) opt_slack=0 ;;
    --keep-work) opt_keep=1 ;;
    --version) shift; opt_version="${1:-}"; [ -n "$opt_version" ] || die "--version needs a value" ;;
    --retriage) shift; opt_retriage="${1:-}"; [ -n "$opt_retriage" ] || die "--retriage needs a value" ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown option: $1" ;;
  esac
  shift
done

mkdir -p "$STATE_DIR" "$LOG_DIR" "$CACHE_DIR"

if [ "$opt_status" -eq 1 ]; then
  # Same guard the real run uses: without it a corrupt state.json surfaces as a raw jq parse error
  # rather than the "move the file aside to reset it" diagnosis.
  validate_state
  # Records from before the canary tested only the mod keep their patch-era status and per-platform
  # results; they are printed as they are. Only `.mod` decides anything now.
  state_read | jq \
    '{inflight,
      uncertainLaunch,
      versions: ((.versions // {}) | to_entries | sort_by(.key)
                 | map(.value |= ({status, at}
                                  + (if .platforms then {platforms} else {} end)
                                  + (if .mod then {mod: (.mod | {status, failedChecks, summary})}
                                     else {} end)))
                 | from_entries)}'
  exit 0
fi

# The log is opened before anything else can decide to exit, so that lock contention and toolchain
# problems land in the run log too, not only on launchd's stdout.
RUN_LOG="$LOG_DIR/$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$RUN_LOG") 2>&1
log "$CANARY_NAME starting (pid $$, channel ${CANARY_CHANNEL:-next, backstop latest})"

trap cleanup EXIT
preflight_state
acquire_lock
validate_state
# Owed messages go out first, before anything that could stop the run: the release-testing checks,
# housekeeping, the in-flight deferral and every "nothing to do" exit. Only an unreadable state, a
# held lock and the read-only options (--status, --help) come before.
retry_notices
clear_warning stuck-lock
preflight
housekeeping

# ---- 1. is a previous failure still being worked? --------------------------------------------
# Checked before --retriage does anything: forgetting a verdict and then exiting through the
# deferral would leave the version untested AND unrecorded.
resolve_uncertain_launch
INFLIGHT="$(state_read | jq -c '.inflight // null')"
if [ "$INFLIGHT" != "null" ] && [ -n "$opt_retriage" ] && [ "$opt_force" -ne 1 ]; then
  IF_STATE_PRE="$(inflight_status "$(printf '%s' "$INFLIGHT" | jq -r '.threadId // ""')")"
  if [ "$IF_STATE_PRE" = "working" ] || [ "$IF_STATE_PRE" = "unknown" ]; then
    die "an investigation of $(printf '%s' "$INFLIGHT" | jq -r '.version') is still running — re-triaging now would run two at once. Wait for it, stop it, or pass --force."
  fi
fi

if [ "$INFLIGHT" != "null" ] && [ "$opt_force" -ne 1 ]; then
  IF_VER="$(printf '%s' "$INFLIGHT" | jq -r '.version')"
  IF_NAME="$(printf '%s' "$INFLIGHT" | jq -r '.threadTitle // ""')"
  IF_ID="$(printf '%s' "$INFLIGHT" | jq -r '.threadId // ""')"
  IF_EPOCH="$(printf '%s' "$INFLIGHT" | jq -r '.startedEpoch // 0')"
  IF_AGE_H=$(( ( $(now_epoch) - IF_EPOCH ) / 3600 ))
  IF_STATE="$(inflight_status "$IF_ID")"
  log "in-flight investigation for $IF_VER ($IF_NAME): $IF_STATE, ${IF_AGE_H}h old"

  IF_BUSY=0
  if [ "$IF_STATE" = "working" ] || [ "$IF_STATE" = "unknown" ]; then IF_BUSY=1; fi

  if [ "$IF_BUSY" -eq 1 ] && [ "$IF_AGE_H" -lt "$CANARY_MAX_INFLIGHT_HOURS" ]; then
    # The first release this run would otherwise have tested, if any.
    NEXT=""
    for _cand in $( { registry_doc "$CANARY_PKG" || true; } | release_candidates 2>/dev/null || true); do
      [ "$_cand" != "$IF_VER" ] || continue
      if [ "$(release_action "$_cand" "$(state_read | jq -r --arg v "$_cand" '.versions[$v].status // "none"')")" = test ]; then
        NEXT="$_cand"; break
      fi
    done
    if [ -n "$NEXT" ]; then
      if [ "$(state_read | jq -r --arg v "$NEXT" '.deferred[$v] // "no"')" != "notified" ]; then
        # "whatever is newest then", not "$NEXT": if further releases land while the investigation
        # runs, only the newest is tested — that is the one the answer "is it safe to update?"
        # is about.
        if slack ":hourglass_flowing_sand: clodex canary is holding off on Claude Code *$NEXT* — the investigation of *$IF_VER* is still running (T3 Code thread \`$IF_NAME\`, ${IF_AGE_H}h so far). Whatever is newest when that finishes gets triaged then; releases in between are skipped.
Nothing is broken by this, you just will not hear whether *$NEXT* is safe until then."; then
          state_update '.deferred = ((.deferred // {}) + {($v): "notified"})' --arg v "$NEXT"
        fi
      fi
      log "deferring $NEXT until the $IF_VER investigation finishes"
    fi
    exit 0
  fi

  IF_KEEP=0
  if [ "$IF_BUSY" -eq 1 ]; then
    # A thread that has run this long is probably wedged, but `t3` has no way to stop a thread, and
    # merely forgetting it would let a second investigation run alongside it — exactly what the
    # deferral exists to prevent. So newer releases are still tested, the record stays, and a human
    # is asked to stop it. Stopping, archiving or deleting the thread releases the record next run.
    IF_KEEP=1
    log "WARN: investigation for $IF_VER has run ${IF_AGE_H}h ($IF_STATE) — testing newer releases, but keeping it recorded until it is stopped"
    warn_persisting stuck-investigation \
":warning: clodex canary: the investigation of Claude Code *$IF_VER* has run ${IF_AGE_H}h without finishing (T3 Code thread \`$IF_NAME\`, $IF_STATE), and the canary cannot stop it itself. Newer releases are still tested, but no new investigation will start until it is stopped — stop or archive it in T3 Code." \
":rotating_light: *The Claude Code $IF_VER investigation is still holding the clodex canary*, {hours}h on (T3 Code thread \`$IF_NAME\`, since {since}). New releases are tested, but *a failing one gets no investigation* until that thread is stopped or archived in T3 Code."
  elif [ "$IF_STATE" = "stopped" ]; then
    log "investigation for $IF_VER was stopped before finishing — clearing"
    slack ":black_square_for_stop: clodex canary: the investigation of Claude Code *$IF_VER* was stopped before it finished (T3 Code thread \`$IF_NAME\`) — check it for a PR. *$IF_VER* stays recorded as failing. If a canary fix PR merges while it is still the newest release, it is re-tested on its own; otherwise run \`clodex-patch-canary.sh --retriage $IF_VER\` when you want another look." || true
  elif [ "$IF_STATE" = "failed" ]; then
    log "investigation thread for $IF_VER failed before finishing — clearing"
    slack ":x: clodex canary: the T3 Code thread investigating Claude Code *$IF_VER* (\`$IF_NAME\`) failed before it finished — open it to see why, and check it for a PR. *$IF_VER* stays recorded as failing. If a canary fix PR merges while it is still the newest release, it is re-tested on its own; otherwise run \`clodex-patch-canary.sh --retriage $IF_VER\` when you want another look." || true
  else
    log "investigation for $IF_VER has concluded ($IF_STATE) — clearing"
  fi

  if [ "$IF_KEEP" -ne 1 ]; then
    # The investigation ran with full access and the real HOME. Its fence is the prompt plus the
    # packed gate, which is persuasion, not enforcement — so check afterwards whether the real
    # install actually moved while it was working.
    IF_FP_BEFORE="$(state_read | jq -r '.realStateAtInvestigation // ""')"
    IF_FP_NOW="$(real_state_fingerprint)"
    if [ -n "$IF_FP_BEFORE" ] && [ "$IF_FP_BEFORE" != "$IF_FP_NOW" ]; then
      log "WARN: the installed Claude Code or ~/.clodex config changed while the $IF_VER investigation ran"
      slack ":eyes: clodex canary: your installed Claude Code or your ~/.clodex config changed while the *$IF_VER* investigation thread was running. If that was you (an update, say), ignore this. If it was not, the thread touched your real install despite being told not to — check the thread's transcript." || true
    fi

    clear_warning stuck-investigation
    state_update '.versions[$v] = ((.versions[$v] // {}) + {investigationEndedAt: $t, investigationEndState: $s})
                  | .inflight = null | del(.realStateAtInvestigation)' \
      --arg v "$IF_VER" --arg t "$(now_iso)" --arg s "$IF_STATE"
  fi
elif [ "$INFLIGHT" != "null" ]; then
  log "--force: ignoring the in-flight investigation record (it stays recorded; no second investigation will be launched)"
fi

if [ -n "$opt_retriage" ]; then
  # Older releases are never tested, so re-opening one would leave it re-opened forever.
  release_has_mod "$opt_retriage" ||
    die "$opt_retriage predates clodex's Claude Code mod ($CANARY_MOD_MIN_CC), so the canary does not test it"
  # Mark it retestable rather than deleting it. A later exit that records nothing — this Mac's build
  # not being published yet is one — would otherwise leave the version with no record at all, taking
  # the previous run's sandbox and log pointers with it.
  log "re-opening $opt_retriage for triage (previous verdict kept until a new one replaces it)"
  state_update '.versions[$v] = ((.versions[$v] // {}) + {status: "retriage",
                                                          previousStatus: (.versions[$v].status // "none")})
                | .deferred = ((.deferred // {}) | del(.[$v]))' --arg v "$opt_retriage"
  [ -n "$opt_version" ] || opt_version="$opt_retriage"
fi

# ---- 2. which release does this run test? ----------------------------------------------------
# The first candidate that is owed a mod verdict AND has a build for this Mac. `next` comes first;
# `latest` is reached when `next` is settled, waiting out an error retry, or not yet published for
# this Mac.
if [ -n "$opt_version" ]; then
  CANDIDATES="$opt_version"
  log "testing explicitly requested version $opt_version"
else
  TRANSIENT_STEP="asking the npm registry which Claude Code release is newest"
  REGISTRY_DOC="$(registry_doc "$CANARY_PKG")"
  TRANSIENT_STEP=""
  CANDIDATES="$(printf '%s' "$REGISTRY_DOC" | release_candidates | tr '\n' ' ')"
  # An empty dist-tag is the registry answering with something wrong, not failing to answer — that
  # is worth the loud alert, so it is reported after the transient marker is cleared.
  [ -n "${CANDIDATES// /}" ] ||
    die "registry returned no '${CANARY_CHANNEL:-next/latest}' dist-tag for $CANARY_PKG"
  log "$CANARY_PKG: $(printf '%s' "$REGISTRY_DOC" | jq -r --arg c "${CANARY_CHANNEL:-}" \
    '."dist-tags" | to_entries | map(select(if $c != "" then .key == $c else (.key == "next" or .key == "latest") end)
                                      | "\(.key) \(.value)") | join(", ")')"
fi

HOST_PLATFORM="$(host_platform)"
VERSION="" PREV=""
for CANDIDATE in $CANDIDATES; do
  if ! release_has_mod "$CANDIDATE"; then
    log "$(release_action "$CANDIDATE" none | sed 's/^skip //')"
    continue
  fi
  PREV="$(state_read | jq -r --arg v "$CANDIDATE" '.versions[$v].status // "none"')"
  [ "$opt_force" -eq 1 ] || reopen_failed_release "$CANDIDATE"
  ACTION="$(release_action "$CANDIDATE" "$PREV")"
  case "$ACTION" in
    test) ;;
    *) log "${ACTION#skip }"; continue ;;
  esac
  # ---- 3. this Mac's build of it ------------------------------------------------------------
  # A build that is not published yet is not a verdict, and nothing can be updated to it on this Mac
  # either, so at first nothing is recorded and nobody is told: the next hourly run looks again. It
  # does not hold up the other candidate. When it was first missed is kept in .unavailable, though:
  # a build missing for CANARY_ERROR_RETRY_HOURS becomes the release's mod `error` (one warning, the
  # error cadence), so a release whose Mac build never appears is not silently untested forever.
  if [ -z "$WORK" ]; then
    WORK="$(mktemp -d "$CACHE_DIR/work.XXXXXX")"
    WORK="$(cd "$WORK" && pwd -P)"   # resolved, so the containment check is exact
  fi
  set +e
  fetch_platform_binary "$HOST_PLATFORM" "$CANDIDATE" "$WORK/mod/$HOST_PLATFORM"
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    if [ "$(state_read | jq -r --arg v "$CANDIDATE" '.unavailable[$v] != null')" = true ]; then
      state_update '.unavailable |= del(.[$v])' --arg v "$CANDIDATE"
    fi
    VERSION="$CANDIDATE"; break
  fi
  rm -rf "${WORK:?}/mod"
  UNAVAILABLE_SINCE="$(state_read | jq -r --arg v "$CANDIDATE" '.unavailable[$v].firstSeen // empty')"
  if [ -z "$UNAVAILABLE_SINCE" ]; then
    UNAVAILABLE_SINCE="$(now_epoch)"
    state_update '.unavailable[$v] = {firstSeen: $e, platform: $p}' \
      --arg v "$CANDIDATE" --argjson e "$UNAVAILABLE_SINCE" --arg p "$HOST_PLATFORM"
  fi
  UNAVAILABLE_S=$(( $(now_epoch) - UNAVAILABLE_SINCE ))
  if [ "$UNAVAILABLE_S" -ge $(( CANARY_ERROR_RETRY_HOURS * 3600 )) ]; then
    log "$(platform_pkg "$HOST_PLATFORM") $CANDIDATE has not been downloadable for $(( UNAVAILABLE_S / 3600 ))h ($PLATFORM_UNAVAILABLE_WHY) — recording an error"
    record_unavailable "$CANDIDATE" "$(( UNAVAILABLE_S / 3600 ))" "$PLATFORM_UNAVAILABLE_WHY"
  else
    log "$(platform_pkg "$HOST_PLATFORM") has not published $CANDIDATE yet ($PLATFORM_UNAVAILABLE_WHY) — nothing recorded, the next run looks again"
  fi
done
[ -n "$VERSION" ] || exit 0
HOST_BINARY="$PLATFORM_BINARY"
if [ "$PREV" = "retriage" ]; then log "$VERSION was re-opened — testing it"; fi

# ---- 4. clodex from a freshly fetched origin/main, and the mod leg ----------------------------
sync_repo
NODE_BIN_DIR="$(resolve_node_bin_dir)" || die "cannot find a node for the packed gate"
export PATH="$NODE_BIN_DIR:$PATH"
log "node $("$NODE_BIN_DIR/node" -v) from $NODE_BIN_DIR"
# No build here: the gate exports the commit and installs, builds and packs it itself, so a commit
# that does not build is the gate's exit 2 — this release's `error`, retried on its cadence.

FINGERPRINT_BEFORE="$(real_state_fingerprint)"
run_mod_leg "$VERSION" "$HOST_BINARY"
FINGERPRINT_AFTER="$(real_state_fingerprint)"
if [ "$FINGERPRINT_BEFORE" != "$FINGERPRINT_AFTER" ]; then
  log "WARN: the installed Claude Code or ~/.clodex config changed during the run"
  slack ":warning: clodex canary: your installed Claude Code or your ~/.clodex config changed while the canary ran. Either you changed something at the same time, or the packed gate's isolation leaked. Log: $RUN_LOG" || true
fi

# ---- 5. record and tell ------------------------------------------------------------------------
INSTALLED_VERSION="$(installed_claude_version)"
INVESTIGATION_STATUS="" THREAD_ID="" LAUNCH_HELD_BY="" SESSION_NAME=""

case "$MOD_STATUS" in
  pass)
    log "PASS: clodex's Claude Code mod works with Claude Code $VERSION on $HOST_PLATFORM (clodex main $MAIN_SHA)"
    KEEP_WORK="$opt_keep" ;;
  error)
    # Warned about once per release (settle_verdict): a retry that errors again has nothing new to
    # say, and a gate that stays broken still surfaces with every new release.
    log "ERROR: the mod leg could not run for Claude Code $VERSION — nothing learned, retried in ${CANARY_ERROR_RETRY_HOURS}h"
    KEEP_WORK="$opt_keep" ;;
  fail)
    log "FAIL: clodex's Claude Code mod fails with Claude Code $VERSION: $(mod_failed_checks)"
    KEEP_WORK=1   # the investigation needs the pristine binary
    # Launch BEFORE recording the verdict, for two reasons: the alert can then say what is actually
    # happening rather than what was intended, and a crash in between leaves the version unrecorded
    # — so the next run tests it again and gets another chance to start the investigation, rather
    # than filing it as "handled" with nobody working on it.
    launch_investigation "$VERSION" "$(mod_failed_checks)" "$RUN_LOG" || true
    INVESTIGATION_STATUS="$LAUNCH_OUTCOME"
    NEXT_STEP="$(next_step_text)" ;;
esac
# The verdict and its message in one write, then the message: a lost send is retried next run.
settle_verdict

log "done"
