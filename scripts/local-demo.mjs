#!/usr/bin/env node
// Runs the whole SiteSense pipeline locally with in-memory Jira/Confluence fakes,
// so you can see what the app does without an Atlassian site:  npm run demo:local
import * as svc from '../src/service.js';
import * as act from '../src/actions.js';
import { createStore, memoryKv } from '../src/store.js';
import { SENSORS, BALANCES, generate } from './scenario.mjs';

let n = 0;
const issues = [];
const deps = {
  store: createStore(memoryKv()),
  now: () => end,
  config: { projectKey: 'OPS', issueType: 'Task' },
  jira: {
    async createIssue(f) { const key = `OPS-${++n}`; issues.push({ key, ...f }); return key; },
    async addComment(key, lines) { console.log(`  comment on ${key}: ${lines.join(' ')}`); },
    async searchAlerts() { return issues.map((i) => ({ key: i.key, sensor: i.labels.find((l) => l.startsWith('sensor-')).slice(7), type: i.summary.match(/\[(.*?)\]/)[1], status: 'To Do' })); },
  },
  confluence: { async createPage(space, title) { return { id: 'demo', title, url: `(would be created in space ${space})` }; } },
};

const end = Date.UTC(2026, 11, 10, 12, 0, 0);
const readings = generate(end, 288);
console.log(await svc.ingest({ sensors: SENSORS, balances: BALANCES, readings }, deps));
console.log('\n== Evaluation ==');
for (const r of await svc.evaluateAll(deps)) console.log(`${(r.kind === 'balance' ? r.balanceId : r.sensorId).padEnd(8)} ${r.state.padEnd(13)} ${r.action.padEnd(15)} ${r.message}`);
console.log('\n== Jira issues opened ==');
for (const i of issues) console.log(`${i.key} [${i.priority}] ${i.summary}  labels=${i.labels.join(',')}`);
console.log('\n== Rovo: "What needs attention right now?" -> list-active-alerts ==');
console.log(await act.activeAlerts(deps, {}));
console.log('\n== Rovo: "Will digester 2 overflow?" -> forecast-sensor ==');
console.log(await act.forecast(deps, { sensor: 'digester 2 level', hours: 4 }));
console.log('\n== Rovo: "Which sensors can\'t be trusted?" -> check-data-quality ==');
console.log(await act.dataQuality(deps, { days: 1 }));
console.log('\n== Rovo: "Is the hydrolysis tank balance closing?" -> check-mass-balance ==');
console.log(await act.massBalance(deps, { balance: 'HT-BAL' }));
console.log('\n== Rovo: "Write the December report" -> publish-monthly-report ==');
console.log(await act.publishMonthlyReport(deps, { month: '2026-12', client: 'Demo Client', spaceKey: 'OPS' }));
