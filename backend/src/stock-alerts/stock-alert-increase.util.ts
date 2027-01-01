/**
 * Increase-only stock alert decisions.
 * Alert when qty goes up vs the last saved count; remind once after N days if still open.
 */

export const STOCK_ALERT_REMINDER_DAYS = 7;
export const RESEARCHING_CLAIM_REMINDER_DAYS = 30;

export type StockAlertCursorLike = {
  lastQty: number;
  lastAlertedQty: number;
  firstOpenAt: Date | string | null;
  lastAlertAt?: Date | string | null;
  reminder7SentAt: Date | string | null;
  reminder30SentAt?: Date | string | null;
  resolvedAt: Date | string | null;
};

export type StockAlertDecision = {
  alertIncrease: boolean;
  increaseBy: number;
  remind7: boolean;
  remind30: boolean;
  resolve: boolean;
  nextLastQty: number;
  nextLastAlertedQty: number;
  nextFirstOpenAt: Date | null;
};

function asDate(v: Date | string | null | undefined): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function daysBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000);
}

/**
 * Compare the latest count with the stored cursor.
 * First observation of a positive count alerts (increase from 0).
 * Same or lower count does not re-alert.
 */
export function decideStockAlertIncrease(args: {
  currentQty: number;
  previous: StockAlertCursorLike | null;
  now?: Date;
  reminderDays?: number;
  followUpDays?: number | null;
  /** Hold the first alert until the problem has been open this many days (lost/damaged: 45). */
  notifyAfterDays?: number | null;
}): StockAlertDecision {
  const now = args.now ?? new Date();
  const currentQty = Math.max(0, Math.floor(Number(args.currentQty) || 0));
  const reminderDays = args.reminderDays ?? STOCK_ALERT_REMINDER_DAYS;
  const followUpDays = args.followUpDays ?? null;
  const notifyAfterDays = args.notifyAfterDays ?? null;
  const prev = args.previous;
  const prevQty = prev ? Math.max(0, Math.floor(Number(prev.lastQty) || 0)) : 0;
  const prevAlerted = prev ? Math.max(0, Math.floor(Number(prev.lastAlertedQty) || 0)) : 0;

  if (currentQty <= 0) {
    return {
      alertIncrease: false,
      increaseBy: 0,
      remind7: false,
      remind30: false,
      resolve: prevQty > 0 || (prev != null && prev.resolvedAt == null && prevAlerted > 0),
      nextLastQty: 0,
      nextLastAlertedQty: 0,
      nextFirstOpenAt: null,
    };
  }

  const increaseBy = Math.max(0, currentQty - prevQty);
  const firstOpenAt =
    prev && prevQty > 0 && asDate(prev.firstOpenAt)
      ? asDate(prev.firstOpenAt)
      : now;

  const openForDays = firstOpenAt ? daysBetween(firstOpenAt, now) : 0;
  const waitingToNotify =
    notifyAfterDays != null && openForDays < notifyAfterDays;
  const firstDelayedAlert =
    notifyAfterDays != null &&
    !waitingToNotify &&
    prevAlerted <= 0 &&
    currentQty > 0;
  const alertIncrease = !waitingToNotify && (increaseBy > 0 || firstDelayedAlert);
  const reminderAnchor = asDate(prev?.lastAlertAt) ?? firstOpenAt;
  const remindedForDays = reminderAnchor ? daysBetween(reminderAnchor, now) : 0;
  const remind7 =
    !alertIncrease &&
    !waitingToNotify &&
    prevAlerted > 0 &&
    currentQty > 0 &&
    remindedForDays >= reminderDays &&
    !asDate(prev?.reminder7SentAt);
  const remind30 =
    followUpDays != null &&
    !alertIncrease &&
    !waitingToNotify &&
    currentQty > 0 &&
    openForDays >= followUpDays &&
    !asDate(prev?.reminder30SentAt);

  return {
    alertIncrease,
    increaseBy,
    remind7,
    remind30,
    resolve: false,
    nextLastQty: currentQty,
    nextLastAlertedQty: alertIncrease ? currentQty : prevAlerted,
    nextFirstOpenAt: firstOpenAt,
  };
}
