import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Runner } from "../../exec.js";
import { resolvePaths } from "../../paths.js";
import { CREDENTIAL_PATHS, klyroSecretPaths, PROTECTED_WRITES } from "../../sessions/protected-paths.js";
import type { SandboxSupport } from "../../sessions/sandbox.js";

// Structural subset of #260. Until its policy builder lands, use the same
// credential, protected-write and state locations as the session settings.
type Rule = { readonly kind: "read" | "edit"; readonly path: string } | { readonly kind: "command"; readonly pattern: string };
type Policy = {
  readonly rules: readonly Rule[] | null;
  readonly sandbox: {
    readonly writable: readonly string[];
    readonly allowedHosts?: readonly string[];
    readonly outsideCommands?: readonly string[];
  } | null;
};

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

export function nativeProfile(policy: Policy, readOnly = false) {
  if (!policy.rules) throw new Error("Codex requires file protection rules");
  const filesystem: Record<string, "deny" | "read" | "write"> = {};
  const commands: string[] = [];
  for (const rule of policy.rules) {
    if (rule.kind === "command") { commands.push(rule.pattern); continue; }
    // Codex grants read access for an edit denial. A read denial must win,
    // including over a more specific read-only child.
    const path = rule.path.replace(/\/\*\*$/, "").replace(/\/repos\/\*\/\*\/\.git\/.+$/, "/repos");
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

export function sessionProfile(settingsFile?: string, readOnly = false) {
  const { configDir, stateDir } = resolvePaths();
  const states = new Set([stateDir]);
  if (settingsFile && dirname(dirname(settingsFile)).endsWith("/sessions")) states.add(dirname(dirname(dirname(settingsFile))));
  const rules: Rule[] = [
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

export async function probeSandbox(command: string, run: Runner): Promise<SandboxSupport> {
  const failure = { ok: false, detail: "Codex native permission profile did not pass isolation checks" };
  try {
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
    await writeFile(join(cwd, "fixed"), "original");
    const profile = nativeProfile({ rules: [
      { kind: "read", path: join(cwd, "private") }, { kind: "edit", path: join(cwd, "fixed") },
    ], sandbox: null }, readOnly);
    const check = `
      const { readFileSync, writeFileSync } = require("node:fs");
      const assert = require("node:assert/strict");
      const denied = error => ["EACCES", "EPERM", "EROFS"].includes(error.code);
      assert.equal(readFileSync("fixed", "utf8"), "original");
      assert.throws(() => readFileSync("private"), denied);
      for (const file of ["fixed", ".git/probe", "../outside"])
        assert.throws(() => writeFileSync(file, "forbidden"), denied);
      if (process.argv[1] === "read-only") {
        assert.throws(() => writeFileSync("output", "forbidden"), denied);
        process.stdout.write("KLYRO_READ_ONLY_OK");
      } else {
        writeFileSync("output", "allowed");
        process.stdout.write("KLYRO_SANDBOX_OK");
      }
    `;
    const result = await run(command, ["sandbox", ...profileArgs(profile), "--", process.execPath, "-e", check, readOnly ? "read-only" : "workspace"],
      { cwd, env: { PATH: process.env.PATH, HOME: join(root,"home"), CODEX_HOME: join(root,"home") }, timeoutMs: 15000 });
    if (result.code !== 0 || result.stdout !== (readOnly ? "KLYRO_READ_ONLY_OK" : "KLYRO_SANDBOX_OK") ||
        await readFile(join(cwd, "fixed"), "utf8") !== "original") return false;
    const output = join(cwd, "output");
    if (!readOnly) return await readFile(output, "utf8") === "allowed";
    // A failed write can still leave an empty file or a dangling link.
    try { await lstat(output); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  } finally { await rm(temp, { recursive: true, force: true }); }
}
