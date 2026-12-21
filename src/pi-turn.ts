import type { EditScope } from "./pi-guard.js";
import { join } from "node:path";
import type { Runner } from "./exec.js";
import { piTrace } from "./proposal-json.js";
import { checkLocal, readReply } from "./runtimes/local-pi/index.js";

export const models = ["flint", "gpt-6.1-terra", "gpt-6.3-astra"] as const;

export type Usage = { input: number; cached: number; output: number };
export function usage(raw: unknown, local: boolean): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, number>;
  const cached = local ? u.cacheRead : u.cached_input_tokens;
  const input = local ? u.input : u.input_tokens;
  const output = local ? u.output : u.output_tokens;
  const write = local ? u.cacheWrite ?? 0 : 0;
  if (input === undefined || cached === undefined || output === undefined ||
      ![input, cached, output, write].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (!local && cached > input)) return null;
  return {input: local ? input + cached + write : input, cached, output};
}

export async function turn(run: Runner, cwd: string, model: string, input: string, persist: boolean, onFirstDelta?: () => void, meter?: (tokens: Usage | null) => void, scope?: EditScope) {
  if (Buffer.byteLength(input) > 200000) throw new Error("Narrow the context");
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: cwd };
  const timeoutMs = 600000;
  if (model === "flint") {
    const local = { server: "rec", model: "flint" } as const;
    await checkLocal(run, local);
    const trace = piTrace(scope);
    let started = false;
    const result = await run("rec", ["launch", "pi", "--", "--offline", "--no-tools", "--no-extensions",
      "--no-skills", "--no-context-files", "--no-prompt-templates",
      ...(persist ? ["--session", join(cwd, "pi.jsonl")] : ["--no-session"]), "--mode", "json", "--print"],
    {
      cwd, env, input, timeoutMs: 1800000, idleTimeout: true,
      keepLine: (line, progress) => trace.keepLine(line, () => {
        if (!started) onFirstDelta?.();
        started = true;
        progress?.();
      }),
    });
    if (result.code) throw trace.failed(result.code);
    const final = result.stdout.trim().split("\n").map(line => JSON.parse(line))
      .find(e => e.type === "message_end" && e.message?.role === "assistant");
    meter?.(usage(final?.message.usage, true));
    try { return readReply(result.stdout, local).reply; } catch { throw trace.failed(0); }
  }
  const result = await run("codex", ["exec", "--ephemeral", "--ignore-user-config", "--sandbox", "read-only",
    "--skip-git-repo-check", "--json", "--model", model, "-c", 'model_reasoning_effort="' +
      (model === models[1] ? "medium" : "high") + '"',
    ...["shell_tool", "unified_exec", "apps", "memories", "multi_agent", "multi_agent_v2"].flatMap(f => ["--disable", f]),
    "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-"],
  { cwd, env, input, timeoutMs, idleTimeout: true, keepLine(line, progress) {
    const event = JSON.parse(line);
    if (event.type === "item.completed") progress?.();
    return event.type === "turn.completed" || event.item?.type === "agent_message" && event.type === "item.completed";
  } });
  const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  meter?.(usage(events.at(-1)?.usage, false));
  if (result.code || events.at(-1)?.type !== "turn.completed" || typeof events.at(-2)?.item?.text !== "string")
    throw new Error("Incomplete Codex response");
  return events.at(-2).item.text as string;
}
