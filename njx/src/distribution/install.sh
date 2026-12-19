#!/bin/sh
set -eu
arch=$(uname -m)
[ "$arch" != aarch64 ] || arch=arm64
case "$(uname -s)-$arch" in
@CASES@  *) echo 'Unsupported platform' >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl --proto '=https' -fsSL "@BASE@/$file" -o "$tmp/$file"
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum "$tmp/$file")
else
  actual=$(shasum -a 256 "$tmp/$file")
fi
[ "${actual%% *}" = "$sha" ] || { echo 'Checksum mismatch' >&2; exit 1; }
case "$file" in
  *.zip) unzip -q "$tmp/$file" -d "$tmp" ;;
  *) tar -xf "$tmp/$file" -C "$tmp" ;;
esac
dest=${NJX_BIN_DIR:-"$HOME/.local/bin"}
mkdir -p "$dest"
for cmd in @BINS@; do
  install -m 755 "$tmp/$cmd" "$dest/$cmd"
done
