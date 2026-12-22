// Cross-sensor mass-balance drift check.
//
// Single-sensor checks (stale, flatline, out of range, spike) look at one instrument at a time.
// A flow meter that slowly reads 3-5 % high passes all of them: its readings are smooth, fresh and
// in range. But physics ties some sensors together. For a tank:
//
//     sum(inflows) - sum(outflows) = change in stored volume
//
// Real process changes move all members together, so the balance still closes. A drifting meter
// breaks only its own term, so the balance stops closing. SiteSense watches that balance error over
// a rolling window, flags it only when it stays outside the tolerance for several hours in a row,
// and then works out which member is most likely drifting.
//
// Balance group config (sent once with the sensors, see README "Mass-balance groups"):
//   { id, name, site,
//     inflows:  ['FI-101'],                         flow sensors in volume per hour (e.g. m³/h)
//     outflows: ['FI-102'],                         same unit as the inflows
//     storage:  { sensorId: 'LT-101', volumePerUnit: 4 },  optional tank level; volume per level unit (m³ per %)
//     tolerance: 0.02,      balance error accepted as normal, as a fraction of throughput (default 2 %)
//     bias: 0,              known steady balance error to subtract (fraction), e.g. from commissioning
//     windowHours: 12,      rolling window for the balance error
//     persistHours: 12 }    how long the error must stay outside the tolerance before SiteSense flags it

import { fmt } from './quality.js';

export const BALANCE_DEFAULTS = Object.freeze({
  tolerance: 0.02,
  bias: 0,
  windowHours: 12,     // chosen on tuning seeds, see docs/drift-benchmark-tuning.md
  persistHours: 12,    // chosen on tuning seeds, see docs/drift-benchmark-tuning.md
  attributionHours: 96, // history used to decide which member is drifting
  attributionKnotHours: 24, // drift shape: piecewise linear, one knot per this many hours
  stepMinutes: 5,       // readings are resampled to this grid
  strideMinutes: 60,    // the balance error is evaluated once per hour
  minCoverage: 0.8,     // share of the window that must have readings from every flow member
  clearRatio: 0.75,     // once flagged, clears when the error falls below 75 % of the tolerance
});

export const BALANCE_STATUS = Object.freeze({
  OK: 'ok',
  DRIFT: 'drift',
  PAUSED: 'paused',   // a member has a sensor fault, so the balance can't be trusted right now
  WAITING: 'waiting', // not enough history yet
});

const HOUR = 3600000;
const LS = 3; // smoothing half-width in grid steps (chosen on tuning seeds)

/** Members of a group as [{sensorId, role}]. */
export function balanceMembers(group) {
  const out = [];
  for (const id of group.inflows ?? []) out.push({ sensorId: id, role: 'inflow' });
  for (const id of group.outflows ?? []) out.push({ sensorId: id, role: 'outflow' });
  if (group.storage?.sensorId) out.push({ sensorId: group.storage.sensorId, role: 'storage' });
  return out;
}

export function balanceOptions(group) {
  const o = { ...BALANCE_DEFAULTS };
  for (const k of ['tolerance', 'bias', 'windowHours', 'persistHours', 'attributionHours']) {
    if (Number.isFinite(group?.[k])) o[k] = group[k];
  }
  return o;
}

/**
 * Resample every member onto a common time grid (latest good reading in each step; gaps stay gaps).
 * Readings outside the instrument range are dropped.
 */
