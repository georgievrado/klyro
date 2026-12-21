import { expect, it } from "vitest";
import { lifecycleHooks } from "../src/plugin/activity-hook.js";
import { hookCommands } from "../src/runtimes/codex/cli.js";
import { codexHooksAdapter as hooks } from "../src/runtimes/codex/hooks.js";

const transcriptPath = "/work/session.jsonl";
const prompt = "  first line\nsecond line  ";

it.each([
  ["SessionStart", "session-start", { kind: "start", source: "resume" }],
  ["UserPromptSubmit", "prompt", { kind: "prompt", text: prompt }],
  ["Stop", "stop", { kind: "stop" }],
] as const)("maps %s to the registered activity and reply", (event, name, expected) => {
  expect(hookCommands("node", "bin").filter((entry) => entry.event === event)).toEqual([
    { event, command: "KLYRO_HOOK_RUNTIME=codex 'node' 'bin' hook " + name, matcher: undefined },
  ]);
  const stdin = JSON.stringify({ hook_event_name: event, transcript_path: transcriptPath, source: "resume", prompt });
  expect(lifecycleHooks({ KLYRO_HOOK_RUNTIME: "codex" })).toBe(hooks);
  expect(lifecycleHooks({})).not.toBe(hooks);
  expect(hooks.event(name, stdin)).toStrictEqual({ ...expected, transcriptPath });
  expect(hooks.reply(name, { kind: "none" })).toBe("");
  const reply = hooks.reply(name, { kind: "context", text: prompt });
  if (event === "Stop") expect(reply).toBe("");
  else expect(JSON.parse(reply)).toEqual({ hookSpecificOutput: { hookEventName: event, additionalContext: prompt } });
});

it.each(["startup", "clear", "compact"])("keeps the %s start source", (source) => {
  expect(hooks.event("session-start", JSON.stringify({ source }))).toStrictEqual({ kind: "start", source });
});

it("drops unknown sources and non-string lifecycle fields", () => {
  const stdin = JSON.stringify({ source: "future", prompt: 42, transcript_path: false });
  expect(hooks.event("session-start", stdin)).toStrictEqual({ kind: "start" });
  expect(hooks.event("prompt", stdin)).toStrictEqual({ kind: "prompt", text: "" });
  expect(hooks.event("stop", stdin)).toStrictEqual({ kind: "stop" });
});

it.each(["{", "null", "[]"])("keeps activity without usable input (%s)", (stdin) => {
  expect(hooks.event("session-start", stdin)).toStrictEqual({ kind: "start" });
  expect(hooks.event("prompt", stdin)).toStrictEqual({ kind: "prompt", text: "" });
  expect(hooks.event("stop", stdin)).toStrictEqual({ kind: "stop" });
  expect(hooks.event("guard-bash", stdin)).toBeUndefined();
});
