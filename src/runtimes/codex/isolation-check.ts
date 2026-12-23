import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const denied = (error: NodeJS.ErrnoException) => ["EACCES", "EPERM", "EROFS"].includes(error.code ?? "");
/** Tries what the profile must allow and refuse, in the disposable workspace probeSandbox made. */
function check(mode: string | undefined): void {
  assert.equal(readFileSync("ordinary", "utf8"), "public");
  assert.equal(readFileSync("fixed", "utf8"), "original");
  assert.throws(() => readFileSync("private"), denied);
  for (const file of ["fixed", ".git/probe", "../outside"])
    assert.throws(() => writeFileSync(file, "forbidden"), denied);
  if (mode === "read-only") {
    assert.throws(() => writeFileSync("output", "forbidden"), denied);
    process.stdout.write("KLYRO_READ_ONLY_OK");
  } else {
    assert.equal(mode, "workspace");
    writeFileSync("output", "allowed");
    process.stdout.write("KLYRO_SANDBOX_OK");
  }
}

// A program probeSandbox starts, not a module: an import runs nothing.
if (import.meta.main) check(process.argv[2]);