export function buildGrid(group, readingsById, sensorsById, start, end, stepMs) {
  const n = Math.max(0, Math.floor((end - start) / stepMs) + 1);
  const times = Array.from({ length: n }, (_, k) => end - (n - 1 - k) * stepMs);
  const cols = {};
  for (const { sensorId } of balanceMembers(group)) {
    const rs = readingsById[sensorId] ?? [];
    const range = sensorsById?.[sensorId]?.range;
    const col = new Array(n).fill(null);
    let j = 0, lastTs = -Infinity, lastVal = null;
    for (let k = 0; k < n; k++) {
      const g = times[k];
      while (j < rs.length && rs[j].ts <= g) {
        const r = rs[j++];
        if (Number.isFinite(r.value) && (!range || (r.value >= range.min && r.value <= range.max))) { lastTs = r.ts; lastVal = r.value; }
      }
      // Latest good reading in this step. A missing step stays a gap: holding the previous value
      // would invent volume when a pump has just switched. The coverage rule handles gaps.
      col[k] = lastTs > g - stepMs ? lastVal : null;
    }
    cols[sensorId] = col;
  }
  return { times, cols, stepMs };
}

/**
 * Prefix sums so any window's totals are O(1). A step counts only when every member has data for it,
 * and the level change is taken over exactly the same steps, so gaps never invent volume.
 */
function prepare(group, grid) {
  const { times, cols, stepMs } = grid;
  const n = times.length;
  const stepH = stepMs / HOUR;
  const flowIds = [...(group.inflows ?? []), ...(group.outflows ?? [])];
  const storageId = group.storage?.sensorId;
  const factor = Number(group.storage?.volumePerUnit) || 0;
  const flowsOk = (k) => flowIds.every((id) => cols[id][k] !== null);
  const net = (k) => ((group.inflows ?? []).reduce((a, id) => a + cols[id][k], 0) - (group.outflows ?? []).reduce((a, id) => a + cols[id][k], 0)) * stepH;
  // Level noise is smoothed on the "unexplained volume" C = stored volume - cumulative net flow, which
  // only moves with drift and noise. Smoothing the raw level instead would bend it at pump on/off kinks.
  // Smoothing never crosses a gap.
  const segFlowOk = (k) => flowsOk(k + 1); // step k -> k+1
  let C = null;
  if (storageId) {
    const col = cols[storageId];
    const raw = new Array(n).fill(null);
    let cum = 0;
    for (let k = 0; k < n; k++) {
      if (k > 0) cum += segFlowOk(k - 1) ? net(k) : 0;
      raw[k] = col[k] !== null ? col[k] * factor - cum : null;
    }
    C = new Array(n).fill(null);
    for (let k = 0; k < n; k++) {
      if (raw[k] === null) continue;
      let s = raw[k], c = 1;
      for (let q = k - 1; q >= Math.max(0, k - LS) && segFlowOk(q); q--) if (raw[q] !== null) { s += raw[q]; c++; }
      for (let q = k + 1; q <= Math.min(n - 1, k + LS) && segFlowOk(q - 1); q++) if (raw[q] !== null) { s += raw[q]; c++; }
      C[k] = s / c;
    }
  }
  const segValid = [0];
  const dV = [0];
  const prefix = {};
  for (const id of flowIds) prefix[id] = [0];
  for (let k = 0; k < n - 1; k++) {
    // Each flow reading covers the step that ends at it (exact for interval-average flows).
    const ok = segFlowOk(k) && (!storageId || (C[k] !== null && C[k + 1] !== null));
    segValid.push(segValid[k] + (ok ? 1 : 0));
    dV.push(dV[k] + (ok && storageId ? C[k + 1] - C[k] + net(k + 1) : 0));
    for (const id of flowIds) prefix[id].push(prefix[id][k] + (ok ? cols[id][k + 1] * stepH : 0));
  }
  const inflowAt = (b) => {
    let s = 0, c = 0;
    for (let k = Math.max(0, b - 2); k <= Math.min(n - 1, b + 2); k++) {
      if (!flowsOk(k)) continue;
      s += (group.inflows ?? []).reduce((a, id) => a + cols[id][k], 0); c++;
    }
    return c ? s / c : null;
  };
  return { n, stepH, flowIds, segValid, prefix, dV, storageId, factor, inflowAt };
}

