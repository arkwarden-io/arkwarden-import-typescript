// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DocumentError, parse, parseVersionInfo, type Documents, type Kind, type VersionInfo } from "@arkwarden/import-types";
import { buildArgv } from "./argv.js";
import { findBinary } from "./binary.js";
import { CouldNotRun, InvalidOutput, UnexpectedExit, UnsupportedContract, type CommandOutput } from "./errors.js";
import type {
  Cloud,
  DiscoverOptionsByCloud,
  DriftOptions,
  ExportOptions,
  ImportOptionsByCloud,
  ReportOptions,
  VerifyOptions,
} from "./options.js";
import { run, runSync, type Raw, type RunOptions, type StderrCallback } from "./process.js";
import {
  EXIT_OUTCOMES,
  type DiscoverResult,
  type DriftResult,
  type ExportResult,
  type ExportSchemaResult,
  type ImportResult,
  type Outcome,
  type ReportResult,
  type Result,
  type VerifyResult,
} from "./results.js";

/** The versions of the binary's contract this release of the client works with. */
export const SUPPORTED_CONTRACTS: readonly number[] = [1];

const DEFAULT_OUT = "infrastructure";

/**
 * What tells whether a command wrote a file: the binary replaces what it writes, so a file it wrote
 * is another one, or a changed one. Undefined if there is no file.
 */
function stamp(path: string): string | undefined {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false });
  return info && `${info.ino}:${info.mtimeNs}:${info.size}`;
}

/** Whether the options ask `import` or `discover` only to check or to say something: it writes no document. */
function writesNothing(options: object): boolean {
  const { check, printAccounts } = options as { check?: boolean; printAccounts?: boolean };
  return check === true || printAccounts === true;
}

export interface ClientConfig {
  /** The binary to run, instead of the one the installed package or PATH has. */
  binary?: string;
  /** Variables added to this process's environment for the binary (credentials come from the usual chain). */
  env?: Record<string, string | undefined>;
  /** The working directory of the commands; relative paths in options are relative to it. */
  cwd?: string;
  /** Called with each line of the binary's log as it arrives (when the command ends, for the `*Sync` methods). */
  onStderr?: StderrCallback;
  /**
   * Milliseconds a command may take. Then it is asked to stop, so that it writes its report: its
   * stdin is closed, which a binary that supports ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE (the client
   * sets it) takes as Ctrl-C, on Windows too, and an older one is sent SIGTERM. It is killed ten
   * seconds later if it has not stopped (on Windows with the processes it started, which an older
   * binary leaves no report for).
   */
  timeout?: number;
  /** Aborting it stops the command, as `timeout` does (async methods). */
  signal?: AbortSignal;
  /** Ask the binary for its contract before the first command, and refuse one this client doesn't know (default true). */
  checkContract?: boolean;
}

// exit codes each command may end with, besides the ones that throw
const ALLOWED = {
  discover: [0, 1, 3, 130, 143],
  import: [0, 1, 3, 130, 143],
  drift: [0, 4, 5, 130, 143],
  verify: [0, 1, 130, 143],
  report: [0],
  export: [0, 130, 143],
  generic: [0, 1, 3, 4, 5, 130, 143],
} as const satisfies Record<string, readonly number[]>;

type Command = keyof typeof ALLOWED;

/** What to run, and how to read what it did. */
interface Call<R> {
  argv: string[];
  finish(raw: Raw): R;
}

