// Synthetic plant used by the in-app "Load demo plant" button, the simulator and the local demo. No real site data.
export const SENSORS = [
  { id: 'DG-01', name: 'Digester 1 level', site: 'North plant', metric: 'level', unit: '%', range: { min: 0, max: 100 }, warnHigh: 80, critHigh: 90, deadband: 2, owner: 'Shift lead, North' },
  { id: 'DG-02', name: 'Digester 2 level', site: 'North plant', metric: 'level', unit: '%', range: { min: 0, max: 100 }, warnHigh: 80, critHigh: 90, deadband: 2, owner: 'Shift lead, North' },
  { id: 'DG-02-T', name: 'Digester 2 temperature', site: 'North plant', metric: 'temperature', unit: '°C', range: { min: -10, max: 90 }, warnHigh: 42, critHigh: 45, warnLow: 33, critLow: 30, deadband: 0.5 },
  { id: 'BUF-01', name: 'Buffer tank level', site: 'North plant', metric: 'level', unit: '%', range: { min: 0, max: 100 }, warnHigh: 85, critHigh: 95, deadband: 2 },
  { id: 'PH-01', name: 'Digester 1 pH', site: 'North plant', metric: 'ph', unit: 'pH', range: { min: 0, max: 14 }, warnLow: 6.6, critLow: 6.2, deadband: 0.05 },
  { id: 'GAS-01', name: 'Biogas flow', site: 'South plant', metric: 'flow', unit: 'm³/h', range: { min: 0, max: 400 }, warnLow: 80, critLow: 40, deadband: 5 },
  { id: 'LV-S1', name: 'Feed tank level', site: 'South plant', metric: 'level', unit: '%', range: { min: 0, max: 100 }, warnHigh: 85, critHigh: 95, deadband: 2 },
  // Hydrolysis tank: two flow meters and a level, tied together by a mass balance (see BALANCES).
  { id: 'FI-101', name: 'Hydrolysis inlet flow', site: 'South plant', metric: 'flow', unit: 'm³/h', range: { min: 0, max: 250 } },
  { id: 'FI-102', name: 'Hydrolysis outlet flow', site: 'South plant', metric: 'flow', unit: 'm³/h', range: { min: 0, max: 250 } },
  { id: 'LT-101', name: 'Hydrolysis tank level', site: 'South plant', metric: 'level', unit: '%', range: { min: 0, max: 100 }, warnLow: 15, critLow: 8, deadband: 2 },
];

// Mass-balance groups: inflow - outflow = change in tank volume (400 m³ tank, so 4 m³ per % of level).
export const BALANCES = [
  { id: 'HT-BAL', name: 'Hydrolysis tank balance', site: 'South plant', inflows: ['FI-101'], outflows: ['FI-102'], storage: { sensorId: 'LT-101', volumePerUnit: 4 }, tolerance: 0.02 },
];

// Deterministic pseudo-random noise so runs are repeatable.
function noise(seed, i) {
  const x = Math.sin(seed * 9301 + i * 49297) * 233280;
  return (x - Math.floor(x)) - 0.5;
}

/**
 * Value for sensor at step i (5-minute steps). The story:
 *  - DG-02 fills steadily and will cross warning then critical (early warning -> warning -> critical).
 *  - BUF-01 level transmitter gets stuck (flatline) => sensor fault, NOT a process alarm.
 *  - LV-S1 throws one bad reading of 180% => out-of-range sensor fault.
 *  - GAS-01 stops reporting near the end => stale.
 *  - FI-101 (hydrolysis inlet flow meter) slowly drifts to read 4.5 % high over about two days.
 *    Every reading is fresh, smooth and in range, so all single-sensor checks stay green. Only the
 *    mass balance with FI-102 and LT-101 shows it. These three sensors get 3 days of history.
 *  - The rest behave normally.
 */
export function valueAt(sensorId, i, steps) {
  switch (sensorId) {
    case 'DG-01': return 62 + 3 * Math.sin(i / 20) + noise(1, i);
    case 'DG-02': return 58 + Math.max(0, i - steps * 0.55) * 0.27 + noise(2, i) * 0.6;
    case 'DG-02-T': return 38 + 0.8 * Math.sin(i / 30) + noise(3, i) * 0.2;
    case 'BUF-01': return i > steps - 20 ? 71.4 : 70 + 2 * Math.sin(i / 15) + noise(4, i);
    case 'PH-01': return 7.1 + 0.1 * Math.sin(i / 40) + noise(5, i) * 0.03;
    case 'GAS-01': return i > steps - 10 ? null : 210 + 25 * Math.sin(i / 25) + noise(6, i) * 6;
    case 'LV-S1': return i === steps - 1 ? 180 : 55 + 5 * Math.sin(i / 18) + noise(7, i);
    case 'FI-101': return hydrolysisIn(i) * (1 + inletDrift(i, steps)) + noise(8, i) * 2;
    case 'FI-102': return hydrolysisOut(i) + noise(9, i) * 2;
    case 'LT-101': return hydrolysisLevel(i) + noise(10, i) * 0.4;
    default: return 50;
  }
}

// True hydrolysis-tank process (closed form, so the level is exactly the integral of the flows).
const H = 5 / 60; // hours per step
const W1 = (2 * Math.PI) / 7, W2 = (2 * Math.PI) / 3.1, W3 = (2 * Math.PI) / 4.5;
function hydrolysisIn(i) { const t = i * H; return 100 + 30 * Math.sin(W1 * t) + 10 * Math.sin(W2 * t + 0.5); }
function hydrolysisOut(i) { const t = i * H; return 100 + 8 * Math.sin(W3 * t + 1.2); }
function hydrolysisLevel(i) {
  const t = i * H;
  const vin = (30 / W1) * (1 - Math.cos(W1 * t)) + (10 / W2) * (Math.cos(0.5) - Math.cos(W2 * t + 0.5));
  const vout = (8 / W3) * (Math.cos(1.2) - Math.cos(W3 * t + 1.2));
  return 48 + (vin - vout) / 4; // 4 m³ per % of level
}
/** Inlet meter gain error: 0 until 66 h before the end, then a slow ramp to +4.5 % at 12 h before the end. */
function inletDrift(i, steps) {
  const hoursBeforeEnd = ((steps - 1 - i) * 5) / 60;
  return 0.045 * Math.min(1, Math.max(0, (66 - hoursBeforeEnd) / 54));
}

/** Sensors in a balance group get this many days of history, so a slow drift has time to show. */
export const BALANCE_HISTORY_DAYS = 3;
const BALANCE_IDS = new Set(BALANCES.flatMap((b) => [...b.inflows, ...b.outflows, b.storage?.sensorId].filter(Boolean)));

/**
 * All readings for `steps` 5-minute steps ending at `end`. Balance-group sensors also get earlier
 * history (negative step indexes), BALANCE_HISTORY_DAYS in total.
 */
export function generate(end, steps = 288) {
  const readings = [];
  const first = -(BALANCE_HISTORY_DAYS - 1) * steps;
  for (let i = first; i < steps; i++) {
    const ts = end - (steps - 1 - i) * 5 * 60000;
    for (const s of SENSORS) {
      if (i < 0 && !BALANCE_IDS.has(s.id)) continue;
      const v = valueAt(s.id, i, steps);
      if (v !== null) readings.push({ sensorId: s.id, ts, value: Math.round(v * 100) / 100 });
    }
  }
  return readings;
}
