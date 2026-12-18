"""Check physical npm resources with the runtime and njx built for this host."""
import os
from pathlib import Path
import subprocess
import tempfile


def check(bin_dir):
    with tempfile.TemporaryDirectory(prefix="njx paths 中文 ") as tmp:
        root = Path(tmp)
        package = root / "lib"
        assets = package / "data"
        assets.mkdir(parents=True)
        (assets / "answer.txt").write_text("42")
        (root / "nano.toml").write_text('schema=1\n[dependencies]\nlib={path="lib"}\n')
        (package / "package.json").write_text(
            '{"name":"lib","exports":{".":{"import":"./index.mjs","require":"./index.cjs"},'
            '"./data/*":"./data/*"}}'
        )
        (package / "index.cjs").write_text("""
            const assert = require('node:assert/strict');
            const path = require('node:path');
            const file = require.resolve('./data/answer.txt');
            assert.equal(file, path.join(__dirname, 'data', 'answer.txt'));
            assert.equal(file, require.resolve('lib/data/answer.txt'));
            module.exports = file;
        """)
        (package / "index.mjs").write_text("""
            import assert from 'node:assert/strict';
            import { fileURLToPath } from 'node:url';
            import path from 'node:path';
            import file from './index.cjs';
            assert.equal(import.meta.filename, fileURLToPath(import.meta.url));
            assert.equal(import.meta.dirname, path.dirname(import.meta.filename));
            assert.equal(import.meta.resolve('lib'), import.meta.url);
            assert.equal(fileURLToPath(import.meta.resolve('lib/data/answer.txt')), file);
            assert.equal(file, path.join(import.meta.dirname, 'data', 'answer.txt'));
            export default file;
        """)
        (root / "main.mjs").write_text("""
            import file from 'lib';
            import assert from 'node:assert/strict';
            import fs from 'node:fs';
            import path from 'node:path';
            assert.equal(fs.readFileSync(file, 'utf8'), '42');
            assert.equal(path.resolve(file, '../../..'), path.resolve('home/cache/src'));
        """)
        env = dict(os.environ, NJX_ROOT=str(root / "home"),
                   PATH=str(bin_dir) + os.pathsep + os.environ["PATH"])
        for key in ["NJX_CACHE_DIR", "NJX_SRC_CACHE"]:
            env.pop(key, None)
        for program, arg in [("njx", "sync"), ("nanojs", "main.mjs")]:
            subprocess.run([bin_dir / program, arg], env=env, cwd=root, check=True)


if __name__ == "__main__":
    check(Path("target", os.getenv("PROFILE", "debug")).resolve())
