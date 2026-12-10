// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { accessSync, constants } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { BinaryNotFound } from "./errors.js";
import { CLOUDS, type Cloud } from "./options.js";

/** A path in this variable beats everything but an explicit `binary`. */
export const BINARY_ENV = "ARKWARDEN_IMPORT_BINARY";

const require = createRequire(import.meta.url);

/** Loads a module by name; `require`, except in tests. */
type Loader = (id: string) => unknown;

/**
 * The value of an environment variable. On Windows names are case-insensitive, and an object
 * made from `process.env` keeps the case the system gave them (`Path`, not `PATH`); the last of
 * several spellings wins, as the one added last to the environment is meant to.
 */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env[name];
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === name.toUpperCase() && value !== undefined) found = value;
  }
  return found;
}

/** A binary package's own `binaryPath()` failed, or the package would not load. */
type Packaged = { path: string } | { error: Error } | undefined;

/**
 * The binary in the installed package of a cloud: undefined if the package isn't installed, and
 * the error if it is but can't say where its binary is (for example, the package of this
 * platform is missing) or can't be loaded.
 */
export function packaged(cloud: Cloud, load: Loader = require): Packaged {
  const name = `@arkwarden/import-${cloud}`;
  let pkg: { binaryPath(): string };
  try {
    pkg = load(name) as { binaryPath(): string };
  } catch (err) {
    // Only the package itself being absent means it isn't installed; one of its own
    // dependencies being absent, or any other failure, is a problem to report.
    const e = err as NodeJS.ErrnoException;
    if (e.code === "MODULE_NOT_FOUND" && e.message.includes(`'${name}'`)) return undefined;
    throw err;
  }
  try {
    return { path: pkg.binaryPath() };
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/** The clouds whose binary package is installed. */
export function installedClouds(): Cloud[] {
  return CLOUDS.filter((cloud) => {
    const found = packaged(cloud);
    return found !== undefined && "path" in found;
  });
}

function onPath(env: NodeJS.ProcessEnv): string | undefined {
  const names = process.platform === "win32" ? ["arkwarden-import.exe"] : ["arkwarden-import"];
  for (const dir of (envValue(env, "PATH") ?? "").split(delimiter)) {
    // An empty or relative entry is the working directory, or a folder under it: a binary
    // planted in the repository being imported would run. Only absolute entries count.
    if (!dir || !isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = resolve(join(dir, name));
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/**
 * The path of the binary to run, in this order: `binary`, ARKWARDEN_IMPORT_BINARY, the binary
 * package of `cloud` (or the only one installed, if no cloud is given), and `arkwarden-import`
 * on PATH. Throws BinaryNotFound, saying what to install.
 */
export function findBinary(cloud?: Cloud, options: { binary?: string; env?: NodeJS.ProcessEnv; load?: Loader } = {}): string {
  if (options.binary !== undefined) return options.binary;
  const env = options.env ?? process.env;
  const fromEnv = envValue(env, BINARY_ENV);
  if (fromEnv) return fromEnv;
  const load = options.load ?? require;
  // An installed package that cannot say where its binary is is not a reason to skip PATH, but it
  // is what to report if PATH has none.
  let broken: Error | undefined;
  if (cloud !== undefined) {
    const found = packaged(cloud, load);
    if (found !== undefined && "path" in found) return found.path;
    if (found !== undefined) broken = found.error;
  } else {
    const installed: { cloud: Cloud; path: string }[] = [];
    for (const c of CLOUDS) {
      const found = packaged(c, load);
      if (found === undefined) continue;
      if ("path" in found) installed.push({ cloud: c, path: found.path });
      else broken ??= found.error;
    }
    if (installed.length === 1) return (installed[0] as { path: string }).path;
    if (installed.length > 1) throw new BinaryNotFound(`binaries for ${installed.map((i) => i.cloud).join(", ")} are installed: say which cloud to use`);
  }
  const found = onPath(env);
  if (found !== undefined) return found;
  if (broken !== undefined) {
    throw new BinaryNotFound(`${broken.message} (or put arkwarden-import on PATH, or set ${BINARY_ENV})`, { cause: broken });
  }
  throw new BinaryNotFound(
    `no arkwarden-import binary found: install one with \`npm install @arkwarden/import-${cloud ?? "aws"}\`, ` +
      `put arkwarden-import on PATH, or set ${BINARY_ENV}`,
  );
}
