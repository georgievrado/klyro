import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

it("keeps the Linear GraphQL endpoint inside its transport", async () => {
  const root = join(import.meta.dirname, "../src");
  const clients = [];
  for (const file of await readdir(root, { recursive: true })) {
    if (file.endsWith(".ts") && (await readFile(join(root, file), "utf8")).includes("api.linear.app"))
      clients.push(file);
  }
  expect(clients).toEqual([join("linear", "attachments.ts")]);
});
