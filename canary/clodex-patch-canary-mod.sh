#!/usr/bin/env bash
#
# clodex-patch-canary-mod.sh — which releases the canary tests, and the Claude Code mod leg.
#
# Sourced by clodex-patch-canary.sh (and, through it, by the self-test). From Claude Code 2.1.324 on,
# clodex's launchers load a Claude Code mod (`claude-mod/`) with `--plugin-dir`, and that mod is the
# only thing the canary tests: scripts/packed-gate.sh, which builds and packs the clodex commit the
# canary synced to, against that release's build for this Mac. The gate installs the tarball into a
# scratch prefix and launches the real Claude Code against a local stub upstream only, with scratch
# homes and its keychain/browser shim first on PATH, so nothing signs in and nothing real is touched.
#
# The mod leg's verdict is the release's verdict, recorded as `.versions[v].mod` (and mirrored in
# `.versions[v].status`):
#   pass   the gate exited 0 with a passing summary
#   fail   the gate exited 1 and its summary has a failing `mod-*` leg: the mod itself broke. Pages.
#   error  anything else (exit 2 is the gate's own setup error, 124 a timeout, and a failing
#          summary whose only failures are outside the mod legs is the gate's own environment, an
#          npm outage say): nothing was learned about the mod, so it is retried later, never a page
#
# The file keeps its name because ~/.local/bin links to it (README: Install).

# The first Claude Code release clodex supports through its mod. Older releases are not tested.
CANARY_MOD_MIN_CC="${CANARY_MOD_MIN_CC:-2.1.324}"
# Ceiling on one packed-gate run: a build, a pack, an install and a handful of Claude Code launches
# that each carry their own 180 s limit.
CANARY_MOD_TIMEOUT="${CANARY_MOD_TIMEOUT:-1800}"
# How long a release whose mod leg could not run waits before the canary tries it again. Long enough
# that an npm outage or a broken gate does not cost a gate run and a 200 MB download every hour.
CANARY_ERROR_RETRY_HOURS="${CANARY_ERROR_RETRY_HOURS:-6}"

# version_ge <a> <b>: a >= b for x.y.z versions. A prerelease sorts below its release. Anything that
# does not parse is false, so a garbled version can never start a mod leg.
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

