"""Package the checked Android shell. Never upload anything or change an existing web feed."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

MOBILE = Path(__file__).resolve().parents[1] / "apps/mobile"
MAX_BYTES = 64 * 1024 * 1024
PART = re.compile(r"[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*")
SIGN = """
const fs = require("node:fs");
const crypto = require("node:crypto");
const key = crypto.createPrivateKey(fs.readFileSync(process.env.OVIS_UPDATE_KEY_FILE));
const publicKey = crypto.createPublicKey(key);
const der = publicKey.export({format:"der", type:"spki"});
if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1"
    || der.toString("base64") !== process.env.OVIS_UPDATE_PUBLIC_KEY)
  throw Error("Expected the APK's P-256 update key");
const bytes = fs.readFileSync(0);
const signature = crypto.sign("sha256", bytes, key);
if (!crypto.verify("sha256", bytes, publicKey, signature)) throw Error("Signature verification failed");
process.stdout.write(signature.toString("base64"));
"""


def assets(shell):
    if shell.is_symlink() or not shell.is_dir():
        raise ValueError("Run bun run build:web with OVIS_APP_SHELL=bundled first")
    names = {}
    total = 0
    for path in sorted(shell.rglob("*")):
        if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
            raise ValueError("Links are not web assets")
        if path.is_dir():
            continue
        relative = path.relative_to(shell)
        name = relative.as_posix()
        if (not path.is_file() or len(name) > 240
                or not all(PART.fullmatch(part) for part in relative.parts)
                or path.suffix.lower() in {".dex", ".apk", ".so", ".jar", ".class"}):
            raise ValueError(f"Invalid asset {name}")
        total += path.stat().st_size
        names[name] = path
    if total > MAX_BYTES or total < 14 * 1024 * 1024 or len(names) > 4096:
        raise ValueError("Unexpected web shell size")
    if not {"index.html", "render.html", "manifest.webmanifest"} <= names.keys():
        raise ValueError("Incomplete web shell")
    index = names["index.html"].read_text(encoding="utf-8")
    required = set(re.findall(r'\b(?:src|href)="/(assets/[^"?#]+)"', index))
    if ('<meta name="ovis-shell" content="relay" />' not in index
            or len(index.encode()) > 512 * 1024
            or not any(name.endswith(".js") for name in required)
            or not required <= names.keys()):
        raise ValueError("Invalid entry page")
    return names


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--version", required=True, type=int)
    parser.add_argument("--min-apk", required=True, type=int)
    parser.add_argument("--max-apk", required=True, type=int)
    parser.add_argument("--unsigned-test", action="store_true", help="Local JVM testing only")
    args = parser.parse_args()
    if not (0 < args.version <= 2147483647 and 0 < args.min_apk <= args.max_apk <= 2147483647):
        parser.error("Invalid version range")
    destination = args.out / "web"
    if destination.exists():
        parser.error("Use a fresh output folder")
    if not args.unsigned_test and not all(os.environ.get(k) for k in ("OVIS_UPDATE_KEY_FILE", "OVIS_UPDATE_PUBLIC_KEY")):
        parser.error("Set OVIS_UPDATE_KEY_FILE and OVIS_UPDATE_PUBLIC_KEY")
    properties_file = MOBILE / "android/app/hosted-origin.properties"
    properties = properties_file.read_text(encoding="utf-8") if properties_file.exists() else ""
    config = dict(line.split("=", 1) for line in properties.splitlines() if "=" in line)
    origin = config.get("appOrigin", "https://app.ovis.sh")
    if config.get("appShell") == "hosted" or not re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?", origin):
        parser.error("Only a bundled shell with an HTTPS origin can be packaged")
    names = assets(MOBILE / "bundled-shell/shell")
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out) as temp:
        web = Path(temp) / "web"
        web.mkdir()
        archive = web / "archive.zip"
        with ZipFile(archive, "w") as output:
            for name, path in names.items():
                output.writestr(ZipInfo(name), path.read_bytes(), compress_type=ZIP_DEFLATED)
        if archive.stat().st_size > MAX_BYTES:
            raise ValueError("Compressed bundle too large")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        manifest = dict(kind="ovis-android-web-v1", app="sh.ovis.app.webai38", origin=origin,
                        bridge=1, api=1, minApk=args.min_apk, maxApk=args.max_apk,
                        version=args.version, bytes=archive.stat().st_size, sha256=digest)
        raw = (json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n").encode()
        archive.rename(web / (digest + ".zip"))
        (web / "version.json").write_bytes(raw)
        if not args.unsigned_test:
            signature = subprocess.run(["node", "-e", SIGN], input=raw, stdout=subprocess.PIPE, check=True)
            (web / "version.json.sig").write_bytes(signature.stdout)
        web.rename(destination)
        print(f"{destination} {len(names)} files {digest} signed={not args.unsigned_test}")


if __name__ == "__main__":
    main()
