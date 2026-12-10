// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { DocumentError, KINDS, parse, parseVersionInfo, schema, stringify, validate, type Kind } from "../src/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DOCUMENTS = join(ROOT, "conformance", "documents");

const asData = (file: string): unknown => {
  const text = readFileSync(file, "utf8");
  return file.endsWith(".yaml") ? parseYaml(text) : JSON.parse(text);
};

// Kinds that the conformance set has no documents of yet (estate, policy-input) have no directory.
const withDocuments = KINDS.filter((kind) => existsSync(join(DOCUMENTS, kind)));

const valid: [Kind, string][] = withDocuments.flatMap((kind) =>
  readdirSync(join(DOCUMENTS, kind))
    .sort()
    .map((name): [Kind, string] => [kind, join(DOCUMENTS, kind, name)]),
);

describe("documents of the release", () => {
  it("has a schema for every kind there is, and no other", () => {
    const released = readdirSync(join(ROOT, "upstream", "schemas"))
      .map((f) => f.replace("-v1.schema.json", ""))
      .sort();
    assert.deepEqual([...KINDS].sort(), released);
    assert.deepEqual(
      readdirSync(DOCUMENTS).sort(),
      [...withDocuments, "invalid", "version"].sort(),
    );
  });

  for (const kind of KINDS) {
    it(`ships the ${kind} schema as the release published it`, () => {
      const file = join(ROOT, "upstream", "schemas", `${kind}-v1.schema.json`);
      assert.deepEqual(schema(kind), JSON.parse(readFileSync(file, "utf8")));
    });
  }

  assert.equal(valid.length, 27);
  for (const [kind, file] of valid) {
    it(`reads, validates and writes ${kind}/${file.split("/").pop()}`, () => {
      const text = readFileSync(file, "utf8");
      const doc = parse(kind, text);
      validate(kind, text);
      assert.deepEqual(doc, asData(file)); // reading keeps what is there
      // Writing and reading again gives the same data.
      assert.deepEqual(parse(kind, stringify(kind, doc)), asData(file));
    });
  }
});

describe("invalid documents", () => {
  const cases: { file: string; kind: Kind; lenient_ok: boolean }[] = JSON.parse(
    readFileSync(join(ROOT, "conformance", "invalid.json"), "utf8"),
  ).cases;
  for (const c of cases) {
    it(c.file, () => {
      const text = readFileSync(join(DOCUMENTS, c.file), "utf8");
      assert.throws(() => validate(c.kind, text), DocumentError); // strict rejects every one
      if (c.lenient_ok) assert.doesNotThrow(() => parse(c.kind, text));
      else assert.throws(() => parse(c.kind, text), DocumentError);
    });
  }
});

describe("graph access edges", () => {
  const access = () => JSON.parse(readFileSync(join(DOCUMENTS, "graph", "access.json"), "utf8"));

  it("reads principal nodes and access edges", () => {
    const doc = parse("graph", JSON.stringify(access()));
    assert.ok(doc.nodes.some((n) => n.kind === "principal"));
    assert.ok(doc.edges.some((e) => e.kind === "can_read" && e.basis && e.confidence));
  });

  it("wants an account on a resource node, but not on a principal", () => {
    const doc = access();
    const principal = doc.nodes.find((n: { kind: string }) => n.kind === "principal");
    assert.equal(principal.account, undefined);
    delete doc.nodes.find((n: { kind: string }) => n.kind === "resource").account;
    assert.throws(() => validate("graph", JSON.stringify(doc)), DocumentError);
  });

  for (const missing of ["basis", "confidence"]) {
    it(`refuses an access edge with no ${missing}`, () => {
      const doc = access();
      delete doc.edges[0][missing];
      assert.throws(() => validate("graph", JSON.stringify(doc)), DocumentError);
    });
  }

  it("refuses an edge kind it doesn't know", () => {
    const doc = access();
    doc.edges[0].kind = "can_delete";
    assert.throws(() => validate("graph", JSON.stringify(doc)), DocumentError);
  });
});

describe("reading and writing", () => {
  it("checks a document before it writes it", () => {
    const gate = parse("gate", readFileSync(join(DOCUMENTS, "gate", "full.json"), "utf8"));
    const first = gate.checks[0];
    assert.ok(first);
    (first.reason_codes as string[]).push("a_new_reason");
    assert.throws(() => stringify("gate", gate), DocumentError);
  });

  it("throws a DocumentError for text that isn't JSON", () => {
    assert.throws(() => parse("report", "{not json"), DocumentError);
  });

  it("refuses a kind it doesn't know", () => {
    assert.throws(() => parse("nope" as Kind, "{}"), RangeError);
  });

  it("reads a version info", () => {
    const info = parseVersionInfo(readFileSync(join(DOCUMENTS, "version", "aws.json"), "utf8"));
    assert.equal(info.contract, 1);
    assert.deepEqual(info.cloud, ["aws"]);
    assert.throws(() => parseVersionInfo({ version: "v0.1.0" }));
  });
});

describe("names and naming", () => {
  const read = (kind: Kind, ...path: string[]) => readFileSync(join(DOCUMENTS, kind, ...path), "utf8");

  it("reads the names section of a report", () => {
    const names = parse("report", read("report", "full.json")).names;
    assert.ok(names);
    assert.equal(names.pattern, "{workload}-{env}");
    assert.deepEqual(names.presets, ["azure-caf"]);
    assert.deepEqual(names.clouds[0], {
      cloud: "aws",
      imported: 2,
      judged: 1,
      not_judged: 1,
      convention_judged: 2,
      convention_not_judged: 0,
    });
    assert.equal(names.invalid[0]?.address, "aws_s3_bucket.logs");
    assert.match(names.off_convention[0]?.problem ?? "", /^doesn't follow the convention/);
  });

  it("reads a report without names as having none", () => {
    assert.equal(parse("report", read("report", "empty.json")).names, undefined);
  });

  it("reads the naming block of a selection file", () => {
    const naming = parse("selection", read("selection", "full.yaml")).naming;
    assert.ok(naming);
    assert.equal(naming.pattern, "{abbr}-{workload}-{env}-{region}-{instance}");
    assert.deepEqual(naming.preset, ["azure-caf"]);
    assert.deepEqual(naming.env, ["dev", "prod"]);
    assert.deepEqual(naming.regions, { uksouth: "uks" });
    assert.deepEqual(naming.exempt, ["azurerm_resource_group.legacy_*"]);
  });

  it("rejects a null list in the names section, strictly and when reading", () => {
    const text = readFileSync(join(DOCUMENTS, "invalid", "report-null-names-list.json"), "utf8");
    assert.throws(() => validate("report", text), (e: unknown) => e instanceof DocumentError && e.errors.some((l) => l.includes("names")));
    assert.throws(() => parse("report", text), DocumentError);
  });
});
