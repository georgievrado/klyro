import { expect, it } from "vitest";
import { piTrace, proposalJSON } from "../src/proposal-json.js";

it("accepts exactly one JSON value, optionally in a complete JSON code fence", () => {
  expect(proposalJSON('```json\r\n{"edits":[]}\r\n```')).toEqual({ edits: [] });
  for (const bad of ['{}{}', '{} commentary', '```json\n{}\n```\nextra', '{"edits":', 'private source'])
    expect(() => proposalJSON(bad)).toThrow(/^Invalid edit proposal\.$/);
});

it("retains safe progress on timeout and distinguishes malformed events", () => {
  const trace = piTrace();
  expect(trace.keepLine('{"type":"session","id":"abc-123"}')).toBe(true);
  expect(trace.keepLine('{"type":"message_update","text":"private"}')).toBe(false);
  expect(trace.failed(124).diagnostic).toMatchObject({ exitCode: 124, reason: "timeout", events: 2, session: "abc-123" });
  expect(() => trace.keepLine("private")).toThrow("Invalid Pi event");
  expect(trace.failed(1).diagnostic.reason).toBe("invalid_event");
  expect(JSON.stringify(trace.failed(1))).not.toContain("private");
});

it("identifies malformed block boundaries without echoing source", async () => {
  const {editProposal} = await import("../src/edit-proposal.js");
  const prefix = "<<<<<<< SEARCH private.ts\nsecret\n";
  const valid = prefix+"=======\nchanged\n>>>>>>> REPLACE\n";
  for (const [bad,detail] of [[prefix,"missing_separator"],[prefix+"=======\nchanged","missing_terminator"],
    ["comment","expected_search_header"],[prefix+"=======\nsecret\n>>>>>>> REPLACE","unchanged_replacement"]]) {
    expect(() => editProposal(valid+bad)).toThrow(expect.objectContaining({
      diagnostic: {reason:"invalid_block",block:2,detail}
    }));
  }
});

it("distinguishes no model updates from a stalled generation", () => {
  const trace = piTrace();
  trace.keepLine('{"type":"turn_start"}');
  expect(trace.failed(124).diagnostic.timeoutPhase).toBe("before_first_update");
  trace.keepLine('{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"x"}}');
  expect(trace.failed(124).diagnostic.timeoutPhase).toBe("during_generation");
});

it("rejects new explicit ellipsis stubs in either format without echoing source", async () => {
  const { editProposal } = await import("../src/edit-proposal.js");
  const block = (before: string, after: string) =>
    "<<<<<<< SEARCH private.go\n" + before + "\n=======\n" + after + "\n>>>>>>> REPLACE\n";
  const stub = "    if !tx.QueryRowExists... // placeholder";
  const valid = { file: "private.go", before: "a", after: "b" };
  for (const reply of [
    block("a", "b") + block("c", stub),
    JSON.stringify({ edits: [valid, { ...valid, before: "c", after: stub }] }),
  ]) {
    expect(() => editProposal(reply)).toThrow(expect.objectContaining({
      diagnostic: { reason: "placeholder_edit", block: 2 },
    }));
  }
  for (const after of [
    'const example = "if !tx.QueryRowExists... // placeholder"',
    "call(args...) // placeholder", "selectPlaceholder()", "// example... // placeholder",
    "if !tx.QueryRowExists() {", "value := 1 // placeholder",
  ]) expect(() => editProposal(block("before", after))).not.toThrow();
  expect(() => editProposal(block(stub + "\na", stub + "\nb"))).not.toThrow();
  expect(() => editProposal(block(stub, "done()"))).not.toThrow();
  expect(() => editProposal(block(stub, stub + "\n" + stub))).toThrow();
  expect(editProposal('{"read":"file.go","line":2}')).toEqual({ read: "file.go", line: 2 });
});
