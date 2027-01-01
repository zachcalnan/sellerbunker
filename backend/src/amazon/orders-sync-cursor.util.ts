/** Hot sync and full sync both record a successful pull; capped initial sync does not. */
export function shouldAdvanceOrdersLastSyncedAt(opts: {
  hotSync: boolean;
  maxOrders: number | null | undefined;
}): boolean {
  return opts.hotSync || opts.maxOrders == null;
}