/** Totals over grid indices [a, b] (a < b), using only steps where every member has data. */
function windowTotals(group, P, a, b, minCoverage) {
  const valid = P.segValid[b] - P.segValid[a];
  if (valid / (b - a) < minCoverage) return null;
  const per = {};
  let inSum = 0, outSum = 0;
  for (const id of group.inflows ?? []) { per[id] = P.prefix[id][b] - P.prefix[id][a]; inSum += per[id]; }
  for (const id of group.outflows ?? []) { per[id] = P.prefix[id][b] - P.prefix[id][a]; outSum += per[id]; }
  const dV = P.dV[b] - P.dV[a];
  const hours = valid * P.stepH;
  const throughput = (group.outflows?.length ? (inSum + outSum) / 2 : inSum);
  return { per, inSum, outSum, dV, residual: inSum - outSum - dV, throughput, hours };
}

/**
 * Rolling balance error and the sustained-drift detector over the whole grid. Causal: each point only
 * uses data up to its own time, so the same function serves live evaluation and back-testing.
 * @returns {Array<{idx, ts, rel, flag, run}>} one point per stride, oldest first
 */
export function balanceSeries(group, grid, opts = balanceOptions(group), prevFlag = false) {
  const P = prepare(group, grid);
  const stride = Math.max(1, Math.round((opts.strideMinutes * 60000) / grid.stepMs));
  const w = Math.max(2, Math.round((opts.windowHours * HOUR) / grid.stepMs));
  const persist = Math.max(1, Math.round((opts.persistHours * 60) / opts.strideMinutes));
  const last = P.n - 3; // keep two steps after the boundary for the centred level estimate
  const idx = [];
  for (let b = last; b - w >= 0; b -= stride) idx.unshift(b);
  const out = [];
  let run = 0, runSign = 0, flag = prevFlag;
  for (const b of idx) {
    const t = windowTotals(group, P, b - w, b, opts.minCoverage);
    let rel = null;
    if (t && t.throughput > 1e-9) rel = t.residual / t.throughput;
    if (rel !== null) {
      const ex = rel - opts.bias;
      if (Math.abs(ex) > opts.tolerance) {
        const s = Math.sign(ex);
        run = s === runSign ? run + 1 : 1;
        runSign = s;
      } else { run = 0; runSign = 0; }
      if (!flag && run >= persist) flag = true;
      else if (flag && Math.abs(ex) < opts.clearRatio * opts.tolerance) flag = false;
    }
    out.push({ idx: b, ts: grid.times[b], rel, flag, run });
  }
  return out;
}

/**
 * Which member is drifting? Hourly balance residuals over the last `attributionHours` are compared
 * with what a drift in each member would produce:
 *   - a flow meter whose gain is off by g leaves a residual proportional to that meter's own flow,
 *   - a level transmitter whose zero creeps leaves a residual that does not follow any flow.
 * Each candidate's drift may grow linearly over the window, so all candidates have two parameters.
 * Real process changes move every member, so they change the flows without changing the residual;
 * that variation is what separates the candidates. The best-fitting candidate is the suspect, and
 * the confidence is its share of the likelihood across all candidates (equal priors).
 */
