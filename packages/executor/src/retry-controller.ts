import type { StepRetryPolicy } from "@launchflow/core";

/**
 * Calculates backoff delay for an attempt (1-based: attempt 1 failed, calculating delay before attempt 2).
 */
export function calculateBackoffDelayMs(
  policy: StepRetryPolicy,
  attempt: number
): number {
  if (policy.maxAttempts <= 1 || policy.backoffStrategy === "none") {
    return 0;
  }
  if (policy.backoffStrategy === "fixed") {
    return Math.min(policy.maxDelayMs, policy.initialDelayMs);
  }
  if (policy.backoffStrategy === "exponential") {
    // attempt 1 failed -> 2^(1 - 1) = 1 * initial
    // attempt 2 failed -> 2^(2 - 1) = 2 * initial
    const factor = Math.pow(2, Math.max(0, attempt - 1));
    return Math.min(policy.maxDelayMs, policy.initialDelayMs * factor);
  }
  return 0;
}

/**
 * Cancellable sleep timer that aborts immediately if the signal fires.
 */
export async function cancellableSleep(
  delayMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (delayMs <= 0) {
    return !signal?.aborted;
  }
  if (signal?.aborted) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let timerId: NodeJS.Timeout | null = null;

    const onAbort = () => {
      if (timerId) clearTimeout(timerId);
      resolve(false);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timerId = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
  });
}

