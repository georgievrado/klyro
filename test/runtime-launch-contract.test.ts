import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { CLONE_ROOT } from "../src/root.js";
import { parseConfig } from "../src/config.js";
import { type AgentRuntime, type LaunchInput, resolveRuntime } from "../src/runtimes/index.js";

interface LaunchFixture {
  runtime: AgentRuntime;
  input: LaunchInput;
  argv: readonly string[];
  promptArgs: readonly string[];
  resume: ((id: string) => readonly string[]) | null;
  malformed: Record<string, readonly string[]>;
}

const prompt = "--read this as text\nsecond line";

// Register another runtime here with its own literal CLI examples, independent of its builder.
function launchContract({ runtime, input, argv, promptArgs, resume, malformed }: LaunchFixture) {
  describe(`${runtime.id} launch contract`, () => {
    it("round-trips the saved command and keeps the first prompt separate", () => {
      const saved = runtime.launchArgs(input);
      expect(saved).toStrictEqual(argv);
      expect(runtime.parseLaunchArgs(saved)).toStrictEqual({
        ...input,
        program: runtime.command,
        options: runtime.launchOptions(),
      });
      expect(runtime.promptArgs(prompt)).toStrictEqual(promptArgs);
      expect(runtime.parseLaunchArgs([...saved, ...promptArgs])).toBeUndefined();
    });

    it("matches the resume capability and preserves the saved launch", () => {
      expect(runtime.capabilities.has("resume")).toBe(resume !== null);
      if (!resume) {
        expect(runtime.resumeArgs).toBeUndefined();
        return;
      }
      if (!runtime.resumeArgs) throw new Error("Missing resumeArgs");
      const saved = Object.freeze([...argv]);
      for (const id of ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]) {
        const resumed = runtime.resumeArgs(saved, id);
        expect(resumed).toStrictEqual(resume(id));
        expect(runtime.parseLaunchArgs(resumed)).toBeUndefined();
      }
    });

    const invalid = {
      "no program": [],
      "program alone": [runtime.command],
      "missing final value": argv.slice(0, -1),
      "unknown option": [...argv, "--unknown-option", "value"],
      ...malformed,
    };
    it.each(Object.entries(invalid))("rejects %s", (_reason, args) => {
      expect(runtime.parseLaunchArgs(args)).toBeUndefined();
    });
  });
}

const command = "/opt/Claude Code/claude";
const config = parseConfig({
  timeZone: "UTC",
  runtimes: { "claude-code": { kind: "claude-code", command, permissionMode: "plan" } },
});
const input = {
  name: "klyro-worker-o-r-1",
  model: "opus",
  effort: "high",
  pluginDir: "/opt/klyro/plugin",
  settingsFile: "/session files/settings.json",
  appendSystemPrompt: "-- owner's instructions\nkeep this line",
};
const nameArgs = ["--name", input.name];
const modelArgs = ["--model", "opus"];
const rest = [
  "--effort", "high", "--permission-mode", "plan", "--plugin-dir", input.pluginDir,
  "--settings", input.settingsFile, "--append-system-prompt", input.appendSystemPrompt,
];
const argv = [command, ...nameArgs, ...modelArgs, ...rest];

launchContract({
  runtime: resolveRuntime(config, "claude-code"),
  input,
  argv,
  promptArgs: ["--", prompt],
  resume: (id) => [...argv, "--resume", id],
  malformed: {
    "missing name": [command, ...modelArgs, ...rest],
    "duplicate model": [command, ...nameArgs, ...modelArgs, ...modelArgs, ...rest],
    "out-of-order options": [command, ...modelArgs, ...nameArgs, ...rest],
    "option as model value": [command, ...nameArgs, "--model", "--resume", ...rest],
  },
});

const codex = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
const codexInput = { ...input, pluginDir: join(CLONE_ROOT, "plugin"), model: "test-model" };
// Paths, role files and the native profile depend on the host. Pin the protocol
// separately and check the full saved command survives resume unchanged.
const saved = codex.launchArgs(codexInput);
it("launches Codex with the native workspace profile, explicit approval mode and all four session hooks", () => {
  expect(saved).toEqual([
    "codex", "-c", 'default_permissions="klyro"', "-c",
    expect.stringMatching(/^permissions\.klyro=\{extends=":workspace",filesystem=\{.+\},network=\{enabled=false\}\}$/),
    "--ask-for-approval", "on-request", "--model", "test-model",
    "-c", 'model_reasoning_effort="high"',
    "-c", "project_doc_max_bytes=131072", "-c", 'project_doc_fallback_filenames=["CLAUDE.md","CLAUDE.MD"]',
    "-c", expect.stringMatching(/^developer_instructions="# Klyro rules/),
    "-c", expect.stringMatching(/^klyro_launch=/),
    "-c", expect.stringMatching(/^hooks\.SessionStart=/),
    "-c", expect.stringMatching(/^hooks\.UserPromptSubmit=/),
    "-c", expect.stringMatching(/^hooks\.PreToolUse=/),
    "-c", expect.stringMatching(/^hooks\.Stop=/),
  ]);
});
launchContract({
  runtime: codex,
  input: codexInput,
  argv: saved,
  promptArgs: ["--", prompt],
  resume: id => [...saved, "resume", id],
  malformed: {
    "changed model": saved.map(arg => arg === "test-model" ? "other" : arg),
    "changed approvals": saved.map(arg => arg === "on-request" ? "never" : arg),
    "missing instructions": saved.filter(arg => !arg.startsWith("developer_instructions=")),
  },
});
