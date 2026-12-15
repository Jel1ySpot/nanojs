#!/usr/bin/env bash
# Check both direct Intl dependencies and transitive paths through URL and DNS.
set -euo pipefail
cd "$(dirname "$0")/.."

runtime_tree() {
    cargo tree --locked -p nanojs --edges normal,build --prefix none "$@" |
        cut -d' ' -f1 | sort -u
}

check_preset() {
    local actual
    actual="$(cargo tree --locked -p nanojs --no-default-features --features "$1" \
        --depth 0 --prefix none --format '{f}')"
    if [[ "$actual" != "$2" ]]; then
        echo "unexpected features for $1: $actual (expected $2)" >&2
        exit 1
    fi
}

check_preset minimal async-io,minimal,std-api
check_preset no-node async-io,minimal,no-node,std-api,winter-tc

for features in default minimal no-node node winter-tc node,winter-tc,wasm async-io std-api none; do
    options=()
    if [[ "$features" != default ]]; then
        options+=(--no-default-features)
        if [[ "$features" != none ]]; then
            options+=(--features "$features")
        fi
    fi
    system="$(runtime_tree "${options[@]}")"
    if grep -Ex 'icu(_.*)?|fixed_decimal|writeable|jiff(-.*)?|zerovec|litemap|tinystr|yoke' <<<"$system"; then
        echo "unexpected embedded Intl dependency for $features" >&2
        exit 1
    fi
done

for features in full no-node,icu4x node,icu4x winter-tc,icu4x; do
    embedded="$(runtime_tree --depth 1 --no-default-features --features "$features")"
    for dependency in icu fixed_decimal writeable jiff; do
        grep -qx "$dependency" <<<"$embedded" || {
            echo "missing $dependency for $features" >&2
            exit 1
        }
    done
done

echo 'Intl dependency checks passed'
