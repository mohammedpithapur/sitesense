// Alert engine: turns a sensor's readings into a state with hysteresis,
// keeping process alarms separate from sensor faults.
import { assessQuality, QUALITY, fmt } from './quality.js';
import { hoursToThreshold } from './forecast.js';

export const STATE = Object.freeze({
  NORMAL: 'normal',
  WARNING: 'warning',
  CRITICAL: 'critical',
  SENSOR_FAULT: 'sensor_fault',
  UNKNOWN: 'unknown',
});

const SEVERITY = { normal: 0, unknown: 0, sensor_fault: 1, warning: 2, critical: 3 };

/** Classify a value against limits, applying a deadband when leaving a worse state. */
export function classifyValue(value, sensor, prevState = STATE.NORMAL) {
  const db = sensor.deadband ?? 0;
  const lvl = (limit, dir) => {
    if (limit === undefined || limit === null) return false;
    return dir === 'high' ? value >= limit : value <= limit;
  };
  const stillAbove = (limit, dir) => {
    if (limit === undefined || limit === null) return false;
    return dir === 'high' ? value > limit - db : value < limit + db;
  };

  if (lvl(sensor.critHigh, 'high') || lvl(sensor.critLow, 'low')) return STATE.CRITICAL;
  if (prevState === STATE.CRITICAL && (stillAbove(sensor.critHigh, 'high') || stillAbove(sensor.critLow, 'low'))) {
    return STATE.CRITICAL;
  }
  if (lvl(sensor.warnHigh, 'high') || lvl(sensor.warnLow, 'low')) return STATE.WARNING;
  if ((prevState === STATE.WARNING || prevState === STATE.CRITICAL) &&
      (stillAbove(sensor.warnHigh, 'high') || stillAbove(sensor.warnLow, 'low'))) {
    return STATE.WARNING;
  }
  return STATE.NORMAL;
}

/**
 * Evaluate one sensor.
 * @returns {{state, quality, value, lastGood, forecastHours, message, changed, escalated}}
 */
export function evaluateSensor(sensor, readings, prev, now) {
  const prevState = prev?.state ?? STATE.NORMAL;
  const quality = assessQuality(readings, sensor.range, now, sensor.qualityOpts);
  let state;
  let value = null;
  if (quality.status === QUALITY.NO_DATA) {
    state = STATE.UNKNOWN;
  } else if (quality.status !== QUALITY.OK) {
    state = STATE.SENSOR_FAULT;
    value = quality.lastGood?.value ?? null;
  } else {
    value = readings[readings.length - 1].value;
    state = classifyValue(value, sensor, prevState);
  }

  // Forecast toward the next limit using good readings only.
  let forecastHours = null;
  let forecastLimit = null;
  if (quality.status === QUALITY.OK && state !== STATE.CRITICAL) {
    const target = state === STATE.WARNING ? sensor.critHigh ?? sensor.critLow : sensor.warnHigh ?? sensor.warnLow;
    if (target !== undefined && target !== null) {
      const h = hoursToThreshold(readings, target, sensor.forecastOpts);
      if (h !== null && h > 0 && h <= 24) {
        forecastHours = h;
        forecastLimit = target;
      }
    }
  }

  const changed = state !== prevState;
  const escalated = SEVERITY[state] > SEVERITY[prevState];
  return {
    sensorId: sensor.id,
    state,
    prevState,
    quality: quality.status,
    qualityReason: quality.reason,
    value,
    lastGood: quality.lastGood,
    forecastHours,
    forecastLimit,
    changed,
    escalated,
    message: describe(sensor, state, value, quality, forecastHours, forecastLimit),
  };
}

export function describe(sensor, state, value, quality, forecastHours, forecastLimit) {
  const where = `${sensor.name} (${sensor.site})`;
  const u = sensor.unit ? ` ${sensor.unit}` : '';
  switch (state) {
    case STATE.CRITICAL:
      return `CRITICAL: ${where} is at ${fmt(value)}${u}, past the critical limit.`;
    case STATE.WARNING: {
      const f = forecastHours !== null ? ` At the current trend it reaches the critical limit (${fmt(forecastLimit)}${u}) in about ${fmtHours(forecastHours)}.` : '';
      return `WARNING: ${where} is at ${fmt(value)}${u}, past the warning limit.${f}`;
    }
    case STATE.SENSOR_FAULT: {
      const lg = quality.lastGood ? ` Last trustworthy value: ${fmt(quality.lastGood.value)}${u}.` : '';
      return `SENSOR FAULT: ${where} — ${quality.reason} Treat the live value as unreliable.${lg}`;
    }
    case STATE.UNKNOWN:
      return `${where}: no data yet.`;
    default: {
      const f = forecastHours !== null ? ` Trending toward the warning limit (${fmt(forecastLimit)}${u}) in about ${fmtHours(forecastHours)}.` : '';
      return `OK: ${where} is at ${fmt(value)}${u}.${f}`;
    }
  }
}

export function fmtHours(h) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  return `${h.toFixed(1)} h`;
}

/** Decide what to do in Jira for an evaluation result. */
export function jiraDecision(result, openIssueKey) {
  const alerting = [STATE.WARNING, STATE.CRITICAL, STATE.SENSOR_FAULT].includes(result.state);
  if (alerting && !openIssueKey) return { action: 'create' };
  if (alerting && openIssueKey && result.changed) return { action: 'comment' };
  if (!alerting && openIssueKey && result.changed && result.state === STATE.NORMAL) return { action: 'resolve-comment' };
  // Early-warning forecast while still normal: create a heads-up issue once.
  if (result.state === STATE.NORMAL && result.forecastHours !== null && result.forecastHours <= 4 && !openIssueKey) {
    return { action: 'create', forecast: true };
  }
  return { action: 'none' };
}

export function priorityFor(state, forecast = false) {
  if (forecast) return 'Medium';
  return { critical: 'Highest', warning: 'High', sensor_fault: 'Medium' }[state] ?? 'Low';
}
