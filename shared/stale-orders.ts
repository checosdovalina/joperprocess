// Orders that stay open without any recorded activity for this many days are
// flagged in the orders report and listed in the daily admin summary email.
export const STALE_ORDER_DAYS = 30;

// Statuses that no longer need follow-up, so they are never reported as stale.
const FINISHED_ORDER_STATUSES = new Set(["shipped", "delivered", "closed", "cancelled"]);
const FINISHED_RELEASE_STATUSES = new Set(["rejected", "closed"]);

const DAY_MS = 24 * 60 * 60 * 1000;

type DateInput = Date | string | null | undefined;

function toTime(value: DateInput): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/** Latest of the given activity timestamps (order update, releases, shipments). */
export function latestMovement(...dates: DateInput[]): Date | null {
  let latest: number | null = null;
  for (const date of dates) {
    const time = toTime(date);
    if (time !== null && (latest === null || time > latest)) latest = time;
  }
  return latest === null ? null : new Date(latest);
}

/** Whole days elapsed since the last movement; never negative. */
export function daysWithoutMovement(lastMovementAt: DateInput, now: Date = new Date()): number | null {
  const time = toTime(lastMovementAt);
  if (time === null) return null;
  return Math.max(0, Math.floor((now.getTime() - time) / DAY_MS));
}

export function isOpenOrder(status: string, releaseStatus?: string | null): boolean {
  return !FINISHED_ORDER_STATUSES.has(status) && !FINISHED_RELEASE_STATUSES.has(releaseStatus ?? "");
}

export function isStaleOrder(
  order: { status: string; releaseStatus?: string | null; daysWithoutMovement: number | null },
  thresholdDays: number = STALE_ORDER_DAYS,
): boolean {
  return isOpenOrder(order.status, order.releaseStatus)
    && order.daysWithoutMovement !== null
    && order.daysWithoutMovement >= thresholdDays;
}
