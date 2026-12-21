#!/bin/sh
# Run from a checkout or pipe the complete script to sh.
(
set -eu

fail() { printf 'njx: %s\n' "$*" >&2; exit 1; }
download() { curl -qfsSL --proto '=https' --retry 2 "$1" > "$2"; }

repo=Jel1ySpot/nanojs
os=$(uname -s)
arch=$(uname -m)
exe=njx
case "$arch" in
    x86_64|amd64) arch=x86_64 ;;
    arm64|aarch64) arch=aarch64 ;;
    *) fail "Unsupported architecture: $arch" ;;
esac
case "$os" in
    Linux) target=$arch-unknown-linux-gnu ;;
    Darwin) target=$arch-apple-darwin ;;
    MINGW*|MSYS*|CYGWIN*)
        [ "$arch" = x86_64 ] || fail "Windows requires x86_64"
        target=x86_64-pc-windows-msvc
        exe=njx.exe ;;
    *) fail "Unsupported system: $os" ;;
esac

root=${NJX_ROOT:-"$HOME/.njx"}
bin=${NJX_INSTALL_DIR:-"$HOME/.local/bin"}
mkdir -p -- "$bin" "$root/bin" "$root/versions"
root=$(CDPATH= cd -- "$root" && pwd -P)
bin=$(CDPATH= cd -- "$bin" && pwd -P)
case "$bin" in *:*|*[[:cntrl:]]*) fail "Invalid installation directory for PATH" ;; esac
tmp=$(mktemp -d "$root/.njx-install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
stage=$(mktemp -d "$bin/.njx-install.XXXXXXXX")
trap 'rm -rf "$tmp" "$stage"' EXIT
trap 'exit 1' HUP INT TERM

manifest=$tmp/LATEST_VERSION
case "$0" in
    */install.sh|install.sh) manifest=$(dirname "$0")/../LATEST_VERSION ;;
esac
if [ ! -f "$manifest" ]; then
    manifest=$tmp/LATEST_VERSION
    download "https://raw.githubusercontent.com/$repo/main/LATEST_VERSION" "$manifest"
fi

# Treat the manifest as data, including when it comes from a checkout.
field() {
    awk -F= -v key="$1" '
        { sub(/\r$/, "") }
        $1 == key { count++; value = $2; if (NF != 2) exit 1 }
        END { if (count != 1) exit 1; print value }
    ' "$manifest"
}
version=$(field njx) || fail "Invalid njx entry in LATEST_VERSION"
sha=$(field njx_sha) || fail "Invalid njx_sha entry in LATEST_VERSION"
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "Invalid njx version"
printf '%s\n' "$sha" | grep -Eq '^[0-9a-f]{7,40}$' || fail "Invalid njx commit"

tag=njx-alpha-$version-$sha
name=$tag-$target-release
url=https://github.com/$repo/releases/download/$tag
printf 'Downloading %s for %s\n' "$tag" "$target"
download "$url/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt"
download "$url/$name.tar.gz" "$tmp/njx.tar.gz"
expected=$(awk -v file="$name.tar.gz" '$2 == file { print $1 }' "$tmp/SHA256SUMS.txt")
if command -v sha256sum >/dev/null 2>&1; then
    digest=$(sha256sum < "$tmp/njx.tar.gz")
else
    digest=$(shasum -a 256 < "$tmp/njx.tar.gz")
fi
[ "${digest%% *}" = "$expected" ] || fail "SHA-256 mismatch for $name.tar.gz"

tar -xzOf "$tmp/njx.tar.gz" "$name/$exe" > "$tmp/$exe"
chmod 755 "$tmp/$exe"
reported=$("$tmp/$exe" --version)
[ "$reported" = "njx $version" ] || fail "Unexpected njx version"
release=$root/versions/$tag
mkdir -p "$release"
if [ -f "$release/$exe" ]; then
    cmp -s "$tmp/$exe" "$release/$exe" || fail "Conflicting binary in $release"
else
    mv "$tmp/$exe" "$release/$exe"
fi

# Keep the setup directory and the public PATH entry on the same release.
[ ! -d "$bin/njx" ] && [ ! -d "$root/bin/njx" ] || fail "njx launcher is a directory"
if [ "$exe" = njx.exe ]; then
    # MSYS may copy symbolic links. Read the same selector as the Windows launcher.
    quoted=$(printf '%s' "$root" | sed "s/'/'\\\\''/g")
    cat > "$tmp/launcher" <<EOF
#!/bin/sh
root='$quoted'
IFS= read -r tag < "\$root/current" || exit 1
exec "\$root/versions/\$tag/njx.exe" "\$@"
EOF
    chmod 755 "$tmp/launcher"
    cp "$tmp/launcher" "$stage/njx"
    printf '%s\n' "$tag" > "$tmp/current"
    mv -f "$tmp/current" "$root/current"
    mv -f "$tmp/launcher" "$root/bin/njx"
    rm -f "$root/bin/njx.exe" "$bin/njx.exe"
else
    ln -s "$release/njx" "$tmp/launcher"
    ln -s "$root/bin/njx" "$stage/njx"
    mv -f "$tmp/launcher" "$root/bin/njx"
fi
if [ "$bin" != "$root/bin" ]; then
    mv -f "$stage/njx" "$bin/njx"
fi
printf 'Installed %s at %s/njx\n' "$tag" "$bin"

[ "${NJX_NO_MODIFY_PATH:-}" != 1 ] || exit 0
case ":$PATH:" in *":$bin:"*) exit 0 ;; esac
quoted=$(printf '%s' "$bin" | sed "s/'/'\\\\''/g")
line="export PATH='$quoted':\"\$PATH\""
case "${SHELL:-}" in
    */zsh) profile=${ZDOTDIR:-$HOME}/.zshrc ;;
    */bash)
        profile=$HOME/.bashrc
        if [ "$os" = Darwin ]; then
            profile=$HOME/.profile
            if [ -f "$HOME/.bash_profile" ]; then profile=$HOME/.bash_profile
            elif [ -f "$HOME/.bash_login" ]; then profile=$HOME/.bash_login
            fi
        fi ;;
    */fish)
        profile=${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish
        mkdir -p "$(dirname "$profile")"
        line="fish_add_path '$quoted'" ;;
    *) profile=$HOME/.profile ;;
esac
if ! grep -Fqx "$line" "$profile" 2>/dev/null; then
    printf '\n%s\n' "$line" >> "$profile"
    printf 'Updated %s\n' "$profile"
fi
printf 'Open a new shell or run:\n  %s\n' "$line"
)
