import { shouldAdvanceOrdersLastSyncedAt } from './orders-sync-cursor.util';

describe('shouldAdvanceOrdersLastSyncedAt', () => {
  it('advances the cursor after a successful hot sync even when maxOrders is set', () => {
    expect(shouldAdvanceOrdersLastSyncedAt({ hotSync: true, maxOrders: 50 })).toBe(true);
  });

  it('does not advance the cursor during capped initial sync', () => {
    expect(shouldAdvanceOrdersLastSyncedAt({ hotSync: false, maxOrders: 15 })).toBe(false);
  });

  it('advances the cursor after a full sync', () => {
    expect(shouldAdvanceOrdersLastSyncedAt({ hotSync: false, maxOrders: null })).toBe(true);
  });
});
