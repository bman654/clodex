#!/usr/bin/env bash
# scripts/packed-gate/self-test.sh — the packed gate's own mutation fixtures (`packed-gate.sh
# --self-test`). Each fixture hands the gate's real functions an input that must fail (a crash, a
# stale log, a parse error, a half-copied folder, a repeated version) and checks that it does, next
# to the healthy input that must pass. No Claude Code, no network: fixtures are small sh scripts.
#
# Exit status: 0 when every fixture behaved, 1 otherwise.

set -uo pipefail

ASSETS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$ASSETS/lib.sh"
# shellcheck source=legs.sh
. "$ASSETS/legs.sh"

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/clodex-packed-gate-self-test.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
trap 'EXITING=1; kill_all_groups; rm -rf "$SCRATCH"' EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

OUT="$SCRATCH/out" SHIM_DIR="$SCRATCH/shim" LAUNCH_TIMEOUT=30
TARBALL_SHA=self-test TARBALL_NAME=self-test.tgz PKG_VERSION=9.9.9
NODE_DIR="$(dirname "$(command -v node)")"
BUILD_PATH="$NODE_DIR:/usr/bin:/bin"
BIN="$SCRATCH/bin"
mkdir -p "$OUT" "$BIN"
shim_setup "$ASSETS"

PASSED=0 FAILED=0
pass() { PASSED=$((PASSED + 1)); echo "  ok   $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  FAIL $1"; }
# holds NAME COMMAND...: COMMAND must succeed.        refuses NAME COMMAND...: it must fail.
holds() { local n=$1; shift; if "$@" 2>/dev/null; then pass "$n"; else fail "$n (expected success)"; fi; }
# A missing command (126, 127) is a broken fixture, never a refusal.
refuses() {
  local n=$1 s; shift
  "$@" 2>/dev/null; s=$?
  case $s in 0) fail "$n (expected failure)" ;; 126|127) fail "$n (fixture could not run: $s)" ;; *) pass "$n" ;; esac
}
# stops NAME COMMAND...: COMMAND, in a subshell, must stop the gate (exit 2, as `die` does).
stops() { local n=$1 s; shift; ( "$@" ) > /dev/null 2>&1; s=$?; if [ $s = 2 ]; then pass "$n"; else fail "$n (exit $s, want 2)"; fi; }

fixture() { # NAME BODY: an executable sh script in $SCRATCH/fx, its path printed
  mkdir -p "$SCRATCH/fx"
  printf '#!/bin/sh\n%s\n' "$2" > "$SCRATCH/fx/$1"
  chmod +x "$SCRATCH/fx/$1"
  echo "$SCRATCH/fx/$1"
}

# ── A failed leg cannot vanish behind a passing one with the same version ─────────────────────

echo 'legs keyed by a unique id, never by version'
a="$(leg_id_for mod 1 /x/2.1.340/claude)"
b="$(leg_id_for mod 2 /y/2.1.340/claude)"
c="$(leg_id_for mod 2 /x/2.1.340/claude)"
holds 'two binaries get two ids' test "$a" != "$b"
holds 'the same binary twice gets two ids' test "$a" != "$c"
stops 'a repeated leg id stops the gate' bash -c ". '$ASSETS/lib.sh'; OUT='$OUT' SCRATCH='$SCRATCH'; leg_begin dup; leg_begin dup"

summary_of() { # FIRST_STATUS SECOND_STATUS: a fresh run of two legs; the summary's exit status
  (
    OUT="$SCRATCH/out-$1-$2"; mkdir -p "$OUT"; LEG_RECORDS=(); LEG_IDS=()
    leg_begin "$(leg_id_for mod 1 /x/claude)"; record probe "$1" 'first binary'; leg_end '{"claude":{"version":"2.1.340"}}'
    leg_begin "$(leg_id_for mod 2 /y/claude)"; record probe "$2" 'second binary'; leg_end '{"claude":{"version":"2.1.340"}}'
    write_summary '{}' && [ "$(jq '.legs | length' "$OUT/summary.json")" = 2 ]
  ) 2>/dev/null
}
refuses 'fail then pass, same version: the summary fails' summary_of fail pass
refuses 'pass then fail, same version: the summary fails' summary_of pass fail
holds 'pass and pass: the summary passes' summary_of pass pass
refuses 'a leg begun without a record fails the summary' bash -c ". '$ASSETS/lib.sh'; OUT='$SCRATCH/out-begun' SCRATCH='$SCRATCH' TARBALL_SHA=x TARBALL_NAME=x PKG_VERSION=x
  mkdir -p \"\$OUT\"; leg_begin one; record a pass ok; leg_end; leg_begin two; write_summary '{}'" 2>/dev/null

