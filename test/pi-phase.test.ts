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
