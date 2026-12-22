import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { systemClock, type Clock } from "../../clock.js";
import type { Runner } from "../../exec.js";
import type { AgentRuntime, AskInput, RuntimeCapability } from "../types.js";
import { DEFAULT_SCREEN_READER } from "../default-screen.js";

const endpoint = z.string().regex(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1$/)
  .refine(value => URL.canParse(value), "Expected an explicit loopback port and /v1");
export const settings = z.discriminatedUnion("server", [
  z.strictObject({ server: z.literal("rec"), model: z.literal("flint") }),
  z.strictObject({ server: z.literal("openai-compatible"), model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/), baseUrl: endpoint }),
]);
export type LocalSettings = z.infer<typeof settings>;
export const catalog = { models: [], acceptsOtherModels: true, effortLevels: [] };
export const capabilities: ReadonlySet<RuntimeCapability> = new Set();

export async function checkLocal(run: Runner, config: LocalSettings, request = fetch, readinessTimeout = () => 10000) {
  const local = settings.parse(config);
  if (local.server === "rec") {
    const status = await run("rec", ["status"], { timeoutMs: readinessTimeout() });
    if (status.code !== 0) throw new Error("Rec is unavailable");
    const server = z.object({ ready: z.literal(true), model: z.literal("flint"), endpoint, context: z.number().int().positive() })
      .parse(JSON.parse(status.stdout));
    return server.context;
  }
  const pi = await run("pi", ["--version"], { timeoutMs: readinessTimeout() });
  if (pi.code !== 0) throw new Error("Pi is unavailable");
  const response = await request(local.baseUrl + "/models", { redirect: "error", signal: AbortSignal.timeout(readinessTimeout()) });
  if (!response.ok) throw new Error("Local model list unavailable");
  const list = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await response.json());
  if (!list.data.some(m => m.id === local.model)) throw new Error("Local server does not list the configured model");
  return undefined;
}

const count = z.number().int().nonnegative();
const message = z.object({
  role: z.literal("assistant"), stopReason: z.literal("stop"), provider: z.string(), model: z.string(),
  content: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("thinking") }), z.object({ type: z.literal("text"), text: z.string() }),
  ])),
  usage: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count, totalTokens: count }),
});

export function readReply(stdout: string, local: LocalSettings, prompt: string) {
  const events = stdout.trim().split("\n").map(line => JSON.parse(line));
  // Pi 1.10 emits a final settlement event after agent_end. Rec pins an earlier build.
  if (events.at(-1)?.type === "agent_settled")
    z.strictObject({ type: z.literal("agent_settled"), aborted: z.literal(false).optional() }).parse(events.pop());
  const invalid = () => { throw new Error("Expected one complete tool-free Pi response"); };
  let i = 0;
  function take(type: string) {
    const event = events[i++];
    if (event?.type !== type) invalid();
    if (event.toolResults !== undefined) z.array(z.never()).parse(event.toolResults);
    return event;
  }
  take("session");
  take("agent_start");
  take("turn_start");
  const promptMessage = z.object({
    role: z.enum(["user", "system"]),
    content: z.union([z.string(), z.array(z.object({ type: z.literal("text"), text: z.string() }))]),
  });
  const prompts = [];
  for (const role of ["system", "user"]) {
    if (role === "system" && events[i]?.message?.role !== role) continue;
    const start = promptMessage.parse(take("message_start").message);
    const end = promptMessage.parse(take("message_end").message);
    if (start.role !== role || !isDeepStrictEqual(start, end)) invalid();
    if (role === "user") {
      const echoed = typeof start.content === "string" ? start.content : start.content.map(part => part.text).join("");
      if (echoed !== prompt) invalid();
    }
    prompts.push(end);
  }
  const assistant = message.pick({ role: true, model: true, provider: true, content: true });
  function checkPartial(value: unknown) {
    const partial = assistant.parse(value);
    if (partial.model !== local.model || partial.provider !== (local.server === "rec" ? "rec" : "local")) invalid();
  }
  checkPartial(take("message_start").message);
  while (events[i]?.type === "message_update") {
    const update = take("message_update");
    const delta = update.assistantMessageEvent;
    if (!/^(text|thinking)_(start|delta|end)$/.test(delta?.type)) invalid();
    if (update.message !== undefined) checkPartial(update.message);
    if (delta.partial !== undefined) checkPartial(delta.partial);
  }
  const result = message.parse(take("message_end").message);
  if (!isDeepStrictEqual(message.parse(take("turn_end").message), result)) invalid();
  const final = z.array(z.union([promptMessage, message])).parse(take("agent_end").messages);
  if (i !== events.length || !isDeepStrictEqual(final, [...prompts, result])) invalid();
  const reply = result.content.map(part => part.type === "text" ? part.text : "").join("").trim();
  checkPartial(result);
  if (!reply) throw new Error("Empty reply");
  return { ok: true as const, model: result.model, reply, usage: result.usage, costUsd: 0 };
}

