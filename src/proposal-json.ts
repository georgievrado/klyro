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
