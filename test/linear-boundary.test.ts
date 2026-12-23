import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "../src");

/** The .ts files under `dir` of src whose text matches. */
async function filesWith(dir: string, pattern: RegExp): Promise<string[]> {
  const found = [];
  for (const file of await readdir(join(root, dir), { recursive: true })) {
    if (file.endsWith(".ts") && pattern.test(await readFile(join(root, dir, file), "utf8"))) found.push(file);
  }
  return found;
}

it("keeps the Linear GraphQL endpoint inside its transport", async () => {
  expect(await filesWith("", /api\.linear\.app/)).toEqual([join("linear", "client.ts")]);
});

it("keeps Linear's rules out of the GitHub modules: src/github imports nothing from src/linear", async () => {
  const LINEAR = /["'][^"'\n]*\/linear\/[^"'\n]*["']|providers\.linear/;
  expect(await filesWith("github", LINEAR)).toEqual([]);
  expect(await filesWith("codehost", LINEAR)).toEqual(["registry.ts"]);
});
