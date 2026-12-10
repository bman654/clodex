# shellcheck shell=bash
# scripts/packed-gate/lib.sh — the functions scripts/packed-gate.sh runs, sourced by it and by
# scripts/packed-gate/self-test.sh, which pins the gate's own failure modes with mutation fixtures.
#
# Sourcing defines functions and a few platform constants; it starts nothing. Callers set SCRATCH,
# OUT and SHIM_DIR before using the records, environments or launches.

case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) WINDOWS=1 ;; *) WINDOWS=0 ;; esac
# A path as a native (non-MSYS) program must see it.
native() { if [ "$WINDOWS" = 1 ]; then cygpath -w "$1"; else printf '%s' "$1"; fi; }
# A native jq.exe writes CRLF line endings unless told not to.
if [ "$WINDOWS" = 1 ]; then jq() { command jq -b "$@"; }; fi
# The separator of CLAUDE_CODE_PLUGIN_DIRS: the launchers join it with Node's path.delimiter.
PATH_LIST_SEP="$(node -p 'require("node:path").delimiter')"
# Claude Code reads credentials through `security` only on macOS; there the shim must be called.
if [ "$(uname -s)" = Darwin ]; then SHIM_REQUIRED=1; else SHIM_REQUIRED=0; fi

die() { echo "packed-gate: $*" >&2; exit 2; }
log() { echo "packed-gate: $*" >&2; }

# ── Process groups ───────────────────────────────────────────────────────────────────────────────
# Every process the gate starts in the background runs in a process group of its own, led by a bash
# holder that stays alive until the gate stops the group: after COMMAND exits, the holder writes its
# status to a file and waits, and it outlives the TERM the gate sends its group, so only the KILL
# that follows stops it. So a registered group id is always a live process the gate started (a
# child of the shell that spawned it, leading its own group), never a reaped id the system may have
# given to someone else, from registration until that KILL. kill_group checks exactly that before
# each signal, and unregisters the group once it has reaped the holder; kill_all_groups (from the
# gate's EXIT trap) stops the rest. All of it is bash: no `sh -c` (dash's `kill` rejects
# `kill -TERM -- -PGID`).

GROUP_PIDS=()    # holder pids, one per live group
GROUP_OWNERS=()  # the pid of the shell that spawned each, same index
GROUP_FILES=()   # where each holder writes its COMMAND's exit status, same index

# on_signal STATUS: the gate's INT and TERM traps. Exits with STATUS (the EXIT trap then stops every
# group), except between spawn_group starting a holder and registering it: there the exit waits
# until the group is registered, so cleanup cannot miss it. Once the EXIT trap has begun (it sets
# EXITING=1 first) a further signal is ignored: exiting again would end that cleanup half done.
SPAWNING=0 PENDING_SIGNAL='' EXITING=0
on_signal() {
  if [ "$EXITING" = 1 ]; then return 0; fi
  if [ "$SPAWNING" = 1 ]; then PENDING_SIGNAL=$1; else exit "$1"; fi
}

# _group_holder STATUS_FILE COMMAND...: run COMMAND in this (new) group, write its status, and wait
# to be stopped. Started by spawn_group only.
_group_holder() {
  local file=$1 cmd status
  shift
  # A trap, not an ignore: COMMAND starts with TERM at its default, the holder survives it.
  trap : TERM
  set +m
  # An explicit stdin: without job control bash would give a background command /dev/null.
  "$@" 0<&0 &
  cmd=$!
  echo "$cmd" > "$file.cmd"
  # A trapped TERM ends `wait` early (status 143) while COMMAND may still be there: wait again.
  while wait "$cmd"; status=$?; [ "$status" -gt 128 ] && kill -0 "$cmd" 2>/dev/null; do :; done
  echo "$status" > "$file.tmp" && mv "$file.tmp" "$file"
  # COMMAND's stderr file is the holder's too: keep bash's "Terminated  sleep 3600", printed when the
  # group is stopped, out of it.
  exec 2>/dev/null
  while :; do sleep 3600; done
}

