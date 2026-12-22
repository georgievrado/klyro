import { proposalJSON, ProposalFailure } from "./proposal-json.js";

// Match only explicit unfinished expressions, never an ordinary placeholder comment.
const unfinished = /^\s*(?:(?:if|return|while)\s+)?!?[\w$]+(?:\.[\w$]+)*\.\.\.[ \t]+\/\/[ \t]*placeholder\s*$/i;

function assertNoUnfinishedEdits(edits: unknown): void {
  if (!Array.isArray(edits)) return;
  for (const [index, edit] of edits.entries()) {
    if (typeof edit?.before !== "string" || typeof edit.after !== "string") continue;
    const existing = new Map<string, number>();
    for (const line of edit.before.split(/\r?\n/)) {
      if (unfinished.test(line)) existing.set(line.trim(), (existing.get(line.trim()) ?? 0) + 1);
    }
    for (const line of edit.after.split(/\r?\n/)) {
      if (!unfinished.test(line)) continue;
      const count = existing.get(line.trim()) ?? 0;
      if (!count) throw new ProposalFailure({ reason: "placeholder_edit", block: index + 1 },
        "Replace the unfinished placeholder with complete code.");
      existing.set(line.trim(), count - 1);
    }
  }
}

export const editFormat = (paths: readonly string[]) => [
  "Output only literal SEARCH/REPLACE blocks. Repeat the entire block including its path for each change. Omit unchanged blocks. Every marker must be on its own line. No JSON, escapes, fences or commentary.",
  "Copy the shortest unique exact span with original indentation. For insertions use one unique nearby line when possible and repeat it in REPLACE. Put ======= on its own line immediately after SEARCH text, before writing any new code. Use actual newlines and tabs. Keep blocks disjoint. Supply complete code without placeholder implementations.",
  "Allowed headers: " + paths.map(path => "<<<<<<< SEARCH " + path).join(" or "),
  "<<<<<<< SEARCH " + paths[0],
  "exact old source",
  "=======",
  "new source",
  ">>>>>>> REPLACE",
].join("\n");

// Delimiters frame the payload. Never infer a missing terminator or repair code.
export function editProposal(reply: string): unknown {
  const body = reply.trim();
  if (!body.startsWith("<<<<<<<")) {
    const result = proposalJSON(reply);
    if (result && typeof result === "object" && "edits" in result) assertNoUnfinishedEdits(result.edits);
    return result;
  }
  const lines = body.split(/\r?\n/);
  const edits = [];
  let i = 0;
  function invalid(detail: string): never {
    throw new ProposalFailure({ reason: "invalid_block", block: edits.length + 1, detail });
  }
  function section(marker: string) {
    const start = i;
    const missing = marker === "=======" ? "missing_separator" : "missing_terminator";
    while (i < lines.length && lines[i] !== marker) {
      if (/^(?:<<<<<<<|=======|>>>>>>>)/.test(lines[i]!)) invalid(missing);
      i++;
    }
    if (i === lines.length) invalid(missing);
    return lines.slice(start, i++).join("\n");
  }
  while (i < lines.length) {
    const file = /^<<<<<<< SEARCH (\S+)$/.exec(lines[i++]!)?.[1];
    if (!file) invalid("expected_search_header");
    if (edits.length >= 32) invalid("too_many_blocks");
    const before = section("=======");
    const after = section(">>>>>>> REPLACE");
    if (!before.trim()) invalid("empty_search");
    if (before === after) invalid("unchanged_replacement");
    edits.push({ file, before, after });
    while (lines[i] === "") i++;
  }
  assertNoUnfinishedEdits(edits);
  return { edits };
}
