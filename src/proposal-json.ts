/** Never forward a native parse exception: it may quote private model output. */
export class ProposalFailure extends Error {
  constructor(readonly diagnostic: Record<string, unknown>, message = "Invalid edit proposal.") {
    super(message);
  }
}

export function proposalJSON(reply: string): unknown {
  const text = reply.trim();
  const body = text.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? text;
  try {
    return JSON.parse(body);
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : "";
    const position = / at position (\d+)/.exec(message)?.[1];
    throw new ProposalFailure({
      reason: message.startsWith("Unexpected non-whitespace character after JSON") ? "trailing_content" : "invalid_json",
      ...(position ? { position: Number(position) } : {}),
    });
  }
}

export function proposalFailure(error: unknown, reply: string, metadata: Record<string, unknown>) {
  const reason = error instanceof ProposalFailure ? error.diagnostic : { reason: "invalid_edits" };
  return new ProposalFailure({ ...metadata, ok: false, applied: false, stage: "proposal", ...reason,
    responseBytes: Buffer.byteLength(reply) }, "Invalid edit proposal. No changes applied.");
}

/** Capture only the session identifier and counters, even if the runner discards stdout. */
export function piTrace() {
  let session: string | undefined;
  let events = 0;
  let malformed = false;
  let lastProgress = performance.now();
  let updates = 0;
  let queueFull = false;
  let retries = 0;
  let errors = 0;
  let completed = false;
  function keepLine(line: string, progress?: () => void) {
    try {
      const event = JSON.parse(line);
      events++;
      if (event.type === "auto_retry_start") retries++;
      if (event.type === "error" || (event.type === "message_end" && event.message?.stopReason === "error")) {
        errors++;
        const message = event.message?.errorMessage ?? event.errorMessage;
        queueFull = typeof message === "string" && /^429\b.*request queue is full/i.test(message);
      }
      if (events === 1 && event.type === "session" && typeof event.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(event.id))
        session = event.id;
      // Observe Pi's native hooks without retaining reasoning or resetting on heartbeats.
      if (event.type === "agent_end" || event.type === "agent_settled") completed = true;
      if (!completed && event.type === "message_update") {
        const part = event.assistantMessageEvent;
        if ((part?.type === "thinking_delta" || part?.type === "text_delta") &&
            typeof part.delta === "string" && part.delta.length > 0) {
          updates++;
          lastProgress = performance.now();
          progress?.();
        }
      }
      return event.type !== "message_update";
    } catch {
      malformed = true;
      throw new Error("Invalid Pi event");
    }
  }
  function failed(code: number, metadata: Record<string, unknown> = {}) {
    const reason = code === 124 ? "timeout" : malformed ? "invalid_event" : queueFull && !updates ? "queue_full" : code === 0 ? "invalid_response" : "process_exit";
    return new ProposalFailure({ ...metadata, ok: false, applied: false, reason, exitCode: code, session, events, updates, retries, errors,
      ...(code === 124 ? { timeoutPhase: updates ? "during_generation" : "before_first_update" } : {}),
      idleMs: Math.round(performance.now() - lastProgress) },
      reason === "queue_full" ? "Local inference queue full. Wait for capacity. No changes applied." :
      code === 124 ? "Local Pi timed out. No changes applied." : "Local Pi failed. No changes applied.");
  }
  return { keepLine, failed };
}
