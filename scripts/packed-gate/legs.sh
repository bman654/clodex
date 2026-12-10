# shellcheck shell=bash
# scripts/packed-gate/legs.sh — the legs that launch a real Claude Code: mod and skew. Sourced by
# scripts/packed-gate.sh after the install; uses its PREFIX, BIN, CLODEX, CLODEX_CLAUDE and MOD_ID.

# ── Stub upstream and scratch homes for real launches ────────────────────────────────────────────

STUB_PID='' STUB_PORT='' SERVER_PID=''

# stub_start DIR SCRIPT_JSON: a fresh stub per scenario, so its scripted tool call fires once.
stub_start() {
  mkdir -p "$1"
  spawn_group node "$(native "$ASSETS/openai-stub.mjs")" "$(native "$1")" "$(native "$2")" < /dev/null > "$1/stub.log" 2>&1
  STUB_PID=$SPAWNED_PID
  local _
  for _ in $(seq 1 100); do [ -s "$1/port" ] && break; alive "$STUB_PID" || break; sleep 0.1; done
  STUB_PORT="$(cat "$1/port" 2>/dev/null)"
  [ -n "$STUB_PORT" ] || die "the stub upstream did not start: $(tail -3 "$1/stub.log")"
}

# stub_stop: stop the stub; fails when it had already exited (it should run until stopped).
stub_stop() {
  local pid=$STUB_PID
  STUB_PID=''
  [ -n "$pid" ] && stop_group "$pid"
}

# The stub as a clodex custom OpenAI-compatible provider `stub`, with two models: stub-main (alias
# `main`) and stub-sol (alias `sol`). The aliases are saved through the installed CLI.
configure_home() { # HOME_DIR CLODEX_BIN_DIR CLODEX_BIN
  local home=$1 url="http://127.0.0.1:$STUB_PORT/v1"
  jq -n --arg url "$url" '
    def model($id): {id: $id, name: $id, upstreamModelId: $id, contextWindow: 200000, maxOutputTokens: 8192,
                     modelFormat: "openai", npm: "@ai-sdk/openai-compatible", apiUrl: $url};
    {schemaVersion: 1, providers: [{id: "stub", templateId: "custom-openai", name: "Packed gate stub",
      enabled: true, authRef: "none:anonymous", authType: "none",
      api: {npm: "@ai-sdk/openai-compatible", url: $url},
      addedAt: "2026-01-01T00:00:00.000Z", refreshedAt: "2026-01-01T00:00:00.000Z",
      modelsCache: {fetchedAt: "2026-01-01T00:00:00.000Z", models: [model("stub-main"), model("stub-sol")]}}]}' \
    > "$home/clodex/providers.json"
  jq -n '{favoriteModels: [{providerId: "stub", modelId: "stub-main"}, {providerId: "stub", modelId: "stub-sol"}]}' \
    > "$home/clodex/config.json"
  run_bounded 60 in_home "$home" "$2" -- "$3" models --alias main=clodex:stub:stub-main > "$home/alias.log" 2>&1 \
    && run_bounded 60 in_home "$home" "$2" -- "$3" models --alias sol=clodex:stub:stub-sol >> "$home/alias.log" 2>&1
}

# server_start HOME_DIR CLODEX_BIN_DIR CLODEX_BIN PORT: a foreground `clodex server --endpoint`,
# ready once its own discovery record names its port.
server_start() {
  local home=$1 _
  spawn_group in_home "$home" "$2" -- "$3" server --endpoint --port "$4" < /dev/null > "$home/server.log" 2>&1
  SERVER_PID=$SPAWNED_PID
  for _ in $(seq 1 150); do
    jq -e --argjson port "$4" 'any(.[]?; .port == $port)' "$home/clodex/server-runtime.json" >/dev/null 2>&1 && return 0
    alive "$SERVER_PID" || break
    sleep 0.2
  done
  echo "clodex server did not come up: $(tail -5 "$home/server.log")" >&2
  return 1
}

# server_stop: stop the server; fails when it had already exited.
server_stop() {
  local pid=$SERVER_PID
  SERVER_PID=''
  [ -n "$pid" ] && stop_group "$pid"
}

MAIN_PROMPT='GATE_MAIN_PROMPT start the agent'
# The Agent call the stub's main model makes: a tagged prompt, in the foreground, so its result is
# in the main conversation when the launch ends.
tag_script() { # FILE ALIAS
  jq -n --arg alias "$2" '{mainTool: {name: "Agent", input: {description: "packed gate probe",
    subagent_type: "general-purpose", run_in_background: false,
    prompt: "[model: \($alias)]\nGATE_AGENT_PROMPT reply with one word"}}}' > "$1"
}

