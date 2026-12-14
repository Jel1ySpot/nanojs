#!/usr/bin/env bash
set -eu
mkdir -p target/node-suite
exec bwrap --unshare-net --unshare-pid --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
    --bind "$PWD/target/node-suite" "$PWD/target/node-suite" python3 tests/node-suite/run.py "$@"
