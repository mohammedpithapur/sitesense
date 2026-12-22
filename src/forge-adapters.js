// Production adapters: Forge KVS, Jira REST and Confluence REST.
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { createStore } from './store.js';

export const forgeKv = {
  get: (k) => kvs.get(k),
  set: (k, v) => kvs.set(k, v),
  delete: (k) => kvs.delete(k),
};

const adfDoc = (lines) => ({
  type: 'doc',
  version: 1,
  content: lines.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: String(t) }] })),
});

async function ok(res, what) {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`${what} failed: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
  }
  return res.status === 204 ? null : res.json();
}

export const jiraClient = {
  async createIssue({ projectKey, issueType, summary, description, priority, labels }) {
    const fields = {
      project: { key: projectKey },
      issuetype: { name: issueType },
      summary,
      description: adfDoc(description),
      labels,
    };
    if (priority) fields.priority = { name: priority };
    let res = await api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (res.status === 400 && priority) {
      // Some projects hide the Priority field; retry without it.
      delete fields.priority;
      res = await api.asApp().requestJira(route`/rest/api/3/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ fields }),
      });
    }
    const body = await ok(res, 'Create issue');
    return body.key;
  },
  async addComment(issueKey, lines) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ body: adfDoc(lines) }),
    });
    await ok(res, 'Add comment');
  },
  async searchAlerts(fromTs, toTs) {
    const from = new Date(fromTs).toISOString().slice(0, 10);
    const to = new Date(toTs + 1).toISOString().slice(0, 10);
    const jql = `labels = sitesense AND created >= "${from}" AND created < "${to}" ORDER BY created ASC`;
    const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jql, fields: ['summary', 'status', 'labels'], maxResults: 100 }),
    });
    const body = await ok(res, 'Search issues');
    return (body.issues ?? []).map((i) => {
      const labels = i.fields.labels ?? [];
      const type = labels.includes('sitesense-calibration-drift') ? 'Calibration drift'
        : labels.includes('sitesense-sensor-fault') ? 'Sensor fault'
        : labels.includes('sitesense-critical') ? 'Critical'
        : labels.includes('sitesense-forecast') ? 'Early warning' : 'Warning';
      const sensor = (labels.find((l) => l.startsWith('sensor-')) ?? labels.find((l) => l.startsWith('balance-')) ?? '').replace(/^(sensor|balance)-/, '');
      return { key: i.key, sensor, type, status: i.fields.status?.name ?? '' };
    });
  },
};

export const confluenceClient = {
  async createPage(spaceKey, title, storage) {
    const sres = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?keys=${spaceKey}`, {
      headers: { Accept: 'application/json' },
    });
    const spaces = await ok(sres, 'Find space');
    const space = spaces.results?.[0];
    if (!space) throw Object.assign(new Error(`No Confluence space with key ${spaceKey}.`), { code: 'NO_SPACE' });
    const post = (t) => api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ spaceId: space.id, status: 'current', title: t, body: { representation: 'storage', value: storage } }),
    });
    let page;
    try {
      page = await ok(await post(title), 'Create page');
    } catch (e) {
      // Confluence needs unique titles in a space, so a second report for the same month gets a time stamp.
      if (![400, 409].includes(e.status) || !/already exists/i.test(e.message)) throw e;
      const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
      page = await ok(await post(`${title} (${stamp} UTC)`), 'Create page');
    }
    return { id: page.id, title: page.title, url: page._links?.base ? page._links.base + page._links.webui : page._links?.webui };
  },
};

export async function forgeDeps() {
  const store = createStore(forgeKv);
  const config = (await forgeKv.get('config')) ?? {};
  return {
    store,
    jira: jiraClient,
    confluence: confluenceClient,
    now: () => Date.now(),
    config: {
      projectKey: config.projectKey ?? process.env.SITESENSE_PROJECT_KEY ?? 'OPS',
      issueType: config.issueType ?? process.env.SITESENSE_ISSUE_TYPE ?? 'Task',
    },
  };
}