# mod_leg itself, on two stand-in binaries that report the same version: two records, each with it.
same_version="$(fixture claude-a 'echo "2.1.340 (Claude Code)"')"
mkdir -p "$SCRATCH/fx/b" && cp "$same_version" "$SCRATCH/fx/b/claude-a"
mod_legs_of_one_version() {
  (
    OUT="$SCRATCH/out-mod"; mkdir -p "$OUT"; LEG_RECORDS=(); LEG_IDS=(); MOD_ID=''
    mod_leg 1 "$same_version"; mod_leg 2 "$SCRATCH/fx/b/claude-a"
    write_summary '{}'
    [ "$(jq '[.legs[] | select(.claude == "2.1.340 (Claude Code)")] | length' "$OUT/summary.json")" = 2 ]
  ) > /dev/null 2>&1
}
holds 'mod_leg writes one record per binary, not per version' mod_legs_of_one_version

# ── Windows: the cmd.exe launch shape and the path-list separator ─────────────────────────────

echo 'the env-only shape and the platform separator'
shipped="$SCRATCH/mod-shipped"
mkdir -p "$shipped/.claude-plugin" "$shipped/hooks"
echo '{"name":"clodex-abcdef012345"}' > "$shipped/.claude-plugin/plugin.json"
echo "const OWN_ID = 'abcdef012345';" > "$shipped/hooks/register.ts"
echo '{}' > "$shipped/hooks/hooks.json"
echo 'export const tag = 1;' > "$shipped/hooks/tag.ts"
echo '# env' > "$shipped/env.sh"
copy="$SCRATCH/mod-copy"
cp -R "$shipped" "$copy"
win_record() { # ARGV_JSON DIRS -> a stand-in record path
  jq -n --argjson argv "$1" --arg dirs "$2" '{argv: $argv, env: {CLODEX_MOD_ID: "abcdef012345", CLAUDE_CODE_PLUGIN_DIRS: $dirs}}' \
    > "$SCRATCH/win.json"
  echo "$SCRATCH/win.json"
}
win_injects() { # ARGV_JSON DIRS
  ( PATH_LIST_SEP=';'; launcher_injects "$(win_record "$1" "$2")" 'C:\gate\claude-mod\abcdef012345' abcdef012345 env-only "$shipped" "$copy" )
}
holds 'a single Windows folder, env-only' win_injects '["-p","gate"]' 'C:\gate\claude-mod\abcdef012345'
holds 'a Windows folder after another one' win_injects '["-p","gate"]' 'D:\other;C:\gate\claude-mod\abcdef012345'
refuses 'a cmd.exe launch carrying --plugin-dir' win_injects '["--plugin-dir","C:\\gate\\claude-mod\\abcdef012345","-p","gate"]' 'C:\gate\claude-mod\abcdef012345'

# ── The materialised folder is the shipped build, every file, byte for byte ───────────────────

