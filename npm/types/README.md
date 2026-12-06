# @arkwarden/import-types

TypeScript types and validators for the JSON documents [ArkWarden Import](https://github.com/arkwarden-io/arkwarden-import) writes: the import report, the selection file, the verify results, the drift report and decisions, and the documents `arkwarden-import export` makes.

```ts
import { parse, validate, type Report } from "@arkwarden/import-types";

const text = readFileSync("infrastructure/_reports/report.json", "utf8");
const report: Report = parse("report", text); // checks the shape, ignores keys it doesn't know
validate("report", JSON.parse(text)); // strict: checks the JSON Schema of the release
```

- **Lenient to read, strict to write.** `parse` ignores keys a newer release added and takes an enum value it doesn't list. `validate`, and `stringify` (which checks before it writes), reject both.
- The types are generated from the JSON Schemas (Apache-2.0) of an ArkWarden Import release.
- It needs no binary and holds no AGPL code. To run ArkWarden Import from Node, use [`@arkwarden/import`](https://www.npmjs.com/package/@arkwarden/import).

Licensed under the Apache License 2.0.
