/**
 * Shared client-side HTTP 429 rate-limit guard.
 * When any `/api/*` request receives HTTP 429 (from the reverse proxy or server),
 * background pollers automatically pause during the Retry-After cooldown instead
 * of retrying into the limit and prolonging the block.
 */

let globalCooldownUntilMs = 0;
let backoffMs = 10_000;

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return backoffMs;
  const asSec = Number(headerVal);
  if (Number.isFinite(asSec) && asSec > 0) {
    return Math.min(90_000, Math.max(5_000, Math.round(asSec * 1000)));
  }
  const asDate = Date.parse(headerVal);
  if (Number.isFinite(asDate) && asDate > Date.now()) {
    return Math.min(90_000, Math.max(5_000, asDate - Date.now()));
  }
  return backoffMs;
}

export function isApiCoolingDown(): boolean {
  return Date.now() < globalCooldownUntilMs;
}

export function getApiCooldownRemainingSec(): number {
  return Math.max(0, Math.ceil((globalCooldownUntilMs - Date.now()) / 1000));
}

export function recordApi429(retryAfterHeader: string | null): void {
  const waitMs = parseRetryAfterMs(retryAfterHeader);
  globalCooldownUntilMs = Math.max(globalCooldownUntilMs, Date.now() + waitMs);
  backoffMs = Math.min(60_000, Math.round(backoffMs * 1.5));
}

export async function guardedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: { bypassCooldown?: boolean },
): Promise<Response | null> {
  if (!options?.bypassCooldown && isApiCoolingDown()) {
    return null;
  }
  const res = await fetch(input, init);
  if (res.status === 429) {
    recordApi429(res.headers.get('retry-after'));
    return res;
  }
  if (res.ok) {
    backoffMs = 10_000;
  }
  return res;
}