echo 'the materialised copy matches the shipped plugin folder exactly'
holds 'an identical copy' same_tree "$shipped" "$copy"
partial="$SCRATCH/mod-partial"
mkdir -p "$partial/.claude-plugin" "$partial/hooks"
cp "$shipped/.claude-plugin/plugin.json" "$partial/.claude-plugin/" && cp "$shipped/hooks/register.ts" "$partial/hooks/"
refuses 'only plugin.json and register.ts' same_tree "$shipped" "$partial"
unix_record="$SCRATCH/unix.json"
jq -n --arg f "$partial" '{argv: ["--plugin-dir", $f, "-p", "gate"], env: {CLODEX_MOD_ID: "abcdef012345", CLAUDE_CODE_PLUGIN_DIRS: $f}}' > "$unix_record"
refuses 'launcher_injects on that partial copy' launcher_injects "$unix_record" "$partial" abcdef012345 argument "$shipped" "$partial"
extra="$SCRATCH/mod-extra"; cp -R "$shipped" "$extra"; echo x > "$extra/hooks/stray.ts"
refuses 'an extra file' same_tree "$shipped" "$extra"
changed="$SCRATCH/mod-changed"; cp -R "$shipped" "$changed"; echo '# env ' > "$changed/env.sh"
refuses 'one file changed by a byte' same_tree "$shipped" "$changed"
linked="$SCRATCH/mod-linked"; cp -R "$shipped" "$linked"; rm "$linked/env.sh"; ln -s "$shipped/env.sh" "$linked/env.sh"
holds '(the symlinked file has the shipped bytes)' cmp -s "$shipped/env.sh" "$linked/env.sh"
refuses 'a symlink to the shipped bytes, not a file' same_tree "$shipped" "$linked"
ln -s "$copy" "$SCRATCH/mod-root-link"
holds '(the linked folder holds the shipped files)' same_tree "$shipped" "$copy"
refuses 'the folder itself a symlink to a copy' same_tree "$shipped" "$SCRATCH/mod-root-link"
refuses '... named with a trailing slash' same_tree "$shipped" "$SCRATCH/mod-root-link/"
refuses '... or with // or /. after it' same_tree "$shipped" "$SCRATCH/mod-root-link//"
refuses '... /.' same_tree "$shipped" "$SCRATCH/mod-root-link/./"

# ── A crash never passes on its output ────────────────────────────────────────────────────────

echo 'exit status and exact output'
printf '\nclodex v9.9.9\nBridge Claude Code.\n\nUsage:\n  clodex claude\n' > "$SCRATCH/help-ok"
printf 'clodex: fatal: cannot find module clodex\n' > "$SCRATCH/help-crash"
holds 'clodex --help: banner, usage, exit 0' help_printed "$SCRATCH/help-ok" 0 9.9.9
refuses 'clodex --help: the right text, exit 1' help_printed "$SCRATCH/help-ok" 1 9.9.9
refuses 'clodex --help: an error naming clodex, exit 0' help_printed "$SCRATCH/help-crash" 0 9.9.9
refuses 'clodex --help: another version' help_printed "$SCRATCH/help-ok" 0 9.9.8
# As on Windows, where picocolors colours output that is not a terminal, with CRLF line ends.
printf '\r\n\033[1mclodex\033[22m v9.9.9\r\nBridge Claude Code\r\n\r\n\033[1mUsage:\033[22m\r\n  clodex claude\r\n' > "$SCRATCH/help-colour"
holds 'clodex --help: coloured, CRLF (Windows)' help_printed "$SCRATCH/help-colour" 0 9.9.9
refuses '... another version, coloured' help_printed "$SCRATCH/help-colour" 0 9.9.8
quiet_holder="$SCRATCH/quiet-holder"
run_bounded 1 sleep 10 2> "$quiet_holder.err"
holds "a stopped group's holder leaves nothing in COMMAND's stderr" test ! -s "$quiet_holder.err"

home="$SCRATCH/home4"
new_home "$home"
reply='{"type":"user","message":{"content":[{"type":"tool_result","content":"AGENT_REPLY model=stub-sol"}]}}
{"type":"result","subtype":"success","is_error":false}'
crash7="$(fixture crash7 "cat <<'J'
$reply
J
exit 7")"
clean="$(fixture clean "cat <<'J'
$reply
J
exit 0")"
launch "$home" crash "$BIN" -- "$crash7"
launch "$home" clean "$BIN" -- "$clean"
holds 'the reply is in the crashed launch output' grep -qx 'AGENT_REPLY model=stub-sol' <(tool_results "$home/crash.jsonl")
refuses 'a launch that printed the reply and exited 7' launch_succeeded "$home" crash
holds 'its .exit is read: 7' exited "$home" crash 7
holds 'the same output, exit 0' launch_succeeded "$home" clean
refuses 'a launch with no status file' exited "$home" never-ran 0

# ── Keychain isolation fails closed ───────────────────────────────────────────────────────────

