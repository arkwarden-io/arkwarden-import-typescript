// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Estate } from "./generated/models/estate.js";
import type { Drift } from "./generated/models/drift.js";
import type { DriftDecisions } from "./generated/models/drift-decisions.js";
import type { DriftSummary } from "./generated/models/drift-summary.js";
import type { Gate } from "./generated/models/gate.js";
import type { Graph } from "./generated/models/graph.js";
import type { Inventory } from "./generated/models/inventory.js";
import type { OcsfFindings } from "./generated/models/ocsf-findings.js";
import type { OcsfInventory } from "./generated/models/ocsf-inventory.js";
import type { PolicyInput } from "./generated/models/policy-input.js";
import type { Report } from "./generated/models/report.js";
import type { Run } from "./generated/models/run.js";
import type { Selection } from "./generated/models/selection.js";
import type { VerifyResults } from "./generated/models/verify.js";
import { SCHEMAS } from "./generated/schemas.js";

/** The type of each kind of document. */
export interface Documents {
  report: Report;
  selection: Selection;
  verify: VerifyResults;
  drift: Drift;
  "drift-decisions": DriftDecisions;
  inventory: Inventory;
  run: Run;
  gate: Gate;
  graph: Graph;
  "drift-summary": DriftSummary;
  "ocsf-inventory": OcsfInventory;
  "ocsf-findings": OcsfFindings;
  estate: Estate;
  "policy-input": PolicyInput;
}

export type Kind = keyof Documents;

export const KINDS = Object.keys(SCHEMAS) as Kind[];

/** The kinds written as YAML: the selection file and the drift decisions file. */
const YAML_KINDS: ReadonlySet<string> = new Set(["selection", "drift-decisions"]);

/** A document that isn't what its kind says. `errors` has one line for each problem. */
export class DocumentError extends Error {
  override readonly name = "DocumentError";
  constructor(
    readonly kind: string,
    readonly errors: string[],
  ) {
    super(`not a valid ${kind} document: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? " ..." : ""}`);
  }
}

/** The JSON Schema of a kind of document, as the release published it. */
export function schema(kind: Kind): object {
  return known(kind);
}

function known(kind: string): object {
  const found = (SCHEMAS as Record<string, object | undefined>)[kind];
  if (found === undefined) throw new RangeError(`unknown kind of document "${kind}": one of ${Object.keys(SCHEMAS).join(", ")}`);
  return found;
}

/** Keywords under which an enum tells one shape from another, so it is not widened. */
const DECIDING = new Set(["if", "not", "oneOf", "anyOf"]);

/**
 * The schema as a reader takes it: closed objects open, enums widened. Constants stay,
 * and so do the enums that choose between the branches of a condition.
 */
function lenient(node: unknown, deciding = false): unknown {
  if (Array.isArray(node)) return node.map((n) => lenient(n, deciding));
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!deciding && key === "additionalProperties" && value === false) continue;
    if (!deciding && key === "enum") continue;
    out[key] = lenient(value, deciding || DECIDING.has(key));
  }
  return out;
}

const compiled = new Map<string, ValidateFunction>();

function validator(kind: string, strict: boolean): ValidateFunction {
  const key = `${kind}:${strict}`;
  const cached = compiled.get(key);
  if (cached !== undefined) return cached;
  const schemaOf = known(kind);
  // One instance for each validator: the schemas name themselves with an $id, which can be added once.
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const fn = ajv.compile((strict ? schemaOf : lenient(schemaOf)) as object);
  compiled.set(key, fn);
  return fn;
}

function load(kind: string, input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return YAML_KINDS.has(kind) ? parseYaml(input) : JSON.parse(input);
  } catch (err) {
    throw new DocumentError(kind, [(err as Error).message]);
  }
}

function check(kind: string, strict: boolean, value: unknown): void {
  const fn = validator(kind, strict);
  if (fn(value)) return;
  throw new DocumentError(
    kind,
    (fn.errors ?? []).map((e) => `${e.instancePath === "" ? "(document)" : e.instancePath}: ${e.message ?? "invalid"}`),
  );
}

/**
 * Read a document: the text of the file (JSON, or YAML for a selection file or a
 * decisions file) or what `JSON.parse` made of it.
 *
 * Lenient: a key the type doesn't know is accepted, and so is an enum value it
 * doesn't list, because a newer release of the same version may have added
 * them. A missing key or a value of the wrong type throws a {@link DocumentError}.
 */
export function parse<K extends Kind>(kind: K, input: unknown): Documents[K] {
  const value = load(kind, input);
  check(kind, false, value);
  return value as Documents[K];
}

/**
 * Check a document against its JSON Schema. Strict: a key or an enum value the
 * schema doesn't list is an error. Throws a {@link DocumentError}.
 */
export function validate<K extends Kind>(kind: K, input: unknown): asserts input is Documents[K] {
  check(kind, true, load(kind, input));
}

/**
 * The text of a document: JSON, or YAML for a selection file or a decisions file.
 * Strict: the document is checked against its schema first. YAML comments are not kept.
 */
export function stringify<K extends Kind>(kind: K, document: Documents[K]): string {
  check(kind, true, document);
  return YAML_KINDS.has(kind) ? stringifyYaml(document) : `${JSON.stringify(document, null, 2)}\n`;
}
