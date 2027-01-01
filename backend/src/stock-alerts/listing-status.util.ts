/** Read listing status / offer presence from a Listings Items GET. No buyer data. */

export function parseListingOfferState(res: unknown): {
  status: string | null;
  hasOffer: boolean;
} {
  const root = (res as { payload?: unknown } | null)?.payload ?? res;
  if (!root || typeof root !== 'object') return { status: null, hasOffer: false };
  const o = root as Record<string, unknown>;
  const summaries = (o.summaries ?? o.Summaries) as unknown;
  const offers = (o.offers ?? o.Offers) as unknown;
  let status: string | null = null;
  if (Array.isArray(summaries) && summaries[0] && typeof summaries[0] === 'object') {
    const raw = (summaries[0] as Record<string, unknown>).status ??
      (summaries[0] as Record<string, unknown>).Status;
    if (Array.isArray(raw)) status = raw.map(String).join(',');
    else if (raw != null) status = String(raw);
  }
  const hasOffer = Array.isArray(offers) && offers.length > 0;
  return { status, hasOffer };
}

export function listingLooksStranded(args: {
  fulfillableQty: number;
  listingStatus: string | null;
  listingHasOffer: boolean | null;
}): boolean {
  if (!(args.fulfillableQty > 0)) return false;
  if (args.listingHasOffer === false) return true;
  const status = (args.listingStatus ?? '').toUpperCase();
  if (!status) return false;
  if (status.includes('BUYABLE')) return false;
  return (
    status.includes('INACTIVE') ||
    status.includes('SUPPRESSED') ||
    status.includes('DISCOVERABLE')
  );
}
