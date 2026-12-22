import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Inline, Text, Heading, Lozenge, LineChart, SectionMessage, Spinner, EmptyState } from '@forge/react';
import { invoke } from '@forge/bridge';

const APPEARANCE = { critical: 'removed', warning: 'moved', sensor_fault: 'new', normal: 'success', unknown: 'default' };
const LABEL = { critical: 'Critical', warning: 'Warning', sensor_fault: 'Sensor fault', normal: 'Normal', unknown: 'No data' };

const fmt = (v) => (v === null || v === undefined ? '—' : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
const hhmm = (ts) => new Date(ts).toISOString().slice(11, 16);

function Panel() {
  const [data, setData] = useState(undefined);
  const [err, setErr] = useState(null);
  useEffect(() => {
    invoke('getIssueSensor').then(setData).catch((e) => setErr(String(e?.message ?? e)));
  }, []);

  if (err) return <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage>;
  if (data === undefined) return <Spinner />;
  if (data === null) return <EmptyState header="Not a SiteSense alert" description="This issue isn't linked to a sensor." />;

  const { sensor, state, history, balance } = data;
  const pctS = (x) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
  const balChart = (balance?.series ?? []).map((p) => ({ time: hhmm(p.ts), value: Math.round(p.error * 1000) / 10, series: 'Balance error %' }));
  const s = state?.state ?? 'unknown';
  const chart = history.map((r) => ({ time: hhmm(r.ts), value: r.value, series: sensor.name }));
  const limits = [
    sensor.warnHigh ?? sensor.warnLow,
    sensor.critHigh ?? sensor.critLow,
  ];
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center">
        <Heading size="small">{sensor.name} · {sensor.site}</Heading>
        <Lozenge appearance={APPEARANCE[s]} isBold>{LABEL[s]}</Lozenge>
      </Inline>
      <Text>{state?.message ?? 'Not evaluated yet.'}</Text>
      {s === 'sensor_fault' && (
        <SectionMessage appearance="warning" title="Check the instrument first">
          <Text>The live reading failed a data-quality check, so this is treated as a sensor problem, not a process alarm.</Text>
        </SectionMessage>
      )}
      {balance && (
        <SectionMessage appearance={balance.status === 'drift' ? 'warning' : 'information'} title={balance.status === 'drift' ? 'Calibration drift suspected (mass balance)' : `Mass balance: ${balance.status}`}>
          <Text>{balance.message}</Text>
          {(balance.memberDetails ?? []).filter((m) => m.role !== 'storage').map((m) => (
            <Text key={m.sensorId}>{`${m.sensorId} ${m.name}: ${fmt(m.measured)} measured vs ${fmt(m.implied)} implied by the other members (${pctS(m.deviation)})`}</Text>
          ))}
        </SectionMessage>
      )}
      {balChart.length > 1 && (
        <LineChart data={balChart} xAccessor="time" yAccessor="value" colorAccessor="series" title={`Balance error, % of throughput (tolerance ±${((balance?.tolerance ?? 0.02) * 100).toFixed(1)}%)`} height={180} />
      )}
      {chart.length > 1 && (
        <LineChart data={chart} xAccessor="time" yAccessor="value" colorAccessor="series" title={`Last 24 h (${sensor.unit ?? ''})`} height={220} />
      )}
      <Text>Warning limit {fmt(limits[0])} · critical limit {fmt(limits[1])} {sensor.unit ?? ''}</Text>
      {state?.forecastHours ? <Text>Forecast: reaches the next limit in about {state.forecastHours.toFixed(1)} h at the current trend.</Text> : null}
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Panel /></React.StrictMode>);
