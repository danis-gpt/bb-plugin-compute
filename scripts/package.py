"""Package only reviewed source, docs and built entry points. Run after npm ci."""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import zipfile

base = Path(__file__).resolve().parent.parent
os.chdir(base)
bb = os.environ.get("BB_BIN", "bb")
if subprocess.check_output([bb, "--version"], text=True).strip() != "0.52.0":
    raise RuntimeError("Use BB 0.52.0")
for command in (["npm", "run", "typecheck"], ["npm", "test"], [bb, "plugin", "build", "."]):
    subprocess.run(command, check=True)

files = """
.gitignore package.json package-lock.json tsconfig.json README.md README.ru.md VERIFICATION.md
LICENSE THIRD_PARTY_NOTICES.txt PLUGIN_OVERVIEW.md screenshots/thread.png
scripts/test-bb.sh scripts/package.py
test/compute.test.ts test/integration.mjs
src/contract.ts src/protocol.ts src/files.ts src/queue.ts src/server.ts
src/worker.ts src/host.ts src/orbit.ts src/app.tsx src/ui.tsx
dist/package.json dist/host.js dist/host.meta.json dist/server.js dist/server.meta.json
dist/app.js dist/app.meta.json dist/app.css
""".split()
version = json.loads(Path("package.json").read_text())["version"]
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise ValueError("Invalid version")
for target in ("host", "app", "server"):
    meta = json.loads(Path(f"dist/{target}.meta.json").read_text())
    if (meta["pluginId"], meta["pluginVersion"]) != ("compute", version):
        raise ValueError("Mismatching build")
if hashlib.sha256(Path("dist/host.js").read_bytes()).hexdigest() != json.loads(
    Path("dist/host.meta.json").read_text()
)["artifactDigest"]:
    raise ValueError("Mismatching host digest")

name = f"bb-compute-{version}"
artifacts = Path("artifacts")
artifacts.mkdir(exist_ok=True)
archive = artifacts / (name + ".zip")
temporary = archive.with_suffix(".tmp")
try:
    with zipfile.ZipFile(temporary, "w") as bundle:
        for string in sorted(files):
            path = Path(string)
            if path.resolve() != base / path or not path.is_file():
                raise ValueError("Unexpected file: " + string)
            data = path.read_bytes()
            if re.search(rb"/home/[a-z0-9_.-]+/|/tmp/bbc\.[a-zA-Z0-9]{8}|-----BEGIN [\w ]*PRIVATE KEY|bbd[eh]_[a-zA-Z0-9_-]{24}|dc1\.[0-9a-f]{32}\.|host_[a-z0-9]{10}\b", data):
                raise ValueError("Possible local state: " + string)
            entry = zipfile.ZipInfo(name + "/" + string)
            entry.create_system = 3
            entry.external_attr = (0o100755 if string.endswith(".sh") else 0o100644) << 16
            bundle.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    temporary.replace(archive)
finally:
    temporary.unlink(missing_ok=True)
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n")
print(archive, digest)
