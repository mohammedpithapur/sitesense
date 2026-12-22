#!/usr/bin/env node
// Measures what the mass-balance drift check adds to SiteSense's single-sensor checks.
//
//   npm run benchmark:drift            reported run (seeds 1,000,001+), writes docs/drift-benchmark.md
//   npm run benchmark:drift -- --tune  tuning run (seeds 1+), grid-searches window and persistence,
//                                      writes docs/drift-benchmark-tuning.md
//   add --runs N to change runs per cell (default 40 reported, 25 tuning)
//
// Every scenario is a synthetic tank plant (scripts/lib/balance-sim.mjs) simulated for 7 days.
// Tuning and the reported numbers use different seeds, so the reported numbers are out-of-sample.
import { writeFileSync } from 'node:fs';
import { simulatePlant, HOUR } from './lib/balance-sim.mjs';
import { buildGrid, balanceSeries, attributeDrift, balanceOptions, confidenceLabel, BALANCE_DEFAULTS } from '../src/core/balance.js';
import { evaluateSensor, STATE } from '../src/core/alerts.js';

const args = process.argv.slice(2);
const TUNE = args.includes('--tune');
const runsArg = args.indexOf('--runs');
const RUNS = runsArg >= 0 ? Number(args[runsArg + 1]) : TUNE ? 25 : 40;
const SEED0 = TUNE ? 1 : 1_000_001;
const SIZES = [0.01, 0.02, 0.03, 0.05, 0.08];
const NOISES = ['low', 'medium', 'high'];
const STEP = 5 * 60000;

/** Balance check over a whole run: first flag time and the suspect named at that moment. */
function runBalance(sim, opts) {
  const sensorsById = Object.fromEntries(sim.sensors.map((s) => [s.id, s]));
  const grid = buildGrid(sim.group, sim.readings, sensorsById, sim.start, sim.end, STEP);
  const series = balanceSeries(sim.group, grid, opts);
  const flags = [];
  let prev = false;
  for (const p of series) {
    if (p.flag && !prev) flags.push(p);
    prev = p.flag;
  }
  const first = (fromTs) => {
    const p = flags.find((f) => f.ts >= fromTs);
    if (!p) return null;
    const a = attributeDrift(sim.group, grid, p.idx, opts);
    return { ts: p.ts, suspect: a?.suspect?.sensorId ?? null, confidence: a?.suspect?.confidence ?? 0 };
  };
  return { flags, first };
}

