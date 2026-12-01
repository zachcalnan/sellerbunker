import {
  lastThreePrepBillingMonths,
  parsePrepBillingMoney,
  parsePrepBillingQty,
  prepBillingIncVat,
} from './prep-billing-sheet.service';

describe('prep billing sheet parse', () => {
  it('parses monthly bill and units', () => {
    expect(parsePrepBillingMoney('£186.13')).toBe(186.13);
    expect(parsePrepBillingMoney('-')).toBeNull();
    expect(parsePrepBillingQty('96')).toBe(96);
    expect(prepBillingIncVat(186.13)).toBe(223.36);
  });

  it('returns the current month and the two before it', () => {
    const months = lastThreePrepBillingMonths(new Date('2026-12-01T12:00:00Z'));
    expect(months.map((m) => m.name)).toEqual(['October', 'November', 'December']);
    expect(months.map((m) => m.year)).toEqual([2026, 2026, 2026]);
  });
});
