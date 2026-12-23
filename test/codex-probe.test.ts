import { lstat, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Runner } from "../src/exec.js";
import { probeSandbox } from "../src/runtimes/codex/sandbox.js";

const isolated = { code: 0, stdout: "KLYRO_READ_ONLY_OK", stderr: "" };

/** Whether the check passes with `run` as Codex; its disposable folder must be gone afterwards either way. */
async function probe(run: Runner) {
  let root = "";
  const status = await probeSandbox("codex", async (command, args, options) => {
    root = dirname(options!.cwd!);
    return run(command, args, options);
  });
  await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  return status.ok;
}

it("checks the read-only profile on disposable files, with a home folder of its own", async () => {
  let observed: Parameters<Runner> | undefined;
  expect(await probe(async (command, args, options) => {
    observed = [command, args, options];
    expect(await readFile(join(options!.cwd!, "private"), "utf8")).toBe("synthetic");
    expect(await readFile(join(options!.cwd!, "ordinary"), "utf8")).toBe("public");
    return isolated;
  })).toBe(true);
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
  expect(args.slice(-3)).toEqual(["--", process.execPath, expect.stringMatching(/isolation-check\.js$/)]);
});

it("fails on an exit code, another output or a program that throws", async () => {
  expect(await probe(async () => ({ ...isolated, code: 1 }))).toBe(false);
  expect(await probe(async () => ({ ...isolated, stdout: "" }))).toBe(false);
  expect(await probe(async () => { throw new Error("runner failed"); })).toBe(false);
});

it("fails, and runs nothing, when the blind pick's own profile cannot be built", async () => {
  vi.stubEnv("KLYRO_STATE_DIR", "/example/[unsupported]");
  try {
    const run = vi.fn<Runner>();
    expect((await probeSandbox("codex", run)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it.each(["output", ".git/probe", "../outside"])("rejects a denied write that left %s behind, even empty", async path => {
  expect(await probe(async (_command, _args, options) => {
    await writeFile(join(options!.cwd!, path), "");
    return isolated;
  })).toBe(false);
});

it("rejects a run that changed the ordinary file", async () => {
  expect(await probe(async (_command, _args, options) => {
    await writeFile(join(options!.cwd!, "ordinary"), "forbidden");
    return isolated;
  })).toBe(false);
});
