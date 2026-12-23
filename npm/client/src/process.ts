// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { envValue } from "./binary.js";
import { BinaryNotFound } from "./errors.js";

/** Called with each line of stderr (without the newline) as it arrives. */
export type StderrCallback = (line: string) => void;

export interface RunOptions {
  env?: Record<string, string | undefined> | undefined;
  cwd?: string | undefined;
  onStderr?: StderrCallback | undefined;
  /**
   * Milliseconds a command may take. Then its stdin is closed, which a binary that supports
   * `ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE` (the client always sets it) takes as Ctrl-C: it stops
   * and writes its report, the same on every OS. If it has not stopped after `graceMs`, on Windows
   * it is ended with the processes it started; elsewhere its process group, which holds the
   * processes it started, is sent SIGTERM, and SIGKILL after another `graceMs`.
   */
  timeout?: number | undefined;
  /** Aborting it stops the command, as `timeout` does. */
  signal?: AbortSignal | undefined;
  /** Milliseconds a command gets to stop after its stdin was closed, and again after SIGTERM, before it is killed (default 10 seconds). */
  graceMs?: number | undefined;
}

export interface Raw {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Milliseconds a command gets to stop at each step: after its stdin is closed, and after SIGTERM. */
let graceMs = 10_000;

/** For tests only, not exported from the package: the default grace period; `undefined` restores 10 seconds. */
export function setGraceForTests(ms: number | undefined): void {
  graceMs = ms ?? 10_000;
}

const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

/** Set on the binary: it treats the end of its stdin as Ctrl-C. Binaries that do not know it ignore it. */
const STOP_ON_STDIN_CLOSE = "ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE";

/**
 * The environment of the binary. With `stopOnStdinClose` it asks to stop when stdin ends; without,
 * the variable is removed, so that a stdin that is already at its end (a command nothing can stop)
 * is not taken for that, and neither is one the caller set.
 */
function environment(env: RunOptions["env"], stopOnStdinClose: boolean): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (stopOnStdinClose) merged[STOP_ON_STDIN_CLOSE] = "true";
  else delete merged[STOP_ON_STDIN_CLOSE];
  return merged;
}

function exitCode(status: number | null, signal: NodeJS.Signals | null): number {
  if (status !== null) return status;
  return (signal && SIGNAL_EXIT[signal]) || 128;
}

/**
 * Run the binary to its end. stdin is a pipe of its own, never the caller's, so nothing waits for a
 * person; it is closed to stop the binary, which ends when it reads the end of it.
 */
export function run(binary: string, args: readonly string[], options: RunOptions = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      // the `mcp` command serves over its stdin, which must stay open and is not the client's to close
      env: environment(options.env, args[0] !== "mcp"),
      // POSIX: the leader of a process group of its own, so that the group can be stopped with it.
      // On Windows this would open a console window, and taskkill ends the tree there.
      detached: process.platform !== "win32",
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    // a command that has already ended no longer reads it
    child.stdin.on("error", () => {});
    const out: Buffer[] = [];
    const err: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    createInterface({ input: child.stderr }).on("line", (line) => {
      err.push(line);
      options.onStderr?.(line);
    });

    let killTimer: NodeJS.Timeout | undefined;
    let failure: Error | undefined;
    let stopping = false;
    const stop = (why: Error): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      failure ??= why;
      if (stopping) return;
      stopping = true;
      // The binary stops cleanly when it reads the end of stdin, with a report, wherever it runs.
      child.stdin.end();
      // Then the same on every OS: give it the grace period to stop, and only then escalate.
      const grace = options.graceMs ?? graceMs;
      killTimer = setTimeout(() => {
        if (process.platform === "win32") {
          // no signals: end it with the processes it started
          killTree(child);
          return;
        }
        signalGroup(child, "SIGTERM");
        killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), grace);
      }, grace);
    };
    const timer = options.timeout === undefined ? undefined : setTimeout(() => stop(new Error(`timed out after ${options.timeout}ms`)), options.timeout);
    const onAbort = (): void => stop(new Error("aborted"));
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (e: NodeJS.ErrnoException) => {
      done();
      reject(e.code === "ENOENT" || e.code === "EACCES" ? new BinaryNotFound(`cannot run ${binary}: ${e.message}`) : e);
    });
    child.on("exit", () => {
      // What a stopped command leaves of its group is ended with it.
      if (stopping && process.platform !== "win32") signalGroup(child, "SIGKILL");
    });
    child.on("close", (status, signal) => {
      done();
      if (failure) {
        reject(failure);
        return;
      }
      resolve({ exitCode: exitCode(status, signal), stdout: Buffer.concat(out).toString("utf8"), stderr: err.map((l) => `${l}\n`).join("") });
    });
  });
}

