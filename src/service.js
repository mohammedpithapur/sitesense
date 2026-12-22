// Business logic with injected dependencies, so it runs the same on Forge and in tests.
//   deps = { store, jira, confluence, now: () => number, config: { projectKey, issueType } }
import { evaluateSensor, jiraDecision, priorityFor, STATE, fmtHours } from './core/alerts.js';
import { sensorStats, renderReportStorage } from './core/report.js';
import { fmt, QUALITY } from './core/quality.js';
import { evaluateBalance, balanceJiraDecision, balanceMembers, balanceOptions, buildGrid, balanceSeries, BALANCE_STATUS } from './core/balance.js';
import { SENSORS as DEMO_SENSORS, BALANCES as DEMO_BALANCES, BALANCE_HISTORY_DAYS, generate as demoReadings } from './demo/scenario.js';

const HOUR = 3600000;
const MAX_TS = 8.64e15; // the largest time a JavaScript Date can hold
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export class InputError extends Error {}

/** Validate and store a batch posted to the ingest web trigger. */
export async function ingest(payload, deps) {
  if (!payload || typeof payload !== 'object') throw new InputError('Body must be a JSON object.');
  const sensors = Array.isArray(payload.sensors) ? payload.sensors : [];
  const readings = Array.isArray(payload.readings) ? payload.readings : [];
  const balances = Array.isArray(payload.balances) ? payload.balances : [];
  if (sensors.length > 200 || readings.length > 5000 || balances.length > 50) throw new InputError('Batch too large.');

  for (const s of sensors) {
    if (!s || typeof s !== 'object') throw new InputError('Each sensor must be an object.');
    if (!ID_RE.test(s.id ?? '')) throw new InputError(`Bad sensor id: ${s.id}`);
    if (!s.name || !s.site) throw new InputError(`Sensor ${s.id} needs name and site.`);
    await deps.store.upsertSensor(pickSensor(s));
  }
  if (balances.length) {
    const sensorIds = new Set((await deps.store.getSensors()).map((s) => s.id));
    for (const b of balances) await deps.store.upsertBalance(pickBalance(b, sensorIds));
  }

  const bySensor = new Map();
  let rejected = 0;
  for (const r of readings) {
    if (!r || typeof r !== 'object') { rejected++; continue; }
    const ts = typeof r.ts === 'string' ? Date.parse(r.ts) : r.ts;
    if (!ID_RE.test(r.sensorId ?? '') || !(Math.abs(ts) <= MAX_TS) || !Number.isFinite(r.value)) { rejected++; continue; }
    if (!bySensor.has(r.sensorId)) bySensor.set(r.sensorId, []);
    bySensor.get(r.sensorId).push({ ts, value: r.value });
  }
  let stored = 0;
  const known = new Set((await deps.store.getSensors()).map((s) => s.id));
  for (const [id, rs] of bySensor) {
    if (!known.has(id)) { rejected += rs.length; continue; }
    stored += await deps.store.addReadings(id, rs);
  }
  return { sensors: sensors.length, ...(balances.length ? { balances: balances.length } : {}), stored, rejected };
}

