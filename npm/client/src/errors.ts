// Copyright 2026 Gabriel Ignat
// SPDX-License-Identifier: Apache-2.0

/** Every error of this package is one. */
export class ArkwardenImportError extends Error {
  override name = "ArkwardenImportError";
}

/** There is no arkwarden-import binary to run. */
export class BinaryNotFound extends ArkwardenImportError {
  override name = "BinaryNotFound";
}

/** The binary speaks another version of the contract than this client does. */
export class UnsupportedContract extends ArkwardenImportError {
  override name = "UnsupportedContract";
  constructor(
    readonly binary: string,
    readonly found: unknown,
    readonly supported: readonly number[],
  ) {
    super(
      `${binary} speaks contract ${String(found)}, and this client supports ${supported.join(", ")}: ` +
        "install the release of arkwarden-import and of this package that go together",
    );
  }
}

/** The output of a command that ended in a way that is not one of its results. */
export interface CommandOutput {
  argv: readonly string[];
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A command ended in a way that is not one of its results. */
export class CommandFailed extends ArkwardenImportError implements CommandOutput {
  override name = "CommandFailed";
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, output: CommandOutput) {
    const tail = output.stderr.trim().split("\n").slice(-5).join("\n");
    super(`${message} (exit ${output.exitCode})${tail ? `: ${tail}` : ""}`);
    this.argv = output.argv;
    this.exitCode = output.exitCode;
    this.stdout = output.stdout;
    this.stderr = output.stderr;
  }
}

/**
 * The command exited with 2: no credentials, no Terraform, a flag it rejects, or another
 * error before or while it ran. Its output may be missing, or an earlier run's.
 */
export class CouldNotRun extends CommandFailed {
  override name = "CouldNotRun";
}

/** An exit code the command is not documented to have. */
export class UnexpectedExit extends CommandFailed {
  override name = "UnexpectedExit";
}

/** The command ran, but what it wrote is not the document it should have. */
export class InvalidOutput extends CommandFailed {
  override name = "InvalidOutput";
}
