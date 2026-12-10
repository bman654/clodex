#!/usr/bin/env bash
#
# Self-test for clodex-patch-canary.sh: which release it tests, how the mod leg's result is judged,
# what it posts, the investigation it starts, and the hourly flow end to end. Drives the real
# functions against stand-ins: no download, no build, no packed gate, no Claude Code.
#
# It sources the canary from a path given at run time and sets the canary's globals for it to read,
# which shellcheck can see neither of.
# shellcheck disable=SC1090,SC2034,SC2163
set -Eeuo pipefail

# The canary next to this file, so a checkout tests its own copy rather than the installed one.
# BASH_SOURCE does not follow the ~/.local/bin symlink, so the installed self-test still tests the
# installed canary.
CANARY="${1:-$(dirname "${BASH_SOURCE[0]}")/clodex-patch-canary.sh}"
CANARY_SOURCE_ONLY=1 . "$CANARY"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

# check <name> <expected> <actual>
check() {
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s\n  want %s\n  got  %s\n' "$1" "$2" "$3"; fi
}
# held <name> <0-if-it-held>
held() {
  if [ "$2" -eq 0 ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; fi
}

# ---------------------------------------------------------------- the mod leg's helpers

vcheck() { # vcheck <name> <a> <b> <want yes|no>
  local got=no
  version_ge "$2" "$3" && got=yes
  check "$1" "$4" "$got"
}
vcheck "2.1.324 >= 2.1.324" 2.1.324 2.1.324 yes
vcheck "2.1.323 < 2.1.324" 2.1.323 2.1.324 no
vcheck "2.1.1000 > 2.1.324 numerically, not as text" 2.1.1000 2.1.324 yes
vcheck "2.23.0-rc.1 is not 2.23.0" 2.23.0-rc.1 2.23.0 no
vcheck "a garbled version is never >=" garbage 2.23.0 no

cands() { # cands <dist-tags-json> — the candidates on one line
  printf '{"dist-tags":%s}' "$1" | release_candidates | tr '\n' ' ' | sed 's/ $//'
}
check "a version only on latest is the one candidate" "2.1.337" "$(cands '{"latest":"2.1.337"}')"
check "next ahead of latest: next first, latest as backstop" "2.1.341 2.1.337" \
  "$(cands '{"stable":"2.1.332","latest":"2.1.337","next":"2.1.341"}')"
check "next equal to latest is one candidate" "2.1.341" "$(cands '{"latest":"2.1.341","next":"2.1.341"}')"
check "a stale next behind latest is skipped" "2.1.341" "$(cands '{"latest":"2.1.341","next":"2.1.330"}')"
check "CANARY_CHANNEL names the one tag to poll" "2.1.337" \
  "$(CANARY_CHANNEL=latest cands '{"latest":"2.1.337","next":"2.1.341"}')"
check "CANARY_CHANNEL can name any tag" "2.1.332" \
  "$(CANARY_CHANNEL=stable cands '{"stable":"2.1.332","latest":"2.1.337","next":"2.1.341"}')"

classify_case() { # classify_case <name> <exit> <summary-json|NONE> <want-status> <want-failed-json>
  local dir="$TMP/classify-$RANDOM"
  mkdir -p "$dir"
  [ "$3" = NONE ] || printf '%s\n' "$3" > "$dir/summary.json"
  classify_mod_result "$2" "$dir"
  check "$1" "$4 $5" "$MOD_STATUS $(printf '%s' "$MOD_FAILED" | jq -c .)"
}
FAIL_SUMMARY='{"status":"fail","legs":[{"leg":"structural","status":"pass","failed":[]},{"leg":"mod-1-ab12","status":"fail","failed":["routed tag","rollback"]}]}'
classify_case "packed gate exit 0 is a pass" 0 '{"status":"pass","legs":[]}' pass '[]'
classify_case "exit 1 with a failing summary is a fail naming its checks" 1 "$FAIL_SUMMARY" fail \
  '["mod-1-ab12: routed tag","mod-1-ab12: rollback"]'
classify_case "exit 1 with no summary is an error, not a fail" 1 NONE error '[]'
classify_case "packed gate exit 2 is an error, not a fail" 2 NONE error '[]'
classify_case "exit 2 is an error even beside a failing summary" 2 "$FAIL_SUMMARY" error \
  '["mod-1-ab12: routed tag","mod-1-ab12: rollback"]'
classify_case "a timeout is an error" 124 NONE error '[]'
# An npm outage fails the structural leg's install; the gate's mod leg then fails too, because it
# had no mod to launch (its `structural leg` check). This is the summary the gate writes for it:
# no evidence about the mod, so an error to retry, never a page.
NPM_OUTAGE_SUMMARY='{"status":"fail","legs":[{"leg":"structural","status":"fail","failed":["install"]},{"leg":"mod-1-ab12","status":"fail","failed":["structural leg"]}]}'
classify_case "an npm outage (structural install failed, so the mod leg had nothing to launch) is an error" 1 \
  "$NPM_OUTAGE_SUMMARY" error '["structural: install","mod-1-ab12: structural leg"]'
classify_case "exit 1 whose only failing leg is structural is an error, not a fail" 1 \
  '{"status":"fail","legs":[{"leg":"structural","status":"fail","failed":["install"]}]}' error '["structural: install"]'
classify_case "exit 1 with a mod leg that passed and a failing skew leg is an error" 1 \
  '{"status":"fail","legs":[{"leg":"mod-1-ab12","status":"pass","failed":[]},{"leg":"skew","status":"fail","failed":["refused"]}]}' \
  error '["skew: refused"]'
classify_case "a failing mod leg beside a failing structural leg is an error: the structural leg runs no Claude Code" 1 \
  '{"status":"fail","legs":[{"leg":"structural","status":"fail","failed":["clodex --help"]},{"leg":"mod-1-ab12","status":"fail","failed":["routed tag"]}]}' \
  error '["structural: clodex --help","mod-1-ab12: routed tag"]'
classify_case "a failing mod leg with no structural leg recorded is an error" 1 \
  '{"status":"fail","legs":[{"leg":"mod-1-ab12","status":"fail","failed":["routed tag"]}]}' error '["mod-1-ab12: routed tag"]'
classify_case "exit 0 with no summary is an error, not a pass" 0 NONE error '[]'
classify_case "exit 0 beside a failing summary is an error" 0 "$FAIL_SUMMARY" error \
  '["mod-1-ab12: routed tag","mod-1-ab12: rollback"]'

# The stuck-lock threshold: a healthy run is sync, build and one download (60 minutes at their
# ceilings), plus one gate at its ceiling and timeout(1)'s kill grace. Lower reports a slow healthy
# run stuck.
stale_min() { # stale_min [NAME=VALUE...] — the threshold a fresh source of the canary settles on
  ( unset CANARY_LOCK_STALE_MIN CANARY_MOD_TIMEOUT
    [ $# -eq 0 ] || export "$@"
    CANARY_SOURCE_ONLY=1 . "$CANARY" >/dev/null 2>&1; printf '%s' "$CANARY_LOCK_STALE_MIN" )
}
check "the stuck-lock threshold covers a run and one gate at its ceiling" 91 "$(stale_min)"
check "the stuck-lock threshold follows a longer gate ceiling" 121 "$(stale_min CANARY_MOD_TIMEOUT=3600)"
check "an explicit CANARY_LOCK_STALE_MIN still wins" 45 "$(stale_min CANARY_LOCK_STALE_MIN=45)"
check "a ceiling given with a unit, as timeout(1) takes it, is converted" "91 91 121" \
  "$(stale_min CANARY_MOD_TIMEOUT=1800s) $(stale_min CANARY_MOD_TIMEOUT=30m) $(stale_min CANARY_MOD_TIMEOUT=1h)"
bad_timeout() { # bad_timeout <value>: sourcing the canary with it stops, saying why
  local out
  out="$( ( unset CANARY_LOCK_STALE_MIN; export CANARY_MOD_TIMEOUT="$1"
            CANARY_SOURCE_ONLY=1 . "$CANARY" >/dev/null; echo reached-the-lock ) 2>&1 || true )"
  case "$out" in
    *"CANARY_MOD_TIMEOUT must be whole seconds"*) case "$out" in *reached-the-lock*) echo "did not stop" ;; *) echo stopped ;; esac ;;
    *) echo "did not stop" ;;
  esac
}
check "a ceiling neither timeout(1) nor the arithmetic reads stops the run with a reason" \
  "stopped stopped stopped" "$(bad_timeout 1.5) $(bad_timeout 30x) $(bad_timeout 1h2)"

# ---------------------------------------------------------------- the investigation prompt
#
# Rendered from a fresh source of the canary, with the evidence a failing run leaves behind.
real_prompt() {
  ( CANARY_SOURCE_ONLY=1 . "$CANARY"
    MAIN_SHA=665c9a0b5d4c MAIN_SUBJECT=fixture WORK="$TMP/modwork" REPO_DIR="$TMP/triage-repo"
    MOD_DIR="$TMP/moddir"
    investigation_prompt 2.1.346 "mod-1-ab12: routed tag" /x/run.log fix/patch-cc-2.1.346 </dev/null 2>/dev/null )
}
TRIAGE_PROMPT="$(real_prompt)"
prompt_has() { # prompt_has <label> <substring>
  case "$TRIAGE_PROMPT" in
    *"$2"*) pass=$((pass + 1)); printf 'ok   %s\n' "$1" ;;
    *) fail=$((fail + 1)); printf 'FAIL %s — prompt lacks: %s\n' "$1" "$2" ;;
  esac
}
prompt_lacks() { # prompt_lacks <label> <substring>
  case "$TRIAGE_PROMPT" in
    *"$2"*) fail=$((fail + 1)); printf 'FAIL %s — prompt still has: %s\n' "$1" "$2" ;;
    *) pass=$((pass + 1)); printf 'ok   %s\n' "$1" ;;
  esac
}
HOST_P="$(host_platform)"
prompt_has "the prompt names what failed" "Failed checks: mod-1-ab12: routed tag"
prompt_has "the prompt points at the gate's records and log" "$TMP/moddir/records"
prompt_has "the prompt points at the gate's own log" "$TMP/moddir/packed-gate.log"
prompt_has "the prompt points at the pristine binary the gate tested" "$TMP/modwork/mod/$HOST_P/claude"
prompt_has "the prompt reproduces with the gate, from a commit" \
  "scripts/packed-gate.sh --from-commit HEAD --claude $TMP/modwork/mod/$HOST_P/claude"
prompt_has "the prompt names the branch and commit of the worktree the thread starts in" \
  "already runs in a git worktree T3 Code made for it — your starting directory — on
  branch fix/patch-cc-2.1.346, at the exact origin/main commit the canary tested (665c9a0b5d4c)"
prompt_has "the prompt keeps the branch prefix the merge is looked up by" \
  "the fix/patch-cc- prefix, and once one merges it re-tests the newest Claude Code"
prompt_has "the PR's Slack message comes before the turn-ending watch" \
  "open a PR against main with \`gh pr create\`, and send the Slack message with its"
prompt_has "watching the PR is the last action of the turn" \
  "Then, as your last action, \`watch_pull_request\` and end"
prompt_has "the prompt leaves the re-test to the canary" "Do not
   run the canary yourself;"
prompt_has "the prompt forbids archiving the thread" "Never archive or settle this thread"
prompt_has "the prompt says newer releases wait on the thread" "holds off on newer Claude Code releases"
prompt_has "the prompt forbids starting the binary outside the gate" "Never run it, or any \`claude\`"
prompt_lacks "the prompt has no patch-era repro script" "repro.sh"
prompt_lacks "the prompt has no platform matrix" "MATRIX"
prompt_lacks "the prompt sends nobody to patch anchors" "anchor"
prompt_lacks "the prompt does not mention clodex patch" "clodex patch"

# ------------------------------------------------- this Mac's download, and its installed version

