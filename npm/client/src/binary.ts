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

/** The path of the binary in the installed package of a cloud, or undefined if it isn't installed. */
function packaged(cloud: Cloud): string | undefined {
  try {
    const pkg = require(`@arkwarden/import-${cloud}`) as { binaryPath(): string };
    return pkg.binaryPath();
  } catch {
    return undefined;
  }
}

/** The clouds whose binary package is installed. */
export function installedClouds(): Cloud[] {
  return CLOUDS.filter((cloud) => packaged(cloud) !== undefined);
}

function onPath(env: NodeJS.ProcessEnv): string | undefined {
  const names = process.platform === "win32" ? ["arkwarden-import.exe"] : ["arkwarden-import"];
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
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
export function findBinary(cloud?: Cloud, options: { binary?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (options.binary !== undefined) return options.binary;
  const env = options.env ?? process.env;
  const fromEnv = env[BINARY_ENV];
  if (fromEnv) return fromEnv;
  if (cloud !== undefined) {
    const found = packaged(cloud);
    if (found !== undefined) return found;
  } else {
    const installed = installedClouds();
    if (installed.length === 1) return packaged(installed[0] as Cloud) as string;
    if (installed.length > 1) throw new BinaryNotFound(`binaries for ${installed.join(", ")} are installed: say which cloud to use`);
  }
  const found = onPath(env);
  if (found !== undefined) return found;
  throw new BinaryNotFound(
    `no arkwarden-import binary found: install one with \`npm install @arkwarden/import-${cloud ?? "aws"}\`, ` +
      `put arkwarden-import on PATH, or set ${BINARY_ENV}`,
  );
}