# spawn_group COMMAND...: start COMMAND in the background in a new process group. Sets SPAWNED_PID
# (the group's id). Redirections on the call apply to COMMAND.
spawn_group() {
  local owner file
  # This shell's own pid, a subshell's included (bash 3.2 has no BASHPID; `sh` only echoes $PPID).
  # /bin/sh by path: a PATH that puts another `sh` first must not change the answer.
  if [ -n "${BASHPID:-}" ]; then owner=$BASHPID; else owner="$(exec /bin/sh -c 'printf %s "$PPID"')"; fi
  case $owner in ''|*[!0-9]*) die "cannot tell this shell's pid (got '$owner')" ;; esac
  mkdir -p "${SCRATCH:?}/.groups"
  file="$(mktemp "$SCRATCH/.groups/status.XXXXXX")" && rm -f "$file"
  SPAWNING=1
  set -m
  _group_holder "$file" "$@" &
  SPAWNED_PID=$!
  set +m
  GROUP_PIDS+=("$SPAWNED_PID") GROUP_OWNERS+=("$owner") GROUP_FILES+=("$file")
  SPAWNING=0
  if [ -n "$PENDING_SIGNAL" ]; then exit "$PENDING_SIGNAL"; fi
}

# _group_index PID: sets GROUP_INDEX to PID's slot in the table; fails when it is not registered.
_group_index() {
  local i
  for i in "${!GROUP_PIDS[@]}"; do
    [ "${GROUP_PIDS[$i]}" = "$1" ] && { GROUP_INDEX=$i; return 0; }
  done
  return 1
}

_group_unregister() { # INDEX
  rm -f "${GROUP_FILES[$1]}" "${GROUP_FILES[$1]}.cmd"
  unset "GROUP_PIDS[$1]" "GROUP_OWNERS[$1]" "GROUP_FILES[$1]"
}

