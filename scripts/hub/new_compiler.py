#!/usr/bin/env python3
"""Finds the newest YotsubaShader on NuGet and moves the Hub to it.

  new_compiler.py find           prints version=X.Y.Z, or version= when the Hub already has the newest one
  new_compiler.py apply X.Y.Z    writes that version in the Hub, raises the Hub's own version and prints hub=A.B.C

The packages of a release reach NuGet one by one, so a version only counts when every package the Hub uses has it.
"""
import json
import pathlib
import re
import subprocess
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[2]
PROJECT = ROOT / "Apps/YotsubaShader.Hub/YotsubaShader.Hub.csproj"
PROPS = ROOT / "Directory.Build.props"
STABLE = re.compile(r"\d+\.\d+\.\d+")


def key(version):
    return tuple(int(n) for n in version.split("."))


def read(path, tag):
    return re.search(rf"<{tag}>([^<]+)</{tag}>", path.read_text(encoding="utf-8"))[1]


def write(path, tag, value):
    text = path.read_bytes().decode("utf-8")
    path.write_bytes(re.sub(rf"(<{tag}>)[^<]+(</{tag}>)", rf"\g<1>{value}\g<2>", text, count=1).encode("utf-8"))


def published(package):
    with urllib.request.urlopen(f"https://api.nuget.org/v3-flatcontainer/{package.lower()}/index.json", timeout=30) as r:
        return {v for v in json.load(r)["versions"] if STABLE.fullmatch(v)}


def find():
    packages = re.findall(r'Include="([^"]+)" Version="\[?\$\(YotsubaVersion\)\]?"', PROJECT.read_text(encoding="utf-8"))
    if not packages:
        raise SystemExit("No package of the Hub uses $(YotsubaVersion)")
    newest = max(set.intersection(*(published(p) for p in packages)), key=key)
    return newest if key(newest) > key(read(PROJECT, "YotsubaVersion")) else ""


def apply(version):
    if not STABLE.fullmatch(version):
        raise SystemExit(f"Expected X.Y.Z, got {version!r}")
    write(PROJECT, "YotsubaVersion", version)
    tags = set(subprocess.run(["git", "tag", "--list", "v*"], cwd=ROOT, check=True, capture_output=True, text=True).stdout.split())
    major, minor, patch = key(read(PROPS, "Version"))
    while f"v{major}.{minor}.{patch}" in tags:
        patch += 1
    hub = f"{major}.{minor}.{patch}"
    write(PROPS, "Version", hub)
    return hub


if __name__ == "__main__":
    if sys.argv[1:] == ["find"]:
        print(f"version={find()}")
    elif len(sys.argv) == 3 and sys.argv[1] == "apply":
        print(f"hub={apply(sys.argv[2])}")
    else:
        raise SystemExit(__doc__)
