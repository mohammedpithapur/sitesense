// Monthly client / management report: stats per sensor + data-quality section,
// rendered as Confluence storage format (XHTML).
import { qualityScore, fmt } from './quality.js';
import { classifyValue, STATE } from './alerts.js';

export function sensorStats(sensor, readings, expectedIntervalMin = 5, periodMs = null) {
  const good = readings.filter((r) => !sensor.range || (r.value >= sensor.range.min && r.value <= sensor.range.max));
  const vals = good.map((r) => r.value);
  const n = vals.length;
  const avg = n ? vals.reduce((a, b) => a + b, 0) / n : null;
  let warnMin = 0, critMin = 0, prev = STATE.NORMAL;
  for (const r of good) {
    const s = classifyValue(r.value, sensor, prev);
    if (s === STATE.WARNING) warnMin += expectedIntervalMin;
    if (s === STATE.CRITICAL) critMin += expectedIntervalMin;
    prev = s;
  }
  let coverage = null;
  if (periodMs) coverage = Math.min(1, (readings.length * expectedIntervalMin * 60000) / periodMs);
  return {
    sensorId: sensor.id,
    name: sensor.name,
    site: sensor.site,
    unit: sensor.unit ?? '',
    count: readings.length,
    min: n ? Math.min(...vals) : null,
    max: n ? Math.max(...vals) : null,
    avg,
    warnHours: warnMin / 60,
    critHours: critMin / 60,
    qualityScore: qualityScore(readings, sensor.range),
    coverage,
  };
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (x) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`);
const pct1 = (x) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(1)}%`);

/**
 * @param {{title:string, periodLabel:string, client:string, stats:Array, alerts:Array, balances?:Array, notes?:string}} r
 */
export function renderReportStorage(r) {
  const rows = r.stats.map((s) => `<tr><td>${esc(s.site)}</td><td>${esc(s.name)}</td><td>${fmt(s.avg)} ${esc(s.unit)}</td><td>${fmt(s.min)} – ${fmt(s.max)}</td><td>${s.warnHours.toFixed(1)} h</td><td>${s.critHours.toFixed(1)} h</td><td>${pct(s.coverage)}</td><td>${pct(s.qualityScore)}</td></tr>`).join('');
  const faultKeys = new Map();
  for (const a of r.alerts) {
    if (a.type !== 'Sensor fault' || !a.sensor) continue;
    const id = String(a.sensor).toLowerCase();
    faultKeys.set(id, [...(faultKeys.get(id) ?? []), a.key]);
  }
  const faultsFor = (s) => faultKeys.get(String(s.sensorId ?? '').toLowerCase()) ?? [];
  const weak = r.stats.filter((s) => s.qualityScore < 0.95 || (s.coverage !== null && s.coverage < 0.9) || faultsFor(s).length);
  const why = (s) => {
    const parts = [];
    if (s.qualityScore < 0.95) parts.push(`only ${pct(s.qualityScore)} of readings were clean`);
    if (s.coverage !== null && s.coverage < 0.9) parts.push(`readings cover ${pct(s.coverage)} of the time it was monitored`);
    const keys = faultsFor(s);
    if (keys.length) parts.push(`a sensor fault was raised (${keys.map(esc).join(', ')})`);
    return parts.join('; ');
  };
  const dq = weak.length
    ? `<ul>${weak.map((s) => `<li><strong>${esc(s.name)}</strong> (${esc(s.site)}): ${why(s)}. Figures for this sensor should be read with care.</li>`).join('')}</ul>`
    : '<p>All sensors met the data-quality bar (95% clean readings, 90% coverage, no sensor faults).</p>';
  const al = r.alerts.length
    ? `<table><tbody><tr><th>Issue</th><th>Sensor</th><th>Type</th><th>Status</th></tr>${r.alerts.map((a) => `<tr><td>${esc(a.key)}</td><td>${esc(a.sensor)}</td><td>${esc(a.type)}</td><td>${esc(a.status)}</td></tr>`).join('')}</tbody></table>`
    : '<p>No alerts were raised in this period.</p>';
  const totalCrit = r.stats.reduce((a, s) => a + s.critHours, 0);
  const faults = r.alerts.filter((a) => a.type === 'Sensor fault').length;
  const drifts = r.alerts.filter((a) => a.type === 'Calibration drift').length;
  const driftNote = drifts ? ` ${drifts} ${drifts === 1 ? 'was a' : 'were'} suspected calibration drift found by the mass-balance check.` : '';
  const summary = `<p>${r.stats.length} sensors monitored for ${esc(r.client)}. ${totalCrit.toFixed(1)} hours spent past critical limits in total. ${r.alerts.length} alerts raised, of which ${faults} were sensor faults kept out of the process-alarm count.${driftNote}</p>`;
  const bal = r.balances ?? [];
  const balSection = bal.length
    ? [
      '<h2>Mass balance (calibration drift)</h2>',
      '<p>Inflow minus outflow should equal the change in tank volume. A balance that stops closing points to a meter drifting out of calibration, even when every meter passes its own checks.</p>',
      `<table><tbody><tr><th>Site</th><th>Balance</th><th>Hours checked</th><th>Typical error</th><th>Worst error</th><th>Tolerance</th><th>Hours flagged as drift</th><th>Now</th></tr>${bal.map((b) => `<tr><td>${esc(b.site)}</td><td>${esc(b.name)}</td><td>${b.hoursChecked.toFixed(0)} h</td><td>${pct1(b.medianError)}</td><td>${pct1(b.maxError)}</td><td>±${pct1(b.tolerance)}</td><td>${b.driftHours.toFixed(0)} h</td><td>${b.status === 'drift' && b.suspect ? `Drift suspected: ${esc(b.suspect.name)} (${esc(b.suspect.sensorId)}), ${esc(b.suspect.confidenceLabel)} confidence` : esc(b.status)}</td></tr>`).join('')}</tbody></table>`,
      bal.some((b) => b.driftHours > 0)
        ? '<p>Totals from a meter suspected of drift (for example monthly feed or discharge volumes) should be checked against a reference before they are billed or reported.</p>'
        : '<p>All balances closed within tolerance, so the flow totals in this report are consistent with each other.</p>',
    ].join('\n')
    : '';
  return [
    `<h1>${esc(r.title)}</h1>`,
    `<p><em>${esc(r.periodLabel)} · generated by SiteSense</em></p>`,
    '<h2>Summary</h2>', summary,
    '<h2>Sensor performance</h2>',
    `<table><tbody><tr><th>Site</th><th>Sensor</th><th>Average</th><th>Range</th><th>Time in warning</th><th>Time in critical</th><th>Coverage</th><th>Clean readings</th></tr>${rows}</tbody></table>`,
    '<h2>Data quality</h2>', dq,
    balSection,
    '<h2>Alerts and follow-up</h2>', al,
    r.notes ? `<h2>Notes</h2><p>${esc(r.notes)}</p>` : '',
  ].join('\n');
}
