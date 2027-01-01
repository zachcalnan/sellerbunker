/**
 * Amazon Finances `ServiceFeeEventList` → FBA inbound / partnered-carrier transport spend.
 * Typical FeeTypes: FBAInboundTransportationFee, FBAInboundTransportationProgramFee,
 * FBAPostInboundTransportation, FBAInboundConvenience (UPS etc. when booked via Amazon).
 */

export type InboundShippingFeeBucket = {
  /** Signed Finances amount (charges are usually negative). */
  signedTotal: number;
  eventCount: number;
  byFeeType: Record<string, number>;
};

export type ReadFinancesCurrencyAmount = (block: unknown) => number;

/** True when a FeeType / FeeReason / FeeDescription is inbound transport / partnered carrier. */
export function isInboundTransportFeeLabel(raw: string): boolean {
  const d = String(raw ?? '')
    .toLowerCase()
    .replace(/[_\s-]+/g, '');
  if (!d) return false;
  if (
    d.includes('fbainboundtransport') ||
    d.includes('fbapostinboundtransport') ||
    d.includes('fbainboundconvenience') ||
    d.includes('inboundtransportation') ||
    d.includes('partneredcarrier')
  ) {
    return true;
  }
  if (
    d.includes('inbound') &&
    (d.includes('transport') ||
      d.includes('shipping') ||
      d.includes('carrier') ||
      d.includes('convenience'))
  ) {
    return true;
  }
  // Legacy P&L matcher (broader): inbound OR transport OR (shipping && fba)
  if (
    d.includes('inbound') ||
    d.includes('transport') ||
    (d.includes('shipping') && d.includes('fba'))
  ) {
    return true;
  }
  return false;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Sum inbound transport fees from one ServiceFeeEvent.
 * Prefers `FeeList[].FeeAmount` (canonical); falls back to top-level FeeAmount.
 */
export function sumInboundShippingFromServiceFeeEvent(
  ev: unknown,
  readAmount: ReadFinancesCurrencyAmount,
): { signed: number; byFeeType: Record<string, number> } {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
    return { signed: 0, byFeeType: {} };
  }
  const o = ev as Record<string, unknown>;
  const reason = String(o.FeeReason ?? o.feeReason ?? '').trim();
  const desc = String(
    o.FeeDescription ?? o.feeDescription ?? '',
  ).trim();
  const feeList = o.FeeList ?? o.feeList;
  const byFeeType: Record<string, number> = {};
  let signed = 0;

  if (Array.isArray(feeList) && feeList.length > 0) {
    for (const fee of feeList) {
      if (!fee || typeof fee !== 'object' || Array.isArray(fee)) continue;
      const f = fee as Record<string, unknown>;
      const feeType = String(f.FeeType ?? f.feeType ?? f.Type ?? '').trim();
      const label = feeType || reason || desc;
      if (!isInboundTransportFeeLabel(label)) continue;
      const amt = readAmount(f.FeeAmount ?? f.feeAmount ?? f.Amount ?? f.amount);
      if (amt === 0) continue;
      signed += amt;
      const key = feeType || label || 'InboundTransport';
      byFeeType[key] = round2((byFeeType[key] ?? 0) + amt);
    }
    return { signed: round2(signed), byFeeType };
  }

  const label = reason || desc;
  if (!isInboundTransportFeeLabel(label)) {
    return { signed: 0, byFeeType: {} };
  }
  const amt = readAmount(
    o.FeeAmount ?? o.feeAmount ?? o.Amount ?? o.amount,
  );
  if (amt === 0) return { signed: 0, byFeeType: {} };
  const key = label || 'InboundTransport';
  return {
    signed: round2(amt),
    byFeeType: { [key]: round2(amt) },
  };
}

/** Aggregate inbound shipping from a Finances `FinancialEvents` object. */
export function sumInboundShippingFromFinancialEventsBucket(
  fe: Record<string, unknown> | null | undefined,
  readAmount: ReadFinancesCurrencyAmount,
): InboundShippingFeeBucket {
  const empty: InboundShippingFeeBucket = {
    signedTotal: 0,
    eventCount: 0,
    byFeeType: {},
  };
  if (!fe) return empty;

  const serviceFees = fe.ServiceFeeEventList ?? fe.serviceFeeEventList ?? [];
  if (!Array.isArray(serviceFees)) return empty;

  let signedTotal = 0;
  let eventCount = 0;
  const byFeeType: Record<string, number> = {};

  for (const ev of serviceFees) {
    const { signed, byFeeType: parts } = sumInboundShippingFromServiceFeeEvent(
      ev,
      readAmount,
    );
    if (signed === 0) continue;
    signedTotal += signed;
    eventCount += 1;
    for (const [ft, amt] of Object.entries(parts)) {
      byFeeType[ft] = round2((byFeeType[ft] ?? 0) + amt);
    }
  }

  return {
    signedTotal: round2(signedTotal),
    eventCount,
    byFeeType,
  };
}

/** Display spend as a non-negative GBP total (Finances charges are signed negative). */
export function inboundShippingSpendFromSigned(signed: number): number {
  return round2(Math.abs(signed));
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Current UTC month and the two before it, oldest first. */
export function lastThreeCalendarMonths(
  now = new Date(),
): { year: number; month: number; name: string; startIso: string; endIso: string }[] {
  const out: {
    year: number;
    month: number;
    name: string;
    startIso: string;
    endIso: string;
  }[] = [];
  // Amazon requires PostedBefore to be more than two minutes before the request.
  const latestPostedBeforeMs = now.getTime() - 3 * 60 * 1000;
  for (let back = 2; back >= 0; back -= 1) {
    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1, 0, 0, 0, 0),
    );
    if (start.getTime() >= latestPostedBeforeMs) continue;
    const end = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth() - back + 1,
        1,
        0,
        0,
        0,
        0,
      ),
    );
    const postedBeforeMs = Math.min(end.getTime() - 1000, latestPostedBeforeMs);
    if (postedBeforeMs <= start.getTime()) continue;
    out.push({
      year: start.getUTCFullYear(),
      month: start.getUTCMonth() + 1,
      name: MONTH_NAMES[start.getUTCMonth()],
      startIso: start.toISOString(),
      endIso: new Date(postedBeforeMs).toISOString(),
    });
  }
  return out;
}
