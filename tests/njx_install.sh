#!/bin/sh
# Simulate two GitHub releases without networking or a Rust build.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home dir" NJX_NO_MODIFY_PATH=1
unset NJX_ROOT NJX_INSTALL_DIR
export PATH="$tmp/mock:$PATH"
mkdir -p "$tmp/mock" "$tmp/scripts" "$HOME/.local/bin"
cp scripts/install.sh "$tmp/scripts/"
cd "$tmp"
cat > mock/curl <<'EOF'
#!/bin/sh
for url do :; done
cat "${url##*/}"
EOF
chmod +x mock/curl
case $(uname -s) in
    Darwin) os=apple-darwin ;;
    *) os=unknown-linux-gnu ;;
esac
case $(uname -m) in
    arm64|aarch64) arch=aarch64 ;;
    *) arch=x86_64 ;;
esac
launcher="$HOME/.local/bin/njx"
echo legacy > "$launcher"
for sha in aaaaaaa bbbbbbb; do
    tag=njx-alpha-1.0.0-$sha
    name=$tag-$arch-$os-release
    mkdir "$name"
    printf '#!/bin/sh\n[ "$1" = --version ] && echo "njx 1.0.0" || echo "%s $1"\n' "$sha" > "$name/njx"
    tar -czf "$name.tar.gz" "$name/njx"
    printf 'njx=1.0.0\nnjx_sha=%s\n' "$sha" > LATEST_VERSION
    echo "bad  $name.tar.gz" > SHA256SUMS.txt
    if sh scripts/install.sh; then exit 1; fi
    if [ "$sha" = bbbbbbb ]; then
        [ "$("$launcher" test)" = 'aaaaaaa test' ]
    fi
    if command -v sha256sum >/dev/null; then
        sha256sum "$name.tar.gz" > SHA256SUMS.txt
    else
        shasum -a 256 "$name.tar.gz" > SHA256SUMS.txt
    fi
    sh scripts/install.sh
    sh scripts/install.sh
    [ -L "$launcher" ]
    [ "$("$launcher" 'two words')" = "$sha two words" ]
    [ "$("$HOME/.njx/bin/njx" test)" = "$sha test" ]
done
[ -x "$HOME/.njx/versions/njx-alpha-1.0.0-aaaaaaa/njx" ]
