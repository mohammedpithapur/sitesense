// Rovo agent / MCP tool implementations. Each returns plain text the agent can reason over.
import * as svc from './service.js';
import { evaluateSensor, fmtHours } from './core/alerts.js';
import { hoursToThreshold, linearTrend } from './core/forecast.js';
import { assessQuality, qualityScore, fmt, QUALITY } from './core/quality.js';

const DAY = 86400000;

async function resolveOne(deps, query) {
  const matches = await svc.findSensors(deps, query);
  if (!query || matches.length === 0) {
    const all = await deps.store.getSensors();
    return { error: `No sensor matches "${query ?? ''}". Known sensors: ${all.map((s) => `${s.id} (${s.name}, ${s.site})`).join('; ') || 'none yet'}.` };
  }
  if (matches.length > 1) {
    return { error: `"${query}" matches ${matches.length} sensors: ${matches.map((s) => `${s.id} (${s.name}, ${s.site})`).join('; ')}. Ask which one.` };
  }
  return { sensor: matches[0] };
}

export async function sensorStatus(deps, payload = {}) {
  const q = payload.sensor ?? payload.query;
  if (!q) {
    const board = await svc.statusBoard(deps);
    if (!board.length) return 'No sensors are registered yet.';
    const lines = board.map((r) => `${r.id}: ${r.message}${r.issueKey ? ` Jira: ${r.issueKey}.` : ''}`);
    for (const b of await svc.balanceBoard(deps)) lines.push(`${b.id}: ${b.message}${b.issueKey ? ` Jira: ${b.issueKey}.` : ''}`);
    return lines.join('\n');
  }
  const { sensor, error } = await resolveOne(deps, q);
  if (error) return error;
  const now = deps.now();
  const readings = await deps.store.getReadings(sensor.id, now - DAY, now);
  const prev = await deps.store.getState(sensor.id);
  const res = evaluateSensor(sensor, readings, prev, now);
  const lines = [res.message, `Data quality: ${res.quality} (${res.qualityReason})`];
  lines.push(...(await balanceLinesFor(deps, sensor.id)));
  if (prev?.issueKey) lines.push(`Open Jira issue: ${prev.issueKey}.`);
  if (sensor.owner) lines.push(`Owner: ${sensor.owner}.`);
  return lines.join('\n');
}

export async function activeAlerts(deps, payload = {}) {
  let board = await svc.statusBoard(deps);
  if (payload.site) board = board.filter((r) => r.site.toLowerCase().includes(String(payload.site).toLowerCase()));
  const active = board.filter((r) => ['critical', 'warning', 'sensor_fault'].includes(r.state) || (r.forecastHours !== null && r.forecastHours <= 6));
  let balances = await svc.balanceBoard(deps);
  if (payload.site) balances = balances.filter((b) => b.site.toLowerCase().includes(String(payload.site).toLowerCase()));
  const drifting = balances.filter((b) => b.status === 'drift');
  if (!active.length && !drifting.length) return `No active alerts${payload.site ? ` at ${payload.site}` : ''}. ${board.length} sensors are normal${balances.length ? ` and ${balances.length} mass balance(s) close` : ''}.`;
  const lines = active.map((r) => `- ${r.message}${r.issueKey ? ` (Jira ${r.issueKey})` : ''}`);
  for (const b of drifting) lines.push(`- ${b.message}${b.issueKey ? ` (Jira ${b.issueKey})` : ''}`);
  return lines.join('\n');
}

