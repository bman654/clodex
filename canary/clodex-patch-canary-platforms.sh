#!/usr/bin/env bash
#
# clodex-patch-canary-platforms.sh — which Claude Code build is this Mac's, and how to download it.
#
# Sourced by clodex-patch-canary.sh (and, through it, by the self-test). The canary tests clodex's
# Claude Code mod against one build of each release: the one for the machine it runs on. The main
# script owns state, locking, Slack and the investigation; the mod leg is in clodex-patch-canary-mod.sh.
#
# The file keeps its name because ~/.local/bin links to it (README: Install).
# shellcheck disable=SC2034 # the globals set here are read by the canary that sources this file

# name | member inside the platform package's tarball. Every platform Claude Code publishes, so the
# canary can say plainly when it runs somewhere that has no build at all (preflight).
CANARY_PLATFORM_TABLE="\
darwin-arm64|claude
darwin-x64|claude
linux-x64|claude
linux-arm64|claude
linux-x64-musl|claude
linux-arm64-musl|claude
win32-x64|claude.exe
win32-arm64|claude.exe"

platform_member() { # platform_member <name> — empty for a platform Claude Code does not publish
  printf '%s\n' "$CANARY_PLATFORM_TABLE" | awk -F'|' -v want="$1" '$1 == want {print $2}'
}

host_platform() {
  local os arch
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux)  os=linux ;;
    *) die "unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64)  arch=x64 ;;
    *) die "unsupported arch: $(uname -m)" ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

platform_pkg() { printf '%s-%s' "$CANARY_PKG" "$1"; }

# Fetch one platform's binary into <dir>, as claude[.exe].
#   0  ready; PLATFORM_BINARY and PLATFORM_TARBALL_URL are set
#   3  not published yet: the registry lists no such version for this platform, or lists it but its
#      tarball still answers 404 (the metadata can appear before the artifact does).
#      PLATFORM_UNAVAILABLE_WHY says which.
#   anything else is fatal (die): the registry unreachable, any other download failure, an integrity
#   mismatch, a tarball without the binary
fetch_platform_binary() { # fetch_platform_binary <platform> <version> <dir>
  local platform="$1" version="$2" dir="$3" pkg member doc url integrity tarball actual code=""
  pkg="$(platform_pkg "$platform")"
  member="$(platform_member "$platform")"
  mkdir -p "$dir"

  TRANSIENT_STEP="downloading the Claude Code $version release for $platform from the npm registry"
  doc="$(registry_doc "$pkg")" || die "cannot read registry doc for $pkg"
  # Without this, a garbled document makes every field below empty and the build is filed as "has
  # not published yet", which retries quietly forever instead of reporting a real fault.
  printf '%s' "$doc" | jq -e 'type == "object" and has("versions")' >/dev/null 2>&1 \
    || die "registry returned no usable document for $pkg"
  url="$(printf '%s' "$doc" | jq -r --arg v "$version" '.versions[$v].dist.tarball // empty')"
  integrity="$(printf '%s' "$doc" | jq -r --arg v "$version" '.versions[$v].dist.integrity // empty')"
  if [ -z "$url" ]; then
    TRANSIENT_STEP=""
    PLATFORM_UNAVAILABLE_WHY="the registry does not list it"
    return 3
  fi

  tarball="$dir/claude.tgz"
  log "downloading $pkg@$version"
  code="$(curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors --retry-connrefused --max-time 900 \
            -o "$tarball" -w '%{http_code}' "$url")" || {
    if [ "$code" = 404 ]; then
      TRANSIENT_STEP=""
      rm -f "$tarball"
      log "$pkg@$version is listed, but its tarball still answers 404"
      PLATFORM_UNAVAILABLE_WHY="the registry lists it, but its tarball answers 404"
      return 3
    fi
    die "download failed for $pkg@$version (HTTP ${code:-none})"
  }
  TRANSIENT_STEP=""

  # The registry's own hash is what stands between a truncated download and a "this release breaks
  # the mod" alert: a cut-off binary fails the gate's launches exactly like a real break would.
  if [ -n "$integrity" ] && [ "${integrity#sha512-}" != "$integrity" ]; then
    actual="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
    [ "$actual" = "$integrity" ] || die "$pkg@$version integrity mismatch (want $integrity, got $actual)"
  else
    log "WARN: registry published no sha512 integrity for $pkg@$version"
  fi

  tar xzf "$tarball" -C "$dir" --strip-components=1 "package/$member" \
    || die "$pkg@$version tarball has no package/$member"
  chmod +x "$dir/$member"
  rm -f "$tarball"

  # The investigation is pointed at this binary, so it must be inside the sandbox.
  case "$(cd "$dir" && pwd -P)/$member" in
    "$WORK"/*) : ;;
    *) die "$platform binary resolved outside the work dir — refusing to use it" ;;
  esac

  PLATFORM_TARBALL_URL="$url"
  PLATFORM_BINARY="$dir/$member"
  return 0
}
