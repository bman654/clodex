#!/usr/bin/env bash
#
# clodex-patch-canary-mod.sh — which releases the canary tests, and the Claude Code mod leg.
#
# Sourced by clodex-patch-canary.sh (and, through it, by the self-test). From Claude Code 2.1.324 on,
# clodex does not need `clodex patch`: its launchers load a Claude Code mod (`claude-mod/`) with
# `--plugin-dir`. The patch matrix says nothing about that mod, so every tested release from that
# version on also gets a mod leg: scripts/packed-gate.sh, from the clodex commit the canary built,
# against that release's build for this Mac. The packed gate installs the packed tarball into a
# scratch prefix and launches the real Claude Code against a local stub upstream only, with scratch
# homes and its keychain/browser shim first on PATH, so nothing signs in and nothing real is touched.
#
# The mod leg has a verdict of its own, recorded beside the patch verdict as `.versions[v].mod`:
#   pass   the gate exited 0
#   fail   the gate exited 1 and wrote a summary naming what failed
#   error  anything else (exit 2 is the gate's own setup error, 124 a timeout): a coverage hole,
#          disclosed like the matrix's `error` legs, never a page
#
# Until a clodex release that ships the mod is published, a failing mod leg is recorded and
# disclosed but does not page: users cannot be running it yet. From then on it is a failure exactly
# like a patch failure — an investigation is started.

# The first Claude Code release clodex supports through its mod instead of a patch.
CANARY_MOD_MIN_CC="${CANARY_MOD_MIN_CC:-2.1.324}"
# The first clodex release that ships the mod, and the package it is published as.
CANARY_MOD_SHIPS_IN="${CANARY_MOD_SHIPS_IN:-2.23.0}"
CANARY_CLODEX_PKG="${CANARY_CLODEX_PKG:-@bman654/clodex}"
# Ceiling on one packed-gate run: a build, a pack, an install and a handful of Claude Code launches
# that each carry their own 180 s limit.
CANARY_MOD_TIMEOUT="${CANARY_MOD_TIMEOUT:-1800}"

# version_ge <a> <b>: a >= b for x.y.z versions. A prerelease sorts below its release. Anything that
# does not parse is false, so a garbled version can neither start a mod leg nor count as shipped.
version_ge() {
  jq -en --arg a "$1" --arg b "$2" '
    def v: (split("-") as $s
            | ($s[0] | split(".") | map(tonumber)) as $n
            | if ($n | length) == 3 then $n + [if ($s | length) > 1 then 0 else 1 end] else error end);
    ($a | v) >= ($b | v)' >/dev/null 2>&1
}

release_has_mod() { version_ge "$1" "$CANARY_MOD_MIN_CC"; }

# ------------------------------------------------------------ which release to test