# A build the registry lists but whose tarball still answers 404 is "not published yet" (3), like
# one the registry does not list; any other download failure is still fatal.
fetch_case() { # fetch_case <label> <want rc=…> <listed yes|no> <http-code> <curl-exit>
  # Names of their own: the stand-ins run inside fetch_platform_binary, whose locals would shadow
  # common ones like `code`.
  local fc_listed="$3" fc_code="$4" fc_rc="$5" got
  got="$( ( WORK="$TMP/fetch-$RANDOM"; mkdir -p "$WORK"
            registry_doc() { if [ "$fc_listed" = yes ]; then printf '{"versions":{"9.9.9":{"dist":{"tarball":"https://x/t.tgz"}}}}'
                             else printf '{"versions":{}}'; fi; }
            curl() { printf '%s' "$fc_code"; return "$fc_rc"; }
            if fetch_platform_binary darwin-arm64 9.9.9 "$WORK/d" >/dev/null 2>&1; then echo rc=0; else echo "rc=$?"; fi
          ) 2>/dev/null || echo rc=died )"
  check "$1" "$2" "$got"
}
fetch_case "a build the registry does not list is not published yet" rc=3 no 000 0
fetch_case "a listed build whose tarball answers 404 is not published yet" rc=3 yes 404 22
fetch_case "a listed build whose download fails otherwise stops the run" rc=died yes 500 22
fetch_case "a download that never got an answer stops the run" rc=died yes 000 6

inst_case() { # inst_case <label> <link-target, relative to ~/.local/bin|NONE> <want> [make: exe|plain|dir|none]
  local h="$TMP/inst-$RANDOM" got
  mkdir -p "$h/.local/bin" "$h/.local/share/claude/versions"
  # The fixtures the links point at, under ~/.local/share/claude/versions as the installer lays out.
  case "${4:-exe}" in
    exe)   : > "$h/.local/share/claude/versions/2.1.341"; chmod +x "$h/.local/share/claude/versions/2.1.341"
           : > "$h/.local/share/claude/claude-current"; chmod +x "$h/.local/share/claude/claude-current" ;;
    plain) : > "$h/.local/share/claude/versions/2.1.341" ;;
    dir)   mkdir -p "$h/.local/share/claude/versions/2.1.341" ;;
    none)  : ;;
  esac
  [ "$2" = NONE ] || ln -s "$2" "$h/.local/bin/claude"
  got="$(HOME="$h" installed_claude_version)"
  check "$1" "$3" "$got"
}
inst_case "a live relative link to an executable x.y.z names that version" ../share/claude/versions/2.1.341 2.1.341
inst_case "a dangling absolute link is an unknown version" "$TMP/no-such/2.1.341" unknown none
INST_ABS="$TMP/inst-abs"; mkdir -p "$INST_ABS/.local/bin" "$INST_ABS/v"; : > "$INST_ABS/v/2.1.341"; chmod +x "$INST_ABS/v/2.1.341"
ln -s "$INST_ABS/v/2.1.341" "$INST_ABS/.local/bin/claude"
check "an absolute link to an executable x.y.z names that version" 2.1.341 "$(HOME="$INST_ABS" installed_claude_version)"
inst_case "a dangling x.y.z link is an unknown version" ../share/claude/versions/2.1.341 unknown none
inst_case "a link to an x.y.z directory is an unknown version" ../share/claude/versions/2.1.341 unknown dir
inst_case "a link to a non-executable x.y.z file is an unknown version" ../share/claude/versions/2.1.341 unknown plain
inst_case "a live link named anything else is an unknown version" ../share/claude/claude-current unknown
inst_case "no link is an unknown version" NONE unknown

# ------------------------------------------------------------ investigation thread liveness
#
# The thread-liveness rule the whole deferral depends on, driven through the real inflight_status()
# against a stand-in `t3 thread list --json`.
FAKE="$TMP/fake-t3"
LIST_ARGV="$TMP/list-argv.log"; export LIST_ARGV
cat > "$FAKE" <<'FAKEEOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$LIST_ARGV"
printf '%s\n' "$FAKE_THREADS_JSON"
FAKEEOF
chmod +x "$FAKE"
T3_BIN="$FAKE"

liveness() { # liveness <label> <expected> <threads-json>
  local label="$1" want="$2" got
  export FAKE_THREADS_JSON="$3"   # must be exported: the stand-in reads it from its environment
  got="$(inflight_status "abc123")"
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); printf 'ok   liveness %-32s -> %s\n' "$label" "$got"
  else fail=$((fail + 1)); printf 'FAIL liveness %s -> %s (want %s)\n' "$label" "$got" "$want"; fi
}

liveness "running thread"           working  '[{"threadId":"abc123","status":"running"}]'
liveness "preparing thread"         working  '[{"threadId":"abc123","status":"preparing"}]'
liveness "queued thread"            working  '[{"threadId":"abc123","status":"queued"}]'
liveness "thread waiting on answer" working  '[{"threadId":"abc123","status":"waiting"}]'
liveness "idle thread"              finished '[{"threadId":"abc123","status":"idle"}]'
liveness "completed run"            finished '[{"threadId":"abc123","status":"completed"}]'
liveness "interrupted run"          stopped  '[{"threadId":"abc123","status":"interrupted"}]'
liveness "cancelled run"            stopped  '[{"threadId":"abc123","status":"cancelled"}]'
liveness "failed run"               failed   '[{"threadId":"abc123","status":"failed"}]'
liveness "unrecognised status"      working  '[{"threadId":"abc123","status":"compacting"}]'
liveness "no status field"          working  '[{"threadId":"abc123"}]'
liveness "thread really gone"       missing  '[{"threadId":"other","status":"running"}]'
liveness "empty thread list"        missing  '[]'
# The important one: a failed/garbled query must NOT read as "the investigation ended".
liveness "query returned garbage"   unknown  'not json at all'
liveness "query returned nothing"   unknown  ''
liveness "query returned an error object" unknown '{"error":"T3 Code is not running"}'

if [ "$(inflight_status "")" = "unknown" ]; then
  pass=$((pass + 1)); printf 'ok   liveness %-32s -> unknown\n' "no thread id recorded"
else
  fail=$((fail + 1)); printf 'FAIL liveness no thread id recorded did not report unknown\n'
fi
if [ "$(paste -sd' ' "$LIST_ARGV")" = "thread list --project $CLODEX_WORKING_COPY --json" ]; then
  pass=$((pass + 1)); printf 'ok   %s\n' "thread status is asked of the clodex project, as JSON"
else
  fail=$((fail + 1)); printf 'FAIL thread status asked with: %s\n' "$(paste -sd' ' "$LIST_ARGV")"
fi
T3_BIN="$TMP/definitely-not-here"
if [ "$(inflight_status "abc123")" = "unknown" ]; then
  pass=$((pass + 1)); printf 'ok   liveness %-32s -> unknown\n' "no t3 binary"
else
  fail=$((fail + 1)); printf 'FAIL liveness no t3 binary did not report unknown\n'
fi

# ------------------------------------------------------------ the re-test after a fix merges
#
# A failed release is re-tested once a canary fix PR merges that its failing test did not include.
# The merge does not wake the investigation thread, so this lookup is the only thing that notices.
# Driven through the real merged_canary_fix_pr() with curl stood in for GitHub and a real clone
# deciding ancestry: an old fix the tested commit contains, the tested commit, and a fix that
# merged after it (as if while the gate was still running). "Failed" means a mod failure that paged.
FIX_REPO="$TMP/fix-repo"
git -C "$TMP" init -q fix-repo
git -C "$FIX_REPO" -c user.name=t -c user.email=t@t commit -q --allow-empty -m old-fix
OLD_FIX_SHA="$(git -C "$FIX_REPO" rev-parse HEAD)"
git -C "$FIX_REPO" -c user.name=t -c user.email=t@t commit -q --allow-empty -m tested
TESTED_SHA="$(git -C "$FIX_REPO" rev-parse HEAD)"
git -C "$FIX_REPO" -c user.name=t -c user.email=t@t commit -q --allow-empty -m new-fix
NEW_FIX_SHA="$(git -C "$FIX_REPO" rev-parse HEAD)"
UNFETCHED_SHA=0123456789abcdef0123456789abcdef01234567
CURL_LOG="$TMP/curl.log"
fix_case() { # fix_case <label> <expected-url-or-EMPTY> <state-json> <api-response|FAIL> [repo-url]
  local got want="$2" state_fixture="$3" api="$4"
  rm -f "$CURL_LOG"
  got="$( state_read() { printf '%s\n' "$state_fixture"; }
          curl() { printf '%s\n' "$@" > "$CURL_LOG"; [ "$api" != FAIL ] || return 22; printf '%s\n' "$api"; }
          REPO_DIR="$FIX_REPO" CANARY_REPO_URL="${5:-https://github.com/bman654/clodex.git}" \
            CANARY_BRANCH=main merged_canary_fix_pr 9.9.9 )"
  [ "$want" != EMPTY ] || want=""
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s -> "%s" (want "%s")\n' "$1" "$got" "$want"; fi
}
FAILED_ON="$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"9.9.9": {status: "fail", clodexSha: $sha,
  mod: {status: "fail", paged: true, clodexSha: $sha}}}}')"
pr() { # pr <number> <head-ref> <merged_at|null> <merge-sha>
  jq -n -c --arg n "$1" --arg ref "$2" --arg m "$3" --arg sha "$4" \
    '{html_url: "https://github.com/bman654/clodex/pull/\($n)", head: {ref: $ref}, merge_commit_sha: $sha,
      merged_at: (if $m == "null" then null else $m end)}'
}
URL() { printf 'https://github.com/bman654/clodex/pull/%s' "$1"; }
fix_case "a fix merged after the tested commit is found" "$(URL 3)" "$FAILED_ON" \
  "[$(pr 2 fix/patch-cc-9.9.8 2026-10-29T09:00:00Z "$OLD_FIX_SHA"),$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]"
if grep -qx 'state=closed' "$CURL_LOG" && grep -qx 'base=main' "$CURL_LOG" &&
   grep -qx 'https://api.github.com/repos/bman654/clodex/pulls' "$CURL_LOG"; then
  pass=$((pass + 1)); printf 'ok   %s\n' "the lookup asks for closed PRs into main"
else
  fail=$((fail + 1)); printf 'FAIL %s — curl got:\n%s\n' "the lookup asks for closed PRs into main" "$(cat "$CURL_LOG" 2>/dev/null)"
fi
fix_case "an ssh remote resolves to the same repository" "$(URL 3)" "$FAILED_ON" \
  "[$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]" "git@github.com:bman654/clodex.git"
fix_case "a fix the clone has never fetched is new" "$(URL 4)" "$FAILED_ON" \
  "[$(pr 4 fix/patch-cc-9.9.8 2026-10-30T12:00:00Z "$UNFETCHED_SHA")]"
fix_case "a fix the tested commit already contains is not new" EMPTY "$FAILED_ON" \
  "[$(pr 2 fix/patch-cc-9.9.9 2026-10-31T09:00:00Z "$OLD_FIX_SHA")]"
fix_case "the tested commit itself is not a new fix" EMPTY "$FAILED_ON" \
  "[$(pr 5 fix/patch-cc-9.9.9 2026-10-31T09:00:00Z "$TESTED_SHA")]"
fix_case "a merged PR from a non-canary branch is not a fix" EMPTY "$FAILED_ON" \
  "[$(pr 6 feature/other 2026-10-30T13:00:00Z "$NEW_FIX_SHA")]"
fix_case "a canary PR closed without merging is not a fix" EMPTY "$FAILED_ON" \
  "[$(pr 1 fix/patch-cc-9.9.9 null "$NEW_FIX_SHA")]"
fix_case "no closed PRs is not a fix"         EMPTY "$FAILED_ON" '[]'
fix_case "an unreachable GitHub is not a fix" EMPTY "$FAILED_ON" FAIL
fix_case "a GitHub error object is not a fix" EMPTY "$FAILED_ON" '{"message":"API rate limit exceeded"}'
fix_case "a passed release is not looked up"  EMPTY \
  "$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"9.9.9": {status: "pass", clodexSha: $sha,
                                                              mod: {status: "pass", clodexSha: $sha}}}}')" \
  "[$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]"
[ ! -e "$CURL_LOG" ] && r=0 || r=1
if [ "$r" -eq 0 ]; then pass=$((pass + 1)); printf 'ok   %s\n' "a passed release costs no GitHub request"
else fail=$((fail + 1)); printf 'FAIL %s\n' "a passed release costs no GitHub request"; fi
fix_case "a failure with no tested commit is not looked up" EMPTY \
  '{"versions":{"9.9.9":{"status":"fail","mod":{"status":"fail","paged":true}}}}' \
  "[$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]"
# A patch failure recorded before the canary tested only the mod was never a mod verdict: the
# release is tested for its mod anyway, so a fix PR must not be what re-opens it.
rm -f "$CURL_LOG"
fix_case "an old patch failure with no mod verdict is not looked up" EMPTY \
  "$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"9.9.9": {status: "fail", clodexSha: $sha}}}')" \
  "[$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]"