export function attributeDrift(group, grid, endIdx, opts = balanceOptions(group)) {
  const P = prepare(group, grid);
  const block = Math.max(2, Math.round(HOUR / grid.stepMs));
  const maxBlocks = Math.max(3, Math.round(opts.attributionHours));
  const blocks = [];
  for (let b = endIdx; b - block >= 0 && blocks.length < maxBlocks; b -= block) {
    const t = windowTotals(group, P, b - block, b, opts.minCoverage);
    if (!t || t.throughput <= 1e-9) continue;
    const ia = P.inflowAt(b - block), ib = P.inflowAt(b);
    if (ia === null || ib === null) continue;
    blocks.push({
      tau: (grid.times[b] - grid.times[endIdx]) / HOUR, // hours before the end (<= 0)
      dIn: (ib - ia) / t.hours, // inflow change across the block: a transport delay turns it into residual
      e: (t.residual - opts.bias * t.throughput) / t.hours,
      flows: Object.fromEntries(Object.entries(t.per).map(([k, v]) => [k, v / t.hours])),
    });
  }
  if (blocks.length < (group.inflows?.length ?? 0) + (group.outflows?.length ?? 0) + 6) return null;
  // Every member may carry a fixed calibration offset; that is normal and shared by all candidates:
  //   residual = sum over flow meters (±flow × fixed offset) + fixed level creep
  //              + d × (change in inflow)          inlet transport delay: flow measured upstream
  //                                                reaches the tank d hours later
  // Drift means change, so each candidate adds a term that can change over the window:
  //   flow meter:  ±flow × g(t)                  level transmitter:  g(t)
  // The candidate whose growing term explains the residual best is the suspect.
  // The growth is piecewise linear in time (knots every `attributionKnotHours`), so it can follow a
  // ramp that starts, speeds up or levels off. Every candidate gets the same number of parameters.
  const span = Math.max(1, -Math.min(...blocks.map((bk) => bk.tau)));
  const nk = Math.max(2, Math.round(span / opts.attributionKnotHours) + 1);
  const hats = (tau) => {
    const u = ((tau + span) / span) * (nk - 1); // 0 .. nk-1
    return Array.from({ length: nk }, (_, k) => Math.max(0, 1 - Math.abs(u - k)));
  };
  const flowMembers = balanceMembers(group).filter((m) => m.role !== 'storage');
  const cands = [];
  for (const m of balanceMembers(group)) {
    const sgn = m.role === 'inflow' ? 1 : -1;
    const basis = (bk) => {
      const x = m.role === 'storage' ? 1 : sgn * bk.flows[m.sensorId];
      // Fixed offsets of the other members (the candidate's own offset is inside its growth term).
      const fixed = [
        ...(m.role === 'storage' ? [] : [1]),
        ...flowMembers.filter((f) => f.sensorId !== m.sensorId).map((f) => (f.role === 'inflow' ? 1 : -1) * bk.flows[f.sensorId]),
        bk.dIn,
      ];
      return [...fixed, ...hats(bk.tau).map((h) => x * h)];
    };
    const { coef, sse } = leastSquares(blocks.map(basis), blocks.map((bk) => bk.e));
    cands.push({ ...m, coef: coef[coef.length - 1], sse });
  }
  const nParams = flowMembers.length + 1 + nk;
  const minSse = Math.min(...cands.map((x) => x.sse));
  const sigma2 = Math.max(minSse / Math.max(1, blocks.length - nParams), 1e-12);
  let wsum = 0;
  for (const x of cands) { x.weight = Math.exp(-(x.sse - minSse) / (2 * sigma2)); wsum += x.weight; }
  for (const x of cands) x.confidence = x.weight / wsum;
  cands.sort((a, b) => b.confidence - a.confidence);
  return { blocks: blocks.length, candidates: cands, suspect: cands[0] };
}

/** Ordinary least squares via the normal equations (a handful of regressors). */
function leastSquares(X, y) {
  const k = X[0].length;
  const A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  for (let i = 0; i < X.length; i++) {
    for (let r = 0; r < k; r++) {
      for (let c = 0; c < k; c++) A[r][c] += X[i][r] * X[i][c];
      A[r][k] += X[i][r] * y[i];
    }
  }
  for (let r = 0; r < k; r++) A[r][r] += 1e-9 * (A[r][r] || 1); // tiny ridge for stability
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    if (Math.abs(A[c][c]) < 1e-15) continue;
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let q = c; q <= k; q++) A[r][q] -= f * A[c][q];
    }
  }
  const coef = A.map((row, r) => (Math.abs(row[r]) < 1e-15 ? 0 : row[k] / row[r]));
  let sse = 0;
  for (let i = 0; i < X.length; i++) {
    let f = 0;
    for (let r = 0; r < k; r++) f += coef[r] * X[i][r];
    sse += (y[i] - f) ** 2;
  }
  return { coef, sse };
}

