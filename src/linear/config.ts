import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isNotFound } from "../fsutil.js";
import { z } from "zod";
import { parseRepoName } from "../github/refs.js";

export const mappingSchema = z.strictObject({
  workspace: z.string().regex(/^[a-z0-9-]+$/),
  prefix: z.string().regex(/^[A-Z][A-Z0-9]*$/),
  team: z.uuid(),
  repo: z.string().transform(parseRepoName),
});

export function loadLinear(dir: string) {
  try { return mappingSchema.parse(JSON.parse(readFileSync(join(dir, "linear.json"), "utf8"))); }
  catch (error) { if (!isNotFound(error)) throw error; }
}

export function linearKey(dir: string) {
  const file = join(dir, "linear.key");
  try {
    if (statSync(file).mode & 0o077) throw new Error("linear.key must be owner-only");
    return readFileSync(file, "utf8").trim();
  } catch (error) { if (!isNotFound(error)) throw error; }
  return undefined;
}
