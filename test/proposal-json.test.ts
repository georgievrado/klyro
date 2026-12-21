import { expect, it } from "vitest";
import { proposalJSON } from "../src/proposal-json.js";

it("accepts exactly one JSON value, optionally in a complete JSON code fence", () => {
  expect(proposalJSON('```json\r\n{"edits":[]}\r\n```')).toEqual({ edits: [] });
  for (const bad of ['{}{}', '{} commentary', '```json\n{}\n```\nextra', '{"edits":', 'private source'])
    expect(() => proposalJSON(bad)).toThrow(/^Invalid edit proposal\.$/);
});