export async function forecast(deps, payload = {}) {
  const { sensor, error } = await resolveOne(deps, payload.sensor ?? payload.query);
  if (error) return error;
  const now = deps.now();
  const hours = Number(payload.hours) > 0 ? Math.min(Number(payload.hours), 72) : 6;
  const readings = await deps.store.getReadings(sensor.id, now - DAY, now);
  const q = assessQuality(readings, sensor.range, now);
  if (q.status !== QUALITY.OK) return `Can't forecast ${sensor.name} reliably: ${q.reason}`;
  const tr = linearTrend(readings, 180);
  if (!tr) return `Not enough recent readings to forecast ${sensor.name}.`;
  const last = readings[readings.length - 1].value;
  const u = sensor.unit ?? '';
  let projected = last + tr.slopePerHour * hours;
  let capNote = '';
  if (sensor.range && (projected > sensor.range.max || projected < sensor.range.min)) {
    projected = Math.min(sensor.range.max, Math.max(sensor.range.min, projected));
    capNote = ' (the end of the instrument range, so it would be full or empty before then)';
  }
  const lines = [
    `${sensor.name} (${sensor.site}) is at ${fmt(last)} ${u}, changing ${tr.slopePerHour >= 0 ? '+' : ''}${fmt(tr.slopePerHour)} ${u}/h over the last 3 hours (fit R² ${tr.r2.toFixed(2)}).`,
    `If the trend holds, it will be about ${fmt(projected)} ${u} in ${hours} h${capNote}.`,
  ];
  for (const [label, limit] of [['warning', sensor.warnHigh ?? sensor.warnLow], ['critical', sensor.critHigh ?? sensor.critLow]]) {
    if (limit === undefined || limit === null) continue;
    const h = hoursToThreshold(readings, limit);
    if (h !== null && h > 0) lines.push(`It reaches the ${label} limit (${fmt(limit)} ${u}) in about ${fmtHours(h)}.`);
  }
  if (tr.r2 < 0.5) lines.push('The trend is noisy, so treat this forecast as rough.');
  return lines.join('\n');
}

export async function dataQuality(deps, payload = {}) {
  const now = deps.now();
  const days = Number(payload.days) > 0 ? Math.min(Number(payload.days), 31) : 7;
  const sensors = await deps.store.getSensors();
  if (!sensors.length) return 'No sensors are registered yet.';
  const rows = [];
  for (const s of sensors) {
    const rs = await deps.store.getReadings(s.id, now - days * DAY, now);
    const expected = (days * DAY) / (5 * 60000);
    const coverage = Math.min(1, rs.length / expected);
    const score = qualityScore(rs, s.range);
    const live = assessQuality(rs, s.range, now);
    rows.push({ s, coverage, score, live });
  }
  rows.sort((a, b) => (a.live.status === 'ok') - (b.live.status === 'ok') || a.score * a.coverage - b.score * b.coverage);
  const lines = [`Data quality over the last ${days} days (expected one reading every 5 min):`];
  for (const r of rows) {
    lines.push(`- ${r.s.id} ${r.s.name} (${r.s.site}): ${Math.round(r.score * 100)}% clean readings, ${Math.round(r.coverage * 100)}% coverage, now ${r.live.status}${r.live.status !== 'ok' ? ` — ${r.live.reason}` : ''}`);
  }
  const bad = rows.filter((r) => r.score < 0.95 || r.coverage < 0.9 || r.live.status !== 'ok');
  const balances = await svc.balanceBoard(deps);
  const drifting = balances.filter((b) => b.status === 'drift' && b.suspect);
  if (balances.length) {
    lines.push('Mass-balance checks (catch slow calibration drift that the checks above cannot see):');
    for (const b of balances) lines.push(`- ${b.message}`);
  }
  const n = bad.length + drifting.filter((b) => !bad.some((r) => r.s.id === b.suspect.sensorId)).length;
  lines.push(n ? `${n} sensor(s) need attention (check the instrument, its calibration or the gateway) before their numbers go into a client report.` : 'All sensors are fit for reporting.');
  return lines.join('\n');
}

export async function publishMonthlyReport(deps, payload = {}) {
  let r;
  try {
    r = await svc.monthlyReport(deps, {
      month: payload.month, client: payload.client || 'All sites', spaceKey: payload.spaceKey, site: payload.site,
    });
  } catch (e) {
    if (e?.code === 'NO_SPACE') return `Not published: ${e.message} Ask the user for the key of a Confluence space they can edit.`;
    throw e;
  }
  const crit = r.stats.filter((s) => s.critHours > 0).map((s) => `${s.name} ${s.critHours.toFixed(1)} h`);
  const summary = [
    `${r.title}: ${r.stats.length} sensors, ${r.alerts.length} alerts.`,
    crit.length ? `Time past critical: ${crit.join(', ')}.` : 'No time past critical limits.',
  ];
  for (const b of r.balances ?? []) {
    summary.push(b.driftHours > 0
      ? `Mass balance ${b.name}: out of tolerance for ${b.driftHours.toFixed(0)} h${b.suspect ? `; ${b.suspect.name} (${b.suspect.sensorId}) suspected of calibration drift` : ''}.`
      : `Mass balance ${b.name}: closed within ±${(b.tolerance * 100).toFixed(1)}% all period.`);
  }
  if (r.page) summary.push(`Published to Confluence: ${r.page.title}${r.page.url ? ` (${r.page.url})` : ''}.`);
  else summary.push('Not published (no space key given). Give a Confluence space key to publish it as a page.');
  return summary.join('\n');
}

