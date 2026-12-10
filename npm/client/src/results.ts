// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import type { Documents, Drift, Kind, Report, Selection, VerifyResults } from "@arkwarden/import-types";

/**
 * What became of a command that ran (docs/reference/stability.md, "Exit codes"). Every value
 * but `ok` is a result: the command wrote its output and the document says what it found. A
 * command that could not run throws `CouldNotRun` instead.
 */
export type Outcome =
  /** Exit 0: it did what it was asked, and nothing it found is left over. */
  | "ok"
  /** Exit 1: it ran and its result is incomplete (an import that left something out, a failed check). */
  | "incomplete"
  /** Exit 3: an import with `allowPartial` could not import something, and the output has the rest. */
  | "partial"
  /** Exit 4: drift is left (drift with `detailedExitcode`). */
  | "drift"
  /** Exit 5: a change drift was told to accept failed verification, so its edit was not written. */
  | "rejected"
  /** Exit 130 or 143: it was interrupted or terminated. */
  | "interrupted";

export const EXIT_OUTCOMES: Readonly<Record<number, Outcome>> = {
  0: "ok",
  1: "incomplete",
  3: "partial",
  4: "drift",
  5: "rejected",
  130: "interrupted",
  143: "interrupted",
};

/** A finished command. */
export interface Result {
  outcome: Outcome;
  exitCode: number;
  /** The arguments the binary was run with, without the program. */
  argv: readonly string[];
  stdout: string;
  stderr: string;
}

export interface ImportResult extends Result {
  /** The import report; undefined only if the import was interrupted before it wrote one. */
  report: Report | undefined;
}

export interface DiscoverResult extends Result {
  /** The summary `discover --format json` prints, by what manages the resources. It has no schema file yet. */
  summary: Record<string, unknown> | undefined;
  selectionPath: string | undefined;
  /** The selection file discover wrote, read. */
  selection: Selection | undefined;
}

export interface DriftResult extends Result {
  drift: Drift | undefined;
}

export interface VerifyResult extends Result {
  /** One entry for each root checked. */
  roots: VerifyResults | undefined;
}

export interface ReportResult extends Result {
  report: Report;
}

export interface ExportResult<K extends Kind = Kind> extends Result {
  kind: K;
  /** The document the schema names. */
  document: Documents[K];
  /** Where the binary wrote it, with `outFile`; undefined if it came on standard output. */
  file: string | undefined;
}

/** What `export` gives with `printSchema`: the JSON Schema of the document `schema` names, not the document. */
export interface ExportSchemaResult extends Result {
  kind: Kind;
  /** The JSON Schema. */
  schema: Record<string, unknown>;
  /** Where the binary wrote it, with `outFile`; undefined if it came on standard output. */
  file: string | undefined;
}
