#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(tr -d '[:space:]' < "$DIR/blood.version")"
DEST="${1:-.bloodjet-cache/blood/toolchain}"

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS:$ARCH" in
  Linux:x86_64)   TARGET="linux-x86_64" ;;
  Linux:aarch64|Linux:arm64) TARGET="linux-arm64" ;;
  Darwin:arm64)   TARGET="macos-arm64" ;;
  *)
    echo "No pinned Blood $VERSION archive for $OS/$ARCH. Use the default Bun engine instead." >&2
    exit 1
    ;;
esac

ARCHIVE="blood-${VERSION}-${TARGET}.tar.gz"
URL="https://github.com/anomalyco/blood/releases/download/v${VERSION}/${ARCHIVE}"

if [ -x "$DEST/blood" ] && "$DEST/blood" --version 2>/dev/null | grep -q "blood ${VERSION} "; then
  echo "$DEST/blood"
  exit 0
fi

mkdir -p "$DEST"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

curl -fsSL "$URL" -o "$TMP/$ARCHIVE"
EXPECTED="$(awk -v file="$ARCHIVE" '$2 == file { print $1 }' "$DIR/SHA256SUMS.txt")"
if [ -z "$EXPECTED" ]; then
  echo "Missing pinned SHA256 for $ARCHIVE" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP/$ARCHIVE" | awk '{ print $1 }')"
else
  ACTUAL="$(shasum -a 256 "$TMP/$ARCHIVE" | awk '{ print $1 }')"
fi

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "SHA256 mismatch for $ARCHIVE: expected $EXPECTED, got $ACTUAL" >&2
  exit 1
fi

tar -xzf "$TMP/$ARCHIVE" -C "$DEST"
"$DEST/blood" --version >&2
echo "$DEST/blood"
