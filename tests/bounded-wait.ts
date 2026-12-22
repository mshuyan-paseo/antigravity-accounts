/**
 * Dispatch 137-A S2 (audit-136-z1 §3.1): bounded polling wait for test fixtures.
 *
 * Root cause: quota-review-rework.test.ts waited for the first backend call with
 * an UNBOUNDED setInterval — when the condition never became true the test was
 * aborted by its own timeout but the interval kept running, leaving a residual
 * handle that kept the node --test worker alive after all tests finished (the
 * 19-minute hang enabler). This helper always clears the interval on success
 * AND on its own bounded timeout, so an aborted wait can never leak a handle.
 */

/** Resolve once `cond` is true; reject after `timeoutMs` (interval always cleared). */
export async function waitForCondition(
  cond: () => boolean,
  timeoutMs = 5_000,
  stepMs = 5,
): Promise<void> {
  const startedAt = Date.now();
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (cond()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`waitForCondition: condition not met within ${timeoutMs}ms`));
      }
    }, stepMs);
  });
}