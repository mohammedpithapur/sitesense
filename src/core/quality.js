// Data-quality checks for sensor readings.
// A reading that fails these checks is a SENSOR problem, not a PROCESS problem,
// so SiteSense raises a "sensor fault" instead of a false process alarm.

export const QUALITY = Object.freeze({
  OK: 'ok',
  STALE: 'stale',
  FLATLINE: 'flatline',
  OUT_OF_RANGE: 'out_of_range',
  SPIKE: 'spike',
  NO_DATA: 'no_data',
});

const DEFAULTS = {
  staleMinutes: 30,      // no reading for this long => stale
  flatlineCount: 12,     // this many identical consecutive readings => flatline
  flatlineEpsilon: 1e-9, // tolerance for "identical"
  spikeSigma: 6,         // |x - median| > spikeSigma * MAD-scale => spike
  spikeMinWindow: 8,     // need this many prior points to judge a spike
};

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Assess the latest reading of a sensor.
 * @param {Array<{ts:number,value:number}>} readings oldest -> newest
 * @param {{min:number,max:number}} range physical range of the instrument
 * @param {number} now epoch ms
 * @param {object} [opts]
 * @returns {{status:string, reason:string, lastGood: {ts:number,value:number}|null}}
 */
export function assessQuality(readings, range, now, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (!readings || readings.length === 0) {
    return { status: QUALITY.NO_DATA, reason: 'No readings received yet.', lastGood: null };
  }
  const latest = readings[readings.length - 1];
  const lastGood = findLastGood(readings, range, o);

  const ageMin = (now - latest.ts) / 60000;
  if (ageMin > o.staleMinutes) {
    return {
      status: QUALITY.STALE,
      reason: `Last reading is ${Math.round(ageMin)} min old (limit ${o.staleMinutes} min).`,
      lastGood,
    };
  }

  if (range && (latest.value < range.min || latest.value > range.max)) {
    return {
      status: QUALITY.OUT_OF_RANGE,
      reason: `Value ${fmt(latest.value)} is outside the instrument range ${range.min}–${range.max}.`,
      lastGood,
    };
  }

  if (readings.length >= o.flatlineCount) {
    const tail = readings.slice(-o.flatlineCount);
    const first = tail[0].value;
    if (tail.every((r) => Math.abs(r.value - first) <= o.flatlineEpsilon)) {
      return {
        status: QUALITY.FLATLINE,
        reason: `Last ${o.flatlineCount} readings are all exactly ${fmt(first)}; the sensor may be stuck.`,
        lastGood,
      };
    }
  }

  if (isSpike(readings, readings.length - 1, o)) {
    return {
      status: QUALITY.SPIKE,
      reason: `Value ${fmt(latest.value)} jumped far outside the recent pattern.`,
      lastGood,
    };
  }

  return { status: QUALITY.OK, reason: 'Reading looks healthy.', lastGood: latest };
}

function isSpike(readings, idx, o) {
  if (idx < o.spikeMinWindow) return false;
  const window = readings.slice(Math.max(0, idx - 24), idx).map((r) => r.value);
  const med = median(window);
  const mad = median(window.map((v) => Math.abs(v - med)));
  const scale = Math.max(mad * 1.4826, Math.abs(med) * 0.01, 1e-6);
  const v = readings[idx].value;
  if (Math.abs(v - med) <= o.spikeSigma * scale) return false;
  // A step that holds for 3 readings in a row is a real change, not a spike.
  const tol = Math.max(o.spikeSigma * scale * 0.25, Math.abs(v) * 0.02);
  const prev = readings.slice(Math.max(0, idx - 2), idx);
  const next = readings.slice(idx + 1, idx + 3);
  const neighbours = next.length >= 2 ? next : prev;
  if (neighbours.length >= 2 && neighbours.every((r) => Math.abs(r.value - v) <= tol)) return false;
  return true;
}

function findLastGood(readings, range, o) {
  for (let i = readings.length - 1; i >= 0; i--) {
    const r = readings[i];
    if (range && (r.value < range.min || r.value > range.max)) continue;
    if (isSpike(readings, i, o)) continue;
    return r;
  }
  return null;
}

export function fmt(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1);
}

/** Share of readings in a period that passed every check (0..1). */
export function qualityScore(readings, range, opts = {}) {
  if (!readings.length) return 0;
  const o = { ...DEFAULTS, ...opts };
  let good = 0;
  for (let i = 0; i < readings.length; i++) {
    const r = readings[i];
    const inRange = !range || (r.value >= range.min && r.value <= range.max);
    if (inRange && !isSpike(readings, i, o)) good++;
  }
  return good / readings.length;
}
