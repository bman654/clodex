#!/usr/bin/env bash
# packed-gate.sh — verify the clodex npm package as it will actually be published.
#
# Input, exactly one of:
#   --from-commit <rev>   export that commit to a scratch folder, `pnpm build`, `npm pack`
#   --tarball <path>      a tarball as published (from `npm stage download`); never repacked
#
# Options:
#   --claude <path>       a real Claude Code binary: runs the mod leg against it. Repeat for more
#                         builds. Every launch talks only to a local stub; nothing signs in.
#   --previous <version>  a published clodex version: runs the skew leg (needs --claude)
#   --out <dir>           where the JSON records go (default: <scratch>/out); must hold no records
#   --timeout <seconds>   per Claude Code launch (default 180)
#   --keep                keep the scratch folder
#
# Or: --self-test         run the gate's own mutation fixtures (scripts/packed-gate/self-test.sh)
#
# Legs (one JSON record each in --out, plus summary.json):
#   structural   always. Installs the tarball into a scratch npm prefix, then checks the shipped mod
#                and that both bins start and inject the build they ship.
#   mod-<n>-<h>  per --claude (n: its position, h: a hash of its path; the record carries the
#                version). Installed `clodex claude` and `clodex-claude` against a fake
#                OpenAI-compatible upstream: the mod's marker, a routed tag, and the mod switch as
#                rollback.
#   skew         with --previous. A session created under the mod, resumed by the new wrapper against
#                the previous release's server (which publishes no bridge file): refused, no agent
#                request reaches the upstream.
#
# Exit status: 0 when every leg that ran passed, 1 when any failed, 2 on a usage or setup error.
#
# Safety: npm and pnpm run with an environment of their own (scratch HOME, npm cache and user config,
# no install scripts); every launch has a scratch HOME, CLODEX_HOME, CLAUDE_CONFIG_DIR and TMPDIR,
# the keychain/browser shims first on PATH (verified before each launch), and loopback-only
# networking (outbound proxies point at a closed port). Every process runs in its own process group,
# killed when it ends or the gate exits. Never uses port 17645.

set -uo pipefail

GATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$GATE_DIR/.." && pwd)"
ASSETS="$GATE_DIR/packed-gate"
RESERVED_PORT=17645

if [ "${1:-}" = --self-test ]; then exec bash "$ASSETS/self-test.sh"; fi
[ -f "$ASSETS/lib.sh" ] || { echo "packed-gate: missing $ASSETS/lib.sh" >&2; exit 2; }
# shellcheck source=packed-gate/lib.sh
. "$ASSETS/lib.sh"

FROM_COMMIT='' TARBALL='' PREVIOUS='' OUT='' KEEP=0 LAUNCH_TIMEOUT=180
CLAUDES=()

usage() { sed -n '2,35p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case $1 in
    --from-commit) FROM_COMMIT=${2:?--from-commit needs a revision}; shift 2 ;;
    --tarball) TARBALL=${2:?--tarball needs a path}; shift 2 ;;
    --claude) CLAUDES+=("${2:?--claude needs a path}"); shift 2 ;;
    --previous) PREVIOUS=${2:?--previous needs a version}; shift 2 ;;
    --out) OUT=${2:?--out needs a directory}; shift 2 ;;
    --timeout) LAUNCH_TIMEOUT=${2:?--timeout needs seconds}; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

