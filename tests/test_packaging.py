# Copyright 2026 Gabriel Ignat
# SPDX-License-Identifier: Apache-2.0
"""The packaging scripts: npm packages built from a test release."""

from __future__ import annotations

import hashlib
import json
import platform
import signal
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import fetch_release
import pytest
from conftest import SCRIPTS, needs_node, posix
from pkgcommon import PLATFORMS, parse_version, unpack

VERSION = parse_version("v0.1.0")


def host_platform():
    machine = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]
    goos = {"linux": "linux", "darwin": "darwin", "win32": "windows"}[sys.platform]
    return next(p for p in PLATFORMS if (p.goos, p.goarch) == (goos, machine))


# ------------------------------------------------------------------ versions


@pytest.mark.parametrize(
    ("tag", "npm"),
    [
        ("v0.1.0", "0.1.0"),
        ("0.2.3", "0.2.3"),
        ("v0.1.0-rc.1", "0.1.0-rc.1"),
        ("v1.0.0-beta.2", "1.0.0-beta.2"),
    ],
)
def test_a_tag_in_npm_s_form(tag, npm):
    version = parse_version(tag)
    assert version.npm == npm
    assert version.tag == f"v{version.go}"


@pytest.mark.parametrize("tag", ["v1", "latest", "v1.2.3-dirty", "v1.2.3+build", "v1.2.3-rc", "../v1.2.3"])
def test_a_tag_that_is_not_a_version_is_refused(tag):
    with pytest.raises(ValueError, match="not a version"):
        parse_version(tag)


def test_a_prerelease_is_one():
    assert parse_version("v0.1.0-rc.1").prerelease and not parse_version("v0.1.0").prerelease


# ------------------------------------------------------------------ the release's checksums


def test_the_signed_checksums_are_read_and_compared(tmp_path):
    (tmp_path / "a.tar.gz").write_bytes(b"one")
    (tmp_path / "b.tar.gz").write_bytes(b"two")
    sums = fetch_release.read_sums_text(
        f"{hashlib.sha256(b'one').hexdigest()}  a.tar.gz\n{hashlib.sha256(b'other').hexdigest()}  b.tar.gz\n"
    )
    assert fetch_release.check_archives(tmp_path, sums, ["a.tar.gz"]) is None
    assert "does not match" in (fetch_release.check_archives(tmp_path, sums, ["a.tar.gz", "b.tar.gz"]) or "")
    assert "not in the signed" in (fetch_release.check_archives(tmp_path, sums, ["c.tar.gz"]) or "")


def test_provenance_is_accepted_only_from_the_release_workflow(tmp_path):
    cmd = fetch_release.attestation_command(tmp_path / "a.tar.gz", "arkwarden-io/arkwarden-import")
    assert cmd[:3] == ["gh", "attestation", "verify"]
    assert cmd[cmd.index("--repo") + 1] == "arkwarden-io/arkwarden-import"
    assert cmd[cmd.index("--signer-workflow") + 1] == "arkwarden-io/arkwarden-import/.github/workflows/release.yml"


