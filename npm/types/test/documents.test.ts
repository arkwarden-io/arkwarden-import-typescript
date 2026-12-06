// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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

const valid: [Kind, string][] = KINDS.flatMap((kind) =>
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
      [...KINDS, "invalid", "version"].sort(),
    );
  });

  for (const kind of KINDS) {
    it(`ships the ${kind} schema as the release published it`, () => {
      const file = join(ROOT, "upstream", "schemas", `${kind}-v1.schema.json`);
      assert.deepEqual(schema(kind), JSON.parse(readFileSync(file, "utf8")));
    });
  }

  assert.equal(valid.length, 26);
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