class PromptError extends Error {}

export async function askLocal(run: Runner, config: LocalSettings, input: AskInput, clock: Pick<Clock, "now"> = systemClock, request = fetch) {
  const local = settings.parse(config);
  if ((input.model !== null && input.model !== local.model) || !input.prompt.trim()) throw new PromptError("Expected a prompt and the configured model");
  const deadline = clock.now() + input.timeoutMs;
  const remaining = () => {
    const ms = deadline - clock.now();
    if (ms <= 0) throw new Error("Local Pi timed out");
    return ms;
  };
  const context = await checkLocal(run, local, request, () => Math.min(10000, remaining()));
  if (Buffer.byteLength(input.prompt) > Math.min(160000, (context ?? 80000) * 2)) throw new PromptError("Local prompt too large");
  const cwd = await mkdtemp(join(tmpdir(), "klyro-pi-"));
  try {
    const flags = ["--offline", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files",
      "--no-prompt-templates", "--no-session", "--mode", "json", "--print"];
    const env: NodeJS.ProcessEnv = { PATH: input.env.PATH, TMPDIR: cwd };
    if (local.server === "rec") {
      env.HOME = input.env.HOME;
      if (input.env.XDG_DATA_HOME) env.XDG_DATA_HOME = input.env.XDG_DATA_HOME;
      flags.unshift("launch", "pi", "--");
    } else {
      env.HOME = cwd;
      env.PI_CODING_AGENT_DIR = cwd;
      const provider = { baseUrl: local.baseUrl, api: "openai-completions", apiKey: "local", models: [{ id: local.model }] };
      await writeFile(join(cwd, "models.json"), JSON.stringify({ providers: { local: provider } }), { mode: 0o600, flag: "wx" });
      flags.push("--provider", "local", "--model", local.model);
    }
    // Both Pi launchers trim stdin. Bind the transcript to exactly what we send.
    const prompt = input.prompt.trim();
    const result = await run(local.server === "rec" ? "rec" : "pi", flags,
      { cwd, env, input: prompt, timeoutMs: remaining() });
    remaining();
    if (result.code !== 0) throw new Error("Pi exited " + result.code);
    return readReply(result.stdout, local, prompt);
  } finally { await rm(cwd, { force: true, recursive: true }); }
}

function unsupported(): never { throw new Error("Local Pi supports one-shot requests only"); }
export interface LocalRuntime extends AgentRuntime { readonly kind: "local-pi" }
export function localRuntime(id: string, config: LocalSettings): LocalRuntime {
  return {
    id, kind: "local-pi", displayName: "Local Pi", command: config.server === "rec" ? "rec" : "pi",
    catalog, capabilities, screen: DEFAULT_SCREEN_READER,
    hooks: { event: unsupported, reply: unsupported },
    delivery: { rulesAppendix: null, plan: unsupported, prepare: unsupported },
    launchArgs: unsupported, launchOptions: unsupported, promptArgs: unsupported, parseLaunchArgs: () => undefined,
    async ask(run, input) {
      try { return await askLocal(run, config, input); }
      catch (error) { return { ok: false, error: error instanceof PromptError ? error.message : "Local Pi unavailable or result invalid. Check the configured model with klyro doctor." }; }
    },
  };
}