export async function explainIssue(deps, payload = {}, getLabels) {
  const key = payload.issueKey ?? payload?.context?.jira?.issueKey;
  if (!key) return 'Which Jira issue? Give an issue key like OPS-12.';
  const labels = await getLabels(key);
  const balanceId = labels.find((l) => l.startsWith('balance-'))?.slice(8);
  if (balanceId) return `${key} is a suspected calibration drift found by the mass-balance check ${balanceId}.\n${await massBalance(deps, { balance: balanceId })}`;
  const sensorId = labels.find((l) => l.startsWith('sensor-'))?.slice(7);
  if (!sensorId) return `${key} wasn't opened by SiteSense, so there's no sensor linked to it.`;
  const base = await sensorStatus(deps, { sensor: sensorId });
  const fc = await forecast(deps, { sensor: sensorId, hours: 4 });
  return `${key} is about sensor ${sensorId}.\n${base}\n${fc}`;
}

/** Balance lines for one sensor: which balances it belongs to and what they say about it. */
async function balanceLinesFor(deps, sensorId) {
  const lines = [];
  for (const b of await svc.balanceBoard(deps)) {
    if (!b.members.some((m) => m.sensorId === sensorId)) continue;
    if (b.status === 'drift' && b.suspect?.sensorId === sensorId) {
      lines.push(`Mass balance ${b.name}: this meter is the most likely cause of a balance that no longer closes (${pctS(b.balanceError)} vs ±${(b.tolerance * 100).toFixed(1)}%, ${b.suspect.confidenceLabel} confidence). Its own checks pass, so this is suspected calibration drift.${b.issueKey ? ` Jira: ${b.issueKey}.` : ''}`);
    } else if (b.status === 'drift') {
      lines.push(`Mass balance ${b.name}: out of tolerance; another member is the more likely cause.`);
    } else {
      lines.push(`Mass balance ${b.name}: ${b.status === 'ok' ? 'closes within tolerance, so this meter agrees with the others' : b.status}.`);
    }
  }
  return lines;
}

const pctS = (x) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);

/** Mass-balance drift check: one balance in detail, or all balances. */
export async function massBalance(deps, payload = {}) {
  let rows = await svc.balanceBoard(deps);
  if (!rows.length) return 'No mass-balance groups are set up. Send a "balances" list with the sensors (see README, Mass-balance groups) to check flow meters against each other.';
  const q = String(payload.balance ?? payload.sensor ?? payload.query ?? '').trim().toLowerCase();
  if (q) {
    rows = rows.filter((b) => b.id.toLowerCase() === q || `${b.name} ${b.site}`.toLowerCase().includes(q) || b.members.some((m) => m.sensorId.toLowerCase() === q));
    if (!rows.length) return `No mass balance matches "${q}".`;
  }
  const lines = [];
  for (const b of rows) {
    lines.push(b.message);
    if (b.memberDetails.length) {
      const w = b.memberDetails[0]?.hours ? `${b.memberDetails[0].hours.toFixed(0)} h` : 'the last window';
      lines.push(`Each member against what the others imply over ${w}:`);
      for (const m of b.memberDetails) {
        lines.push(m.role === 'storage'
          ? `- ${m.sensorId} ${m.name} (level): changed ${fmt(m.measured)} ${m.unit}, flows imply ${fmt(m.implied)} ${m.unit}.`
          : `- ${m.sensorId} ${m.name} (${m.role}): ${fmt(m.measured)} measured vs ${fmt(m.implied)} implied (${pctS(m.deviation)}).`);
      }
    }
    if (b.candidates.length) lines.push(`Likelihood that each member is the one drifting: ${b.candidates.map((c) => `${c.sensorId} ${Math.round(c.confidence * 100)}%`).join(', ')}.`);
    if (b.issueKey) lines.push(`Open Jira issue: ${b.issueKey}.`);
    lines.push(`Members: ${b.members.map((m) => `${m.sensorId} (${m.role})`).join(', ')}.`);
  }
  return lines.join('\n');
}
