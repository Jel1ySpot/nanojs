#!/usr/bin/env bash
# Transformed entry points must leave watched source directories untouched.
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
work=$(mktemp -d)
trap 'chmod -R u+w "$work"; rm -rf "$work"' EXIT
export NJX_CACHE_DIR="$work/cache" NJX_ROOT="$work/tools"
mkdir -p "$work/project/src"
cd "$work/project"
printf 'schema = 1\n' > nano.toml
echo 'export const answer = 42' > src/dep.mjs
cat > src/entry.ts <<'TS'
import { answer } from "./dep.mjs";
const value: number = answer;
if (!process.argv[1].replaceAll("\\", "/").endsWith("/src/entry.ts") || !import.meta.url.endsWith("/src/entry.ts"))
    throw new Error("incorrect entry path");
console.log(value, process.argv[2]);
TS
echo 'throw new Error("typed failure" as string)' > src/fail.ts
sed 's/entry\.ts/entry.mts/g' src/entry.ts > src/entry.mts
for ext in tsx jsx; do
    cat > "src/view.$ext" <<'JSX'
import { answer } from "./dep.mjs";
const React = { createElement: (tag, options) => tag + options.value };
console.log(<item value={answer} />, process.argv[1].split(/[\\/]/).pop());
JSX
done
chmod -R a-w .
# Also detect a transient create/unlink when run by a privileged test user.
before=$(stat -c %y src 2>/dev/null || stat -f %m src)
test "$(njx run src/entry.ts hello)" = "42 hello"
test "$(njx run src/entry.mts hello)" = "42 hello"
for ext in tsx jsx; do
    test "$(njx run "src/view.$ext")" = "item42 view.$ext"
done
if njx run src/fail.ts 2>"$work/error"; then exit 1; fi
grep -q 'typed failure' "$work/error"
grep -Eq 'src[\\/]fail\.ts' "$work/error"
test "$before" = "$(stat -c %y src 2>/dev/null || stat -f %m src)"
test ! -e nano.lock && test ! -e deps
test "$(find . -type f | wc -l)" -eq 7
echo "njx read-only run passed"