/** POSIX: signal a command and the processes it started: the group it leads, whose id is its pid. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group has ended already
  }
}

/**
 * End a command and the processes it started, at once; what is left of it when it has not stopped
 * by itself. Node's `kill` is TerminateProcess on
 * Windows, which leaves Terraform, which the binary runs, orphaned.
 */
function killTree(child: ChildProcess): void {
  const alive = (): boolean => child.exitCode === null && child.signalCode === null;
  if (child.pid === undefined) return;
  // By its full path, from System32: Windows would otherwise look in the working directory, the
  // repository being imported, first.
  const system32 = win32.join(envValue(process.env, "SystemRoot") ?? "C:\\Windows", "System32");
  const killer = spawn(win32.join(system32, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
    cwd: system32,
    stdio: "ignore",
    windowsHide: true,
  });
  killer.on("error", () => {
    if (alive()) child.kill();
  });
  killer.on("exit", (code) => {
    if (code !== 0 && alive()) child.kill();
  });
}

// A synchronous call cannot wait for a command and watch the clock at once, so one with a timeout
// runs `run` above in a Node process of its own, which does both, and reads what it prints.
const RUNNER = `
import { readFileSync } from "node:fs";
const { url, binary, args, options } = JSON.parse(readFileSync(0, "utf8"));
for (const [key, value] of Object.entries(options.env ?? {})) if (value === null) options.env[key] = undefined;
const { run } = await import(url);
let result;
try {
  result = { raw: await run(binary, args, options) };
} catch (e) {
  result = { error: { name: e.name, message: e.message, code: e.code } };
}
process.stdout.write(JSON.stringify(result));
`;

type RunnerResult = { raw: Raw } | { error: { name: string; message: string; code?: string } };

/** Run the binary in a watching process that asks it to stop (see `run`), then kills it, when the timeout has passed. */
function runWatched(binary: string, args: readonly string[], options: RunOptions & { timeout: number }): Raw {
  const grace = options.graceMs ?? graceMs;
  const payload = {
    url: import.meta.url,
    binary,
    args,
    options: {
      env: Object.fromEntries(Object.entries(options.env ?? {}).map(([k, v]) => [k, v ?? null])),
      cwd: options.cwd,
      timeout: options.timeout,
      graceMs: grace,
    },
  };
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", RUNNER], {
    input: JSON.stringify(payload),
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    maxBuffer: 1 << 30,
    // only if the watching process itself hangs: it may take two grace periods to end the command
    timeout: options.timeout + 2 * grace + 5_000,
    killSignal: "SIGKILL",
  });
  if (done.error) {
    if ((done.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`timed out after ${options.timeout}ms`);
    throw done.error;
  }
  let result: RunnerResult;
  try {
    result = JSON.parse(done.stdout) as RunnerResult;
  } catch {
    throw new Error(`could not run ${binary}: ${done.stderr.trim() || `the process that watches it ended with ${String(done.status)}`}`);
  }
  if ("error" in result) {
    const { name, message, code } = result.error;
    if (name === "BinaryNotFound") throw new BinaryNotFound(message);
    throw Object.assign(new Error(message), code !== undefined ? { code } : {});
  }
  return result.raw;
}

/**
 * The same, waiting for the command. stderr is delivered to the callback when it has ended. A
 * command that is over its `timeout` is stopped the way the async one is, and ended
 * after `graceMs` more (two on POSIX) if it ignores that. One without a `timeout` has nothing that could stop it: its stdin
 * is empty, and it is not asked to stop when that ends.
 */
export function runSync(binary: string, args: readonly string[], options: RunOptions = {}): Raw {
  if (options.timeout !== undefined) {
    const raw = runWatched(binary, args, { ...options, timeout: options.timeout });
    if (options.onStderr) for (const line of raw.stderr.split("\n").slice(0, -1)) options.onStderr(line);
    return raw;
  }
  const done = spawnSync(binary, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: environment(options.env, false),
    encoding: "utf8",
    maxBuffer: 1 << 30,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  if (done.error) {
    const e = done.error as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || e.code === "EACCES") throw new BinaryNotFound(`cannot run ${binary}: ${e.message}`);
    throw e;
  }
  if (options.onStderr) for (const line of done.stderr.split("\n").slice(0, -1)) options.onStderr(line);
  return { exitCode: exitCode(done.status, done.signal), stdout: done.stdout, stderr: done.stderr };
}