# proc_parent_group PID: "PPID PGID" of PID while it exists (zombie included); nothing once it is gone.
proc_parent_group() {
  local stat
  if [ -r "/proc/$1/ppid" ] && [ -r "/proc/$1/pgid" ]; then   # MSYS / Cygwin
    printf '%s %s\n' "$(cat "/proc/$1/ppid" 2>/dev/null)" "$(cat "/proc/$1/pgid" 2>/dev/null)"
  elif [ -r "/proc/$1/stat" ]; then                              # Linux: "pid (comm) S ppid pgrp …"
    stat="$(cat "/proc/$1/stat" 2>/dev/null)" || return 0
    stat=${stat##*) }
    # shellcheck disable=SC2086
    set -- $stat
    printf '%s %s\n' "$2" "$3"
  else
    ps -o ppid= -o pgid= -p "$1" 2>/dev/null
  fi
}

# group_owned PID: PID is a registered group whose holder is still the gate's: alive, a child of the
# shell that spawned it, and the leader of its own group.
group_owned() {
  local pid=$1 ppid pgid
  _group_index "$pid" || return 1
  read -r ppid pgid < <(proc_parent_group "$pid")
  [ "${ppid:-}" = "${GROUP_OWNERS[$GROUP_INDEX]}" ] && [ "${pgid:-}" = "$pid" ]
}

# _kill_native_tree PID (Windows): Windows programs COMMAND started are in no MSYS process group, so
# `kill` cannot reach their children: end COMMAND's Windows process tree, while COMMAND is still the
# holder's unreaped child (so its id is still COMMAND's). The holder is not in that tree.
_kill_native_tree() {
  local file=${GROUP_FILES[$GROUP_INDEX]} cmd ppid _
  [ -r "/proc/$1/winpid" ] || return 0
  # The holder records COMMAND's pid right after starting it: allow it that moment.
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$file.cmd" ] && break; sleep 0.05; done
  cmd="$(cat "$file.cmd" 2>/dev/null)" || return 0
  read -r ppid _ < <(proc_parent_group "$cmd")
  [ "${ppid:-}" = "$1" ] && [ -r "/proc/$cmd/winpid" ] || return 0
  taskkill //T //F //PID "$(cat "/proc/$cmd/winpid")" > /dev/null 2>&1
}

# kill_group PID: TERM every process in PID's group (on Windows first ending COMMAND's process tree),
# give COMMAND a second to exit, KILL what is left with the holder, reap the holder and unregister
# the group. Signals nothing unless group_owned PID right before each signal.
kill_group() {
  local pid=$1 _
  _group_index "$pid" || return 0
  if group_owned "$pid"; then
    if [ "$WINDOWS" = 1 ]; then _kill_native_tree "$pid"; fi
    kill -TERM -- "-$pid" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do group_status "$pid" && break; sleep 0.1; done
    # The holder outlived the TERM, so unless something else killed it the id is still its group.
    group_owned "$pid" && kill -KILL -- "-$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  fi
  _group_index "$pid" && _group_unregister "$GROUP_INDEX"
  return 0
}

kill_all_groups() {
  local pid
  for pid in "${GROUP_PIDS[@]+"${GROUP_PIDS[@]}"}"; do kill_group "$pid"; done
  GROUP_PIDS=() GROUP_OWNERS=() GROUP_FILES=()
}

# group_status PID: sets GROUP_STATUS to the exit status of PID's COMMAND; fails while it runs (or
# when PID is not a registered group).
group_status() {
  _group_index "$1" || return 1
  [ -s "${GROUP_FILES[$GROUP_INDEX]}" ] || return 1
  GROUP_STATUS="$(cat "${GROUP_FILES[$GROUP_INDEX]}")"
}

# alive PID: the COMMAND of a group the gate started has not exited yet.
alive() { ! group_status "$1" && group_owned "$1"; }

# stop_group PID: stop a group the gate started. Returns 1 when its COMMAND had already exited (a
# crash, for a server or stub that should run until stopped), with its exit status in STOPPED_STATUS.
stop_group() {
  local pid=$1
  STOPPED_STATUS=''
  if group_status "$pid"; then
    STOPPED_STATUS=$GROUP_STATUS
    kill_group "$pid"
    return 1
  fi
  kill_group "$pid"
  return 0
}

# run_bounded SECONDS COMMAND...: COMMAND in its own process group, its exit status returned. After
# SECONDS (to within a second) the whole group is killed and the status is 124. Whatever COMMAND left
# running is killed when it ends.
run_bounded() {
  local seconds=$1 started=$SECONDS status
  shift
  spawn_group "$@"
  local pid=$SPAWNED_PID
  while ! group_status "$pid"; do
    if ! group_owned "$pid"; then kill_group "$pid"; return 125; fi   # the holder itself died
    if [ $((SECONDS - started)) -gt "$seconds" ]; then kill_group "$pid"; return 124; fi
    sleep 0.1
  done
  status=$GROUP_STATUS
  kill_group "$pid"
  return "$status"
}

# ── Records ──────────────────────────────────────────────────────────────────────────────────────
# One JSON record per leg in $OUT, keyed by a leg id that is unique within the run; a second leg
# with an id already used is a bug in the gate, and stops it.

LEG='' LEG_FILE='' LEG_STARTED=''
LEG_EXTRA=''   # the current leg's identity fields for its record, once known (see end_run_early)
LEG_RECORDS=()
LEG_IDS=()

# leg_id_for KIND INDEX SUBJECT: KIND-INDEX-<8 hex of SUBJECT>, e.g. mod-2-1a2b3c4d for the second
# --claude. Never a reported version: two binaries can report the same one.
leg_id_for() {
  printf '%s-%s-%s' "$1" "$2" \
    "$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 8))' "$3")"
}

leg_begin() {
  local id=$1 seen
  for seen in "${LEG_IDS[@]+"${LEG_IDS[@]}"}"; do
    [ "$seen" != "$id" ] || die "leg id $id used twice in one run"
  done
  [ ! -e "$OUT/$id.json" ] || die "$OUT/$id.json already exists: give --out an empty folder"
  LEG_IDS+=("$id")
  LEG=$id
  LEG_EXTRA=''
  LEG_FILE="$SCRATCH/legs/$LEG.jsonl"
  mkdir -p "$SCRATCH/legs"
  : > "$LEG_FILE"
  LEG_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "leg $LEG"
}

# record NAME pass|fail DETAIL
record() {
  jq -nc --arg name "$1" --arg status "$2" --arg detail "$3" \
    '{name: $name, status: $status, detail: $detail}' >> "$LEG_FILE"
  if [ "$2" = pass ]; then log "  ok   $1"; else log "  FAIL $1 — $3"; fi
}

# check NAME DETAIL -- COMMAND...: record whether COMMAND succeeds, and return its status.
check() {
  local name=$1 detail=$2
  shift 3
  if "$@"; then record "$name" pass "$detail"; else record "$name" fail "$detail"; return 1; fi
}

# leg_end [EXTRA_JSON]: write $OUT/<leg>.json with the tarball's identity and every assertion.
leg_end() {
  local extra=${1:-'{}'}
  jq -s --arg leg "$LEG" --arg sha "$TARBALL_SHA" --arg tarball "$TARBALL_NAME" --arg version "$PKG_VERSION" \
    --arg started "$LEG_STARTED" --arg finished "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson extra "$extra" \
    '{leg: $leg, tarball: $tarball, tarballSha256: $sha, clodexVersion: $version,
      startedAt: $started, finishedAt: $finished,
      status: (if length > 0 and all(.status == "pass") then "pass" else "fail" end),
      assertions: .} + $extra' "$LEG_FILE" > "$OUT/$LEG.json" || die "cannot write $OUT/$LEG.json"
  LEG_RECORDS+=("$OUT/$LEG.json")
  log "leg $LEG: $(jq -r .status "$OUT/$LEG.json")"
}