[ ! -e "$CURL_LOG" ] && r=0 || r=1
if [ "$r" -eq 0 ]; then pass=$((pass + 1)); printf 'ok   %s\n' "an old patch failure costs no GitHub request"
else fail=$((fail + 1)); printf 'FAIL %s\n' "an old patch failure costs no GitHub request"; fi
fix_case "a mod failure recorded before it could page is not looked up" EMPTY \
  "$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"9.9.9": {status: "pass", clodexSha: $sha,
                                          mod: {status: "fail", paged: false, clodexSha: $sha}}}}')" \
  "[$(pr 3 fix/patch-cc-9.9.9 2026-10-30T11:00:00Z "$NEW_FIX_SHA")]"

# ... and re-opening goes through the real state file, exactly as --retriage would.
reopen_case() { # reopen_case <label> <prev> <merged-pr-or-empty> <version-record-json> <inflight-json> <want-prev> <want-status>
  local got_prev got_status
  read -r got_prev got_status < <(
    STATE_DIR="$TMP/reopen"; STATE_FILE="$STATE_DIR/state.json"; mkdir -p "$STATE_DIR"
    jq -n -c --argjson rec "$4" --argjson inf "$5" '{versions: {"9.9.9": $rec}, inflight: $inf}' > "$STATE_FILE"
    merged_canary_fix_pr() { printf '%s' "$FIX_STUB"; }
    log() { :; }
    PREV="$2" FIX_STUB="$3"
    reopen_failed_release 9.9.9
    printf '%s %s\n' "$PREV" "$(jq -r '.versions["9.9.9"].status' "$STATE_FILE")")
  if [ "$got_prev" = "$6" ] && [ "$got_status" = "$7" ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s -> PREV=%s status=%s (want %s %s)\n' "$1" "$got_prev" "$got_status" "$6" "$7"; fi
}
FAILREC='{"status":"fail","mod":{"status":"fail","paged":true}}'
HELDREC='{"status":"fail","mod":{"status":"fail","paged":true},"investigation":"suppressed","investigationHeldBy":"9.9.8"}'
reopen_case "a merged fix re-opens the failed release for testing" fail https://x/pull/2 "$FAILREC" null retriage retriage
reopen_case "an unmerged fix leaves the failed release closed"      fail ""               "$FAILREC" null fail     fail
reopen_case "only a failed release is re-opened"                    pass https://x/pull/2 \
  '{"status":"pass","mod":{"status":"pass"}}' null pass pass
reopen_case "an old patch failure with no mod verdict is not re-opened" fail https://x/pull/2 '{"status":"fail"}' null fail fail
reopen_case "a release held back by another investigation re-opens once it is over" \
  fail "" "$HELDREC" null retriage retriage
reopen_case "a release held back by another investigation waits while it still runs" \
  fail "" "$HELDREC" '{"version":"9.9.8","threadId":"t-1"}' fail fail
reopen_case "a release held back by its own investigation does not get a second one" \
  fail "" '{"status":"fail","mod":{"status":"fail","paged":true},"investigation":"suppressed","investigationHeldBy":"9.9.9"}' \
  null fail fail

# ------------------------------------------------------------ starting the investigation
#
# The investigation must actually START, with its prompt, in a worktree made for it. Under
# `claude --bg` the variadic --add-dir once swallowed the prompt: the session sat idle and blocked
# every later investigation for 24h. A T3 thread with no prompt would instead read as finished,
# leaving the release failing with nobody on it. The prompt now goes in on stdin, and this stand-in
# records exactly what reached it. Like T3 Code, it makes the thread's worktree itself, branched from
# the commit it is given, so a commit the working copy lacks fails the start. launch_investigation
# never posts: the failure alert is the release's one message, and it carries LAUNCH_DETAIL.
ARGV_LOG="$TMP/argv.log"; STDIN_LOG="$TMP/stdin.log"; export ARGV_LOG STDIN_LOG
FAKET3="$TMP/fake-t3-start"
LOST_THREADS="$TMP/lost-threads.json"; export LOST_THREADS
FAKE_T3_WORKTREES="$TMP/t3-worktrees"; export FAKE_T3_WORKTREES
cat > "$FAKET3" <<'FAKEEOF'
#!/usr/bin/env bash
if [ "$1 $2" = "thread list" ]; then
  if [ "${FAKE_T3_MODE:-ok}" = fail ]; then exit 1; fi
  cat "$LOST_THREADS" 2>/dev/null || printf '[]\n'; exit 0
fi
[ "$1 $2" = "thread start" ] || exit 1
: > "$ARGV_LOG"
for a in "$@"; do printf '%s\n' "$a" >> "$ARGV_LOG"; done
cat > "$STDIN_LOG"
project="$3" title="" base="" branch=""
while [ $# -gt 0 ]; do
  case "$1" in --title) title="$2" ;; --worktree) base="$2" ;; --branch) branch="$2" ;; esac
  shift
done
case "${FAKE_T3_MODE:-ok}" in
  ok)   git -C "$project" worktree add --quiet -b "$branch" "$FAKE_T3_WORKTREES/$branch" "$base" ||
          { printf 'cannot create the worktree\n' >&2; exit 1; }
        printf '{"threadId":"t-123","projectId":"p-1","runId":"r-1"}\n' ;;
  noid) printf '{}\n' ;;
  fail) printf 'No running T3 Code server\n' >&2; exit 1 ;;
  refused) printf 'start refused\n' >&2; exit 1 ;;
  # T3 Code created the thread, then the reply was lost.
  lost) jq -n -c --arg t "$title" '[{threadId: "t-lost", title: $t, status: "running"}]' > "$LOST_THREADS"
        printf 'connection lost\n' >&2; exit 1 ;;
esac
FAKEEOF
chmod +x "$FAKET3"

# A working copy, and a canary clone one commit ahead of it: the commit under test is not in the
# working copy until the launch fetches it, as on a real run.
LAUNCH_ROOT="$TMP/launch"; mkdir -p "$LAUNCH_ROOT"
git -C "$LAUNCH_ROOT" init -q clodex
git -C "$LAUNCH_ROOT/clodex" -c user.name=t -c user.email=t@t commit -q --allow-empty -m base
git clone -q "$LAUNCH_ROOT/clodex" "$LAUNCH_ROOT/canary-clone"
git -C "$LAUNCH_ROOT/canary-clone" -c user.name=t -c user.email=t@t commit -q --allow-empty -m tested

MARKER="PROMPT-MUST-SURVIVE"
T3_BIN="$FAKET3"
CLODEX_WORKING_COPY="$LAUNCH_ROOT/clodex"
REPO_DIR="$LAUNCH_ROOT/canary-clone"
MAIN_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
STATE_LOG="$TMP/state-update.log"
opt_launch=1
investigation_prompt() { printf '%s\n' "$MARKER"; }
state_read()   { printf '{}\n'; }
state_update() { printf '%s\n' "$*" >> "$STATE_LOG"; }
slack()        { LAST_SLACK="$*"; return 0; }
log()          { :; }

# Each condition is folded into r with `&& r=0 || r=1`, never tested through `$?` after a bare
# `[ ]`: under set -e a failing bare test would end the self-test instead of reporting the failure.
launch_check() { # launch_check <label> <0-if-it-held>
  if [ "$2" -eq 0 ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; fi
}
argv_pair() { grep -A1 -x -- "$1" "$ARGV_LOG" 2>/dev/null | sed -n 2p; }
has_branch() { git -C "$CLODEX_WORKING_COPY" show-ref --verify --quiet "refs/heads/$1"; }

WT="$FAKE_T3_WORKTREES/fix/patch-cc-9.9.9"
# What a human last fetched in the working copy is theirs; fetching the tested commit must not move it.
git -C "$CLODEX_WORKING_COPY" fetch -q "$CLODEX_WORKING_COPY" HEAD
HUMAN_FETCH_HEAD="$(git -C "$CLODEX_WORKING_COPY" rev-parse FETCH_HEAD)"
if launch_investigation 9.9.9 "some reason" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
launch_check "a clean launch reports success" "$LAUNCH_RC"
[ "$(cat "$STDIN_LOG" 2>/dev/null)" = "$MARKER" ] && r=0 || r=1; launch_check "the prompt reaches t3 intact on stdin" "$r"
[ "$(sed -n 1,4p "$ARGV_LOG" | paste -sd' ' -)" = "thread start $CLODEX_WORKING_COPY -" ] && r=0 || r=1
launch_check "the thread is started in the clodex project, reading its prompt from stdin" "$r"
[ "$(argv_pair --worktree)" = "$MAIN_SHA" ] && r=0 || r=1
launch_check "the worktree is branched from the exact commit the canary tested" "$r"
[ "$(argv_pair --branch)" = "fix/patch-cc-9.9.9" ] && r=0 || r=1
launch_check "the worktree is on its own fix branch" "$r"
[ "$(argv_pair --provider)" = claudeAgent ] && [ "$(argv_pair --model)" = claude-opus-5-5 ] &&
  [ "$(argv_pair --option)" = effort=high ] && grep -qx -- --json "$ARGV_LOG" && r=0 || r=1
launch_check "the thread runs claude-opus-5-5 at high effort and reports as JSON" "$r"
[ "$(git -C "$WT" rev-parse HEAD 2>/dev/null)" = "$MAIN_SHA" ] && r=0 || r=1
launch_check "the tested commit reaches the working copy before the thread starts" "$r"
[ "$(git -C "$CLODEX_WORKING_COPY" rev-parse FETCH_HEAD)" = "$HUMAN_FETCH_HEAD" ] && r=0 || r=1
launch_check "fetching the tested commit leaves the working copy's FETCH_HEAD alone" "$r"
[ "$THREAD_ID" = "t-123" ] && grep -q -- '--arg i t-123' "$STATE_LOG" &&
  grep -q -- "--arg b fix/patch-cc-9.9.9" "$STATE_LOG" && r=0 || r=1
launch_check "the thread id and branch are recorded as in flight" "$r"

# The same release failing again after a re-triage finds its first investigation's branch taken.
if launch_investigation 9.9.9 "again" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
B2="$(argv_pair --branch || true)"
[ "$LAUNCH_RC" -eq 0 ] && [ "${B2#fix/patch-cc-9.9.9-}" != "$B2" ] &&
  [ "$(git -C "$FAKE_T3_WORKTREES/$B2" branch --show-current 2>/dev/null)" = "$B2" ] && r=0 || r=1
launch_check "a second investigation of one release gets a branch of its own" "$r"

# An empty prompt must be refused outright, before any branch or thread exists.
investigation_prompt() { printf '   \n'; }
LAST_SLACK=""; rm -f "$ARGV_LOG"
launch_investigation 9.9.8 "r" "$TMP/x.log" >/dev/null 2>&1 && LAUNCH_RC=0 || LAUNCH_RC=1
[ "$LAUNCH_RC" -eq 1 ] && case "$LAUNCH_DETAIL" in *EMPTY*) true ;; *) false ;; esac && [ -z "$LAST_SLACK" ] &&
  [ ! -e "$ARGV_LOG" ] && ! has_branch fix/patch-cc-9.9.8 && r=0 || r=1
launch_check "an empty prompt is refused and reported, and nothing is created" "$r"
investigation_prompt() { printf '%s\n' "$MARKER"; }

# A start that fails, or succeeds without a thread id, must not be recorded as in flight.
LAST_SLACK=""; rm -f "$STATE_LOG"; WORK="$TMP/launch-sandbox"
if FAKE_T3_MODE=fail launch_investigation 9.9.7 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
[ "$LAUNCH_RC" -eq 1 ] && [ "$LAUNCH_OUTCOME" = uncertain ] &&
  grep -q '^.uncertainLaunch = ' "$STATE_LOG" && grep -q -- "--arg s $WORK " "$STATE_LOG" &&
  ! grep -q '^.inflight = ' "$STATE_LOG" &&
  case "$LAUNCH_DETAIL" in *"t3 thread start exit 1"*"could not be asked"*) true ;; *) false ;; esac &&
  [ -z "$LAST_SLACK" ] && r=0 || r=1