function output(raw: Raw, argv: readonly string[]): CommandOutput {
  return { argv, exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
}

function json(raw: Raw, argv: readonly string[], what: string): unknown {
  try {
    return JSON.parse(raw.stdout);
  } catch (err) {
    throw new InvalidOutput(`${what}: stdout is not JSON (${(err as Error).message})`, output(raw, argv));
  }
}

function document<K extends Kind>(kind: K, data: unknown, raw: Raw, argv: readonly string[]): Documents[K] {
  try {
    return parse(kind, data);
  } catch (err) {
    if (err instanceof DocumentError) throw new InvalidOutput(err.message, output(raw, argv));
    throw err;
  }
}

/** Runs ArkWarden Import and types what it writes. Make one with `createClient(cloud)`. */
export class Client<C extends Cloud = Cloud> {
  #config: ClientConfig;
  #checked = false;
  #version: VersionInfo | undefined;

  constructor(
    readonly cloud: C,
    config: ClientConfig = {},
  ) {
    this.#config = config;
  }

  // -- running

  #binary(): string {
    const env = { ...process.env, ...this.#config.env };
    return findBinary(this.cloud, { ...(this.#config.binary !== undefined ? { binary: this.#config.binary } : {}), env });
  }

  #runOptions(): RunOptions {
    return { env: this.#config.env, cwd: this.#config.cwd, onStderr: this.#config.onStderr, timeout: this.#config.timeout, signal: this.#config.signal };
  }

  #path(path: string): string {
    return resolve(this.#config.cwd ?? process.cwd(), path);
  }

  // -- reading

  #common(command: Command, raw: Raw, argv: readonly string[]): Result {
    if (raw.exitCode === 2) throw new CouldNotRun("the command could not run", output(raw, argv));
    if (!(ALLOWED[command] as readonly number[]).includes(raw.exitCode)) {
      throw new UnexpectedExit(`\`${argv.slice(0, 2).join(" ")}\` ended with a code it does not have`, output(raw, argv));
    }
    return { outcome: EXIT_OUTCOMES[raw.exitCode] as Outcome, exitCode: raw.exitCode, argv, stdout: raw.stdout, stderr: raw.stderr };
  }

  #checkVersion(raw: Raw, argv: readonly string[], binary: string): VersionInfo {
    if (raw.exitCode !== 0) throw new CouldNotRun("`version --format json` failed", output(raw, argv));
    let info: VersionInfo;
    try {
      info = parseVersionInfo(raw.stdout);
    } catch {
      throw new InvalidOutput("the binary does not print a version document: is it an arkwarden-import binary?", output(raw, argv));
    }
    if (!SUPPORTED_CONTRACTS.includes(info.contract)) throw new UnsupportedContract(binary, info.contract, SUPPORTED_CONTRACTS);
    return info;
  }

  // -- the contract

  /** What the binary says about itself. Throws UnsupportedContract for a contract this client doesn't know. */
  async version(): Promise<VersionInfo> {
    if (this.#version === undefined) await this.#ensure(this.#binary(), true);
    return this.#version as VersionInfo;
  }

  versionSync(): VersionInfo {
    if (this.#version === undefined) this.#ensureSync(this.#binary(), true);
    return this.#version as VersionInfo;
  }

  async #ensure(binary: string, force = false): Promise<void> {
    if (this.#checked || (!force && this.#config.checkContract === false)) return;
    const argv = ["version", "--format", "json"];
    this.#version = this.#checkVersion(await run(binary, argv, { ...this.#runOptions(), onStderr: undefined }), argv, binary);
    this.#checked = true;
  }

  #ensureSync(binary: string, force = false): void {
    if (this.#checked || (!force && this.#config.checkContract === false)) return;
    const argv = ["version", "--format", "json"];
    this.#version = this.#checkVersion(runSync(binary, argv, { ...this.#runOptions(), onStderr: undefined }), argv, binary);
    this.#checked = true;
  }

  async #execute<R>(call: Call<R>): Promise<R> {
    const binary = this.#binary();
    await this.#ensure(binary);
    return call.finish(await run(binary, call.argv, this.#runOptions()));
  }

  #executeSync<R>(call: Call<R>): R {
    const binary = this.#binary();
    this.#ensureSync(binary);
    return call.finish(runSync(binary, call.argv, this.#runOptions()));
  }

  // -- planning: the arguments of each command, and how to read what it wrote

  #planGeneric(argv: string[]): Call<Result> {
    return { argv, finish: (raw) => this.#common("generic", raw, argv) };
  }

  #planImport(options: object): Call<ImportResult> {
    const argv = buildArgv(`import ${this.cloud}`, { ...options, format: "json" });
    const out = (options as { out?: string }).out ?? DEFAULT_OUT;
    const path = resolve(this.#path(out), "_reports", "report.json");
    // A report already there, of an earlier run or committed to the repository, is not this run's.
    const before = stamp(path);
    const silent = writesNothing(options);
    return {
      argv,
      finish: (raw) => {
        const common = this.#common("import", raw, argv);
        let report: ImportResult["report"];
        if (silent) return { ...common, report };
        if (raw.stdout.trim() !== "") report = document("report", json(raw, argv, "import"), raw, argv);
        else if (common.outcome !== "interrupted") {
          const now = stamp(path);
          if (now === undefined || now === before) {
            throw new InvalidOutput(`no report on stdout and none written by this run at ${path}`, output(raw, argv));
          }
          try {
            report = document("report", readFileSync(path, "utf8"), raw, argv);
          } catch (err) {
            if (err instanceof InvalidOutput) throw err;
            throw new InvalidOutput(`no report on stdout and none at ${path}`, output(raw, argv));
          }
        }
        return { ...common, report };
      },
    };
  }

  #planDiscover(options: object): Call<DiscoverResult> {
    const argv = buildArgv(`discover ${this.cloud}`, { pick: false, ...options, format: "json" });
    const selectionName = (options as { selection?: string }).selection ?? "selection.yaml";
    const path = this.#path(selectionName);
    // As in #planImport: a selection already there is not this run's.
    const before = stamp(path);
    const silent = writesNothing(options);
    return {
      argv,
      finish: (raw) => {
        const common = this.#common("discover", raw, argv);
        const summary = silent || raw.stdout.trim() === "" ? undefined : (json(raw, argv, "discover") as Record<string, unknown>);
        let selection: DiscoverResult["selection"];
        if (!silent && common.outcome !== "interrupted" && stamp(path) !== before) {
          let text: string | undefined;
          try {
            text = readFileSync(path, "utf8");
          } catch {
            text = undefined;
          }
          if (text !== undefined) selection = document("selection", text, raw, argv);
        }
        return { ...common, summary, selectionPath: selection ? path : undefined, selection };
      },
    };
  }

  #planDocument<K extends "drift" | "verify">(command: K, options: object): Call<Result & { document: Documents[K] | undefined }> {
    const argv = buildArgv(command, { ...options, format: "json" });
    return {
      argv,
      finish: (raw) => {
        if (raw.exitCode === 2) {
          // Exit 2 is also a command that checked the roots it could and wrote their document.
          let partial: Documents[K] | undefined;
          try {
            if (raw.stdout.trim() !== "") partial = document(command, json(raw, argv, command), raw, argv);
          } catch {
            partial = undefined;
          }
          throw new CouldNotRun("the command could not run", output(raw, argv), partial);
        }
        const common = this.#common(command, raw, argv);
        const doc = raw.stdout.trim() === "" ? undefined : document(command, json(raw, argv, command), raw, argv);
        if (doc === undefined && common.outcome !== "interrupted") {
          throw new InvalidOutput(`${command} wrote no document on stdout`, output(raw, argv));
        }
        return { ...common, document: doc };
      },
    };
  }

  #planReport(options: object): Call<ReportResult> {
    const argv = buildArgv("report", { ...options, format: "json" });
    return { argv, finish: (raw) => ({ ...this.#common("report", raw, argv), report: document("report", json(raw, argv, "report"), raw, argv) }) };
  }

  #planExport(options: ExportOptions): Call<ExportResult | ExportSchemaResult> {
    const kind = (options.schema ?? "inventory") as Kind;
    const argv = buildArgv("export", { ...options, schema: kind });
    return {
      argv,
      finish: (raw) => {
        const common = this.#common("export", raw, argv);
        // With `outFile` the binary writes there, and standard output is empty.
        let file: string | undefined;
        let text = raw.stdout;
        if (options.outFile !== undefined) {
          file = this.#path(options.outFile);
          try {
            text = readFileSync(file, "utf8");
          } catch {
            throw new InvalidOutput(`export wrote no file at ${file}`, output(raw, argv));
          }
        }
        const data = json({ ...raw, stdout: text }, argv, "export");
        if (options.printSchema) {
          if (typeof data !== "object" || data === null || Array.isArray(data)) throw new InvalidOutput("export: the output is not a JSON Schema", output(raw, argv));
          return { ...common, kind, schema: data as Record<string, unknown>, file };
        }
        return { ...common, kind, document: document(kind, data, raw, argv), file };
      },
    };
  }

  // -- the commands, async

  /** Run the binary with these arguments and return the outcome and the raw output. */
  async run(args: readonly string[]): Promise<Result> {
    return this.#execute(this.#planGeneric([...args]));
  }

  /** Run any command of the contract, such as `client.command("discover aws", { regions: ["eu-west-2"] })`. */
  async command(path: string, options: object = {}): Promise<Result> {
    return this.#execute(this.#planGeneric(buildArgv(path, options)));
  }

  /** Run `arkwarden-import discover <cloud>` and read the selection file it writes. */
  async discover(options: DiscoverOptionsByCloud[C] = {} as DiscoverOptionsByCloud[C]): Promise<DiscoverResult> {
    return this.#execute(this.#planDiscover(options));
  }

  /** Run `arkwarden-import import <cloud>` and return its report. */
  async import(options: ImportOptionsByCloud[C] = {} as ImportOptionsByCloud[C]): Promise<ImportResult> {
    return this.#execute(this.#planImport(options));
  }

  /** Run `arkwarden-import drift` and read drift.json. A root that couldn't be checked throws CouldNotRun, whose `document` is what was written for the others. */
  async drift(options: DriftOptions = {}): Promise<DriftResult> {
    const { document: drift, ...rest } = await this.#execute(this.#planDocument("drift", options));
    return { ...rest, drift };
  }

  /** Run `arkwarden-import verify`: the checks of the verification gate for each root. A root that couldn't be checked throws CouldNotRun, whose `document` is what was written for the others. */
  async verify(options: VerifyOptions = {}): Promise<VerifyResult> {
    const { document: roots, ...rest } = await this.#execute(this.#planDocument("verify", options));
    return { ...rest, roots };
  }

  /** Read the report of an import's output directory (`out`). */
  async report(options: ReportOptions = {}): Promise<ReportResult> {
    return this.#execute(this.#planReport(options));
  }

  /**
   * Run `arkwarden-import export` (`schema` says which document; inventory by default) and return it,
   * typed. With `outFile` the binary writes the document there and it is read back; with
   * `printSchema: true` the result has the JSON Schema of the document, not the document.
   */
  export(options: ExportOptions & { printSchema: true }): Promise<ExportSchemaResult>;
  export(options?: ExportOptions & { printSchema?: false }): Promise<ExportResult>;
  export(options: ExportOptions): Promise<ExportResult | ExportSchemaResult>;
  async export(options: ExportOptions = {}): Promise<ExportResult | ExportSchemaResult> {
    return this.#execute(this.#planExport(options));
  }

  // -- the commands, sync

  runSync(args: readonly string[]): Result {
    return this.#executeSync(this.#planGeneric([...args]));
  }

  commandSync(path: string, options: object = {}): Result {
    return this.#executeSync(this.#planGeneric(buildArgv(path, options)));
  }

  discoverSync(options: DiscoverOptionsByCloud[C] = {} as DiscoverOptionsByCloud[C]): DiscoverResult {
    return this.#executeSync(this.#planDiscover(options));
  }

  importSync(options: ImportOptionsByCloud[C] = {} as ImportOptionsByCloud[C]): ImportResult {
    return this.#executeSync(this.#planImport(options));
  }

  driftSync(options: DriftOptions = {}): DriftResult {
    const { document: drift, ...rest } = this.#executeSync(this.#planDocument("drift", options));
    return { ...rest, drift };
  }

  verifySync(options: VerifyOptions = {}): VerifyResult {
    const { document: roots, ...rest } = this.#executeSync(this.#planDocument("verify", options));
    return { ...rest, roots };
  }

  reportSync(options: ReportOptions = {}): ReportResult {
    return this.#executeSync(this.#planReport(options));
  }

  exportSync(options: ExportOptions & { printSchema: true }): ExportSchemaResult;
  exportSync(options?: ExportOptions & { printSchema?: false }): ExportResult;
  exportSync(options: ExportOptions): ExportResult | ExportSchemaResult;
  exportSync(options: ExportOptions = {}): ExportResult | ExportSchemaResult {
    return this.#executeSync(this.#planExport(options));
  }
}

/** A client for one cloud's build of ArkWarden Import. */
export function createClient<C extends Cloud>(cloud: C, config: ClientConfig = {}): Client<C> {
  return new Client(cloud, config);
}
