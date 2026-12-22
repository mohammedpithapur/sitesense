// Storage layer. Works with any {get,set,delete} async key-value store:
// Forge KVS in production, a Map in tests.

const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);
const MAX_PER_DAY = 2000; // keeps each KVS value well under the size limit

export function createStore(kv) {
  return {
    async getSensors() {
      return (await kv.get('sensors')) ?? [];
    },
    async upsertSensor(sensor) {
      const all = await this.getSensors();
      const i = all.findIndex((s) => s.id === sensor.id);
      if (i >= 0) all[i] = { ...all[i], ...sensor };
      else all.push(sensor);
      await kv.set('sensors', all);
      return sensor;
    },
    async getSensor(id) {
      return (await this.getSensors()).find((s) => s.id === id) ?? null;
    },
    /** Append readings; dedupes on timestamp per sensor. */
    async addReadings(sensorId, readings) {
      const byDay = new Map();
      for (const r of readings) {
        const k = dayKey(r.ts);
        if (!byDay.has(k)) byDay.set(k, []);
        byDay.get(k).push(r);
      }
      let added = 0;
      for (const [day, rs] of byDay) {
        const key = `r:${sensorId}:${day}`;
        const existing = (await kv.get(key)) ?? [];
        const seen = new Set(existing.map((e) => e[0]));
        for (const r of rs) {
          if (!seen.has(r.ts)) { existing.push([r.ts, r.value]); seen.add(r.ts); added++; }
        }
        existing.sort((a, b) => a[0] - b[0]);
        await kv.set(key, existing.slice(-MAX_PER_DAY));
      }
      return added;
    },
    /** Readings for [fromTs, toTs], oldest first. */
    async getReadings(sensorId, fromTs, toTs) {
      const keys = [];
      for (let t = startOfDay(fromTs); t <= toTs; t += 86400000) keys.push(`r:${sensorId}:${dayKey(t)}`);
      // Read the days in parallel: a monthly report reads up to 31 per sensor and has to finish in time.
      const days = await Promise.all(keys.map((k) => kv.get(k)));
      const out = [];
      for (const rows of days) for (const [ts, value] of rows ?? []) if (ts >= fromTs && ts <= toTs) out.push({ ts, value });
      return out;
    },
    /** Delete whole days of readings, from the day of fromTs to the day of toTs. */
    async clearReadings(sensorId, fromTs, toTs) {
      const keys = [];
      for (let t = startOfDay(fromTs); t <= toTs; t += 86400000) keys.push(`r:${sensorId}:${dayKey(t)}`);
      await Promise.all(keys.map((k) => kv.delete(k)));
    },
    async getState(sensorId) {
      return (await kv.get(`s:${sensorId}`)) ?? null;
    },
    async setState(sensorId, state) {
      await kv.set(`s:${sensorId}`, state);
    },
    /** Mass-balance groups (see src/core/balance.js). */
    async getBalances() {
      return (await kv.get('balances')) ?? [];
    },
    async upsertBalance(group) {
      const all = await this.getBalances();
      const i = all.findIndex((g) => g.id === group.id);
      if (i >= 0) all[i] = group;
      else all.push(group);
      await kv.set('balances', all);
      return group;
    },
    async getBalanceState(id) {
      return (await kv.get(`b:${id}`)) ?? null;
    },
    async setBalanceState(id, state) {
      await kv.set(`b:${id}`, state);
    },
  };
}

function startOfDay(ts) {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** In-memory store for tests and the local demo. */
export function memoryKv() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined),
    set: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => { m.delete(k); },
    _map: m,
  };
}