export function confidenceLabel(c) {
  if (c >= 0.8) return 'high';
  if (c >= 0.55) return 'medium';
  return 'low';
}

/**
 * How far each member is from the value the other members imply, over the latest window.
 * Inflow: implied = measured - residual. Outflow: implied = measured + residual.
 * Storage: the level change the flows imply.
 */
export function impliedDeviations(group, grid, endIdx, opts = balanceOptions(group)) {
  const P = prepare(group, grid);
  const w = Math.max(2, Math.round((opts.windowHours * HOUR) / grid.stepMs));
  if (endIdx - w < 0) return null;
  const t = windowTotals(group, P, endIdx - w, endIdx, opts.minCoverage);
  if (!t) return null;
  const R = t.residual - opts.bias * t.throughput;
  const rows = [];
  for (const m of balanceMembers(group)) {
    if (m.role === 'storage') {
      const measured = P.factor ? t.dV / P.factor : 0;
      const implied = P.factor ? (t.dV + R) / P.factor : 0;
      rows.push({ ...m, measured, implied, deviation: null, levelRateError: P.factor ? -R / P.factor / t.hours : null, hours: t.hours });
    } else {
      const measured = t.per[m.sensorId];
      const implied = m.role === 'inflow' ? measured - R : measured + R;
      rows.push({ ...m, measured, implied, deviation: implied > 1e-9 ? measured / implied - 1 : null, hours: t.hours });
    }
  }
  return rows;
}

/**
 * Full evaluation of one balance group at `now`.
 * @param {object} group balance group config
 * @param {Record<string, Array<{ts,value}>>} readingsById readings per member, oldest first
 * @param {Record<string, object>} sensorsById sensor config per member (for names, units, ranges)
 * @param {number} now epoch ms
 * @param {{prevStatus?:string, memberFaults?:string[], lookbackHours?:number}} [ctx]
 */
export function evaluateBalance(group, readingsById, sensorsById, now, ctx = {}) {
  const opts = balanceOptions(group);
  const stepMs = opts.stepMinutes * 60000;
  const lookbackH = ctx.lookbackHours ?? Math.max(24, opts.windowHours + opts.persistHours + opts.attributionHours);
  const end = Math.floor(now / stepMs) * stepMs;
  const grid = buildGrid(group, readingsById, sensorsById, end - lookbackH * HOUR, end, stepMs);
  const series = balanceSeries(group, grid, opts, false);
  const latest = [...series].reverse().find((p) => p.rel !== null) ?? null;
  const base = {
    balanceId: group.id, name: group.name, site: group.site,
    tolerance: opts.tolerance, bias: opts.bias, windowHours: opts.windowHours, persistHours: opts.persistHours,
    balanceError: latest ? latest.rel - opts.bias : null,
    series: series.filter((p) => p.rel !== null).map((p) => ({ ts: p.ts, error: p.rel - opts.bias })),
    suspect: null, candidates: [], members: [], sustainedHours: 0, since: null,
  };
  const name = (id) => sensorsById?.[id]?.name ?? id;

  if (ctx.memberFaults?.length) {
    return { ...base, status: BALANCE_STATUS.PAUSED, message: `Mass balance ${group.name} (${group.site}) paused: ${ctx.memberFaults.map(name).join(', ')} ${ctx.memberFaults.length > 1 ? 'have' : 'has'} a sensor fault, so the balance can't be trusted until ${ctx.memberFaults.length > 1 ? 'they are' : 'it is'} fixed.` };
  }
  if (!latest) {
    return { ...base, status: BALANCE_STATUS.WAITING, message: `Mass balance ${group.name} (${group.site}): waiting for ${opts.windowHours} h of readings from every member.` };
  }

  let flag = latest.flag;
  // Hysteresis across evaluations: keep a flagged drift until the error is well inside the tolerance.
  if (!flag && ctx.prevStatus === BALANCE_STATUS.DRIFT && Math.abs(latest.rel - opts.bias) >= opts.clearRatio * opts.tolerance) flag = true;

  // How long has the error been outside the tolerance (same sign)?
  let sinceTs = null;
  for (let k = series.length - 1; k >= 0; k--) {
    const p = series[k];
    if (p.rel === null) continue;
    const ex = p.rel - opts.bias;
    if (Math.abs(ex) > opts.tolerance && Math.sign(ex) === Math.sign(latest.rel - opts.bias)) sinceTs = p.ts; else break;
  }
  const sustainedHours = sinceTs !== null ? (latest.ts - sinceTs) / HOUR + opts.strideMinutes / 60 : 0;
  const attribution = attributeDrift(group, grid, latest.idx, opts);
  const dev = impliedDeviations(group, grid, latest.idx, opts) ?? [];
  const members = dev.map((d) => ({ ...d, name: name(d.sensorId), unit: sensorsById?.[d.sensorId]?.unit ?? '' }));
  const candidates = (attribution?.candidates ?? []).map((c) => ({ sensorId: c.sensorId, role: c.role, name: name(c.sensorId), confidence: c.confidence }));
  let suspect = null;
  if (attribution) {
    const s = attribution.suspect;
    const d = members.find((m) => m.sensorId === s.sensorId);
    suspect = {
      sensorId: s.sensorId, role: s.role, name: name(s.sensorId), unit: sensorsById?.[s.sensorId]?.unit ?? '',
      confidence: s.confidence, confidenceLabel: confidenceLabel(s.confidence),
      deviation: d?.deviation ?? null, levelRateError: d?.levelRateError ?? null,
    };
  }
  const status = flag ? BALANCE_STATUS.DRIFT : BALANCE_STATUS.OK;
  const res = {
    ...base, status, members, candidates, sustainedHours,
    since: sinceTs, suspect: status === BALANCE_STATUS.DRIFT ? suspect : null, likelyMember: suspect,
  };
  res.message = describeBalance(res);
  return res;
}

