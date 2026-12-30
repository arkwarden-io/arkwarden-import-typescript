// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { envValue, packaged } from "../src/binary.js";
import { setGraceForTests } from "../src/process.js";
import {
  BinaryNotFound,
  CouldNotRun,
  createClient,
  findBinary,
  InvalidOutput,
  UnexpectedExit,
  UnsupportedContract,
  type ClientConfig,
} from "../src/index.js";
import { DOCUMENTS, document, posix, Stub, VERSION_JSON, type EnvOptions } from "./helpers.js";

// a command that is stopped waits the grace period before it is signalled; keep it short here
before(() => setGraceForTests(300));
after(() => setGraceForTests(undefined));

const make = (stub: Stub, options: EnvOptions = {}, config: ClientConfig = {}) =>
  createClient("aws", { binary: stub.path, env: stub.env(options), ...config });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("results and exit codes", posix, () => {
  for (const [code, outcome] of [[0, "ok"], [1, "incomplete"], [3, "partial"], [143, "interrupted"]] as const) {
    it(`import returns a typed report for exit ${code}`, async () => {
      const stub = new Stub();
      const result = await make(stub, { stdout: document("report/full.json"), exit: code }).import({ regions: ["eu-west-2"], out: "infra", allowPartial: true });
      assert.equal(result.outcome, outcome);
      assert.equal(result.exitCode, code);
      assert.equal(result.report?.schema_version, 1);
      assert.deepEqual(result.report?.names?.clouds.map((c) => c.cloud), ["aws"]);
      assert.deepEqual(result.argv, ["import", "aws", "--regions=eu-west-2", "--out=infra", "--allow-partial=true", "--format=json"]);
    });
  }

  it("runs the version check once, then the command", async () => {
    const stub = new Stub();
    const client = make(stub, { stdout: document("report/sample.json") });
    await client.import({ regions: ["eu-west-2"] });
    await client.import();
    assert.deepEqual(stub.calls().map((c) => c[0]), ["version", "import", "import"]);
  });

  it("throws CouldNotRun with what the command said when it exits 2", async () => {
    const stub = new Stub();
    await assert.rejects(make(stub, { stderr: "no credentials found\n", exit: 2 }).import(), (err: CouldNotRun) => {
      assert.ok(err instanceof CouldNotRun);
      assert.equal(err.exitCode, 2);
      assert.match(err.stderr, /no credentials found/);
      assert.deepEqual(err.argv.slice(0, 2), ["import", "aws"]);
      return true;
    });
  });

  it("throws for an exit code the command does not have", async () => {
    const stub = new Stub();
    await assert.rejects(make(stub, { stdout: document("report/full.json"), exit: 9 }).import(), UnexpectedExit);
    await assert.rejects(make(stub, { stdout: document("report/full.json"), exit: 4 }).import(), UnexpectedExit); // drift's
  });

  it("throws when the output is not the document", async () => {
    const stub = new Stub();
    await assert.rejects(make(stub, { stdout: "Importing...\n" }).import(), (err: Error) => err instanceof InvalidOutput && /not JSON/.test(err.message));
    await assert.rejects(make(stub, { stdout: '{"schema_version": 1}' }).import(), InvalidOutput);
  });

  it("allows an interrupted import to have no report", async () => {
    const result = await make(new Stub(), { stdout: "", exit: 130 }).import();
    assert.equal(result.outcome, "interrupted");
    assert.equal(result.report, undefined);
  });

  it("reads the report file when stdout has none", async () => {
    const stub = new Stub();
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    mkdirSync(join(work, "infra", "_reports"), { recursive: true });
    const file = join(work, "infra", "_reports", "report.json");
    const extra = { STUB_WRITE: join(DOCUMENTS, "report", "sample.json"), STUB_WRITE_TO: file };
    const result = await make(stub, { stdout: "", extra }, { cwd: work }).import({ out: "infra" });
    assert.ok(result.report);
  });

  it("never returns a report or selection that this run did not write", async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    mkdirSync(join(work, "infra", "_reports"), { recursive: true });
    writeFileSync(join(work, "infra", "_reports", "report.json"), document("report/sample.json"));
    copyFileSync(join(DOCUMENTS, "selection", "edited.yaml"), join(work, "selection.yaml"));
    const client = make(new Stub(), { stdout: "" }, { cwd: work });
    await assert.rejects(client.import({ out: "infra" }), InvalidOutput);
    assert.throws(() => client.importSync({ out: "infra" }), InvalidOutput);
    const discovered = await client.discover();
    assert.equal(discovered.selection, undefined);
    assert.equal(discovered.selectionPath, undefined);
    const accounts = make(new Stub(), { stdout: "111122223333\n" }, { cwd: work });
    assert.equal((await accounts.import({ out: "infra", printAccounts: true })).report, undefined);
    assert.equal((await accounts.discover({ printAccounts: true })).selection, undefined);
  });

  it("tells drift from a rejected edit, and never reads 1 as drift", async () => {
    for (const [code, outcome] of [[0, "ok"], [4, "drift"], [5, "rejected"]] as const) {
      const result = await make(new Stub(), { stdout: document("drift/full.json"), exit: code }).drift({ detailedExitcode: true, out: "infra" });
      assert.equal(result.outcome, outcome);
      assert.ok(result.drift);
    }
    await assert.rejects(make(new Stub(), { stdout: document("drift/full.json"), exit: 1 }).drift(), UnexpectedExit);
  });

  it("verify returns one entry for each root", async () => {
    const result = await make(new Stub(), { stdout: document("verify/sample.json"), exit: 1 }).verify({ out: "infra" });
    assert.equal(result.outcome, "incomplete");
    assert.deepEqual(result.roots?.map((r) => r.path), ["aws/1/eu-west-2", "aws/eu-west-2"]);
  });

  it("keeps the document of the roots drift and verify could check when another could not be", async () => {
    for (const [command, file] of [["drift", "drift/full.json"], ["verify", "verify/sample.json"]] as const) {
      const stdout = document(file);
      const partial = await make(new Stub(), { stdout, exit: 2, stderr: "aws/1/global: init failed\n" })[command]({ out: "infra" }).then(
        () => assert.fail("must throw"),
        (err: unknown) => {
          assert.ok(err instanceof CouldNotRun);
          assert.equal(err.exitCode, 2);
          assert.match(err.stderr, /init failed/);
          return err.document;
        },
      );
      assert.deepEqual(partial, JSON.parse(stdout));
      assert.throws(() => make(new Stub(), { stdout, exit: 2 })[`${command}Sync`]({ out: "infra" }), (err: unknown) => err instanceof CouldNotRun && err.document !== undefined);
    }
  });

  it("has no document when drift or verify exit 2 without one, or with output that is not one", async () => {
    for (const stdout of ["", "Checking...\n", '{"roots": 1}']) {
      for (const command of ["drift", "verify"] as const) {
        await assert.rejects(make(new Stub(), { stdout, exit: 2 })[command](), (err: unknown) => err instanceof CouldNotRun && err.document === undefined);
      }
    }
    await assert.rejects(make(new Stub(), { stdout: document("report/full.json"), exit: 2 }).import(), (err: unknown) => err instanceof CouldNotRun && err.document === undefined);
  });

  it("report reads an output directory", async () => {
    const stub = new Stub();
    const result = await make(stub, { stdout: document("report/full.json") }).report({ out: "infra" });
    assert.equal(result.report.exit_code, 3);
    assert.deepEqual(stub.calls().at(-1), ["report", "--out=infra", "--format=json"]);
  });

  it("export returns the document the schema names, inventory by default", async () => {
    const stub = new Stub();
    const client = make(stub, { stdout: document("inventory/full.json") });
    const result = await client.export({ schema: "inventory", out: "infra" });
    assert.equal(result.kind, "inventory");
    assert.deepEqual(stub.calls().at(-1), ["export", "--schema=inventory", "--out=infra"]);
    await client.export();
    assert.deepEqual(stub.calls().at(-1), ["export", "--schema=inventory"]);
  });

  it("export reads the document back from outFile, which the binary writes instead of standard output", async () => {
    const stub = new Stub();
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    const extra = { STUB_WRITE: join(DOCUMENTS, "inventory", "full.json"), STUB_WRITE_TO: join(work, "inventory.json") };
    const client = make(stub, { stdout: "", extra }, { cwd: work });
    const result = await client.export({ schema: "inventory", out: "infra", outFile: "inventory.json" });
    assert.equal(result.kind, "inventory");
    assert.equal(result.file, join(work, "inventory.json"));
    assert.deepEqual(result.document, JSON.parse(document("inventory/full.json")));
    assert.deepEqual(stub.calls().at(-1), ["export", "--schema=inventory", "--out=infra", "--out-file=inventory.json"]);
    assert.equal(client.exportSync({ outFile: "inventory.json" }).file, join(work, "inventory.json"));
    assert.equal((await make(new Stub(), { stdout: document("inventory/full.json") }).export()).file, undefined);
  });

  it("export throws InvalidOutput when the file outFile names was not written", async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    await assert.rejects(make(new Stub(), { stdout: "" }, { cwd: work }).export({ outFile: "missing.json" }), (err: unknown) => err instanceof InvalidOutput && /missing\.json/.test(err.message));
  });

  it("export with printSchema returns the JSON Schema, not a document", async () => {
    const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", title: "Inventory", type: "object" };
    const stub = new Stub();
    const result = await make(stub, { stdout: JSON.stringify(schema) }).export({ schema: "inventory", printSchema: true });
    assert.deepEqual(result.schema, schema);
    assert.equal(result.kind, "inventory");
    assert.deepEqual(stub.calls().at(-1), ["export", "--schema=inventory", "--print-schema=true"]);
    assert.deepEqual(make(new Stub(), { stdout: JSON.stringify(schema) }).exportSync({ printSchema: true }).schema, schema);
    await assert.rejects(make(new Stub(), { stdout: "[1]" }).export({ printSchema: true }), InvalidOutput);

    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    writeFileSync(join(work, "schema-in.json"), JSON.stringify(schema));
    const extra = { STUB_WRITE: join(work, "schema-in.json"), STUB_WRITE_TO: join(work, "inventory.schema.json") };
    const toFile = await make(new Stub(), { stdout: "", extra }, { cwd: work }).export({ printSchema: true, outFile: "inventory.schema.json" });
    assert.deepEqual(toFile.schema, schema);
    assert.equal(toFile.file, join(work, "inventory.schema.json"));
  });

  it("discover opens no picker and reads the selection file", async () => {
    const stub = new Stub();
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    const extra = { STUB_WRITE: join(DOCUMENTS, "selection", "edited.yaml"), STUB_WRITE_TO: join(work, "selection.yaml") };
    const result = await make(stub, { stdout: '{"discovered": 3}', extra }, { cwd: work }).discover({ regions: ["eu-west-2"] });
    assert.deepEqual(result.summary, { discovered: 3 });
    assert.equal(result.selection?.version, 1);
    assert.equal(result.selectionPath, join(work, "selection.yaml"));
    assert.deepEqual(stub.calls().at(-1), ["discover", "aws", "--pick=false", "--regions=eu-west-2", "--format=json"]);
  });

  it("returns no report or selection for a check, which writes none, whatever is on disk", async () => {
    const work = mkdtempSync(join(tmpdir(), "ak-cwd-"));
    const client = make(new Stub(), { stdout: "" }, { cwd: work });
    assert.equal((await client.import({ check: true })).report, undefined);
    mkdirSync(join(work, "infrastructure", "_reports"), { recursive: true });
    copyFileSync(join(DOCUMENTS, "report", "empty.json"), join(work, "infrastructure", "_reports", "report.json"));
    copyFileSync(join(DOCUMENTS, "selection", "edited.yaml"), join(work, "selection.yaml"));
    const result = await client.import({ check: true });
    assert.equal(result.outcome, "ok");
    assert.equal(result.report, undefined);
    assert.equal(client.importSync({ check: true }).report, undefined);
    const discovered = await client.discover({ check: true });
    assert.equal(discovered.selection, undefined);
    assert.equal(discovered.selectionPath, undefined);
  });

  it("run and command are the generic way", async () => {
    const stub = new Stub();
    const client = make(stub, { stdout: "hello\n", exit: 1 });
    assert.equal((await client.run(["services"])).stdout, "hello\n");
    assert.equal((await client.command("discover aws", { regions: ["x"] })).outcome, "incomplete");
    assert.deepEqual(stub.calls().at(-1), ["discover", "aws", "--regions=x"]);
  });

  it("checks the options before anything runs", async () => {
    const stub = new Stub();
    // @ts-expect-error not an option of `import aws`
    await assert.rejects(make(stub).import({ regionz: ["x"] }), TypeError);
    assert.deepEqual(stub.calls(), []);
  });

  it("has a sync twin of each command", () => {
    const stub = new Stub();
    const client = make(stub, { stdout: document("report/full.json"), exit: 3, stderr: "log\n" }, { onStderr: (l) => lines.push(l) });
    const lines: string[] = [];
    const result = client.importSync({ regions: ["eu-west-2"] });
    assert.equal(result.outcome, "partial");
    assert.deepEqual(lines, ["log"]);
    assert.equal(client.versionSync().contract, 1);
    assert.throws(() => make(new Stub(), { exit: 2 }).importSync(), CouldNotRun);
  });
});

