"""Create or verify a signed, private Windows + Android release index. No network I/O."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
from zipfile import ZipFile

# Same ECDSA scheme and operator configuration as both component manifests.
AUTH = """
const fs = require("node:fs"), c = require("node:crypto");
const pub = c.createPublicKey({ key: Buffer.from(process.env.OVIS_UPDATE_PUBLIC_KEY, "base64"), format: "der", type: "spki" });
if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails.namedCurve !== "prime256v1") throw Error("Expected P-256");
const bytes = fs.readFileSync(0);
const sig = process.argv[1] === "sign"
  ? c.sign("sha256", bytes, c.createPrivateKey(fs.readFileSync(process.env.OVIS_UPDATE_KEY_FILE)))
  : Buffer.from(fs.readFileSync(process.argv[1], "utf8").trim(), "base64");
if (!c.verify("sha256", bytes, pub, sig)) throw Error("Invalid release signature");
process.stdout.write(sig.toString("base64") + "\\n");
"""


def authenticate(data, signature=None):
    return subprocess.run(["node", "-e", AUTH, str(signature.resolve()) if signature else "sign"],
                          input=data, stdout=subprocess.PIPE, check=True, timeout=20).stdout


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(chunk)
    return sha.hexdigest()


def artifact(path):
    with path.open("rb") as stream:
        return dict(file=path.name, sha256=digest(stream), bytes=path.stat().st_size)


def windows(path):
    with ZipFile(path) as archive:
        files = archive.namelist()
        manifests = [n for n in files if re.fullmatch(r"[^/]+/ovis-package.json", n)]
        require(len(manifests) == 1 and len(set(files)) == len(files), "Ambiguous Windows archive")
        manifest = json.loads(archive.read(manifests[0]))
        root = manifests[0].rsplit("/", 1)[0] + "/"
        build = json.loads(archive.read(root + "dist/build.json"))
        require(manifest["schema"] == 1 and manifest["platform"] == "windows-x64" and manifest["protocol"] == 1,
                "Incompatible Windows package")
        require(build == dict(version=manifest["version"], revision=manifest["revision"], dirty=False)
                and re.fullmatch("[a-f0-9]{40}", build["revision"])
                and all(manifest["components"][k] == build["version"] for k in ("cli", "web", "server")),
                "Windows release metadata mismatch")
        binary = manifest["binary"]
        require(binary["file"] == "ovis-server.exe" and archive.getinfo(root + binary["file"]).file_size == binary["size"],
                "Unexpected Windows binary")
        with archive.open(root + binary["file"]) as stream:
            require(digest(stream) == binary["sha256"], "Windows executable digest mismatch")
    return build, dict(**artifact(path), protocol=manifest["protocol"], serverSha256=binary["sha256"])


def component(folder, web=False):
    data = (folder / "version.json").read_bytes()
    authenticate(data, folder / "version.json.sig")
    info = json.loads(data)
    name = info["sha256"] + ".zip" if web else info["apk"]
    require(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(apk|zip)", name), "Invalid file name")
    path = folder / name
    require(not path.is_symlink() and artifact(path) == dict(file=name, bytes=info["bytes"], sha256=info["sha256"]),
            "Artifact size or digest mismatch")
    return info, path


def web_floor(archive, apk, version, legacy):
    name = "assets/ovis-bundled-web-version.txt"
    if legacy and apk in (123644, 123645, 123646) and name not in archive.namelist():
        return None
    require(archive.namelist().count(name) == 1 and type(version) is int and version > 0
            and archive.read(name) == str(version).encode("ascii"), "Bundled web version mismatch")
    return version


def create(win, feed, legacy=False):
    build, host = windows(win)
    apk, package = component(feed)
    web, bundle = component(feed / "web", True)
    require(apk["format"] == "ovis-beta-apk-v1" and apk["packageName"] == web["app"] == "sh.ovis.app.webai38"
            and web["kind"] == "ovis-android-web-v1" and web["api"] == web["bridge"] == 1
            and web["minApk"] <= apk["versionCode"] <= web["maxApk"], "Incompatible Android package")
    with ZipFile(package) as app, ZipFile(bundle) as shell:
        floor = web_floor(app, apk["versionCode"], web["version"], legacy)
        require(json.loads(shell.read("build.json")) == build, "Windows and Android build revisions differ")
        prefix = "assets/shell/"
        names = [n[len(prefix):] for n in app.namelist() if n.startswith(prefix) and not n.endswith("/")]
        require(sorted(names) == sorted(shell.namelist()) and len(names) == len(set(names)), "Asset list mismatch")
        for name in names:
            require(app.read(prefix + name) == shell.read(name), "Shell asset mismatch")
    result = dict(format="ovis-private-release-v1", build=build, windows=host, android=apk, web=web)
    if floor is not None:
        result["bundledWebVersion"] = floor
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--windows", type=Path, required=True)
    parser.add_argument("--android", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--legacy", action="store_true", help="Verify pre-floor indexes for APK 123644–123646 only")
    args = parser.parse_args()
    require(not args.legacy or args.verify, "Legacy mode only permits verification")
    release = create(args.windows, args.android, args.legacy)
    data = (json.dumps(release, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf8")
    index, sig = args.out / "release.json", args.out / "release.json.sig"
    if args.verify:
        snapshot = index.read_bytes()
        authenticate(snapshot, sig)
        require(snapshot == data, "Release index mismatch")
    else:
        signature = authenticate(data)
        args.out.mkdir(parents=True, exist_ok=False)
        index.write_bytes(data)
        sig.write_bytes(signature)
    print(release["build"]["revision"], release["android"]["versionCode"], release["web"]["version"])


if __name__ == "__main__":
    main()
