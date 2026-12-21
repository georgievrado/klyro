import { expect, it, vi } from "vitest";
import { proposeLocalEdits } from "../src/runtimes/local-pi/worker.js";
import type { Runner } from "../src/exec.js";
import type { WorktreeGit } from "../src/sessions/safe-git.js";

const local = { server: "rec", model: "flint" } as const;
const head = "a".repeat(40);
const file = "src/math.ts";
const edit = { file, before: "a-b", after: "a+b" };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const usage = { input: 50, output: 10, totalTokens: 60, cacheRead: 0, cacheWrite: 0 };

function fixture(mode = "100644", text = "return a-b;", last = head) {
  let first = true;
  const git: WorktreeGit = async args => {
    expect(args[0]).toBe("--literal-pathspecs");
    if (args[1] === "rev-parse") {
      const current = first ? head : last;
      first = false;
      return ok(current);
    }
    if (args[2] === "-rz") return ok("");
    if (args[1] === "ls-tree") {
      expect(args.slice(2)).toEqual(["-z", head, "--", file]);
      return ok(mode + " blob " + "b".repeat(40) + "\t" + file + "\0");
    }
    expect(args.slice(1)).toEqual(["cat-file", "blob", "b".repeat(40)]);
    return ok(text);
  };
  return git;
}

const responder = (proposal: typeof edit): Runner => async (_, args, options) => {
  if (args[0] === "status") return ok(JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 262144 }));
  expect(args).toContain("--no-tools");
  expect(options?.input).toContain("return a-b;");
  const message = { role: "assistant", provider: "rec", model: "flint", stopReason: "stop", usage,
    content: [{ type: "text", text: JSON.stringify({ edits: [proposal] }) }] };
  return ok([{ type: "session" }, { type: "message_end", message }, { type: "agent_end" }].map(e => JSON.stringify(e)).join("\n"));
};

const run = responder(edit);

it("returns a proposal bound to the committed files with local usage", async () => {
  expect(await proposeLocalEdits(run, fixture(), local, "fix add", [file], {}))
    .toEqual({ head, skillSelection: { mode: 'none', names: [] }, guidance: [], skills: [], edits: [edit], usage, model: "flint", costUsd: 0 });
});

it("discards a stale proposal", async () => {
  await expect(proposeLocalEdits(run, fixture(undefined, undefined, "c".repeat(40)), local, "fix", [file], {})).rejects.toMatchObject({
    diagnostic: { reason: "stale_source", applied: false, head, elapsedMs: expect.any(Number), skillSelection: { names: [] } },
  });
});

it("refuses unsafe selections and nonregular or oversized sources before inference", async () => {
  const never = vi.fn(run);
  for (const files of [[], [file, file], ["../key"], ["/a"], [".env"], ["src/.git/config"], ["x.pem"], ["x.key"], ["-a"], Array.from({ length: 9 }, (_, i) => String(i))]) {
    await expect(proposeLocalEdits(never, fixture(), local, "fix", files, {})).rejects.toThrow("Provide a task");
  }
  for (const git of [fixture("120000"), fixture("160000"), fixture(undefined, "a\0b"), fixture(undefined, "x".repeat(64000))]) {
    await expect(proposeLocalEdits(never, git, local, "fix", [file], {})).rejects.toThrow(/regular tracked|UTF-8/);
  }
  expect(never).not.toHaveBeenCalled();
});

it("reports an extra blank line where a replacement meets the original final newline", async () => {
  const trailing = responder({ file, before: "a-b;", after: "a+b;\n" });
  const proposal = await proposeLocalEdits(trailing, fixture("100644", "return a-b;\n"), local, "fix", [file], {});
  expect(proposal.warnings).toEqual(["Check for a new blank line at EOF in " + file]);
});

it("reports the failing proposal phase without disclosing generated text", async () => {
  const malformed: Runner = async (command, args, opts) => {
    const result = await run(command, args, opts);
    if (args[0] === "status") return result;
    const events = result.stdout.split("\n").map(line => JSON.parse(line));
    events[0].id = "session-1";
    events[1].message.content[0].text = "{}".padEnd(2076) + "private source";
    return ok(events.map(event => JSON.stringify(event)).join("\n"));
  };
  const error = await proposeLocalEdits(malformed, fixture(), local, "fix", [file], {}).catch(e => e);
  expect(error.diagnostic).toMatchObject({ stage: "proposal", reason: "trailing_content", position: 2076,
    session: "session-1", applied: false, head, model: "flint", skillSelection: { mode: "none" }, usage });
  expect(JSON.stringify(error)).not.toContain("private source");
});

it("provides committed references as data and rejects edits to them", async () => {
  const ref = "src/types.ts";
  const base = fixture();
  const git: WorktreeGit = async (args, timeout) => {
    if (args[1] === "ls-tree" && args.at(-1) === ref) return ok("100644 blob " + "c".repeat(40) + "\t" + ref + "\0");
    if (args[1] === "cat-file" && args.at(-1) === "c".repeat(40)) return ok("type Amount = number;");
    return base(args, timeout);
  };
  const propose = (runner: Runner) => proposeLocalEdits(runner, git, local, "fix", [file], {}, { contextFiles: [ref] });
  const result = await propose(async (command, args, options) => {
    if (args[0] !== "status") {
      const payload = JSON.parse(options!.input!.split("\n").at(-1)!);
      expect(payload.readOnlyContext).toEqual({ [ref]: "type Amount = number;" });
      expect(payload.files).toEqual({ [file]: "return a-b;" });
    }
    return run(command, args, options);
  });
  expect(result.contextFiles).toEqual([ref]);
  await expect(propose(responder({ file: ref, before: "number", after: "string" }))).rejects.toThrow("Invalid edit proposal");
  await expect(proposeLocalEdits(run, git, local, "fix", [file], {}, { contextFiles: [file] })).rejects.toThrow("distinct");
});

it("validates literal Pi blocks before returning a preview", async () => {
  const { validatedEdits } = await import("../src/runtimes/local-pi/edits.js");
  const sources = new Map([[file,"return a-b;"]]);
  const block = ["<<<<<<< SEARCH "+file,edit.before,"=======",edit.after,">>>>>>> REPLACE"].join("\n");
  expect(validatedEdits(sources,block)).toEqual([edit]);
  for (const bad of [block.slice(0,-1),block+"\n"+block,block.replace(file,"other.ts")])
    expect(() => validatedEdits(sources,bad)).toThrow();
});