# What this run does with <version>, whose recorded `.status` is <prev>:
#   test         run the mod leg on it
#   skip <why>   nothing; the next candidate is considered
#
# Only the mod verdict settles a release: a `pass`, or a `fail` that paged. Everything a release was
# recorded with before (a patch `pass`, `partial`, `fail` or `aot-unpatchable`) decides nothing, so
# a release that has no mod verdict yet is tested, and one that has one is not, whatever its old
# patch status says. A `fail` recorded without paging comes from before the mod shipped: nobody was
# told, so it is tested again. An `error` is not a verdict: it is retried on a slower cadence.
release_action() { # release_action <version> <prev>
  local mod age_h
  if ! release_has_mod "$1"; then
    echo "skip $1 predates clodex's Claude Code mod ($CANARY_MOD_MIN_CC) — not tested"; return 0
  fi
  if [ "$2" = retriage ] || [ "${opt_force:-0}" -eq 1 ]; then echo test; return 0; fi
  mod="$(state_read | jq -c --arg v "$1" '.versions[$v].mod // null')"
  if [ "$mod" = null ]; then echo test; return 0; fi
  case "$(printf '%s' "$mod" | jq -r '"\(.status // "")/\(.paged // false)"')" in
    pass/*) echo "skip $1 already has its mod verdict (pass) — nothing to do" ;;
    fail/true) echo "skip $1 already has its mod verdict (fail, paged) — nothing to do" ;;
    error/*)
      age_h=$(( ( $(now_epoch) - $(printf '%s' "$mod" | jq -r '.atEpoch // 0') ) / 3600 ))
      if [ "$age_h" -lt "$CANARY_ERROR_RETRY_HOURS" ]; then
        echo "skip $1's mod leg could not run ${age_h}h ago — retrying in $(( CANARY_ERROR_RETRY_HOURS - age_h ))h"
      else
        echo test
      fi ;;
    *) echo test ;;
  esac
}

# Is <version> recorded as a mod failure that paged? That is the only verdict an investigation is
# started for, so it is the only one a merged fix or a freed investigation slot re-opens.
release_failed() { # release_failed <version>
  [ "$(state_read | jq -r --arg v "$1" '.versions[$v].mod
                                        | if . != null and .status == "fail" and (.paged // false)
                                          then "yes" else "no" end')" = yes ]
}

# ------------------------------------------------------------------- the mod leg

# The seam the self-test replaces: the packed gate from the clodex clone under test, building the
# exact commit this run checked out. Its progress goes to <log>; returns its exit status.
run_packed_gate() { # run_packed_gate <records-dir> <claude-binary> <log>
  local gate="$REPO_DIR/scripts/packed-gate.sh"
  [ -f "$gate" ] || { printf 'no %s in the clodex clone\n' "$gate" > "$3"; return 2; }
  with_timeout "$CANARY_MOD_TIMEOUT" bash "$gate" --from-commit "$MAIN_SHA" --claude "$2" --out "$1" \
    > "$3" 2>&1
}

# classify_mod_result <exit> <records-dir>: sets MOD_STATUS and MOD_FAILED (a JSON array of
# "<leg>: <check>" names). Only evidence about the mod may say the mod is broken: `fail` needs the
# gate's exit 1, a summary whose structural leg passed, AND a failing `mod-*` leg. The structural
# leg involves no Claude Code at all, so its failure (the npm install during an npm outage, say) is
# never the release's doing, and a mod leg after it fails only because it had nothing to launch.
# That is an `error`, like an exit 1 with no summary, a gate that died. MOD_FAILED names what
# failed either way.
classify_mod_result() {
  local rc="$1" summary="$2/summary.json"
  MOD_FAILED="$(jq -c '[.legs[]? | select(.status != "pass") | .leg as $l
                        | (.failed // [])[] | "\($l): \(.)"]' "$summary" 2>/dev/null)" || MOD_FAILED='[]'
  [ -n "$MOD_FAILED" ] || MOD_FAILED='[]'
  if [ "$rc" = 0 ] && [ "$(jq -r '.status // ""' "$summary" 2>/dev/null)" = pass ]; then
    MOD_STATUS=pass
  elif [ "$rc" = 1 ] &&
       jq -e 'any(.legs[]?; .leg == "structural" and .status == "pass")
              and any(.legs[]?; (.leg | type) == "string" and (.leg | startswith("mod-")) and .status == "fail")' \
         "$summary" >/dev/null 2>&1; then
    MOD_STATUS=fail
  else
    MOD_STATUS=error
  fi
}

# Run the mod leg for <version> on <binary>, this Mac's build of it. Sets MOD_STATUS
# (pass | fail | error), MOD_FAILED, MOD_EXIT and MOD_DIR: the gate's records, summary and log, kept
# under the state dir so they outlive the sandbox.
run_mod_leg() { # run_mod_leg <version> <binary>
  local rc
  MOD_DIR="$STATE_DIR/mod/$1-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$MOD_DIR/records"
  log "mod leg: scripts/packed-gate.sh --from-commit ${MAIN_SHA:0:12} --claude $2"
  set +e
  run_packed_gate "$MOD_DIR/records" "$2" "$MOD_DIR/packed-gate.log"
  rc=$?
  set -e
  MOD_EXIT="$rc"
  classify_mod_result "$rc" "$MOD_DIR/records"
  log "mod leg on $(host_platform): $MOD_STATUS (exit $MOD_EXIT)"
  if [ "$MOD_STATUS" != pass ]; then
    tail -20 "$MOD_DIR/packed-gate.log" 2>/dev/null | sed 's/^/  | /' || true
  fi
}

mod_failed_checks() { printf '%s' "${MOD_FAILED:-[]}" | jq -r 'if length == 0 then "none named — see the summary" else join("; ") end'; }

# ------------------------------------------------------------------ the messages
#
# One message per verdict (plus, at most, one warning the first time a release's gate could not run),
# composed here, saved with the verdict and sent by deliver_notice. Each is about the mod on this Mac
# and nothing else.

# The Claude Code version this Mac runs: the basename of what ~/.local/bin/claude links to, when the
# link resolves to an executable regular file AND that basename is an x.y.z version (the native
# installer links it to .../versions/<version>). Anything else — no link, a dangling link, a link to
# a directory or to something not executable, a link named something else — is `unknown`, never a
# guess: a link that can launch nothing is not a version anyone is on.
installed_claude_version() {
  local link="$HOME/.local/bin/claude" target
  if [ ! -L "$link" ] || [ ! -f "$link" ] || [ ! -x "$link" ]; then printf unknown; return 0; fi
  target="$(readlink "$link" 2>/dev/null || true)"
  target="${target%/}"
  target="${target##*/}"
  if printf '%s' "$target" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+'; then printf '%s' "$target"; else printf unknown; fi
}

