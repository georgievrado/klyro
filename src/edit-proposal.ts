import { proposalJSON, ProposalFailure } from "./proposal-json.js";

export const editFormat = [
  "Output only literal SEARCH/REPLACE blocks. Repeat the block for each change. No JSON, escapes, fences or commentary.",
  "Copy a unique exact span from the target with original indentation. Use actual newlines and tabs. Keep blocks disjoint.",
  "<<<<<<< SEARCH relative/path",
  "exact old source",
  "=======",
  "new source",
  ">>>>>>> REPLACE",
].join("\n");

// Delimiters frame the payload. Never infer a missing terminator or repair code.
export function editProposal(reply: string): unknown {
  const body = reply.trim();
  if (!body.startsWith("<<<<<<<")) return proposalJSON(reply);
  const lines = body.split(/\r?\n/);
  const edits = [];
  let i = 0;
  function invalid(): never {
    throw new ProposalFailure({ reason: "invalid_block" });
  }
  function section(marker: string) {
    const start = i;
    while (i < lines.length && lines[i] !== marker) {
      if (/^(?:<<<<<<<|=======|>>>>>>>)/.test(lines[i]!)) invalid();
      i++;
    }
    if (i === lines.length) invalid();
    return lines.slice(start, i++).join("\n");
  }
  while (i < lines.length) {
    const file = /^<<<<<<< SEARCH (\S+)$/.exec(lines[i++]!)?.[1];
    if (!file || edits.length >= 32) invalid();
    const before = section("=======");
    const after = section(">>>>>>> REPLACE");
    if (!before.trim() || before === after) invalid();
    edits.push({ file, before, after });
    while (lines[i] === "") i++;
  }
  return { edits };
}
