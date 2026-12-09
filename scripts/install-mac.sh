#!/bin/bash
# Installs the latest DOME on a Mac:
#   DOME_REPO="owner/repo" bash scripts/install-mac.sh
# The DMG is not notarized yet, so a browser download is quarantined and Gatekeeper blocks the app. curl sets no
# quarantine flag; the xattr below clears one anyway. Tests set DOME_DMG_URL, DOME_APPS and DOME_TEST.
# All in main(), called on the last line: piped into bash, nothing runs until the whole file has arrived.
set -euo pipefail

main() {
  [ "$(uname -s)" = Darwin ] || fail "This installs DOME on a Mac."

  local apps="${DOME_APPS:-/Applications}" url="${DOME_DMG_URL:-}" repo="${DOME_REPO:-itzparex/Dome}"
  if [ -z "$url" ]; then
    [ -n "$repo" ] || fail "Set DOME_DMG_URL or DOME_REPO (owner/repo) to download DOME."
    local dmgs
    dmgs=$(curl -fsSL "https://api.github.com/repos/$repo/releases/latest" | grep -o '"browser_download_url": *"[^"]*\.dmg"' | grep -o 'https://[^"]*' || true)
    # The universal dmg (Intel and Apple silicon) first.
    url=$(grep -m1 -- '-universal\.dmg$' <<<"$dmgs" || head -1 <<<"$dmgs")
    [ -n "$url" ] || fail "Could not find the latest DOME DMG on GitHub: https://github.com/$repo/releases"
  fi
  # hw.optional.arm64, not uname -m: a Terminal under Rosetta reports x86_64 on Apple silicon.
  case "$url" in *-arm64.dmg) [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || fail "This DOME is for Apple silicon (M1 and later) only. Intel Macs need a newer release." ;; esac

  work=$(mktemp -d)
  mnt="$work/mnt"
  trap cleanup EXIT
  echo "Downloading ${url##*/}..."
  curl -fL --progress-bar -o "$work/DOME.dmg" "$url"
  mkdir "$mnt"
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mnt" "$work/DOME.dmg"
  # The new copy is whole before the old one goes, so a failed copy never leaves the user without DOME.
  ditto "$mnt/DOME.app" "$work/DOME.app"
  xattr -dr com.apple.quarantine "$work/DOME.app" 2>/dev/null || true

  # An open DOME would keep running the old copy: quit it and wait until it is gone. A test run leaves it alone.
  if [ -z "${DOME_TEST:-}" ] && pgrep -xq DOME; then
    osascript -e 'quit app "DOME"' >/dev/null 2>&1 || fail "DOME did not quit. Close it, then run this again."
    for _ in $(seq 50); do pgrep -xq DOME || break; sleep 0.2; done
    ! pgrep -xq DOME || fail "DOME is still running. Close it, then run this again."
  fi
  rm -rf "$apps/DOME.app"
  mv "$work/DOME.app" "$apps/DOME.app"

  echo "DOME is in $apps."
  [ -n "${DOME_TEST:-}" ] || open "$apps/DOME.app"
}

fail() {
  echo "$1" >&2
  exit 1
}

cleanup() {
  hdiutil detach -quiet "$mnt" 2>/dev/null || hdiutil detach -quiet -force "$mnt" 2>/dev/null || true
  # Never walk into a volume still mounted there.
  mount | grep -qF " on $mnt " || rm -rf "$work"
}

main "$@"