if [ -n "$FROM_COMMIT" ] && [ -n "$TARBALL" ]; then die 'give --from-commit or --tarball, not both'; fi
if [ -z "$FROM_COMMIT" ] && [ -z "$TARBALL" ]; then die 'give --from-commit <rev> or --tarball <path>'; fi
if [ -n "$PREVIOUS" ] && [ ${#CLAUDES[@]} -eq 0 ]; then die '--previous needs --claude'; fi
for tool in node npm jq; do command -v "$tool" >/dev/null || die "$tool is required"; done
[ -n "$FROM_COMMIT" ] && { command -v pnpm >/dev/null || die 'pnpm is required for --from-commit'; }
for claude in "${CLAUDES[@]+"${CLAUDES[@]}"}"; do [ -f "$claude" ] || die "no such Claude Code binary: $claude"; done

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/clodex-packed-gate.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
OUT="${OUT:-$SCRATCH/out}"
mkdir -p "$OUT" || die "cannot create $OUT"
OUT="$(cd "$OUT" && pwd -P)"

CLEANED=0
cleanup() {
  [ $CLEANED = 1 ] && return
  CLEANED=1
  kill_all_groups
  # Backstop for anything that left its process group: it carries a scratch path on its command line.
  if command -v pkill >/dev/null; then
    pkill -f "$SCRATCH/" 2>/dev/null
    sleep 0.3
    pkill -9 -f "$SCRATCH/" 2>/dev/null
  fi
  if [ $KEEP = 1 ]; then log "scratch kept at $SCRATCH"; else rm -rf "$SCRATCH"; fi
}
trap 'EXITING=1; cleanup' EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

NODE_DIR="$(dirname "$(command -v node)")"
BUILD_PATH="$NODE_DIR:/usr/bin:/bin"
SHIM_DIR="$SCRATCH/shim"
shim_setup "$ASSETS"

# ── Helpers ──────────────────────────────────────────────────────────────────────────────────────

free_port() {
  local port
  while :; do
    port=$(node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
    [ "$port" != "$RESERVED_PORT" ] && { echo "$port"; return; }
  done
}

sha256_of() { node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$(native "$1")"; }

# The bins and package folder of an npm --global --prefix install.
prefix_bin() { if [ "$WINDOWS" = 1 ]; then echo "$1"; else echo "$1/bin"; fi; }
prefix_pkg() { if [ "$WINDOWS" = 1 ]; then echo "$1/node_modules/@bman654/clodex"; else echo "$1/lib/node_modules/@bman654/clodex"; fi; }
# A bin of that install, as a path `env` can start. On Windows npm writes `.cmd` shims, which `env`
# cannot run, so a small script runs the bin's entry point with node instead; the shim itself is
# checked separately (structural leg).
bin_of() { # PREFIX NAME
  if [ "$WINDOWS" = 0 ]; then echo "$1/bin/$2"; return; fi
  local entry=cli.js
  [ "$2" = clodex-claude ] && entry='claude-wrapper.js'
  printf '#!/bin/sh\nexec node "%s" "$@"\n' "$(native "$(prefix_pkg "$1")/dist/$entry")" > "$1/$2.gate.sh"
  chmod +x "$1/$2.gate.sh"
  echo "$1/$2.gate.sh"
}

# ── Install ──────────────────────────────────────────────────────────────────────────────────────

if [ -n "$FROM_COMMIT" ]; then
  REV="$(git -C "$REPO_DIR" rev-parse --verify "$FROM_COMMIT^{commit}" 2>/dev/null)" || die "not a commit: $FROM_COMMIT"
  log "building $REV"
  mkdir -p "$SCRATCH/src" "$SCRATCH/pack"
  git -C "$REPO_DIR" archive "$REV" | tar -x -C "$SCRATCH/src" || die 'git archive failed'
  # The build gets the same bare environment as npm, plus where corepack keeps pnpm and pnpm keeps
  # its store, so nothing is downloaded again. --ignore-scripts: `prepare` is husky, and pnpm builds
  # no dependency scripts here. pnpm's folder goes last: it can hold another `node` (Homebrew's),
  # which must not shadow the one the gate runs under.
  BUILD_PATH="$BUILD_PATH:$(dirname "$(command -v pnpm)")"
  BUILD_ENV_EXTRA=(
    "COREPACK_HOME=${COREPACK_HOME:-$HOME/.cache/node/corepack}"
    "COREPACK_ENABLE_DOWNLOAD_PROMPT=0"
  )
  # Where your store is: asked in that same bare environment, but with your HOME, from which pnpm
  # derives the default store folder. Nothing else of yours reaches it.
  STORE_DIR="$(BUILD_ENV_EXTRA+=("HOME=$HOME"); with_build_env "$SCRATCH/build" sh -c 'cd "$1" && pnpm store path' \
    store "$(native "$SCRATCH/src")" 2>/dev/null)"
  [ -n "$STORE_DIR" ] && BUILD_ENV_EXTRA+=("npm_config_store_dir=$STORE_DIR")
  with_build_env "$SCRATCH/build" sh -c 'cd "$1" && pnpm install --frozen-lockfile --ignore-scripts && pnpm build' \
    build "$(native "$SCRATCH/src")" > "$SCRATCH/build.log" 2>&1 \
    || { tail -40 "$SCRATCH/build.log" >&2; die "build of $REV failed (log: $SCRATCH/build.log)"; }
  BUILD_ENV_EXTRA=()
  with_build_env "$SCRATCH/build" sh -c 'cd "$1" && npm pack --ignore-scripts --pack-destination "$2"' \
    pack "$(native "$SCRATCH/src")" "$(native "$SCRATCH/pack")" > "$SCRATCH/pack.log" 2>&1 \
    || { cat "$SCRATCH/pack.log" >&2; die 'npm pack failed'; }
  TARBALL="$(ls "$SCRATCH"/pack/*.tgz)"
  SOURCE_JSON="$(jq -nc --arg commit "$REV" '{kind: "from-commit", commit: $commit}')"
else
  [ -f "$TARBALL" ] || die "no such tarball: $TARBALL"
  TARBALL="$(cd "$(dirname "$TARBALL")" && pwd -P)/$(basename "$TARBALL")"
  SOURCE_JSON='{"kind":"tarball"}'
fi
TARBALL_SHA="$(sha256_of "$TARBALL")"
TARBALL_NAME="$(basename "$TARBALL")"
PKG_VERSION='unknown'
log "tarball $TARBALL_NAME sha256 $TARBALL_SHA"

PREFIX="$SCRATCH/prefix"
mkdir -p "$PREFIX"
INSTALL_OK=1
npm_install_prefix "$PREFIX" "$(native "$TARBALL")" "$SCRATCH/install.log" || INSTALL_OK=0
PKG="$(prefix_pkg "$PREFIX")"
BIN="$(prefix_bin "$PREFIX")"
CLODEX="$(bin_of "$PREFIX" clodex)"
CLODEX_CLAUDE="$(bin_of "$PREFIX" clodex-claude)"
[ -f "$PKG/package.json" ] && PKG_VERSION="$(jq -r .version "$PKG/package.json")"

# ── Leg: structural ──────────────────────────────────────────────────────────────────────────────

# dist/claude-mod/ is a directory marketplace (scripts/build-claude-mod.mjs): its manifest names one
# plugin, clodex-<id>, which is the mod, in the folder of that name. MOD_DIR is that plugin folder.
MOD_ROOT="$PKG/dist/claude-mod"
MOD_DIR=''
MOD_ID=''

# The id the marketplace manifest names: marketplace clodex with an owner (Claude Code requires one),
# exactly one plugin, clodex-<12 hex>, sourced from ./<name>.
marketplace_id() {
  jq -r 'if (.name == "clodex") and ((.owner.name | type) == "string") and (.owner.name != "")
           and ((.plugins | length) == 1)
           and (.plugins[0].source == ("./" + .plugins[0].name)) then .plugins[0].name else "" end' \
    "$1/.claude-plugin/marketplace.json" 2>/dev/null | sed -n 's/^clodex-\([0-9a-f]\{12\}\)$/\1/p'
}

# The marketplace holds its manifest, its README and the plugin folder, and nothing else.
marketplace_only() {
  local found want
  found="$(cd "$1" && find . -mindepth 1 -maxdepth 1 -print | sort | tr '\n' ' ')"
  want="./.claude-plugin ./README.md ./clodex-$2 "
  [ "$found" = "$want" ] || { echo "marketplace holds '$found', want '$want'" >&2; return 1; }
  found="$(cd "$1/.claude-plugin" && find . -mindepth 1 -print | sort | tr '\n' ' ')"
  [ "$found" = './marketplace.json ' ] || { echo ".claude-plugin holds '$found'" >&2; return 1; }
}

mod_files_present() {
  local file
  [ -n "$MOD_DIR" ] || { echo 'the marketplace names no clodex-<id> plugin' >&2; return 1; }
  for file in .claude-plugin/plugin.json hooks/hooks.json hooks/register.ts hooks/tag.ts env.sh; do
    [ -f "$MOD_DIR/$file" ] || { echo "missing $file" >&2; return 1; }
  done
}

# The id in the plugin name, and the constant in the hooks module.
plugin_id() { jq -r '.name // ""' "$1/.claude-plugin/plugin.json" 2>/dev/null | sed -n 's/^clodex-\([0-9a-f]\{12\}\)$/\1/p'; }
code_id() { sed -n "s/^const OWN_ID = '\\([^']*\\)';\$/\\1/p" "$1/hooks/register.ts" 2>/dev/null; }

FAKE_DIR="$SCRATCH/fake"
mkdir -p "$FAKE_DIR"
cp "$ASSETS/fake-claude.mjs" "$FAKE_DIR/" || die 'cannot copy the stand-in Claude Code'
# On Windows the stand-in is a hand-written .cmd, which both launchers start through cmd.exe and so
# load the mod by environment alone (src/claude-spawn.ts, the `plan.shell` branches); the native
# .exe path, with --plugin-dir in front, is what the mod leg's real claude.exe exercises.
if [ "$WINDOWS" = 1 ]; then
  FAKE_CLAUDE="$FAKE_DIR/claude.cmd"
  FAKE_SHAPE=env-only
  printf '@"%s" "%s" %%*\r\n' "$(native "$(command -v node)")" "$(native "$FAKE_DIR/fake-claude.mjs")" > "$FAKE_CLAUDE"
else
  FAKE_CLAUDE="$FAKE_DIR/claude"
  FAKE_SHAPE=argument
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$FAKE_DIR/fake-claude.mjs" > "$FAKE_CLAUDE"
  chmod +x "$FAKE_CLAUDE"
fi

# fake_launch HOME NAME COMMAND...: a launcher against the stand-in, which records to HOME/NAME.json.
fake_launch() {
  local home=$1 name=$2
  shift 2
  launch "$home" "$name" "$BIN" CLODEX_CLAUDE_PATH="$(native "$FAKE_CLAUDE")" \
    PACKED_GATE_FAKE_OUT="$(native "$home/$name.json")" -- "$@"
}

# injected HOME NAME: that launch exited 0 and the stand-in saw the shipped build.
injected() {
  exited "$1" "$2" 0 && launcher_injects "$1/$2.json" "$(native "$1/clodex/claude-mod/$MOD_ID")" "$MOD_ID" \
    "$FAKE_SHAPE" "$MOD_DIR" "$1/clodex/claude-mod/$MOD_ID"
}

# passed_through HOME NAME ARGV_JSON: that launch exited 0 and the stand-in got exactly ARGV_JSON.
passed_through() {
  exited "$1" "$2" 0 || return 1
  jq -e --argjson want "$3" '.argv == $want' "$1/$2.json" > /dev/null \
    || { echo "argv $(jq -c .argv "$1/$2.json" 2>/dev/null), want $3" >&2; return 1; }
}

structural_leg() {
  leg_begin structural
  local source_json
  source_json="$(jq -nc --argjson source "$SOURCE_JSON" '{source: $source}')"
  if [ $INSTALL_OK = 0 ]; then
    record install fail "npm install --global --prefix failed: $(tail -5 "$SCRATCH/install.log" | tr '\n' ' ')"
    leg_end "$source_json"
    return
  fi
  record install pass "installed $PKG_VERSION into a scratch prefix"
  local scripts
  scripts="$(install_scripts "$PKG" | sort -u | tr '\n' ';')"
  check 'no install scripts' "no install, preinstall or postinstall script, no binding.gyp and no dependency from outside the registry (where npm would run a prepare) anywhere in the installed tree, so --ignore-scripts installs what users get: '${scripts}'" -- \
    test -z "$scripts"

  MOD_ID="$(marketplace_id "$MOD_ROOT")"
  [ -n "$MOD_ID" ] && MOD_DIR="$MOD_ROOT/clodex-$MOD_ID"
  if ! check 'mod shipped' "dist/claude-mod/ is a marketplace naming one plugin, clodex-<12 hex>: '${MOD_ID}', which holds every file the mod needs" -- mod_files_present; then
    leg_end "$source_json"
    return
  fi
  check 'marketplace holds only the mod' "dist/claude-mod/ holds .claude-plugin/marketplace.json, README.md and clodex-$MOD_ID/" -- \
    marketplace_only "$MOD_ROOT" "$MOD_ID"
  local pid cid
  pid="$(plugin_id "$MOD_DIR")"
  cid="$(code_id "$MOD_DIR")"
  check 'build id matches the code' "marketplace '$MOD_ID', plugin.json '$pid', hooks/register.ts OWN_ID '$cid'" -- \
    test "$MOD_ID" = "$pid" -a "$MOD_ID" = "$cid"
  local rebuilt
  rebuilt="$(node "$(native "$ASSETS/mod-build-id.mjs")" "$(native "$MOD_DIR")" 2>&1)"
  check 'mod matches its build id' "the shipped files, un-stamped, hash to '$rebuilt' (scripts/build-claude-mod.mjs)" -- \
    test "$rebuilt" = "$MOD_ID"
  check 'no placeholders left' 'no __CLODEX_MOD_ID__ anywhere in dist/claude-mod/' -- \
    no_match '__CLODEX_MOD_ID__' "$MOD_ROOT"

  local home="$SCRATCH/structural" status
  new_home "$home"
  launch "$home" help "$BIN" -- "$CLODEX" --help
  check 'clodex --help' "bin/clodex exits 0 with the clodex v$PKG_VERSION banner and usage" -- \
    help_printed "$home/help.jsonl" "$(cat "$home/help.exit")" "$PKG_VERSION"
  if [ "$WINDOWS" = 1 ]; then
    run_bounded 60 in_dir "$home/work" in_home "$home" "$BIN" -- cmd //d //c "$(native "$PREFIX/clodex.cmd")" --help \
      < /dev/null > "$home/help-cmd.out" 2>&1
    status=$?
    check 'clodex.cmd --help' "npm's Windows shim exits 0 with the clodex v$PKG_VERSION banner and usage" -- \
      help_printed "$home/help-cmd.out" "$status" "$PKG_VERSION"
  fi

  fake_launch "$home" wrapper-help "$CLODEX_CLAUDE" --help
  check 'clodex-claude --help' "bin/clodex-claude exits 0 and passes --help to Claude Code unchanged" -- \
    passed_through "$home" wrapper-help '["--help"]'

  # What each launcher sets, against the stand-in: no server is running, so the wrapper injects the
  # mod with no gateway, and `clodex claude --proxy` with its own.
  local what="CLAUDE_CODE_PLUGIN_DIRS and CLODEX_MOD_ID name build $MOD_ID"
  [ "$FAKE_SHAPE" = argument ] && what="--plugin-dir in front, $what" || what="no --plugin-dir (cmd.exe launch), $what"
  fake_launch "$home" wrapper "$CLODEX_CLAUDE" -p gate
  check 'clodex-claude sets the shipped build' "exit 0; $what; the materialised folder is the shipped one" -- \
    injected "$home" wrapper
  # A fresh home, so this launcher materialises its own copy rather than finding the wrapper's.
  local home2="$SCRATCH/structural-claude"
  new_home "$home2"
  fake_launch "$home2" claude "$CLODEX" claude --proxy -- -p gate
  check 'clodex claude sets the shipped build' "exit 0; $what; the materialised folder is the shipped one" -- \
    injected "$home2" claude

  leg_end "$(jq -nc --argjson source "$SOURCE_JSON" --arg id "$MOD_ID" '{source: $source, modBuildId: $id}')"
}

. "$ASSETS/legs.sh"

# ── Run ──────────────────────────────────────────────────────────────────────────────────────────

structural_leg
index=0
for claude in "${CLAUDES[@]+"${CLAUDES[@]}"}"; do
  index=$((index + 1))
  mod_leg "$index" "$claude"
done
[ -n "$PREVIOUS" ] && skew_leg "${CLAUDES[0]}" "$PREVIOUS"

write_summary "$SOURCE_JSON"