/** Single-sensor checks every 5 minutes, as the app runs them. Returns alert times per sensor. */
function runSingle(sim) {
  const out = {};
  for (const s of sim.sensors) {
    const rs = sim.readings[s.id];
    const alerts = new Set();
    const faults = new Set();
    let prev = null, lo = 0, hi = 0;
    for (let now = sim.start + 6 * HOUR; now <= sim.end; now += STEP) {
      while (hi < rs.length && rs[hi].ts <= now) hi++;
      while (lo < hi && rs[lo].ts < now - 24 * HOUR) lo++;
      const r = evaluateSensor(s, rs.slice(lo, hi), prev, now);
      prev = { state: r.state };
      const issue = (r.state !== STATE.NORMAL && r.state !== STATE.UNKNOWN) || (r.forecastHours !== null && r.forecastHours <= 4);
      // Spike faults are left out of "caught": they come from real step changes in both twin runs, and
      // whether a step crosses the spike threshold can flip with a few percent of gain. That is chance.
      if (issue && r.quality !== 'spike') alerts.add(now);
      if (r.state === STATE.SENSOR_FAULT) faults.add(`${now}|${r.quality}`);
    }
    out[s.id] = { alerts, faults };
  }
  return out;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');
const hrs = (x) => (x === null ? '—' : `${x.toFixed(0)} h`);

function scenarios(seed0, runs) {
  const list = [];
  let seed = seed0;
  for (const size of SIZES) for (const noise of NOISES) for (let k = 0; k < runs; k++) {
    list.push({ seed: seed++, noise, process: 'normal', drift: { size: (seed % 2 ? 1 : -1) * size } });
  }
  for (const process of ['normal', 'changes']) for (const noise of NOISES) for (let k = 0; k < runs * 2; k++) {
    list.push({ seed: seed++, noise, process, drift: null });
  }
  return list;
}

// ---------- tuning: balance only, grid search ----------
if (TUNE) {
  const list = scenarios(SEED0, RUNS);
  const sims = list.map((sc) => ({ sc, sim: simulatePlant(sc.seed, { noise: sc.noise, process: sc.process, drift: sc.drift }) }));
  const rows = [];
  for (const windowHours of [3, 6, 12]) for (const persistHours of [3, 6, 12]) {
    const opts = { ...BALANCE_DEFAULTS, windowHours, persistHours };
    let det = 0, n = 0, fa = 0, nn = 0;
    const ttd = [];
    for (const { sc, sim } of sims) {
      const b = runBalance(sim, opts);
      if (sc.drift) {
        if (Math.abs(sc.drift.size) < 0.03) continue;
        n++;
        const f = b.first(sim.drift.startTs);
        if (f) { det++; ttd.push((f.ts - sim.drift.startTs) / HOUR); }
      } else { nn++; if (b.flags.length) fa++; }
    }
    rows.push({ windowHours, persistHours, det: det / n, ttd: median(ttd), fa: fa / nn });
  }
  const ok = rows.filter((r) => r.fa <= 0.02).sort((a, b) => b.det - a.det || a.ttd - b.ttd);
  const lines = [
    '# Drift benchmark: tuning run',
    '',
    `Tuning seeds ${SEED0}–${SEED0 + list.length - 1} (${list.length} runs of 7 days). Tolerance fixed at ${BALANCE_DEFAULTS.tolerance * 100}% (it states meter accuracy, so it is not tuned).`,
    'Rule: keep settings with at most 2% of no-drift runs falsely flagged; among them pick the highest detection rate for drifts of 3% or more, then the shortest median time to detect.',
    '',
    '| Window (h) | Persistence (h) | Detected (drift ≥3%) | Median time to detect | No-drift runs falsely flagged |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.windowHours} | ${r.persistHours} | ${(r.det * 100).toFixed(1)}% | ${hrs(r.ttd)} | ${(r.fa * 100).toFixed(1)}% |`),
    '',
    ok.length ? `Chosen: window ${ok[0].windowHours} h, persistence ${ok[0].persistHours} h.` : 'No setting met the false-alarm limit.',
  ];
  writeFileSync(new URL('../docs/drift-benchmark-tuning.md', import.meta.url), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  process.exit(0);
}

// ---------- reported run ----------
const t0 = Date.now();
const list = scenarios(SEED0, RUNS);
const opts = balanceOptions({});
const cells = new Map();
const cell = (k) => { if (!cells.has(k)) cells.set(k, { n: 0, single: 0, both: 0, balance: 0, ttdS: [], ttdB: [], ttdBoth: [], named: 0, high: 0, highNamed: 0, early: 0 }); return cells.get(k); };
const fa = new Map();
const faCell = (k) => { if (!fa.has(k)) fa.set(k, { n: 0, single: 0, singleNonSpike: 0, balance: 0, evals: 0, faultEvals: 0 }); return fa.get(k); };

for (const sc of list) {
  const sim = simulatePlant(sc.seed, { noise: sc.noise, process: sc.process, drift: sc.drift });
  const bal = runBalance(sim, opts);
  const single = runSingle(sim);
  if (sc.drift) {
    // Single-sensor "detection": the drifting meter alerts at a time when its no-drift twin doesn't.
    const twin = runSingle(simulatePlant(sc.seed, { noise: sc.noise, process: sc.process, drift: null }));
    const id = sim.drift.sensorId;
    const caused = [...single[id].alerts].filter((t) => t >= sim.drift.startTs && !twin[id].alerts.has(t)).sort((a, b) => a - b);
    const sTs = caused[0] ?? null;
    const b = bal.first(sim.drift.startTs);
    const c = cell(`${Math.abs(sc.drift.size)}|${sc.noise}`);
    const all = cell(`${Math.abs(sc.drift.size)}|all`);
    for (const x of [c, all]) {
      x.n++;
      if (bal.flags.some((f) => f.ts < sim.drift.startTs)) x.early++;
      if (sTs !== null) { x.single++; x.ttdS.push((sTs - sim.drift.startTs) / HOUR); }
      if (b) {
        x.balance++; x.ttdB.push((b.ts - sim.drift.startTs) / HOUR);
        if (b.suspect === id) x.named++;
        if (confidenceLabel(b.confidence) === 'high') { x.high++; if (b.suspect === id) x.highNamed++; }
      }
      const both = [sTs, b?.ts].filter((v) => v !== null && v !== undefined);
      if (both.length) { x.both++; x.ttdBoth.push((Math.min(...both) - sim.drift.startTs) / HOUR); }
    }
  } else {
    const faults = Object.values(single).flatMap((s) => [...s.faults]);
    const faultRun = faults.length > 0;
    const nonSpike = faults.some((f) => !f.endsWith('|spike'));
    const balRun = bal.flags.length > 0;
    for (const k of [`${sc.process}|${sc.noise}`, `${sc.process}|all`, 'all|all']) {
      const x = faCell(k);
      x.n++; if (faultRun) x.single++; if (nonSpike) x.singleNonSpike++; if (balRun) x.balance++;
      x.evals += sim.sensors.length * ((sim.end - sim.start - 6 * HOUR) / STEP + 1); x.faultEvals += faults.length;
    }
  }
}

const sizeRows = SIZES.map((s) => [s, cells.get(`${s}|all`)]);
const big = sizeRows.filter(([s]) => s >= 0.03).map(([, c]) => c);
const sum = (k) => big.reduce((a, c) => a + (Array.isArray(c[k]) ? 0 : c[k]), 0);
const nBig = sum('n');
const ttdBig = median(big.flatMap((c) => c.ttdB));
const faAll = fa.get('all|all');
const head = {
  nRuns: list.length, nBig,
  singleDet: sum('single') / nBig, bothDet: sum('both') / nBig, ttdBig,
  named: sum('named') / sum('balance'),
  highShare: sum('high') / sum('balance'), highRight: sum('highNamed') / sum('high'),
  faBalance: faAll.balance / faAll.n, faSingle: faAll.single / faAll.n, faSingleNonSpike: faAll.singleNonSpike / faAll.n,
};

const lines = [
  '# Drift benchmark: single-sensor checks vs. with the mass-balance check',
  '',
  `Generated by \`npm run benchmark:drift\` (scripts/benchmark-drift.mjs). ${list.length} seeded synthetic tank plants, 7 days each, seeds ${SEED0}–${SEED0 + list.length - 1}. These seeds were not used for tuning (tuning: \`--tune\`, seeds from 1, see drift-benchmark-tuning.md). Run time ${((Date.now() - t0) / 1000).toFixed(0)} s.`,
  '',
  `Detector settings (the app defaults): tolerance ±${opts.tolerance * 100}%, rolling window ${opts.windowHours} h, must stay outside the tolerance for ${opts.persistHours} h in a row, evaluated hourly. Single-sensor checks run every 5 minutes on the last 24 h, exactly as in the app.`,
  '',
  '## Headline (drifts of 3% or more)',
  '',
  `- Single-sensor checks caught **${(head.singleDet * 100).toFixed(1)}%** of drifting meters.`,
  `- With the mass-balance check: **${(head.bothDet * 100).toFixed(1)}%** caught, median **${hrs(head.ttdBig)}** after the drift began.`,
  `- The drifting meter was named as the most likely cause in **${(head.named * 100).toFixed(1)}%** of detections (picking a member at random would be right 25–33% of the time). ${(head.highShare * 100).toFixed(0)}% of detections came with high confidence, and those named the right meter **${(head.highRight * 100).toFixed(1)}%** of the time.`,
  `- False "calibration drift" flags: **${(head.faBalance * 100).toFixed(1)}%** of ${faAll.n} no-drift runs (7 days each, including real process changes).`,
  '',
  '## Detection by drift size (all noise levels)',
  '',
  '| Final drift | Runs | Single-sensor caught | With mass balance caught | Median time to detect (mass balance) | Right meter named | Named with high confidence: right |',
  '|---|---|---|---|---|---|---|',
  ...sizeRows.map(([s, c]) => `| ${(s * 100).toFixed(0)}% | ${c.n} | ${pct(c.single, c.n)} | ${pct(c.both, c.n)} | ${hrs(median(c.ttdB))} | ${pct(c.named, c.balance)} | ${pct(c.highNamed, c.high)} (${c.high} runs) |`),
  '',
  '## Detection by drift size and noise',
  '',
  '| Final drift | Noise | Runs | Single-sensor caught | With mass balance caught | Median time to detect | Right meter named |',
  '|---|---|---|---|---|---|---|',
  ...SIZES.flatMap((s) => NOISES.map((nz) => { const c = cells.get(`${s}|${nz}`); return `| ${(s * 100).toFixed(0)}% | ${nz} | ${c.n} | ${pct(c.single, c.n)} | ${pct(c.both, c.n)} | ${hrs(median(c.ttdB))} | ${pct(c.named, c.balance)} |`; })),
  '',
  '## False alarms on runs with no drift',
  '',
  'A run counts once if it raised at least one false flag in 7 days. The single-sensor columns describe the existing checks, which this work did not change: they are here so the new check\'s false-alarm rate can be compared with them.',
  '',
  '| Process | Noise | Runs | False calibration-drift flag (new check) | Single-sensor: any false sensor fault | Single-sensor: false fault other than spike | Share of 5-min single-sensor evaluations that were a false fault |',
  '|---|---|---|---|---|---|---|',
  ...['normal', 'changes'].flatMap((p) => [...NOISES, 'all'].map((nz) => { const c = fa.get(`${p}|${nz}`); return `| ${p === 'changes' ? 'with real process changes' : 'normal operation'} | ${nz} | ${c.n} | ${pct(c.balance, c.n)} | ${pct(c.single, c.n)} | ${pct(c.singleNonSpike, c.n)} | ${pct(c.faultEvals, c.evals)} |`; })),
  `| all | all | ${faAll.n} | ${pct(faAll.balance, faAll.n)} | ${pct(faAll.single, faAll.n)} | ${pct(faAll.singleNonSpike, faAll.n)} | ${pct(faAll.faultEvals, faAll.evals)} |`,
  '',
  'Finding about the existing checks: almost all single-sensor false faults are short spike faults at the moment a flow really steps up or down (a pump starts, a valve moves). The spike check judges the newest reading before the next readings can show the step holds, so it flags the first one or two readings of a genuine step. They clear within minutes, but each can open a "Sensor fault" issue. This is a known limit of the spike check, not of the mass-balance check.',
  '',
  '## How to read this',
  '',
  '- Drift: one flow meter\'s gain ramps from 0 to the final size over 1–3 days, starting on day 1–3, then holds. Time to detect is measured from the start of the ramp.',
  '- Every plant has its own meter calibration offsets (±0.5%), inlet transport delay (2–15 min), level-controlled outlet pump, feed changes every 1–4 h and 1% missing readings. "Real process changes" adds feed steps of 30–50%, outlet pump trips and drain-downs.',
  `- A drift smaller than the tolerance (±${opts.tolerance * 100}%) is by design not flagged. Set a tighter tolerance if your meters are better than that.`,
  '- Single-sensor "caught" counts only alerts on the drifting meter that its no-drift twin (same seed, same process, no drift) did not raise at the same moment. Spike faults are left out, because they come from real step changes in both twins and flip by chance.',
  '- Synthetic data only. Real plants have effects this simulator does not model (foam, density changes, evaporation, unmetered streams), so treat these numbers as a controlled comparison, not a field result.',
];
writeFileSync(new URL('../docs/drift-benchmark.md', import.meta.url), lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log('\nHEADLINE', JSON.stringify(head));
