# Node.js v24.24.0

`test.tar.xz` contains the full upstream `test/` tree, including fixtures and
common helpers. `LICENSE` comes from the same source release. Both are test
inputs only. See [the runner](../../tests/node-suite/run.py).

To verify the source and compare the archived files on Linux with GNU tar and xz,
run from the repository root.

```sh
work=$(mktemp -d)
curl -fSL https://nodejs.org/dist/v24.24.0/node-v24.24.0.tar.xz -o "$work/node.tar.xz"
echo "8ee4652b61182ed3770d20d2d2e3ac9cdab571328ebd3f0289359ae2392fbbdd  $work/node.tar.xz" | sha256sum -c -
tar -xJf "$work/node.tar.xz" -C "$work" node-v24.24.0/test node-v24.24.0/LICENSE
mkdir "$work/vendor"
tar -xJf vendor/node/test.tar.xz -C "$work/vendor"
diff -qr "$work/node-v24.24.0/test" "$work/vendor/test"
cmp "$work/node-v24.24.0/LICENSE" vendor/node/LICENSE
tar -C "$work/node-v24.24.0" --sort=name --owner=0 --group=0 --numeric-owner -cJf "$work/repacked.tar.xz" test
cmp "$work/repacked.tar.xz" vendor/node/test.tar.xz
```