# The Claude Code versions this run considers, most wanted first, one per line, read from the
# package's registry document on stdin.
#
# `next` is the trigger: a release lands there before `latest`, so testing it there gives the
# earliest warning. `latest` is the backstop for a release that never went through `next`. A `next`
# tag older than `latest` is stale and skipped. CANARY_CHANNEL, when set, names the one tag to use.
release_candidates() {
  jq -r --arg c "${CANARY_CHANNEL:-}" '
    def v: (split("-") as $s | ($s[0] | split(".") | map(tonumber? // 0))
            + [if ($s | length) > 1 then 0 else 1 end]);
    (."dist-tags" // {}) as $t
    | if $c != "" then [$t[$c]]
      else [(if ($t.next | type) == "string"
                and (($t.latest | type) != "string" or ($t.next | v) >= ($t.latest | v))
             then $t.next else empty end),
            $t.latest]
      end
    | map(select(type == "string" and . != ""))
    | reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end)
    | .[]'
}

# Is the mod leg owed for a release whose patch verdict is already settled? Once per release, so a
# release recorded before the mod leg existed (an `aot-unpatchable` one, say) still gets it, and a
# release that has it is not tested again. An `error` is a hole rather than a verdict, so it is
# retried on the same slower cadence as a `partial` patch verdict.
mod_leg_due() { # mod_leg_due <version>
  local mod age_h
  release_has_mod "$1" || return 1
  mod="$(state_read | jq -c --arg v "$1" '.versions[$v].mod // null')"
  [ "$mod" != "null" ] || return 0
  [ "$(printf '%s' "$mod" | jq -r '.status // ""')" = error ] || return 1
  age_h=$(( ( $(now_epoch) - $(printf '%s' "$mod" | jq -r '.atEpoch // 0') ) / 3600 ))
  [ "$age_h" -ge "$CANARY_PARTIAL_RETRY_HOURS" ]
}

# What this run does with <version>, given its recorded status <prev>:
#   test         the whole release: the patch matrix and, from 2.1.324, the mod leg
#   mod          only the mod leg: the patch verdict is settled, the mod verdict is owed
#   skip <why>   nothing; the next candidate is considered
release_action() { # release_action <version> <prev>
  local age_h
  case "$2" in
    none|retriage) echo test; return 0 ;;
  esac
  if [ "${opt_force:-0}" -eq 1 ]; then echo test; return 0; fi
  if [ "$2" = partial ]; then
    # A partial run established nothing about the platforms it could not reach, so it is not a
    # verdict and must not close the version off — but neither may it re-download 700 MB every hour
    # while Docker stays quit, so it settles onto a slower cadence until it can finish.
    age_h=$(( ( $(now_epoch) - $(state_read | jq -r --arg v "$1" '.versions[$v].atEpoch // 0') ) / 3600 ))
    if [ "$age_h" -lt "$CANARY_PARTIAL_RETRY_HOURS" ]; then
      echo "skip $1 was triaged with incomplete coverage ${age_h}h ago — retrying in $(( CANARY_PARTIAL_RETRY_HOURS - age_h ))h"
      return 0
    fi
    echo test; return 0
  fi
  if mod_leg_due "$1"; then echo mod; return 0; fi
  echo "skip $1 already triaged ($2) — nothing to do"
}

# ------------------------------------------------------------------- the mod leg

# Is a clodex release that ships the mod published? Sets MOD_PUBLISHED to the newest published
# version, or "unknown". Any doubt is "not shipped": paging on a mod nobody can install yet is the
# failure this guards against, and a lookup error must not be what turns it on.
mod_shipped() {
  local doc
  MOD_PUBLISHED=unknown
  doc="$(registry_doc "$CANARY_CLODEX_PKG" 2>/dev/null)" || return 1
  MOD_PUBLISHED="$(printf '%s' "$doc" | jq -r '."dist-tags".latest // empty' 2>/dev/null)" || true
  [ -n "$MOD_PUBLISHED" ] || { MOD_PUBLISHED=unknown; return 1; }
  version_ge "$MOD_PUBLISHED" "$CANARY_MOD_SHIPS_IN"
}

# The seam the self-test replaces: the packed gate from the clodex clone under test, building the
# exact commit this run checked out. Its progress goes to <log>; returns its exit status.
run_packed_gate() { # run_packed_gate <records-dir> <claude-binary> <log>
  local gate="$REPO_DIR/scripts/packed-gate.sh"
  [ -f "$gate" ] || { printf 'no %s in the clodex clone\n' "$gate" > "$3"; return 2; }
  with_timeout "$CANARY_MOD_TIMEOUT" bash "$gate" --from-commit "$MAIN_SHA" --claude "$2" --out "$1" \
    > "$3" 2>&1
}

# classify_mod_result <exit> <records-dir>: sets MOD_STATUS and MOD_FAILED (a JSON array of
# "<leg>: <check>" names). `fail` needs evidence — the gate's exit 1 AND a summary that says fail —
# because only evidence may say clodex is broken; an exit 1 with no summary is a gate that died.
classify_mod_result() {
  local rc="$1" summary="$2/summary.json"
  MOD_FAILED='[]'
  case "$rc" in
    0) MOD_STATUS=pass ;;
    1)
      if [ "$(jq -r '.status // ""' "$summary" 2>/dev/null)" = fail ]; then
        MOD_STATUS=fail
        MOD_FAILED="$(jq -c '[.legs[]? | select(.status != "pass") | .leg as $l
                              | (.failed // [])[] | "\($l): \(.)"]' "$summary" 2>/dev/null || echo '[]')"
      else
        MOD_STATUS=error
      fi ;;
    *) MOD_STATUS=error ;;
  esac
}

