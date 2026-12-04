/**
 * Period / line ROI helpers. ROI = profit / COGS (not profit / sales).
 * Period ROI is always cost-weighted: totalProfit / totalCogs — never a plain
 * average of per-line ROI percentages.
 */

export type ProfitRoiLine = {
  profit: number | null | undefined;
  /** Percent, e.g. 15 for 15%. */
  roiPct: number | null | undefined;
};

/** ROI% from totals (null when COGS is missing/zero). */
export function roiPctFromProfitAndCogs(
  totalProfit: number,
  totalCogs: number,
): number | null {
  if (!Number.isFinite(totalProfit) || !Number.isFinite(totalCogs)) return null;
  if (!(totalCogs > 0)) return null;
  return (totalProfit / totalCogs) * 100;
}

/**
 * Recover COGS from a line that already exposes profit + ROI%
 * (COGS = profit / (roiPct/100)).
 */
export function impliedCogsFromProfitRoi(
  profit: number,
  roiPct: number,
): number | null {
  if (!Number.isFinite(profit) || !Number.isFinite(roiPct)) return null;
  if (Math.abs(roiPct) < 1e-9) return null;
  const cogs = profit / (roiPct / 100);
  if (!Number.isFinite(cogs) || !(cogs > 0)) return null;
  return cogs;
}

/**
 * Cost-weighted period ROI from order-line profit + ROI% (same definition as
 * listOrders). For a single line this equals that line's ROI%.
 */
export function weightedRoiPctFromProfitRoiLines(
  lines: ProfitRoiLine[],
): number | null {
  let profitSum = 0;
  let cogsSum = 0;
  for (const line of lines) {
    const profit = line.profit;
    const roiPct = line.roiPct;
    if (profit == null || roiPct == null) continue;
    if (!Number.isFinite(profit) || !Number.isFinite(roiPct)) continue;
    const cogs = impliedCogsFromProfitRoi(profit, roiPct);
    if (cogs == null) continue;
    profitSum += profit;
    cogsSum += cogs;
  }
  return roiPctFromProfitAndCogs(profitSum, cogsSum);
}
