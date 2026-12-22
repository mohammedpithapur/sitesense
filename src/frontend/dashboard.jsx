import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Inline, Text, Heading, Lozenge, DynamicTable, Button, Textfield, Label, SectionMessage, Spinner, Box, xcss } from '@forge/react';
import { invoke } from '@forge/bridge';
import { SENSORS as DEMO_SENSORS } from '../demo/scenario.js';

const APPEARANCE = { critical: 'removed', warning: 'moved', sensor_fault: 'new', normal: 'success', unknown: 'default' };
const LABEL = { critical: 'Critical', warning: 'Warning', sensor_fault: 'Sensor fault', normal: 'Normal', unknown: 'No data' };
const fmt = (v) => (v === null || v === undefined ? '—' : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
const tile = xcss({ padding: 'space.150', borderRadius: 'border.radius', backgroundColor: 'color.background.neutral' });
const BAL_APPEARANCE = { drift: 'moved', paused: 'default', waiting: 'default', ok: 'success' };
const BAL_LABEL = { drift: 'Drift suspected', paused: 'Paused', waiting: 'Waiting for data', ok: 'Closes' };
const pctS = (x) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);

function Dashboard() {
  const [board, setBoard] = useState(null);
  const [balances, setBalances] = useState([]);
  const [cfg, setCfg] = useState(null);
  const [projectKey, setProjectKey] = useState('');
  const [msg, setMsg] = useState(null);

  const load = () => {
    const fail = (e) => setMsg({ type: 'error', text: `Couldn't load sensor data: ${String(e?.message ?? e)}` });
    invoke('getBoard').then(setBoard).catch(fail);
    invoke('getBalances').then((b) => setBalances(b ?? [])).catch(fail);
  };
  useEffect(() => {
    load();
    invoke('getConfig').then((c) => { setCfg(c); setProjectKey(c.projectKey); }).catch(() => {});
  }, []);

  const save = async () => {
    try {
      const c = await invoke('setConfig', { projectKey, issueType: cfg?.issueType ?? 'Task' });
      setCfg(c); setMsg({ type: 'success', text: `Alerts will be filed in ${c.projectKey}.` });
    } catch (e) { setMsg({ type: 'error', text: String(e?.message ?? e) }); }
  };

  const [loading, setLoading] = useState(false);
  const loadDemo = async () => {
    setLoading(true); setMsg(null);
    let r;
    try { r = await invoke('loadDemo'); } catch (e) { r = { ok: false, error: String(e?.message ?? e) }; }
    setLoading(false);
    if (r?.ok) {
      const drift = r.driftSuspects?.length ? ` Mass balance suspects calibration drift on ${r.driftSuspects.join(', ')}.` : '';
      setMsg({ type: 'success', text: `Demo plant loaded: ${r.stored} readings from ${r.sensors} sensors. ${r.issues.length} new Jira issue(s) opened${r.issues.length ? `: ${r.issues.join(', ')}` : ''}.${drift}` });
      load();
    } else setMsg({ type: 'error', text: r?.error ?? 'Something went wrong.' });
  };

  if (!board) return msg ? <SectionMessage appearance={msg.type}><Text>{msg.text}</Text></SectionMessage> : <Spinner />;
  const isDemo = board.length === DEMO_SENSORS.length && DEMO_SENSORS.every((s) => board.some((r) => r.id === s.id));
  const count = (s) => board.filter((r) => r.state === s).length;
  const head = { cells: ['Status', 'Sensor', 'Site', 'Value', 'Forecast', 'Mass balance', 'Jira'].map((c) => ({ key: c, content: c })) };
  const rows = board.map((r) => ({
    key: r.id,
    cells: [
      { key: 's', content: <Lozenge appearance={APPEARANCE[r.state]}>{LABEL[r.state] ?? r.state}</Lozenge> },
      { key: 'n', content: r.name },
      { key: 'site', content: r.site },
      { key: 'v', content: `${fmt(r.value)} ${r.unit ?? ''}` },
      { key: 'f', content: r.forecastHours ? `limit in ~${r.forecastHours.toFixed(1)} h` : '—' },
      { key: 'b', content: r.drift ? <Lozenge appearance="moved">{`Drift? ${pctS(r.drift.deviation)}`}</Lozenge> : '—' },
      { key: 'j', content: [r.issueKey, r.drift?.issueKey].filter(Boolean).join(', ') || '—' },
    ],
  }));
  const balHead = { cells: ['Balance', 'Site', 'Balance error', 'Tolerance', 'Status', 'Most likely drifting', 'Jira'].map((c) => ({ key: c, content: c })) };
  const balRows = balances.map((b) => ({
    key: b.id,
    cells: [
      { key: 'n', content: b.name },
      { key: 'site', content: b.site },
      { key: 'e', content: pctS(b.balanceError) },
      { key: 't', content: `±${(b.tolerance * 100).toFixed(1)}%` },
      { key: 's', content: <Lozenge appearance={BAL_APPEARANCE[b.status] ?? 'default'}>{BAL_LABEL[b.status] ?? b.status}</Lozenge> },
      { key: 'w', content: b.status === 'drift' && b.suspect ? `${b.suspect.sensorId} ${pctS(b.suspect.deviation)} (${b.suspect.confidenceLabel} confidence, ${Math.round(b.suspect.confidence * 100)}%)` : '—' },
      { key: 'j', content: b.issueKey ?? '—' },
    ],
  }));
  const drifting = balances.filter((b) => b.status === 'drift');

  return (
    <Stack space="space.200">
      <Heading size="large">SiteSense · plant overview</Heading>
      <Inline space="space.150">
        {[['critical', 'Critical'], ['warning', 'Warning'], ['sensor_fault', 'Sensor faults'], ['normal', 'Normal']].map(([k, l]) => (
          <Box key={k} xcss={tile}><Stack><Heading size="medium">{String(count(k))}</Heading><Text>{l}</Text></Stack></Box>
        ))}
        <Box xcss={tile}><Stack><Heading size="medium">{String(drifting.length)}</Heading><Text>Drift suspected</Text></Stack></Box>
      </Inline>
      <DynamicTable head={head} rows={rows} emptyView="No sensors yet. Press Load demo plant to try SiteSense with synthetic data, or post readings to the SiteSense web trigger." />
      {balances.length > 0 && (
        <Stack space="space.100">
          <Heading size="small">Mass balance · calibration drift</Heading>
          <Text>Inflow minus outflow should equal the change in tank volume. When a balance stops closing for hours, one meter is drifting, even if every meter looks normal on its own.</Text>
          <DynamicTable head={balHead} rows={balRows} />
          {drifting.map((b) => (
            <SectionMessage key={b.id} appearance="warning" title={`Calibration drift suspected: ${b.suspect?.name ?? b.name}`}>
              <Text>{b.message}</Text>
            </SectionMessage>
          ))}
        </Stack>
      )}
      <Inline space="space.100">
        <Button onClick={load}>Refresh</Button>
        {board.length === 0 && (
          <Button appearance="primary" onClick={loadDemo} isDisabled={loading}>{loading ? 'Loading demo plant…' : 'Load demo plant'}</Button>
        )}
        {isDemo && (
          <Button onClick={loadDemo} isDisabled={loading}>{loading ? 'Reloading demo plant…' : 'Reload demo plant'}</Button>
        )}
      </Inline>
      <Heading size="small">Settings</Heading>
      <Inline space="space.100" alignBlock="end">
        <Stack>
          <Label labelFor="pk">Jira project for alerts</Label>
          <Textfield id="pk" value={projectKey} onChange={(e) => setProjectKey(e.target.value)} />
        </Stack>
        <Button appearance="primary" onClick={save}>Save</Button>
      </Inline>
      {msg && <SectionMessage appearance={msg.type}><Text>{msg.text}</Text></SectionMessage>}
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Dashboard /></React.StrictMode>);
