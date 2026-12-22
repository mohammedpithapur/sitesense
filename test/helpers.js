import { createStore, memoryKv } from '../src/store.js';

export const T0 = Date.UTC(2026, 11, 10, 0, 0, 0);
export const MIN = 60000;

export function fakeJira() {
  let n = 0;
  const issues = new Map();
  return {
    issues,
    comments: [],
    async createIssue(f) { const key = `OPS-${++n}`; issues.set(key, { ...f, key }); return key; },
    async addComment(key, lines) { this.comments.push({ key, lines }); },
    async searchAlerts() {
      return [...issues.values()].map((i) => ({
        key: i.key,
        sensor: (i.labels.find((l) => l.startsWith('sensor-')) ?? '').slice(7),
        type: i.labels.includes('sitesense-calibration-drift') ? 'Calibration drift' : i.labels.includes('sitesense-sensor-fault') ? 'Sensor fault' : 'Warning',
        status: 'To Do',
      }));
    },
  };
}

export function makeDeps(now = T0) {
  const clock = { now };
  return {
    clock,
    store: createStore(memoryKv()),
    jira: fakeJira(),
    confluence: { pages: [], async createPage(space, title, storage) { this.pages.push({ space, title, storage }); return { id: '1', title, url: 'https://example.invalid/page/1' }; } },
    now: () => clock.now,
    config: { projectKey: 'OPS', issueType: 'Task' },
  };
}

export const digester = {
  id: 'DG-02', name: 'Digester 2 level', site: 'North plant', unit: '%', metric: 'level',
  range: { min: 0, max: 100 }, warnHigh: 80, critHigh: 90, deadband: 2,
};

/** n readings every 5 min ending at `end`, values from fn(i). */
export function series(n, end, fn) {
  return Array.from({ length: n }, (_, i) => ({ ts: end - (n - 1 - i) * 5 * MIN, value: fn(i) }));
}