launch_check "a failed start T3 Code cannot be asked about is marked uncertain, not in flight" "$r"
LAST_SLACK=""; rm -f "$STATE_LOG"
if FAKE_T3_MODE=refused launch_investigation 9.9.2 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
[ "$LAUNCH_RC" -eq 1 ] && [ ! -e "$STATE_LOG" ] && [ "$LAUNCH_OUTCOME" = "not started" ] &&
  case "$LAUNCH_DETAIL" in *"t3 thread start exit 1"*) true ;; *) false ;; esac && [ -z "$LAST_SLACK" ] && r=0 || r=1
launch_check "a failed start with no thread to show for it is reported as not started" "$r"
LAST_SLACK=""
if FAKE_T3_MODE=noid launch_investigation 9.9.6 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
[ "$LAUNCH_RC" -eq 1 ] && [ ! -e "$STATE_LOG" ] && [ "$LAUNCH_OUTCOME" = uncertain ] &&
  case "$LAUNCH_DETAIL" in *"no thread id"*) true ;; *) false ;; esac && [ -z "$LAST_SLACK" ] && r=0 || r=1
launch_check "a start with no thread id is reported and nothing is recorded" "$r"

# A start whose reply was lost, for a thread T3 Code did create, is found by its title and tracked.
rm -f "$STATE_LOG" "$LOST_THREADS"; THREAD_ID=""
if FAKE_T3_MODE=lost launch_investigation 9.9.3 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
rm -f "$LOST_THREADS"
[ "$LAUNCH_RC" -eq 0 ] && [ "$THREAD_ID" = "t-lost" ] && grep -q -- '--arg i t-lost' "$STATE_LOG" && r=0 || r=1
launch_check "a thread whose start reply was lost is found by its title and tracked" "$r"

# A tested commit that cannot be fetched (here: it is not in the canary clone) is reported, and no
# thread is started without it.
LAST_SLACK=""; rm -f "$ARGV_LOG" "$STATE_LOG"
REAL_MAIN_SHA="$MAIN_SHA"; MAIN_SHA=0123456789abcdef0123456789abcdef01234567
if launch_investigation 9.9.4 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
MAIN_SHA="$REAL_MAIN_SHA"
[ "$LAUNCH_RC" -eq 1 ] && [ ! -e "$ARGV_LOG" ] && [ ! -e "$STATE_LOG" ] &&
  case "$LAUNCH_DETAIL" in *"fetching the tested commit"*) true ;; *) false ;; esac && [ -z "$LAST_SLACK" ] && r=0 || r=1
launch_check "a tested commit that cannot be fetched is reported and no thread is started" "$r"

# An earlier launch nobody could confirm blocks the next one until T3 Code can say what happened.
PENDING='{"uncertainLaunch":{"version":"9.9.0","threadTitle":"clodex canary 9.9.0 202610300000","branch":"b"}}'
pending_case() { # pending_case <label> <fake-mode> <list-json-or-empty> <want-rc> <want-start yes|no> <state-update-pattern-or-NONE>
  local rc started=no
  rm -f "$ARGV_LOG" "$STATE_LOG"
  if [ -n "$3" ]; then printf '%s\n' "$3" > "$LOST_THREADS"; else rm -f "$LOST_THREADS"; fi
  state_read() { printf '%s\n' "$PENDING"; }
  if FAKE_T3_MODE="$2" launch_investigation "9.9.1$RANDOM" "r" "$TMP/x.log" >/dev/null 2>&1; then rc=0; else rc=1; fi
  state_read() { printf '{}\n'; }
  rm -f "$LOST_THREADS"
  [ -e "$ARGV_LOG" ] && started=yes
  [ "$rc" -eq "$4" ] && [ "$started" = "$5" ] &&
    { [ "$6" = NONE ] && [ ! -e "$STATE_LOG" ] || grep -q -- "$6" "$STATE_LOG" 2>/dev/null; } && r=0 || r=1
  launch_check "$1" "$r"
}
pending_case "an unconfirmed launch blocks the next while T3 Code still cannot be asked" fail "" 1 no NONE
pending_case "an unconfirmed launch that did start and still runs is adopted, not duplicated" ok \
  '[{"threadId":"t-was-lost","title":"clodex canary 9.9.0 202610300000","status":"running"}]' 1 no \
  '^.inflight = (.uncertainLaunch + {threadId: $i}) | del(.uncertainLaunch) --arg i t-was-lost$'
pending_case "an unconfirmed launch that is already over is cleared and the next goes ahead" ok \
  '[{"threadId":"t-was-lost","title":"clodex canary 9.9.0 202610300000","status":"completed"}]' 0 yes \
  '^del(.uncertainLaunch)$'
pending_case "an unconfirmed launch that never happened is cleared and the next goes ahead" ok '[]' 0 yes \
  '^del(.uncertainLaunch)$'

# One investigation at a time: a tracked one blocks the launch before anything is created.
state_read() { printf '{"inflight":{"version":"1.0.0","threadId":"t-0"}}\n'; }
rm -f "$ARGV_LOG"
if launch_investigation 9.9.5 "r" "$TMP/x.log" >/dev/null 2>&1; then LAUNCH_RC=0; else LAUNCH_RC=1; fi
[ "$LAUNCH_RC" -eq 1 ] && [ ! -e "$ARGV_LOG" ] && ! has_branch fix/patch-cc-9.9.5 && r=0 || r=1
launch_check "a tracked investigation blocks a second launch" "$r"
state_read() { printf '{}\n'; }


# The sweep keeps only the newest sandboxes, except any an investigation is or may be reading.
# work.0 belongs to an unconfirmed launch, work.1 to an adopted in-flight thread whose version record
# a later run replaced (it now points at work.2), and work.3 to nobody. work.4 and .5 are newest.
SWEEP="$TMP/sweep"; mkdir -p "$SWEEP/cache" "$SWEEP/state/logs"
for n in 0 1 2 3 4 5; do mkdir "$SWEEP/cache/work.$n"; touch -t "20261030000$n" "$SWEEP/cache/work.$n"; done
( CACHE_DIR="$SWEEP/cache" LOG_DIR="$SWEEP/state/logs" STATE_DIR="$SWEEP/state" CANARY_KEEP_SANDBOXES=2 CANARY_KEEP_LOGS=200
  state_read() { jq -n -c --arg m "$SWEEP/cache/work.0" --arg i "$SWEEP/cache/work.1" --arg v "$SWEEP/cache/work.2" \
    '{versions: {"9.9.7": {sandbox: $v}}, inflight: {version: "9.9.7", sandbox: $i},
      uncertainLaunch: {sandbox: $m}}'; }
  log() { :; }
  housekeeping )
[ -d "$SWEEP/cache/work.0" ] && [ -d "$SWEEP/cache/work.1" ] && [ -d "$SWEEP/cache/work.2" ] &&
  [ ! -e "$SWEEP/cache/work.3" ] && [ -d "$SWEEP/cache/work.4" ] && [ -d "$SWEEP/cache/work.5" ] && r=0 || r=1
held "the sandbox sweep keeps the in-flight and the unconfirmed investigation's evidence" "$r"

# ------------------------------------------------------------------ the hourly flow, end to end
#
# The helpers above are tested one by one, which cannot show that a real run ever reaches them.
# These cases run the script's own option parsing and main flow in a child shell, with every
# external effect replaced by a stand-in that records what reached it: the registry (REGISTRY
# <package>), this Mac's download (FETCH <platform> <version>), the clone (SYNC; the gate builds it),
# the packed gate (GATE <version> <commit>), GitHub (CURL), Slack (slack.log, one `SLACK ` line
# starting each message), and T3 Code (t3calls.log; the prompt a thread was started with is in
# prompt.txt). `docker`, a probe script and the clone's dist/cli.js are booby-trapped: anything that
# reaches them is recorded too (DOCKER, PROBE, CLODEX <args>). HOME is a scratch folder, and
# MF_INSTALLED names the Claude Code version its ~/.local/bin/claude points at.
MAINFLOW="$TMP/mainflow.sh"
cat > "$MAINFLOW" <<'MAINEOF'
#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$1" TARGET="$2"; shift 2
export CANARY_STATE_DIR="$ROOT/state" CANARY_CACHE_DIR="$ROOT/cache"
export CLODEX_WORKING_COPY="$ROOT/wc" T3_BIN="$ROOT/t3" PROBE_ROOT="$ROOT"
export HOME="$ROOT/home"
mkdir -p "$HOME/.local/bin" "$ROOT/bin"
if [ -n "${MF_INSTALLED:-}" ]; then
  mkdir -p "$ROOT/versions"; : > "$ROOT/versions/$MF_INSTALLED"; chmod +x "$ROOT/versions/$MF_INSTALLED"
  ln -sfn "$ROOT/versions/$MF_INSTALLED" "$HOME/.local/bin/claude"
fi
printf '#!/bin/sh\necho DOCKER "$@" >> "%s/calls.log"\nexit 1\n' "$ROOT" > "$ROOT/bin/docker"
chmod +x "$ROOT/bin/docker"
export PATH="$ROOT/bin:$PATH"
CANARY_SOURCE_ONLY=1 . "$TARGET"
unset CANARY_SOURCE_ONLY
REAL_CLODEX_HOME="$ROOT/no-clodex"
preflight_state() { :; }
# MF_PREFLIGHT_FAIL / MF_HOUSEKEEPING_FAIL: the release-testing checks, or housekeeping, stop the run.
preflight() { [ "${MF_PREFLIGHT_FAIL:-0}" != 1 ] || die "fixture: preflight refused"; }
acquire_lock() { :; }
housekeeping() { [ "${MF_HOUSEKEEPING_FAIL:-0}" != 1 ] || die "fixture: housekeeping failed"; }
slack() { [ "${MF_SLACK_FAIL:-0}" != 1 ] || return 1; printf 'SLACK %s\n' "$*" >> "$ROOT/slack.log"; }
# Claude Code's dist-tags: MF_VERSION on latest, MF_NEXT (if set) on next. Nothing else is published.
registry_doc() {
  printf 'REGISTRY %s\n' "$1" >> "$ROOT/calls.log"
  case "$1" in
    "$CANARY_PKG") jq -nc --arg l "$MF_VERSION" --arg n "${MF_NEXT:-}" \
                     '{"dist-tags": ({latest: $l} + (if $n != "" then {next: $n} else {} end))}' ;;
    *) return 1 ;;
  esac
}
# This Mac's download. A version in MF_UNPUBLISHED has no build yet.
fetch_platform_binary() {
  printf 'FETCH %s %s\n' "$1" "$2" >> "$ROOT/calls.log"
  case " ${MF_UNPUBLISHED:-} " in *" $2 "*) PLATFORM_UNAVAILABLE_WHY="the registry does not list it"; return 3 ;; esac
  mkdir -p "$3"; : > "$3/claude"; PLATFORM_BINARY="$3/claude"
}
# MF_MOD_RC is the gate's exit; MF_MOD_SUMMARY replaces the summary an exit 1 writes.
run_packed_gate() {
  local rc="${MF_MOD_RC:-0}"
  local fail_summary='{"status":"fail","legs":[{"leg":"structural","status":"pass","failed":[]},{"leg":"mod-1-ab12","status":"fail","failed":["routed tag"]}]}'
  printf 'GATE %s %s %s\n' "$VERSION" "$MAIN_SHA" "$2" >> "$ROOT/calls.log"
  case "$rc" in
    0) printf '{"status":"pass","legs":[]}\n' > "$1/summary.json" ;;
    1) printf '%s\n' "${MF_MOD_SUMMARY:-$fail_summary}" > "$1/summary.json" ;;
  esac
  printf 'packed-gate: fixture\n' > "$3"
  return "$rc"
}
real_state_fingerprint() { printf stable; }
sync_repo() { printf 'SYNC\n' >> "$ROOT/calls.log"; MAIN_SHA=0123456789abcdef0123456789abcdef01234567; MAIN_SUBJECT=fixture; }
resolve_node_bin_dir() { dirname "$(command -v node)"; }
# MF_NOW, when set, is the clock in epoch seconds.
now_epoch() { if [ -n "${MF_NOW:-}" ]; then printf '%s\n' "$MF_NOW"; else date +%s; fi; }
fetch_tested_commit() { :; }
curl() { printf 'CURL\n' >> "$ROOT/calls.log"; printf '%s\n' "${MF_PRS:-[]}"; }
cat > "$T3_BIN" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = thread ] || exit 1
printf '%s\n' "$2" >> "$PROBE_ROOT/t3calls.log"
case "$2" in
  list) [ "${MF_LIST_FAIL:-0}" != 1 ] || exit 1; cat "$PROBE_ROOT/threads.json" ;;
  start)
    cat > "$PROBE_ROOT/prompt.txt"
    title=""; while [ $# -gt 0 ]; do [ "$1" != --title ] || title="$2"; shift; done
    id="new-$(jq length "$PROBE_ROOT/threads.json")"
    jq --arg id "$id" --arg t "$title" '[{threadId: $id, title: $t, status: "running"}] + .' \
      "$PROBE_ROOT/threads.json" > "$PROBE_ROOT/threads.tmp"
    mv "$PROBE_ROOT/threads.tmp" "$PROBE_ROOT/threads.json"
    [ "${MF_START_LOST:-0}" != 1 ] || exit 1   # created, but the reply never arrives
    printf '{"threadId":"%s"}\n' "$id" ;;
  *) exit 1 ;;
