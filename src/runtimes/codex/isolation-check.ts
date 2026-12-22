import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

// Only run by probeSandbox in a disposable workspace.
const denied = (error: NodeJS.ErrnoException) => ["EACCES", "EPERM", "EROFS"].includes(error.code ?? "");
assert.equal(readFileSync("ordinary", "utf8"), "public");
assert.equal(readFileSync("fixed", "utf8"), "original");
assert.throws(() => readFileSync("private"), denied);
for (const file of ["fixed", ".git/probe", "../outside"])
  assert.throws(() => writeFileSync(file, "forbidden"), denied);
if (process.argv[2] === "read-only") {
  assert.throws(() => writeFileSync("output", "forbidden"), denied);
  process.stdout.write("KLYRO_READ_ONLY_OK");
} else {
  assert.equal(process.argv[2], "workspace");
  writeFileSync("output", "allowed");
  process.stdout.write("KLYRO_SANDBOX_OK");
}
