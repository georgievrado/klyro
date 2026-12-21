import { expect, it } from "vitest";
import { validatedEdits } from "../src/runtimes/local-pi/edits.js";

const files = new Map([["a", "abcdef"], ["b", "abc\t\r\n"], ["c", "aaa"]]);
const edit = { file: "a", before: "abc", after: "def" };
const reply = (...edits: unknown[]) => JSON.stringify({ edits });

it("preserves complete Unicode characters and refuses partial matches", () => {
  const sources = new Map([["a", "😀"]]);
  const whole = { ...edit, before: "😀", after: "🙂" };
  expect(validatedEdits(sources, reply(whole))).toEqual([whole]);
  expect(() => validatedEdits(sources, reply({ ...whole, before: "\ud83d" }))).toThrow("Invalid edit proposal");
});

it("checks adjacent edits against the original and preserves proposal order", () => {
  const edits = [edit, { ...edit, before: "def", after: "" },
    { ...edit, file: "b", before: "abc\t\r\n", after: "\tnew\n" }];
  expect(validatedEdits(files, reply(...edits))).toEqual(edits);
  expect(files.get("a")).toBe("abcdef");
});

it("accepts 32 edits and rejects 33", () => {
  const edits = Array.from({ length: 33 }, (_, i) => ({ ...edit, file: String(i) }));
  const sources = new Map(edits.map(e => [e.file, e.before]));
  expect(validatedEdits(sources, reply(...edits.slice(1)))).toHaveLength(32);
  expect(() => validatedEdits(sources, reply(...edits))).toThrow(/^Invalid edit proposal\.$/);
});

it.each([
  "private malformed input", "null", JSON.stringify([edit]), reply(), reply(null),
  JSON.stringify({ edits: [edit], extra: true }), reply({ ...edit, extra: true }),
  reply({ ...edit, after: 1 }), reply({ ...edit, file: "./a" }),
  reply({ ...edit, before: "" }), reply({ ...edit, before: "private missing text" }),
  reply({ ...edit, file: "c", before: "aa" }), reply({ ...edit, after: "abc" }),
  reply(edit, edit), reply(edit, { ...edit, before: "cde" }),
  reply({ ...edit, before: "bc" }, edit), reply(edit, { ...edit, before: "defdef" }),
  ...["\0", "\b", "\v", "\f", "\x1b", "\x7f", "\x85", "\ud83d", "\u202e"].map(after => reply({ ...edit, after })),
])("rejects invalid proposal %# without exposing input", input => {
  expect(() => validatedEdits(files, input)).toThrow(/^Invalid edit proposal\.$/);
});
