import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessQuality, qualityScore, QUALITY } from '../src/core/quality.js';
import { linearTrend, hoursToThreshold } from '../src/core/forecast.js';
import { classifyValue, evaluateSensor, jiraDecision, STATE } from '../src/core/alerts.js';
import { sensorStats, renderReportStorage } from '../src/core/report.js';
import { T0, MIN, digester, series } from './helpers.js';

const noisy = (i) => 50 + Math.sin(i) * 0.8;

test('healthy readings pass quality', () => {
  const rs = series(30, T0, noisy);
  assert.equal(assessQuality(rs, digester.range, T0).status, QUALITY.OK);
});

test('no readings => no_data', () => {
  assert.equal(assessQuality([], digester.range, T0).status, QUALITY.NO_DATA);
});

test('stale reading detected', () => {
  const rs = series(30, T0 - 45 * MIN, noisy);
  const q = assessQuality(rs, digester.range, T0);
  assert.equal(q.status, QUALITY.STALE);
  assert.match(q.reason, /45 min old/);
});

test('flatline detected', () => {
  const rs = series(30, T0, (i) => (i < 15 ? noisy(i) : 63.2));
  assert.equal(assessQuality(rs, digester.range, T0).status, QUALITY.FLATLINE);
});

test('out of range detected and last good kept', () => {
  const rs = series(30, T0, (i) => (i === 29 ? 140 : noisy(i)));
  const q = assessQuality(rs, digester.range, T0);
  assert.equal(q.status, QUALITY.OUT_OF_RANGE);
  assert.ok(Math.abs(q.lastGood.value - noisy(28)) < 1e-9);
});

test('spike detected', () => {
  const rs = series(30, T0, (i) => (i === 29 ? 75 : noisy(i)));
  assert.equal(assessQuality(rs, digester.range, T0).status, QUALITY.SPIKE);
});

test('a step change that holds is real, not a spike', () => {
  const rs = series(30, T0, (i) => (i < 27 ? noisy(i) : 70 + i * 0.01));
  assert.equal(assessQuality(rs, digester.range, T0).status, QUALITY.OK);
});

test('a steady ramp is not a spike', () => {
  const rs = series(40, T0, (i) => 40 + i * 0.8);
  assert.equal(assessQuality(rs, digester.range, T0).status, QUALITY.OK);
});

test('quality score counts bad readings', () => {
  const rs = series(20, T0, (i) => (i % 10 === 5 ? 150 : 50));
  assert.equal(qualityScore(rs, digester.range), 0.9);
});

test('linear trend slope per hour', () => {
  const rs = series(37, T0, (i) => 50 + i * 0.5); // +0.5 per 5 min = +6/h
  const tr = linearTrend(rs, 180);
  assert.ok(Math.abs(tr.slopePerHour - 6) < 1e-6);
  assert.ok(tr.r2 > 0.99);
});

test('hours to threshold', () => {
  const rs = series(37, T0, (i) => 50 + i * 0.5); // ends at 68, +6/h
  const h = hoursToThreshold(rs, 80);
  assert.ok(Math.abs(h - 2) < 1e-6);
  assert.equal(hoursToThreshold(rs, 40), null); // wrong direction
});

test('classification with deadband hysteresis', () => {
  assert.equal(classifyValue(91, digester), STATE.CRITICAL);
  assert.equal(classifyValue(85, digester), STATE.WARNING);
  assert.equal(classifyValue(89, digester, STATE.CRITICAL), STATE.CRITICAL); // within deadband
  assert.equal(classifyValue(87, digester, STATE.CRITICAL), STATE.WARNING);
  assert.equal(classifyValue(79, digester, STATE.WARNING), STATE.WARNING);
  assert.equal(classifyValue(77, digester, STATE.WARNING), STATE.NORMAL);
});

