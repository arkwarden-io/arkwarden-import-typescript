// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { BinaryNotFound } from "./errors.js";

/** Called with each line of stderr (without the newline) as it arrives. */
export type StderrCallback = (line: string) => void;

export interface RunOptions {
  env?: Record<string, string | undefined> | undefined;
  cwd?: string | undefined;
  onStderr?: StderrCallback | undefined;
  /** Milliseconds a command may take; it is stopped as Ctrl-C would stop it, then killed. */
  timeout?: number | undefined;
  /** Aborting it stops the command. */
  signal?: AbortSignal | undefined;
}

export interface Raw {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Seconds a command gets to stop after it was asked to, before it is killed. */
const GRACE_MS = 10_000;

const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

function environment(env: RunOptions["env"]): NodeJS.ProcessEnv {
  return { ...process.env, ...env };
}

function exitCode(status: number | null, signal: NodeJS.Signals | null): number {
  if (status !== null) return status;
  return (signal && SIGNAL_EXIT[signal]) || 128;
}

/** Run the binary to its end. stdin is closed, so nothing waits for a person. */
export function run(binary: string, args: readonly string[], options: RunOptions = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: environment(options.env),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    const out: Buffer[] = [];
    const err: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    createInterface({ input: child.stderr }).on("line", (line) => {
      err.push(line);
      options.onStderr?.(line);
    });

    let killTimer: NodeJS.Timeout | undefined;
    let failure: Error | undefined;
    const stop = (why: Error): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      failure ??= why;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), GRACE_MS);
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

/** The same, waiting for the command. stderr is delivered to the callback when it has ended. */
export function runSync(binary: string, args: readonly string[], options: RunOptions = {}): Raw {
  const done = spawnSync(binary, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: environment(options.env),
    encoding: "utf8",
    maxBuffer: 1 << 30,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout, killSignal: "SIGTERM" as const } : {}),
  });
  if (done.error) {
    const e = done.error as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || e.code === "EACCES") throw new BinaryNotFound(`cannot run ${binary}: ${e.message}`);
    throw e;
  }
  if (options.onStderr) for (const line of done.stderr.split("\n").slice(0, -1)) options.onStderr(line);
  return { exitCode: exitCode(done.status, done.signal), stdout: done.stdout, stderr: done.stderr };
}
