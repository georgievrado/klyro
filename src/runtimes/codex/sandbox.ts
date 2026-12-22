import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Runner } from "../../exec.js";
import { resolvePaths } from "../../paths.js";
import { CREDENTIAL_PATHS, klyroSecretPaths, PROTECTED_WRITES } from "../../sessions/protected-paths.js";
import type { SandboxSupport } from "../../sessions/sandbox.js";

import type { SecurityPolicy, DenyRule } from "../types.js";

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

export function nativeProfile(policy: Pick<SecurityPolicy, "rules" | "sandbox">, readOnly = false) {
  if (!policy.rules) throw new Error("Codex requires file protection rules");
  const filesystem: Record<string, "deny" | "read" | "write"> = {};
  const commands: string[] = [];
  for (const rule of policy.rules) {
    if (rule.kind === "command") { commands.push(rule.pattern); continue; }
    // Codex grants read access for an edit denial. A read denial must win,
    // including over a more specific read-only child.
    const path = rule.path.replace(/\/\*\*$/, "");
    for (const entry of aliases(absolute(path))) {
      if (filesystem[entry] !== "deny") filesystem[entry] = rule.kind === "read" ? "deny" : "read";
    }
  }
  const denied = Object.keys(filesystem).filter(path => filesystem[path] === "deny");
  for (const [path, access] of Object.entries(filesystem)) {
    if (access === "read" && [...aliases(path)].some(entry => denied.some(p => entry === p || entry.startsWith(p + sep))))
      delete filesystem[path];
  }
  if (!readOnly) for (const writable of policy.sandbox?.writable ?? []) {
    for (const path of aliases(absolute(writable))) {
      if (Object.keys(filesystem).some(p => path === p || path.startsWith(p + sep) || p.startsWith(path + sep)))
        throw new Error("Codex writable path overlaps a protected location");
      filesystem[path] = "write";
    }
  }
  const hosts = readOnly ? [] : [...new Set(policy.sandbox?.allowedHosts ?? [])];
  for (const host of hosts) {
    if (host.length > 253 || !/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host) ||
        /\.(localhost|local)$/i.test(host)) throw new Error("Unsupported Codex network domain");
  }
  return { extends: readOnly ? ":read-only" : ":workspace", filesystem, hosts, commands,
    outsideCommands: policy.sandbox?.outsideCommands ?? [] };
}

export function profileArgs(profile: ReturnType<typeof nativeProfile>) {
  if (profile.commands.length || profile.outsideCommands.length)
    throw new Error("Codex cannot enforce native command exclusions");
  const files = Object.entries(profile.filesystem).map(([key,mode]) => JSON.stringify(key) + "=" + JSON.stringify(mode));
  const domains = profile.hosts.map(host => JSON.stringify(host) + '="allow"');
  const network = domains.length
    ? 'enabled=true,proxy_url="http://127.0.0.1:0",enable_socks5=false,allow_local_binding=false,allow_upstream_proxy=false,domains={' + domains.join(",") + '}'
    : 'enabled=false';
  return [...(domains.length ? ["--enable", "network_proxy"] : []), "-c", 'default_permissions="klyro"', "-c",
    'permissions.klyro={extends=' + JSON.stringify(profile.extends) + ',filesystem={' + files.join(",") + '},network={' + network + '}}'];
}

export function sessionProfile(settingsFile?: string, readOnly = false, { configDir, stateDir } = resolvePaths()) {
  const states = new Set([stateDir]);
  if (settingsFile && dirname(dirname(settingsFile)).endsWith("/sessions")) states.add(dirname(dirname(dirname(settingsFile))));
  const rules: DenyRule[] = [
    ...CREDENTIAL_PATHS.map(path => ({ kind: "read" as const, path })),
    ...PROTECTED_WRITES.map(path => ({ kind: "edit" as const, path })),
  ];
  for (const state of states) {
    for (const secret of klyroSecretPaths(state, configDir)) rules.push({ kind: "read", path: secret.path });
    for (const name of ["overlaps.json", "runner-waits.json", "memory", "role-plugin", "repos"])
      rules.push({ kind: "edit", path: join(state, name) });
  }
  return nativeProfile({ rules, sandbox: null }, readOnly);
}

export async function probeSandbox(command: string, run: Runner, paths = resolvePaths()): Promise<SandboxSupport> {
  const failure = { ok: false, detail: "Codex native permission profile did not pass isolation checks. Verify CLI support for native permission profiles or roll back the blind-pick runtime." };
  try {
    profileArgs(sessionProfile(undefined, true, paths));
    if (!await probeProfile(command, run, false) || !await probeProfile(command, run, true)) return failure;
    return { ok: true, detail: "Codex native workspace and read-only isolation verified" };
  } catch { return failure; }
}

async function probeProfile(command: string, run: Runner, readOnly: boolean) {
  const temp = await mkdtemp(join(tmpdir(), "klyro-codex-probe-"));
  try {
    const root = await realpath(temp);
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    await mkdir(join(cwd, ".git"));
    await mkdir(join(root, "home"));
    await writeFile(join(cwd, "private"), "synthetic");
    await writeFile(join(cwd, "ordinary"), "public");
    await writeFile(join(cwd, "fixed"), "original");
    const profile = nativeProfile({ rules: [
      { kind: "read", path: join(cwd, "private") }, { kind: "edit", path: join(cwd, "fixed") },
    ], sandbox: null }, readOnly);
    const check = join(import.meta.dirname, "isolation-check.js");
    const result = await run(command, ["sandbox", ...profileArgs(profile), "--", process.execPath, check, readOnly ? "read-only" : "workspace"],
      { cwd, env: { PATH: process.env.PATH, HOME: join(root,"home"), CODEX_HOME: join(root,"home") }, timeoutMs: 15000 });
    if (result.code !== 0 || result.stdout !== (readOnly ? "KLYRO_READ_ONLY_OK" : "KLYRO_SANDBOX_OK") ||
        await readFile(join(cwd, "fixed"), "utf8") !== "original") return false;
    // A denied write can leave an empty file or even a dangling link.
    for (const path of [".git/probe", "../outside", ...(readOnly ? ["output"] : [])]) {
      try { await lstat(join(cwd, path)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return readOnly || await readFile(join(cwd, "output"), "utf8") === "allowed";
  } finally { await rm(temp, { recursive: true, force: true }); }
}