echo 'the keychain shim, proven per launch'
stops 'shim assets missing stops the gate' bash -c ". '$ASSETS/lib.sh'; SHIM_DIR='$SCRATCH/shim-none'; shim_setup '$SCRATCH/no-assets'"
holds 'every shimmed tool resolves to the shim' shim_verify "$home" "$BIN"
broken="$SCRATCH/shim-broken"
mkdir -p "$broken" && cp "$SHIM_DIR/open" "$SHIM_DIR/xdg-open" "$broken/"
refuses '`security` missing from the shim folder' bash -c ". '$ASSETS/lib.sh'; SHIM_DIR='$broken' NODE_DIR='$NODE_DIR'; shim_verify '$home' '$BIN'"
ran="$SCRATCH/ran-without-shim"
probe="$(fixture probe ": > '$ran'")"
stops 'a launch without the shim in front stops the gate' bash -c ". '$ASSETS/lib.sh'; SHIM_DIR='$broken' NODE_DIR='$NODE_DIR' SCRATCH='$SCRATCH' LAUNCH_TIMEOUT=5
  launch '$home' unshimmed '$BIN' -- '$probe'"
refuses '... and never started the command' test -e "$ran"
shim_required_in_use() { ( SHIM_REQUIRED=1; shim_in_use "$@" ); }  # as on macOS, on every host
keychain="$(fixture keychain 'security find-generic-password -s "Claude Code" > /dev/null; exit 0')"
quiet="$(fixture quiet 'exit 0')"
launch "$home" first "$BIN" -- "$keychain"
launch "$home" second "$BIN" -- "$quiet"
holds 'the launch that called `security` counts' shim_required_in_use "$home" first
refuses 'a later launch that called nothing, after one that did' shim_required_in_use "$home" second
# A Claude Code (or launcher) that fails before it reads credentials never calls the shim either. No
# further launch may start, but that is the release's failure, not the gate's: exit 1, a summary.
early="$(fixture early 'exit 1')"
launch "$home" early "$BIN" -- "$early"
bash -c ". '$ASSETS/lib.sh'; . '$ASSETS/legs.sh'
  SHIM_REQUIRED=1 SCRATCH='$SCRATCH' OUT='$SCRATCH/early-out' TARBALL_SHA=x TARBALL_NAME=x.tgz PKG_VERSION=9.9.9
  SOURCE_JSON='{}'; mkdir -p \"\$OUT\"
  leg_begin mod-1-early; LEG_EXTRA='{\"claude\": {\"version\": \"9.9.9 (Claude Code)\"}}'
  after_launch '$home' early 'clodex claude'; echo after > '$SCRATCH/early.after'" > /dev/null 2>&1
s=$?
holds 'a launch that never reached the shim ends the run failed (exit 1), not as a setup error' test "$s" = 1
holds '... and nothing after it ran' test ! -e "$SCRATCH/early.after"
holds '... with a failing summary: that leg, its Claude Code, the launch and the shim' jq -e '.status == "fail"
  and (.legs | length) == 1 and .legs[0].leg == "mod-1-early" and .legs[0].claude == "9.9.9 (Claude Code)"
  and (.legs[0].failed | index("clodex claude: exited 0 with a result")) != null
  and (.legs[0].failed | index("clodex claude: keychain shim in use")) != null' "$SCRATCH/early-out/summary.json"

# ── Nothing outlives its launch ───────────────────────────────────────────────────────────────

echo 'process groups'
leaver="$(fixture leaver "sleep 25 & echo \$! > '$SCRATCH/leaver.pid'; exit 0")"
# Deadlines short enough that, were the groups not killed, the sleeps would outlive every watchdog.
run_bounded 2 "$leaver" > /dev/null 2>&1
holds 'run_bounded stops what its command left running' sh -c "sleep 0.3; ! kill -0 \$(cat '$SCRATCH/leaver.pid') 2>/dev/null"
hang="$(fixture hang "sleep 60 & echo \$! > '$SCRATCH/hang.pid'; sleep 25")"
run_bounded 1 "$hang" > /dev/null 2>&1
holds 'run_bounded times out with 124' test $? = 124
holds '... and stops the whole group' sh -c "sleep 0.3; ! kill -0 \$(cat '$SCRATCH/hang.pid') 2>/dev/null"
spawn_group sh -c "sleep 25 & echo \$! > '$SCRATCH/group.pid'; sleep 25" > /dev/null 2>&1
sleep 0.3
kill_all_groups
holds 'kill_all_groups stops a spawned tree' sh -c "sleep 0.3; ! kill -0 \$(cat '$SCRATCH/group.pid') 2>/dev/null"
now_ms() { node -p 'Date.now()'; }
t0="$(now_ms)"; run_bounded 1 sleep 10 > /dev/null 2>&1; s=$?; t1="$(now_ms)"
holds 'run_bounded 1 sleep 10: status 124' test "$s" = 124
holds "... within 3 s (took $((t1 - t0)) ms)" test $((t1 - t0)) -lt 3000
holds 'run_bounded returns the status of a command that ends in time' bash -c ". '$ASSETS/lib.sh'; SCRATCH='$SCRATCH'; run_bounded 5 sh -c 'exit 3'; test \$? = 3"
holds '... and on a dash-like `sh` too: the deadline is never left to `sh`' bash -c ". '$ASSETS/lib.sh'; SCRATCH='$SCRATCH'
  mkdir -p '$SCRATCH/nosh'; printf '#!/bin/bash\nexit 99\n' > '$SCRATCH/nosh/sh'; chmod +x '$SCRATCH/nosh/sh'
  PATH='$SCRATCH/nosh':\$PATH; run_bounded 1 sleep 10; test \$? = 124"
