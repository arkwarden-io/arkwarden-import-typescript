# Copyright 2026 Gabriel Ignat
# SPDX-License-Identifier: Apache-2.0
"""The release workflow: who makes each package, and what the jobs that publish accept."""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import textwrap
from pathlib import Path

import pytest
from conftest import ROOT, SCRIPTS, needs_node, posix

WORKFLOW = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
VERIFY = "Verify the packages are the ones that were built"


def job(name: str) -> str:
    match = re.search(rf"(?ms)^  {name}:\n(.*?)(?=^  \S|\Z)", WORKFLOW)
    assert match, f"no job {name}"
    return match.group(1)


def script(job_name: str, step: str) -> str:
    match = re.search(rf"(?ms)^      - name: {re.escape(step)}\n.*?^        run: \|\n((?:          [^\n]*\n|\n)+)", job(job_name))
    assert match, f"no step {step!r} in {job_name}"
    return textwrap.dedent(match.group(1)).rstrip() + "\n"


def test_the_binary_packages_are_made_where_no_dependency_runs():
    binaries = job("binaries")
    assert "build_npm.py" in binaries and "needs.fetch.outputs.archives_sha256" in binaries
    assert not re.search(r"npm (ci|install|i|test|run)\b|generate\.py|\bnpx\b", binaries)
    assert "build_npm.py" not in job("build") and "name: archives" not in job("build")


def test_dry_run_and_publish_verify_the_same_way():
    assert script("dry-run", VERIFY) == script("publish-npm", VERIFY)
    assert "*.tgz" not in job("publish-npm") and "arkwarden-import-*" not in job("publish-npm")


# ------------------------------------------------------------------ the verify step, run

BINARIES = [
    f"arkwarden-import-{cloud}{suffix}-0.1.0.tgz"
    for cloud in ("aws", "azure", "google")
    for suffix in ("", "-linux-x64", "-linux-arm64", "-darwin-x64", "-darwin-arm64", "-win32-x64", "-win32-arm64")
]


def tarball(path: Path, name: str, extra: dict[str, str] | None = None) -> None:
    files = {"package/package.json": json.dumps({"name": name, "version": "0.1.0"}), **(extra or {})}
    with tarfile.open(path, "w:gz") as tf:
        for member, text in files.items():
            info = tarfile.TarInfo(member)
            info.size = len(text.encode())
            tf.addfile(info, io.BytesIO(text.encode()))


@pytest.fixture(scope="module")
def built(release, tmp_path_factory) -> Path:
    """dist/binaries as `binaries` leaves it, and dist/client with stand-ins for what `build` packs."""
    work = tmp_path_factory.mktemp("publish")
    subprocess.run(
        [
            *(sys.executable, str(SCRIPTS / "build_npm.py"), "--version", "v0.1.0"),
            *("--archives", str(release), "--out", str(work / "dist" / "binaries" / "npm")),
        ],
        check=True,
        capture_output=True,
    )
    client = work / "dist" / "client" / "npm"
    client.mkdir(parents=True)
    tarball(client / "arkwarden-import-types-0.1.0.tgz", "@arkwarden/import-types")
    tarball(client / "arkwarden-import-0.1.0.tgz", "@arkwarden/import")
    return work


def verify(built: Path, tmp_path: Path, tamper=None) -> subprocess.CompletedProcess[str]:
    """Run the step on a copy. `tamper` changes the client's files before its checksums are made."""
    work = tmp_path / "work"
    shutil.copytree(built, work)
    if tamper:
        tamper(work / "dist" / "client" / "npm")
    env = {**os.environ, "VERSION_TAG": "v0.1.0"}
    for variable, directory in (("BINARIES_SUMS_SHA256", "binaries"), ("CLIENT_SUMS_SHA256", "client")):
        root = work / "dist" / directory
        sums = "".join(
            f"{hashlib.sha256(f.read_bytes()).hexdigest()}  npm/{f.name}\n" for f in sorted((root / "npm").iterdir())
        )
        (root / "SHA256SUMS").write_text(sums)
        env[variable] = hashlib.sha256(sums.encode()).hexdigest()
    return subprocess.run(
        ["bash", "-c", script("publish-npm", VERIFY)], cwd=work, env=env, capture_output=True, text=True
    )


@needs_node
@posix
def test_the_built_packages_are_accepted(built, tmp_path):
    done = verify(built, tmp_path)
    assert done.returncode == 0, done.stdout + done.stderr
    listed = [line.split() for line in (tmp_path / "work" / "publish.list").read_text().splitlines()]
    assert sorted(Path(path).name for _, path in listed) == sorted(
        [*BINARIES, "arkwarden-import-types-0.1.0.tgz", "arkwarden-import-0.1.0.tgz"]
    )
    assert [name for name, _ in listed][-2:] == ["@arkwarden/import-types", "@arkwarden/import"]


@needs_node
@posix
@pytest.mark.parametrize(
    "tamper",
    [
        # a file that is not expected, though its checksum is listed
        lambda npm: tarball(npm / "arkwarden-import-aws-linux-x64-0.1.0.tgz", "@arkwarden/import-aws-linux-x64"),
        lambda npm: (npm / "arkwarden-import-0.1.0.tgz").unlink(),
        # a file of the client's job that names a binary package
        lambda npm: tarball(npm / "arkwarden-import-0.1.0.tgz", "@arkwarden/import-aws"),
        # tar would read the first manifest, npm the last
        lambda npm: tarball(
            npm / "arkwarden-import-0.1.0.tgz",
            "@arkwarden/import",
            {"other/package.json": json.dumps({"name": "@arkwarden/import-aws", "version": "0.1.0"})},
        ),
    ],
    ids=["extra", "missing", "wrong-name", "second-manifest"],
)
def test_anything_else_is_refused(built, tmp_path, tamper):
    assert verify(built, tmp_path, tamper).returncode != 0


@needs_node
@posix
def test_a_file_that_is_not_in_the_checksums_is_refused(built, tmp_path):
    work = tmp_path / "work"
    assert verify(built, tmp_path).returncode == 0
    env = {**os.environ, "VERSION_TAG": "v0.1.0"}
    for variable, directory in (("BINARIES_SUMS_SHA256", "binaries"), ("CLIENT_SUMS_SHA256", "client")):
        env[variable] = hashlib.sha256((work / "dist" / directory / "SHA256SUMS").read_bytes()).hexdigest()
    tarball(work / "dist" / "binaries" / "npm" / "zz-unlisted-0.1.0.tgz", "unlisted")
    done = subprocess.run(
        ["bash", "-c", script("publish-npm", VERIFY)], cwd=work, env=env, capture_output=True, text=True
    )
    assert done.returncode != 0
