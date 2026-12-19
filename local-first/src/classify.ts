import type { ErrorClass, FailureInfo } from "./types.ts";

/** Read the failure shape off a thrown value. Only an error flagged `network` is a transport failure. */
export function failureInfo(err: unknown): FailureInfo {
  if (err && typeof err === "object") {
    const e = err as { status?: unknown; network?: unknown };
    if (e.network === true) return { network: true };
    if (typeof e.status === "number" && e.status > 0) return { status: e.status };
  }
  return { status: 422 };
}

/**
 * transient: network, timeout, 5xx, 408, 429 -> retry the SAME client id with backoff.
 * auth: 401/403 -> pause the queue until the owner signs in again.
 * switched-off: 404 -> the feature is switched off on the site, pause.
 * permanent: any other 4xx -> needs attention, never auto-retried.
 */
export function classifyFailure(info: FailureInfo): ErrorClass {
  const status = info.status ?? 0;
  if (info.network || status === 0) return "transient";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "switched-off";
  if (status === 408 || status === 429 || status >= 500) return "transient";
  return "permanent";
}

const BASE_MS = 5_000;
const CAP_MS = 5 * 60_000;

/** Exponential backoff with +-20% jitter; `attempts` counts tries made so far. */
export function backoffMs(attempts: number, rand: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempts));
  const raw = Math.min(CAP_MS, BASE_MS * 2 ** (n - 1));
  return Math.round(Math.min(CAP_MS, raw * (0.8 + 0.4 * rand())));
}
