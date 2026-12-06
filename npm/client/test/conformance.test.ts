// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

// The shared cases (conformance/cases.json), run through the TypeScript client against the real
// binary: the binary itself and the Python client (arkwarden-import-python) run the same ones.
// Set ARKWARDEN_IMPORT_BINARY to a binary to run them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CouldNotRun, createClient } from "../src/index.js";
import { ROOT } from "./helpers.js";

interface Case {
  id: string;
  fixture?: string | null;
  method: "version" | "report" | "export";
  args: string[];
  options?: Record<string, string>;
  exit: number;
  golden?: string;
  ignore?: string[];
}

const CONFORMANCE = join(ROOT, "conformance");
const cases: Case[] = JSON.parse(readFileSync(join(CONFORMANCE, "cases.json"), "utf8")).cases;
const binary = process.env["ARKWARDEN_IMPORT_BINARY"];

// Run the binary as it runs outside CI: in GitHub Actions it names the run in each document.
// node --test runs each test file in its own process, so this touches no other file.
for (const name of Object.keys(process.env)) {
  if (name === "CI" || name.startsWith("GITHUB_")) delete process.env[name];
}

const prepare = (c: Case): string => {
  const dir = mkdtempSync(join(tmpdir(), "ak-conf-"));
  if (c.fixture) cpSync(join(CONFORMANCE, "fixtures", c.fixture), dir, { recursive: true });
  return dir;
};

const golden = (c: Case): unknown => without(JSON.parse(readFileSync(join(CONFORMANCE, c.golden as string), "utf8")), c);
const without = (doc: Record<string, unknown>, c: Case): Record<string, unknown> =>
  Object.fromEntries(Object.entries(doc).filter(([k]) => !(c.ignore ?? []).includes(k)));
const substitute = <T>(value: T, dir: string): T => JSON.parse(JSON.stringify(value).replaceAll("{dir}", dir.replaceAll("\\", "\\\\")));

describe("the binary itself", { skip: !binary && "ARKWARDEN_IMPORT_BINARY is not set" }, () => {
  for (const c of cases) {
    it(c.id, () => {
      const dir = prepare(c);
      const done = spawnSync(binary as string, substitute(c.args, dir), { encoding: "utf8" });
      assert.equal(done.status, c.exit, done.stderr);
      if (c.golden) assert.deepEqual(without(JSON.parse(done.stdout), c), golden(c));
    });
  }
});

describe("the TypeScript client", { skip: !binary && "ARKWARDEN_IMPORT_BINARY is not set" }, () => {
  for (const c of cases) {
    it(c.id, async () => {
      const dir = prepare(c);
      const client = createClient("aws", { binary: binary as string });
      // options are named as the flags are; the client's are camelCase
      const options = Object.fromEntries(
        Object.entries(substitute(c.options ?? {}, dir)).map(([k, v]) => [k.replace(/-(\w)/g, (_, ch: string) => ch.toUpperCase()), v]),
      );
      const call = async (): Promise<unknown> => {
        if (c.method === "version") return client.version();
        if (c.method === "report") return (await client.report(options)).report;
        return (await client.export(options)).document;
      };
      if (c.exit === 2) {
        await assert.rejects(call(), CouldNotRun);
        return;
      }
      assert.deepEqual(without((await call()) as Record<string, unknown>, c), golden(c));
    });
  }
});
