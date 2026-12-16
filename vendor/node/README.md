# Node.js v24.24.0

`test.tar.xz` contains the full upstream `test/` tree, including fixtures and
common helpers. `support.tar.xz` supplies the upstream files that tests read
outside `test/`, including the npm distribution, benchmark scripts, manuals,
and release metadata. Both archives and `LICENSE` come from the same source
release and are test inputs only. See [the runner](../../tests/node-suite/run.py).

To verify the source and compare the archived files on Linux with GNU tar and xz,
run from the repository root.

```bash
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
mkdir "$work/support"
tar -xJf "$work/node.tar.xz" -C "$work/support" --strip-components=1 \
  node-v24.24.0/{benchmark,CHANGELOG.md,deps/{acorn/acorn/package.json,corepack/package.json,undici/src/package.json,npm,v8/src/objects/intl-objects.h},doc/{api/cli.md,node.1,changelogs/CHANGELOG_V24.md,contributing/internal-api.md},src/{node_options.cc,node_version.h},tools/{icu/icu_versions.json,test.py,utils.py}}
tar -C "$work/support" --mtime=@0 --sort=name --owner=0 --group=0 --numeric-owner -cJf "$work/support.tar.xz" CHANGELOG.md benchmark deps doc src tools
cmp "$work/support.tar.xz" vendor/node/support.tar.xz
```
