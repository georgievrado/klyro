import { readFileSync, openSync, fstatSync, closeSync, constants } from "node:fs";
import { join } from "node:path";
import { isNotFound } from "../fsutil.js";
import { z } from "zod";
import type { KlyroConfig } from "../config.js";
import type { KlyroPaths } from "../paths.js";
import { parseRepoName } from "../github/refs.js";
import type { Mapping } from "./refs.js";

/** What providers.linear holds, for messages. */
export const MAPPING_FIELDS = "providers.linear with workspace, prefix, team (its UUID) and repo (owner/repo)";

export const mappingSchema = z.strictObject({
  workspace: z.string().regex(/^[a-z0-9-]+$/),
  prefix: z.string().regex(/^[A-Z][A-Z0-9]*$/),
  team: z.uuid(),
  repo: z.string().toLowerCase().refine(value => {
    try { return value === parseRepoName(value); } catch { return false; }
  }, "Use a lowercase GitHub owner/repo"),
});

/** What the registries need for Linear tickets. `mapping` and `key` are asked for at the first Linear ticket, so a bad one stops no GitHub ticket. */
export interface LinearSetup {
  /** The mapping of config.json; throws what is wrong with the settings when there is none. */
  mapping(): Mapping;
  /** The API key; throws when there is no usable linear.key. */
  key(): string;
  readonly cacheDir: string;
}

/** `providers` is what loadConfig read, or the error it gave. */
export function linearSetup(paths: Pick<KlyroPaths, "configDir" | "configFile" | "cacheDir">, providers: KlyroConfig["providers"] | Error): LinearSetup {
  return {
    mapping: () => {
      if (providers instanceof Error) throw providers;
      if (providers.tracker !== "linear" || providers.linear === null) throw new Error(`${paths.configFile}: Linear tickets need providers.tracker "linear" and ${MAPPING_FIELDS}`);
      return providers.linear;
    },
    key: () => {
      const key = linearKey(paths.configDir);
      if (!key) throw new Error(`Put the Linear API key in ${join(paths.configDir, "linear.key")}`);
      return key;
    },
    cacheDir: paths.cacheDir,
  };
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
