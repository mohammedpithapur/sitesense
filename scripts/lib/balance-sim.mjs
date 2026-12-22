// Seeded synthetic tank plants for the drift benchmark and tests. No real site data.
//
// Each plant: 1-2 inlet flow meters, 1 outlet flow meter (level-controlled pump), 1 tank level.
// The process is simulated at 1-minute steps; meters are sampled every 5 minutes with
// calibration bias, noise, transport delay on the inlet and occasional missing readings.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export const NOISE_LEVELS = {
  none: { flow: 0, level: 0 },       // for tests
  low: { flow: 0.005, level: 0.1 },    // flow noise as fraction of reading; level noise in % of span
  medium: { flow: 0.015, level: 0.3 },
  high: { flow: 0.03, level: 0.6 },
};

const MIN = 60000;
const HOUR = 3600000;

/**
 * @param {number} seed
 * @param {{days?:number, noise?:'low'|'medium'|'high', process?:'normal'|'changes',
 *          drift?: null | {size:number}}} opts  drift.size is the final gain error, e.g. 0.05 or -0.03
 */
export function simulatePlant(seed, opts = {}) {
  const rng = mulberry32(seed);
  const days = opts.days ?? 7;
  const noise = NOISE_LEVELS[opts.noise ?? 'medium'];
  const nIn = rng() < 0.35 ? 2 : 1;
  const inBase = Array.from({ length: nIn }, () => 40 + rng() * 80);
  const totalIn = inBase.reduce((a, b) => a + b, 0);
  const tankM3 = (2 + rng() * 4) * totalIn; // 2-6 hours of residence time
  const factor = tankM3 / 100; // m³ per % level
  let delayMin = 2 + Math.floor(rng() * 14); // inlet meter is upstream of the tank
  const setpoint = 45 + rng() * 15;
  // Controller speed: slow enough to average out feed swings, fast enough that a 30 % feed step
  // moves the level by at most about 20 points.
  const tauMax = (20 * factor) / (0.3 * totalIn);
  const tauCtl = tauMax * (0.5 + rng() * 0.5);
  // Half the plants run the outlet pump on/off between two level switches instead.
  const onOff = rng() < 0.5;
  const pumpRate = totalIn * (1.6 + rng() * 0.6);
  const band = 8 + rng() * 8; // switch points at setpoint +- band

  const totalMin = days * 24 * 60;
  const end = Date.UTC(2026, 10, 1); // fixed reference; only relative times matter
  const start = end - totalMin * MIN;

  // Inlet setpoint schedules: changes every 1-4 h, ramped over 2-20 min (pumps, valves).
  const schedules = inBase.map((base) => {
    const ev = [];
    let t = 0, cur = base;
    while (t < totalMin) {
      const next = cur * (1 + (rng() - 0.5) * 0.4);
      ev.push({ t, from: cur, to: Math.min(base * 1.4, Math.max(base * 0.6, next)), ramp: 2 + rng() * 18 });
      cur = ev[ev.length - 1].to;
      t += 60 + rng() * 180;
    }
    return { base, ev, phase: rng() * 2 * Math.PI };
  });

  // Real process events that move members together (no meter error): big feed changes,
  // outlet pump trips, drain-downs.
  const events = [];
  if (opts.process === 'changes') {
    const count = 3 + Math.floor(rng() * 4);
    for (let k = 0; k < count; k++) {
      const kind = ['feed-step', 'pump-trip', 'drain'][Math.floor(rng() * 3)];
      const t0 = rng() * (totalMin - 600);
      // A pump trip lasts 20-90 min but never long enough to raise the level by more than 20 points.
      const tripCap = ((0.2 * tankM3) / (totalIn * 1.5)) * 60;
      const dur = kind === 'pump-trip' ? Math.min(20 + rng() * 70, tripCap) : 120 + rng() * 360;
      // feed-step: inlet flow +-25-40 %; drain: level setpoint lowered by 10-20 points.
      const mag = kind === 'feed-step' ? (rng() < 0.5 ? -1 : 1) * (0.25 + rng() * 0.15) : 10 + rng() * 10;
      events.push({ kind, t0, t1: t0 + dur, mag });
    }
  }
  const active = (kind, t) => events.find((e) => e.kind === kind && t >= e.t0 && t < e.t1);

  function inletTrue(j, t) {
    const s = schedules[j];
    let v = s.base;
    for (const e of s.ev) {
      if (e.t > t) break;
      const f = Math.min(1, (t - e.t) / e.ramp);
      v = e.from + (e.to - e.from) * f;
    }
    v *= 1 + 0.08 * Math.sin((2 * Math.PI * t) / (24 * 60) + s.phase); // daily pattern
    const step = active('feed-step', t);
    if (step) v *= 1 + step.mag;
    return Math.max(0, v);
  }

  // Drift: one flow meter's gain ramps from 0 to `size` over 1-3 days, starting on day 1-3.
  const meters = [...inBase.map((_, j) => ({ id: `FI-IN${j + 1}`, role: 'inflow', j })), { id: 'FI-OUT', role: 'outflow' }];
  let drift = null;
  if (opts.drift) {
    // Separate random stream, so a drift run and its no-drift twin share the same process and noise.
    const drng = mulberry32(seed ^ 0x9e3779b9);
    const target = meters[Math.floor(drng() * meters.length)];
    const startMin = (1 + drng() * 2) * 24 * 60;
    const rampMin = (1 + drng() * 2) * 24 * 60;
    drift = { sensorId: target.id, size: opts.drift.size, startTs: start + startMin * MIN, startMin, rampMin };
  }
  const gain = (id, t) => {
    if (!drift || drift.sensorId !== id || t < drift.startMin) return 0;
    return drift.size * Math.min(1, (t - drift.startMin) / drift.rampMin);
  };

  const bias = Object.fromEntries([...meters.map((m) => m.id), 'LT'].map((id) => [id, (rng() - 0.5) * 0.01]));
  if (opts.ideal) { for (const k of Object.keys(bias)) bias[k] = 0; delayMin = 0; } // tests only
  const readings = Object.fromEntries([...meters.map((m) => m.id), 'LT'].map((id) => [id, []]));

  // Simulate.
  const hist = []; // inlet true flows per minute, for the transport delay
  let level = setpoint + (rng() - 0.5) * 10;
  let pumpLag = totalIn;
  let integ = 0;
  let pumpOn = false;
  const acc = new Array(nIn + 1).fill(0);
  for (let t = 0; t <= totalMin; t++) {
    const ins = inBase.map((_, j) => inletTrue(j, t));
    hist.push(ins.reduce((a, b) => a + b, 0));
    const arriving = hist[Math.max(0, hist.length - 1 - delayMin)];
    // Averaging level control (PI): the tank absorbs swings, so the outlet changes slowly.
    const drain = active('drain', t);
    const sp = drain ? setpoint - drain.mag : setpoint;
    const err = level - sp;
    const kp = factor / tauCtl; // m³/h per % of level
    integ += ((kp * err) / (2 * tauCtl)) / 60;
    let outCmd = Math.max(0, totalIn + kp * err + integ);
    if (onOff) {
      if (level > sp + band) pumpOn = true;
      else if (level < sp - band) pumpOn = false;
      outCmd = pumpOn ? pumpRate : 0;
    }
    if (active('pump-trip', t)) outCmd = 0;
    pumpLag += (outCmd - pumpLag) * 0.2; // pump responds over a few minutes
    const out = Math.min(Math.max(0, pumpLag), totalIn * 3);
    level += ((arriving - out) / 60) / factor;
    level = Math.min(100, Math.max(0, level));
    for (let j = 0; j < nIn; j++) acc[j] += ins[j];
    acc[nIn] += out;

    if (t % 5 === 0) {
      const ts = start + t * MIN;
      const push = (id, value) => { if (rng() > 0.01) readings[id].push({ ts, value: Math.round(value * 100) / 100 }); };
      // Flow readings are 5-minute averages, as historians and gateways usually report them.
      const avg = acc.map((v) => v / (t === 0 ? 1 : 5));
      acc.fill(0);
      inBase.forEach((_, j) => {
        const id = `FI-IN${j + 1}`;
        push(id, Math.max(0, avg[j] * (1 + bias[id]) * (1 + gain(id, t)) + gauss(rng) * noise.flow * inBase[j]));
      });
      push('FI-OUT', Math.max(0, avg[nIn] * (1 + bias['FI-OUT']) * (1 + gain('FI-OUT', t)) + gauss(rng) * noise.flow * totalIn));
      push('LT', level + gauss(rng) * noise.level);
    }
  }

  const sensors = [
    ...inBase.map((b, j) => ({ id: `FI-IN${j + 1}`, name: `Inlet flow ${j + 1}`, site: 'Sim plant', unit: 'm³/h', metric: 'flow', range: { min: 0, max: Math.round(b * 3) } })),
    { id: 'FI-OUT', name: 'Outlet flow', site: 'Sim plant', unit: 'm³/h', metric: 'flow', range: { min: 0, max: Math.round(totalIn * 3) } },
    { id: 'LT', name: 'Tank level', site: 'Sim plant', unit: '%', metric: 'level', range: { min: 0, max: 100 }, warnHigh: 90, critHigh: 97, warnLow: 10, critLow: 5, deadband: 2 },
  ];
  const group = {
    id: 'SIM-BAL', name: 'Sim tank balance', site: 'Sim plant',
    inflows: inBase.map((_, j) => `FI-IN${j + 1}`), outflows: ['FI-OUT'],
    storage: { sensorId: 'LT', volumePerUnit: factor },
  };
  return { seed, start, end, sensors, group, readings, drift, events, delayMin, onOff, hours: days * 24 };
}

export { HOUR };