# claude_launch HOME_DIR NAME CLAUDE BIN_DIR [NAME=VALUE...] -- COMMAND...: a real Claude Code
# behind a launcher, with a placeholder API key.
claude_launch() {
  local home=$1 name=$2 claude=$3 bin=$4
  shift 4
  launch "$home" "$name" "$bin" CLODEX_CLAUDE_PATH="$(native "$claude")" ANTHROPIC_API_KEY=sk-ant-packed-gate-not-a-key "$@"
}

# after_launch HOME_DIR NAME LABEL: the launch exited 0 with a successful result, and (macOS) it
# was the shim that answered for the keychain. When it was not, no further Claude Code may start,
# so the run ends there: a failed verdict (end_run_early), not a setup error. The cause is either a
# Claude Code or launcher that failed before it read credentials, or one that read them some other
# way; both are the release under test's doing, and both need a person.
after_launch() {
  check "$3: exited 0 with a result" 'exit status 0 and a successful stream-json result' -- launch_succeeded "$1" "$2"
  if ! check "$3: keychain shim in use" 'this launch called the `security` shim (macOS)' -- shim_in_use "$1" "$2"; then
    log 'Claude Code did not reach the `security` shim: no further launch'
    end_run_early
  fi
}

# end_run_early: end the current leg with what it has recorded, write the summary (it fails: the leg
# that called this recorded a failure) and exit 1. Legs not yet begun are not run, so the summary
# covers only legs that ended.
end_run_early() {
  local extra=${LEG_EXTRA:-}
  [ -n "$extra" ] || extra='{}'
  leg_end "$extra"
  write_summary "$SOURCE_JSON"
  exit 1
}

# claude_version CLAUDE ROOT: CLAUDE_VERSION, the binary's version line, from a launch like any
# other (in this shell, so a launch refused for the shim stops the gate). Empty when it failed.
claude_version() {
  new_home "$2/version"
  launch "$2/version" version "$BIN" -- "$1" --version
  CLAUDE_VERSION=''
  exited "$2/version" version 0 2>/dev/null && CLAUDE_VERSION="$(head -1 "$2/version/version.jsonl" | tr -d '\r')"
}

# ── Leg: mod ─────────────────────────────────────────────────────────────────────────────────────

