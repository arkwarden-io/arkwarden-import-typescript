// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

/**
 * What `arkwarden-import version --format json` prints: the contract between a
 * binary and a program that drives it (docs/reference/stability.md in
 * ArkWarden Import). It has no JSON Schema file, so this type is written by hand.
 */
export interface VersionInfo {
  /** The release, as `arkwarden-import version` prints it (`v0.1.0`). */
  version: string;
  /** The clouds this binary has, by the name of their command; one for a release build. */
  cloud: string[];
  engine_support: {
    terraform: EngineRange;
    opentofu: EngineRange;
  };
  /** The version of the contract: commands and flags, exit codes, JSON documents. */
  contract: number;
  /** The commit the binary was built from, or `unknown`. */
  commit: string;
}

/** The oldest release of an engine the generated configuration works with, and the newest tested. */
export interface EngineRange {
  minimum: string;
  tested: string;
}

/** Read the output of `version --format json`. Throws if it is not that document. */
export function parseVersionInfo(input: string | unknown): VersionInfo {
  const value: unknown = typeof input === "string" ? JSON.parse(input) : input;
  const v = value as Partial<VersionInfo> | null;
  const engines = v?.engine_support;
  const ok =
    typeof v === "object" &&
    v !== null &&
    typeof v.version === "string" &&
    Array.isArray(v.cloud) &&
    v.cloud.every((c) => typeof c === "string") &&
    typeof v.contract === "number" &&
    Number.isInteger(v.contract) &&
    typeof v.commit === "string" &&
    isRange(engines?.terraform) &&
    isRange(engines?.opentofu);
  if (!ok) throw new Error("not the output of `arkwarden-import version --format json`");
  return v as VersionInfo;
}

function isRange(value: unknown): value is EngineRange {
  const r = value as Partial<EngineRange> | null | undefined;
  return typeof r === "object" && r !== null && typeof r.minimum === "string" && typeof r.tested === "string";
}
