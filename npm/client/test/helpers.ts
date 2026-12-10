// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The root of the repository (this file is dist-test/test/helpers.js). */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const DOCUMENTS = join(ROOT, "conformance", "documents");

export const document = (name: string): string => readFileSync(join(DOCUMENTS, name), "utf8");

export const VERSION_JSON = {
  version: "v0.1.0",
  cloud: ["aws"],
  engine_support: { terraform: { minimum: "1.5.0", tested: "1.17.0" }, opentofu: { minimum: "1.6.0", tested: "1.13.0" } },
  contract: 1,
  commit: "unknown",
};

// A stand-in for the binary. `version` prints $STUB_VERSION; any other command logs its arguments to
// $STUB_LOG, prints $STUB_STDOUT (a file) to stdout and $STUB_STDERR (a file) to stderr, and exits $STUB_EXIT.
// With $STUB_SLEEP it waits that many 50ms steps first, stopping on SIGTERM unless $STUB_IGNORE_TERM is set.
const STUB = `#!/bin/sh
if [ "$1" = "version" ]; then
  [ -n "$STUB_LOG" ] && echo "version" >> "$STUB_LOG"
  cat "$STUB_VERSION"
  exit 0
fi
if [ -n "$STUB_LOG" ]; then
  { for a in "$@"; do printf '%s\\n' "$a"; done; echo "--"; } >> "$STUB_LOG"
fi
[ -n "$STUB_SLEEP" ] && { trap 'exit 143' TERM; trap 'exit 130' INT; }
[ -n "$STUB_IGNORE_TERM" ] && trap '' TERM
[ -n "$STUB_PIDFILE" ] && echo $$ > "$STUB_PIDFILE"
[ -n "$STUB_SLEEP" ] && { i=0; while [ $i -lt $STUB_SLEEP ]; do sleep 0.05; i=$((i+1)); done; }
[ -n "$STUB_STDERR" ] && cat "$STUB_STDERR" >&2
[ -n "$STUB_WRITE" ] && cp "$STUB_WRITE" "$STUB_WRITE_TO"
[ -n "$STUB_STDOUT" ] && cat "$STUB_STDOUT"
exit "\${STUB_EXIT:-0}"
`;

export interface EnvOptions {
  stdout?: string;
  stderr?: string;
  exit?: number;
  version?: object;
  extra?: Record<string, string>;
}

export class Stub {
  readonly work = mkdtempSync(join(tmpdir(), "ak-stub-"));
  readonly path = join(this.work, "arkwarden-import");
  readonly log = join(this.work, "log");

  constructor() {
    writeFileSync(this.path, STUB);
    chmodSync(this.path, 0o755);
  }

  env(options: EnvOptions = {}): Record<string, string> {
    const versionFile = join(this.work, "version.json");
    writeFileSync(versionFile, JSON.stringify(options.version ?? VERSION_JSON));
    const env: Record<string, string> = { STUB_VERSION: versionFile, STUB_EXIT: String(options.exit ?? 0), STUB_LOG: this.log };
    if (options.stdout !== undefined) {
      writeFileSync(join(this.work, "stdout"), options.stdout);
      env["STUB_STDOUT"] = join(this.work, "stdout");
    }
    if (options.stderr) {
      writeFileSync(join(this.work, "stderr"), options.stderr);
      env["STUB_STDERR"] = join(this.work, "stderr");
    }
    return { ...env, ...options.extra };
  }

  calls(): string[][] {
    if (!existsSync(this.log)) return [];
    const calls: string[][] = [];
    let current: string[] = [];
    for (const line of readFileSync(this.log, "utf8").split("\n").slice(0, -1)) {
      if (line === "--") {
        calls.push(current);
        current = [];
      } else if (line === "version") calls.push(["version"]);
      else current.push(line);
    }
    return calls;
  }
}

export const posix = process.platform === "win32" ? { skip: "the stand-in binary is a shell script" } : {};
