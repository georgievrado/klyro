import { piTrace } from "../src/proposal-json.js";
import { it, expect } from "vitest";
import { runProcess } from "../src/exec.js";

const keepLine = (line: string) => JSON.parse(line).type !== "message_update";

it("discards partial output when a descendant keeps the pipe open past the deadline", async () => {
  const script = `
    console.log('{}');
    // The fixture exits on its own even if process-group cleanup regresses.
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 3000)"], {
      stdio: ["ignore", "inherit", "ignore"]
    }).unref();
    process.exit(0);
  `;
  const result = await runProcess(process.execPath, ["-e", script], { keepLine, timeoutMs: 500 });
  expect(result).toMatchObject({ code: 124, stdout: "" });
});

it("keeps complete Pi events after more than 16 MiB of incremental progress", async () => {
  const script = `
    const line = JSON.stringify({ type: "message_update", text: "a".repeat(8192) });
    for (let i = 0; i < 2100; ++i) console.log(line);
    process.stdout.write('{"type":"message_end","text":"✓"}');
  `;
  const result = await runProcess(process.execPath, ["-e", script], { keepLine });
  expect(result).toEqual({ code: 0, stdout: '{"type":"message_end","text":"✓"}\n', stderr: "" });
});

it.each([
  "console.log('invalid json')",
  "console.log(JSON.stringify({type:'message_end',text:'a'.repeat(16*1024*1024)}))",
  "console.log('{}'); process.exitCode = 7",
])("discards partial or invalid output %#", async script => {
  const result = await runProcess(process.execPath, ["-e", script], { keepLine });
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
});

it("lets active Pi reasoning and text outlive the idle window", async () => {
  const script = `
    let n = 0;
    const id = setInterval(() => {
      const type = n++ < 6 ? "thinking_delta" : "text_delta";
      console.log(JSON.stringify({type:"message_update", assistantMessageEvent:{type, delta:"x"}}));
      if (n === 12) { clearInterval(id); console.log('{"type":"agent_end"}'); }
    }, 120);
  `;
  const result = await runProcess(process.execPath, ["-e", script],
    { keepLine: piTrace().keepLine, idleTimeout: true, timeoutMs: 600 });
  expect(result).toEqual({ code: 0, stdout: '{"type":"agent_end"}\n', stderr: "" });
});

it("times out stalled Pi streams despite empty updates and status events", async () => {
  const script = `
    console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_delta",delta:"x"}}));
    const id = setInterval(() => {
      console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:""}}));
      console.log('{"type":"turn_start"}');
    }, 80);
    setTimeout(() => clearInterval(id), 1600);
  `;
  const trace = piTrace();
  const result = await runProcess(process.execPath, ["-e", script],
    { keepLine: trace.keepLine, idleTimeout: true, timeoutMs: 600 });
  expect(result).toMatchObject({ code: 124, stdout: "" });
  expect(trace.failed(result.code).diagnostic.updates).toBe(1);
});
