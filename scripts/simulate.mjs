#!/usr/bin/env node
// Push synthetic sensor data to a deployed SiteSense web trigger.
//   SITESENSE_URL=<web trigger url> SITESENSE_INGEST_TOKEN=<token> node scripts/simulate.mjs [--steps 288] [--live]
// --live keeps sending one new reading per sensor every 10 seconds (time compressed) for the demo video.
import { SENSORS, BALANCES, generate, valueAt } from './scenario.mjs';

const url = process.env.SITESENSE_URL;
const token = process.env.SITESENSE_INGEST_TOKEN;
if (!url || !token) {
  console.error('Set SITESENSE_URL (from `forge webtrigger create`) and SITESENSE_INGEST_TOKEN.');
  process.exit(1);
}
const args = process.argv.slice(2);
const steps = Number(args[args.indexOf('--steps') + 1]) || 288;
const live = args.includes('--live');

async function post(body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sitesense-token': token },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return JSON.parse(text);
}

const end = Date.now();
const all = generate(end, steps);
console.log(`Registering ${SENSORS.length} sensors and sending ${all.length} readings...`);
for (let i = 0; i < all.length; i += 4000) {
  const out = await post({ sensors: i === 0 ? SENSORS : [], ...(i === 0 ? { balances: BALANCES } : {}), readings: all.slice(i, i + 4000) });
  console.log(out);
}

if (live) {
  let i = steps;
  console.log('Live mode: one reading per sensor every 10 s. Ctrl+C to stop.');
  setInterval(async () => {
    const ts = Date.now();
    const readings = SENSORS.map((s) => ({ sensorId: s.id, ts, value: valueAt(s.id, i, steps + 60) })).filter((r) => r.value !== null);
    i++;
    try { console.log(new Date(ts).toISOString(), await post({ readings })); } catch (e) { console.error(e.message); }
  }, 10000);
}
