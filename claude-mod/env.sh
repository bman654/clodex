# clodex: gives the commands Claude Code's Bash tool runs your own environment back.
# Claude Code copies this text into every Bash command line, so it holds no values. A launch passes
# them in the environment: CLODEX_BASH_SET_<NAME> is the value clodex launched with, and
# CLODEX_BASH_WAS_<NAME> the one it replaced, each present only when that value is set.
# Tracing would print those values, proxy credentials included, so it is off until they are gone.
case $- in *x*) __clodex_xtrace=x ;; *) __clodex_xtrace= ;; esac
case $- in *v*) __clodex_verbose=v ;; *) __clodex_verbose= ;; esac
set +xv
__clodex_own=${CLODEX_BASH_WAS_CLAUDE_ENV_FILE-}
# Put NAME back only while it still holds what clodex launched with, so a value a settings file
# changed stays yours. eval only ever sees the literal names below.
__clodex_revert() {
  eval "__clodex_set=\${CLODEX_BASH_SET_$1+x} __clodex_launched=\${CLODEX_BASH_SET_$1-}"
  eval "__clodex_had=\${CLODEX_BASH_WAS_$1+x} __clodex_was=\${CLODEX_BASH_WAS_$1-}"
  eval "__clodex_has=\${$1+x} __clodex_now=\${$1-}"
  unset "CLODEX_BASH_SET_$1" "CLODEX_BASH_WAS_$1"
  if [ "$__clodex_set" = x ]; then
    if [ "$__clodex_has" != x ] || [ "$__clodex_now" != "$__clodex_launched" ]; then return 0; fi
  elif [ "$__clodex_had" = x ]; then
    if [ "$__clodex_has" = x ]; then return 0; fi
  else
    return 0
  fi
  if [ "$__clodex_had" = x ]; then export "$1=$__clodex_was"; else unset "$1"; fi
}
__clodex_revert HTTPS_PROXY
__clodex_revert HTTP_PROXY
__clodex_revert https_proxy
__clodex_revert http_proxy
__clodex_revert NO_PROXY
__clodex_revert no_proxy
__clodex_revert NODE_EXTRA_CA_CERTS
__clodex_revert CLAUDE_CODE_PLUGIN_DIRS
__clodex_revert CLODEX_MOD_ID
__clodex_revert CLODEX_MOD_DATA
__clodex_revert CLAUDE_ENV_FILE
unset -f __clodex_revert
unset __clodex_set __clodex_launched __clodex_had __clodex_was __clodex_has __clodex_now
unset CLAUDE_CODE_CLODEX_NETWORK_ENV
# The mod moves the window with the main model and its seed marker with it, so the pair is clodex's
# only while the two still agree. A window of your own is kept.
if [ -n "${CLODEX_MOD_SEED+x}" ] && [ "${CLODEX_MOD_SEED-}" = "${CLAUDE_CODE_MAX_CONTEXT_TOKENS-}" ]; then
  unset CLAUDE_CODE_MAX_CONTEXT_TOKENS
fi
unset CLODEX_MOD_SEED CLODEX_MOD_LOADED
if [ -n "${CLAUDE_CODE_CLODEX_GATEWAY_HINT_HEADERS+x}" ] && [ "${CLAUDE_CODE_CLODEX_GATEWAY_HINT_HEADERS-}" = "${CLAUDE_CODE_GATEWAY_HINT_HEADERS-}" ]; then
  unset CLAUDE_CODE_GATEWAY_HINT_HEADERS
fi
unset CLAUDE_CODE_CLODEX_GATEWAY_HINT_HEADERS
# Your own env file runs last, as it would without clodex, with your tracing back on: under
# set -x the shell prints its path as it sources it, and it traces as it would without clodex.
if [ -n "$__clodex_verbose" ]; then set -v; fi
if [ -n "$__clodex_xtrace" ]; then set -x; fi
unset __clodex_xtrace __clodex_verbose
if [ -n "$__clodex_own" ] && [ -r "$__clodex_own" ]; then
  . "$__clodex_own"
fi
unset __clodex_own
