import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as svc from '../src/service.js';
import * as act from '../src/actions.js';
import { makeDeps, digester, series, T0, MIN } from './helpers.js';

async function setup(values, { sensor = digester, end = T0 } = {}) {
  const deps = makeDeps(end);
  await svc.ingest({ sensors: [sensor], readings: series(values.length, end, (i) => values[i]).map((r) => ({ sensorId: sensor.id, ...r })) }, deps);
  return deps;
}

test('ingest validates input', async () => {
  const deps = makeDeps();
  await assert.rejects(svc.ingest(null, deps), svc.InputError);
  await assert.rejects(svc.ingest({ sensors: [{ id: 'bad id!', name: 'x', site: 'y' }] }, deps), /Bad sensor id/);
  const r = await svc.ingest({ sensors: [digester], readings: [
    { sensorId: 'DG-02', ts: T0, value: 50 },
    { sensorId: 'DG-02', ts: T0, value: 50 }, // duplicate
    { sensorId: 'UNKNOWN', ts: T0, value: 1 },
    { sensorId: 'DG-02', ts: 'not a date', value: 1 },
    { sensorId: 'DG-02', ts: new Date(T0 + 5 * MIN).toISOString(), value: 51 },
  ] }, deps);
  assert.deepEqual(r, { sensors: 1, stored: 2, rejected: 2 });
});

test('critical creates one issue, then comments, then recovers', async () => {
  const deps = await setup(Array.from({ length: 30 }, (_, i) => 60 + i + Math.sin(i) * 0.3).concat([90.5, 91.8, 93]));
  let res = await svc.evaluateAll(deps);
  assert.equal(res[0].state, 'critical');
  assert.equal(res[0].action, 'create');
  const issue = deps.jira.issues.get('OPS-1');
  assert.equal(issue.priority, 'Highest');
  assert.ok(issue.labels.includes('sensor-DG-02'));
  assert.ok(issue.labels.includes('sitesense-critical'));

  // Same state again: no duplicate issue.
  res = await svc.evaluateAll(deps);
  assert.equal(res[0].action, 'none');
  assert.equal(deps.jira.issues.size, 1);

  // Drop to warning: comment on the same issue.
  deps.clock.now += 5 * MIN;
  await deps.store.addReadings('DG-02', [{ ts: deps.clock.now, value: 84 }]);
  res = await svc.evaluateAll(deps);
  assert.equal(res[0].action, 'comment');
  assert.equal(deps.jira.comments.at(-1).key, 'OPS-1');

  // Back to normal: recovery comment and the issue link is released.
  for (let i = 1; i <= 3; i++) {
    deps.clock.now += 5 * MIN;
    await deps.store.addReadings('DG-02', [{ ts: deps.clock.now, value: 70 }]);
  }
  res = await svc.evaluateAll(deps);
  assert.equal(res[0].state, 'normal');
  assert.equal(res[0].action, 'resolve-comment');
  assert.equal((await deps.store.getState('DG-02')).issueKey, null);
});

test('a broken sensor opens a sensor-fault issue, not a critical alarm', async () => {
  const deps = await setup(Array.from({ length: 30 }, (_, i) => 60 + Math.sin(i)).concat([250]));
  const [r] = await svc.evaluateAll(deps);
  assert.equal(r.state, 'sensor_fault');
  const issue = deps.jira.issues.get(r.issueKey);
  assert.match(issue.summary, /Sensor fault/);
  assert.ok(issue.labels.includes('sitesense-sensor-fault'));
  assert.equal(issue.priority, 'Medium');
});

test('stale sensor is caught by the schedule without new data', async () => {
  const deps = await setup(Array.from({ length: 30 }, (_, i) => 60 + Math.sin(i)));
  await svc.evaluateAll(deps);
  deps.clock.now += 60 * MIN;
  const [r] = await svc.evaluateAll(deps);
  assert.equal(r.state, 'sensor_fault');
  assert.equal(r.quality, 'stale');
});

test('early-warning issue when a rising level will cross the limit soon', async () => {
  const deps = await setup(Array.from({ length: 37 }, (_, i) => 60 + i * 0.4)); // ends 74.4, +4.8/h
  const [r] = await svc.evaluateAll(deps);
  assert.equal(r.state, 'normal');
  assert.equal(r.action, 'create');
  assert.match(deps.jira.issues.get(r.issueKey).summary, /Early warning/);
});

test('rovo actions answer in plain text', async () => {
  const deps = await setup(Array.from({ length: 37 }, (_, i) => 66 + i * 0.4));
  await svc.evaluateAll(deps);
  const status = await act.sensorStatus(deps, { sensor: 'digester 2' });
  assert.match(status, /WARNING: Digester 2 level/);
  assert.match(status, /OPS-1/);
  const alerts = await act.activeAlerts(deps, {});
  assert.match(alerts, /Digester 2/);
  const fc = await act.forecast(deps, { sensor: 'DG-02', hours: 2 });
  assert.match(fc, /critical limit/);
  const none = await act.sensorStatus(deps, { sensor: 'boiler' });
  assert.match(none, /No sensor matches/);
  const dq = await act.dataQuality(deps, { days: 1 });
  assert.match(dq, /DG-02/);
});