holds 'groups run_bounded reaped are unregistered' test "${#GROUP_PIDS[@]}" = 0
holds '... and on a bash with no BASHPID (3.2) behind a broken `sh`: the owner is still found' bash -c ". '$ASSETS/lib.sh'
  SCRATCH='$SCRATCH'; unset BASHPID; PATH='$SCRATCH/nosh':\$PATH; run_bounded 1 sleep 10; test \$? = 124"
spawn_group sleep 25 > /dev/null 2>&1
held=$SPAWNED_PID
# Once the holder has started COMMAND (it writes COMMAND's pid then). A TERM before that ends a holder
# that has started nothing, and kill_group, finding it gone, sends no KILL.
_group_index "$held"
for _ in $(seq 1 50); do [ -s "${GROUP_FILES[$GROUP_INDEX]}.cmd" ] && break; sleep 0.1; done
kill -TERM -- "-$held" 2>/dev/null
sleep 0.5
holds 'the TERM to a group ends its command' group_status "$held"
holds '... and the holder outlives it, so the group id is still the gate'"'"'s until the KILL' group_owned "$held"
kill_group "$held"
holds '... which kill_group sends' bash -c "! kill -0 $held 2>/dev/null"
holds 'on_signal while a group is half-registered defers the exit' bash -c ". '$ASSETS/lib.sh'; SPAWNING=1; on_signal 143; test \"\$PENDING_SIGNAL\" = 143"
# A signal that arrived between starting the holder and registering it: spawn_group exits only once
# the group is registered, so the EXIT trap (which first notes what is registered) stops it.
bash -c ". '$ASSETS/lib.sh'; SCRATCH='$SCRATCH'
  trap 'echo \${GROUP_PIDS[*]+\"\${GROUP_PIDS[*]}\"} > \"$SCRATCH/deferred.holders\"; kill_all_groups' EXIT
  trap 'on_signal 143' TERM
  PENDING_SIGNAL=143; spawn_group sleep 25 > /dev/null 2>&1; echo after > '$SCRATCH/deferred.after'; exit 0" \
  > /dev/null 2>&1   # an orphaned holder would otherwise keep this script's output open
s=$?
holds 'a signal pending at registration exits with its status' test "$s" = 143
holds '... before anything after spawn_group runs' test ! -e "$SCRATCH/deferred.after"
deferred="$(cat "$SCRATCH/deferred.holders" 2>/dev/null)"
holds '... with the group registered for cleanup' test -n "$deferred"
holds '... which stopped it' bash -c "sleep 0.3; ! kill -0 ${deferred:-0} 2>/dev/null"
# Were that broken, the orphaned holder (a fork of that bash, its command line the same) leads a group
# of its own: stop it so the failure does not outlive the run.
for p in $(pgrep -f "$SCRATCH/deferred.after" 2>/dev/null); do kill -KILL -- "-$p" 2>/dev/null; done
# A second TERM while the EXIT trap is stopping groups (here one whose command ignores TERM, so the
# stop takes its full second) must not end that cleanup half done.
bash -c ". '$ASSETS/lib.sh'; SCRATCH='$SCRATCH'
  trap 'EXITING=1; touch \"$SCRATCH/twice.cleaning\"; kill_all_groups' EXIT
  trap 'on_signal 143' TERM
  spawn_group bash -c 'trap \"\" TERM; exec sleep 6' > /dev/null 2>&1; echo \$SPAWNED_PID > '$SCRATCH/twice.holder'
  while :; do sleep 0.1; done" > /dev/null 2>&1 &
