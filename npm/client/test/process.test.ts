// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BinaryNotFound, createClient } from "../src/index.js";
import { run, runSync, setGraceForTests } from "../src/process.js";
import { document, posix, Stub } from "./helpers.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const gone = async (pid: number, within = 5000): Promise<boolean> => {
  for (let waited = 0; waited < within && alive(pid); waited += 50) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
};

const pidOf = (stub: Stub): number => Number(readFileSync(join(stub.work, "pid"), "utf8"));

describe("a command over its timeout", posix, () => {
  const sleeping = (stub: Stub, extra: Record<string, string> = {}) => ({
    ...stub.env({ stdout: document("report/sample.json") }),
    STUB_SLEEP: "600",
    STUB_PIDFILE: join(stub.work, "pid"),
    ...extra,
  });

  it("is stopped by the sync twin, which says it timed out", async () => {
    const stub = new Stub();
    const started = Date.now();
    assert.throws(() => runSync(stub.path, ["import"], { env: sleeping(stub), timeout: 400, graceMs: 300 }), /timed out after 400ms/);
    assert.ok(Date.now() - started < 8000);
    assert.ok(await gone(pidOf(stub)));
  });

  it("is killed by the sync twin when it ignores the request to stop", async () => {
    const stub = new Stub();
    const started = Date.now();
    assert.throws(() => runSync(stub.path, ["import"], { env: sleeping(stub, { STUB_IGNORE_TERM: "1" }), timeout: 400, graceMs: 300 }), /timed out after 400ms/);
    assert.ok(Date.now() - started < 8000, "returned long after the grace period");
    assert.ok(await gone(pidOf(stub)));
  });

  it("is killed by the async path when it ignores the request to stop", async () => {
    const stub = new Stub();
    const started = Date.now();
    await assert.rejects(run(stub.path, ["import"], { env: sleeping(stub, { STUB_IGNORE_TERM: "1" }), timeout: 400, graceMs: 300 }), /timed out after 400ms/);
    assert.ok(Date.now() - started < 8000);
    assert.ok(await gone(pidOf(stub)));
  });

  it("is killed when it is aborted and ignores the request to stop", async () => {
    const stub = new Stub();
    const controller = new AbortController();
    const pending = run(stub.path, ["import"], { env: sleeping(stub, { STUB_IGNORE_TERM: "1" }), signal: controller.signal, graceMs: 300 });
    for (let i = 0; i < 100 && !existsSync(join(stub.work, "pid")); i++) await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await assert.rejects(pending, /aborted/);
    assert.ok(await gone(pidOf(stub)));
  });

  it("through a client's sync methods, ends the same way", async () => {
    const stub = new Stub();
    const client = createClient("aws", { binary: stub.path, env: sleeping(stub, { STUB_IGNORE_TERM: "1" }), timeout: 400 });
    setGraceForTests(300);
    try {
      assert.throws(() => client.importSync(), /timed out/);
    } finally {
      setGraceForTests(undefined);
    }
    assert.ok(await gone(pidOf(stub)));
  });
});

describe("the sync twin with a timeout", posix, () => {
  it("returns what the command wrote, and its exit code, when it is in time", () => {
    const stub = new Stub();
    const lines: string[] = [];
    const raw = runSync(stub.path, ["import"], { env: stub.env({ stdout: "out\n", stderr: "one\ntwo\n", exit: 3 }), timeout: 30_000, onStderr: (l) => lines.push(l) });
    assert.deepEqual(raw, { exitCode: 3, stdout: "out\n", stderr: "one\ntwo\n" });
    assert.deepEqual(lines, ["one", "two"]);
  });

  it("gives the command the environment it was given, and the working directory", () => {
    const stub = new Stub();
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    writeFileSync(stub.path, '#!/bin/sh\necho "$EXTRA|${AWS_PROFILE:-unset}|$(pwd)"\n');
    process.env["AWS_PROFILE"] = "from-parent";
    try {
      const raw = runSync(stub.path, [], { env: { EXTRA: "x", AWS_PROFILE: undefined }, cwd: work, timeout: 30_000 });
      assert.equal(raw.stdout.trim().split("|").slice(0, 2).join("|"), "x|unset");
      assert.match(raw.stdout, /ak-cwd-/);
    } finally {
      delete process.env["AWS_PROFILE"];
    }
  });

  it("throws BinaryNotFound for a binary that is not there", () => {
    assert.throws(() => runSync(join(tmpdir(), "no-such-arkwarden-import"), [], { timeout: 30_000 }), BinaryNotFound);
  });
});

