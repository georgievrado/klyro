export type PiSignal = (state: "attempt" | "queue" | "update") => void;

/** Report only fixed labels and elapsed time. A timer is never evidence of model activity. */
export async function piPhase<T>(phase: "selection" | "generation", report: ((line: string) => void) | undefined,
  run: (signal: PiSignal) => Promise<T>): Promise<T> {
  if (!report) return run(() => {});
  let last: number | undefined;
  let queued = false;
  const signal: PiSignal = state => {
    queued = state === "queue";
    last = state === "update" ? performance.now() : undefined;
  };
  const pending = () => queued ? "queue retry delay" : last === undefined ? "no model update observed"
    : "last model update " + Math.floor((performance.now() - last) / 1000) + " s ago";
  const start = performance.now();
  const emit = (state: string) => report("Pi " + phase + " " + state + " (" + Math.round(performance.now() - start) + " ms" + (state === "pending" ? ", " + pending() : "") + ")\n");
  emit("started");
  const timer = setInterval(() => emit("pending"), 60000);
  timer.unref();
  try {
    const result = await run(signal);
    emit("completed");
    return result;
  } catch (error) {
    emit("failed");
    throw error;
  } finally {
    clearInterval(timer);
  }
}
