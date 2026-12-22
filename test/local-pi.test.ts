import { z } from "zod";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { blindPickRuntime, resolveRuntime } from "../src/runtimes/index.js";
import { runBlindPick } from "../src/decisions/blind.js";
import { DecisionStore } from "../src/decisions/store.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";
import { askLocal, checkLocal, readReply, settings } from "../src/runtimes/local-pi/index.js";
import type { Runner } from "../src/exec.js";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/paths.js";
import { buildProgram } from "../src/cli.js";

const local = { server: "rec", model: "flint" } as const;
const runtimes = { offline: { kind: "local-pi", local } };
const input = { model: null, prompt: "Which test?", env: { HOME: "/user", PATH: "/bin", GH_TOKEN: "fixture" }, timeoutMs: 2000 };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const status = JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 262144 });
const message = { role: "assistant", provider: "rec", model: "flint", content: [{ type: "text", text: "answer" }],
  stopReason: "stop", usage: { input: 5, output: 1, totalTokens: 6, cacheRead: 0, cacheWrite: 0 } };
const user = { role: "user", content: "Which test?" };
const compatible = { server: "openai-compatible", model: "fixture", baseUrl: "http://127.0.0.1:11434/v1" } as const;
const stream = [
  { type: "session" }, { type: "agent_start" }, { type: "turn_start" },
  { type: "message_start", message: user }, { type: "message_end", message: user },
  { type: "message_start", message }, { type: "message_end", message },
  { type: "turn_end", message }, { type: "agent_end", messages: [user, message] },
];
const encode = (events: unknown[]) => events.map(e => JSON.stringify(e)).join("\n");
const output = encode(stream);

it("only permits explicit one-shot use with the configured model", () => {
  const config = parseConfig({ runtimes, inbox: { blindPickRuntime: "offline" } });
  const rt = resolveRuntime(config, "offline");
  expect(rt.kind).toBe("local-pi");
  expect(rt.capabilities.size).toBe(0);
  expect(() => parseConfig({ runtimes, defaultRuntime: "offline" })).toThrow("one-shot");
  for (const role of ["worker", "manager", "triage"]) {
    expect(() => parseConfig({ runtimes, sessions: { [role]: { runtime: "offline" } } })).toThrow("one-shot");
  }
  expect(() => parseConfig({ runtimes, inbox: { blindPickRuntime: "offline", blindPickModel: "other" } })).toThrow("match");
});

it("uses the configured local model for a blind pick with no model override", async () => {
  const config = parseConfig({ runtimes, inbox: { blindPickRuntime: "offline" } });
  const store = new DecisionStore({ dir: await tempDir(), clock: new FakeClock() });
  const { decision } = await store.post(sampleDecision({ important: true }));
  const pick = await runBlindPick(decision, {
    runtime: resolveRuntime(config, blindPickRuntime(config)), env: input.env,
    model: config.inbox.blindPickModel,
    run: async (_, args, opts) => ok(args[0] === "status" ? status :
      output.replaceAll(JSON.stringify(user.content), () => JSON.stringify(opts!.input))
        .replaceAll('"answer"', '"PICK: disk\\nREASON: Offline."')),
  });
  expect(pick).toEqual({ state: "done", picked: "disk", reason: "Offline." });
});

it("rejects a valid turn for a different request and malformed tool result containers", async () => {
  const run: Runner = async (_, args) => ok(args[0] === "status" ? status : output);
  await expect(askLocal(run, local, { ...input, prompt: "Different question" })).rejects.toThrow();
  expect(() => readReply(output, local, "    " + input.prompt)).toThrow();
  expect(() => readReply(output.replaceAll(input.prompt, "    " + input.prompt), local, input.prompt)).toThrow();
  await expect(askLocal(async (_, args, opts) => {
    if (args[0] === "status") return ok(status);
    expect(opts?.input).toBe(input.prompt);
    return ok(output);
  }, local, { ...input, prompt: input.prompt + "\n" })).resolves.toMatchObject({ reply: "answer" });
  for (const toolResults of [{}, { length: 0 }, false, null, ""]) {
    const bad = stream.map(event => event.type === "turn_end" ? { ...event, toolResults } : event);
    expect(() => readReply(encode(bad), local, input.prompt)).toThrow();
  }
});