// The binary is a copy of node, made to act as one by a script it preloads, so this runs where
// the shell stand-in cannot. The stand-in starts a process of its own, as the binary starts Terraform.
describe("a command that has started another process", () => {
  it("is ended, with the process it started, when it times out", async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-node-"));
    const exe = join(work, process.platform === "win32" ? "arkwarden-import.exe" : "arkwarden-import");
    copyFileSync(process.execPath, exe);
    const pids = join(work, "pids");
    const script = join(work, "stub.cjs").replaceAll("\\", "/");
    writeFileSync(
      script,
      `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } });
writeFileSync(${JSON.stringify(pids)}, process.pid + "\\n" + child.pid + "\\n");
setInterval(() => {}, 1000);
`,
    );
    const env = { NODE_OPTIONS: `--require="${script}"` };
    await assert.rejects(run(exe, ["-e", "0"], { env, timeout: 1500, graceMs: 2000 }), /timed out/);
    const [parent, child] = readFileSync(pids, "utf8").trim().split("\n").map(Number) as [number, number];
    try {
      assert.ok(await gone(parent), "the command is still running");
      assert.ok(await gone(child), "the process it started is still running");
    } finally {
      if (alive(child)) process.kill(child);
    }
  });

  it("is stopped through its stdin, and what it leaves behind is ended", posix, async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-left-"));
    const exe = join(work, "arkwarden-import");
    const pids = join(work, "pids");
    writeFileSync(exe, `#!/bin/sh\nsleep 600 > /dev/null 2>&1 < /dev/null &\necho "$$ $!" > "${pids}"\ncat > /dev/null\n`, { mode: 0o755 });
    await assert.rejects(run(exe, [], { timeout: 1000, graceMs: 20_000 }), /timed out/);
    const [parent, child] = readFileSync(pids, "utf8").trim().split(" ").map(Number) as [number, number];
    try {
      assert.ok(await gone(parent), "the command is still running");
      assert.ok(await gone(child), "the process it left is still running");
    } finally {
      if (alive(child)) process.kill(child);
    }
  });
});

