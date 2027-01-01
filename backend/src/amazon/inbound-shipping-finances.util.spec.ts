import {
  inboundShippingSpendFromSigned,
  isInboundTransportFeeLabel,
  lastThreeCalendarMonths,
  sumInboundShippingFromFinancialEventsBucket,
  sumInboundShippingFromServiceFeeEvent,
} from './inbound-shipping-finances.util';

function readAmt(block: unknown): number {
  if (!block || typeof block !== 'object') return 0;
  const b = block as Record<string, unknown>;
  const n = Number(b.CurrencyAmount ?? b.currencyAmount ?? 0);
  return Number.isFinite(n) ? n : 0;
}

describe('inbound-shipping-finances.util', () => {
  it('recognises partnered-carrier fee types', () => {
    expect(isInboundTransportFeeLabel('FBAInboundTransportationFee')).toBe(true);
    expect(isInboundTransportFeeLabel('FBAInboundTransportationProgramFee')).toBe(
      true,
    );
    expect(isInboundTransportFeeLabel('FBAPostInboundTransportation')).toBe(true);
    expect(isInboundTransportFeeLabel('Subscription')).toBe(false);
    expect(isInboundTransportFeeLabel('FBAStorageFee')).toBe(false);
  });

  it('sums FeeList amounts for inbound transport', () => {
    const { signed, byFeeType } = sumInboundShippingFromServiceFeeEvent(
      {
        FeeReason: 'FBAInboundTransportationFee',
        FeeList: [
          {
            FeeType: 'FBAInboundTransportationFee',
            FeeAmount: { CurrencyCode: 'GBP', CurrencyAmount: -42.5 },
          },
          {
            FeeType: 'FBAInboundTransportationProgramFee',
            FeeAmount: { CurrencyCode: 'GBP', CurrencyAmount: -3.1 },
          },
        ],
      },
      readAmt,
    );
    expect(signed).toBeCloseTo(-45.6, 2);
    expect(byFeeType.FBAInboundTransportationFee).toBeCloseTo(-42.5, 2);
    expect(byFeeType.FBAInboundTransportationProgramFee).toBeCloseTo(-3.1, 2);
  });

  it('ignores non-inbound FeeList rows', () => {
    const { signed } = sumInboundShippingFromServiceFeeEvent(
      {
        FeeList: [
          {
            FeeType: 'Subscription',
            FeeAmount: { CurrencyCode: 'GBP', CurrencyAmount: -39 },
          },
        ],
      },
      readAmt,
    );
    expect(signed).toBe(0);
  });

  it('aggregates from FinancialEvents bucket', () => {
    const bucket = sumInboundShippingFromFinancialEventsBucket(
      {
        ServiceFeeEventList: [
          {
            FeeList: [
              {
                FeeType: 'FBAInboundTransportationFee',
                FeeAmount: { CurrencyAmount: -10 },
              },
            ],
          },
          {
            FeeList: [
              {
                FeeType: 'FBAInboundTransportationFee',
                FeeAmount: { CurrencyAmount: -5.5 },
              },
            ],
          },
        ],
      },
      readAmt,
    );
    expect(bucket.signedTotal).toBeCloseTo(-15.5, 2);
    expect(bucket.eventCount).toBe(2);
    expect(inboundShippingSpendFromSigned(bucket.signedTotal)).toBeCloseTo(15.5, 2);
  });

  it('returns last three calendar months oldest-first', () => {
    const months = lastThreeCalendarMonths(new Date('2026-12-02T12:00:00Z'));
    expect(months.map((m) => m.name)).toEqual([
      'October',
      'November',
      'December',
    ]);
    expect(months[0].startIso.startsWith('2026-10-01')).toBe(true);
    expect(months[2].endIso < '2026-12-02T12:00:00.000Z').toBe(true);
  });

  it('does not ask Finances for a posted-before time in the future', () => {
    const now = new Date('2027-01-01T15:00:00.000Z');
    const months = lastThreeCalendarMonths(now);
    expect(months.map((m) => m.name)).toEqual([
      'November',
      'December',
      'January',
    ]);
    expect(months[1].endIso.startsWith('2026-12-31')).toBe(true);
    expect(months[2].endIso <= '2027-01-01T14:57:00.000Z').toBe(true);
  });
});