describe("the contract", posix, () => {
  it("refuses a binary with another contract before it runs a command", async () => {
    const stub = new Stub();
    await assert.rejects(make(stub, { stdout: document("report/full.json"), version: { ...VERSION_JSON, contract: 2 } }).import(), UnsupportedContract);
    assert.deepEqual(stub.calls(), [["version"]]);
  });

  it("can be told not to check", async () => {
    const stub = new Stub();
    const result = await make(stub, { stdout: document("report/sample.json"), version: { ...VERSION_JSON, contract: 9 } }, { checkContract: false }).import();
    assert.ok(result.report);
    assert.ok(!stub.calls().some((c) => c[0] === "version"));
  });

  it("returns what the binary says about itself", async () => {
    const info = await make(new Stub()).version();
    assert.equal(info.version, "v0.1.0");
    assert.deepEqual(info.cloud, ["aws"]);
  });

  it("refuses a program that is not the binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ak-fake-"));
    const fake = join(dir, "fake");
    writeFileSync(fake, "#!/bin/sh\necho hello\n", { mode: 0o755 });
    await assert.rejects(createClient("aws", { binary: fake }).version(), InvalidOutput);
  });
});

describe("finding the binary", posix, () => {
  it("looks in the order the docs say", () => {
    const stub = new Stub();
    assert.equal(findBinary("aws", { binary: "/x/y" }), "/x/y");
    assert.equal(findBinary("aws", { env: { ARKWARDEN_IMPORT_BINARY: stub.path } }), stub.path);
    assert.equal(findBinary("aws", { env: { PATH: stub.work } }), stub.path);
  });

  it("ignores empty and relative PATH entries, which point into the working directory", () => {
    const stub = new Stub();
    const here = process.cwd();
    try {
      process.chdir(stub.work);
      assert.throws(() => findBinary("google", { env: { PATH: `.${delimiter}${delimiter}` } }), BinaryNotFound);
    } finally {
      process.chdir(here);
    }
  });

  it("says what to install when there is none", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ak-empty-"));
    assert.throws(() => findBinary("google", { env: { PATH: empty } }), (err: Error) => err instanceof BinaryNotFound && /npm install @arkwarden\/import-google/.test(err.message));
    await assert.rejects(createClient("aws", { binary: join(empty, "missing") }).version(), BinaryNotFound);
  });
});

