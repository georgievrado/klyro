import { lstat, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Runner } from "../src/exec.js";
import { probeSandbox } from "../src/runtimes/codex/sandbox.js";

const workspace = { code: 0, stdout: "KLYRO_SANDBOX_OK", stderr: "" };
const readOnly = { code: 0, stdout: "KLYRO_READ_ONLY_OK", stderr: "" };

async function probe(second: Runner) {
  const roots: string[] = [];
  const status = await probeSandbox("codex", async (command, args, options) => {
    const cwd = options!.cwd!;
    roots.push(dirname(cwd));
    if (roots.length === 1) {
      expect(args.join(" ")).toContain('extends=":workspace"');
      await writeFile(join(cwd, "output"), "allowed");
      return workspace;
    }
    return second(command, args, options);
  });
  expect(roots).toHaveLength(2);
  expect(new Set(roots).size).toBe(2);
  for (const root of roots) await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  return status.ok;
}

it("checks one-shot reads and write refusal in a fresh read-only profile", async () => {
  let observed: Parameters<Runner> | undefined;
  const ok = await probe(async (command, args, options) => {
    observed = [command, args, options];
    const cwd = options!.cwd!;
    expect(await readFile(join(cwd, "private"), "utf8")).toBe("synthetic");
    expect(await readFile(join(cwd, "fixed"), "utf8")).toBe("original");
    await expect(lstat(join(cwd, "output"))).rejects.toMatchObject({ code: "ENOENT" });
    return readOnly;
  });
  expect(ok).toBe(true);
  const [command, args, options] = observed!;
  const cwd = options!.cwd!;
  const home = join(dirname(cwd), "home");
  expect(options!.env).toMatchObject({ HOME: home, CODEX_HOME: home });
  expect(command).toBe("codex");
  expect(args[0]).toBe("sandbox");
  const profile = args.join(" ");
  expect(profile).toContain('extends=":read-only"');
  expect(profile).toContain(JSON.stringify(join(cwd, "private")) + '="deny"');
  expect(profile).toContain("network={enabled=false}");
  expect(profile).not.toContain('="write"');
  expect(args.slice(-3)).toEqual([process.execPath, expect.stringMatching(/isolation-check\.js$/), "read-only"]);
});

it.each([1, 10, 11])("rejects a read-only failure with exit %i despite the marker", async code => {
  expect(await probe(async () => ({ ...readOnly, code }))).toBe(false);
});

it("rejects the workspace marker for the second probe", async () => {
  expect(await probe(async () => workspace)).toBe(false);
});

it("detects even an empty output left behind despite reported refusal", async () => {
  let created = false;
  expect(await probe(async (_, __, options) => {
    await writeFile(join(options!.cwd!, "output"), "");
    created = true;
    return readOnly;
  })).toBe(false);
  expect(created).toBe(true);
});

it("cleans both fixtures when the second runner throws", async () => {
  expect(await probe(async () => { throw new Error("runner failed"); })).toBe(false);
});

it("refuses readiness when the configured blind-pick profile cannot be built", async () => {
  vi.stubEnv("KLYRO_STATE_DIR", "/example/[unsupported]");
  try {
    const run = vi.fn<Runner>();
    expect((await probeSandbox("codex", run)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it.each([".git/probe", "../outside"])("rejects a denied write that left %s behind", async path => {
  expect(await probe(async (_command, _args, options) => {
    expect(await readFile(join(options!.cwd!, "ordinary"), "utf8")).toBe("public");
    await writeFile(join(options!.cwd!, path), "");
    return readOnly;
  })).toBe(false);
});