esac
FAKE
chmod +x "$T3_BIN"
. <(sed -n '/^while \[ \$# -gt 0 \]; do/,$p' "$TARGET")
MAINEOF

mf_run() { # mf_run <name> <state-json|KEEP> <threads-json|KEEP> -- sets MF_ROOT; env MF_* configures it
  MF_ROOT="$TMP/mf-$1"; mkdir -p "$MF_ROOT/state" "$MF_ROOT/cache" "$MF_ROOT/wc"
  if [ ! -d "$MF_ROOT/cache/repo" ]; then
    cp -R "$FIX_REPO" "$MF_ROOT/cache/repo"   # for the fix-ancestry check
    mkdir -p "$MF_ROOT/cache/repo/dist" "$MF_ROOT/cache/repo/scripts"
    printf 'require("fs").appendFileSync(process.env.PROBE_ROOT + "/calls.log", "CLODEX " + process.argv.slice(2).join(" ") + "\\n");\n' \
      > "$MF_ROOT/cache/repo/dist/cli.js"
    printf 'require("fs").appendFileSync(process.env.PROBE_ROOT + "/calls.log", "PROBE\\n");\n' \
      > "$MF_ROOT/cache/repo/scripts/probe-patch-mechanism.mjs"
  fi
  [ "$2" = KEEP ] || printf '%s\n' "$2" > "$MF_ROOT/state/state.json"
  [ "$3" = KEEP ] || printf '%s\n' "$3" > "$MF_ROOT/threads.json"
  : > "$MF_ROOT/calls.log"; : > "$MF_ROOT/t3calls.log"; : > "$MF_ROOT/slack.log"; rm -f "$MF_ROOT/prompt.txt"
  MF_RC=0
  # shellcheck disable=SC2086 # MF_ARGS is a word list of canary options
  bash "$MAINFLOW" "$MF_ROOT" "$CANARY" ${MF_ARGS:-} > "$MF_ROOT/out.log" 2>&1 || MF_RC=$?
}
mf_check() { # mf_check <label> <0-if-it-held>
  if [ "$2" -eq 0 ]; then pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL %s — run log:\n%s\n' "$1" "$(tail -20 "$MF_ROOT/out.log")"; fi
}
mf_state() { jq -r "$1" "$MF_ROOT/state/state.json"; }
mf_slacks() { grep -c '^SLACK ' "$MF_ROOT/slack.log" || true; }
mf_calls() { grep -c "$1" "$MF_ROOT/calls.log" || true; }
mf_age_mod() { # mf_age_mod <version> <hours> — the recorded mod verdict is that much older
  jq --arg v "$1" --argjson e "$(( $(date +%s) - $2 * 3600 ))" '.versions[$v].mod.atEpoch = $e' \
    "$MF_ROOT/state/state.json" > "$MF_ROOT/state/s.tmp" && mv "$MF_ROOT/state/s.tmp" "$MF_ROOT/state/state.json"
}
mf_threads_done() { jq 'map(.status = "completed")' "$MF_ROOT/threads.json" > "$MF_ROOT/threads.tmp" &&
                    mv "$MF_ROOT/threads.tmp" "$MF_ROOT/threads.json"; }
NOW_EPOCH="$(date +%s)"
SHA=0123456789abcdef0123456789abcdef01234567
EMPTY_STATE='{"versions":{},"inflight":null,"deferred":{}}'

# ---- (a) a new release runs only the mod leg ----------------------------------------------------
MF_VERSION=2.1.346 mf_run new "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 1 ] && grep -qx "FETCH $HOST_P 2.1.346" "$MF_ROOT/calls.log" &&
  [ "$(mf_calls '^GATE ')" -eq 1 ] && grep -q "^GATE 2.1.346 $SHA .*/mod/$HOST_P/claude$" "$MF_ROOT/calls.log" &&
  grep -qx SYNC "$MF_ROOT/calls.log" && r=0 || r=1
mf_check "(a) a new release fetches this Mac's build once and runs the gate on it" "$r"
[ "$(mf_calls '^DOCKER')" -eq 0 ] && [ "$(mf_calls '^PROBE')" -eq 0 ] && [ "$(mf_calls '^CLODEX')" -eq 0 ] &&
  [ "$(grep '^REGISTRY ' "$MF_ROOT/calls.log" | sort -u)" = "REGISTRY @anthropic-ai/claude-code" ] && r=0 || r=1
mf_check "(a) no other platform, no Docker, no probe and no clodex patch run is touched" "$r"
[ "$(mf_state '.versions["2.1.346"].status')" = pass ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.clodexSha')" = "$SHA" ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.platform')" = "$HOST_P" ] &&
  [ -f "$(mf_state '.versions["2.1.346"].mod.summary')" ] &&
  [ "$(mf_state '.versions["2.1.346"] | has("platforms") or has("aotPlatforms") or has("notes")')" = false ] &&
  [ "$(mf_state 'has("baseline") or has("lastCompleteVersion") or has("aotNotices")')" = false ] &&
  [ -z "$(ls -d "$MF_ROOT/cache"/work.* 2>/dev/null)" ] && r=0 || r=1
mf_check "(a) the verdict is the mod's, with no patch baseline or coverage, and the sandbox goes" "$r"

# ---- (b) a pass posts exactly one short message about the mod -----------------------------------
PASS_MSG="$(sed 's/^SLACK //' "$MF_ROOT/slack.log")"
[ "$(mf_slacks)" -eq 1 ] && [ "$(wc -l < "$MF_ROOT/slack.log" | tr -d ' ')" -le 2 ] &&
  case "$PASS_MSG" in
    ":white_check_mark: clodex canary: Claude Code *2.1.346* works with clodex's mod on this Mac ($HOST_P), tested against clodex main \`01234567\`.") true ;;
    *) false ;;
  esac && r=0 || r=1
mf_check "(b) a pass posts exactly one message, about the mod on this Mac" "$r"
NO_HOST="$(printf '%s' "$PASS_MSG" | sed "s/$HOST_P//g")"
printf '%s' "$NO_HOST" | grep -qiE 'patch|aot|platform|matrix' && r=1 || r=0
mf_check "(b) the pass message says nothing about patching, AOT or platforms" "$r"
MF_VERSION=2.1.346 mf_run new KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] &&
  [ "$(mf_calls '^GATE ')" -eq 0 ] && grep -q '2.1.346 already has its mod verdict (pass)' "$MF_ROOT/out.log" && r=0 || r=1
mf_check "(b) a passed release is not tested or announced again" "$r"

# ---- (c) a failure pages and starts a mod-only investigation ------------------------------------
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_INSTALLED=2.1.341 mf_run fail "$EMPTY_STATE" '[]'
FAIL_MSG="$(sed 's/^SLACK //' "$MF_ROOT/slack.log")"
[ "$MF_RC" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] && grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.versions["2.1.346"].status')" = fail ] && [ "$(mf_state '.versions["2.1.346"].mod.paged')" = true ] &&
  [ "$(mf_state '.versions["2.1.346"].investigation')" = started ] && [ "$(mf_state '.inflight.version')" = 2.1.346 ] &&
  [ "$(mf_state '.versions["2.1.346"].sandbox')" = "$(cd "$(ls -d "$MF_ROOT/cache"/work.*)" && pwd -P)" ] &&
  [ -f "$(mf_state '.versions["2.1.346"].sandbox')/mod/$HOST_P/claude" ] && r=0 || r=1
mf_check "(c) a mod failure pages, starts an investigation and keeps the binary it failed on" "$r"
case "$FAIL_MSG" in
  ":rotating_light: clodex canary: *do not update Claude Code to 2.1.346 yet* — clodex's mod, as built from clodex main \`01234567\`, fails with it on this Mac ($HOST_P). You are on 2.1.341."*"Failed checks: mod-1-ab12: routed tag"*"A T3 Code thread was started to investigate"*"If 2.1.346 is still the newest release when that thread's fix PR merges, the canary re-tests it."*"Found testing clodex main \`01234567\` (fixture), not your installed clodex release."*"gate records: \`$MF_ROOT/state/mod/2.1.346-"*) r=0 ;;
  *) r=1 ;;
esac
mf_check "(c) the alert leads with what to do, then the failed checks and the investigation" "$r"
printf '%s' "$FAIL_MSG" | grep -qiE 'clodex patch|patching|aot|matrix|platforms' && r=1 || r=0
mf_check "(c) the alert says nothing about patching, AOT or a platform matrix" "$r"
PROMPT="$(cat "$MF_ROOT/prompt.txt" 2>/dev/null)"
case "$PROMPT" in
  *"Failed checks: mod-1-ab12: routed tag"*"scripts/packed-gate.sh --from-commit HEAD --claude"*) r=0 ;; *) r=1 ;; esac
printf '%s' "$PROMPT" | grep -qE 'repro\.sh|PATCH|anchor|matrix|clodex patch' && r=1
mf_check "(c) the investigation's prompt is about the mod alone" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_INSTALLED=2.1.346 mf_run fail-on-it "$EMPTY_STATE" '[]'
case "$(sed 's/^SLACK //' "$MF_ROOT/slack.log")" in
  ":rotating_light: clodex canary: *you are already on Claude Code 2.1.346, and clodex's mod fails with it*"*) r=0 ;; *) r=1 ;; esac
mf_check "(c) someone already on the failing release is told so first" "$r"
# Settled: the investigation finishing does not re-open it; only a merged fix does.
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run fail KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && ! grep -qx start "$MF_ROOT/t3calls.log" && r=0 || r=1
mf_check "(c) while its investigation runs, the failed release is held, not re-tested" "$r"
mf_threads_done
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run fail KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_calls '^GATE ')" -eq 0 ] &&
  grep -q 'already has its mod verdict (fail, paged)' "$MF_ROOT/out.log" && [ "$(mf_state '.inflight')" = null ] && r=0 || r=1
mf_check "(c) a paged failure is settled once its investigation is over" "$r"

# ---- (d) an error does not page, retries on the cadence, and is said once -----------------------
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_MOD_SUMMARY="$NPM_OUTAGE_SUMMARY" mf_run error "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = error ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.paged')" = false ] && ! grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.inflight')" = null ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q "^SLACK :warning: clodex canary: could not test clodex's mod with Claude Code \*2.1.346\* on this Mac ($HOST_P): packed gate exit 1; it reported: structural: install" "$MF_ROOT/slack.log" &&
  grep -q 'Retrying every 6h' "$MF_ROOT/slack.log" && r=0 || r=1
mf_check "(d) an error starts nothing and says so once, with when it retries" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=0 mf_run error KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] &&
  grep -q "2.1.346's mod leg could not run 0h ago — retrying in 6h" "$MF_ROOT/out.log" && r=0 || r=1
mf_check "(d) an error is not retried before the cadence" "$r"
mf_age_mod 2.1.346 7
MF_VERSION=2.1.346 MF_MOD_RC=2 mf_run error KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 1 ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = error ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.exit')" = 2 ] && [ ! -s "$MF_ROOT/slack.log" ] &&
  ! grep -qx start "$MF_ROOT/t3calls.log" && r=0 || r=1
mf_check "(d) after the cadence it is retried, and a second error stays quiet" "$r"
mf_age_mod 2.1.346 7
MF_VERSION=2.1.346 MF_MOD_RC=0 mf_run error KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q '^SLACK :white_check_mark: clodex canary: Claude Code \*2.1.346\* works' "$MF_ROOT/slack.log" && r=0 || r=1
mf_check "(d) a retry that passes settles the release and says so" "$r"

