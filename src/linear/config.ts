import { readFileSync, openSync, fstatSync, closeSync, constants } from "node:fs";
import { join } from "node:path";
import { isNotFound } from "../fsutil.js";
import { z } from "zod";
import { parseRepoName } from "../github/refs.js";

export const mappingSchema = z.strictObject({
  workspace: z.string().regex(/^[a-z0-9-]+$/),
  prefix: z.string().regex(/^[A-Z][A-Z0-9]*$/),
  team: z.uuid(),
  repo: z.string().toLowerCase().refine(value => {
    try { return value === parseRepoName(value); } catch { return false; }
  }, "Use a lowercase GitHub owner/repo"),
});

export function loadLinear(dir: string) {
  try {
    const { providers } = z.object({ providers: z.object({ tracker: z.enum(["linear", "github"]).optional(), linear: mappingSchema.nullish() }).optional() })
      .parse(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")));
    if (providers?.tracker === "linear") return mappingSchema.parse(providers.linear);
  }
  catch (error) {
    if (!isNotFound(error)) throw new Error(`Check providers.linear in ${join(dir, "config.json")}. Set workspace, prefix, team UUID and repo (owner/repo).`);
  }
}

/** The API key, or undefined without a key file. A bad character in it would make fetch quote the whole key in its error. */
export function linearKey(dir: string) {
  const file = join(dir, "linear.key");
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error("linear.key must be owner-only");
      const line = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
      if (!/^[\x20-\x7e]*$/.test(line)) throw new Error(`${file} must hold only the Linear API key, on one line of plain characters. Write the key to it again`);
      return line.trim();
    } finally { closeSync(fd); }
  } catch (error) { if (!isNotFound(error)) throw error; }
  return undefined;
}
