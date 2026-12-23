import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { LocalPiSettings } from "./settings.js";

const count = z.number().int().nonnegative();
const promptMessage = z.object({
  role: z.enum(["user", "system"]),
  content: z.union([z.string(), z.array(z.object({ type: z.literal("text"), text: z.string() }))]),
});
/** An assistant message at any point of its stream. A tool call in its content does not parse. */
const partialMessage = z.object({
  role: z.literal("assistant"),
  provider: z.string(),
  model: z.string(),
  content: z.array(z.discriminatedUnion("type", [z.object({ type: z.literal("thinking") }), z.object({ type: z.literal("text"), text: z.string() })])),
});
const finishedMessage = partialMessage.extend({
  stopReason: z.literal("stop"),
  usage: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count, totalTokens: count }),
});
/** Absent or empty on every event: the run has no tools. */
const toolResults = z.array(z.never()).optional();

/** The only events a tool-free one-shot run may print. */
const piEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session"), toolResults }),
  z.object({ type: z.literal("agent_start"), toolResults }),
  z.object({ type: z.literal("turn_start"), toolResults }),
  z.object({ type: z.literal("message_start"), message: z.union([promptMessage, partialMessage]), toolResults }),
  z.object({
    type: z.literal("message_update"),
    assistantMessageEvent: z.object({
      type: z.enum(["text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end"]),
      partial: partialMessage.optional(),
    }),
    message: partialMessage.optional(),
    toolResults,
  }),
  z.object({ type: z.literal("message_end"), message: z.union([promptMessage, finishedMessage]), toolResults }),
  z.object({ type: z.literal("turn_end"), message: finishedMessage, toolResults }),
  z.object({ type: z.literal("agent_end"), messages: z.array(z.union([promptMessage, finishedMessage])), toolResults }),
  z.strictObject({ type: z.literal("agent_settled"), aborted: z.literal(false).optional() }),
]);
type PiEvent = z.infer<typeof piEvent>;

/** One complete reply with its token use. A local model bills nothing. */
export interface LocalReply {
  readonly ok: true;
  readonly model: string;
  readonly reply: string;
  readonly usage: z.infer<typeof finishedMessage>["usage"];
  readonly costUsd: 0;
}

const textOf = (content: z.infer<typeof promptMessage>["content"]) => (typeof content === "string" ? content : content.map((part) => part.text).join(""));

/**
 * The reply in Pi's `--mode json` output: exactly one tool-free turn that
 * echoes `prompt` and ends with the configured model's finished message.
 * Throws for anything else; the error may quote the output, so callers never show it.
 */
export function readReply(stdout: string, local: LocalPiSettings, prompt: string): LocalReply {
  const events = stdout.trim().split("\n").map((line) => piEvent.parse(JSON.parse(line)));
  const invalid = () => new Error("Expected one complete tool-free Pi response");
  let next = 0;
  function take<T extends PiEvent["type"]>(type: T): Extract<PiEvent, { type: T }> {
    const event = events[next++];
    if (event?.type !== type) throw invalid();
    return event as Extract<PiEvent, { type: T }>;
  }
  function takePrompt(role: "system" | "user") {
    const { message: start } = take("message_start");
    const { message: end } = take("message_end");
    if (start.role !== role || end.role !== role || !isDeepStrictEqual(start, end)) throw invalid();
    return end;
  }
  function checkModel(message: z.infer<typeof partialMessage>) {
    if (message.model !== local.model || message.provider !== (local.server === "rec" ? "rec" : "local")) throw invalid();
  }

  take("session");
  take("agent_start");
  take("turn_start");
  const first = events[next];
  const prompts = first?.type === "message_start" && first.message.role === "system" ? [takePrompt("system")] : [];
  const user = takePrompt("user");
  if (textOf(user.content) !== prompt) throw invalid();
  prompts.push(user);

  const { message: start } = take("message_start");
  if (start.role !== "assistant") throw invalid();
  checkModel(start);
  while (events[next]?.type === "message_update") {
    const update = take("message_update");
    if (update.message !== undefined) checkModel(update.message);
    if (update.assistantMessageEvent.partial !== undefined) checkModel(update.assistantMessageEvent.partial);
  }
  const { message: result } = take("message_end");
  if (result.role !== "assistant") throw invalid();
  checkModel(result);
  if (!isDeepStrictEqual(take("turn_end").message, result)) throw invalid();
  if (!isDeepStrictEqual(take("agent_end").messages, [...prompts, result])) throw invalid();
  // Pi 1.10 prints a final settlement event after agent_end. Rec pins an earlier build.
  if (events[next]?.type === "agent_settled") take("agent_settled");
  if (next !== events.length) throw invalid();

  const reply = result.content.map((part) => (part.type === "text" ? part.text : "")).join("").trim();
  if (reply === "") throw invalid();
  return { ok: true, model: result.model, reply, usage: result.usage, costUsd: 0 };
}