# write_summary SOURCE_JSON: $OUT/summary.json. Passes only when every leg begun wrote a record and
# every record passed. Returns the summary's verdict.
write_summary() {
  [ ${#LEG_RECORDS[@]} -gt 0 ] || die 'no leg ran'
  jq -s --arg sha "$TARBALL_SHA" --arg tarball "$TARBALL_NAME" --argjson source "$1" --argjson begun "${#LEG_IDS[@]}" \
    '{tarball: $tarball, tarballSha256: $sha, source: $source,
      status: (if length == $begun and all(.status == "pass") then "pass" else "fail" end),
      legs: map({leg, claude: (.claude.version // null), status,
                 failed: [.assertions[] | select(.status != "pass") | .name]})}' \
    "${LEG_RECORDS[@]}" > "$SCRATCH/summary.json" && mv "$SCRATCH/summary.json" "$OUT/summary.json" \
    || die 'cannot write the summary'
  log "records in $OUT"
  jq -r '.legs[] | "  \(.leg)\(if .claude then " (" + .claude + ")" else "" end): \(.status)\(if (.failed | length) > 0 then " (" + (.failed | join(", ")) + ")" else "" end)"' \
    "$OUT/summary.json" >&2
  [ "$(jq -r .status "$OUT/summary.json")" = pass ]
}

# ── Environments ─────────────────────────────────────────────────────────────────────────────────

# The Windows variables a native program needs to start, and nothing else.
windows_base_env() {
  local name
  for name in SYSTEMROOT SystemRoot WINDIR COMSPEC PATHEXT SYSTEMDRIVE PROGRAMFILES ProgramW6432 NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE; do
    [ -n "${!name:-}" ] && echo "$name=${!name}"
  done
}

# scratch_env HOME_DIR PATH_FRONT: NAME=VALUE lines for `env -i`. Nothing inherited but what the
# platform needs to start a program.
scratch_env() {
  local home=$1 front=$2
  # Windows keeps its PATH: Claude Code needs Git Bash, and node needs the system folders.
  if [ "$WINDOWS" = 1 ]; then echo "PATH=$SHIM_DIR:$front:$PATH"; else echo "PATH=$SHIM_DIR:$front:$NODE_DIR:/usr/bin:/bin"; fi
  echo "HOME=$(native "$home/home")"
  echo "CLODEX_HOME=$(native "$home/clodex")"
  echo "CLAUDE_CONFIG_DIR=$(native "$home/home/.claude")"
  echo "TMPDIR=$(native "$home/tmp")"
  echo "TERM=dumb"
  # Loopback only: anything that is not a local stub or gateway fails fast.
  echo "HTTPS_PROXY=http://127.0.0.1:9"
  echo "HTTP_PROXY=http://127.0.0.1:9"
  echo "ALL_PROXY=http://127.0.0.1:9"
  echo "NO_PROXY=127.0.0.1,localhost"
  echo "DISABLE_AUTOUPDATER=1"
  echo "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
  if [ "$WINDOWS" = 1 ]; then
    echo "USERPROFILE=$(native "$home/home")"
    echo "APPDATA=$(native "$home/home/AppData/Roaming")"
    echo "LOCALAPPDATA=$(native "$home/home/AppData/Local")"
    echo "TEMP=$(native "$home/tmp")"
    echo "TMP=$(native "$home/tmp")"
    windows_base_env
  fi
}

# in_home HOME_DIR PATH_FRONT [NAME=VALUE...] -- COMMAND...: run COMMAND in that scratch environment.
in_home() {
  local home=$1 front=$2 line
  shift 2
  local vars=()
  while IFS= read -r line; do vars+=("$line"); done < <(scratch_env "$home" "$front")
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  shift
  env -i "${vars[@]}" "$@"
}

# in_dir DIR COMMAND...: COMMAND with DIR as its working directory (run in a subshell or group).
in_dir() { cd "$1" || return 1; shift; "$@"; }

new_home() { # DIR
  mkdir -p "$1/home/.claude" "$1/home/AppData/Roaming" "$1/home/AppData/Local" "$1/clodex" "$1/work" "$1/tmp"
}

# with_build_env ROOT COMMAND...: COMMAND (npm, pnpm) in ROOT/work with an environment made only of
# a PATH, a scratch HOME under ROOT, a scratch npm cache and an empty npm user config. Lifecycle
# scripts, had any run, would see none of the caller's environment or home. Extra NAME=VALUE pairs
# for the environment go in BUILD_ENV_EXTRA.
BUILD_ENV_EXTRA=()
with_build_env() {
  local root=$1
  shift
  mkdir -p "$root/home" "$root/npm-cache" "$root/work" "$root/tmp" || return 1
  : > "$root/home/.npmrc"
  local vars=(
    "HOME=$(native "$root/home")"
    "TMPDIR=$(native "$root/tmp")"
    "npm_config_cache=$(native "$root/npm-cache")"
    "npm_config_userconfig=$(native "$root/home/.npmrc")"
    "npm_config_update_notifier=false"
    "npm_config_fund=false"
    "npm_config_audit=false"
  )
  if [ "$WINDOWS" = 1 ]; then
    vars+=("PATH=$PATH" "USERPROFILE=$(native "$root/home")" "APPDATA=$(native "$root/home/AppData/Roaming")"
           "LOCALAPPDATA=$(native "$root/home/AppData/Local")" "TEMP=$(native "$root/tmp")" "TMP=$(native "$root/tmp")")
    while IFS= read -r line; do vars+=("$line"); done < <(windows_base_env)
  else
    vars+=("PATH=$BUILD_PATH")
  fi
  ( cd "$root/work" && env -i "${vars[@]}" "${BUILD_ENV_EXTRA[@]+"${BUILD_ENV_EXTRA[@]}"}" "$@" )
}

# npm_install_prefix PREFIX SPEC LOG: a global install into a scratch prefix, in a build environment
# of its own and with no lifecycle scripts. Safe because nothing in clodex's tree needs one: the
# structural leg's `no install scripts` check fails the day that changes.
npm_install_prefix() {
  with_build_env "$1.npm" npm install --global --ignore-scripts --prefix "$(native "$1")" "$2" > "$3" 2>&1
}

# install_scripts PACKAGE_DIR: every reason npm could run code when a user installs that tree, one
# line each, paths relative to PACKAGE_DIR. Every package.json at any depth is read (nested and
# bundled node_modules included; nothing excluded by folder or package name), and a manifest jq
# cannot read is reported, never skipped. Reported:
# - a preinstall, install or postinstall script;
# - every binding.gyp (npm's implicit `node-gyp rebuild`);
# - a dependency npm would fetch from anywhere but the registry (git, GitHub shorthand, a path, a
#   tarball, file:, link:, a URL, workspace:). npm runs `prepare` only for those (and for the project in its own folder),
#   never for a registry or tarball install, so this is where a `prepare` would run. A `prepare` in
#   a registry package (ink, undici and others ship one) or in clodex's own manifest (`husky`) runs
#   for no user.
install_scripts() {
  local root=$1 manifest rel found
  while IFS= read -r -d '' manifest; do
    rel=${manifest#"$root"/}
    found="$(jq -r --arg rel "$rel" '
      # npm reads a spec as a path when it starts with a dot, ~/, a slash, a backslash or a drive
      # letter (a bare ~ is a version range), or ends in .tgz, .tar.gz or .tar; as GitHub
      # shorthand when it has a slash.
      def registry_spec: startswith("npm:")
        or ((test("^(git[+:]|github:|gitlab:|bitbucket:|gist:|file:|link:|workspace:|https?:|[.]|~/|[/\\\\]|[A-Za-z]:)")
             or test("[.](tgz|tar[.]gz|tar)$"; "i") or contains("/")) | not);
      if type != "object" then empty else
        ([(.scripts // {}) | objects | keys[] | select(. == "preinstall" or . == "install" or . == "postinstall")]
         | select(length > 0) | "\($rel): \(join(", "))"),
        ((.dependencies // {}), (.optionalDependencies // {}), (.peerDependencies // {})
         | objects | to_entries[] | select((.value | type) != "string" or (.value | registry_spec | not))
         | "\($rel): dependency \(.key) from \(.value | tostring), not the registry")
      end' "$manifest" 2>/dev/null)" \
      || found="$rel: unreadable"
    [ -z "$found" ] || echo "$found"
  done < <(find "$root" -name package.json -type f -print0)
  while IFS= read -r -d '' manifest; do
    echo "${manifest#"$root"/}"
  done < <(find "$root" -name binding.gyp -print0)
}

# ── Keychain and browser stand-ins ───────────────────────────────────────────────────────────────
# A Claude Code launched with a scratch HOME must reach the shims, never the host's `security` (it
# would show keychain dialogs) or `open` (a sign-in opens claude.ai in the host's browser).

SHIM_TOOLS=(security open xdg-open)

# shim_setup ASSETS_DIR: copy the shims into $SHIM_DIR. Stops the gate if any is missing.
shim_setup() {
  local tool
  mkdir -p "$SHIM_DIR" || die "cannot create $SHIM_DIR"
  for tool in "${SHIM_TOOLS[@]}"; do
    [ -f "$1/kcshim/$tool" ] || die "keychain/browser shim missing: $1/kcshim/$tool"
    cp "$1/kcshim/$tool" "$SHIM_DIR/$tool" && chmod +x "$SHIM_DIR/$tool" || die "cannot install the $tool shim"
  done
}

# shim_verify HOME_DIR PATH_FRONT [NAME=VALUE...]: in exactly that launch environment, every shimmed
# tool resolves to the shim.
shim_verify() {
  local home=$1 front=$2 tool resolved
  shift 2
  for tool in "${SHIM_TOOLS[@]}"; do
    resolved="$(in_home "$home" "$front" "$@" -- sh -c 'command -v "$1"' resolve "$tool" 2>/dev/null)"
    if [ "$resolved" != "$SHIM_DIR/$tool" ]; then
      echo "\`$tool\` resolves to '${resolved:-nothing}' in the launch environment, not $SHIM_DIR/$tool" >&2
      return 1
    fi
  done
}

# shim_in_use HOME_DIR NAME: that launch (and no earlier one) called the `security` shim.
shim_in_use() {
  [ "$SHIM_REQUIRED" = 0 ] || grep -q ' security ' "$1/$2.shim.log" 2>/dev/null
}

# launch HOME_DIR NAME PATH_FRONT [NAME=VALUE...] -- COMMAND...: one bounded launch in a scratch
# environment, after proving the shims are what it will run. Output in HOME_DIR/NAME.{jsonl,err},
# its exit status in HOME_DIR/NAME.exit, the shim calls it made (and only it) in NAME.shim.log.
launch() {
  local home=$1 name=$2 front=$3
  shift 3
  local vars=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  shift
  : > "$home/$name.shim.log"
  vars+=("PACKED_GATE_SHIM_LOG=$home/$name.shim.log")
  shim_verify "$home" "$front" "${vars[@]}" || die "refusing to launch $name: the keychain shim is not in front"
  run_bounded "$LAUNCH_TIMEOUT" in_dir "$home/work" in_home "$home" "$front" "${vars[@]}" -- "$@" \
    < /dev/null > "$home/$name.jsonl" 2> "$home/$name.err"
  echo $? > "$home/$name.exit"
}

# exited HOME_DIR NAME STATUS: that launch wrote its exit status, and it is STATUS.
exited() {
  local got
  got="$(cat "$1/$2.exit" 2>/dev/null)"
  [ "$got" = "$3" ] || { echo "$2 exited ${got:-(no status)}, want $3: $(tail -3 "$1/$2.err" 2>/dev/null | tr '\n' ' ')" >&2; return 1; }
}

# launch_succeeded HOME_DIR NAME: exit 0, and a stream-json result that is a success.
launch_succeeded() {
  exited "$1" "$2" 0 || return 1
  jq -e -s 'any(.[]; .type == "result" and .subtype == "success" and .is_error == false)' "$1/$2.jsonl" > /dev/null 2>&1 \
    || { echo "$2: no successful result in its stream-json output" >&2; return 1; }
}

# help_printed OUTPUT_FILE STATUS VERSION: `clodex --help` exited 0, and its output opens (after
# blank lines) with the installed version's banner and has the usage section.
help_printed() {
  [ "$2" = 0 ] || { echo "exit $2" >&2; return 1; }
  local first plain
  plain="$(plain_text < "$1")"
  first="$(grep -m1 -v '^[[:space:]]*$' <<< "$plain")"
  [ "$first" = "clodex v$3" ] || { echo "first line '$first', want 'clodex v$3'" >&2; return 1; }
  grep -qx 'Usage:' <<< "$plain" || { echo 'no Usage: section' >&2; return 1; }
}

# plain_text: stdin without carriage returns or SGR colour codes. picocolors colours output on
# Windows even when it is not a terminal, so the banner there reads ESC[1mclodexESC[22m v….
plain_text() {
  local esc
  esc="$(printf '\033')"
  tr -d '\r' | sed "s/${esc}\[[0-9;]*m//g"
}

# ── The shipped mod and what launchers do with it ────────────────────────────────────────────────

# same_tree EXPECTED ACTUAL: ACTUAL holds exactly EXPECTED's files, byte for byte, nothing more, every
# one a regular file (a symlink to the shipped bytes is not a copy of them).
same_tree() {
  local expected=$1 actual=$2 listing_e listing_a file odd
  [ -d "$actual" ] || { echo "no folder $actual" >&2; return 1; }
  local leaf=$actual
  while :; do case $leaf in */) leaf=${leaf%/} ;; */.) leaf=${leaf%/.} ;; *) break ;; esac; done
  [ ! -L "$leaf" ] || { echo "$actual is a symlink, not a copy" >&2; return 1; }
  odd="$(cd "$actual" && find . ! -type d ! -type f)" || return 1
  [ -z "$odd" ] || { echo "not regular files: $(echo "$odd" | tr '\n' ' ')" >&2; return 1; }
  listing_e="$(cd "$expected" && find . ! -type d | LC_ALL=C sort)" || return 1
  listing_a="$(cd "$actual" && find . ! -type d | LC_ALL=C sort)" || return 1
  if [ "$listing_e" != "$listing_a" ]; then
    echo "files differ: $(diff <(echo "$listing_e") <(echo "$listing_a") | grep '^[<>]' | tr '\n' ' ')" >&2
    return 1
  fi
  while IFS= read -r file; do
    cmp -s "$expected/$file" "$actual/$file" || { echo "$file differs from the shipped copy" >&2; return 1; }
  done <<< "$listing_e"
}

# launcher_injects RECORD FOLDER MOD_ID SHAPE SHIPPED MATERIALISED: what a stand-in Claude Code was
# started with.
# SHAPE `argument`: --plugin-dir FOLDER in front. SHAPE `env-only` (a launcher that starts Claude
# Code through cmd.exe adds no argument): no --plugin-dir at all. Either way CLAUDE_CODE_PLUGIN_DIRS
# names FOLDER, split as the launchers join it, CLODEX_MOD_ID is MOD_ID, and MATERIALISED (FOLDER as
# the gate's shell names it) holds exactly the files of SHIPPED.
launcher_injects() {
  local rec=$1 folder=$2 id=$3 shape=$4 shipped=$5 materialised=$6
  [ -f "$rec" ] || { echo "the launcher never started Claude Code" >&2; return 1; }
  jq -e . "$rec" > /dev/null 2>&1 || { echo "unreadable record $rec" >&2; return 1; }
  case $shape in
    argument)
      jq -e --arg f "$folder" '.argv[0] == "--plugin-dir" and .argv[1] == $f' "$rec" > /dev/null \
        || { echo "argv $(jq -c '.argv[0:2]' "$rec"), expected [\"--plugin-dir\", \"$folder\"] in front" >&2; return 1; } ;;
    env-only)
      jq -e 'all(.argv[]; . != "--plugin-dir" and (startswith("--plugin-dir=") | not))' "$rec" > /dev/null \
        || { echo "argv $(jq -c .argv "$rec") carries --plugin-dir through cmd.exe" >&2; return 1; } ;;
    *) die "launcher_injects: unknown shape $shape" ;;
  esac
  jq -e --arg id "$id" '.env.CLODEX_MOD_ID == $id' "$rec" > /dev/null \
    || { echo "CLODEX_MOD_ID $(jq -c '.env.CLODEX_MOD_ID' "$rec") != $id" >&2; return 1; }
  jq -e --arg f "$folder" --arg sep "$PATH_LIST_SEP" \
    '(.env.CLAUDE_CODE_PLUGIN_DIRS // "") | split($sep) | index($f) != null' "$rec" > /dev/null \
    || { echo "CLAUDE_CODE_PLUGIN_DIRS $(jq -c '.env.CLAUDE_CODE_PLUGIN_DIRS' "$rec") does not name $folder (separator '$PATH_LIST_SEP')" >&2; return 1; }
  same_tree "$shipped" "$materialised" || { echo "the materialised folder is not the shipped build" >&2; return 1; }
}

