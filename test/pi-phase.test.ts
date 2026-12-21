import { piTrace } from "../src/proposal-json.js";
import { expect, it, vi } from "vitest";
import { piPhase } from "../src/pi-phase.js";

it("keeps phase notices separate from results and clears timers on success and failure", async () => {
  vi.useFakeTimers();
  try {
    const lines: string[] = [];
    const output = { private: "source" };
    const report = (line: string) => { lines.push(line); };
    expect(await piPhase("selection", report, async () => {
      vi.advanceTimersByTime(60000);
      return output;
    })).toBe(output);
    await expect(piPhase("generation", report, async () => { throw Error("private"); })).rejects.toThrow("private");
    vi.advanceTimersByTime(120000);
    expect(lines.map(line => line.split(" (")[0])).toEqual(["Pi selection started", "Pi selection pending",
      "Pi selection completed", "Pi generation started", "Pi generation failed"]);
    expect(lines.join("")).not.toMatch(/source|private/);
  } finally { vi.useRealTimers(); }
});

it("reports observed update age and resets on queue retries", async () => {
  vi.useFakeTimers();
  try {
    const lines: string[] = [];
    await piPhase("generation", line => lines.push(line), async signal => {
      vi.advanceTimersByTime(60000);
      const trace = piTrace(undefined, signal);
      const delta = (type: string, value: string) => trace.keepLine(JSON.stringify({
        type: "message_update", assistantMessageEvent: { type, delta: value },
      }));
      delta("thinking_delta", "private");
      vi.advanceTimersByTime(60000);
      signal("queue");
      vi.advanceTimersByTime(60000);
      signal("attempt");
      vi.advanceTimersByTime(60000);
    });
    expect(lines[1]).toContain("no model update observed");
    expect(lines.join("")).not.toContain("private");
    expect(lines[2]).toContain("last model update 60 s ago");
    expect(lines[3]).toContain("queue retry delay");
    expect(lines[4]).toContain("no model update observed");
  } finally { vi.useRealTimers(); }
});