def test_the_release_workflow_publishes_with_trusted_publishing_only():
    text = (SCRIPTS.parent / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    assert "NPM_TOKEN" not in text and "NODE_AUTH_TOKEN" not in text
    assert "--provenance" in text


# ------------------------------------------------------------------ archives


def test_an_archive_cannot_write_outside_where_it_is_unpacked(tmp_path):
    evil = tmp_path / "evil.tar.gz"
    with tarfile.open(evil, "w:gz") as tf:
        data = b"x"
        info = tarfile.TarInfo("../escape")
        info.size = 1
        import io

        tf.addfile(info, io.BytesIO(data))
    with pytest.raises(ValueError, match="outside"):
        unpack(evil, tmp_path / "out", PLATFORMS[0])
    assert not (tmp_path / "escape").exists()


# ------------------------------------------------------------------ npm


@pytest.fixture(scope="module")
def tarballs(release, tmp_path_factory) -> Path:
    out = tmp_path_factory.mktemp("npm")
    subprocess.run(
        [
            sys.executable,
            str(SCRIPTS / "build_npm.py"),
            "--version",
            "v0.1.0",
            "--archives",
            str(release),
            "--out",
            str(out),
            "--clouds",
            "aws",
        ],
        check=True,
        capture_output=True,
    )
    return out


def manifest(tarball: Path) -> dict:
    with tarfile.open(tarball) as tf:
        member = tf.extractfile("package/package.json")
        assert member is not None
        return json.loads(member.read())


@needs_node
def test_seven_npm_packages_for_a_cloud(tarballs):
    names = sorted(p.name for p in tarballs.glob("*.tgz"))
    assert names == sorted(
        [f"arkwarden-import-aws-{p.npm_suffix}-0.1.0.tgz" for p in PLATFORMS] + ["arkwarden-import-aws-0.1.0.tgz"]
    )


@needs_node
def test_platform_packages_install_only_where_they_fit_and_have_no_scripts(tarballs):
    for p in PLATFORMS:
        m = manifest(tarballs / f"arkwarden-import-aws-{p.npm_suffix}-0.1.0.tgz")
        assert m["os"] == [p.npm_os] and m["cpu"] == [p.npm_cpu]
        assert "scripts" not in m and "bin" not in m and "dependencies" not in m
        assert m["license"] == "AGPL-3.0-only AND MPL-2.0 AND Apache-2.0"
        with tarfile.open(tarballs / f"arkwarden-import-aws-{p.npm_suffix}-0.1.0.tgz") as tf:
            names = tf.getnames()
            binary = tf.getmember(f"package/bin/arkwarden-import{p.exe}")
        assert binary.mode & 0o111, "the binary keeps its executable bit in the tarball"
        for f in ("LICENSE", "NOTICE", "SOURCE.txt", "LICENSES/MPL-2.0.txt", "LICENSES/Apache-2.0.txt"):
            assert f"package/{f}" in names


@needs_node
def test_the_main_package_lists_the_six_platform_packages_exactly(tarballs):
    m = manifest(tarballs / "arkwarden-import-aws-0.1.0.tgz")
    assert m["optionalDependencies"] == {f"@arkwarden/import-aws-{p.npm_suffix}": "0.1.0" for p in PLATFORMS}
    assert m["bin"] == {"arkwarden-import": "bin/arkwarden-import.js"}
    assert "scripts" not in m and "dependencies" not in m


def install_npm(tarballs: Path, project: Path) -> Path:
    """Install the main package and the one platform package that fits, as npm does."""
    overrides = {
        f"@arkwarden/import-aws-{p.npm_suffix}": f"file:{tarballs / f'arkwarden-import-aws-{p.npm_suffix}-0.1.0.tgz'}"
        for p in PLATFORMS
    }
    project.mkdir(parents=True, exist_ok=True)
    (project / "package.json").write_text(
        json.dumps(
            {
                "name": "t",
                "version": "1.0.0",
                "dependencies": {"@arkwarden/import-aws": f"file:{tarballs / 'arkwarden-import-aws-0.1.0.tgz'}"},
                "overrides": overrides,
            }
        )
    )
    subprocess.run(
        ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=project, check=True, capture_output=True
    )
    return project


@needs_node
@posix
def test_npm_installs_one_platform_package_and_the_launcher_passes_the_exit_code_on(tarballs, tmp_path):
    project = install_npm(tarballs, tmp_path / "project")
    installed = sorted(p.name for p in (project / "node_modules" / "@arkwarden").iterdir())
    assert installed == ["import-aws", f"import-aws-{host_platform().npm_suffix}"]
    bin_ = project / "node_modules" / ".bin" / "arkwarden-import"
    out = subprocess.run([str(bin_), "version"], capture_output=True, text=True, check=True).stdout
    assert json.loads(out)["cloud"] == ["aws"]
    for code in (0, 1, 3, 4, 5):
        assert subprocess.run([str(bin_), "exit", str(code)]).returncode == code
    args = subprocess.run([str(bin_), "args", "a b", "--x=1", "ü"], capture_output=True, text=True).stdout.splitlines()
    assert args == ["a b", "--x=1", "ü"]


@needs_node
@posix
@pytest.mark.parametrize(("signum", "code"), [(signal.SIGTERM, 143), (signal.SIGINT, 130)])
def test_a_signal_reaches_the_binary_through_the_launcher(tarballs, tmp_path, signum, code):
    project = install_npm(tarballs, tmp_path / "project")
    bin_ = project / "node_modules" / ".bin" / "arkwarden-import"
    proc = subprocess.Popen([str(bin_), "wait"], stdout=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True)
    assert proc.stdout is not None
    assert proc.stdout.readline().strip() == "ready"
    time.sleep(0.2)
    proc.send_signal(signum)
    assert proc.wait(timeout=10) == code


@needs_node
def test_the_launcher_says_what_is_missing(tarballs, tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "package.json").write_text(
        json.dumps(
            {
                "name": "t",
                "version": "1.0.0",
                "dependencies": {"@arkwarden/import-aws": f"file:{tarballs / 'arkwarden-import-aws-0.1.0.tgz'}"},
                "overrides": {
                    f"@arkwarden/import-aws-{p.npm_suffix}": f"file:{tarballs / f'arkwarden-import-aws-{p.npm_suffix}-0.1.0.tgz'}"
                    for p in PLATFORMS
                },
            }
        )
    )
    subprocess.run(
        ["npm", "install", "--ignore-scripts", "--no-optional", "--no-audit", "--no-fund"],
        cwd=project,
        check=True,
        capture_output=True,
    )
    done = subprocess.run(
        [
            "node",
            str(project / "node_modules" / "@arkwarden" / "import-aws" / "bin" / "arkwarden-import.js"),
            "version",
        ],
        capture_output=True,
        text=True,
    )
    assert done.returncode == 2 and "is not installed" in done.stderr and "@arkwarden/import-aws" in done.stderr


def test_the_checked_in_packages_agree_on_one_version():
    result = subprocess.run(
        [sys.executable, str(SCRIPTS / "set_version.py"), "--check"], capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr


def test_stamping_a_prerelease_reaches_every_package():
    import set_version

    stamped = set_version.stamp_all(parse_version("v1.2.3-rc.4"))
    text = "\n".join(stamped.values())
    assert text.count('"version": "1.2.3-rc.4"') == 2
    assert '"@arkwarden/import-aws": "~1.2.3-rc.4"' in text
    assert '"@arkwarden/import-types": "1.2.3-rc.4"' in text