# ---- (e) this Mac's build not published yet -----------------------------------------------------
MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.346 mf_run unpublished "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"] // "none"')" = none ] && [ ! -s "$MF_ROOT/slack.log" ] &&
  [ "$(mf_calls '^FETCH ')" -eq 1 ] && [ "$(mf_calls '^SYNC')" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] &&
  [ "$(mf_state 'del(.unavailable)' | jq -c .)" = "$(printf '%s' "$EMPTY_STATE" | jq -c .)" ] &&
  [ "$(mf_state '.unavailable["2.1.346"].firstSeen | type')" = number ] &&
  [ -z "$(ls -d "$MF_ROOT/cache"/work.* 2>/dev/null)" ] && r=0 || r=1
mf_check "(e) an unpublished host build records no verdict, posts nothing and builds nothing" "$r"
MF_VERSION=2.1.346 mf_run unpublished KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] && [ "$(mf_slacks)" -eq 1 ] &&
  [ "$(mf_state '.unavailable["2.1.346"] // "cleared"')" = cleared ] && r=0 || r=1
mf_check "(e) the next run, once it is published, tests it and forgets it was missing" "$r"
MF_NEXT=2.1.347 MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.347 mf_run unpublished-next "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.347"] // "none"')" = none ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] && grep -q '^GATE 2.1.346 ' "$MF_ROOT/calls.log" && r=0 || r=1
mf_check "(e) an unpublished next does not hold up an untested latest" "$r"

# ---- (f) a release already holding a mod pass under an old patch status is settled -------------
# The real 2.1.345 record: `partial` (win32-arm64 never published), every other build AOT, mod pass,
# recorded long enough ago that the old partial cadence would have re-tested it.
OLD_E=$((NOW_EPOCH - 30 * 3600))
REAL_345_STATE="$(jq -n -c --argjson e "$OLD_E" '{versions: {"2.1.345": {status: "partial", at: "2026-12-10T21:46:21Z",
  atEpoch: $e, clodexSha: "a1e357c98c2a88271f65ede051064462da264a25", log: "/x/logs/20261210-152823.log",
  notes: "- @anthropic-ai/claude-code-win32-arm64 has still not published 2.1.345 129 minutes after the other platforms did, so it was not tested\n",
  platforms: {"darwin-arm64": "aot", "darwin-x64": "aot", "linux-x64": "aot", "linux-arm64": "aot",
              "linux-x64-musl": "aot", "linux-arm64-musl": "aot", "win32-x64": "aot", "win32-arm64": "error"},
  mod: {status: "pass", at: "2026-12-10T21:46:22Z", atEpoch: ($e + 1),
        clodexSha: "a1e357c98c2a88271f65ede051064462da264a25", platform: "darwin-arm64", exit: "0",
        summary: "/x/mod/2.1.345-20261210-153954/records/summary.json", dir: "/x/mod/2.1.345-20261210-153954",
        failedChecks: [], paged: false, clodexPublished: null}},
  "2.1.341": {status: "aot-unpatchable", atEpoch: $e, announced: true, mod: {status: "pass", atEpoch: $e, paged: false}}},
  baseline: {version: "2.1.338"}, lastCompleteVersion: "2.1.338",
  aotNotices: {"2.1.341": {text: "old", delivered: true}}, inflight: null, deferred: {}, pending: {}}')"
MF_NEXT=2.1.345 MF_VERSION=2.1.341 mf_run real-345 "$REAL_345_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] &&
  [ "$(mf_calls '^GATE ')" -eq 0 ] && [ "$(mf_calls '^CURL')" -eq 0 ] &&
  [ "$(mf_state '.' | jq -cS .)" = "$(printf '%s' "$REAL_345_STATE" | jq -cS .)" ] &&
  grep -q '2.1.345 already has its mod verdict (pass)' "$MF_ROOT/out.log" && r=0 || r=1
mf_check "(f) the real 2.1.345 record (partial, mod pass) is skipped silently and left as it was" "$r"
MF_VERSION=2.1.345 MF_ARGS=--status mf_run real-345-status "$REAL_345_STATE" '[]'
[ "$MF_RC" -eq 0 ] && jq -e '.versions["2.1.345"] | .status == "partial" and .platforms["win32-arm64"] == "error"
                             and .mod.status == "pass"' "$MF_ROOT/out.log" >/dev/null 2>&1 && r=0 || r=1
mf_check "(f) --status still prints an old record" "$r"
# An old record with no mod verdict yet is owed one, whatever its patch status said.
OLD_NO_MOD="$(jq -n -c '{versions: {"2.1.340": {status: "aot-unpatchable", atEpoch: 1, announced: true},
                                      "2.1.338": {status: "pass", atEpoch: 1}}, inflight: null, deferred: {}}')"
MF_NEXT=2.1.340 MF_VERSION=2.1.338 mf_run old-no-mod "$OLD_NO_MOD" '[]'
[ "$MF_RC" -eq 0 ] && grep -q '^GATE 2.1.340 ' "$MF_ROOT/calls.log" && [ "$(mf_state '.versions["2.1.340"].status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.340"].mod.status')" = pass ] && r=0 || r=1
mf_check "(f) an old aot-unpatchable record with no mod verdict is tested for its mod" "$r"
# A mod failure recorded before the mod shipped never paged: nobody was told, so it is tested again.
UNPAGED="$(jq -n -c --argjson e "$NOW_EPOCH" '{versions: {"2.1.340": {status: "pass", atEpoch: 1,
  mod: {status: "fail", atEpoch: $e, paged: false, clodexPublished: "2.22.1"}}}, inflight: null, deferred: {}}')"
MF_VERSION=2.1.340 MF_MOD_RC=1 mf_run unpaged "$UNPAGED" '[]'
[ "$MF_RC" -eq 0 ] && grep -q '^GATE 2.1.340 ' "$MF_ROOT/calls.log" && grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.versions["2.1.340"].mod.paged')" = true ] && r=0 || r=1
mf_check "(f) a mod failure that never paged is tested again, and pages now" "$r"

# ---- (g) releases older than the mod are not tested ---------------------------------------------
MF_VERSION=2.1.323 mf_run old "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] && [ "$(mf_calls '^SYNC')" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] &&
  [ "$(mf_state '.versions["2.1.323"] // "none"')" = none ] &&
  grep -q "2.1.323 predates clodex's Claude Code mod (2.1.324)" "$MF_ROOT/out.log" && r=0 || r=1
mf_check "(g) a release below 2.1.324 is skipped" "$r"
MF_VERSION=2.1.323 MF_ARGS=--force mf_run old KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] && r=0 || r=1
mf_check "(g) ... even under --force" "$r"
MF_VERSION=2.1.323 MF_ARGS="--retriage 2.1.323" mf_run old KEEP KEEP
[ "$MF_RC" -ne 0 ] && grep -q 'predates' "$MF_ROOT/out.log" && [ "$(mf_state '.versions["2.1.323"] // "none"')" = none ] &&
  r=0 || r=1
mf_check "(g) --retriage of an older release refuses rather than leaving it re-opened" "$r"
MF_VERSION=2.1.324 mf_run min "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -q '^GATE 2.1.324 ' "$MF_ROOT/calls.log" && r=0 || r=1
mf_check "(g) 2.1.324 itself is tested" "$r"

# ---- (h) a mod failure pages without asking npm about clodex ------------------------------------
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run no-lookup "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -qx start "$MF_ROOT/t3calls.log" && [ "$(mf_state '.versions["2.1.346"].mod.paged')" = true ] &&
  [ "$(grep '^REGISTRY ' "$MF_ROOT/calls.log" | grep -vc 'REGISTRY @anthropic-ai/claude-code$' || true)" -eq 0 ] &&
  [ "$(mf_state '.versions["2.1.346"].mod | has("clodexPublished")')" = false ] && r=0 || r=1
mf_check "(h) a mod failure pages without any npm lookup of clodex" "$r"

# ------------------------------------------- the re-test after a fix, and the investigation slot

FAILED_STATE="$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"2.1.346": {status: "fail", at: "2026-10-30T10:00:00Z",
  atEpoch: 1, clodexSha: $sha, mod: {status: "fail", atEpoch: 1, clodexSha: $sha, paged: true}}},
  inflight: null, deferred: {}}')"
MF_VERSION=2.1.346 MF_PRS="[$(pr 7 fix/patch-cc-2.1.346 2026-10-30T12:00:00Z "$UNFETCHED_SHA")]" \
  mf_run reopen "$FAILED_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -qx SYNC "$MF_ROOT/calls.log" && [ "$(mf_slacks)" -eq 1 ] &&
  [ "$(mf_state '.versions["2.1.346"].status')" = pass ] && r=0 || r=1
mf_check "an hourly run re-tests the failing newest release once a canary fix has merged" "$r"

MF_VERSION=2.1.346 MF_PRS="[$(pr 7 fix/patch-cc-2.1.346 2026-10-31T12:00:00Z "$OLD_FIX_SHA")]" \
  mf_run stale-fix "$FAILED_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -qx CURL "$MF_ROOT/calls.log" && ! grep -qx SYNC "$MF_ROOT/calls.log" &&
  [ "$(mf_state '.versions["2.1.346"].status')" = fail ] && r=0 || r=1
mf_check "an hourly run leaves the release failing when no fix merged since" "$r"

STUCK_STATE="$(jq -n -c --argjson e "$((NOW_EPOCH - 25 * 3600))" \
  '{versions: {"2.1.345": {status: "fail", at: "2026-10-29T10:00:00Z", atEpoch: 1, mod: {status: "fail", paged: true}}},
    deferred: {}, inflight: {version: "2.1.345", threadTitle: "old investigation", threadId: "old", startedEpoch: $e}}')"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run stuck "$STUCK_STATE" '[{"threadId":"old","status":"running"}]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.inflight.threadId')" = old ] && ! grep -qx start "$MF_ROOT/t3calls.log" &&
  grep -q 'the canary cannot stop it itself' "$MF_ROOT/slack.log" &&
  [ "$(mf_state '.versions["2.1.346"].status')" = fail ] && r=0 || r=1
mf_check "a 24h investigation stays recorded, asks to be stopped, and blocks a second one" "$r"
[ "$(mf_state '.versions["2.1.346"].investigation')" = suppressed ] &&
  [ "$(mf_state '.versions["2.1.346"].investigationHeldBy')" = 2.1.345 ] &&
  grep -q 'No investigation was started for this one' "$MF_ROOT/slack.log" &&
  grep -q 'If 2.1.346 is still a release the canary polls when that one is over, the canary re-tests it then' "$MF_ROOT/slack.log" &&
  ! grep -q 'gets an investigation of its own' "$MF_ROOT/slack.log" &&
  grep -q 'old investigation' "$MF_ROOT/slack.log" && ! grep -q 'Nobody is working' "$MF_ROOT/slack.log" &&
  [ "$(grep -c '^SLACK :rotating_light:' "$MF_ROOT/slack.log")" -eq 1 ] &&
  [ "$(mf_slacks)" -eq 2 ] && r=0 || r=1   # the alert, and the stuck-investigation warning
mf_check "the failure alert names the investigation still running, in its one message" "$r"

# Once a human acts on that warning — stopping the thread, or archiving it so `t3` no longer lists
# it — the next run releases the record and a new failure gets its own investigation.
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run stopped "$STUCK_STATE" '[{"threadId":"old","status":"interrupted"}]'
[ "$MF_RC" -eq 0 ] && grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.inflight.version')" = 2.1.346 ] && [ "$(mf_state '.inflight.threadId')" != old ] && r=0 || r=1
mf_check "a stuck investigation a human stopped makes way for the next one" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run archived "$STUCK_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.inflight.version')" = 2.1.346 ] && [ "$(mf_state '.inflight.threadId')" != old ] && r=0 || r=1
mf_check "a stuck investigation a human archived makes way for the next one" "$r"

# While an investigation works (and is young), newer releases wait, and are said to wait once.
WORKING_STATE="$(jq -n -c --argjson e "$((NOW_EPOCH - 3600))" \
  '{versions: {"2.1.345": {status: "fail", atEpoch: 1, mod: {status: "fail", paged: true}}},
    deferred: {}, inflight: {version: "2.1.345", threadTitle: "live", threadId: "live", startedEpoch: $e}}')"
MF_VERSION=2.1.346 mf_run waiting "$WORKING_STATE" '[{"threadId":"live","status":"running"}]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q 'holding off on Claude Code \*2.1.346\*' "$MF_ROOT/slack.log" &&
  [ "$(mf_state '.deferred["2.1.346"]')" = notified ] && r=0 || r=1