test('low limits work too', () => {
  const ph = { id: 'PH', name: 'pH', site: 'S', range: { min: 0, max: 14 }, warnLow: 6.5, critLow: 6.0, deadband: 0.1 };
  assert.equal(classifyValue(5.9, ph), STATE.CRITICAL);
  assert.equal(classifyValue(6.4, ph), STATE.WARNING);
  assert.equal(classifyValue(7, ph), STATE.NORMAL);
});

test('sensor fault is not a process alarm', () => {
  const rs = series(30, T0, (i) => (i === 29 ? 140 : 85));
  const r = evaluateSensor(digester, rs, null, T0);
  assert.equal(r.state, STATE.SENSOR_FAULT);
  assert.match(r.message, /unreliable/);
});

test('warning includes a forecast to critical', () => {
  const rs = series(37, T0, (i) => 66 + i * 0.4); // ends 80.4, +4.8/h
  const r = evaluateSensor(digester, rs, null, T0);
  assert.equal(r.state, STATE.WARNING);
  assert.ok(r.forecastHours > 1.8 && r.forecastHours < 2.1);
  assert.match(r.message, /reaches the critical limit/);
});

test('jira decisions', () => {
  assert.deepEqual(jiraDecision({ state: 'critical', changed: true, forecastHours: null }, null), { action: 'create' });
  assert.deepEqual(jiraDecision({ state: 'critical', changed: false, forecastHours: null }, 'OPS-1'), { action: 'none' });
  assert.deepEqual(jiraDecision({ state: 'warning', changed: true, forecastHours: null }, 'OPS-1'), { action: 'comment' });
  assert.deepEqual(jiraDecision({ state: 'normal', changed: true, forecastHours: null }, 'OPS-1'), { action: 'resolve-comment' });
  assert.deepEqual(jiraDecision({ state: 'normal', changed: false, forecastHours: 3 }, null), { action: 'create', forecast: true });
  assert.deepEqual(jiraDecision({ state: 'normal', changed: false, forecastHours: 9 }, null), { action: 'none' });
});

test('report stats and rendering escape HTML', () => {
  const rs = series(288, T0, (i) => (i < 24 ? 92 : i < 48 ? 84 : 60));
  const st = sensorStats(digester, rs, 5, 86400000);
  assert.equal(st.critHours, 2);
  assert.equal(st.warnHours, 2);
  assert.ok(Math.abs(st.coverage - 1) < 1e-9);
  const html = renderReportStorage({ title: 'A <b> & co', periodLabel: 'Dec 2026', client: 'X', stats: [st], alerts: [] });
  assert.match(html, /A &lt;b&gt; &amp; co/);
  assert.match(html, /No alerts were raised/);
});

test('report data-quality section flags only sensors with real problems', () => {
  const good = { sensorId: 'DG-01', name: 'Digester 1 level', site: 'North', unit: '%', min: 1, max: 2, avg: 1.5, warnHours: 0, critHours: 0, qualityScore: 1, coverage: 0.99 };
  const stuck = { ...good, sensorId: 'BUF-01', name: 'Buffer tank level' };
  const gappy = { ...good, sensorId: 'GAS-01', name: 'Biogas flow', coverage: 0.5 };
  const html = renderReportStorage({ title: 'T', periodLabel: 'Dec 2026', client: 'X', stats: [good, stuck, gappy],
    alerts: [{ key: 'OPS-2', sensor: 'buf-01', type: 'Sensor fault', status: 'To Do' }] });
  const dq = html.split('Data quality')[1].split('<h2>')[0];
  assert.doesNotMatch(dq, /Digester 1 level/);
  assert.match(dq, /Buffer tank level.*a sensor fault was raised \(OPS-2\)/);
  assert.match(dq, /Biogas flow.*readings cover 50% of the time it was monitored/);
  const clean = renderReportStorage({ title: 'T', periodLabel: 'Dec 2026', client: 'X', stats: [good], alerts: [] });
  assert.match(clean, /All sensors met the data-quality bar/);
});
