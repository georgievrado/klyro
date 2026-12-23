import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Runner } from "../../exec.js";
import type { Env, KlyroPaths } from "../../paths.js";
import { CREDENTIAL_PATHS, klyroSecretPaths } from "../../sessions/protected-paths.js";
import type { SandboxSupport } from "../../sessions/sandbox.js";
import { ISOLATED, REFUSED_WRITES } from "./isolation-check.js";

function absolute(path: string) {
  const full = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  if (!isAbsolute(full) || full === "/" || normalize(full) !== full || /[\x00-\x1f*?\[\]]/.test(full))
    throw new Error("Unsupported Codex policy path");
  return full;
}

// Keep both spellings of a protected path, including a symlinked parent
// whose protected child does not exist yet.
function aliases(path: string) {
  let parent = path;
  for (;;) {
    try { return new Set([path, join(realpathSync(parent), relative(parent, path))]); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === "/") throw error;
      parent = dirname(parent);
    }
  }
}

/** A read-only permission profile that denies `paths`, each by its configured and its resolved name. */
export function readOnlyProfile(paths: readonly string[]): Readonly<Record<string, "deny">> {
  return Object.fromEntries(paths.flatMap((path) => [...aliases(absolute(path))]).map((path) => [path, "deny"]));
}

/** The options that run Codex under `filesystem`, with command network access off. */
export function profileArgs(filesystem: ReturnType<typeof readOnlyProfile>): string[] {
  const files = Object.entries(filesystem).map(([path, mode]) => JSON.stringify(path) + "=" + JSON.stringify(mode));
  return ["-c", 'default_permissions="klyro"', "-c",
    'permissions.klyro={extends=":read-only",filesystem={' + files.join(",") + "},network={enabled=false}}"];
}

/** The one-shot ask's profile: the credentials and Klyro's own secrets are denied, everything else is read-only. */
export function askProfile({ configDir, stateDir }: Pick<KlyroPaths, "configDir" | "stateDir">) {
  return readOnlyProfile([...CREDENTIAL_PATHS, ...klyroSecretPaths(stateDir, configDir).map((secret) => secret.path)]);
}

/**
 * Whether CODEX_HOME names another folder than `~/.codex`, by their real
 * paths. The deny rules cannot follow it: scheduled jobs and sessions run
 * without `CODEX_*`, and so does the `klyro check report` a session starts.
 */
export async function codexHomeElsewhere(env: Env): Promise<boolean> {
  const folder = env.CODEX_HOME;
  if (folder === undefined || folder === "") return false;
  if (!isAbsolute(folder)) return true;
  const real = (path: string) => realpath(path).catch(() => normalize(path).replace(/\/$/, ""));
  return (await real(folder)) !== (await real(join(homedir(), ".codex")));
}

/** Whether this Codex enforces such a profile: it must read an ordinary file, and refuse a protected read and every write, in a disposable folder. */
export async function probeSandbox(command: string, run: Runner, paths: KlyroPaths): Promise<SandboxSupport> {
  const failure = { ok: false, detail: "Codex's read-only permission profile did not pass Klyro's isolation check. Update Codex CLI, or go back to the earlier blind-pick runtime." };
  try {
    // The ask's own profile must build here too.
    askProfile(paths);
    return await probeProfile(command, run) ? { ok: true, detail: "Codex's read-only isolation verified" } : failure;
  } catch { return failure; }
}

async function probeProfile(command: string, run: Runner): Promise<boolean> {
  const temp = await mkdtemp(join(tmpdir(), "klyro-codex-probe-"));
  try {
    const root = await realpath(temp);
    const cwd = join(root, "workspace");
    const home = join(root, "home");
    await mkdir(cwd);
    await mkdir(join(cwd, ".git"));
    await mkdir(home);
    await writeFile(join(cwd, "private"), "synthetic");
    await writeFile(join(cwd, "ordinary"), "public");
    const profile = readOnlyProfile([join(cwd, "private")]);
    const check = join(import.meta.dirname, "isolation-check.js");
    const result = await run(command, ["sandbox", ...profileArgs(profile), "--", process.execPath, check],
      { cwd, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home }, timeoutMs: 15000 });
    if (result.code !== 0 || result.stdout !== ISOLATED || await readFile(join(cwd, "ordinary"), "utf8") !== "public") return false;
    // A denied write can leave an empty file or even a dangling link.
    for (const path of REFUSED_WRITES) {
      try { await lstat(join(cwd, path)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return true;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
