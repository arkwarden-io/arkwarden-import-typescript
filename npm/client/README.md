# @arkwarden/import

A typed Node client for [ArkWarden Import](https://github.com/arkwarden-io/arkwarden-import), which turns existing cloud resources into Terraform or OpenTofu configuration that plans with no changes.

```sh
npm install @arkwarden/import @arkwarden/import-aws     # or -azure, -google
```

`@arkwarden/import-aws` holds the binary of the release (one package for each platform, installed only where it fits). The client runs it as a child process.

```ts
import { createClient } from "@arkwarden/import";

const client = createClient("aws", { onStderr: console.error });
const result = await client.import({ regions: ["eu-west-2"], out: "infrastructure", allowPartial: true });

console.log(result.outcome); // "partial"
console.log(result.report?.totals.imported); // a typed _reports/report.json
if (result.outcome === "ok") {
  const drift = await client.drift({ out: "infrastructure", detailedExitcode: true });
  console.log(drift.outcome, drift.drift); // "drift" when there is drift
}
```

- **Typed options.** The options of each command are generated from the command contract of the release (`allowPartial: true` is `--allow-partial=true`), and `createClient("aws")` only takes the options of `import aws`. `client.command("cfn convert", ...)` runs any other command.
- **Results, not exceptions.** An import that left something out, drift that is left, a failed check: each is a result with an `outcome` (`ok`, `incomplete`, `partial`, `drift`, `rejected`, `interrupted`) and the document it wrote, typed. Only a command that could not run (exit 2) throws `CouldNotRun`, with what it said. `drift` and `verify` also exit 2 when a root could not be checked, after writing their document for the others: it is `error.document`.
- **Documents.** `result.report`, `result.drift`, `result.roots` (verify), `result.selection` (discover) and `result.document` (export; with `outFile` it is read back from the file, and with `printSchema: true` the result has `result.schema` instead) are the types of [`@arkwarden/import-types`](https://www.npmjs.com/package/@arkwarden/import-types), which this package re-exports with `parse`, `validate` and `stringify`. A report or selection file counts only if this run wrote it. A run with `check: true` or `printAccounts: true` writes none, so its result has no `report` or `selection`.
- **The contract.** Before the first command the client asks the binary for `version --format json` and refuses one whose `contract` it does not know (`UnsupportedContract`).
- **Sync and async.** Every method has a `*Sync` twin (`client.importSync()`); an `AbortSignal` or `timeout` stops the binary: it is asked to stop first, so that it writes its report (the client closes the binary's stdin, which a binary that supports `ARKWARDEN_IMPORT_STOP_ON_STDIN_CLOSE`, as it sets, takes as Ctrl-C, on Windows too), and, if it has not stopped ten seconds later, ended (on Windows with the processes it started; elsewhere its process group, which holds the processes it started, is sent SIGTERM, then SIGKILL ten seconds after that), and writes nothing more.
- **Where the binary comes from.** `binary`, then `ARKWARDEN_IMPORT_BINARY`, then the installed package of the cloud, then `arkwarden-import` on `PATH`.

The client downloads nothing and sends nothing anywhere.

Licensed under the Apache License 2.0. The binary packages are AGPL-3.0-only.
