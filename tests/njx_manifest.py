"""Offline end-to-end checks for schema 1, tagged Git and explicit binary installs."""
import functools
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading

BIN = Path(__file__).resolve().parents[1] / "target" / os.getenv("PROFILE", "debug")
EXE = ".exe" if os.name == "nt" else ""
NJX = BIN / ("njx" + EXE)
NANO = BIN / ("nanojs" + EXE)


def test(root):
    project = root / "project"
    project.mkdir()
    env = dict(os.environ, NJX_ROOT=str(root / "tools"), NJX_CACHE_DIR=str(root / "cache"))

    def run(*args, cwd=project, fails=False):
        result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True)
        assert (result.returncode != 0) == fails, (args, result.stdout, result.stderr)
        return (result.stderr if fails else result.stdout).strip()

    toml = project / "nano.toml"
    shadow = project / "package.json"
    toml.write_text('''schema = 1
bin = "./entry.js"
[package]
name = "demo"
version = "1.2.0"
repository = "gh:Owner/different"
[[package.retract]]
version = "1.1.0"
reason = "withdrawn"
[imports]
"#local" = "./local.js"
[metadata.tool]
nested = { value = 1 }
''')
    (project / "local.js").write_text("export default 42")
    (project / "bad.js").write_text("export default 99")
    entry = 'import value from "#local"; console.log(value)'
    (project / "entry.js").write_text(entry)
    (project / "entry.ts").write_text(entry)
    for invalid in ['{"type":"module","imports":{"#local":"./bad.js"}}', "{"]:
        shadow.write_text(invalid)
        assert run(NANO, "entry.js") == "42"
        assert run(NJX, "run", "entry.js") == "42"
        assert run(NJX, "run", "entry.ts") == "42"
        assert run(NJX, "bin", "demo") == "42"
        assert shadow.read_text() == invalid
    run(NJX, "pack")
    doc = json.loads((project / "nano-release.json").read_bytes())
    assert doc["name"] == doc["repository"] == "git:github.com/Owner/different.git"
    assert doc["archive"]["file"] == "demo-1.2.0.njp"
    assert doc["retract"] == [{"version": "1.1.0", "reason": "withdrawn"}]
    (project / "cli.1").write_text("manual")
    (project / "demo.bash").write_text("completion")
    toml.write_text(toml.read_text().replace('bin = "./entry.js"', "") + '''
[bin.demo]
entry = "./cli.ts"
default = true
bundle = true
define = { ANSWER = "42" }
runtime_flags = { disallow_code_generation = true }
man = "./cli.1"
completions = { bash = "./demo.bash" }
[release]
artifacts = ["binaries", "checksums"]
provenance = false
[release.installers]
''' + ("powershell = true\n" if EXE else "shell = true\n"))
    (project / "cli.ts").write_text('''
import local from "#local";
let guarded = false;
try { eval("1") } catch { guarded = true }
console.log(local, ANSWER, guarded);
''')
    assert run(NJX, "bin", ".") == "42 42 true"
    run("git", "init", "-q")
    run("git", "add", "nano.toml", "package.json", "cli.ts", "local.js", "cli.1", "demo.bash")
    run("git", "-c", "user.name=fixture", "-c", "user.email=test@example.org", "commit", "-qm", "release")
    run("git", "tag", "v1.2.0")
    env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{project.as_uri()}.insteadOf",
               GIT_CONFIG_VALUE_0="https://github.com/Owner/different.git")
    client = root / "client"
    client.mkdir()
    run(NJX, "install", "gh:Owner/different@^1", cwd=client)
    assert run(root / "tools/bin" / ("demo" + EXE), cwd=client) == "42 42 true"
    release = root / "release"
    run(NJX, "release", "--out-dir", release)
    doc = json.loads((release / "nano-release.json").read_bytes())
    assert (release / ("install.ps1" if EXE else "install.sh")).is_file()
    mirror = root / "mirror/git/github.com/Owner/different.git/@v"
    mirror.mkdir(parents=True)
    (mirror / "list").write_text("1.2.0\n")
    item = next(iter(doc["binaries"].values()))
    asset = release / item["file"]
    assert item["sha256"] in (release / "SHA256SUMS.txt").read_text()
    shutil.copy(release / "nano-release.json", mirror / "1.2.0.json")
    archive = mirror / ("1.2.0." + asset.name)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(root / "mirror"))
    with http.server.HTTPServer(("127.0.0.1", 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env.update(NJX_ROOT=str(root / "prebuilt"), NJX_PROXY=f"http://127.0.0.1:{server.server_port}")
        # Consume the independently packed source before testing the binary-only release.
        client_manifest = client / "nano.toml"
        client_manifest.write_text('schema = 1\n[dependencies]\napp = { gh = "Owner/different", version = "^1" }\n')
        shutil.copy(project / "demo-1.2.0.njp", mirror / "1.2.0.njp")
        source_doc = json.loads((project / "nano-release.json").read_bytes())
        bad = dict(source_doc, repository="git:github.com/Owner/other.git")
        (mirror / "1.2.0.json").write_text(json.dumps(bad))
        assert "identity mismatch" in run(NJX, "sync", cwd=client, fails=True)
        (mirror / "1.2.0.json").write_text(json.dumps(source_doc))
        run(NJX, "sync", cwd=client)
        run(NJX, "sync", "--frozen", cwd=client)
        assert run(NJX, "bin", "demo", cwd=client) == "42"
        shutil.copy(release / "nano-release.json", mirror / "1.2.0.json")
        archive.write_bytes(b"bad")
        args = [NJX, "install", "--prebuilt", "gh:Owner/different@1.2.0"]
        assert "integrity mismatch" in run(*args, cwd=client, fails=True)
        shutil.copy(asset, archive)
        run(*args, cwd=client)
        assert run(root / "prebuilt/bin" / ("demo" + EXE), cwd=client) == "42 42 true"
        server.shutdown()
    print("njx manifest passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        test(Path(tmp))
