"""Run against a changing loopback npm registry and an isolated tool directory."""
import base64
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import threading
import tomllib

BIN = Path(__file__).resolve().parents[1] / "target" / os.getenv("PROFILE", "debug")
EXE = ".exe" if os.name == "nt" else ""
NJX = BIN / ("njx" + EXE)


class Registry(http.server.BaseHTTPRequestHandler):
    files = {}

    def do_GET(self):
        if self.path not in self.files:
            self.send_error(404)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(self.files[self.path])


def publish(name, version, deps=None):
    url = "/npm/" + name
    data = json.loads(Registry.files.get(url, b'{"versions":{}}'))
    command = name.split("/")[-1]
    manifest = dict(name=name, version=version, main="index.js",
                    bin={command: "./index.js"}, dependencies=deps or {})
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        for file, content in [("package.json", json.dumps(manifest)),
                              ("index.js", f'console.log("{version}")')]:
            entry = tarfile.TarInfo("package/" + file)
            entry.size = len(content.encode())
            archive.addfile(entry, io.BytesIO(content.encode()))
    raw = buf.getvalue()
    sri = base64.b64encode(hashlib.sha512(raw).digest()).decode()
    data["versions"][version] = {"dist": {"integrity": "sha512-" + sri}}
    Registry.files[url] = json.dumps(data).encode()
    Registry.files[f"{url}/-/{command}-{version}.tgz"] = raw


def test(root, port):
    env = dict(os.environ, NJX_ROOT=str(root / "tools"), NJX_CACHE_DIR=str(root / "cache"),
               NJX_PROXY=f"http://127.0.0.1:{port}", NANOJS=str(BIN / ("nanojs" + EXE)))

    def run(*args, fails=False, cwd=root):
        result = subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True)
        assert (result.returncode != 0) == fails, (args, result.stdout, result.stderr)
        return (result.stderr if fails else result.stdout).strip()

    manifest = root / "nano.toml"
    manifest.write_text('schema = 1\n[dependencies]\ncli = "npm:@demo/tool@^1"\nother = "^1"\n')
    original = manifest.read_bytes()
    publish("other", "1.0.0")
    publish("nested", "1.0.0")
    publish("@demo/tool", "1.0.0", {"nested": "^1"})
    command = root / "tools/bin" / ("tool" + EXE)
    run(NJX, "install", "cli")
    assert run(command) == "1.0.0"
    lock = root / "nano.lock"
    index = root / "deps/locked/index.njl"
    before = lock.read_bytes(), index.read_bytes()
    publish("@demo/tool", "1.1.0", {"nested": "^1"})
    publish("@demo/tool", "2.0.0")
    publish("other", "1.1.0")
    publish("nested", "1.1.0")
    run(NJX, "install", "cli", fails=True)
    assert run(command) == "1.0.0"
    run(NJX, "install", "--upgrade", "cli")
    assert run(command) == "1.1.0"
    assert (lock.read_bytes(), index.read_bytes()) == before
    run(NJX, "install", "-U", "@demo/tool")
    assert run(command) == "2.0.0"
    assert (lock.read_bytes(), index.read_bytes()) == before

    def versions():
        packages = tomllib.loads(lock.read_text())["package"]
        return {p["source"]: p["version"] for p in packages}

    run(NJX, "sync")
    assert lock.read_bytes() == before[0]
    assert "unknown dependency" in run(NJX, "update", "unknown", fails=True)
    assert lock.read_bytes() == before[0]
    run(NJX, "update", "cli")
    assert versions() == {"npm:@demo/tool": "1.1.0", "npm:other": "1.0.0", "npm:nested": "1.0.0"}
    run(NJX, "sync", "--frozen")
    run(NJX, "update", "nested")
    assert versions() == {"npm:@demo/tool": "1.1.0", "npm:other": "1.0.0", "npm:nested": "1.1.0"}
    publish("nested", "1.2.0")
    run(NJX, "update")
    assert versions() == {"npm:@demo/tool": "1.1.0", "npm:other": "1.1.0", "npm:nested": "1.2.0"}
    assert manifest.read_bytes() == original
    run(NJX, "sync", "--frozen")
    assert run(command) == "2.0.0"

    # A failed refresh must leave the previous lock and installed command usable.
    previous = lock.read_bytes(), index.read_bytes()
    publish("other", "1.2.0")
    Registry.files["/npm/other/-/other-1.2.0.tgz"] = b"invalid"
    assert "integrity mismatch" in run(NJX, "update", fails=True)
    assert (lock.read_bytes(), index.read_bytes()) == previous
    run(NJX, "sync", "--frozen")
    publish("@demo/tool", "2.1.0")
    Registry.files["/npm/@demo/tool/-/tool-2.1.0.tgz"] = b"invalid"
    assert "integrity mismatch" in run(NJX, "install", "-U", "@demo/tool", fails=True)
    assert run(command) == "2.0.0"

    workspace = root / "workspace"
    workspace.mkdir()
    (workspace / "package.json").write_text('{"workspaces":["one","two"]}')
    for member in ("one", "two"):
        publish(member, "1.0.0")
        path = workspace / member
        path.mkdir()
        (path / "package.json").write_text(json.dumps({
            "name": "member-" + member, "dependencies": {"shared": f"npm:{member}@^1"}
        }))
    run(NJX, "sync", cwd=workspace)
    for member in ("one", "two"):
        publish(member, "1.1.0")
    assert "ambiguous dependency" in run(NJX, "update", "shared", cwd=workspace, fails=True)
    run(NJX, "update", "shared", cwd=workspace / "two")
    packages = tomllib.loads((workspace / "nano.lock").read_text())["package"]
    assert {p["source"]: p["version"] for p in packages} == {"npm:one": "1.0.0", "npm:two": "1.1.0"}
    run(NJX, "sync", "--frozen", cwd=workspace)
    print("njx upgrades passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, http.server.HTTPServer(("127.0.0.1", 0), Registry) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test(Path(tmp), server.server_port)
        finally:
            server.shutdown()
