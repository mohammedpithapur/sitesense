// Forge entry points: web trigger, scheduled trigger, Rovo actions and UI resolvers.
import ResolverModule from '@forge/resolver';
import api, { route } from '@forge/api';
import { forgeDeps, forgeKv } from './forge-adapters.js';
import * as svc from './service.js';
import * as act from './actions.js';

// @forge/resolver is CommonJS and this package is ESM, so the class can arrive as `.default`.
const Resolver = ResolverModule.default ?? ResolverModule;

// ---------- Web trigger: POST sensor readings ----------
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const json = (statusCode, obj) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(obj),
});

export async function ingestTrigger(request) {
  try {
    if (request.method !== 'POST') return json(405, { error: 'Use POST.' });
    const expected = process.env.SITESENSE_INGEST_TOKEN;
    const got = request.headers?.['x-sitesense-token']?.[0] ?? request.headers?.['X-SiteSense-Token']?.[0];
    if (!expected) return json(503, { error: 'Ingest token not configured. Run: forge variables set --encrypt SITESENSE_INGEST_TOKEN <token>' });
    if (!safeEqual(got, expected)) return json(401, { error: 'Bad token.' });
    if ((request.body?.length ?? 0) > 1_000_000) return json(413, { error: 'Body too large.' });
    let payload;
    try { payload = JSON.parse(request.body ?? '{}'); } catch { return json(400, { error: 'Body is not valid JSON.' }); }
    const deps = await forgeDeps();
    const result = await svc.ingest(payload, deps);
    // Evaluate straight away so critical alerts don't wait for the 5-minute schedule.
    const evals = await svc.evaluateAll(deps);
    return json(200, { ...result, evaluated: evals.length, alerts: evals.filter((e) => e.action === 'create').map((e) => e.issueKey) });
  } catch (e) {
    if (e instanceof svc.InputError) return json(400, { error: e.message });
    console.error('ingest failed', e);
    return json(500, { error: 'Internal error.' });
  }
}

// ---------- Scheduled trigger: catch stale sensors even when nothing is posted ----------
export async function evaluateScheduled() {
  const deps = await forgeDeps();
  const results = await svc.evaluateAll(deps);
  console.log(`SiteSense evaluated ${results.length} sensors; ${results.filter((r) => r.action !== 'none').length} Jira updates.`);
}

// ---------- Rovo agent / MCP actions ----------
export const sensorStatusAction = async (payload) => act.sensorStatus(await forgeDeps(), payload);
export const activeAlertsAction = async (payload) => act.activeAlerts(await forgeDeps(), payload);
export const forecastAction = async (payload) => act.forecast(await forgeDeps(), payload);
export const dataQualityAction = async (payload) => act.dataQuality(await forgeDeps(), payload);
export const monthlyReportAction = async (payload) => act.publishMonthlyReport(await forgeDeps(), payload);
export const explainIssueAction = async (payload) => act.explainIssue(await forgeDeps(), payload, issueLabels);
export const massBalanceAction = async (payload) => act.massBalance(await forgeDeps(), payload);

async function issueLabels(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return [];
  const body = await res.json();
  return body.fields?.labels ?? [];
}

// ---------- UI resolvers ----------
const resolver = new Resolver();

resolver.define('getBoard', async () => svc.statusBoard(await forgeDeps()));

resolver.define('getBalances', async () => svc.balanceBoard(await forgeDeps()));

resolver.define('getIssueSensor', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) return null;
  const labels = await issueLabels(issueKey);
  const sensorId = labels.find((l) => l.startsWith('sensor-'))?.slice(7);
  if (!sensorId) return null;
  const deps = await forgeDeps();
  const sensor = await deps.store.getSensor(sensorId);
  if (!sensor) return null;
  const state = await deps.store.getState(sensorId);
  const history = await svc.sensorHistory(deps, sensorId, 24);
  const balanceId = labels.find((l) => l.startsWith('balance-'))?.slice(8);
  const balance = balanceId ? (await svc.balanceBoard(deps)).find((b) => b.id === balanceId) ?? null : null;
  return { sensor, state, history: downsample(history, 96), balance };
});

resolver.define('getConfig', async () => (await forgeKv.get('config')) ?? { projectKey: 'OPS', issueType: 'Task' });

resolver.define('setConfig', async ({ payload }) => {
  const projectKey = String(payload?.projectKey ?? '').trim().toUpperCase();
  const issueType = String(payload?.issueType ?? 'Task').trim();
  if (!/^[A-Z][A-Z0-9_]{1,9}$/.test(projectKey)) throw new Error('Project key looks wrong.');
  const cfg = { projectKey, issueType: issueType || 'Task' };
  await forgeKv.set('config', cfg);
  return cfg;
});

resolver.define('loadDemo', async () => {
  try {
    const r = await svc.loadDemo(await forgeDeps());
    return { ok: true, ...r };
  } catch (e) {
    if (e instanceof svc.InputError) return { ok: false, error: e.message };
    console.error('loadDemo failed', e);
    const text = String(e?.message ?? e);
    const hint = /Create issue failed/.test(text)
      ? ' Check that the Jira project in Settings below exists and that SiteSense can create issues in it.'
      : '';
    return { ok: false, error: `Couldn't load the demo plant.${hint}` };
  }
});

export const resolverHandler = resolver.getDefinitions();

export function downsample(rows, max) {
  if (rows.length <= max) return rows;
  const step = rows.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(rows[Math.floor(i * step)]);
  out.push(rows[rows.length - 1]);
  return out;
}
