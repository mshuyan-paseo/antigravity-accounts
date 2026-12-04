/** Stop waiting without cancelling the owner of a shared promise. */
export async function awaitWithAbort<T>(task: Promise<T>, signal: AbortSignal | undefined, error: Error): Promise<T> {
  if (!signal) return task;
  if (signal.aborted) {
    void task.catch(() => undefined);
    throw error;
  }
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(error);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([task, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