twice=$!
for _ in $(seq 1 50); do [ -s "$SCRATCH/twice.holder" ] && break; sleep 0.1; done
sleep 0.3
kill -TERM "$twice" 2>/dev/null
for _ in $(seq 1 50); do [ -e "$SCRATCH/twice.cleaning" ] && break; sleep 0.05; done
kill -TERM "$twice" 2>/dev/null
wait "$twice"
s=$?
twice_holder="$(cat "$SCRATCH/twice.holder" 2>/dev/null)"
holds 'a TERM to the gate exits 143' test "$s" = 143
holds '... and a second TERM during its cleanup still leaves the group stopped' bash -c "sleep 0.3; ! kill -0 ${twice_holder:-0} 2>/dev/null"
if [ -n "$twice_holder" ]; then   # were that broken: stop the orphan, if it is still the group's leader
  read -r _ pg < <(proc_parent_group "$twice_holder")
  [ "${pg:-}" = "$twice_holder" ] && kill -KILL -- "-$twice_holder" 2>/dev/null
fi

echo 'cleanup signals only groups the gate still owns'
spawn_group sh -c 'exit 3' > /dev/null 2>&1
crashed=$SPAWNED_PID
sleep 0.5
refuses 'stop_group on a command that already exited' stop_group "$crashed"
holds '... with its status' test "$STOPPED_STATUS" = 3
holds '... and the group is unregistered' bash -c "! printf '%s\n' ${GROUP_PIDS[*]+"${GROUP_PIDS[*]}"} | grep -qx '$crashed'"
spawn_group sleep 25 > /dev/null 2>&1
holds 'stop_group on a running command' stop_group "$SPAWNED_PID"
# A process group the gate did not start (its leader a child of init, as a reused id would be),
# registered as though it were a stale entry for a group the gate once spawned.
victim="$(bash -c 'set -m; sleep 30 < /dev/null > /dev/null 2>&1 & echo $!')"
sleep 0.2
holds '(the stranger leads its own group)' bash -c "read -r pp pg < <(. '$ASSETS/lib.sh'; proc_parent_group $victim); test \"\$pg\" = $victim"
owner="$(exec /bin/sh -c 'printf %s "$PPID"')"
GROUP_PIDS+=("$victim") GROUP_OWNERS+=("$owner") GROUP_FILES+=("$SCRATCH/.groups/stale")
refuses 'a stale id now leading a stranger group is not owned' group_owned "$victim"
kill_all_groups
holds 'kill_all_groups leaves that stranger group alone' kill -0 "$victim"
kill -KILL -- "-$victim" 2>/dev/null

# ── A parser failure is never "absent" ────────────────────────────────────────────────────────

echo 'jq and grep errors fail'
stub_req() { # DIR N JSON
  mkdir -p "$1"; printf '%s' "$3" > "$1/req-$2.json"
}
agent_tool='{"kind":"main","body":{"tools":[{"function":{"name":"Agent","description":"Launch an agent"}}]}}'
marked='{"kind":"main","body":{"tools":[{"function":{"name":"Agent","description":"x clodex-mod/1 y"}}]}}'
stub_req "$SCRATCH/s-clean" 001 "$agent_tool"
stub_req "$SCRATCH/s-marked" 001 "$marked"
stub_req "$SCRATCH/s-broken" 001 "$agent_tool"; stub_req "$SCRATCH/s-broken" 002 '{"kind": "main", "body": '
stub_req "$SCRATCH/s-notool" 001 '{"kind":"main","body":{"tools":[]}}'
# Parseable records the first predicate accepts, on which the marker predicate itself errors: jq
# cannot check a number for containment (status 5), which is neither "marker" nor "absent".
stub_req "$SCRATCH/s-badtype" 001 '{"kind":"main","body":{"tools":[{"function":{"name":"Agent","description":"Launch an agent"}},{"function":{"name":"Other","description":42}}]}}'
holds 'Agent offered, no marker' marker_absent "$SCRATCH/s-clean"
refuses 'the marker present' marker_absent "$SCRATCH/s-marked"
refuses 'an unparseable stub record' marker_absent "$SCRATCH/s-broken"
refuses 'no request offered the Agent tool' marker_absent "$SCRATCH/s-notool"
readable() { stub_records "$1" > /dev/null; }
holds '(those records are readable)' readable "$SCRATCH/s-badtype"
refuses 'the marker predicate failing in jq' marker_absent "$SCRATCH/s-badtype"
refuses 'no stub records at all' marker_absent "$SCRATCH/s-none"
mkdir -p "$SCRATCH/mod-clean" && echo ok > "$SCRATCH/mod-clean/f"
holds 'no placeholder in a clean folder' no_match '__CLODEX_MOD_ID__' "$SCRATCH/mod-clean"
refuses 'no placeholder check on a missing folder' no_match '__CLODEX_MOD_ID__' "$SCRATCH/mod-missing"

