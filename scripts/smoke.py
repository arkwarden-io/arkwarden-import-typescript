#!/usr/bin/env python3
# Copyright 2026 Gabriel Ignat
# SPDX-License-Identifier: Apache-2.0
"""Install the built packages in a clean environment on this machine and run them.

    smoke.py --tarballs dist/npm --cloud aws

Checks that `arkwarden-import version --format json` runs through the launcher
the package installs, that it speaks contract 1 and the cloud asked for, and
that the typed client in the same project finds the binary and reads the same
version. The install runs with --ignore-scripts, which is how security-minded
users install: nothing may depend on an install script.

Used by the release workflow on every platform it publishes for, and by CI on
a test release (a stand-in binary) on Linux, macOS and Windows.
"""

from __future__ import annotations

import argparse
import json
import platform
import subprocess
import sys
import tempfile
from pathlib import Path

from pkgcommon import PLATFORMS, Platform


def host() -> Platform:
    machine = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]
    goos = {"linux": "linux", "darwin": "darwin", "win32": "windows"}[sys.platform]
    return next(p for p in PLATFORMS if (p.goos, p.goarch) == (goos, machine))


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess[str]:
    print("+", " ".join(cmd), flush=True)
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kwargs)


def check_version(output: str, cloud: str) -> None:
    info = json.loads(output)
    assert info["contract"] == 1, info
    assert info["cloud"] == [cloud], info


def smoke_npm(tarballs: Path, cloud: str) -> None:
    here = host()
    shell = sys.platform == "win32"
    with tempfile.TemporaryDirectory(prefix="ak-smoke-") as tmp:
        project = Path(tmp)
        # npm names the tarball of @scope/name scope-name-version.tgz: @arkwarden/import-aws is arkwarden-import-aws-<version>.tgz
        platform_packages = {
            f"@arkwarden/import-{cloud}-{p.npm_suffix}": next(
                tarballs.glob(f"arkwarden-import-{cloud}-{p.npm_suffix}-*.tgz")
            )
            for p in PLATFORMS
        }
        main = next(tarballs.glob(f"arkwarden-import-{cloud}-[0-9]*.tgz"))
        client = next(tarballs.glob("arkwarden-import-[0-9]*.tgz"), None)
        types = next(tarballs.glob("arkwarden-import-types-[0-9]*.tgz"), None)
        dependencies = {f"@arkwarden/import-{cloud}": f"file:{main.as_posix()}"}
        overrides = {name: f"file:{path.as_posix()}" for name, path in platform_packages.items()}
        if client and types:
            dependencies["@arkwarden/import"] = f"file:{client.as_posix()}"
            overrides["@arkwarden/import-types"] = f"file:{types.as_posix()}"
        (project / "package.json").write_text(
            json.dumps(
                {
                    "name": "smoke",
                    "version": "1.0.0",
                    "type": "module",
                    "dependencies": dependencies,
                    "overrides": overrides,
                }
            )
        )
        run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=project, shell=shell)
        installed = sorted(
            p.name for p in (project / "node_modules" / "@arkwarden").iterdir() if p.name.startswith(f"import-{cloud}-")
        )
        assert installed == [f"import-{cloud}-{here.npm_suffix}"], installed
        launcher = project / "node_modules" / ".bin" / ("arkwarden-import.cmd" if shell else "arkwarden-import")
        check_version(run([str(launcher), "version", "--format", "json"], cwd=project, shell=shell).stdout, cloud)
        if client and types:
            script = (
                "import { createClient } from '@arkwarden/import';\n"
                f"console.log(JSON.stringify(await createClient({cloud!r}).version()));\n"
            )
            (project / "check.mjs").write_text(script)
            check_version(run(["node", "check.mjs"], cwd=project).stdout, cloud)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--tarballs", type=Path, required=True)
    parser.add_argument("--cloud", required=True)
    args = parser.parse_args()
    smoke_npm(args.tarballs.resolve(), args.cloud)
    print(f"npm smoke test passed on {host().goos}/{host().goarch}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
