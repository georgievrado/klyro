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
