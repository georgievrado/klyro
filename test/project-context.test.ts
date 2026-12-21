import { expect, it } from "vitest";
import { projectContext } from "../src/project-context.js";

const skill = ".agents/skills/check/SKILL.md";
const content = "---\nname: check\ndescription: Check output\n---\nPrivate body";
const files = new Map([["AGENTS.md", "root"], ["CLAUDE.md", "fallback"], ["src/CLAUDE.md", "nested"],
  ["src/lib/AGENTS.override.md", "specific"], ["src/lib/AGENTS.md", "hidden"], ["other/AGENTS.md", "unrelated"], [skill, content]]);
const git = async (...args: string[]) => {
  const snapshot = [...files];
  if (args[0] === "cat-file") return snapshot[Number(args[2])]![1];
  expect(args.slice(0, 4)).toEqual(["ls-tree", "-rz", "head", "--"]);
  return snapshot.map(([path], index) => args.slice(4).some(p => path === p || path.startsWith(p + "/"))
    ? "100644 blob " + index + "\t" + path + "\0" : "").join("");
};

it("resolves Pi precedence by subtree and reveals full skills on selection", async () => {
  const ctx = await projectContext(git, "head", ["src/lib/a.ts", "src/b.ts"]);
  expect(ctx.guidance).toEqual({ "AGENTS.md": "root", "src/CLAUDE.md": "nested", "src/lib/AGENTS.override.md": "specific" });
  expect(ctx.skillMetadata?.[skill]).toContain("description: Check output");
  expect(JSON.stringify(ctx)).not.toContain("Private body");
  const selected = await projectContext(git, "head", ["a.ts"], { skills: ["check"] });
  expect(selected.guidance).toEqual({ "AGENTS.md": "root", [skill]: content });
});

it("rejects missing skills, unsafe instruction paths and symlink instructions", async () => {
  await expect(projectContext(git, "head", [], { skills: ["unknown"] })).rejects.toThrow("Missing project skill");
  await expect(projectContext(git, "head", [], { instructions: ["../outside.md"] })).rejects.toThrow("Markdown");
  await expect(projectContext(async () => "120000 blob a\tAGENTS.md\0", "head", [])).rejects.toThrow("regular");
});

it("loads only eligible skills picked by the model and rejects invented names", async () => {
  const ctx = await projectContext(git, "head", ["a.ts"], {}, async catalog => {
    expect(Object.keys(catalog)).toEqual(["check"]);
    expect(catalog.check).not.toContain("Private body");
    return '["check"]';
  });
  expect(ctx.guidance?.[skill]).toBe(content);
  expect((await projectContext(git, "head", [], {}, async () => "[]")).guidance?.[skill]).toBeUndefined();
  await expect(projectContext(git, "head", [], {}, async () => '["unknown"]')).rejects.toThrow("Unexpected skill");
  await expect(projectContext(git, "head", [], {}, async () => "oops")).rejects.toThrow("Invalid skill");
  const never = async () => { throw new Error("unexpected selection"); };
  await projectContext(git, "head", [], { skills: ["check"] }, never);
  const optedOut = async (...args: string[]) => (await git(...args)).replace("name: check", "name: check\ndisable-model-invocation: true");
  expect((await projectContext(optedOut, "head", [], {}, never)).guidance?.[skill]).toBeUndefined();
});

it("passes scoped routing rules to automatic selection before loading skill bodies", async () => {
  const scoped = async (...args: string[]) => (await git(...args)).replace("nested", "Unrelated notes\n\nUse check for API edits.");
  const ctx = await projectContext(scoped, "head", ["src/a.ts"], {}, async (_, routing) => {
    expect(routing).toEqual({ "src/CLAUDE.md": "Use check for API edits." });
    return '["check"]';
  });
  expect(ctx.skillSelection).toEqual({ mode: "automatic", names: ["check"] });
  expect(ctx.guidance?.[skill]).toBe(content);
  const forced = await projectContext(scoped, "head", [], { skills: ["check"] });
  expect(forced.skillSelection).toEqual({ mode: "explicit", names: ["check"] });
});

it("allows workflow and specialist skills together and bounds automatic selection", async () => {
  const names = ["workflow", "minimal", "style", "testing", "safety"];
  const project = async (...args: string[]) => args[0] === "cat-file"
    ? "---\nname: " + names[Number(args[2])] + "\ndescription: Example guide\n---\nBody"
    : names.map((name, i) => "100644 blob " + i + "\t.agents/skills/" + name + "/SKILL.md\0").join("");
  const context = await projectContext(project, "head", ["src/a.ts"], {}, async () => JSON.stringify(names));
  expect(context.skillSelection.names).toEqual(names);
  expect(Object.keys(context.guidance ?? {})).toHaveLength(5);
  await expect(projectContext(project, "head", [], {}, async () => JSON.stringify([...names, ...names])))
    .rejects.toThrow("Unexpected skill selection");
});
