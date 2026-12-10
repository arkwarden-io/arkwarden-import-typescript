#!/usr/bin/env python3
# Copyright 2026 Gabriel Ignat
# SPDX-License-Identifier: Apache-2.0
"""Build the binary npm packages from the archives of a verified ArkWarden
Import release, and pack them into tarballs.

    build_npm.py --version v0.1.0 --archives work/v0.1.0/archives --out dist/npm

For each cloud: six platform packages (@arkwarden/import-<cloud>-<os>-<cpu>, with
the binary and an `os` and `cpu` field, so npm installs only the one that fits)
and the package people run, @arkwarden/import-<cloud>, which has the
launcher and lists the six as optional dependencies. There is no install
script: nothing is downloaded when a package is installed.

Nothing is compiled: the binary is the one in the release archive.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from pkgcommon import (
    BINARY,
    CLOUDS,
    LICENSE_EXPRESSION,
    LICENSE_FILES,
    PACKAGES_URL,
    PLATFORMS,
    ROOT,
    SOURCE_URL,
    Platform,
    Version,
    archive_name,
    parse_version,
    sha256_file,
    source_note,
    unpack,
)

TEMPLATE = ROOT / "npm" / "binary" / "template"


def render(template: str, **values: str) -> str:
    text = (TEMPLATE / template).read_text(encoding="utf-8")
    for key, value in values.items():
        text = text.replace(f"@{key.upper()}@", value)
    return text


def write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def common(version: Version, name: str, description: str, directory: str) -> dict:
    return {
        "name": name,
        "version": version.npm,
        "description": description,
        "license": LICENSE_EXPRESSION,
        "author": "Gabriel Ignat",
        # npm checks this against the repository the provenance names, which is this one, not the source's.
        "repository": {"type": "git", "url": f"git+{PACKAGES_URL}.git"},
        "homepage": PACKAGES_URL,
        "bugs": {"url": f"{SOURCE_URL}/issues"},
        "keywords": ["arkwarden", "terraform", "opentofu", "import"],
        "publishConfig": {"access": "public", "provenance": True},
    }


def copy_licenses(into: Path, licenses: dict[str, Path], note: str) -> None:
    for name, path in licenses.items():
        dest = into / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
    (into / "SOURCE.txt").write_text(note, encoding="utf-8")


def platform_package(
    cloud: str, platform: Platform, version: Version, archive: Path, work: Path
) -> tuple[Path, dict[str, Path], str]:
    name = f"@arkwarden/import-{cloud}-{platform.npm_suffix}"
    pkg = work / name
    with tempfile.TemporaryDirectory(prefix="ak-unpack-") as tmp:
        unpacked = unpack(archive, Path(tmp), platform)
        (pkg / "bin").mkdir(parents=True)
        shutil.copy2(unpacked.binary, pkg / "bin" / f"{BINARY}{platform.exe}")
        (pkg / "bin" / f"{BINARY}{platform.exe}").chmod(0o755)
        note = source_note(version, cloud, platform, sha256_file(archive), sha256_file(unpacked.binary))
        copy_licenses(pkg, unpacked.licenses, note)
        kept = {n: pkg / n for n in LICENSE_FILES}
    (pkg / "README.md").write_text(
        render(
            "README.platform.md.tmpl",
            cloud=cloud,
            suffix=platform.npm_suffix,
            tag=version.tag,
            os=platform.goos,
            cpu=platform.goarch,
        ),
        encoding="utf-8",
    )
    manifest = common(
        version,
        name,
        f"The ArkWarden Import {cloud} binary of {version.tag} for {platform.goos}/{platform.goarch}, unchanged",
        name,
    )
    manifest.update(
        {
            "os": [platform.npm_os],
            "cpu": [platform.npm_cpu],
            "files": ["bin", "LICENSE", "NOTICE", "LICENSES", "SOURCE.txt", "README.md"],
            "preferUnplugged": True,
        }
    )
    write_json(pkg / "package.json", manifest)
    return pkg, kept, note


def main_package(cloud: str, version: Version, work: Path, licenses: dict[str, Path], note: str) -> Path:
    name = f"@arkwarden/import-{cloud}"
    pkg = work / name
    (pkg / "bin").mkdir(parents=True)
    (pkg / "lib").mkdir()
    values = {"cloud": cloud, "tag": version.tag}
    (pkg / "bin" / f"{BINARY}.js").write_text(render("bin/arkwarden-import.js.tmpl", **values), encoding="utf-8")
    (pkg / "bin" / f"{BINARY}.js").chmod(0o755)
    (pkg / "lib" / "index.js").write_text(render("lib/index.js.tmpl", **values), encoding="utf-8")
    (pkg / "lib" / "index.d.ts").write_text(render("lib/index.d.ts.tmpl", **values), encoding="utf-8")
    (pkg / "README.md").write_text(render("README.md.tmpl", **values), encoding="utf-8")
    copy_licenses(
        pkg, licenses, note.replace(note.splitlines()[0], f"ArkWarden Import {version.tag}, {cloud} build", 1)
    )
    manifest = common(
        version,
        name,
        f"ArkWarden Import {version.tag}, {cloud} build: turns existing cloud resources into Terraform or OpenTofu configuration",
        name,
    )
    manifest.update(
        {
            "main": "lib/index.js",
            "types": "lib/index.d.ts",
            "bin": {BINARY: f"bin/{BINARY}.js"},
            "engines": {"node": ">=22"},
            "files": ["bin", "lib", "LICENSE", "NOTICE", "LICENSES", "SOURCE.txt", "README.md"],
            "optionalDependencies": {f"@arkwarden/import-{cloud}-{p.npm_suffix}": version.npm for p in PLATFORMS},
        }
    )
    write_json(pkg / "package.json", manifest)
    return pkg


def pack(pkg: Path, out: Path) -> Path:
    result = subprocess.run(
        ["npm", "pack", "--silent", "--ignore-scripts", "--pack-destination", str(out)],
        cwd=pkg,
        check=True,
        capture_output=True,
        text=True,
    )
    return out / result.stdout.strip().splitlines()[-1]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", required=True, help="the release, such as v0.1.0 or v0.1.0-rc.1")
    parser.add_argument("--archives", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=ROOT / "dist" / "npm")
    parser.add_argument("--clouds", default=",".join(CLOUDS))
    parser.add_argument("--platforms", help="only these, as goos/goarch (default: all six)")
    args = parser.parse_args()

    version = parse_version(args.version)
    clouds = args.clouds.split(",")
    if set(clouds) - set(CLOUDS):
        parser.error(f"unknown clouds: {sorted(set(clouds) - set(CLOUDS))}")
    platforms = [p for p in PLATFORMS if not args.platforms or f"{p.goos}/{p.goarch}" in args.platforms.split(",")]
    args.out = args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ak-npm-") as tmp:
        work = Path(tmp)
        for cloud in clouds:
            licenses: dict[str, Path] = {}
            note = ""
            for platform in platforms:
                archive = args.archives / archive_name(version, cloud, platform)
                if not archive.is_file():
                    print(f"missing {archive}", file=sys.stderr)
                    return 1
                pkg, kept, note = platform_package(cloud, platform, version, archive, work)
                licenses = licenses or kept
                tarball = pack(pkg, args.out)
                print(f"{tarball.name}  {tarball.stat().st_size / 1e6:.1f} MB")
            main_pkg = main_package(cloud, version, work, licenses, note)
            tarball = pack(main_pkg, args.out)
            print(f"{tarball.name}  {tarball.stat().st_size / 1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
