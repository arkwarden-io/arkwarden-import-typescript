#!/usr/bin/env python3
# Copyright 2026 Gabriel Ignat
# SPDX-License-Identifier: Apache-2.0
"""Put one release's version in every package of this repository.

    set_version.py v0.1.0-rc.1     # rewrite the files
    set_version.py --check         # fail if the files don't agree on one version

The packages follow the ArkWarden Import release (lockstep): the binary
packages and the types have its version, and so does the client, which also
needs the types at exactly that version and a binary of the same minor
release. The files are the ones a person edits, so nothing is generated.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

from pkgcommon import ROOT, Version, parse_version

PACKAGE_JSONS = [ROOT / "npm" / "types" / "package.json", ROOT / "npm" / "client" / "package.json"]


def stamp_package_json(text: str, v: Version) -> str:
    """Edit the text, so that the file keeps the way it is written."""
    text = re.sub(r'(?m)^(  "version": )"[^"]*"', rf'\1"{v.npm}"', text)
    text = re.sub(r'("@arkwarden/import-types": )"[^"]*"', rf'\1"{v.npm}"', text)
    return re.sub(r'("@arkwarden/import-(?:aws|azure|google)": )"~[^"]*"', rf'\1"~{v.npm}"', text)


def stamp_all(v: Version) -> dict[Path, str]:
    out: dict[Path, str] = {}
    for path in PACKAGE_JSONS:
        out[path] = stamp_package_json(path.read_text(encoding="utf-8"), v)
    return out


def current() -> Version:
    match = re.search(r'(?m)^  "version": "([^"]*)"', PACKAGE_JSONS[0].read_text(encoding="utf-8"))
    assert match
    return parse_version(match.group(1))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("version", nargs="?", help="the release, such as v0.1.0 or v0.1.0-rc.1")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check == bool(args.version):
        parser.error("give a version, or --check")
    target = current() if args.check else parse_version(args.version)
    files = stamp_all(target)
    stale = [p for p, text in files.items() if p.read_text(encoding="utf-8") != text]
    if args.check:
        if stale:
            print(
                "these files do not agree on "
                + target.npm
                + ":\n"
                + "\n".join(f"  {p.relative_to(ROOT)}" for p in stale),
                file=sys.stderr,
            )
            return 1
        print(f"all packages are at {target.npm}")
        return 0
    for path in stale:
        path.write_text(files[path], encoding="utf-8", newline="\n")
    print(f"set {target.tag}: npm {target.npm}; changed {len(stale)} files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
