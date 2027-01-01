/** Amazon rejects CreatedBefore / LastUpdatedBefore newer than about 2 minutes ago. */
export const SP_API_ORDERS_FULL_BEFORE_LAG_MS = 5 * 60 * 1000;
/** Stay comfortably past Amazon's 2-minute cutoff; 125s was rejected in production. */
export const SP_API_ORDERS_HOT_BEFORE_LAG_MS = 3 * 60 * 1000;

export function ordersQueryBeforeLagMs(hotSync: boolean): number {
  return hotSync ? SP_API_ORDERS_HOT_BEFORE_LAG_MS : SP_API_ORDERS_FULL_BEFORE_LAG_MS;
}

export function ordersQueryBeforeDate(nowMs: number, hotSync: boolean): Date {
  return new Date(nowMs - ordersQueryBeforeLagMs(hotSync));
}
