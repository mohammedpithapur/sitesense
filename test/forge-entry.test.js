// End-to-end tests of src/index.js with stand-ins for Jira, Confluence and Forge KVS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installForgeFakes } from './forge-fakes.js';

installForgeFakes();
const app = await import('../src/index.js');
const call = (functionKey, payload = {}, context = {}) => app.resolverHandler({ call: { functionKey, payload }, context }, {});
const month = () => new Date().toISOString().slice(0, 7);
const setState = (world, id, patch) => world.kv.set(`s:${id}`, JSON.stringify({ ...JSON.parse(world.kv.get(`s:${id}`)), ...patch }));

test('demo load, dashboard and issue panel work through the resolver', async () => {
  installForgeFakes();
  const r = await call('loadDemo');
  assert.equal(r.ok, true);
  assert.equal(r.issues.length, 5);
  assert.equal((await call('getBoard')).length, 10);
  const panel = await call('getIssueSensor', {}, { extension: { issue: { key: 'OPS-1' } } });
  assert.equal(panel.sensor.id, 'DG-02');
  assert.equal(panel.state.state, 'critical');
  assert.ok(panel.history.length > 90);
  const drift = await call('getIssueSensor', {}, { extension: { issue: { key: 'OPS-5' } } });
  assert.equal(drift.balance.status, 'drift');
  assert.ok(drift.balance.series.length > 1);
});

test('every Rovo action answers from the demo data', async () => {
  installForgeFakes();
  await call('loadDemo');
  assert.match(await app.activeAlertsAction({}), /CRITICAL: Digester 2 level[\s\S]*CALIBRATION DRIFT SUSPECTED/);
  assert.match(await app.sensorStatusAction({ sensor: 'DG-02' }), /Open Jira issue: OPS-1/);
  assert.match(await app.forecastAction({ sensor: 'DG-01', hours: 12 }), /warning limit \(80\.0 %\)/);
  assert.match(await app.dataQualityAction({ days: 1 }), /GAS-01[\s\S]*4 sensor\(s\) need attention/);
  assert.match(await app.massBalanceAction({}), /FI-101 100%/);
  assert.match(await app.explainIssueAction({ issueKey: 'OPS-1' }), /about sensor DG-02/);
  assert.match(await app.explainIssueAction({ issueKey: 'OPS-99' }), /wasn't opened by SiteSense/);
});

test('publishing the same monthly report twice makes a second, time-stamped page', async () => {
  const world = installForgeFakes();
  await call('loadDemo');
  const args = { month: month(), spaceKey: 'OPS' };
  assert.match(await app.monthlyReportAction(args), /Published to Confluence/);
  assert.match(await app.monthlyReportAction(args), /Published to Confluence: .* UTC\)/);
  assert.equal(world.pages.length, 2);
});

test('an unknown Confluence space gives a clear answer, not an error', async () => {
  const world = installForgeFakes();
  await call('loadDemo');
  assert.match(await app.monthlyReportAction({ month: month(), spaceKey: 'NOPE' }), /Not published: No Confluence space with key NOPE/);
  assert.equal(world.pages.length, 0);
});

test('a deleted alert issue is replaced and does not stop the other checks', async () => {
  const world = installForgeFakes();
  await call('loadDemo');
  world.issues.get('OPS-1').deleted = true; // still alerting, so it needs a new issue
  setState(world, 'DG-02', { state: 'warning' });
  setState(world, 'PH-01', { state: 'warning', issueKey: 'OPS-404' }); // recovered, so no new issue
  setState(world, 'LT-101', { evaluatedAt: 0 });
  await app.evaluateScheduled();
  const board = await call('getBoard');
  assert.equal(board.find((r) => r.id === 'DG-02').issueKey, 'OPS-6');
  assert.equal(board.find((r) => r.id === 'PH-01').issueKey, null);
  assert.ok(board.find((r) => r.id === 'LT-101').evaluatedAt > 0);
  assert.equal(world.issues.size, 6);
});

test('the monthly report reads storage in parallel', async () => {
  const world = installForgeFakes({ kvLatency: 1 });
  await call('loadDemo');
  world.maxParallelKv = 0;
  await app.monthlyReportAction({ month: month() });
  assert.ok(world.maxParallelKv >= 28);
});

test('the ingest web trigger checks method, token and input', async () => {
  installForgeFakes();
  process.env.SITESENSE_INGEST_TOKEN = 'test-token';
  const send = (body, { token = 'test-token', method = 'POST' } = {}) => app.ingestTrigger({
    method, headers: token ? { 'x-sitesense-token': [token] } : {}, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const sensors = [{ id: 'T-1', name: 'Tank', site: 'Plant' }];
  assert.equal((await send({}, { method: 'GET' })).statusCode, 405);
  assert.equal((await send({}, { token: null })).statusCode, 401);
  assert.equal((await send({}, { token: 'test-tokem' })).statusCode, 401);
  assert.equal((await send('{')).statusCode, 400);
  assert.equal((await send({ sensors: [null] })).statusCode, 400);
  const mixed = await send({ sensors, readings: [null, { sensorId: 'T-1', ts: 1e18, value: 1 }, { sensorId: 'T-1', ts: Date.now(), value: 5 }] });
  assert.equal(mixed.statusCode, 200);
  assert.deepEqual([JSON.parse(mixed.body).stored, JSON.parse(mixed.body).rejected], [1, 2]);
  delete process.env.SITESENSE_INGEST_TOKEN;
  assert.equal((await send({})).statusCode, 503);
});
