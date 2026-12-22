import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGrid, balanceSeries, attributeDrift, evaluateBalance, balanceJiraDecision, balanceOptions, BALANCE_STATUS } from '../src/core/balance.js';
import { assessQuality, QUALITY } from '../src/core/quality.js';
import { simulatePlant, HOUR } from '../scripts/lib/balance-sim.mjs';
import * as svc from '../src/service.js';
import * as act from '../src/actions.js';
import { SENSORS, BALANCES, generate } from '../src/demo/scenario.js';
import { makeDeps, T0 } from './helpers.js';

const STEP = 5 * 60000;
const byId = (sim) => Object.fromEntries(sim.sensors.map((s) => [s.id, s]));
const flagsOf = (sim, opts = balanceOptions({})) => {
  const grid = buildGrid(sim.group, sim.readings, byId(sim), sim.start, sim.end, STEP);
  return { grid, series: balanceSeries(sim.group, grid, opts) };
};

test('balance closes on a healthy plant, including real process changes', () => {
  for (const seed of [11, 12, 13]) {
    for (const process of ['normal', 'changes']) {
      const sim = simulatePlant(seed, { noise: 'medium', process });
      const { series } = flagsOf(sim);
      assert.ok(series.length > 100);
      assert.ok(series.every((p) => !p.flag), `seed ${seed} ${process} falsely flagged`);
    }
  }
});

test('a slow 5% drift is flagged after it starts, while each meter still looks healthy', () => {
  const sim = simulatePlant(21, { noise: 'low', process: 'normal', drift: { size: 0.05 } });
  const { series } = flagsOf(sim);
  const first = series.find((p) => p.flag);
  assert.ok(first, 'drift not detected');
  assert.ok(first.ts > sim.drift.startTs, 'flagged before the drift began');
  // Single-sensor checks pass on the drifting meter at the end.
  const rs = sim.readings[sim.drift.sensorId].filter((r) => r.ts > sim.end - 24 * HOUR);
  const sensor = sim.sensors.find((s) => s.id === sim.drift.sensorId);
  assert.equal(assessQuality(rs, sensor.range, sim.end).status, QUALITY.OK);
});

test('a drift smaller than the tolerance is not flagged', () => {
  const sim = simulatePlant(31, { noise: 'low', process: 'normal', drift: { size: 0.005 }, ideal: true });
  assert.ok(flagsOf(sim).series.every((p) => !p.flag));
});

test('persistence rule: a short excursion is not enough', () => {
  const sim = simulatePlant(41, { noise: 'low', process: 'normal', ideal: true });
  // Add a 4-hour, +10% error on the outlet meter (e.g. a temporary air pocket) and nothing else.
  const mid = sim.start + 3 * 24 * HOUR;
  sim.readings['FI-OUT'] = sim.readings['FI-OUT'].map((r) => (r.ts > mid && r.ts <= mid + 4 * HOUR ? { ...r, value: r.value * 1.1 } : r));
  assert.ok(flagsOf(sim).series.every((p) => !p.flag));
});

test('attribution names the drifting meter on clean data', () => {
  let right = 0, n = 0;
  for (const seed of [2, 3, 6, 10, 11, 17]) {
    const sim = simulatePlant(seed, { noise: 'none', process: 'normal', drift: { size: seed % 2 ? 0.05 : -0.05 }, ideal: true });
    const { grid, series } = flagsOf(sim);
    const p = series.find((q) => q.flag && q.ts >= sim.drift.startTs);
    if (!p) continue;
    n++;
    const a = attributeDrift(sim.group, grid, p.idx, balanceOptions({}));
    if (a.suspect.sensorId === sim.drift.sensorId) right++;
    const sum = a.candidates.reduce((s, c) => s + c.confidence, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, 'confidences must sum to 1');
  }
  assert.ok(n >= 5 && right / n >= 0.8, `named ${right}/${n}`);
});

test('evaluateBalance pauses when a member has a sensor fault, and waits without data', () => {
  const [g] = BALANCES;
  const sensorsById = Object.fromEntries(SENSORS.map((s) => [s.id, s]));
  const paused = evaluateBalance(g, {}, sensorsById, T0, { memberFaults: ['FI-102'] });
  assert.equal(paused.status, BALANCE_STATUS.PAUSED);
  assert.match(paused.message, /Hydrolysis outlet flow has a sensor fault/);
  assert.equal(evaluateBalance(g, {}, sensorsById, T0).status, BALANCE_STATUS.WAITING);
});

test('demo plant: balance flags FI-101 with its deviation and confidence', () => {
  const rs = generate(T0, 288);
  const readingsById = {};
  for (const r of rs) (readingsById[r.sensorId] ??= []).push(r);
  const sensorsById = Object.fromEntries(SENSORS.map((s) => [s.id, s]));
  const res = evaluateBalance(BALANCES[0], readingsById, sensorsById, T0);
  assert.equal(res.status, BALANCE_STATUS.DRIFT);
  assert.equal(res.suspect.sensorId, 'FI-101');
  assert.ok(res.suspect.deviation > 0.03 && res.suspect.deviation < 0.06, `deviation ${res.suspect.deviation}`);
  assert.equal(res.suspect.confidenceLabel, 'high');
  assert.match(res.message, /CALIBRATION DRIFT SUSPECTED/);
});