it("rejects tool updates, tool results and conflicting final messages", () => {
  expect(() => readReply(output + '\n{"type":"agent_settled","toolResults":[{}]}', local, input.prompt)).toThrow();
  expect(() => readReply(output + '\n{"type":"agent_settled","aborted":true}', local, input.prompt)).toThrow();
  for (const event of [
    { type: "message_update", assistantMessageEvent: { type: "toolcall_start" } },
    { type: "message_end", message: { role: "toolResult" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta" },
      message: { ...message, content: [{ type: "toolCall" }] } },
  ]) expect(() => readReply(encode([...stream.slice(0, 6), event, ...stream.slice(6)]), local, input.prompt)).toThrow();
  const end = { type: "agent_end", messages: [user, { ...message, model: "different" }] };
  expect(() => readReply(encode([...stream.slice(0, -1), end]), local, input.prompt)).toThrow();
  expect(() => readReply(encode([...stream.slice(0, -1), { type: "turn_start" }, stream.at(-1)]), local, input.prompt)).toThrow();
});

it("rejects tool content even with identical user prompts, and separately rejects a changed final prompt", () => {
  const promptStream = (prompt: unknown, final: unknown) => encode([
    ...stream.slice(0, 3), { type: "message_start", message: prompt }, { type: "message_end", message: prompt },
    ...stream.slice(5, -1), { type: "agent_end", messages: [final, message] },
  ]);
  const tool = { role: "user", content: [{ type: "toolCall" }] };
  expect(readReply(promptStream(user, user), local, input.prompt).reply).toBe("answer");
  expect(() => readReply(promptStream(tool, tool), local, input.prompt)).toThrow();
  expect(() => readReply(promptStream(user, { ...user, content: "changed" }), local, input.prompt)).toThrow();
});

it("keeps malformed Pi output out of local-ask errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-ask-test-"));
  try {
    const paths = resolvePaths({ KLYRO_CONFIG_DIR: dir }, dir);
    await writeFile(paths.configFile, JSON.stringify({ runtimes }));
    const program = buildProgram({
      paths, env: input.env, stdin: async () => input.prompt, interactive: async () => 0,
      run: async (_, args) => ok(args[0] === "status" ? status : "private diagnostics"),
      out: () => { throw new Error("unexpected output"); }, fail: () => {},
    });
    await expect(program.parseAsync(["node", "klyro", "local-ask", "offline"]))
      .rejects.toThrow(/^Local Pi unavailable or result invalid\. Check the configured model with klyro doctor\.$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("checks Rec before launching a tool-free Pi in a disposable directory", async () => {
  let directory = "";
  const run: Runner = async (command, args, options) => {
    expect(command).toBe("rec");
    if (args[0] === "status") return ok(status);
    expect(args).toEqual(expect.arrayContaining(["launch", "pi", "--offline", "--no-tools", "--no-extensions", "--no-context-files", "--no-session"]));
    expect(options?.input).toBe(input.prompt);
    expect(options?.env?.GH_TOKEN).toBeUndefined();
    directory = options!.cwd!;
    expect((await stat(directory)).isDirectory()).toBe(true);
    return ok(output);
  };
  expect(await askLocal(run, local, input)).toMatchObject({ reply: "answer", usage: { totalTokens: 6 }, costUsd: 0 });
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  const calls: string[] = [];
  await expect(askLocal(async (_, args) => {
    calls.push(args[0]!);
    return ok(status.replace("true", "false"));
  }, local, input)).rejects.toThrow();
  expect(calls).toEqual(["status"]);
});

it("accepts Pi settlement but rejects tools, model changes, partial answers and missing usage", () => {
  expect(readReply(output + '\n{"type":"agent_settled"}', local, input.prompt).reply).toBe("answer");
  for (const bad of [output.replace("flint", "other"), output.replaceAll("usage", "missing"), output.replace("agent_end", "error"),
    output.replaceAll("stop", "interrupted"), output.replace("message_end", "tool_execution_start"), output + "\n" + output])
    expect(() => readReply(bad, local, input.prompt)).toThrow();
});

it("runs standalone Pi with the discovered model in its private directory", async () => {
  const config = compatible;
  const run: Runner = async (command, args, opts) => {
    expect(command).toBe("pi");
    if (args[0] === "--version") return ok("1.10.0");
    expect(args).toEqual(expect.arrayContaining(["--no-tools", "--no-context-files", "--provider", "local", "--model", "fixture"]));
    expect(opts?.env?.PI_CODING_AGENT_DIR).toBe(opts?.cwd);
    const models = z.object({ providers: z.object({ local: z.object({
      baseUrl: z.string(), models: z.array(z.object({ id: z.string() })),
    }) }) }).parse(JSON.parse(await readFile(join(opts!.cwd!, "models.json"), "utf8")));
    expect(models.providers.local).toMatchObject({ baseUrl: config.baseUrl, models: [{ id: config.model }] });
    return ok(output.replaceAll('"rec"', '"local"').replaceAll('"flint"', '"fixture"'));
  };
  const answer = await askLocal(run, config, input, undefined, async () => Response.json({ data: [{ id: "fixture" }] }));
  expect(answer).toMatchObject({ model: "fixture", reply: "answer", costUsd: 0 });
});

it("checks the exact loopback model and forbids redirects", async () => {
  const config = compatible;
  const run: Runner = async () => ok("1.10.0");
  await checkLocal(run, config, async (url, opts) => {
    expect(url).toBe(config.baseUrl + "/models");
    expect(opts?.redirect).toBe("error");
    return Response.json({ data: [{ id: "fixture" }] });
  });
  await expect(checkLocal(run, config, async () => Response.json({ data: [] }))).rejects.toThrow("does not list");
  await expect(checkLocal(run, config, async () => Response.json({ data: [{ id: "other" }] }))).rejects.toThrow("does not list");
  for (const baseUrl of ["https://example.com/v1", "http://127.0.0.1:99999/v1", "http://127.0.0.1:1234/v1?token=x"])
    expect(settings.safeParse({ ...config, baseUrl }).success).toBe(false);
});

it.each([
  { failure: "nonzero exit despite valid output", code: 7, stdout: output },
  { failure: "malformed JSON", code: 0, stdout: "private output" },
  { failure: "incomplete response", code: 0, stdout: output.replace("agent_end", "error") },
])("removes the directory and reports a safe error for $failure", async ({ code, stdout }) => {
  const rt = resolveRuntime(parseConfig({ runtimes }), "offline");
  let directory = "";
  const run: Runner = async (_, args, options) => {
    if (args[0] === "status") return ok(status);
    directory = options!.cwd!;
    return { code, stdout, stderr: "private diagnostics " + input.prompt };
  };
  expect(await rt.ask(run, input)).toEqual({
    ok: false, error: "Local Pi unavailable or result invalid. Check the configured model with klyro doctor.",
  });
  expect(directory).toBeTruthy();
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("charges readiness against the Pi timeout and skips launch when time runs out", async () => {
  let now = 0;
  const clock = { now: () => now };
  const budgets: (number | undefined)[] = [];
  let elapsed = 750;
  const run: Runner = async (_, args, options) => {
    budgets.push(options?.timeoutMs);
    if (args[0] !== "status") return ok(output);
    now += elapsed;
    return ok(status);
  };
  await askLocal(run, local, input, clock);
  expect(budgets).toEqual([2000, 1250]);
  await expect(askLocal(async (_, args) => {
    if (args[0] === "status") return ok(status);
    now += input.timeoutMs + 1;
    return ok(output);
  }, local, input, clock)).rejects.toThrow("Local Pi timed out");
  budgets.length = 0;
  elapsed = input.timeoutMs;
  await expect(askLocal(run, local, input, clock)).rejects.toThrow("Local Pi timed out");
  expect(budgets).toEqual([2000]);
});
