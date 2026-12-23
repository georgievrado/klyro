/**
 * Runs `load` on the first call and gives every later call the same result.
 * A failure is not kept, so the next call loads again; neither is a result
 * `keep` refuses, which only the calls already waiting for it get.
 */
export function retryingOnce<T>(load: () => Promise<T>, keep: (result: T) => boolean = () => true): () => Promise<T> {
  let kept: Promise<T> | undefined;
  return () => {
    if (kept !== undefined) return kept;
    const loading: Promise<T> = load().then(
      (result) => {
        if (!keep(result)) kept = undefined;
        return result;
      },
      (error: unknown) => {
        kept = undefined;
        throw error;
      },
    );
    kept = loading;
    return loading;
  };
}
