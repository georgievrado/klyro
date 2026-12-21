/** Report only fixed labels and elapsed time. A timer is never evidence of model activity. */
export async function piPhase<T>(phase: "selection" | "generation", report: ((line: string) => void) | undefined,
  run: () => Promise<T>): Promise<T> {
  if (!report) return run();
  const start = performance.now();
  const emit = (state: string) => report("Pi " + phase + " " + state + " (" + Math.round(performance.now() - start) + " ms)\n");
  emit("started");
  const timer = setInterval(() => emit("pending"), 60000);
  timer.unref();
  try {
    const result = await run();
    emit("completed");
    return result;
  } catch (error) {
    emit("failed");
    throw error;
  } finally {
    clearInterval(timer);
  }
}