mod_leg() { # INDEX CLAUDE
  local claude=$2 id version
  id="$(leg_id_for mod "$1" "$claude")"
  local root="$SCRATCH/$id"
  leg_begin "$id"
  claude_version "$claude" "$root"
  version=$CLAUDE_VERSION
  local extra
  extra="$(jq -nc --arg c "$claude" --arg v "$version" --arg id "$MOD_ID" '{claude: {path: $c, version: $v}, modBuildId: $id}')"
  LEG_EXTRA=$extra
  check 'claude --version' "the binary answers its version: '$version'" -- test -n "$version"
  if [ -z "$MOD_ID" ]; then
    record 'structural leg' fail 'the structural leg found no usable mod; nothing to launch'
    leg_end "$extra"
    return
  fi

  # 1. `clodex claude` (proxy mode, the default): the main model is a clodex alias, so nothing
  # reaches Anthropic; the stub's main model starts an agent tagged for `sol`.
  local home="$root/proxy-tag"
  new_home "$home"
  tag_script "$home/script.json" sol
  stub_start "$home/stub" "$home/script.json"
  check 'clodex claude: aliases saved' 'clodex models --alias exited 0' -- configure_home "$home" "$BIN" "$CLODEX"
  claude_launch "$home" run "$claude" "$BIN" -- "$CLODEX" claude --proxy -- --model main -p "$MAIN_PROMPT" \
    --output-format stream-json --verbose --permission-mode bypassPermissions
  check 'clodex claude: stub stayed up' 'the stub upstream ran until stopped' -- stub_stop
  after_launch "$home" run 'clodex claude'
  check 'clodex claude: mod marker' 'the Agent tool description lists `sol` and the clodex-mod contract line' -- \
    marker_seen "$home/stub" sol
  check 'clodex claude: tag routed' "agent requests on the stub's wire: $(agent_models "$home/stub") (want [\"stub-sol\"])" -- \
    test "$(agent_models "$home/stub")" = '["stub-sol"]'
  check 'clodex claude: tag line removed' "the agent's prompt reached the upstream without its [model: …] line" -- \
    agent_prompt_untagged "$home/stub"
  check 'clodex claude: agent answered' 'the main conversation got the agent reply from stub-sol' -- \
    grep -qxE '[[:space:]]*AGENT_REPLY model=stub-sol' <(tool_results "$home/run.jsonl")

  # 2. `clodex-claude` against a standalone `clodex server --endpoint`.
  home="$root/wrapper-tag"
  new_home "$home"
  tag_script "$home/script.json" sol
  stub_start "$home/stub" "$home/script.json"
  check 'clodex-claude: aliases saved' 'clodex models --alias exited 0' -- configure_home "$home" "$BIN" "$CLODEX"
  local port
  port="$(free_port)"
  if server_start "$home" "$BIN" "$CLODEX" "$port"; then
    claude_launch "$home" run "$claude" "$BIN" -- "$CLODEX_CLAUDE" --model main -p "$MAIN_PROMPT" \
      --output-format stream-json --verbose --permission-mode bypassPermissions
    # Before the server stops: it removes its bridge file on the way out.
    check 'clodex-claude: bridge published' "the server wrote claude-mod/bridges/endpoint-$port.json" -- \
      test -f "$home/clodex/claude-mod/bridges/endpoint-$port.json"
    check 'clodex-claude: server stayed up' 'clodex server ran until stopped' -- server_stop
    check 'clodex-claude: stub stayed up' 'the stub upstream ran until stopped' -- stub_stop
    after_launch "$home" run 'clodex-claude'
    check 'clodex-claude: mod marker' 'the Agent tool description lists `sol` and the clodex-mod contract line' -- \
      marker_seen "$home/stub" sol
    check 'clodex-claude: tag routed' "agent requests on the stub's wire: $(agent_models "$home/stub") (want [\"stub-sol\"])" -- \
      test "$(agent_models "$home/stub")" = '["stub-sol"]'
  else
    record 'clodex-claude: server' fail "clodex server --endpoint did not start: $(tail -3 "$home/server.log" | tr '\n' ' ')"
    server_stop
    stub_stop
  fi

  # 3. The rollback: with the mod switched off, a tagged agent is refused by the gateway before any
  # upstream request.
  home="$root/switch-off"
  new_home "$home"
  tag_script "$home/script.json" sol
  stub_start "$home/stub" "$home/script.json"
  check 'switch off: aliases saved' 'clodex models --alias exited 0' -- configure_home "$home" "$BIN" "$CLODEX"
  claude_launch "$home" run "$claude" "$BIN" CLODEX_CLAUDE_MOD=off -- "$CLODEX" claude --proxy -- --model main -p "$MAIN_PROMPT" \
    --output-format stream-json --verbose --permission-mode bypassPermissions
  check 'switch off: stub stayed up' 'the stub upstream ran until stopped' -- stub_stop
  after_launch "$home" run 'switch off'
  check 'switch off: no mod' 'the Agent tool was offered, never with the clodex-mod marker' -- marker_absent "$home/stub"
  check 'switch off: the agent made the call' 'the stub scripted a tagged Agent call and Claude Code ran it' -- \
    jq -e -s 'any(.[]; .type == "assistant" and any(.message.content[]?; .type == "tool_use" and .name == "Agent"))' \
    "$home/run.jsonl" >/dev/null
  check 'switch off: refused' 'the Agent result says the agent was NOT started' -- \
    grep -q 'The agent was NOT started' <(tool_results "$home/run.jsonl")
  check 'switch off: zero agent requests' "agent requests on the stub: $(agent_count "$home/stub") (want 0)" -- \
    test "$(agent_count "$home/stub")" = 0

  leg_end "$extra"
}

# ── Leg: skew ────────────────────────────────────────────────────────────────────────────────────

