// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLOUDS, FLAGS } from "../src/index.js";
import { buildArgv as build } from "../src/argv.js";

describe("arguments", () => {
  it("turns options into flags in the order given", () => {
    assert.deepEqual(build("import aws", { regions: ["eu-west-2", "us-east-1"], out: "infra", allowPartial: true, listParallel: 8 }), [
      "import", "aws", "--regions=eu-west-2", "--regions=us-east-1", "--out=infra", "--allow-partial=true", "--list-parallel=8",
    ]);
  });

  it("can turn a flag that is on by default off", () => {
    assert.ok(build("import aws", { mergeEnvironments: false }).includes("--merge-environments=false"));
  });

  it("skips undefined", () => {
    assert.deepEqual(build("import aws", { out: undefined }), ["import", "aws"]);
  });

  it("quotes a slice item that has a comma, as the flag reads it, and not an array item", () => {
    assert.deepEqual(build("import aws", { ownerKeys: ["a,b", 'say "x"', "plain"] }), [
      "import", "aws", '--owner-keys="a,b"', '--owner-keys="say ""x"""', "--owner-keys=plain",
    ]);
    assert.deepEqual(build("import aws", { id: ["a,b"] }), ["import", "aws", "--id=a,b"]);
  });

  it("takes the --match, --with-dependencies and --app options of the importer", () => {
    assert.deepEqual(build("import aws", { match: "tag:app=web", withDependencies: true }), [
      "import", "aws", "--match=tag:app=web", "--with-dependencies=true",
    ]);
    assert.deepEqual(build("discover aws", { app: ["web", "api"], appDependents: true }), [
      "discover", "aws", "--app=web", "--app=api", "--app-dependents=true",
    ]);
  });

  it("refuses an option the command doesn't have", () => {
    assert.throws(() => build("import aws", { regionz: ["x"] }), /no option "regionz"/);
    assert.throws(() => build("verify", { regions: ["x"] }), /no option "regions"/);
  });

  for (const [options, message] of [
    [{ allowPartial: "yes" }, /boolean/],
    [{ listParallel: "8" }, /integer/],
    [{ listParallel: 1.5 }, /integer/],
    [{ regions: "eu-west-2" }, /array of strings/],
    [{ out: 3 }, /string/],
    [{ rateLimit: "fast" }, /number/],
  ] as const) {
    it(`refuses ${JSON.stringify(options)}`, () => {
      assert.throws(() => build("import aws", options), message);
    });
  }

  it("refuses a command it doesn't know", () => {
    assert.throws(() => build("frobnicate", {}), RangeError);
  });

  it("gives a subcommand the persistent flags of its parents", () => {
    assert.deepEqual(FLAGS["discover aws"]?.["pick"], ["pick", "bool"]);
    assert.deepEqual(FLAGS["import aws"]?.["config"], ["config", "string"]);
  });

  it("has both commands for every cloud", () => {
    assert.deepEqual([...CLOUDS], ["aws", "azure", "google"]);
    for (const cloud of CLOUDS) assert.ok(FLAGS[`discover ${cloud}`] && FLAGS[`import ${cloud}`]);
  });
});