# ── Queries over a stub's records and a stream-json transcript ───────────────────────────────────

stub_records() { # DIR -> JSON array of the stub's records; fails on an unreadable record
  local files=("$1"/req-*.json)
  if [ -e "${files[0]}" ]; then jq -s . "${files[@]}"; else echo '[]'; fi
}
agent_count() { stub_records "$1" | jq '[.[] | select(.kind == "agent")] | length'; }
agent_models() { stub_records "$1" | jq -c '[.[] | select(.kind == "agent") | .model] | unique'; }
# The marker the mod appends to the Agent tool's description: its model list and contract line.
marker_seen() { # DIR ALIAS
  stub_records "$1" | jq -e --arg alias "$2" 'any(.[]; .kind == "main" and any(.body.tools[]?;
    .function.name == "Agent" and (.function.description | contains("clodex-mod/") and contains("\n- \($alias) = "))))' >/dev/null
}
# marker_absent DIR: the stub was offered the Agent tool, and never with the mod's marker. Any read or
# parse error fails: only jq's "false" (status 1) counts as absent.
marker_absent() {
  local records status
  records="$(stub_records "$1")" || { echo "unreadable stub records in $1" >&2; return 1; }
  jq -e 'any(.[]; .kind == "main" and any(.body.tools[]?; .function.name == "Agent"))' <<< "$records" > /dev/null \
    || { echo 'no request offered the Agent tool' >&2; return 1; }
  jq -e 'any(.[]; any(.body.tools[]?; .function.description | contains("clodex-mod/")))' <<< "$records" > /dev/null
  status=$?
  [ $status = 1 ] || { [ $status = 0 ] && echo 'the clodex-mod marker is there' >&2 || echo "jq failed ($status)" >&2; return 1; }
}
agent_prompt_untagged() { # DIR: the agent's own prompt reached the upstream without the tag line
  stub_records "$1" | jq -e '[.[] | select(.kind == "agent")] | length > 0 and all(.[];
    [.body.messages[] | select(.role == "user") | .content | if type == "string" then . else map(.text // "") | join("\n") end]
    | join("\n") | test("(?m)^\\[model:") | not)' >/dev/null
}
tool_results() { # TRANSCRIPT -> every tool result's text
  jq -r 'select(.type == "user") | .message.content[]? | select(.type == "tool_result")
    | .content | if type == "string" then . else map(.text // "") | join("\n") end' "$1" 2>/dev/null
}
session_id() { jq -r 'select(.type == "system" and .subtype == "init") | .session_id' "$1" 2>/dev/null | head -1; }

# no_match PATTERN DIR: grep found nothing (status 1). A grep error (status 2) is not "nothing".
no_match() {
  grep -rq -- "$1" "$2"
  [ $? = 1 ]
}