test('ambiguous sensor name asks which one', async () => {
  const deps = makeDeps();
  await svc.ingest({ sensors: [digester, { ...digester, id: 'DG-03', name: 'Digester 3 level' }] }, deps);
  const out = await act.forecast(deps, { sensor: 'digester' });
  assert.match(out, /matches 2 sensors/);
});

test('monthly report publishes to Confluence', async () => {
  const deps = await setup(Array.from({ length: 288 }, (_, i) => 60 + Math.sin(i)).concat([92, 94, 95]), { end: Date.UTC(2026, 10, 20) });
  await svc.evaluateAll(deps);
  deps.clock.now = Date.UTC(2026, 11, 2);
  const out = await act.publishMonthlyReport(deps, { month: '2026-11', client: 'Demo Client', spaceKey: 'OPS' });
  assert.match(out, /Demo Client — operations report November 2026/);
  assert.match(out, /Published to Confluence/);
  assert.equal(deps.confluence.pages.length, 1);
  assert.match(deps.confluence.pages[0].storage, /Sensor performance/);
});

test('status board orders worst first', async () => {
  const deps = makeDeps();
  const ok = { ...digester, id: 'A', name: 'A level' };
  const bad = { ...digester, id: 'B', name: 'B level' };
  await svc.ingest({ sensors: [ok, bad], readings: [
    ...series(20, T0, (i) => 50 + Math.sin(i)).map((r) => ({ sensorId: 'A', ...r })),
    ...series(20, T0, (i) => 95 + Math.sin(i)).map((r) => ({ sensorId: 'B', ...r })),
  ] }, deps);
  await svc.evaluateAll(deps);
  const board = await svc.statusBoard(deps);
  assert.deepEqual(board.map((r) => r.id), ['B', 'A']);
});

test('loadDemo fills an empty site and opens the expected issues', async () => {
  const deps = makeDeps(T0);
  const r = await svc.loadDemo(deps);
  assert.ok(r.stored > 1900);
  const board = await svc.statusBoard(deps);
  assert.equal(board.length, 10);
  assert.equal(board[0].id, 'DG-02');
  assert.equal(board[0].state, 'critical');
  const faults = board.filter((b) => b.state === 'sensor_fault').map((b) => b.id).sort();
  assert.deepEqual(faults, ['BUF-01', 'GAS-01', 'LV-S1']);
  // The drifting inlet meter passes every single-sensor check; only the mass balance flags it.
  const fi = board.find((b) => b.id === 'FI-101');
  assert.equal(fi.state, 'normal');
  assert.equal(fi.quality, 'ok');
  assert.equal(fi.drift.balanceId, 'HT-BAL');
  assert.deepEqual(r.driftSuspects, ['FI-101']);
  // 4 single-sensor issues as before, plus 1 calibration-drift issue.
  assert.equal(r.issues.length, 5);
  const drift = [...deps.jira.issues.values()].find((i) => i.labels.includes('sitesense-calibration-drift'));
  assert.match(drift.summary, /\[Calibration drift suspected\] Hydrolysis inlet flow/);
  assert.ok(drift.labels.includes('sensor-FI-101'));
  // Loading again is harmless: same sensors, no duplicate issues.
  const again = await svc.loadDemo(deps);
  assert.equal(again.issues.length, 0);
  assert.equal(deps.jira.issues.size, 5);
});

test('loadDemo refuses to mix demo data into a site with real sensors', async () => {
  const deps = makeDeps(T0);
  await svc.ingest({ sensors: [{ id: 'REAL-1', name: 'Real tank', site: 'Plant' }] }, deps);
  await assert.rejects(svc.loadDemo(deps), /already has 1 real sensor/);
  assert.equal((await deps.store.getSensors()).length, 1);
});

for (const gapHours of [0.7, 5, 30]) {
  test(`loadDemo reloads a demo that went stale ${gapHours} h ago without duplicate issues`, async () => {
    const deps = makeDeps(T0);
    const first = await svc.loadDemo(deps);
    const summary = (b) => b.map((r) => [r.id, r.state, r.issueKey, r.drift?.issueKey ?? null]);
    const before = summary(await svc.statusBoard(deps));

    deps.clock.now = T0 + gapHours * 60 * MIN;
    await svc.evaluateAll(deps); // the scheduled check runs on stale data
    assert.ok((await svc.statusBoard(deps)).every((r) => r.state === 'sensor_fault' || r.state === 'unknown'));

    const again = await svc.loadDemo(deps);
    assert.deepEqual(again.issues, []);
    assert.equal(again.stored, first.stored);
    assert.deepEqual(summary(await svc.statusBoard(deps)), before);
  });
}

test('loadDemo keeps readings when only some demo sensor ids exist', async () => {
  const deps = makeDeps(T0);
  const ts = T0 - 7 * MIN;
  await svc.ingest({ sensors: [{ id: 'DG-02', name: 'Tank', site: 'Plant' }], readings: [{ sensorId: 'DG-02', ts, value: 41 }] }, deps);
  await svc.loadDemo(deps);
  assert.ok((await deps.store.getReadings('DG-02', ts, ts)).some((r) => r.value === 41));
});
