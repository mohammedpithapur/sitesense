// Simple, explainable trend + time-to-threshold forecast (least squares).

/**
 * @param {Array<{ts:number,value:number}>} readings oldest -> newest (good readings only)
 * @param {number} lookbackMinutes
 * @returns {{slopePerHour:number, intercept:number, n:number, r2:number}|null}
 */
export function linearTrend(readings, lookbackMinutes = 180) {
  if (!readings || readings.length < 3) return null;
  const end = readings[readings.length - 1].ts;
  const pts = readings.filter((r) => r.ts >= end - lookbackMinutes * 60000);
  if (pts.length < 3) return null;
  const t0 = pts[0].ts;
  const xs = pts.map((p) => (p.ts - t0) / 3600000); // hours
  const ys = pts.map((p) => p.value);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  return { slopePerHour: slope, intercept, n, r2, t0 };
}

/**
 * Hours until the trend crosses `threshold`, or null if it isn't heading there.
 * Only trusted when the fit is decent (r2 >= minR2).
 */
export function hoursToThreshold(readings, threshold, { lookbackMinutes = 180, minR2 = 0.5 } = {}) {
  const tr = linearTrend(readings, lookbackMinutes);
  if (!tr || tr.r2 < minR2 || tr.slopePerHour === 0) return null;
  const last = readings[readings.length - 1];
  const gap = threshold - last.value;
  if (gap === 0) return 0;
  if (Math.sign(gap) !== Math.sign(tr.slopePerHour)) return null;
  return gap / tr.slopePerHour;
}