skew_leg() { # CLAUDE PREVIOUS_VERSION
  local claude=$1 previous=$2 version
  local root="$SCRATCH/skew" extra
  leg_begin skew
  claude_version "$claude" "$root"
  version=$CLAUDE_VERSION
  extra="$(jq -nc --arg c "$claude" --arg v "$version" --arg p "$previous" '{claude: {path: $c, version: $v}, previous: $p}')"
  LEG_EXTRA=$extra
  if ! check 'claude --version' "the binary answers its version: '$version'" -- test -n "$version"; then
    leg_end "$extra"
    return
  fi
  if [ -z "$MOD_ID" ]; then
    record 'structural leg' fail 'the structural leg found no usable mod; nothing to launch'
    leg_end "$extra"
    return
  fi
  local prev_prefix="$root/prefix-previous"
  mkdir -p "$prev_prefix"
  if ! npm_install_prefix "$prev_prefix" "@bman654/clodex@$previous" "$root/install-previous.log"; then
    record 'previous installed' fail "npm install @bman654/clodex@$previous failed: $(tail -3 "$root/install-previous.log" | tr '\n' ' ')"
    leg_end "$extra"
    return
  fi
  record 'previous installed' pass "@bman654/clodex@$(jq -r .version "$(prefix_pkg "$prev_prefix")/package.json")"
  local prev_clodex prev_bin
  prev_clodex="$(bin_of "$prev_prefix" clodex)"
  prev_bin="$(prefix_bin "$prev_prefix")"

  # Phase A: create the session under the mod — new server, new wrapper, a tag that routes.
  local a="$root/create" b="$root/resume" port
  new_home "$a"
  tag_script "$a/script.json" sol
  stub_start "$a/stub" "$a/script.json"
  check 'create: aliases saved' 'clodex models --alias exited 0' -- configure_home "$a" "$BIN" "$CLODEX"
  port="$(free_port)"
  if server_start "$a" "$BIN" "$CLODEX" "$port"; then
    claude_launch "$a" run "$claude" "$BIN" -- "$CLODEX_CLAUDE" --model clodex:stub:stub-main -p "$MAIN_PROMPT" \
      --output-format stream-json --verbose --permission-mode bypassPermissions
    check 'create: server stayed up' 'clodex server ran until stopped' -- server_stop
    check 'create: stub stayed up' 'the stub upstream ran until stopped' -- stub_stop
    after_launch "$a" run create
  else
    record 'create: new server' fail "did not start: $(tail -3 "$a/server.log" | tr '\n' ' ')"
    server_stop
    stub_stop
  fi
  local sid
  sid="$(session_id "$a/run.jsonl")"
  check 'session created under the mod' "session ${sid:-none}; its tagged agent ran on $(agent_models "$a/stub")" -- \
    test -n "$sid" -a "$(agent_models "$a/stub")" = '["stub-sol"]'

  # Phase B: a fresh clodex home with no mod folder and no bridge, the previous release's server,
  # the same Claude Code config (so the session resumes), and a caller --settings override.
  new_home "$b"
  rm -rf "${b:?}/home"
  cp -R "$a/home" "$b/home"
  tag_script "$b/script.json" sol
  stub_start "$b/stub" "$b/script.json"
  check 'resume: aliases saved (previous)' 'clodex models --alias exited 0' -- configure_home "$b" "$prev_bin" "$prev_clodex"
  port="$(free_port)"
  if server_start "$b" "$prev_bin" "$prev_clodex" "$port"; then
    check 'previous server wrote no bridge' 'no claude-mod/ folder in the clodex home before the launch' -- \
      test ! -e "$b/clodex/claude-mod"
    claude_launch "$b" run "$claude" "$BIN" -- "$CLODEX_CLAUDE" --settings '{"env":{"CLAUDE_CODE_PLUGIN_DIRS":""}}' \
      --resume "$sid" --model clodex:stub:stub-main -p "$MAIN_PROMPT" \
      --output-format stream-json --verbose --permission-mode bypassPermissions
    check 'resume: server stayed up' 'the previous clodex server ran until stopped' -- server_stop
    check 'resume: stub stayed up' 'the stub upstream ran until stopped' -- stub_stop
    after_launch "$b" run resume
    check 'resumed the session' 'the resumed request carries the first launch'"'"'s agent reply' -- \
      grep -q 'AGENT_REPLY model=stub-sol' <(stub_records "$b/stub" | jq -r '.[] | select(.kind == "main") | .body.messages | tostring')
    check 'user-visible refusal' "the Agent result is the mod's refusal for 'sol'" -- \
      grep -q "clodex could not route this agent to 'sol'.*The agent was NOT started" <(tool_results "$b/run.jsonl")
    check 'zero agent requests' "agent requests on the stub: $(agent_count "$b/stub") (want 0)" -- \
      test "$(agent_count "$b/stub")" = 0
    check 'restart notice' 'the wrapper told the user the running server predates it' -- \
      grep -q 'the running clodex server predates this clodex' "$b/run.err"
  else
    record 'previous server' fail "clodex server $previous did not start: $(tail -3 "$b/server.log" | tr '\n' ' ')"
    server_stop
    stub_stop
  fi
  leg_end "$extra"
}