# ── npm runs with nothing of the caller's ─────────────────────────────────────────────────────

echo 'npm in its own environment, no install scripts'
pkg="$SCRATCH/leak-probe"
mkdir -p "$pkg"
# Its postinstall, if it ever ran, would leave the HOME it saw at a fixed path.
jq -n '{name: "pg-leak-probe", version: "1.0.0", scripts: {postinstall: "node probe.js"}}' > "$pkg/package.json"
printf 'require("node:fs").writeFileSync(%s, String(process.env.HOME));\n' "$(jq -n --arg p "$SCRATCH/postinstall-ran" '$p')" > "$pkg/probe.js"
env_seen="$(PG_SECRET=ghp_should_not_leak with_build_env "$SCRATCH/build-env" node -e 'console.log(JSON.stringify({home: process.env.HOME, secret: process.env.PG_SECRET ?? null, cwd: process.cwd()}))')"
holds 'a planted secret does not reach npm' test "$(jq -r .secret <<< "$env_seen")" = null
holds 'HOME is a scratch folder' test "$(jq -r .home <<< "$env_seen")" = "$(native "$SCRATCH/build-env/home")"
holds 'the working directory is a scratch folder' test "$(jq -r .cwd <<< "$env_seen")" = "$SCRATCH/build-env/work"
( cd "$pkg" && npm pack --ignore-scripts --pack-destination "$SCRATCH" > /dev/null 2>&1 )
npm_install_prefix "$SCRATCH/leak-prefix" "$(native "$SCRATCH/pg-leak-probe-1.0.0.tgz")" "$SCRATCH/leak.log"
holds 'the probe package installed' test -f "$SCRATCH/leak-prefix/lib/node_modules/pg-leak-probe/package.json" -o -f "$SCRATCH/leak-prefix/node_modules/pg-leak-probe/package.json"
refuses 'its postinstall did not run' test -e "$SCRATCH/postinstall-ran"
holds 'install_scripts names it' bash -c ". '$ASSETS/lib.sh'; install_scripts '$SCRATCH/leak-prefix' | grep -q 'pg-leak-probe/package.json: postinstall$'"

echo 'every install script in the installed tree, bundled and nested included'
# A package bundling dependencies named `test` and `fixtures` (names a path filter once skipped),
# the second with nested dependencies of its own; installed for real, with --ignore-scripts.
bundler="$SCRATCH/bundler"
mk_pkg() { # DIR NAME JQ_EXTRA
  mkdir -p "$1"; jq -n --arg n "$2" "{name: \$n, version: \"1.0.0\"} + ($3)" > "$1/package.json"
}
mk_pkg "$bundler" pg-bundler '{dependencies: {test: "1.0.0", fixtures: "1.0.0"}, bundleDependencies: ["test", "fixtures"], scripts: {prepare: "exit 0"}}'
mk_pkg "$bundler/node_modules/test" test '{scripts: {postinstall: "exit 0"}}'
mk_pkg "$bundler/node_modules/fixtures" fixtures '{dependencies: {deep: "1.0.0", gyp: "1.0.0", git: "github:someone/git#v1"}, scripts: {prepare: "exit 0"}}'
mk_pkg "$bundler/node_modules/git" git '{scripts: {prepare: "exit 0"}}'
mk_pkg "$bundler/node_modules/deep" deep '{scripts: {preinstall: "exit 0", install: "exit 0"}}'
mk_pkg "$bundler/node_modules/gyp" gyp '{}'
echo '{}' > "$bundler/node_modules/gyp/binding.gyp"
( cd "$bundler" && npm pack --ignore-scripts --pack-destination "$SCRATCH" > /dev/null 2>&1 )
npm_install_prefix "$SCRATCH/bundle-prefix" "$(native "$SCRATCH/pg-bundler-1.0.0.tgz")" "$SCRATCH/bundle.log"
bundled_pkg="$SCRATCH/bundle-prefix/lib/node_modules/pg-bundler"
[ -d "$bundled_pkg" ] || bundled_pkg="$SCRATCH/bundle-prefix/node_modules/pg-bundler"
holds '(the bundled `test` dependency installed)' test -f "$bundled_pkg/node_modules/test/package.json"
found="$(install_scripts "$bundled_pkg" | LC_ALL=C sort)"
want="$(printf '%s\n' 'node_modules/deep/package.json: install, preinstall' \
  'node_modules/fixtures/package.json: dependency git from github:someone/git#v1, not the registry' \
  'node_modules/gyp/binding.gyp' 'node_modules/test/package.json: postinstall' | LC_ALL=C sort)"