// The binary is a copy of node acting as one by a preloaded script. The one that "supports" the
// environment variable records that it was set and writes a marker when stdin ends, then exits.
// One that does not ignores stdin. On SIGTERM a fake writes a `signal` file, and then exits or,
// for `onTerm` "ignore", carries on, so that only SIGKILL ends it.
describe("a command stopped through its stdin", () => {
  const fake = (supportsEof: boolean, onTerm: "exit" | "ignore" = "ignore") => {
    const work = mkdtempSync(join(tmpdir(), "ak-eof-"));
    const exe = join(work, process.platform === "win32" ? "arkwarden-import.exe" : "arkwarden-import");
    copyFileSync(process.execPath, exe);
    const marker = join(work, "marker");
    const ready = join(work, "ready");
    const signal = join(work, "signal");
    const pid = join(work, "pid");
    const script = join(work, "stub.cjs").replaceAll("\\", "/");
    writeFileSync(
      script,
      `const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(signal)}, "SIGTERM");
  ${onTerm === "exit" ? "process.exit(143);" : ""}
});
writeFileSync(${JSON.stringify(pid)}, String(process.pid));
${
  supportsEof
    ? `process.stdin.resume();
process.stdin.on("end", () => {
  writeFileSync(${JSON.stringify(marker)}, "eof " + process.env.ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE);
  process.exit(0);
});`
    : ""
}
writeFileSync(${JSON.stringify(ready)}, "x");
setInterval(() => {}, 1000);
`,
    );
    return { exe, marker, ready, signal, pid, env: { NODE_OPTIONS: `--require="${script}"` } };
  };

  const started = async (ready: string): Promise<void> => {
    for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
  };

  it("ends cleanly when it times out, without being killed (async)", async () => {
    const f = fake(true);
    const began = Date.now();
    await assert.rejects(run(f.exe, ["-e", "0"], { env: f.env, timeout: 1500, graceMs: 20_000 }), /timed out/);
    assert.ok(Date.now() - began < 10_000, "waited for the grace period");
    assert.equal(readFileSync(f.marker, "utf8"), "eof true");
    assert.ok(!existsSync(f.signal), "was sent a signal as well");
  });

  it("ends cleanly when it is aborted, without being killed", async () => {
    const f = fake(true);
    const controller = new AbortController();
    const pending = run(f.exe, ["-e", "0"], { env: f.env, signal: controller.signal, graceMs: 20_000 });
    await started(f.ready);
    controller.abort();
    await assert.rejects(pending, /aborted/);
    assert.equal(readFileSync(f.marker, "utf8"), "eof true");
  });

  it("ends cleanly when it times out, without being killed (sync)", () => {
    const f = fake(true);
    const began = Date.now();
    assert.throws(() => runSync(f.exe, ["-e", "0"], { env: f.env, timeout: 1500, graceMs: 20_000 }), /timed out after 1500ms/);
    assert.ok(Date.now() - began < 10_000, "waited for the grace period");
    assert.equal(readFileSync(f.marker, "utf8"), "eof true");
  });

  it("is still ended, after the grace period, when it ignores the end of stdin (async)", async () => {
    const f = fake(false);
    await assert.rejects(run(f.exe, ["-e", "0"], { env: f.env, timeout: 800, graceMs: 800 }), /timed out/);
    assert.ok(!existsSync(f.marker));
  });

  it("is still ended, after the grace period, when it ignores the end of stdin (sync)", () => {
    const f = fake(false);
    const began = Date.now();
    assert.throws(() => runSync(f.exe, ["-e", "0"], { env: f.env, timeout: 800, graceMs: 800 }), /timed out after 800ms/);
    assert.ok(Date.now() - began < 15_000);
    assert.ok(!existsSync(f.marker));
  });

  it("is sent SIGTERM only after the grace period, when it ignores the end of stdin", posix, async () => {
    const f = fake(false, "exit");
    const began = Date.now();
    await assert.rejects(run(f.exe, ["-e", "0"], { env: f.env, timeout: 400, graceMs: 1000 }), /timed out/);
    assert.ok(Date.now() - began >= 1350, "signalled before the grace period had passed");
    assert.equal(readFileSync(f.signal, "utf8"), "SIGTERM");
    assert.ok(await gone(Number(readFileSync(f.pid, "utf8"))));
  });

  it("is killed after a second grace period, when it ignores SIGTERM as well", posix, async () => {
    const f = fake(false, "ignore");
    const began = Date.now();
    await assert.rejects(run(f.exe, ["-e", "0"], { env: f.env, timeout: 400, graceMs: 800 }), /timed out/);
    assert.ok(Date.now() - began >= 1950, "killed before the second grace period had passed");
    assert.equal(readFileSync(f.signal, "utf8"), "SIGTERM");
    assert.ok(await gone(Number(readFileSync(f.pid, "utf8"))));
  });

  it("is given the variable, whatever the caller's environment says", async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-env-"));
    const exe = join(work, process.platform === "win32" ? "arkwarden-import.exe" : "arkwarden-import");
    copyFileSync(process.execPath, exe);
    const raw = await run(exe, ["-p", "process.env.ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE"], { env: { ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE: "false" } });
    assert.equal(raw.stdout.trim(), "true");
  });
});