describe("environment variable names", () => {
  it("are case-insensitive on Windows only", () => {
    assert.equal(envValue({ Path: "C:\\bin" }, "PATH", "win32"), "C:\\bin");
    assert.equal(envValue({ Path: "/bin" }, "PATH", "linux"), undefined);
    assert.equal(envValue({ PATH: "/bin" }, "PATH", "linux"), "/bin");
  });

  it("take the spelling added last on Windows", () => {
    assert.equal(envValue({ Path: "first", PATH: "last" }, "PATH", "win32"), "last");
    assert.equal(envValue({ PATH: "first", Path: "last" }, "PATH", "win32"), "last");
    assert.equal(envValue({ PATH: "set", Path: undefined }, "PATH", "win32"), "set");
  });

  it("let a client on Windows find the binary on a PATH spelled Path", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "ak-path-"));
    const exe = join(dir, "arkwarden-import.exe");
    copyFileSync(process.execPath, exe);
    // what the client builds: process.env's own spelling of the name, plus the variables it is given
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH")), Path: dir };
    assert.equal(findBinary("google", { env }), exe);
  });
});

describe("the binary package of a cloud", () => {
  const notFound = (what: string): Error => Object.assign(new Error(`Cannot find module '${what}'\nRequire stack:\n- x.js`), { code: "MODULE_NOT_FOUND" });

  it("is not installed when its own module is not found", () => {
    assert.equal(packaged("aws", () => { throw notFound("@arkwarden/import-aws"); }), undefined);
  });

  it("is a problem when the package fails for another reason", () => {
    assert.throws(() => packaged("aws", () => { throw notFound("some-dependency"); }), /some-dependency/);
    assert.throws(() => packaged("aws", () => { throw new SyntaxError("broken"); }), SyntaxError);
  });

  it("returns the error of a package that cannot say where its binary is", () => {
    const cause = new Error("@arkwarden/import-aws-linux-x64 is not installed");
    const found = packaged("aws", () => ({ binaryPath: () => { throw cause; } }));
    assert.deepEqual(found, { error: cause });
    assert.deepEqual(packaged("aws", () => ({ binaryPath: () => "/x/arkwarden-import" })), { path: "/x/arkwarden-import" });
  });

  it("reports why the binary is missing instead of saying to install the package that is installed", () => {
    const cause = new Error("@arkwarden/import-aws-linux-x64 is not installed: run npm install again");
    const empty = mkdtempSync(join(tmpdir(), "ak-empty-"));
    const load = () => ({ binaryPath: () => { throw cause; } });
    assert.throws(
      () => findBinary("aws", { env: { PATH: empty }, load }),
      (err: Error) => err instanceof BinaryNotFound && /run npm install again/.test(err.message) && !/install one with/.test(err.message) && err.cause === cause,
    );
    assert.throws(() => findBinary(undefined, { env: { PATH: empty }, load }), (err: Error) => err instanceof BinaryNotFound && err.cause === cause);
  });

  it("still lets PATH or the environment variable stand in for a broken package", { skip: process.platform === "win32" && "the stand-in binary is a shell script" }, () => {
    const stub = new Stub();
    const load = () => ({ binaryPath: () => { throw new Error("no platform package"); } });
    assert.equal(findBinary("aws", { env: { PATH: stub.work }, load }), stub.path);
    assert.equal(findBinary("aws", { env: { ARKWARDEN_IMPORT_BINARY: "/x/y" }, load }), "/x/y");
  });
});

