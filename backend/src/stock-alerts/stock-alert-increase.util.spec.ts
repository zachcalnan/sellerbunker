import {
  decideStockAlertIncrease,
  RESEARCHING_CLAIM_REMINDER_DAYS,
} from './stock-alert-increase.util';

describe('decideStockAlertIncrease', () => {
  const t0 = new Date('2026-12-01T00:00:00Z');

  it('alerts on the first positive count and on later increases only', () => {
    const first = decideStockAlertIncrease({
      currentQty: 2,
      previous: null,
      now: t0,
    });
    expect(first.alertIncrease).toBe(true);
    expect(first.increaseBy).toBe(2);

    const same = decideStockAlertIncrease({
      currentQty: 2,
      previous: {
        lastQty: 2,
        lastAlertedQty: 2,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-02T00:00:00Z'),
    });
    expect(same.alertIncrease).toBe(false);
    expect(same.remind7).toBe(false);

    const up = decideStockAlertIncrease({
      currentQty: 5,
      previous: {
        lastQty: 2,
        lastAlertedQty: 2,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-02T00:00:00Z'),
    });
    expect(up.alertIncrease).toBe(true);
    expect(up.increaseBy).toBe(3);
  });

  it('does not re-alert when the count falls but stays above zero', () => {
    const down = decideStockAlertIncrease({
      currentQty: 1,
      previous: {
        lastQty: 4,
        lastAlertedQty: 4,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-03T00:00:00Z'),
    });
    expect(down.alertIncrease).toBe(false);
    expect(down.resolve).toBe(false);
    expect(down.nextLastQty).toBe(1);
  });

  it('sends one 7-day reminder if still unresolved, then stays quiet', () => {
    const due = decideStockAlertIncrease({
      currentQty: 3,
      previous: {
        lastQty: 3,
        lastAlertedQty: 3,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-08T00:00:00Z'),
    });
    expect(due.alertIncrease).toBe(false);
    expect(due.remind7).toBe(true);

    const already = decideStockAlertIncrease({
      currentQty: 3,
      previous: {
        lastQty: 3,
        lastAlertedQty: 3,
        firstOpenAt: t0,
        reminder7SentAt: new Date('2026-12-08T00:00:00Z'),
        resolvedAt: null,
      },
      now: new Date('2026-12-10T00:00:00Z'),
    });
    expect(already.remind7).toBe(false);
  });

  it('sends a 30-day researching follow-up once', () => {
    const due = decideStockAlertIncrease({
      currentQty: 1,
      previous: {
        lastQty: 1,
        lastAlertedQty: 1,
        firstOpenAt: t0,
        reminder7SentAt: new Date('2026-12-08T00:00:00Z'),
        reminder30SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-31T00:00:00Z'),
      followUpDays: RESEARCHING_CLAIM_REMINDER_DAYS,
    });
    expect(due.remind30).toBe(true);
  });

  it('holds a lost/damaged alert until 45 days, then alerts once', () => {
    const waiting = decideStockAlertIncrease({
      currentQty: 2,
      previous: {
        lastQty: 2,
        lastAlertedQty: 0,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-20T00:00:00Z'),
      notifyAfterDays: 45,
    });
    expect(waiting.alertIncrease).toBe(false);

    const due = decideStockAlertIncrease({
      currentQty: 2,
      previous: {
        lastQty: 2,
        lastAlertedQty: 0,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2027-01-15T00:00:00Z'),
      notifyAfterDays: 45,
    });
    expect(due.alertIncrease).toBe(true);
  });

  it('resolves when the count returns to zero', () => {
    const gone = decideStockAlertIncrease({
      currentQty: 0,
      previous: {
        lastQty: 2,
        lastAlertedQty: 2,
        firstOpenAt: t0,
        reminder7SentAt: null,
        resolvedAt: null,
      },
      now: new Date('2026-12-04T00:00:00Z'),
    });
    expect(gone.resolve).toBe(true);
    expect(gone.alertIncrease).toBe(false);
  });
});
