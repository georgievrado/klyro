import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import { RUNTIME_ENV_CREDENTIALS } from "../runtimes/credentials.js";

/**
 * The runtimes' credential files whose folder a variable names, such as
 * `$CODEX_HOME/auth.json`. Sessions do not get these variables, and a command
 * a session runs could set them, so every check reads the paths from a file in
 * `<state>/sessions/`, which each session's deny rules cover. `klyro install`
 * and each session start add to it what their own environment names, and
 * nothing is taken off: an old folder may still hold a sign-in.
 */
export function credentialFilesFile(stateDir: string): string {
  return join(stateDir, "sessions", "credential-files.json");
}

/** Control characters, and those a deny rule reads as a pattern. */
export const PATTERN_CHARACTERS = /[\x00-\x1f*?[\]\\]/;

/** The credential files `env` names, without those no deny rule can name: a relative folder is another one in each session. */
function namedBy(env: Env): string[] {
  return RUNTIME_ENV_CREDENTIALS.flatMap(({ variable, file }) => {
    const folder = env[variable];
    return folder !== undefined && isAbsolute(folder) && !PATTERN_CHARACTERS.test(folder) ? [join(folder, file)] : [];
  });
}

/** The recorded paths; none without a file. Throws on a file it cannot read, so a caller never takes it for "none". */
function recorded(stateDir: string): string[] {
  const file = credentialFilesFile(stateDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  let paths: unknown;
  try {
    paths = JSON.parse(text);
  } catch {
    // Refused below, as any other content is.
  }
  if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === "string" && isAbsolute(path))) {
    throw new Refusal(`${file} is not a list of credential files; delete it, then run \`klyro install\` in a shell that has your usual environment`);
  }
  return paths;
}

/** The credential files `env` names that are not recorded yet. */
export function unrecordedCredentialFiles(stateDir: string, env: Env): string[] {
  const known = recorded(stateDir);
  return namedBy(env).filter((path) => !known.includes(path));
}

/** Records the credential files `env` names. Writes nothing when all are recorded. */
export async function recordCredentialFiles(stateDir: string, env: Env, clock: Clock = systemClock): Promise<void> {
  if (unrecordedCredentialFiles(stateDir, env).length === 0) return;
  const file = credentialFilesFile(stateDir);
  await withLock(`${file}.lock`, { clock, waitMs: 10_000, retryMs: 20 }, async () => {
    await writeFileAtomic(file, `${JSON.stringify([...recorded(stateDir), ...unrecordedCredentialFiles(stateDir, env)])}\n`);
  });
}

/** The recorded credential files and those `env` names, each by its given and its real path. */
export function credentialFiles(stateDir: string, env: Env = {}): string[] {
  const paths = [...recorded(stateDir), ...namedBy(env)].flatMap((path) => {
    try {
      return bothNames(path);
    } catch {
      return [path];
    }
  });
  return [...new Set(paths)];
}

/** A path as given and with its symlinks resolved, also when it, or a folder above it, does not exist yet. */
export function bothNames(path: string): string[] {
  let parent = path;
  for (;;) {
    try {
      return [...new Set([path, join(realpathSync(parent), relative(parent, path))])];
    } catch (error) {
      if (!isNotFound(error) || parent === "/") throw error;
      parent = dirname(parent);
    }
  }
}