mf_check "a newer release waits on a working investigation, and is said to wait once" "$r"
MF_VERSION=2.1.346 mf_run waiting KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && r=0 || r=1
mf_check "... and is not said to wait again" "$r"
MF_VERSION=2.1.346 MF_NEXT=2.1.347 mf_run waiting-settled \
  "$(printf '%s' "$WORKING_STATE" | jq -c --argjson e "$NOW_EPOCH" '.versions["2.1.346"] = {status: "pass", mod: {status: "pass", atEpoch: $e}}
                                                                   | .versions["2.1.347"] = {status: "error", mod: {status: "error", atEpoch: $e}}')" \
  '[{"threadId":"live","status":"running"}]'
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && r=0 || r=1
mf_check "releases that are settled, or waiting out an error retry, are not said to be held off" "$r"

HELD_STATE="$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"2.1.346": {status: "fail", at: "2026-10-30T10:00:00Z",
  atEpoch: 1, clodexSha: $sha, mod: {status: "fail", paged: true, clodexSha: $sha},
  investigation: "suppressed", investigationHeldBy: "2.1.345"}}, inflight: null, deferred: {}}')"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run held "$HELD_STATE" '[]'
[ "$MF_RC" -eq 0 ] && grep -qx start "$MF_ROOT/t3calls.log" && [ "$(mf_state '.inflight.version')" = 2.1.346 ] &&
  [ "$(mf_state '.versions["2.1.346"].investigation')" = started ] && r=0 || r=1
mf_check "a failure held back by a stuck investigation gets its own once the slot frees" "$r"

# A launch T3 Code accepted but whose reply was lost, while T3 Code could not be asked either, must
# not let the next failing release start a second thread beside it.
MF_VERSION=2.1.345 MF_MOD_RC=1 MF_START_LOST=1 MF_LIST_FAIL=1 mf_run lost "$EMPTY_STATE" '[]'
LOST_RC="$MF_RC"
LOST_SANDBOX="$(mf_state '.uncertainLaunch.sandbox // ""')"
[ "$LOST_RC" -eq 0 ] && [ -d "$LOST_SANDBOX" ] && [ "$LOST_SANDBOX" = "$(mf_state '.versions["2.1.345"].sandbox')" ] &&
  [ "$(mf_slacks)" -eq 1 ] && grep -q 'could not confirm it' "$MF_ROOT/slack.log" && r=0 || r=1
mf_check "an unconfirmed launch's marker keeps its evidence, and the alert says so in one message" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run lost KEEP KEEP
[ "$LOST_RC" -eq 0 ] && [ "$MF_RC" -eq 0 ] &&
  [ "$(jq '[.[] | select(.status == "running")] | length' "$MF_ROOT/threads.json")" = 1 ] &&
  [ "$(mf_state '.inflight.threadId')" = new-0 ] && [ "$(mf_state '.uncertainLaunch')" = null ] &&
  [ "$(mf_state '.inflight.sandbox')" = "$LOST_SANDBOX" ] &&
  [ "$(mf_state '.versions["2.1.346"] // "untested"')" = untested ] && r=0 || r=1
mf_check "a lost launch nobody could confirm is adopted later, and newer releases wait on it" "$r"

MARKED_STATE="$(jq -n -c --arg sha "$TESTED_SHA" '{versions: {"2.1.346": {status: "fail", at: "2026-10-30T10:00:00Z",
  atEpoch: 1, clodexSha: $sha, mod: {status: "fail", paged: true, clodexSha: $sha},
  investigation: "suppressed", investigationHeldBy: "2.1.345"}},
  uncertainLaunch: {version: "2.1.345", threadTitle: "clodex canary 2.1.345 202610300000"},
  inflight: null, deferred: {}}')"
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_LIST_FAIL=1 mf_run marked "$MARKED_STATE" '[]'
[ "$MF_RC" -eq 0 ] && ! grep -qx SYNC "$MF_ROOT/calls.log" && ! grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.uncertainLaunch.version')" = 2.1.345 ] && r=0 || r=1
mf_check "a release held back by an unconfirmed launch is not re-tested while T3 Code is unreachable" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run marked KEEP KEEP
[ "$MF_RC" -eq 0 ] && grep -qx SYNC "$MF_ROOT/calls.log" && grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.uncertainLaunch')" = null ] && [ "$(mf_state '.inflight.version')" = 2.1.346 ] && r=0 || r=1
mf_check "once T3 Code answers and the launch never happened, the held release gets its own" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_LIST_FAIL=1 mf_run marked-new \
  "$(printf '%s' "$MARKED_STATE" | jq -c 'del(.versions["2.1.346"])')" '[]'
[ "$MF_RC" -eq 0 ] && ! grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_state '.versions["2.1.346"].investigationHeldBy')" = 2.1.345 ] &&
  grep -q 'still unconfirmed and T3 Code cannot be asked' "$MF_ROOT/slack.log" &&
  ! grep -q 'is still running' "$MF_ROOT/slack.log" && [ "$(mf_slacks)" -eq 1 ] && r=0 || r=1
mf_check "a failure held back by an unconfirmed launch says so, without calling it running" "$r"

# A forced re-test that passes while the release's own investigation still runs keeps that
# investigation's sandbox pointer; housekeeping would sweep it otherwise.
LIVE_STATE="$(jq -n -c --arg sha "$TESTED_SHA" --argjson e "$((NOW_EPOCH - 3600))" \
  '{versions: {"2.1.346": {status: "fail", atEpoch: 1, clodexSha: $sha, sandbox: "/live/sandbox", investigation: "started",
                           mod: {status: "fail", paged: true}}},
    deferred: {}, inflight: {version: "2.1.346", threadTitle: "live investigation", threadId: "live", startedEpoch: $e}}')"
MF_VERSION=2.1.346 MF_ARGS=--force mf_run forced-live "$LIVE_STATE" '[{"threadId":"live","status":"running"}]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.346"].sandbox')" = /live/sandbox ] && r=0 || r=1
mf_check "a forced verdict keeps a running investigation's sandbox pointer" "$r"
MF_VERSION=2.1.346 MF_ARGS=--force mf_run forced-dead "$(printf '%s' "$LIVE_STATE" | jq -c '.inflight = null')" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].sandbox // "none"')" = none ] && r=0 || r=1
mf_check "a forced verdict drops the sandbox pointer once no investigation reads it" "$r"
MF_VERSION=2.1.346 MF_ARGS="--retriage 2.1.346" mf_run retriage "$(printf '%s' "$LIVE_STATE" | jq -c '.inflight = null')" '[]'
[ "$MF_RC" -eq 0 ] && grep -q '^GATE 2.1.346 ' "$MF_ROOT/calls.log" && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] && r=0 || r=1
mf_check "--retriage re-tests a release with a mod verdict" "$r"

# ------------------------------------------------- which release: `next` first, `latest` backstop

MF_NEXT=2.1.347 MF_VERSION=2.1.346 mf_run next-ahead "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.347"].status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.346"] // "untested"')" = untested ] && r=0 || r=1
mf_check "next ahead of latest: the next release is tested first" "$r"
MF_NEXT=2.1.347 MF_VERSION=2.1.346 mf_run next-ahead KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] && r=0 || r=1
mf_check "a latest release that skipped next is tested once next is settled" "$r"
MF_NEXT=2.1.347 MF_VERSION=2.1.346 mf_run next-ahead KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ -z "$(grep -v '^REGISTRY ' "$MF_ROOT/calls.log")" ] && [ ! -s "$MF_ROOT/slack.log" ] && r=0 || r=1
mf_check "with both settled, nothing is tested" "$r"
MF_NEXT=2.1.347 MF_VERSION=2.1.346 CANARY_CHANNEL=latest mf_run channel-override "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.347"] // "untested"')" = untested ] && r=0 || r=1
mf_check "CANARY_CHANNEL=latest ignores next" "$r"
ERROR_NEXT_STATE="$(jq -n -c --argjson e "$NOW_EPOCH" '{versions: {"2.1.347": {status: "error", atEpoch: $e,
  mod: {status: "error", atEpoch: $e}}}, inflight: null, deferred: {}}')"
MF_NEXT=2.1.347 MF_VERSION=2.1.346 mf_run error-next "$ERROR_NEXT_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] &&
  [ "$(mf_state '.versions["2.1.347"].status')" = error ] && r=0 || r=1
mf_check "a next release waiting on an error retry lets latest be tested" "$r"

# ---------------------------------------------------- the error retry boundary, on a fixed clock
E0=1796000000
ERR_STATE="$(jq -n -c --argjson e "$E0" '{versions: {"2.1.346": {status: "error", atEpoch: $e,
  mod: {status: "error", atEpoch: $e, paged: false}}}, inflight: null, deferred: {}}')"
MF_NOW=$((E0 + 6 * 3600 - 1)) MF_VERSION=2.1.346 mf_run boundary "$ERR_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && [ "$(mf_calls '^FETCH ')" -eq 0 ] &&
  grep -q "2.1.346's mod leg could not run 5h ago — retrying in 1h" "$MF_ROOT/out.log" && r=0 || r=1
mf_check "an error is not retried one second before its cadence is up" "$r"
MF_NOW=$((E0 + 6 * 3600)) MF_VERSION=2.1.346 mf_run boundary KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 1 ] && [ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] && r=0 || r=1
mf_check "an error is retried exactly when its cadence is up" "$r"

# ------------------------------------------------------------- the outbox: no message is lost
# Slack down when a failure is found: the alert is saved with the verdict, owed, and sent by the next
# run — while the investigation it started is still working — without a second gate or thread.
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_SLACK_FAIL=1 mf_run outbox-fail "$EMPTY_STATE" '[]'
OWED_TEXT="$(mf_state '.notices["2.1.346"].text')"
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_calls '^GATE ')" -eq 1 ] &&
  grep -qx start "$MF_ROOT/t3calls.log" && [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] &&
  case "$OWED_TEXT" in ":rotating_light: clodex canary: *do not update Claude Code to 2.1.346 yet*"*) true ;; *) false ;; esac &&
  r=0 || r=1
mf_check "a failure alert Slack did not take is saved, owed, with the verdict" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run outbox-fail KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && ! grep -qx start "$MF_ROOT/t3calls.log" &&
  [ "$(mf_slacks)" -eq 1 ] && [ "$(sed 's/^SLACK //' "$MF_ROOT/slack.log")" = "$OWED_TEXT" ] &&
  [ "$(mf_state '.notices["2.1.346"].delivered')" = true ] && [ "$(mf_state '.inflight.version')" = 2.1.346 ] && r=0 || r=1
mf_check "the next run sends the owed alert, without a second gate or investigation" "$r"
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run outbox-fail KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && r=0 || r=1
mf_check "a delivered alert is not sent again" "$r"

MF_VERSION=2.1.346 MF_SLACK_FAIL=1 mf_run outbox-pass "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] && r=0 || r=1
mf_check "a pass message Slack did not take is owed" "$r"
MF_VERSION=2.1.346 MF_SLACK_FAIL=1 mf_run outbox-pass KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && r=0 || r=1
mf_check "it stays owed while Slack is still down, without a re-test" "$r"
MF_VERSION=2.1.346 mf_run outbox-pass KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q '^SLACK :white_check_mark: clodex canary: Claude Code \*2.1.346\* works' "$MF_ROOT/slack.log" &&
  [ "$(mf_state '.notices["2.1.346"].delivered')" = true ] && r=0 || r=1
mf_check "a later run sends the owed pass message once, without a re-test" "$r"

# --no-slack is not delivery.
MF_VERSION=2.1.346 MF_ARGS=--no-slack mf_run outbox-noslack "$EMPTY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] &&
  grep -q 'slack (suppressed, stays owed): :white_check_mark:' "$MF_ROOT/out.log" && r=0 || r=1
mf_check "--no-slack leaves the message owed" "$r"
MF_VERSION=2.1.346 MF_ARGS=--no-slack mf_run outbox-noslack KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] && r=0 || r=1
mf_check "a --no-slack run does not deliver an owed message either" "$r"
MF_VERSION=2.1.346 mf_run outbox-noslack KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] && [ "$(mf_state '.notices["2.1.346"].delivered')" = true ] && r=0 || r=1
mf_check "the next run that may post sends it" "$r"

