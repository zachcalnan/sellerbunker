/** Hide the unfulfillable banner for a week after a case is opened, unless the qty grows. */
export const UNFULFILLABLE_BANNER_SNOOZE_DAYS = 7;

export function unfulfillableBannerSnoozeUntil(now: Date = new Date()): Date {
  return new Date(now.getTime() + UNFULFILLABLE_BANNER_SNOOZE_DAYS * 24 * 60 * 60 * 1000);
}

export function unfulfillableBannerHidden(args: {
  currentQty: number;
  snoozedUntil: Date | string | null | undefined;
  snoozedQty: number | null | undefined;
  now?: Date;
}): boolean {
  const currentQty = Math.max(0, Math.floor(Number(args.currentQty) || 0));
  if (currentQty <= 0) return true;
  if (args.snoozedUntil == null) return false;
  const until =
    args.snoozedUntil instanceof Date ? args.snoozedUntil : new Date(args.snoozedUntil);
  if (Number.isNaN(until.getTime())) return false;
  const now = args.now ?? new Date();
  if (until.getTime() <= now.getTime()) return false;
  const snoozedQty = Math.max(0, Math.floor(Number(args.snoozedQty) || 0));
  return currentQty <= snoozedQty;
}