# Reads VERSION, MAIN_SHA.
pass_notification_text() {
  printf ":white_check_mark: clodex canary: Claude Code *%s* works with clodex's mod on this Mac (%s), tested against clodex main \`%s\`." \
    "$VERSION" "$(host_platform)" "${MAIN_SHA:0:8}"
}

# Reads VERSION, INSTALLED_VERSION, MOD_FAILED, MOD_DIR, NEXT_STEP, MAIN_SHA, MAIN_SUBJECT, RUN_LOG.
# What to do comes first: whether you are already on the release, or should not update to it. What
# failed is clodex main's mod, which is what the gate built; the release you have installed was not
# tested, and the message says so.
fail_notification_text() {
  local platform head failed sha="${MAIN_SHA:0:8}"
  platform="$(host_platform)" || return 1
  failed="$(mod_failed_checks)" || return 1
  if [ "$INSTALLED_VERSION" = "$VERSION" ]; then
    head=":rotating_light: clodex canary: *you are already on Claude Code $VERSION, and clodex's mod fails with it* on this Mac ($platform), as built from clodex main \`$sha\`. clodex loads the mod whenever it launches Claude Code, so your clodex launches may be affected too."
  elif [ "$INSTALLED_VERSION" = unknown ] || [ -z "$INSTALLED_VERSION" ]; then
    head=":rotating_light: clodex canary: *do not update Claude Code to $VERSION yet* — clodex's mod, as built from clodex main \`$sha\`, fails with it on this Mac ($platform). Which Claude Code you are on is unknown."
  else
    head=":rotating_light: clodex canary: *do not update Claude Code to $VERSION yet* — clodex's mod, as built from clodex main \`$sha\`, fails with it on this Mac ($platform). You are on $INSTALLED_VERSION."
  fi
  printf '%s\n' "$head
Failed checks: $failed
$NEXT_STEP
Found testing clodex main \`$sha\` ($MAIN_SUBJECT), not your installed clodex release. Log: \`$RUN_LOG\` · gate records: \`$MOD_DIR/records\` · gate log: \`$MOD_DIR/packed-gate.log\`"
}

# Reads VERSION, MOD_EXIT, MOD_FAILED, MOD_DIR (and MOD_UNAVAILABLE_* when this Mac's build never
# became downloadable). Sent for the first error a release gets only (settle_verdict).
error_notification_text() {
  local reported=""
  if [ "$MOD_EXIT" = unavailable ]; then
    printf ":warning: clodex canary: could not test clodex's mod with Claude Code *%s* on this Mac (%s): its build for this Mac has not been downloadable for %sh (%s). Nothing was learned about the mod. Retrying every %sh, quietly until it gets a verdict." \
      "$VERSION" "$(host_platform)" "$MOD_UNAVAILABLE_HOURS" "$MOD_UNAVAILABLE_WHY" "$CANARY_ERROR_RETRY_HOURS"
    return 0
  fi
  [ "${MOD_FAILED:-[]}" = '[]' ] || reported="; it reported: $(mod_failed_checks)"
  printf ":warning: clodex canary: could not test clodex's mod with Claude Code *%s* on this Mac (%s): packed gate exit %s%s. Nothing was learned about the mod. Retrying every %sh, quietly until it gets a verdict. Log: \`%s\`" \
    "$VERSION" "$(host_platform)" "$MOD_EXIT" "$reported" "$CANARY_ERROR_RETRY_HOURS" "$MOD_DIR/packed-gate.log"
}
