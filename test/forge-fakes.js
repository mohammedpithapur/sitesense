// Runs the real Forge entry file against stand-ins for Jira, Confluence and Forge KVS.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

export function installForgeFakes({ spaces = ['OPS'], kvLatency = 0 } = {}) {
  const kv = new Map();
  const world = { kv, issues: new Map(), pages: [], comments: [], calls: [], maxParallelKv: 0 };
  let inflight = 0;
  const op = async (fn) => {
    world.maxParallelKv = Math.max(world.maxParallelKv, ++inflight);
    if (kvLatency) await new Promise((r) => { setTimeout(r, kvLatency); });
    inflight--;
    return fn();
  };
  const { kvs } = require('@forge/kvs');
  kvs.get = (k) => op(() => (kv.has(k) ? JSON.parse(kv.get(k)) : undefined));
  kvs.set = (k, v) => op(() => { kv.set(k, JSON.stringify(v)); });
  kvs.delete = (k) => op(() => { kv.delete(k); });

  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const pathOf = (r) => (typeof r === 'string' ? r : r.value ?? r.value_ ?? String(r));
  const requestJira = async (r, init = {}) => {
    const path = pathOf(r);
    const body = init.body ? JSON.parse(init.body) : null;
    world.calls.push([init.method ?? 'GET', path]);
    if (path === '/rest/api/3/issue') {
      const key = `OPS-${world.issues.size + 1}`;
      world.issues.set(key, { key, fields: { ...body.fields, status: { name: 'To Do' } } });
      return reply(201, { key });
    }
    if (path === '/rest/api/3/search/jql') return reply(200, { issues: [...world.issues.values()].filter((i) => !i.deleted) });
    const m = path.match(/^\/rest\/api\/3\/issue\/([^/?]+)(\/comment)?/);
    const issue = m && world.issues.get(m[1]);
    if (!issue || issue.deleted) return reply(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
    if (m[2]) { world.comments.push(m[1]); return reply(201, { id: '1' }); }
    return reply(200, issue);
  };
  const requestConfluence = async (r, init = {}) => {
    const path = pathOf(r);
    world.calls.push([init.method ?? 'GET', path]);
    if (path.startsWith('/wiki/api/v2/spaces')) {
      const key = new URLSearchParams(path.split('?')[1]).get('keys');
      return reply(200, { results: spaces.includes(key) ? [{ id: '100', key }] : [] });
    }
    const body = JSON.parse(init.body);
    if (world.pages.some((p) => p.title === body.title)) {
      return reply(400, { errors: [{ status: 400, code: 'INVALID_REQUEST_PARAMETER', title: 'A page with this title already exists: A page already exists with the same TITLE in this space' }] });
    }
    world.pages.push(body);
    return reply(200, { id: String(world.pages.length), title: body.title, _links: { base: 'https://x.atlassian.net/wiki', webui: '/p' } });
  };
  const forgeApi = require('@forge/api');
  forgeApi.asApp = () => ({ requestJira, requestConfluence });
  forgeApi.asUser = () => ({ requestJira, requestConfluence });
  return world;
}