# Run the mod leg for <version> on this Mac's build. Sets MOD_STATUS (pass | fail | error),
# MOD_FAILED, MOD_EXIT, MOD_DIR (records, summary and the gate's log, kept under the state dir so
# they outlive the sandbox), MOD_PAGES (1 when a failure must page) and MOD_PUBLISHED.
run_mod_leg() { # run_mod_leg <version>
  local version="$1" platform binary rc
  platform="$(host_platform)"
  MOD_DIR="$STATE_DIR/mod/$version-$(date +%Y%m%d-%H%M%S)"
  MOD_PAGES=0 MOD_PUBLISHED="" MOD_EXIT=""
  mkdir -p "$MOD_DIR/records"
  # Its own pristine copy: the host leg patches its binary and deletes it once it passes.
  set +e
  fetch_platform_binary "$platform" "$version" "$WORK/mod/$platform"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    MOD_EXIT=none
    printf '%s has not published %s, so there was no binary to test\n' "$(platform_pkg "$platform")" "$version" \
      > "$MOD_DIR/packed-gate.log"
    classify_mod_result none "$MOD_DIR/records"
  else
    binary="$PLATFORM_BINARY"
    log "mod leg: scripts/packed-gate.sh --from-commit ${MAIN_SHA:0:12} --claude $binary"
    set +e
    run_packed_gate "$MOD_DIR/records" "$binary" "$MOD_DIR/packed-gate.log"
    rc=$?
    set -e
    MOD_EXIT="$rc"
    classify_mod_result "$rc" "$MOD_DIR/records"
  fi
  log "mod leg on $platform: $MOD_STATUS (exit $MOD_EXIT)"
  if [ "$MOD_STATUS" != pass ]; then
    tail -20 "$MOD_DIR/packed-gate.log" 2>/dev/null | sed 's/^/  | /' || true
  fi
  if [ "$MOD_STATUS" = fail ]; then
    if mod_shipped; then MOD_PAGES=1; fi
    log "newest published $CANARY_CLODEX_PKG: $MOD_PUBLISHED — this failure $( [ "$MOD_PAGES" -eq 1 ] && echo pages || echo 'does not page')"
  fi
}

mod_failed_checks() { printf '%s' "${MOD_FAILED:-[]}" | jq -r 'if length == 0 then "none named — see the summary" else join("; ") end'; }

# One line naming what the mod leg found, for reasons, notes and notices alike.
mod_result_line() { # mod_result_line <version>
  local platform
  platform="$(host_platform)"
  case "$MOD_STATUS" in
    pass) printf "clodex's Claude Code mod works with %s on this Mac (%s)" "$1" "$platform" ;;
    fail) printf "clodex's Claude Code mod FAILED with %s on this Mac (%s): %s (summary: \`%s\`)" \
            "$1" "$platform" "$(mod_failed_checks)" "$MOD_DIR/records/summary.json" ;;
    error) printf "the Claude Code mod leg could not run for %s on this Mac (%s; packed gate exit %s), so whether the mod works with it is untested — retried in %sh (log: \`%s\`)" \
             "$1" "$platform" "$MOD_EXIT" "$CANARY_PARTIAL_RETRY_HOURS" "$MOD_DIR/packed-gate.log" ;;
  esac
}

# Why a failure that would page did not: printed after a failing mod_result_line.
mod_not_paging_line() {
  printf 'Not paging: the newest published clodex is %s and the mod ships in %s, so nobody runs it yet. Once that is published, a failure like this starts an investigation.' \
    "${MOD_PUBLISHED:-unknown}" "$CANARY_MOD_SHIPS_IN"
}