test('Jira decisions for a balance', () => {
  assert.equal(balanceJiraDecision({ status: 'drift', suspect: { sensorId: 'A' } }, null).action, 'create');
  assert.equal(balanceJiraDecision({ status: 'drift', suspect: { sensorId: 'A' } }, { status: 'drift', issueKey: 'OPS-1', suspectId: 'A' }).action, 'none');
  assert.equal(balanceJiraDecision({ status: 'drift', suspect: { sensorId: 'B' } }, { status: 'drift', issueKey: 'OPS-1', suspectId: 'A' }).action, 'comment');
  assert.equal(balanceJiraDecision({ status: 'paused' }, { status: 'drift', issueKey: 'OPS-1' }).action, 'none');
  assert.equal(balanceJiraDecision({ status: 'ok' }, { status: 'drift', issueKey: 'OPS-1' }).action, 'resolve-comment');
});

test('ingest validates balance groups', async () => {
  const deps = makeDeps();
  const sensors = SENSORS.filter((s) => ['FI-101', 'FI-102', 'LT-101'].includes(s.id));
  await assert.rejects(svc.ingest({ sensors, balances: [{ ...BALANCES[0], inflows: ['NOPE'] }] }, deps), /unknown sensor NOPE/);
  await assert.rejects(svc.ingest({ sensors, balances: [{ ...BALANCES[0], storage: { sensorId: 'LT-101', volumePerUnit: 0 } }] }, deps), /volumePerUnit/);
  await assert.rejects(svc.ingest({ sensors, balances: [{ ...BALANCES[0], tolerance: 2 }] }, deps), /tolerance/);
  await assert.rejects(svc.ingest({ sensors, balances: [{ ...BALANCES[0], outflows: ['FI-101'] }] }, deps), /twice/);
  const r = await svc.ingest({ sensors, balances: BALANCES }, deps);
  assert.equal(r.balances, 1);
  assert.equal((await deps.store.getBalances())[0].storage.volumePerUnit, 4);
});

test('Rovo actions and the monthly report show the drift finding', async () => {
  const deps = makeDeps(T0);
  await svc.loadDemo(deps);
  const mb = await act.massBalance(deps, {});
  assert.match(mb, /CALIBRATION DRIFT SUSPECTED/);
  assert.match(mb, /FI-101 Hydrolysis inlet flow \(inflow\): .* measured vs .* implied \(\+4\.\d%\)/);
  assert.match(await act.massBalance(deps, { balance: 'FI-102' }), /Hydrolysis tank balance/);
  assert.match(await act.activeAlerts(deps, {}), /CALIBRATION DRIFT SUSPECTED/);
  const st = await act.sensorStatus(deps, { sensor: 'FI-101' });
  assert.match(st, /^OK: Hydrolysis inlet flow/);
  assert.match(st, /most likely cause of a balance that no longer closes/);
  assert.match(await act.dataQuality(deps, { days: 1 }), /Mass-balance checks/);
  const issue = [...deps.jira.issues.values()].find((i) => i.labels.includes('sitesense-calibration-drift'));
  const ex = await act.explainIssue(deps, { issueKey: issue.key }, async () => issue.labels);
  assert.match(ex, /suspected calibration drift found by the mass-balance check HT-BAL/);
  const rep = await act.publishMonthlyReport(deps, { month: '2026-12', client: 'Demo Client', spaceKey: 'OPS' });
  assert.match(rep, /Mass balance Hydrolysis tank balance: out of tolerance for \d+ h; Hydrolysis inlet flow \(FI-101\) suspected/);
  assert.match(deps.confluence.pages[0].storage, /Mass balance \(calibration drift\)/);
  assert.match(deps.confluence.pages[0].storage, /1 was a suspected calibration drift/);
});

test('drift issue gets a recovery comment when the balance closes again', async () => {
  const deps = makeDeps(T0);
  await svc.loadDemo(deps);
  const key = (await deps.store.getBalanceState('HT-BAL')).issueKey;
  assert.ok(key);
  // The meter is recalibrated: 16 more hours of readings that balance exactly.
  const end = T0 + 16 * HOUR;
  const fresh = generate(end, 288).filter((r) => ['FI-101', 'FI-102', 'LT-101'].includes(r.sensorId) && r.ts > T0);
  for (const id of ['FI-101', 'FI-102', 'LT-101']) {
    await deps.store.addReadings(id, fresh.filter((r) => r.sensorId === id).map((r) => ({ ts: r.ts, value: id === 'FI-101' ? Math.round((r.value / 1.045) * 100) / 100 : r.value })));
  }
  deps.clock.now = end;
  const res = await svc.evaluateAll(deps);
  const bal = res.find((r) => r.kind === 'balance');
  assert.equal(bal.state, 'ok');
  assert.equal(bal.action, 'resolve-comment');
  assert.equal(deps.jira.comments.at(-1).key, key);
  assert.equal((await deps.store.getBalanceState('HT-BAL')).issueKey, null);
});
