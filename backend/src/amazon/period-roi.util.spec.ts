import {
  impliedCogsFromProfitRoi,
  roiPctFromProfitAndCogs,
  weightedRoiPctFromProfitRoiLines,
} from './period-roi.util';

describe('period-roi.util', () => {
  it('roiPctFromProfitAndCogs is profit / COGS * 100', () => {
    // Ninja Speedi example: £21.52 profit on ~£143.47 COGS → ~15%
    const roi = roiPctFromProfitAndCogs(21.52, 21.52 / 0.15);
    expect(roi).not.toBeNull();
    expect(roi!).toBeCloseTo(15, 5);
  });

  it('roiPctFromProfitAndCogs returns null without COGS', () => {
    expect(roiPctFromProfitAndCogs(21.52, 0)).toBeNull();
    expect(roiPctFromProfitAndCogs(21.52, -1)).toBeNull();
  });

  it('impliedCogsFromProfitRoi recovers COGS', () => {
    expect(impliedCogsFromProfitRoi(21.52, 15)).toBeCloseTo(21.52 / 0.15, 5);
    expect(impliedCogsFromProfitRoi(21.52, 0)).toBeNull();
  });

  it('weightedRoiPctFromProfitRoiLines matches single-line order ROI', () => {
    const roi = weightedRoiPctFromProfitRoiLines([
      { profit: 21.52, roiPct: 15.0 },
    ]);
    expect(roi).toBeCloseTo(15, 5);
  });

  it('weightedRoiPctFromProfitRoiLines is cost-weighted, not a simple average', () => {
    // Cheap high-ROI unit + expensive low-ROI unit.
    // Simple avg of 50% and 10% = 30%; weighted should be nearer the large COGS line.
    const lines = [
      { profit: 5, roiPct: 50 }, // COGS 10
      { profit: 20, roiPct: 10 }, // COGS 200
    ];
    const simpleAvg = (50 + 10) / 2;
    const weighted = weightedRoiPctFromProfitRoiLines(lines);
    expect(weighted).not.toBeNull();
    expect(weighted!).toBeCloseTo((5 + 20) / (10 + 200) * 100, 5); // ~11.9%
    expect(Math.abs(weighted! - simpleAvg)).toBeGreaterThan(10);
  });

  it('skips lines missing profit or ROI', () => {
    const roi = weightedRoiPctFromProfitRoiLines([
      { profit: 21.52, roiPct: 15.0 },
      { profit: 10, roiPct: null },
      { profit: null, roiPct: 20 },
    ]);
    expect(roi).toBeCloseTo(15, 5);
  });
});