# The disclosure for every mod result that is not a page, added to the run's notes; and for a page,
# the line that joins the failure's reasons. Sets MOD_REASONS.
apply_mod_result() { # apply_mod_result <version>
  MOD_REASONS=""
  case "${MOD_STATUS:-}" in
    fail)
      if [ "$MOD_PAGES" -eq 1 ]; then
        MOD_REASONS="- $(mod_result_line "$1")
"
      else
        add_soft "$(mod_result_line "$1"). $(mod_not_paging_line)"
      fi ;;
    error) add_soft "$(mod_result_line "$1")" ;;
  esac
  return 0
}

# The mod leg's record, written beside whatever verdict the release has. Not for a --platforms run,
# which records no verdict either.
record_mod_result() { # record_mod_result <version>
  [ -n "${MOD_STATUS:-}" ] || return 0
  [ -z "${opt_platforms:-}" ] || return 0
  state_update '.versions[$v] = ((.versions[$v] // {}) + {mod: {
                   status: $st, at: $t, atEpoch: $te, clodexSha: $sha, platform: $p, exit: $x,
                   summary: $sum, dir: $d, failedChecks: $failed, paged: ($pg == 1),
                   clodexPublished: (if $pub == "" then null else $pub end)}})' \
    --arg v "$1" --arg st "$MOD_STATUS" --arg t "$(now_iso)" --argjson te "$(now_epoch)" \
    --arg sha "${MAIN_SHA:-}" --arg p "$(host_platform)" --arg x "$MOD_EXIT" \
    --arg sum "$MOD_DIR/records/summary.json" --arg d "$MOD_DIR" --argjson failed "$MOD_FAILED" \
    --argjson pg "$MOD_PAGES" --arg pub "${MOD_PUBLISHED:-}"
}

# The message a mod-only run sends: the patch verdict was announced when it was settled, so this
# is about the mod alone. A paging failure never gets here — it re-tests the whole release.
mod_notification_text() { # mod_notification_text <version>
  local sha="${MAIN_SHA:0:8}"
  case "$MOD_STATUS" in
    pass) printf ":white_check_mark: clodex patch canary: %s, tested against clodex origin/main \`%s\`. No \`clodex patch\` is needed on %s: clodex loads its mod when it launches Claude Code." \
            "$(mod_result_line "$1")" "$sha" "$1" ;;
    fail) printf ":information_source: clodex patch canary: %s, tested against clodex origin/main \`%s\`.\n%s" \
            "$(mod_result_line "$1")" "$sha" "$(mod_not_paging_line)" ;;
    error) printf ':warning: clodex patch canary: %s.' "$(mod_result_line "$1")" ;;
  esac
}

# What the investigation needs to know about a paging mod failure. Empty otherwise.
mod_investigation_section() {
  [ -n "${MOD_REASONS:-}" ] || return 0
  cat <<EOF

THE CLAUDE CODE MOD LEG FAILED
From Claude Code $CANARY_MOD_MIN_CC on, clodex loads a Claude Code mod (claude-mod/, src/claude-mod-*.ts)
at launch instead of patching. The canary ran scripts/packed-gate.sh --from-commit $MAIN_SHA
--claude <this release's $(host_platform) build> and it failed: $(mod_failed_checks)
- The gate's JSON records and summary: $MOD_DIR/records
- The gate's own log: $MOD_DIR/packed-gate.log
- The pristine $(host_platform) binary it tested: $WORK/mod/$(host_platform)
Read scripts/packed-gate.sh's header and .claude/docs/launch-and-wrapper.md first. Reproduce with
\`scripts/packed-gate.sh --from-commit HEAD --claude $WORK/mod/$(host_platform)/$(platform_member "$(host_platform)") --out "\$(mktemp -d)"\`
from your worktree; it builds a COMMIT, so commit your fix before re-running it. The gate is the
only safe way to start that binary: never run it, or any \`claude\`, directly. If the platform
matrix above is clean, the mod leg is the whole failure: the repro.sh steps below do not apply, and
the gate passing is your verification.
EOF
}
