import { expect, it } from "vitest";
import { piTrace, ProposalFailure, recoverCapacity } from "../src/proposal-json.js";
import { runProcess } from "../src/exec.js";

const event = (delta: string, type = "text_delta") => JSON.stringify({type:"message_update",assistantMessageEvent:{type,delta}});
const scope = {targets:["src/main.ts"],sources:new Map([["src/main.ts","old"]]),inspect:false};

it.each(["thinking_delta","text_delta"])("detects repeated %s across chunk boundaries without exposing it", type => {
  const trace = piTrace();
  const data = "private repeating string ".repeat(600);
  expect(() => {
    for(let i=0;i<data.length;i+=17) trace.keepLine(event(data.slice(i,i+17),type));
  }).toThrow();
  expect(trace.failed(1).diagnostic.reason).toBe("repetitive_output");
  expect(JSON.stringify(trace.failed(1))).not.toContain("private");
});

it("allows extended productive output, with independent channels", () => {
  const trace = piTrace();
  for(let i=0;i<2000;i++) trace.keepLine(event("reasoning step number "+i,"thinking_delta"));
  trace.keepLine(event("z".repeat(5000),"thinking_delta"));
  trace.keepLine(event("z".repeat(5000)));
  expect(trace.failed(124).diagnostic.reason).toBe("timeout");
});

it("accepts split delimiters and ignores thinking while constraining streamed edits", () => {
  const trace = piTrace(scope);
  trace.keepLine(event("not an edit\n","thinking_delta"));
  const text = "<<<<<<< SEARCH src/main.ts\r\nold\r\n=======\r\nnew\r\n>>>>>>> REPLACE\r\n";
  for(const char of text+text) trace.keepLine(event(char));
  expect(() => trace.keepLine(event("READ src/main.ts 1\n"))).toThrow();
  expect(trace.failed(1).diagnostic.reason).toBe("invalid_edit_stream");
});

it.each(["<<<<<<< SEARCH src/main.ts\nnew\n=======\n","<<<<<<< SEARCH other\n", "READ src/main.ts 1\n", "comment\n", "<<<<<<< SEARCH src/main.ts\n=======\n"])("rejects invalid prefixes before completion: %s", prefix => {
  expect(() => piTrace(scope).keepLine(event(prefix))).toThrow();
});

it("stops the subprocess and discards partial events on a repeated stream", async () => {
  const trace = piTrace();
  const script = 'console.log("{}");console.log('+JSON.stringify(event("loop".repeat(2200)))+');setTimeout(()=>{},5000)';
  const result = await runProcess(process.execPath,["-e",script],{keepLine:trace.keepLine,timeoutMs:2200});
  expect(result).toMatchObject({code:1,stdout:""});
  expect(trace.failed(result.code).diagnostic.reason).toBe("repetitive_output");
});

it("bounds capacity retries and refuses to retry other failures", async () => {
  let calls = 0;
  const delays: number[] = [];
  const wait = async (ms: number) => { delays.push(ms); return true; };
  const full = new ProposalFailure({reason:"queue_full"});
  await expect(recoverCapacity(async () => { calls++; throw full; },wait)).rejects.toBe(full);
  expect(calls).toBe(9);
  expect(delays).toHaveLength(8);
  expect(delays[0]).toBeGreaterThanOrEqual(15000);
  expect(delays[7]).toBeLessThan(305000);
  await expect(recoverCapacity(async () => {throw Error("broken");}, wait)).rejects.toThrow("broken");
  expect(delays).toHaveLength(8);
});

it.each([
  ["missing","search_not_found"], ["old","ambiguous_search"], ["","empty_search"],
])("reports the exact failing streamed block without its content: %s", (anchor,detail) => {
  const trace = piTrace({...scope,sources:new Map([["src/main.ts","private old old"]])});
  trace.keepLine(event("<<<<<<< SEARCH src/main.ts\nprivate\n=======\nupdated\n>>>>>>> REPLACE\n"));
  expect(() => trace.keepLine(event("<<<<<<< SEARCH src/main.ts\n"+anchor+"\n=======\n"))).toThrow();
  const result = trace.failed(1).diagnostic;
  expect(result).toMatchObject({reason:"invalid_edit_stream",block:2,detail});
  expect(JSON.stringify(result)).not.toMatch(/private|updated|main.ts/);
});

it("stops a mismatched SEARCH before waiting for a separator or the rest of the response", () => {
  const trace = piTrace({...scope, sources: new Map([["src/main.ts", "old\n".repeat(2000)]])});
  trace.keepLine(event("<<<<<<< SEARCH src/main.ts\npriv"));
  expect(() => trace.keepLine(event("ate\n"))).toThrow();
  expect(trace.failed(1).diagnostic).toMatchObject({reason:"invalid_edit_stream", block:1, detail:"search_not_found"});
  expect(JSON.stringify(trace.failed(1))).not.toContain("private");
});

it("allows repeated first lines to become unique and accepts a final anchor without a newline", () => {
  const trace = piTrace({...scope, sources: new Map([["src/main.ts", "same\nfirst\nsame\nlast"]])});
  for (const char of "<<<<<<< SEARCH src/main.ts\nsame\nlast\n=======\nsame\nchanged\n>>>>>>> REPLACE\n")
    trace.keepLine(event(char));
});

it("still diagnoses a missing separator after a matching anchor", () => {
  const trace = piTrace(scope);
  expect(() => trace.keepLine(event("<<<<<<< SEARCH src/main.ts\nold\n>>>>>>> REPLACE\n"))).toThrow();
  expect(trace.failed(1).diagnostic).toMatchObject({block:1, detail:"missing_separator"});
});

it("rejects a mismatched anchor even when each line occurs separately", () => {
  const trace = piTrace({...scope, sources: new Map([["src/main.ts","one\ntwo\nthree"]])});
  expect(() => trace.keepLine(event("<<<<<<< SEARCH src/main.ts\none\nthree\n"))).toThrow();
  expect(trace.failed(1).diagnostic).toMatchObject({block:1, detail:"search_not_found"});
});
