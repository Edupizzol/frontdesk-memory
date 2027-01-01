import { setTimeout as delay } from "node:timers/promises";
import { modelErrorHttpStatus } from "@future-agi/omega-core";

// Gemini's free tier allows a few requests per minute. Omega takes its "You exceeded your current quota" as
// final and never retries it, although the same answer says how many seconds to wait.

// Covers one full minute. A customer should not wait for a second one.
const MAX_WAIT_MS = 65_000;

/**
 * A fetch that waits out Gemini's limit per minute, for as long as Gemini asks. It gives the refusal back when
 * that would take too long, or when the limit per day is spent. Only the refused request is sent again, so no
 * tool runs twice.
 */
export function createPatientFetch(wait: (ms: number, signal?: AbortSignal) => Promise<unknown> = pause): typeof fetch {
  return async (input, init) => {
    let waited = 0;
    for (;;) {
      const response = await fetch(input, init);
      if (response.status !== 429) return response;
      const ms = waitAsked(await response.clone().text());
      if (ms === undefined || waited + ms > MAX_WAIT_MS) return response;
      waited += ms;
      await wait(ms, init?.signal ?? undefined);
    }
  };
}

/** What to tell the customer when the model refused because of a limit. Undefined for any other error. */
export function limitMessage(error: unknown): string | undefined {
  if (modelErrorHttpStatus(error) !== 429) return undefined;
  return isPerDay((error as Error).message)
    ? "The front desk has answered all it can for today. Please try again tomorrow."
    : "The front desk is very busy right now. Please try again in a minute.";
}

const pause = (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal });

const isPerDay = (answer: string) => /"quotaId":\s*"[^"]*PerDay/.test(answer);

/** Milliseconds to wait, or undefined when waiting would not help or the answer does not say. */
function waitAsked(answer: string): number | undefined {
  const seconds = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(answer)?.[1];
  if (seconds === undefined || isPerDay(answer)) return undefined;
  // The extra second covers rounding, and its random part keeps waiting requests from all returning at once.
  return Math.ceil(Number(seconds) * 1000) + 1000 + Math.floor(Math.random() * 1000);
}
