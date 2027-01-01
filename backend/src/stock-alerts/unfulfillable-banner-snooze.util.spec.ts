import {
  unfulfillableBannerHidden,
  unfulfillableBannerSnoozeUntil,
} from './unfulfillable-banner-snooze.util';

const NOW = new Date('2027-01-01T18:00:00Z');

describe('unfulfillableBannerHidden', () => {
  it('hides the banner for a week after a case is opened', () => {
    expect(
      unfulfillableBannerHidden({
        currentQty: 10,
        snoozedUntil: unfulfillableBannerSnoozeUntil(NOW),
        snoozedQty: 10,
        now: NOW,
      }),
    ).toBe(true);
  });

  it('shows the banner again after the snooze if the unit is still unfulfillable', () => {
    expect(
      unfulfillableBannerHidden({
        currentQty: 10,
        snoozedUntil: '2027-01-01T18:00:00Z',
        snoozedQty: 10,
        now: new Date('2027-01-08T18:00:00Z'),
      }),
    ).toBe(false);
  });

  it('shows the banner during the snooze if more units become unfulfillable', () => {
    expect(
      unfulfillableBannerHidden({
        currentQty: 12,
        snoozedUntil: unfulfillableBannerSnoozeUntil(NOW),
        snoozedQty: 10,
        now: NOW,
      }),
    ).toBe(false);
  });

  it('keeps the banner away once the unfulfillable qty is gone', () => {
    expect(
      unfulfillableBannerHidden({
        currentQty: 0,
        snoozedUntil: null,
        snoozedQty: 0,
        now: NOW,
      }),
    ).toBe(true);
  });
});