/** Validate a mass-balance group. Members must be registered sensors. */
export function pickBalance(b, sensorIds) {
  if (!b || typeof b !== 'object') throw new InputError('Each balance must be an object.');
  if (!ID_RE.test(b.id ?? '')) throw new InputError(`Bad balance id: ${b.id}`);
  if (!b.name || !b.site) throw new InputError(`Balance ${b.id} needs name and site.`);
  const ids = (v, what) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 10) throw new InputError(`Balance ${b.id}: ${what} must be a list of sensor ids.`);
    for (const id of v) if (!sensorIds.has(id)) throw new InputError(`Balance ${b.id}: unknown sensor ${id} in ${what}.`);
    return v.map(String);
  };
  const inflows = ids(b.inflows, 'inflows');
  const outflows = ids(b.outflows, 'outflows');
  let storage;
  if (b.storage) {
    const f = Number(b.storage.volumePerUnit);
    if (!sensorIds.has(b.storage.sensorId)) throw new InputError(`Balance ${b.id}: unknown storage sensor ${b.storage.sensorId}.`);
    if (!(f > 0)) throw new InputError(`Balance ${b.id}: storage.volumePerUnit must be a positive number (volume per level unit).`);
    storage = { sensorId: String(b.storage.sensorId), volumePerUnit: f };
  }
  if (!inflows.length) throw new InputError(`Balance ${b.id} needs at least one inflow.`);
  if (!outflows.length && !storage) throw new InputError(`Balance ${b.id} needs an outflow or a storage level.`);
  const all = [...inflows, ...outflows, ...(storage ? [storage.sensorId] : [])];
  if (new Set(all).size !== all.length) throw new InputError(`Balance ${b.id} lists a sensor twice.`);
  const num = (v, lo, hi, name) => {
    if (v === undefined || v === null || v === '') return undefined;
    const x = Number(v);
    if (!(x >= lo && x <= hi)) throw new InputError(`Balance ${b.id}: ${name} must be between ${lo} and ${hi}.`);
    return x;
  };
  const out = {
    id: b.id, name: String(b.name).slice(0, 80), site: String(b.site).slice(0, 80), inflows, outflows, storage,
    tolerance: num(b.tolerance, 0.001, 0.5, 'tolerance'), bias: num(b.bias, -0.5, 0.5, 'bias'),
    windowHours: num(b.windowHours, 1, 48, 'windowHours'), persistHours: num(b.persistHours, 1, 72, 'persistHours'),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function pickSensor(s) {
  const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
  return {
    id: s.id, name: String(s.name).slice(0, 80), site: String(s.site).slice(0, 80),
    metric: s.metric ? String(s.metric).slice(0, 40) : undefined,
    unit: s.unit ? String(s.unit).slice(0, 12) : '',
    range: s.range ? { min: Number(s.range.min), max: Number(s.range.max) } : undefined,
    warnHigh: num(s.warnHigh), critHigh: num(s.critHigh), warnLow: num(s.warnLow), critLow: num(s.critLow),
    deadband: num(s.deadband) ?? 0,
    owner: s.owner ? String(s.owner).slice(0, 80) : undefined,
  };
}

/** Comment on an issue. Returns false if it no longer exists, so one deleted issue can't stop every check. */
async function commentIfExists(deps, issueKey, lines) {
  try {
    await deps.jira.addComment(issueKey, lines);
    return true;
  } catch (e) {
    if (e?.status === 404) return false;
    throw e;
  }
}

/** Evaluate every sensor and sync Jira. Called by the scheduled trigger. */
export async function evaluateAll(deps) {
  const now = deps.now();
  const sensors = await deps.store.getSensors();
  const results = [];
  for (const sensor of sensors) {
    const readings = await deps.store.getReadings(sensor.id, now - 24 * HOUR, now);
    const prev = await deps.store.getState(sensor.id);
    const res = evaluateSensor(sensor, readings, prev, now);
    const decision = jiraDecision(res, prev?.issueKey ?? null);
    let issueKey = prev?.issueKey ?? null;
    let action = decision.action;
    if (action === 'comment' && !(await commentIfExists(deps, issueKey, [`State changed from ${res.prevState} to ${res.state}.`, res.message]))) {
      action = 'create';
    }

    if (action === 'create') {
      issueKey = await deps.jira.createIssue({
        projectKey: deps.config.projectKey,
        issueType: deps.config.issueType ?? 'Task',
        summary: summaryFor(sensor, res, decision.forecast),
        description: detailLines(sensor, res),
        priority: priorityFor(res.state, decision.forecast),
        labels: ['sitesense', `sitesense-${decision.forecast ? 'forecast' : res.state.replace('_', '-')}`, `sensor-${sensor.id}`],
      });
    } else if (action === 'resolve-comment') {
      await commentIfExists(deps, issueKey, [`Back to normal. ${res.message}`, 'SiteSense will open a new issue if this sensor alarms again.']);
      issueKey = null;
    }

    await deps.store.setState(sensor.id, {
      state: res.state,
      issueKey,
      since: res.changed ? now : prev?.since ?? now,
      value: res.value,
      quality: res.quality,
      forecastHours: res.forecastHours,
      message: res.message,
      evaluatedAt: now,
    });
    results.push({ ...res, issueKey, action });
  }
  results.push(...(await evaluateBalances(deps, sensors, results, now)));
  return results;
}

/** Mass-balance drift check for every balance group. Runs after the single-sensor checks. */
async function evaluateBalances(deps, sensors, sensorResults, now) {
  const groups = await deps.store.getBalances();
  if (!groups.length) return [];
  const byId = Object.fromEntries(sensors.map((s) => [s.id, s]));
  const live = Object.fromEntries(sensorResults.map((r) => [r.sensorId, r]));
  const out = [];
  for (const group of groups) {
    const o = balanceOptions(group);
    const lookbackHours = Math.max(24, o.windowHours + o.persistHours + o.attributionHours);
    const members = balanceMembers(group);
    const readingsById = {};
    for (const m of members) readingsById[m.sensorId] = await deps.store.getReadings(m.sensorId, now - lookbackHours * HOUR, now);
    const memberFaults = members.filter((m) => !live[m.sensorId] || live[m.sensorId].quality !== QUALITY.OK).map((m) => m.sensorId);
    const prev = await deps.store.getBalanceState(group.id);
    const res = evaluateBalance(group, readingsById, byId, now, { prevStatus: prev?.status, memberFaults, lookbackHours });
    const decision = balanceJiraDecision(res, prev);
    let issueKey = prev?.issueKey ?? null;
    const suspect = res.suspect ? byId[res.suspect.sensorId] : null;
    let action = decision.action;
    if (action === 'comment' && !(await commentIfExists(deps, issueKey, ['Mass-balance update.', res.message]))) {
      if (res.status === BALANCE_STATUS.DRIFT) action = 'create';
      else issueKey = null;
    }
    if (action === 'create') {
      issueKey = await deps.jira.createIssue({
        projectKey: deps.config.projectKey,
        issueType: deps.config.issueType ?? 'Task',
        summary: `[Calibration drift suspected] ${suspect ? `${suspect.name} at ${suspect.site}` : group.name} (${group.name})`.slice(0, 250),
        description: balanceDetailLines(group, res, byId),
        priority: 'Medium',
        labels: ['sitesense', 'sitesense-calibration-drift', `balance-${group.id}`, ...(suspect ? [`sensor-${suspect.id}`] : [])],
      });
    } else if (action === 'resolve-comment') {
      await commentIfExists(deps, issueKey, [`Balance closes again. ${res.message}`, 'SiteSense will open a new issue if the balance drifts again.']);
      issueKey = null;
    }
    const changed = res.status !== (prev?.status ?? BALANCE_STATUS.OK);
    await deps.store.setBalanceState(group.id, {
      status: res.status, issueKey, since: changed ? now : prev?.since ?? now,
      balanceError: res.balanceError, tolerance: res.tolerance, sustainedHours: res.sustainedHours,
      suspectId: res.suspect?.sensorId ?? null, suspect: res.suspect, likelyMember: res.likelyMember,
      members: res.members, candidates: res.candidates, message: res.message,
      series: res.series.slice(-48), evaluatedAt: now,
    });
    out.push({
      kind: 'balance', balanceId: group.id, sensorId: res.suspect?.sensorId ?? null, state: res.status,
      changed, message: res.message, suspect: res.suspect, issueKey, action,
    });
  }
  return out;
}

function balanceDetailLines(group, res, byId) {
  const pct = (x) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
  const lines = [res.message, 'What the other members imply, over the last ' + `${res.windowHours} h:`];
  for (const m of res.members) {
    if (m.role === 'storage') lines.push(`- ${m.name} (${m.sensorId}, level): changed ${fmt(m.measured)} ${m.unit}; flows imply ${fmt(m.implied)} ${m.unit}.`);
    else lines.push(`- ${m.name} (${m.sensorId}, ${m.role}): measured ${fmt(m.measured)} ${byId[m.sensorId]?.unit?.replace('/h', '') ?? ''}, others imply ${fmt(m.implied)} (${pct(m.deviation)}).`);
  }
  lines.push(`Which member is drifting: ${res.candidates.map((c) => `${c.sensorId} ${Math.round(c.confidence * 100)}%`).join(', ')}.`);
  lines.push('This is a calibration problem, not a process alarm. The meter still passes its own checks (fresh, in range, no spikes), so only the balance shows it. Check it against a reference or clamp-on meter, or a tank dip, and recalibrate. Until then, read totals from this meter with care.');
  lines.push('Opened automatically by SiteSense (mass-balance drift check).');
  return lines;
}

/** Snapshot of all balance groups for the dashboard and the Rovo agent. */
export async function balanceBoard(deps) {
  const groups = await deps.store.getBalances();
  const rows = [];
  for (const g of groups) {
    const st = await deps.store.getBalanceState(g.id);
    rows.push({
      id: g.id, name: g.name, site: g.site, members: balanceMembers(g),
      status: st?.status ?? 'waiting', balanceError: st?.balanceError ?? null,
      tolerance: st?.tolerance ?? balanceOptions(g).tolerance, sustainedHours: st?.sustainedHours ?? 0,
      suspect: st?.suspect ?? null, candidates: st?.candidates ?? [], memberDetails: st?.members ?? [],
      issueKey: st?.issueKey ?? null, message: st?.message ?? 'Not evaluated yet.', series: st?.series ?? [],
      evaluatedAt: st?.evaluatedAt ?? null,
    });
  }
  const order = { drift: 0, paused: 1, waiting: 2, ok: 3 };
  rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  return rows;
}

function summaryFor(sensor, res, forecast) {
  if (forecast) return `[Early warning] ${sensor.name} at ${sensor.site} trending to limit in ~${fmtHours(res.forecastHours)}`;
  const label = { critical: 'CRITICAL', warning: 'Warning', sensor_fault: 'Sensor fault' }[res.state];
  const v = res.value !== null && res.state !== STATE.SENSOR_FAULT ? ` (${fmt(res.value)} ${sensor.unit ?? ''})`.trimEnd() : '';
  return `[${label}] ${sensor.name} at ${sensor.site}${v}`.slice(0, 250);
}

function detailLines(sensor, res) {
  const lines = [res.message];
  if (res.state === STATE.SENSOR_FAULT) {
    lines.push('This is a sensor/data problem, not a confirmed process problem. Check the instrument, wiring or gateway before acting on the process.');
  }
  lines.push(`Limits: warning ${fmt(sensor.warnHigh ?? sensor.warnLow)} / critical ${fmt(sensor.critHigh ?? sensor.critLow)} ${sensor.unit ?? ''}.`);
  if (sensor.owner) lines.push(`Owner: ${sensor.owner}.`);
  lines.push('Opened automatically by SiteSense.');
  return lines;
}

/** Snapshot of all sensors for the dashboard and the Rovo agent. */
export async function statusBoard(deps) {
  const sensors = await deps.store.getSensors();
  const rows = [];
  for (const s of sensors) {
    const st = await deps.store.getState(s.id);
    rows.push({
      id: s.id, name: s.name, site: s.site, unit: s.unit,
      state: st?.state ?? 'unknown', value: st?.value ?? null, quality: st?.quality ?? 'no_data',
      forecastHours: st?.forecastHours ?? null, issueKey: st?.issueKey ?? null,
      message: st?.message ?? 'Not evaluated yet.', evaluatedAt: st?.evaluatedAt ?? null,
    });
  }
  // Mark meters that a mass balance suspects of drifting. Their own state stays as it is.
  for (const b of await balanceBoard(deps)) {
    if (b.status !== 'drift' || !b.suspect) continue;
    const row = rows.find((r) => r.id === b.suspect.sensorId);
    if (row) row.drift = { balanceId: b.id, balanceName: b.name, confidence: b.suspect.confidence, deviation: b.suspect.deviation, issueKey: b.issueKey };
  }
  const order = { critical: 0, warning: 1, sensor_fault: 2, unknown: 3, normal: 4 };
  rows.sort((a, b) => order[a.state] - order[b.state] || a.site.localeCompare(b.site));
  return rows;
}

/** Find sensors by id, name or site (fuzzy, case-insensitive). */
export async function findSensors(deps, query) {
  const q = String(query ?? '').trim().toLowerCase();
  const all = await deps.store.getSensors();
  if (!q) return all;
  const exact = all.filter((s) => s.id.toLowerCase() === q);
  if (exact.length) return exact;
  const words = q.split(/\s+/);
  return all.filter((s) => {
    const hay = `${s.id} ${s.name} ${s.site} ${s.metric ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export async function sensorHistory(deps, sensorId, hours = 24) {
  const now = deps.now();
  return deps.store.getReadings(sensorId, now - hours * HOUR, now);
}

/** Build the monthly report data and (optionally) publish it to Confluence. */
export async function monthlyReport(deps, { month, client = 'All sites', spaceKey, site } = {}) {
  const { from, to, label } = monthRange(month, deps.now());
  let sensors = await deps.store.getSensors();
  if (site) sensors = sensors.filter((s) => s.site.toLowerCase() === String(site).toLowerCase());
  const stats = [];
  for (const s of sensors) {
    const rs = await deps.store.getReadings(s.id, from, to);
    // Coverage counts from when the sensor started reporting in this period, so a sensor
    // added mid-month (or a freshly loaded demo plant) isn't flagged for the days before it existed.
    const end = Math.min(to, deps.now());
    const start = rs.length ? Math.max(from, rs[0].ts) : from;
    stats.push(sensorStats(s, rs, 5, Math.max(end - start, 5 * 60000)));
  }
  const alerts = deps.jira?.searchAlerts ? await deps.jira.searchAlerts(from, to) : [];
  const balances = await balanceMonthStats(deps, sensors, from, Math.min(to, deps.now()));
  const title = `${client} — operations report ${label}`;
  const storage = renderReportStorage({ title, periodLabel: label, client, stats, alerts, balances });
  let page = null;
  if (spaceKey && deps.confluence) page = await deps.confluence.createPage(spaceKey, title, storage);
  return { title, label, stats, alerts, balances, storage, page };
}

/** Mass-balance figures for the report period: how well each balance closed and how long it drifted. */
async function balanceMonthStats(deps, sensors, from, to) {
  const inScope = new Set(sensors.map((s) => s.id));
  const groups = (await deps.store.getBalances()).filter((g) => balanceMembers(g).every((m) => inScope.has(m.sensorId)));
  const byId = Object.fromEntries(sensors.map((s) => [s.id, s]));
  const out = [];
  for (const g of groups) {
    const o = balanceOptions(g);
    const readingsById = {};
    for (const m of balanceMembers(g)) readingsById[m.sensorId] = await deps.store.getReadings(m.sensorId, from, to);
    const step = o.stepMinutes * 60000;
    const grid = buildGrid(g, readingsById, byId, Math.ceil(from / step) * step, Math.floor(to / step) * step, step);
    const series = balanceSeries(g, grid, o).filter((p) => p.rel !== null);
    const errs = series.map((p) => Math.abs(p.rel - o.bias)).sort((a, b) => a - b);
    const st = await deps.store.getBalanceState(g.id);
    out.push({
      id: g.id, name: g.name, site: g.site, tolerance: o.tolerance,
      hoursChecked: series.length * (o.strideMinutes / 60),
      medianError: errs.length ? errs[Math.floor(errs.length / 2)] : null,
      maxError: errs.length ? errs[errs.length - 1] : null,
      driftHours: series.filter((p) => p.flag).length * (o.strideMinutes / 60),
      status: st?.status ?? 'waiting', suspect: st?.suspect ?? null,
    });
  }
  return out;
}

export function monthRange(month, now) {
  let y, m;
  if (month && /^\d{4}-\d{2}$/.test(month)) { [y, m] = month.split('-').map(Number); m -= 1; }
  else { const d = new Date(now); y = d.getUTCFullYear(); m = d.getUTCMonth(); }
  const from = Date.UTC(y, m, 1);
  const to = Date.UTC(y, m + 1, 1) - 1;
  const label = new Date(from).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { from, to, label };
}

/**
 * Load the synthetic demo plant (10 sensors and one mass-balance group) and evaluate it, so judges and
 * new users can see SiteSense working without sending any data. Refuses if the site already
 * has sensors that aren't part of the demo, so it never mixes fake readings into real ones.
 * If the whole demo plant is already there, this reloads it: old demo readings are cleared so the two
 * runs don't mix, and sensor states stay, so open issues are reused.
 */
export async function loadDemo(deps) {
  const demoIds = new Set(DEMO_SENSORS.map((s) => s.id));
  const existing = await deps.store.getSensors();
  const real = existing.filter((s) => !demoIds.has(s.id));
  if (real.length) {
    throw new InputError(`SiteSense already has ${real.length} real sensor(s), so the demo plant was not loaded.`);
  }
  const now = deps.now();
  if (existing.length === demoIds.size) {
    const from = now - BALANCE_HISTORY_DAYS * 24 * HOUR;
    await Promise.all(existing.map((s) => deps.store.clearReadings(s.id, from, now)));
  }
  const readings = demoReadings(now, 288);
  const result = await ingest({ sensors: DEMO_SENSORS, balances: DEMO_BALANCES, readings: readings.slice(0, 5000) }, deps);
  const evals = await evaluateAll(deps);
  return {
    ...result,
    issues: evals.filter((e) => e.action === 'create').map((e) => e.issueKey),
    driftSuspects: evals.filter((e) => e.kind === 'balance' && e.state === 'drift').map((e) => e.sensorId),
  };
}
