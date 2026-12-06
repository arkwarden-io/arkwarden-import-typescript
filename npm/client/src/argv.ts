// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

import { FLAGS } from "./options.js";

/** One element of a string-slice flag, as pflag reads it (a CSV record). */
function csv(item: string): string {
  return /[,"\r\n]/.test(item) ? `"${item.replaceAll('"', '""')}"` : item;
}

/**
 * The `--flag=value` arguments for the options of a command, in the order given.
 * Throws a TypeError for an option the command doesn't have, or of the wrong type.
 */
export function flagArgs(path: string, options: object): string[] {
  const known = FLAGS[path];
  if (known === undefined) throw new RangeError(`unknown command "${path}"`);
  const args: string[] = [];
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null) continue;
    const spec = known[key];
    if (spec === undefined) throw new TypeError(`\`${path}\` has no option "${key}"`);
    const [flag, kind] = spec;
    switch (kind) {
      case "bool":
        if (typeof value !== "boolean") throw new TypeError(`option "${key}" is a boolean`);
        args.push(`--${flag}=${value}`);
        break;
      case "int":
        if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`option "${key}" is an integer`);
        args.push(`--${flag}=${value}`);
        break;
      case "float64":
        if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`option "${key}" is a number`);
        args.push(`--${flag}=${value}`);
        break;
      case "stringSlice":
      case "stringArray":
        if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
          throw new TypeError(`option "${key}" is an array of strings`);
        }
        for (const item of value as string[]) args.push(`--${flag}=${kind === "stringSlice" ? csv(item) : item}`);
        break;
      default:
        if (typeof value !== "string") throw new TypeError(`option "${key}" is a string`);
        args.push(`--${flag}=${value}`);
    }
  }
  return args;
}

/** The arguments (without the program) of a command path such as "discover aws". */
export function buildArgv(path: string, options: object): string[] {
  return [...path.split(" "), ...flagArgs(path, options)];
}