const pctS = (x, d = 1) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`;

export function describeBalance(r) {
  const where = `${r.name} (${r.site})`;
  const tol = `±${(r.tolerance * 100).toFixed(1)}%`;
  if (r.status === BALANCE_STATUS.DRIFT) {
    const s = r.suspect;
    let who = '';
    if (s) {
      const how = s.role === 'storage'
        ? `its level is creeping by about ${fmt(Math.abs(s.levelRateError ?? 0))} per hour against the flows`
        : `reading about ${pctS(s.deviation ?? 0)} against what the other members imply`;
      who = ` Most likely cause: ${s.name} (${s.sensorId}), ${how} (confidence ${s.confidenceLabel}, ${Math.round(s.confidence * 100)}%).`;
      if (s.confidenceLabel === 'low') who += ' The balance alone can\'t single out one meter here, so check every member.';
    }
    return `CALIBRATION DRIFT SUSPECTED: mass balance ${where} has been out by ${pctS(r.balanceError)} (tolerance ${tol}) for ${r.sustainedHours.toFixed(0)} h.${who} Each meter still passes its own checks; verify against a reference meter or a tank dip before trusting its totals.`;
  }
  return `OK: mass balance ${where} closes within ${tol} (now ${pctS(r.balanceError)}).`;
}

/** Decide what to do in Jira for a balance result. */
export function balanceJiraDecision(res, prev) {
  const open = prev?.issueKey ?? null;
  if (res.status === BALANCE_STATUS.DRIFT && !open) return { action: 'create' };
  if (res.status === BALANCE_STATUS.DRIFT && open && prev?.status !== BALANCE_STATUS.DRIFT) return { action: 'comment' };
  if (res.status === BALANCE_STATUS.DRIFT && open && prev?.suspectId && res.suspect && prev.suspectId !== res.suspect.sensorId) return { action: 'comment' };
  if (res.status === BALANCE_STATUS.OK && open) return { action: 'resolve-comment' };
  return { action: 'none' };
}