holds 'install_scripts on that install: every one; a prepare only where npm runs it' test "$found" = "$want"
[ "$found" = "$want" ] || echo "    got: $(echo "$found" | tr '\n' ';')"
# Deeper than npm would hoist, and manifests no name-based rule would match.
tree="$SCRATCH/script-tree"
mk_pkg "$tree" root '{}'
mk_pkg "$tree/node_modules/a/node_modules/b/node_modules/test/fixtures/x" x '{scripts: {postinstall: "exit 0"}}'
mkdir -p "$tree/lib/test"; jq -n '{scripts: {install: "exit 0"}}' > "$tree/lib/test/package.json"
mk_pkg "$tree/node_modules/specs" specs '{dependencies: {a: "^1.2.3", b: ">=1 <2", c: "latest", d: "npm:@scope/d@1", e: "file:../e",
  f: "git+https://example.com/f.git", j: ".fixture", k: "fixture.tgz", l: "~/l", m: "/abs/m"},
  optionalDependencies: {g: "https://example.com/g.tgz"}, peerDependencies: {h: "link:../h"}, devDependencies: {i: "file:../i"}}'
mkdir -p "$tree/node_modules/broken"; printf '{"name": ' > "$tree/node_modules/broken/package.json"
mkdir -p "$tree/src/fixtures"; echo '{}' > "$tree/src/fixtures/binding.gyp"
found="$(install_scripts "$tree" | LC_ALL=C sort)"
want="$(printf '%s\n' 'lib/test/package.json: install' 'node_modules/a/node_modules/b/node_modules/test/fixtures/x/package.json: postinstall' \
  'node_modules/broken/package.json: unreadable' 'src/fixtures/binding.gyp' \
  'node_modules/specs/package.json: dependency e from file:../e, not the registry' \
  'node_modules/specs/package.json: dependency f from git+https://example.com/f.git, not the registry' \
  'node_modules/specs/package.json: dependency g from https://example.com/g.tgz, not the registry' \
  'node_modules/specs/package.json: dependency h from link:../h, not the registry' \
  'node_modules/specs/package.json: dependency j from .fixture, not the registry' \
  'node_modules/specs/package.json: dependency k from fixture.tgz, not the registry' \
  'node_modules/specs/package.json: dependency l from ~/l, not the registry' \
  'node_modules/specs/package.json: dependency m from /abs/m, not the registry' | LC_ALL=C sort)"
holds 'a nameless manifest, test/ and fixtures/ folders, an unreadable manifest, a nested binding.gyp, non-registry specs, paths and tarballs' test "$found" = "$want"
[ "$found" = "$want" ] || echo "    got: $(echo "$found" | tr '\n' ';')"
clean_tree="$SCRATCH/clean-tree"
mk_pkg "$clean_tree" clean '{scripts: {prepare: "husky", build: "tsup"}}'
mk_pkg "$clean_tree/node_modules/dep" dep '{scripts: {test: "vitest", prepare: "tsc"}, dependencies: {x: "^1", y: "npm:y@2", z: "~1.0.2", w: "1.x || >=2.5.0"}}'
holds 'a tree with no install script reports nothing (a registry package'"'"'s prepare included)' test -z "$(install_scripts "$clean_tree")"

echo "self-test: $PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