describe("the environment, stderr and time", posix, () => {
  it("streams stderr line by line while the command runs", async () => {
    const stub = new Stub();
    const lines: string[] = [];
    const client = make(stub, { stdout: document("report/sample.json"), stderr: "one\ntwo\nthree\n", extra: { STUB_SLEEP: "4" } }, { onStderr: (l) => lines.push(l) });
    const result = await client.import();
    assert.deepEqual(lines, ["one", "two", "three"]);
    assert.equal(result.stderr, "one\ntwo\nthree\n");
  });

  it("stops a command that takes too long", async () => {
    const stub = new Stub();
    const pidfile = join(stub.work, "pid");
    const started = Date.now();
    await assert.rejects(make(stub, { stdout: document("report/sample.json"), extra: { STUB_SLEEP: "600", STUB_PIDFILE: pidfile } }, { timeout: 500 }).import(), /timed out/);
    assert.ok(Date.now() - started < 8000);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!alive(Number(readFileSync(pidfile, "utf8"))));
  });

  it("stops a command when it is aborted", async () => {
    const stub = new Stub();
    const pidfile = join(stub.work, "pid");
    const controller = new AbortController();
    const pending = make(stub, { stdout: document("report/sample.json"), extra: { STUB_SLEEP: "600", STUB_PIDFILE: pidfile } }, { signal: controller.signal }).import();
    for (let i = 0; i < 100 && !existsSync(pidfile); i++) await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await assert.rejects(pending, /aborted/);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!alive(Number(readFileSync(pidfile, "utf8"))));
  });

  it("gives the binary this process's environment plus what is given", async () => {
    const stub = new Stub();
    writeFileSync(join(stub.work, "arkwarden-import"), '#!/bin/sh\nif [ "$1" = version ]; then cat "$STUB_VERSION"; else echo "$AWS_PROFILE $EXTRA"; fi\n');
    process.env["AWS_PROFILE"] = "from-parent";
    try {
      const client = createClient("aws", { binary: stub.path, env: { STUB_VERSION: stub.env()["STUB_VERSION"], EXTRA: "x" } });
      assert.equal((await client.run(["services"])).stdout.trim(), "from-parent x");
    } finally {
      delete process.env["AWS_PROFILE"];
    }
  });
});

describe("the process around the binary", posix, () => {
  it("gives the binary a pipe of its own for stdin, with nothing written to it, and asks it to stop when that ends", async () => {
    const stub = new Stub();
    writeFileSync(
      join(stub.work, "arkwarden-import"),
      '#!/bin/sh\nif [ "$1" = version ]; then cat "$STUB_VERSION"; else { [ -p /dev/stdin ] || [ -S /dev/stdin ]; } && echo "pipe $ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE"; fi\n',
    );
    const client = createClient("aws", { binary: stub.path, env: { STUB_VERSION: stub.env()["STUB_VERSION"] } });
    assert.equal((await client.run(["x"])).stdout, "pipe true\n");
  });
});
