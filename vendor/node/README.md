# Node.js v24.22.3

`test.tar.xz` contains the full upstream `test/` tree, including fixtures and
common helpers. `LICENSE` comes from the same source release. Both are test
inputs only. See [the runner](../../tests/node-suite/run.py).

To verify the source and compare the archived files on Linux with GNU tar and xz,
run from the repository root.

```sh
work=$(mktemp -d)
curl -fSL https://nodejs.org/dist/v24.22.3/node-v24.22.3.tar.xz -o "$work/node.tar.xz"
echo "48ca3aa8a9b02133356922ef4fc80200e00598c80a4ef446f7c39a459222593d  $work/node.tar.xz" | sha256sum -c -
tar -xJf "$work/node.tar.xz" -C "$work" node-v24.22.3/test node-v24.22.3/LICENSE
mkdir "$work/vendor"
tar -xJf vendor/node/test.tar.xz -C "$work/vendor"
diff -qr "$work/node-v24.22.3/test" "$work/vendor/test"
cmp "$work/node-v24.22.3/LICENSE" vendor/node/LICENSE
```