# A release recorded before the outbox existed has nothing owed: upgrading replays nothing, and an
# undelivered notice in the retired AOT outbox stays ignored.
LEGACY_STATE="$(printf '%s' "$REAL_345_STATE" | jq -c '.aotNotices["2.1.345"] = {text: "old AOT notice", delivered: false}
  | .versions["2.1.344"] = {status: "fail", atEpoch: 1, mod: {status: "fail", paged: true}}')"
MF_NEXT=2.1.345 MF_VERSION=2.1.341 mf_run outbox-legacy "$LEGACY_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_calls '^GATE ')" -eq 0 ] &&
  [ "$(mf_state '.' | jq -cS .)" = "$(printf '%s' "$LEGACY_STATE" | jq -cS .)" ] && r=0 || r=1
mf_check "a legacy record with no outbox entry is never replayed, nor an old AOT notice" "$r"

# An unversioned install link is reported as unknown, not as a version.
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_INSTALLED=claude-current mf_run fail-unknown "$EMPTY_STATE" '[]'
grep -q 'Which Claude Code you are on is unknown' "$MF_ROOT/slack.log" && ! grep -q 'claude-current' "$MF_ROOT/slack.log" &&
  r=0 || r=1
mf_check "an install link that names no version is reported as unknown" "$r"

# ------------------------------------------------------- the outbox: the newest verdict wins
# Slack down throughout: a failure starts an investigation, the thread finishes, a fix merges and the
# re-test passes. Once Slack is back, only the pass goes out — with one clause naming the thread the
# superseded failure started, so the owner still learns it exists.
FIX_PRS="[$(pr 7 fix/patch-cc-2.1.346 2026-10-30T12:00:00Z "$UNFETCHED_SHA")]"
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_SLACK_FAIL=1 mf_run newest-wins "$EMPTY_STATE" '[]'
NW_THREAD="$(mf_state '.inflight.threadTitle')"
mf_threads_done
MF_VERSION=2.1.346 MF_MOD_RC=0 MF_SLACK_FAIL=1 MF_PRS="$FIX_PRS" mf_run newest-wins KEEP KEEP
[ "$(mf_calls '^GATE ')" -eq 1 ] && [ "$(mf_state '.versions["2.1.346"].status')" = pass ] &&
  [ "$(mf_state '.notices["2.1.346"].delivered')" = false ] && r=0 || r=1
mf_check "a re-test that passes replaces the undelivered failure alert" "$r"
MF_VERSION=2.1.346 mf_run newest-wins KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q '^SLACK :white_check_mark: clodex canary: Claude Code \*2.1.346\* works' "$MF_ROOT/slack.log" &&
  ! grep -q ':rotating_light:' "$MF_ROOT/slack.log" &&
  grep -qF "An earlier failure on this release started an investigation (thread \`$NW_THREAD\`)." "$MF_ROOT/slack.log" &&
  r=0 || r=1
mf_check "an undelivered failure then a pass delivers only the pass, naming the thread it started" "$r"
# A failure alert that WAS delivered already told the owner about its thread: the pass that later
# replaces it says nothing about it.
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run delivered-wins "$EMPTY_STATE" '[]'
mf_threads_done
MF_VERSION=2.1.346 MF_MOD_RC=0 MF_PRS="$FIX_PRS" mf_run delivered-wins KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] && grep -q '^SLACK :white_check_mark:' "$MF_ROOT/slack.log" &&
  ! grep -q 'An earlier failure' "$MF_ROOT/slack.log" && r=0 || r=1
mf_check "a pass replacing a delivered failure alert carries no investigation clause" "$r"
# An undelivered first-error warning replaced by a pass carries no such clause.
MF_VERSION=2.1.346 MF_MOD_RC=2 MF_SLACK_FAIL=1 mf_run newest-wins-error "$EMPTY_STATE" '[]'
mf_age_mod 2.1.346 7
MF_VERSION=2.1.346 MF_MOD_RC=0 MF_SLACK_FAIL=1 mf_run newest-wins-error KEEP KEEP
MF_VERSION=2.1.346 mf_run newest-wins-error KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] && grep -q '^SLACK :white_check_mark:' "$MF_ROOT/slack.log" &&
  ! grep -q ':warning:\|An earlier failure' "$MF_ROOT/slack.log" && r=0 || r=1
mf_check "an undelivered warning then a pass delivers only the pass, with no investigation clause" "$r"

# Slack down through a failure, an error on the re-test after its fix merged, and a pass on the
# retry: the thread the failure started is still named in the one message that finally goes out.
MF_VERSION=2.1.346 MF_MOD_RC=1 MF_SLACK_FAIL=1 mf_run carried "$EMPTY_STATE" '[]'
CW_THREAD="$(mf_state '.inflight.threadTitle')"
mf_threads_done
MF_VERSION=2.1.346 MF_MOD_RC=2 MF_SLACK_FAIL=1 MF_PRS="$FIX_PRS" mf_run carried KEEP KEEP
mf_age_mod 2.1.346 7
MF_VERSION=2.1.346 MF_MOD_RC=0 MF_SLACK_FAIL=1 mf_run carried KEEP KEEP
[ "$(mf_state '.versions["2.1.346"].mod.status')" = pass ] && r=0 || r=1
MF_VERSION=2.1.346 mf_run carried KEEP KEEP
[ "$r" -eq 0 ] && [ "$MF_RC" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] &&
  grep -q '^SLACK :white_check_mark:' "$MF_ROOT/slack.log" &&
  grep -qF "An earlier failure on this release started an investigation (thread \`$CW_THREAD\`)." "$MF_ROOT/slack.log" &&
  r=0 || r=1
mf_check "a thread owed through two undelivered replacements is still named in the message that goes out" "$r"

# ------------------------------------------------------- one first-error warning per release
# Warned, then a failure (paged), then — after a fix merged — the re-test errors: that stays quiet.
MF_VERSION=2.1.346 MF_MOD_RC=2 mf_run warned-once "$EMPTY_STATE" '[]'
[ "$(mf_slacks)" -eq 1 ] && grep -q '^SLACK :warning:' "$MF_ROOT/slack.log" && r=0 || r=1
mf_age_mod 2.1.346 7
MF_VERSION=2.1.346 MF_MOD_RC=1 mf_run warned-once KEEP KEEP
[ "$r" -eq 0 ] && [ "$(mf_slacks)" -eq 1 ] && grep -q '^SLACK :rotating_light:' "$MF_ROOT/slack.log" && r=0 || r=1
mf_threads_done
MF_VERSION=2.1.346 MF_MOD_RC=2 MF_PRS="$FIX_PRS" mf_run warned-once KEEP KEEP
[ "$r" -eq 0 ] && [ "$MF_RC" -eq 0 ] && [ "$(mf_calls '^GATE ')" -eq 1 ] &&
  [ "$(mf_state '.versions["2.1.346"].mod.status')" = error ] && [ ! -s "$MF_ROOT/slack.log" ] && r=0 || r=1
mf_check "a release warned about once stays quiet when it errors again after another verdict" "$r"

# ------------------------------------------- a Mac build that never becomes downloadable
E1=1796100000
NEVER_STATE="$(jq -n -c '{versions: {"2.1.346": {status: "pass", atEpoch: 1, mod: {status: "pass", atEpoch: 1}}},
  inflight: null, deferred: {}}')"
MF_NOW=$E1 MF_NEXT=2.1.347 MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.347 mf_run never "$NEVER_STATE" '[]'
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_state '.versions["2.1.347"] // "none"')" = none ] &&
  [ "$(mf_state '.unavailable["2.1.347"].firstSeen')" = "$E1" ] && r=0 || r=1
mf_check "a missing Mac build is noted when first seen, and nothing else" "$r"
MF_NOW=$((E1 + 6 * 3600 - 1)) MF_NEXT=2.1.347 MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.347 mf_run never KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && [ "$(mf_state '.versions["2.1.347"] // "none"')" = none ] &&
  [ "$(mf_state '.unavailable["2.1.347"].firstSeen')" = "$E1" ] && r=0 || r=1
mf_check "... and stays quiet until it has been missing for the error cadence" "$r"
MF_NOW=$((E1 + 6 * 3600)) MF_NEXT=2.1.347 MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.347 mf_run never KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.347"].mod.status')" = error ] &&
  [ "$(mf_state '.versions["2.1.347"].mod.exit')" = unavailable ] && [ "$(mf_calls '^GATE ')" -eq 0 ] &&
  [ "$(mf_slacks)" -eq 1 ] &&
  grep -q "^SLACK :warning: clodex canary: could not test clodex's mod with Claude Code \*2.1.347\* on this Mac ($HOST_P): its build for this Mac has not been downloadable for 6h (the registry does not list it)" "$MF_ROOT/slack.log" &&
  r=0 || r=1
mf_check "then it becomes the release's error, with one warning that the Mac build never downloaded" "$r"
MF_NOW=$((E1 + 12 * 3600)) MF_NEXT=2.1.347 MF_VERSION=2.1.346 MF_UNPUBLISHED=2.1.347 mf_run never KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ ! -s "$MF_ROOT/slack.log" ] && grep -qx 'FETCH '"$HOST_P"' 2.1.347' "$MF_ROOT/calls.log" &&
  [ "$(mf_state '.versions["2.1.347"].mod.status')" = error ] && r=0 || r=1
mf_check "its retry after the cadence finds it still missing and stays quiet" "$r"
MF_NOW=$((E1 + 18 * 3600)) MF_NEXT=2.1.347 MF_VERSION=2.1.346 mf_run never KEEP KEEP
[ "$MF_RC" -eq 0 ] && [ "$(mf_state '.versions["2.1.347"].mod.status')" = pass ] && [ "$(mf_slacks)" -eq 1 ] &&
  [ "$(mf_state '.unavailable["2.1.347"] // "cleared"')" = cleared ] && r=0 || r=1
mf_check "once it downloads, it is tested and no longer counted as missing" "$r"

# ------------------------------------------- owed messages go out before anything can stop the run
for knob in MF_PREFLIGHT_FAIL MF_HOUSEKEEPING_FAIL; do
  MF_VERSION=2.1.346 MF_ARGS=--no-slack mf_run "owed-$knob" "$EMPTY_STATE" '[]'
  OWED="$(mf_state '.notices["2.1.346"].text')"
  if [ "$knob" = MF_PREFLIGHT_FAIL ]; then MF_PREFLIGHT_FAIL=1 MF_VERSION=2.1.346 mf_run "owed-$knob" KEEP KEEP
  else MF_HOUSEKEEPING_FAIL=1 MF_VERSION=2.1.346 mf_run "owed-$knob" KEEP KEEP; fi
  [ "$MF_RC" -ne 0 ] && grep -qF "SLACK $OWED" "$MF_ROOT/slack.log" &&
    [ "$(mf_state '.notices["2.1.346"].delivered')" = true ] && r=0 || r=1
  mf_check "an owed message goes out even when ${knob#MF_} stops the run" "$r"
done

# ------------------------------------------------------------ the lock-held warnings
# A live canary run (this self-test's own pid: its command line names the canary) holding a lock
# 460 minutes old, first warned about 7 hours ago. The escalation gives the lock's own age, labels
# the time since the first warning, and makes killing it conditional.
LOCKT="$TMP/locktest"; mkdir -p "$LOCKT/lock"
LOCK_MSG="$( ( STATE_DIR="$LOCKT" LOCK_DIR="$LOCKT/lock" LOG_DIR="$LOCKT/logs"
               echo $$ > "$LOCK_DIR/pid"
               touch -t "$(date -r $(( $(date +%s) - 460 * 60 )) +%Y%m%d%H%M.%S)" "$LOCK_DIR"
               printf '%s %s\n' $(( $(date +%s) - 7 * 3600 )) $(( $(date +%s) - 7 * 3600 )) > "$STATE_DIR/.warned-stuck-lock"
               slack() { printf '%s' "$1"; }
               log() { :; }
               acquire_lock ) 2>/dev/null || true )"
case "$LOCK_MSG" in
  *"a run has now held its lock for 46"[0-9]" minutes"*"The first warning about it went out 7h ago"*"If \`ps -p $$\` shows it stuck and its run log"*) r=0 ;;
  *) r=1 ;;
esac
held "the lock escalation gives the lock's age, the time since the first warning, and a conditional kill" "$r"
case "$LOCK_MSG" in *"almost certainly"*|*"held its lock for 7h"*) r=1 ;; *) r=0 ;; esac
held "the lock escalation does not pass the warning's age off as the lock's, or presume a hang" "$r"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
