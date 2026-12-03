/* forecast.js  -  Forecast tab: Windy iframe + Plotly charts + hourly table */

const MS_TO_KT = 1.94384;
function fcLocalTime(iso) {
  return appTime.format(iso);
}

// â”€â”€ Masthead height scaling â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Models give 10 m wind; scale up to masthead height with the log wind profile
// over open water (roughness z0 ≈ 0.0002 m). Speed only — direction is unchanged.
const Z0_SEA = 0.0002;
function mastheadFactor() {
  const z = parseFloat(document.getElementById('fcMastHeight')?.value) || 10;
  if (!(z > 10)) return 1.0;
  return Math.log(z / Z0_SEA) / Math.log(10 / Z0_SEA);
}

// â”€â”€ State â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
let forecastData = null;
let _winnerModelId = '';
let _biasWsMs = 0;
let _validationQueryId = '';
let _selectedModels = new Set();
let _correctedOnly = false;
let _bestForecastDrawing = null;
let _ensembleData = null;
let _gradientData = null;
let _forecastRequest = 0;
let _forecastValidation = null;
let _forecastComparison = null;
let _forecastIsMobile = window.innerWidth < 700;

// Chart configuration must be initialized before any async forecast response can render.
const LIGHT_LAYOUT = {
  paper_bgcolor: '#ffffff',
  plot_bgcolor: '#f8fafc',
  font: { color: '#1e293b', size: 11 },
};

const LIGHT_XAXIS = {
  gridcolor: '#e2e8f0', tickfont: { color: '#64748b' }, type: 'date',
  title: { font: { size: 10 } },
};
const LIGHT_YAXIS = (title) => ({ title, gridcolor: '#e2e8f0', tickfont: { color: '#64748b' }, rangemode: 'tozero' });

// â”€â”€ Model color palette â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const FC_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#d97706', '#7c3aed', '#0891b2', '#be185d'];

function forecastComparisonSeries() {
  const models = forecastData?.models || [];
  const members = new Set(models.filter(model => !model.comparison_only).map(model => model.model_id));
  const imported = (forecastData?.imported_comparisons || []).filter(model => !members.has(model.model_id));
  const importedIds = new Set(imported.map(model => model.model_id));
  return [...models.filter(model => !importedIds.has(model.model_id)), ...imported];
}

function comparisonSeriesLabel(series) {
  if (!series.comparison_only) return overviewModelName(series);
  return `${series.provider || series.model_id} · ${series.retrospective ? 'Retrospective' : 'Comparison'}`;
}

function modelRunTransitions(points, values, getRun) {
  const transitions = new Map();
  let lastRun = null;
  for (const [index, point] of points.entries()) {
    const run = appTime.parse(getRun(point)).getTime();
    if (!Number.isFinite(run) || run === lastRun || !Number.isFinite(values[index])) continue;
    lastRun = run;
    transitions.set(index, run);
  }
  return transitions;
}

function forecastRunMarkers(series, trace, unit) {
  const x = [], y = [], customdata = [];
  // Older saved forecasts only have series-level provenance for a single run.
  const runs = modelRunTransitions(series.hours, trace.y, hour =>
    hour.run_time_utc === undefined ? series.run_time_utc : hour.run_time_utc);
  for (const [index, run] of runs) {
    x.push(trace.x[index]);
    y.push(trace.y[index]);
    customdata.push(`${new Date(run).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  }
  if (!x.length) return [];
  return [{
    x, y, customdata,
    name: trace.name, type: 'scatter', mode: 'markers', yaxis: trace.yaxis,
    legendgroup: trace.legendgroup, showlegend: false,
    marker: {color: trace.line.color, size: 10, symbol: 'diamond', line: {color: '#fff', width: 1.5}},
    hovertemplate: `%{y}${unit}<br>Model run %{customdata}<extra>%{fullData.name}</extra>`,
  }];
}

// ── Best-series selection: blended consensus when available, else winner ─────
function bestSeries() {
  if (!forecastData) return null;
  if (forecastData.blend?.hours?.length) return forecastData.blend;
  const models = (forecastData.models || []).filter(model => !model.comparison_only && model.hours?.length);
  return models.find(m => m.model_id === _winnerModelId) || models[0] || null;
}

function bestSeriesLabel() {
  const blend = forecastData?.blend;
  const weights = forecastData?.calibration?.weights || {};
  if (blend?.hours?.length && Object.keys(weights).length) {
    const parts = Object.entries(weights).sort((a, b) => b[1] - a[1])
      .map(([id, w]) => `${overviewModelName({model_id: id})} ${(w * 100).toFixed(0)}%`);
    return `Calibrated blend (${parts.join(' + ')})`;
  }
  return blend?.hours?.length ? 'Calibrated blend' : overviewModelName(bestSeries());
}

let overviewHour = null;
let overviewHours = [];
let overviewMapTimeline = {times: []};
let overviewRadarTimes = [];
let overviewPinModelId = '';
const overviewHiddenModelIds = new Set();

const overviewModelNames = {
  ecmwf_global: 'ECMWF IFS', gfs_global: 'GFS', icon_global: 'ICON Global', icon_eu: 'ICON EU',
  arome_hd: 'AROME', arpege: 'ARPEGE', harmonie_eu: 'HARMONIE Europe', icon_it: 'ICON Italy',
  wrf_rio: 'WRF 1 km', wrf_333m: 'WRF 333 m', fuxicfd_rio: 'FuXi-CFD',
};
const overviewModelName = model => overviewModelNames[model?.model_id] || model?.provider || model?.model_id || 'Forecast';

function overviewSeries() {
  return forecastData?.models?.find(model =>
    model.model_id === overviewPinModelId && !model.comparison_only && model.hours?.length) || bestSeries();
}
function overviewSourceLabel(series) {
  return series && series === forecastData?.blend ? bestSeriesLabel() : overviewModelName(series);
}

function overviewWindModels() {
  return forecastComparisonSeries().filter(model => model.hours?.some(hour =>
    Number.isFinite(hour.ws_ms) || Number.isFinite(hour.wd_deg) || Number.isFinite(hour.gust_ms)));
}

function overviewVisibleWindSeries() {
  const models = overviewWindModels().filter(model => !overviewHiddenModelIds.has(model.model_id));
  const blend = forecastData?.blend;
  return {
    models,
    blend: blend?.hours?.length && document.getElementById('fcShowBlend').checked ? blend : null,
  };
}

function closestOverviewHour(time) {
  const target = fcPlotTime(time);
  if (target == null || !overviewHours.length) return -1;
  let index = 0;
  let distance = Infinity;
  overviewHours.forEach((hour, i) => {
    const delta = Math.abs(fcPlotTime(hour.time_utc) - target);
    if (delta < distance) { distance = delta; index = i; }
  });
  return index;
}

function setOverviewHour(index, {syncMap = true, user = false} = {}) {
  const hour = overviewHours[index];
  if (!hour) return;
  const slider = document.getElementById('overviewForecastTime');
  const label = fcLocalTime(hour.time_utc);
  const height = mastheadFactor();
  const knots = (value) => Number.isFinite(value) ? `${(value * MS_TO_KT * height).toFixed(1)} kt` : '';
  const speed = knots(hour.corrected_ws_ms ?? hour.ws_ms);
  const gust = knots(hour.corrected_gust_ms ?? hour.gust_ms);
  const direction = hour.corrected_wd_deg ?? hour.wd_deg;
  slider.value = index;
  slider.setAttribute('aria-valuetext', `${label} · ${appTime.label()}`);
  document.getElementById('overviewMapTime').value = label;
  const pin = [speed, Number.isFinite(direction) ? `${Math.round(direction) % 360}°` : '',
    gust ? `gust ${gust}` : ''].filter(Boolean).join(' · ');
  document.getElementById('overviewPinWind').value = pin || 'No pin forecast at this map time';
  if (syncMap) {
    overviewHour = hour.time_utc;
    publishOverviewMapTime(overviewHour);
    globalThis.overviewMap?.setForecastHour(overviewHour, user);
    if (typeof updateOverviewChartCursor === 'function') updateOverviewChartCursor(overviewHour);
  }
}

function publishOverviewMapTime(time) {
  if (typeof CustomEvent !== 'function') return;
  document.dispatchEvent(new CustomEvent('overview-map-time-selected', {detail: time}));
}

function overviewTimelineHours(series, nativeTimes) {
  const values = new Map();
  for (const hour of series?.hours || []) {
    const t = fcPlotTime(hour.time_utc);
    if (t != null) values.set(t, hour);
  }
  for (const time of nativeTimes) {
    const t = fcPlotTime(time);
    if (t != null && !values.has(t)) values.set(t, {time_utc: time});
  }
  return [...values.keys()].sort((a, b) => a - b).map(t => values.get(t));
}

function renderOverviewTimeline({syncMap = false} = {}) {
  const target = document.getElementById('overviewForecastHours');
  const modelTimes = overviewWindModels().flatMap(model => model.hours.map(hour => hour.time_utc));
  overviewHours = overviewTimelineHours(overviewSeries(), [...overviewMapTimeline.times, ...overviewRadarTimes, ...modelTimes]);
  target.hidden = !overviewHours.length;
  if (!overviewHours.length) {
    overviewHour = null;
    publishOverviewMapTime(null);
    if (syncMap) globalThis.overviewMap?.setForecastHour(null);
    return;
  }
  const slider = document.getElementById('overviewForecastTime');
  slider.max = overviewHours.length - 1;
  slider.disabled = overviewHours.length === 1;
  if (overviewMapTimeline.source === 'explicit' && overviewMapTimeline.requestedTime) {
    overviewHour = overviewMapTimeline.requestedTime;
    syncMap = false;
  }
  const selected = closestOverviewHour(overviewHour ?? Date.now());
  setOverviewHour(selected, {syncMap});
  const mapTime = overviewMapTimeline.resolvedTime;
  const status = document.getElementById('overviewMapFrameTime');
  const shown = overviewHours[selected]?.time_utc;
  const differs = mapTime && fcPlotTime(mapTime) !== fcPlotTime(shown);
  status.hidden = !differs;
  status.textContent = differs ? `GRIB frame ${fcLocalTime(mapTime)}` : '';
  if (!syncMap) publishOverviewMapTime(shown);
  updateOverviewChartCursor(shown);
}

function renderOverviewForecast() {
  const series = overviewSeries();
  globalThis.overviewMap?.setForecastReference?.(series);
  const {saved, active, status} = globalThis.rioRaceForecastContext?.(overviewWindModels()) || {};
  const run = fcPlotTime(series?.run_time_utc);
  document.getElementById('overviewForecastSource').textContent = series
    ? ['Pin forecast: ' + overviewSourceLabel(series),
      run != null ? `Run ${new Date(run).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '',
      appTime.label()].filter(Boolean).join(' · ')
    : '';
  const raceButton = document.getElementById('rioRaceOpen');
  const edit = document.getElementById('fcRaceEdit');
  const timeLabel = {hour: '2-digit', minute: '2-digit'};
  const caption = active ? `Race ${appTime.format(active.start, timeLabel)}–${appTime.format(active.end, timeLabel)}` : 'Race window';
  for (const button of [raceButton, edit]) {
    button.textContent = caption;
    button.title = saved ? `${fcLocalTime(saved.start)} – ${fcLocalTime(saved.end)} · ${appTime.label()}` : 'Set Rio race window';
  }
  edit.hidden = raceButton.hidden;
  const message = document.getElementById('overviewRaceContext');
  message.textContent = status === 'past' ? `Saved race window ended ${fcLocalTime(saved.end)}.`
    : status === 'outside' ? `Saved race window (${fcLocalTime(saved.start)}) is outside this forecast.` : '';
  message.hidden = !message.textContent;
  renderOverviewTimeline({syncMap: true});
}

document.addEventListener('overview-map-timeline-change', event => {
  const next = event.detail;
  if (overviewMapTimeline.source === 'explicit' && next.source === 'follow' && next.requestedTime) overviewHour = next.requestedTime;
  overviewMapTimeline = next;
  renderOverviewTimeline();
});
document.addEventListener('overview-radar-times', event => {
  overviewRadarTimes = event.detail;
  renderOverviewTimeline();
});
document.getElementById('overviewForecastTime').addEventListener('input', event => {
  setOverviewHour(Number(event.target.value), {syncMap: false});
});
document.getElementById('overviewForecastTime').addEventListener('change', event => {
  setOverviewHour(Number(event.target.value), {user: true});
});
document.getElementById('overviewForecastNow').addEventListener('click', () => {
  setOverviewHour(closestOverviewHour(Date.now()), {user: true});
});

function modelColor(modelId) {
  if (!forecastData) return '#94a3b8';
  const idx = forecastComparisonSeries().findIndex(m => m.model_id === modelId);
  return idx >= 0 ? FC_COLORS[idx % FC_COLORS.length] : '#94a3b8';
}

// â”€â”€ Called by app.js after successful validation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function setForecastParams(lat, lon, winnerModelId, biasWsMs, queryId = '') {
  _winnerModelId = winnerModelId || '';
  _biasWsMs = biasWsMs || 0;
  _validationQueryId = queryId || '';
  forecastData = null;
  _ensembleData = null;
  _gradientData = null;
}

// â”€â”€ Read current lat/lon from validation inputs â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function currentLatLon() {
  const lat = parseFloat(document.getElementById('lat').value);
  const lon = parseFloat(document.getElementById('lon').value);
  return (isNaN(lat) || isNaN(lon)) ? null : { lat, lon };
}

// â”€â”€ Tab switching â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
document.getElementById('fcRunBtn').addEventListener('click', loadForecast);
document.getElementById('fcCorrectedOnly')?.addEventListener('change', e => {
  _correctedOnly = e.target.checked;
  if (forecastData) renderAllCharts();
});
// Masthead height rescales displayed wind instantly — no re-fetch needed.
document.getElementById('fcMastHeight')?.addEventListener('input', () => {
  if (forecastData) { renderOverviewForecast(); renderBestForecastChart(); renderForecastTable(); }
});

// â”€â”€ API call â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function forecastHoursAhead() {
  const input = document.getElementById('fcHoursAhead');
  return parseInt(input?.value, 10) || parseInt(input?.defaultValue, 10) || 24;
}

async function loadForecast() {
  const requestId = ++_forecastRequest;
  const pos = currentLatLon();
  const status = document.getElementById('fcStatus');

  if (!pos) {
    status.textContent = 'Set coordinates in the sidebar first.';
    return;
  }

  const hoursAhead = forecastHoursAhead();
  beginManualForecast();
  status.textContent = 'Loading...';
  document.getElementById('fcRunBtn').disabled = true;

  try {
    const resp = await fetch('/api/forecast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: pos.lat,
        lon: pos.lon,
        winner_model_id: _winnerModelId,
        bias_ws_ms: _biasWsMs,
        query_id: _validationQueryId,
        hours_ahead: hoursAhead,
        radius_km: Number(document.getElementById('radius').value) || 50,
      }),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      let detail;
      try { detail = JSON.parse(txt).detail; } catch (_) { /* Non-JSON proxy error. */ }
      throw new Error(typeof detail === 'string' ? detail : `HTTP ${resp.status}: ${txt.slice(0, 200)}`);
    }
    const data = await resp.json();
    if (requestId !== _forecastRequest) return;
    renderPreparedForecast(data, null, null);
    document.getElementById('fcFreshness').classList.remove('is-stale');
    document.getElementById('fcFreshness').textContent = `On demand · loaded ${fcLocalTime(new Date().toISOString())}${fcArchiveNote(data)}`;
  } catch (err) {
    if (requestId === _forecastRequest) status.textContent = `Error: ${err.message}`;
  } finally {
    if (requestId === _forecastRequest) document.getElementById('fcRunBtn').disabled = false;
  }
}

// â”€â”€ Model toggle pills â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function renderModelToggles() {
  const container = document.getElementById('fcModelToggles');
  container.replaceChildren();
  if (!forecastData) return;
  const models = overviewWindModels();
  const pin = document.getElementById('fcPinModel');
  const selectable = forecastData.models.filter(model => !model.comparison_only && model.hours?.length);
  const automatic = forecastData.blend?.hours?.length ? 'Automatic · calibrated blend' : 'Automatic · ranked model';
  pin.replaceChildren(new Option(automatic, ''), ...selectable.map(model => new Option(overviewModelName(model), model.model_id)));
  if (!selectable.some(model => model.model_id === overviewPinModelId)) overviewPinModelId = '';
  pin.value = overviewPinModelId;
  document.getElementById('fcShowBlendOption').hidden = !forecastData.blend?.hours?.length;

  models.forEach(series => {
    const btn = document.createElement('button');
    const active = !overviewHiddenModelIds.has(series.model_id);
    btn.type = 'button';
    btn.className = 'model-toggle' + (active ? ' active' : '');
    btn.style.setProperty('--mt-color', modelColor(series.model_id));
    btn.setAttribute('aria-pressed', String(active));
    const dot = document.createElement('span');
    dot.className = 'mt-dot';
    btn.append(dot, comparisonSeriesLabel(series));
    const provider = series.provider && series.provider !== overviewModelName(series) ? series.provider : '';
    btn.title = [provider, series.retrospective ? 'Includes times before verified availability' : ''].filter(Boolean).join(' · ');
    btn.addEventListener('click', () => {
      const pressed = overviewHiddenModelIds.delete(series.model_id);
      if (!pressed) overviewHiddenModelIds.add(series.model_id);
      btn.classList.toggle('active', pressed);
      btn.setAttribute('aria-pressed', String(pressed));
      renderForecastWorkspace();
    });
    container.append(btn);
  });
}

// â”€â”€ Shared chart config â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// â”€â”€ Ensemble stats â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function computeEnsembleStats(selectedSeries) {
  const hourMs = 60 * 60 * 1000;
  const byTime = new Map();
  // The native traces keep their own cadence. Compare models on whole UTC hours.
  for (const [index, series] of selectedSeries.entries()) {
    for (const hour of series.hours) {
      const time = appTime.parse(hour.time_utc).getTime();
      if (time % hourMs !== 0) continue;
      if (!byTime.has(time)) byTime.set(time, new Map());
      if (Number.isFinite(hour.ws_ms)) byTime.get(time).set(index, hour.ws_ms * MS_TO_KT);
    }
  }
  const hours = [...byTime.keys()].sort((a, b) => a - b);
  const stats = {times: [], means: [], stds: [], upper: [], lower: [], counts: []};
  const round = value => +value.toFixed(2);
  for (let time = hours[0]; time <= hours.at(-1); time += hourMs) {
    const values = [...(byTime.get(time)?.values() || [])];
    const count = values.length;
    const mean = count < 2 ? null : values.reduce((sum, value) => sum + value, 0) / count;
    const sigma = mean == null ? null : Math.sqrt(
      values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (count - 1)
    );
    stats.times.push(new Date(time).toISOString());
    stats.means.push(mean == null ? null : round(mean));
    stats.stds.push(sigma == null ? null : round(sigma));
    stats.upper.push(sigma == null ? null : round(mean + sigma));
    stats.lower.push(sigma == null ? null : round(mean - sigma));
    stats.counts.push(count);
  }
  return stats;
}

function ensembleWindTraces(stats) {
  if (!stats.means.some(Number.isFinite)) return [];
  return [
    {
      x: stats.times, y: stats.upper, type: 'scatter', mode: 'lines',
      line: { width: 0 }, showlegend: false, hoverinfo: 'skip',
    },
    {
      x: stats.times, y: stats.lower, name: '+/-1 sigma', type: 'scatter', mode: 'lines',
      fill: 'tonexty', fillcolor: 'rgba(20,184,166,0.18)', line: { width: 0 }, hoverinfo: 'skip',
    },
    {
      x: stats.times, y: stats.means, name: 'Ensemble mean', type: 'scatter', mode: 'lines+markers',
      line: { color: '#000', width: 2, dash: 'dash' }, marker: { size: 4 },
      customdata: stats.counts, hovertemplate: '%{y:.2f} kt · %{customdata} models<extra>Ensemble mean</extra>',
    },
  ];
}

// â”€â”€ Value labels every 3h â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function every3hText(times, vals, fmt = v => String(v)) {
  return vals.map((v, i) => {
    const hour = Number(appTime.format(times[i], {hour: '2-digit'}));
    return (hour % 3 === 0 && v != null) ? fmt(v) : '';
  });
}

// â”€â”€ Wind speed cell color â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function windSpeedColor(kt) {
  const t = Math.min(1, Math.max(0, (kt - 5) / 20));
  const hue = Math.round(220 - t * 220);
  return `hsl(${hue}, 75%, 82%)`;
}

function overviewForecastRange(times, scope, race, now = Date.now()) {
  const valid = times.map(fcPlotTime).filter(Number.isFinite);
  const first = Math.min(...valid);
  const last = Math.max(...valid);
  if (!Number.isFinite(first) || first === last || scope === 'all') return null;
  const hour = 3_600_000;
  if (scope === 'auto' && race) {
    const start = fcPlotTime(race.start);
    const end = fcPlotTime(race.end);
    if (start != null && end != null && start < last && end > first) {
      return [Math.max(first, start - 2 * hour), Math.min(last, end + 2 * hour)];
    }
  }
  const start = now >= last ? first : Math.max(first, now);
  const end = Math.min(last, start + (scope === '24' ? 24 : 12) * hour);
  return [start, end];
}

function forecastWindTraces(model, {factor, color, gusts = false, combined = false}) {
  const x = model.hours.map(hour => hour.time_utc);
  const knots = value => Number.isFinite(value) ? value * factor : null;
  const name = combined ? 'Calibrated blend' : comparisonSeriesLabel(model);
  const group = combined ? 'calibrated-blend' : model.model_id;
  const line = {color, width: combined ? 2.5 : 2, shape: 'linear'};
  const common = {x, name, type: 'scatter', mode: 'lines+markers', line, marker: {size: 4, color},
    connectgaps: false, legendgroup: group};
  const labels = model.hours.map(hour => {
    const time = fcPlotTime(hour.run_time_utc ?? model.run_time_utc);
    return time == null ? '' : '<br>Run ' + new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  });
  const speed = combined ? hour => hour.corrected_ws_ms ?? hour.ws_ms : hour => hour.ws_ms;
  const bearing = combined ? hour => hour.corrected_wd_deg ?? hour.wd_deg : hour => hour.wd_deg;
  const wind = {...common, y: model.hours.map(hour => knots(speed(hour))), text: labels,
    showlegend: combined, legendrank: 1, hovertemplate: '%{y:.1f} kt%{text}<extra>%{fullData.name}</extra>'};
  const direction = {...common, y: model.hours.map(bearing), text: labels,
    yaxis: 'y2', showlegend: false, hovertemplate: '%{y:.0f}°%{text}<extra>%{fullData.name}</extra>'};
  const traces = [wind, direction];
  if (gusts) {
    const gust = model.hours.map(hour => knots(combined ? hour.corrected_gust_ms ?? hour.gust_ms : hour.gust_ms));
    if (gust.some(Number.isFinite)) traces.push({
      ...common, y: gust, name: name + ' gust', mode: x.length === 1 ? 'markers' : 'lines', showlegend: false,
      line: {...line, width: 1.6, dash: 'dash'}, text: labels,
      hovertemplate: 'Gust %{y:.1f} kt%{text}<extra>%{fullData.name}</extra>',
    });
  }
  if (!combined) traces.push(...forecastRunMarkers(model, wind, ' kt'), ...forecastRunMarkers(model, direction, '°'));
  return traces.filter(trace => trace.y.some(Number.isFinite));
}

function forecastUncertaintyTraces(model, factor) {
  const hours = model.hours;
  const x = hours.map(hour => hour.time_utc);
  const both = hour => Number.isFinite(hour.ws_p10_ms) && Number.isFinite(hour.ws_p90_ms);
  const lower = hours.map(hour => both(hour) ? hour.ws_p10_ms * factor : null);
  const upper = hours.map(hour => both(hour) ? hour.ws_p90_ms * factor : null);
  return overviewBand(x, lower, upper, 'P10–P90', {legendrank: 3, fillcolor: 'rgba(86,143,214,.22)'});
}

function overviewBand(x, lower, upper, name, options = {}) {
  if (!upper.some(Number.isFinite)) return [];
  const {fillcolor = 'rgba(86,143,214,.24)', ...traceOptions} = options;
  const common = {x, type: 'scatter', mode: 'lines', connectgaps: false, hoverinfo: 'skip', line: {width: 0}, ...traceOptions};
  return [
    {...common, y: lower, showlegend: false},
    {...common, y: upper, name, fill: 'tonexty', fillcolor},
  ];
}

function overviewComparisonTraces(models, height, spread, gusts = false) {
  const factor = height * MS_TO_KT;
  const references = models.flatMap(model =>
    forecastWindTraces(model, {factor, gusts, color: modelColor(model.model_id)}));
  if (!spread) return references;
  const sources = models.filter(model => !model.comparison_only);
  const spreadTraces = ensembleWindTraces(computeEnsembleStats(sources));
  return [...spreadTraces.map(trace => ({
    ...trace,
    y: trace.y.map(value => Number.isFinite(value) ? value * height : null),
    name: trace.name === 'Ensemble mean' ? 'Model mean' : trace.name ? 'Model spread (±1σ)' : trace.name,
    legendrank: trace.name === 'Ensemble mean' ? 3 : 4,
    ...(trace.customdata ? {line: {color: '#327d74', width: 1.7, dash: 'dash'}, marker: {size: 3}}
      : trace.fill ? {fillcolor: 'rgba(93,169,155,.20)'} : {}),
    hovertemplate: trace.customdata ? '%{y:.2f} kt · %{customdata} models<extra>Model mean</extra>' : trace.hovertemplate,
  })), ...references];
}

const overviewPlotDomains = {y: [.47, 1], y2: [0, .34]};

function overviewCursors(time) {
  const x = fcPlotTime(time);
  return Object.values(overviewPlotDomains).map(([y0, y1]) => ({
    type: 'line', name: 'overview-map-time', visible: x != null,
    x0: x ?? 0, x1: x ?? 0, xref: 'x', yref: 'paper', y0, y1,
    line: {color: '#7e91a6', width: 1, dash: 'dot'},
  }));
}
function updateOverviewChartCursor(time) {
  const chart = document.getElementById('fcBestChart');
  if (typeof Plotly === 'undefined' || !chart?.layout?.shapes?.length || !chart.offsetWidth) return;
  const timeMs = fcPlotTime(time);
  const position = {x0: timeMs ?? 0, x1: timeMs ?? 0, visible: timeMs != null};
  const update = {};
  chart.layout.shapes.forEach((shape, i) => {
    if (shape.name !== 'overview-map-time') return;
    for (const [key, value] of Object.entries(position)) {
      update[`shapes[${i}].${key}`] = value;
    }
  });
  if (Object.keys(update).length) Plotly.relayout(chart, update);
}

function overviewVisibleValues(traces, range) {
  const values = traces.flatMap(trace => trace.y.filter((value, i) => {
    if (!Number.isFinite(value)) return false;
    const time = fcPlotTime(trace.x[i]);
    return time != null && (!range || (time >= range[0] && time <= range[1]));
  }));
  return values.length ? values : traces.flatMap(trace => trace.y.filter(Number.isFinite));
}

function overviewDirectionScale(traces, range) {
  const wrap = value => ((value % 360) + 360) % 360;
  const courses = new Map();
  for (const trace of traces) {
    if (trace.yaxis !== 'y2' || trace.marker?.symbol === 'diamond') continue;
    courses.set(trace.legendgroup, {trace, y: unwrapWindDirections(trace.y)});
  }
  const anchorGroup = courses.keys().next().value;
  const anchorCourse = courses.get(anchorGroup);
  const midpoint = range ? (range[0] + range[1]) / 2
    : fcPlotTime(anchorCourse?.trace.x[Math.floor(anchorCourse.trace.x.length / 2)]);
  const points = ({trace, y}) => y.flatMap((angle, i) => {
    const time = fcPlotTime(trace.x[i]);
    return time != null && Number.isFinite(angle) ? [{angle, time}] : [];
  });
  const nearest = (samples, time) => samples.reduce((best, sample) =>
    !best || Math.abs(sample.time - time) < Math.abs(best.time - time) ? sample : best, null);
  const anchorPoints = anchorCourse ? points(anchorCourse) : [];
  for (const [group, course] of courses) {
    if (group === anchorGroup || !anchorPoints.length) continue;
    const anchor = nearest(points(course), midpoint);
    if (!anchor) continue;
    const reference = nearest(anchorPoints, anchor.time);
    const shift = 360 * Math.round((reference.angle - anchor.angle) / 360);
    course.y = course.y.map(value => value == null ? null : value + shift);
  }
  const visible = overviewVisibleValues([...courses.values()].map(({trace, y}) => ({...trace, y})), range);
  // Use the full compass if the plotted period spans more than one revolution.
  const min = Math.min(...visible), max = Math.max(...visible);
  if (!visible.length || max - min >= 315) {
    return {traces, axis: {range: [0, 360], tickvals: [0, 90, 180, 270, 360], ticksuffix: '°'}};
  }
  const step = [15, 30, 45, 60, 90].find(interval => max - min <= interval * 4);
  const lower = Math.floor((min - 2) / step) * step;
  const upper = Math.max(lower + 2 * step, Math.ceil((max + 2) / step) * step);
  const tickvals = [];
  for (let angle = lower; angle <= upper; angle += step) tickvals.push(angle);
  const axis = {range: [lower, upper], tickvals, ticktext: tickvals.map(value => wrap(value) + '°')};
  const chartTraces = traces.map(trace => {
    if (trace.yaxis !== 'y2') return trace;
    const course = courses.get(trace.legendgroup);
    if (trace.marker?.symbol !== 'diamond') {
      return {...trace, y: course.y, customdata: trace.y.map(value => Number.isFinite(value) ? wrap(value) : null),
        hovertemplate: '%{customdata:.0f}°%{text}<extra>%{fullData.name}</extra>'};
    }
    const at = new Map(course.trace.x.map((time, i) => [fcPlotTime(time), course.y[i]]));
    return {...trace, y: trace.x.map(time => at.get(fcPlotTime(time))),
      customdata: trace.customdata.map((run, i) => [run, wrap(trace.y[i])]),
      hovertemplate: '%{customdata[1]:.0f}°<br>Model run %{customdata[0]}<extra>%{fullData.name}</extra>'};
  });
  return {traces: chartTraces, axis};
}

function overviewRaceDecoration(race, times, range, mobile) {
  if (!race) return {bands: [], label: []};
  const valid = times.map(fcPlotTime).filter(Number.isFinite);
  const [first, last] = range || [Math.min(...valid), Math.max(...valid)];
  const x0 = Math.max(fcPlotTime(race.start), first, Math.min(...valid));
  const x1 = Math.min(fcPlotTime(race.end), last, Math.max(...valid));
  if (!(x0 < x1)) return {bands: [], label: []};
  const bands = Object.values(overviewPlotDomains).map(([y0, y1]) => ({
    type: 'rect', xref: 'x', yref: 'paper', x0, x1, y0, y1,
    line: {width: 1, color: 'rgba(146,119,63,.23)'}, fillcolor: 'rgba(192,168,113,.12)', layer: 'below',
  }));
  const label = (x1 - x0) / (last - first) >= (mobile ? .20 : .10) ? [{
    xref: 'x', yref: 'paper', x: (x0 + x1) / 2, y: 1.025, yanchor: 'bottom',
    text: 'Race window', font: {color: '#71634a', size: 11}, showarrow: false,
  }] : [];
  return {bands, label};
}

function renderBestForecastChart() {
  const panel = document.getElementById('fcBestPanel');
  const chart = document.getElementById('fcBestChart');
  if (!panel || !chart || panel.hidden) return;
  if (!forecastData) { panel.style.display = 'none'; return; }
  panel.style.display = '';

  const height = mastheadFactor();
  const factor = height * MS_TO_KT;
  const useSpread = document.getElementById('fcShowModelSpread').checked;
  const gusts = document.getElementById('fcShowGusts').checked;
  const {models, blend} = overviewVisibleWindSeries();
  const raw = overviewComparisonTraces(models, height, useSpread, gusts);
  const combined = blend ? forecastWindTraces(blend, {factor, color: '#263447', gusts, combined: true}) : [];
  const traces = [...(blend ? forecastUncertaintyTraces(blend, factor) : []), ...raw, ...combined];
  chart.hidden = !traces.length;
  document.getElementById('fcWindEmpty').hidden = !!traces.length;
  document.getElementById('fcBestTitle').textContent =
    document.getElementById('fcMastHeight').value + ' m · Model output at native times' + (gusts ? ' · Dashed: gusts' : '');
  const hasSpread = raw.some(trace => trace.name === 'Model spread (±1σ)');
  document.getElementById('fcCompareStatus').textContent = useSpread && !hasSpread
    ? 'Select two operational models with matching whole UTC hours to see their spread.'
    : hasSpread ? 'Mean and ±1σ use the selected operational models at matching whole UTC hours.' : '';
  if (!traces.length) return;

  const {active: race} = globalThis.rioRaceForecastContext?.([...models, blend]) ?? {};
  _forecastIsMobile = window.innerWidth < 700;
  const scope = document.getElementById('fcForecastRange').value;
  const times = traces.flatMap(trace => trace.x.filter((_, i) => Number.isFinite(trace.y[i])));
  const range = overviewForecastRange(times, scope, race);
  const direction = overviewDirectionScale(traces, range);
  const {bands, label} = overviewRaceDecoration(race, times, range, _forecastIsMobile);
  const maxWind = Math.max(0, ...overviewVisibleValues(traces.filter(trace => !trace.yaxis), range));
  const step = maxWind <= 10 ? 2.5 : maxWind <= 25 ? 5 : 10;
  const ceiling = Math.max(step * 2, Math.ceil(maxWind / step) * step);
  const axes = {gridcolor: '#e9eef3', tickfont: {size: 11, color: '#55687c'}, zeroline: false, fixedrange: true};
  const panelLabel = (labelText, y) => ({
    xref: 'paper', yref: 'paper', x: 0, y, xanchor: 'left', yanchor: 'bottom',
    text: labelText, font: {size: 12, color: '#263c52'}, showarrow: false,
  });
  const drawing = fcLocalPlot(chart, direction.traces, {
    ...LIGHT_LAYOUT, plot_bgcolor: '#fff', height: _forecastIsMobile ? 331 : 342,
    margin: {t: blend || hasSpread ? 65 : 35, b: 47, l: _forecastIsMobile ? 39 : 46, r: _forecastIsMobile ? 14 : 21},
    legend: {orientation: 'h', x: 0, y: 1.26, yanchor: 'top', xanchor: 'left', font: {size: 11}, itemsizing: 'constant'},
    hovermode: 'closest', hoverlabel: {bgcolor: '#fff', bordercolor: '#dce4ec', font: {color: '#1e293b', size: 12}},
    shapes: [...overviewCursors(overviewHour), ...bands],
    annotations: [panelLabel('Wind speed · kt', 1.025), panelLabel('Wind direction · °', .37), ...label],
    xaxis: {...LIGHT_XAXIS, ...axes, fixedrange: false, anchor: 'y2', automargin: true,
      title: {standoff: 6, font: {size: 11, color: '#55687c'}}, ...(range ? {range} : {})},
    yaxis: {...axes, domain: overviewPlotDomains.y, range: [0, ceiling + step * .1], tick0: 0, dtick: step},
    yaxis2: {...axes, domain: overviewPlotDomains.y2, ...direction.axis},
  }, {responsive: true, displayModeBar: false}, {compactTime: true, maxTicks: _forecastIsMobile ? 4 : 8, showRace: false});
  _bestForecastDrawing = drawing;
  drawing.then(() => {
    if (_bestForecastDrawing !== drawing) return;
    chart.removeListener('plotly_click', selectOverviewChartHour);
    chart.on('plotly_click', selectOverviewChartHour);
  });
}

function selectOverviewChartHour(event) {
  setOverviewHour(closestOverviewHour(event.points?.[0]?.x), {user: true});
}

function renderTempChart() {
  const panel = document.getElementById('fcTempPanel');
  const chartDiv = document.getElementById('fcTempChart');
  if (!panel || !chartDiv) return;
  if (_correctedOnly) { panel.style.display = 'none'; return; }

  const { models } = forecastData;
  const selected = models.filter(m => _selectedModels.has(m.model_id));
  const traces = [];

  selected.forEach(series => {
    const color = modelColor(series.model_id);
    const times = series.hours.map(h => h.time_utc);
    const temp = series.hours.map(h => h.temp_c != null ? +h.temp_c.toFixed(1) : null);
    if (!temp.some(v => v != null)) return;
    traces.push({
      x: times, y: temp, name: series.model_id,
      type: 'scatter', mode: 'lines+markers',
      line: { color, width: 1.5 },
      marker: { color, size: 4 },
    });
  });

  if (traces.length === 0) { panel.style.display = 'none'; return; }
  panel.style.display = '';

  const layout = {
    ...LIGHT_LAYOUT,
    height: 240,
    margin: { t: 15, b: 50, l: 55, r: 20 },
    showlegend: false,
    xaxis: { ...LIGHT_XAXIS },
    yaxis: { title: 'Temp ( degC)', gridcolor: '#e2e8f0', tickfont: { color: '#64748b' } },
  };

  fcLocalPlot(chartDiv, traces, layout, { responsive: true, displayModeBar: false });
}

// â”€â”€ Chart 4: Precipitation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function renderPrecipChart() {
  const panel = document.getElementById('fcPrecipPanel');
  const chartDiv = document.getElementById('fcPrecipChart');
  if (!panel || !chartDiv) return;
  if (_correctedOnly) { panel.style.display = 'none'; return; }

  const { winner_model_id, models } = forecastData;
  const winner = models.find(m => m.model_id === winner_model_id) || models[0];
  if (!winner) { panel.style.display = 'none'; return; }

  const times = winner.hours.map(h => h.time_utc);
  const precip = winner.hours.map(h => h.precip_mm != null ? +h.precip_mm.toFixed(2) : null);

  if (!precip.some(Number.isFinite)) { panel.style.display = 'none'; return; }
  panel.style.display = '';


  const layout = {
    ...LIGHT_LAYOUT,
    height: 220,
    margin: { t: 15, b: 50, l: 55, r: 20 },
    showlegend: false,
    xaxis: { ...LIGHT_XAXIS },
    yaxis: { title: 'Precip (mm/h)', gridcolor: '#e2e8f0', tickfont: { color: '#64748b' }, rangemode: 'tozero' },
    bargap: 0.15,
  };

  fcLocalPlot(chartDiv, [{
    x: times, y: precip,
    name: 'Precipitation',
    type: 'bar',
    marker: { color: '#60a5fa' },
  }], layout, { responsive: true, displayModeBar: false });
}

// â”€â”€ Render all charts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function renderAllCharts() {
  if (typeof renderForecastWorkspace === 'function') renderForecastWorkspace();
}

function renderVerification() {
  const panel = document.getElementById('fcVerificationPanel');
  const el = document.getElementById('fcVerification');
  if (!panel || !el) return;
  const c = forecastData?.calibration || {};
  const weights = c.weights || {};
  const rioEvidence = Object.entries(c.rio_blend_eligibility || {}).map(([id, evidence]) => {
    const status = weights[id] > 0 ? 'in blend' : evidence.eligible ? 'awaiting hourly coverage' : 'collecting evidence';
    return `${overviewModelName({model_id: id})} · ${evidence.n_samples}/${evidence.min_samples} timely pairs · ${status}`;
  });
  const participation = rioEvidence.length
    ? `<p class="fc-status">Rio blend · ${fcEscape(rioEvidence.join(' | '))}</p>` : '';
  panel.style.display = '';
  if (c.status === 'insufficient_history') {
    el.innerHTML = `<p class="fc-status">Insufficient local history (n=${c.n_effective ?? 0}). Best Forecast remains raw; ICON-EPS p10–p90 is shown separately.</p>${participation}`;
    return;
  }
  const weightsLabel = Object.entries(weights).sort((a, b) => b[1] - a[1])
    .map(([id, w]) => `${id} ${(w * 100).toFixed(0)}%`).join(' + ') || '—';
  const uncertaintyText = {
    eps_calibrated: `ICON-EPS ensemble spread, calibrated to local skill (×${(c.eps_factor ?? 0.65).toFixed(2)})`,
  }[c.uncertainty_source] || 'historical local-hour, regime and lead-matched residuals; recent bias correction fades with lead time';
  el.innerHTML = `<div class="meta-row"><span class="meta-label">Status:</span> ${fcEscape(c.status || "unknown")} &nbsp; <span class="meta-label">Band evidence (n eff.):</span> ${c.n_effective}</div>
    <div class="meta-row"><span class="meta-label">Method:</span> inverse-MSE blend of calibrated models &nbsp; <span class="meta-label">Weights:</span> ${fcEscape(weightsLabel)}</div>
    ${participation}
    <div class="meta-row"><span class="meta-label">Uncertainty:</span> ${uncertaintyText}.</div>
    <div id="fcErrorProfile" class="fc-error-profile" aria-label="Historical error profile by forecast hour"></div>
    <section class="fc-adjustments" aria-labelledby="fcAdjustmentsTitle">
      <div id="fcAdjustmentsTitle" class="fc-adjustments-title">Model adjustments · Δ TWS (kt)</div>
      <p class="fc-adjustments-note">Positive adds wind; negative removes it. Hover a value for raw → corrected wind and direction shift.</p>
      <div id="fcAdjustmentsTable" class="fc-adjustments-table"></div>
    </section>`;
  renderHistoricalErrorProfile();
  renderModelAdjustments();
}

function fcSigned(value, digits = 1) {
  if (value == null || !Number.isFinite(value)) return '—';
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)}`;
}

function fcDirectionShift(rawDeg, correctedDeg) {
  if (rawDeg == null || correctedDeg == null) return null;
  return ((correctedDeg - rawDeg + 540) % 360) - 180;
}

function fcRawBlendSpeed(timeIso, weights) {
  let sumU = 0, sumV = 0, total = 0;
  for (const [modelId, weight] of Object.entries(weights)) {
    const hour = forecastData?.models?.find(m => m.model_id === modelId)?.hours?.find(h => h.time_utc === timeIso);
    if (!hour || hour.blend_member === false || hour.ws_ms == null || hour.wd_deg == null) continue;
    const theta = hour.wd_deg * Math.PI / 180;
    sumU += weight * (-hour.ws_ms * Math.sin(theta));
    sumV += weight * (-hour.ws_ms * Math.cos(theta));
    total += weight;
  }
  return total ? Math.hypot(sumU / total, sumV / total) : null;
}

function renderModelAdjustments() {
  const target = document.getElementById('fcAdjustmentsTable');
  const series = bestSeries();
  const weights = forecastData?.calibration?.weights || {};
  const modelIds = Object.keys(weights).filter(id => forecastData?.models?.some(m => m.model_id === id));
  const ids = modelIds.length ? modelIds : [_winnerModelId].filter(Boolean);
  if (!target || !series?.hours?.length || !ids.length) return;

  const scroll = document.createElement('div');
  scroll.className = 'fc-adjustments-scroll';
  const table = document.createElement('table');
  table.className = 'fc-table fc-adjustments-data';
  table.innerHTML = `<thead><tr><th>Time (${appTime.label()})</th><th>Blend Δ</th>${ids.map(id => `<th>${fcEscape(id)} Δ</th>`).join('')}</tr></thead>`;
  const body = document.createElement('tbody');

  series.hours.forEach(blendHour => {
    const label = fcLocalTime(blendHour.time_utc);
    const rawBlend = fcRawBlendSpeed(blendHour.time_utc, weights);
    const blendCorrected = blendHour.corrected_ws_ms ?? blendHour.ws_ms;
    const blendDelta = rawBlend != null && blendCorrected != null ? (blendCorrected - rawBlend) * MS_TO_KT : null;
    const cells = [`<td class="fc-time">${label}</td>`, fcAdjustmentCell(blendDelta, rawBlend, blendCorrected, null, 'Blend')];
    ids.forEach(id => {
      const forecastHour = forecastData.models.find(m => m.model_id === id)?.hours?.find(h => h.time_utc === blendHour.time_utc);
      const hour = forecastHour?.blend_member === false ? null : forecastHour;
      const corrected = hour?.corrected_ws_ms ?? hour?.ws_ms;
      const delta = hour?.ws_ms != null && corrected != null ? (corrected - hour.ws_ms) * MS_TO_KT : null;
      const dirShift = fcDirectionShift(hour?.wd_deg, hour?.corrected_wd_deg ?? hour?.wd_deg);
      cells.push(fcAdjustmentCell(delta, hour?.ws_ms, corrected, dirShift, id));
    });
    const row = document.createElement('tr');
    row.innerHTML = cells.join('');
    body.appendChild(row);
  });
  table.appendChild(body);
  scroll.appendChild(table);
  target.replaceChildren(scroll);
}

function fcAdjustmentCell(deltaKt, rawMs, correctedMs, directionShift, label) {
  const cls = deltaKt > 0.05 ? 'fc-adjustment-up' : deltaKt < -0.05 ? 'fc-adjustment-down' : 'fc-adjustment-flat';
  const detail = rawMs == null || correctedMs == null
    ? `${label}: forecast unavailable`
    : `${label}: ${(rawMs * MS_TO_KT).toFixed(1)} → ${(correctedMs * MS_TO_KT).toFixed(1)} kt${directionShift != null ? ` · TWD ${fcSigned(directionShift, 0)}°` : ''}`;
  return `<td class="fc-adjustment ${cls}" title="${fcEscape(detail)}">${fcSigned(deltaKt)}<span class="fc-adjustment-unit"> kt</span></td>`;
}

function renderHistoricalErrorProfile() {
  const target = document.getElementById('fcErrorProfile');
  const winner = bestSeries();
  const rows = winner?.hours?.filter(h => h.calibration_sigma_along_ms != null && h.calibration_sigma_cross_ms != null) || [];
  if (!target || !rows.length || typeof Plotly === 'undefined') return;

  const times = rows.map(h => h.time_utc);
  const along = rows.map(h => +(h.calibration_sigma_along_ms * MS_TO_KT).toFixed(2));
  const cross = rows.map(h => +(h.calibration_sigma_cross_ms * MS_TO_KT).toFixed(2));
  const nEff = rows.map(h => h.calibration_n_effective);
  const sourceLabels = {
    eps_calibrated: 'ICON-EPS spread · calibrated to local skill',
    blend: 'Blended historical residuals',
    historical_hour_regime: 'Historical local-hour + regime residuals',
  };
  const source = sourceLabels[rows[0].calibration_uncertainty_source] || 'Recent regime residuals';
  const layout = {
    height: 245,
    margin: { l: 48, r: 15, t: 55, b: 65 },
    title: { text: 'Uncertainty along and across the wind', x: 0, xanchor: 'left', font: { size: 12 } },
    paper_bgcolor: 'white', plot_bgcolor: 'white',
    xaxis: { title: { font: { size: 10 } }, showgrid: false },
    yaxis: { title: { text: 'σ residual (kt)', font: { size: 10 } }, rangemode: 'tozero', gridcolor: '#e2e8f0' },
    legend: { orientation: 'h', y: -0.4, x: 0, font: { size: 10 } },
    hovermode: 'x unified',
  };
  fcLocalPlot(target, [
    { x: times, y: along, customdata: nEff, type: 'scatter', mode: 'lines', name: 'Along wind (1σ)', line: { color: '#0369a1', width: 2 }, hovertemplate: '%{y:.2f} kt · %{customdata:.1f} effective cases<extra>Along wind</extra>' },
    { x: times, y: cross, customdata: nEff, type: 'scatter', mode: 'lines', name: 'Across wind (1σ)', line: { color: '#64748b', width: 2, dash: 'dash' }, hovertemplate: '%{y:.2f} kt · %{customdata:.1f} effective cases<extra>Across wind</extra>' },
  ], layout, { responsive: true, displayModeBar: false });
  target.setAttribute('aria-label', `Wind uncertainty: ${source}. Hover for the number of effective cases.`);
}

// â”€â”€ ICON-EPS ensemble load + render â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function loadEnsemble() {
  const requestData = forecastData;
  const pos = currentLatLon();
  if (!pos) return;

  const statusEl = document.getElementById('fcEpsStatus');
  const row = document.getElementById('fcIconEpsRow');
  const badge = document.getElementById('fcEpsSpreadBadge');

  if (statusEl) statusEl.textContent = 'Loading ICON-EPS…';
  if (badge) badge.style.display = 'none';
  if (row) row.style.display = '';

  const hoursAhead = forecastHoursAhead();

  try {
    const resp = await fetch(
      `/api/forecast-ensemble?lat=${pos.lat}&lon=${pos.lon}&hours=${Math.min(hoursAhead, 120)}`
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 120)}`);
    const result = await resp.json();
    if (requestData !== forecastData) return;
    _ensembleData = result;

    if (statusEl) statusEl.textContent = `${_ensembleData.n_members} members`;
    if (badge) {
      const lbl = _ensembleData.spread_label;
      badge.textContent = `${lbl}  ·  ${_ensembleData.spread_kt} kt spread`;
      badge.className = `badge badge-eps-${lbl}`;
      badge.style.display = '';
    }
    _renderEpsTwsChart();
    _renderEpsTwdChart();
  } catch (err) {
    if (requestData !== forecastData) return;
    if (statusEl) statusEl.textContent = `ICON-EPS unavailable: ${err.message}`;
    // keep row visible so the error message is readable
  }
}

function renderIconEpsCharts() {
  if (!_ensembleData) return;
  _renderEpsTwsChart();
  _renderEpsTwdChart();
}

function unwrapWindDirections(values) {
  let previous = null;
  return values.map(value => {
    if (!Number.isFinite(value)) return null;
    if (previous != null) value += 360 * Math.round((previous - value) / 360);
    previous = value;
    return value;
  });
}

function _renderEpsTwsChart() {
  if (!_ensembleData) return;
  const {times, p10, p25, p50, p75, p90} = _ensembleData.tws;
  renderEpsBoxes('fcIconEpsTwsChart', times, [p10, p25, p50, p75, p90]);
}

function _renderEpsTwdChart() {
  if (!_ensembleData) return;
  const {times, p50, p10_dev, p25_dev, p50_dev, p75_dev, p90_dev} = _ensembleData.twd;
  const reference = unwrapWindDirections(p50);
  const values = [p10_dev, p25_dev, p50_dev, p75_dev, p90_dev].map(deviations =>
    reference.map((mean, i) => Number.isFinite(mean) && Number.isFinite(deviations?.[i]) ? mean + deviations[i] : null));
  renderEpsBoxes('fcIconEpsTwdChart', times, values, reference);
}

function renderEpsBoxes(id, times, percentiles, directionReference = null) {
  const el = document.getElementById(id);
  if (!el) return;
  const direction = directionReference !== null;
  const timeline = times.map(fcPlotTime);
  const validTimes = timeline.filter(Number.isFinite);
  const spacing = validTimes.slice(1).map((time, i) => time - validTimes[i]).filter(gap => gap > 0);
  const cadence = spacing.length ? Math.min(...spacing) : 3600e3;
  const width = cadence * .54;
  const rows = timeline.flatMap((time, i) => {
    const [p10, p25, p50, p75, p90] = percentiles.map(values => values[i]);
    if (!Number.isFinite(time) || ![p10, p25, p75, p90].every(Number.isFinite) ||
        !(p10 <= p25 && p25 <= p75 && p75 <= p90)) return [];
    if (Number.isFinite(p50) && p25 <= p50 && p50 <= p75) return [{time, p10, p25, p50, p75, p90}];
    const mean = directionReference?.[i];
    return Number.isFinite(mean) ? [{time, p10, p25, p75, p90, mean}] : [];
  });
  const boxes = rows.filter(row => row.p50 != null);
  const archived = rows.filter(row => row.mean != null);
  const traces = [];
  const shapes = [];
  const ink = '#315f91';
  const fill = 'rgba(86,143,214,.22)';
  const wrap = value => ((value % 360) + 360) % 360;
  const unit = direction ? '°' : ' kt';
  const format = value => (direction ? String(Math.round(wrap(value)) % 360) : value.toFixed(1)) + unit;
  if (boxes.length) {
    traces.push({
      type: 'box', name: 'ICON-EPS', x: boxes.map(row => row.time), width,
      lowerfence: boxes.map(row => row.p10), q1: boxes.map(row => row.p25),
      median: boxes.map(row => row.p50), q3: boxes.map(row => row.p75), upperfence: boxes.map(row => row.p90),
      line: {color: ink, width: 1.15}, fillcolor: fill, boxpoints: false, hoverinfo: 'skip', whiskerwidth: .55,
    });
  }
  // Older saved forecasts have the circular mean and four quantiles, with no median.
  for (const {time, p10, p25, p75, p90} of archived) {
    const line = {color: ink, width: 1.15};
    const tick = width * .275;
    shapes.push(
      {type: 'line', x0: time, x1: time, y0: p10, y1: p25, line},
      {type: 'line', x0: time, x1: time, y0: p75, y1: p90, line},
      {type: 'line', x0: time - tick, x1: time + tick, y0: p10, y1: p10, line},
      {type: 'line', x0: time - tick, x1: time + tick, y0: p90, y1: p90, line},
      {type: 'rect', x0: time - width / 2, x1: time + width / 2, y0: p25, y1: p75, line, fillcolor: fill},
    );
  }
  const hoverPoints = (points, useMean = false) => ({
    type: 'scatter', mode: 'markers', name: useMean ? 'Circular mean (archive)' : 'ICON-EPS',
    x: points.map(row => row.time), y: points.map(row => useMean ? row.mean : row.p50),
    showlegend: useMean, marker: {size: useMean ? 4 : 12, color: useMean ? ink : 'rgba(0,0,0,.001)'},
    customdata: points.map(row => [
      (useMean ? 'Circular mean ' + format(row.mean) : 'Median ' + format(row.p50)),
      'Box ' + format(row.p25) + ' – ' + format(row.p75),
      'Whiskers ' + format(row.p10) + ' – ' + format(row.p90),
    ].join('<br>')),
    hovertemplate: '%{customdata}<extra>ICON-EPS</extra>',
  });
  if (boxes.length) traces.push(hoverPoints(boxes));
  if (archived.length) traces.push(hoverPoints(archived, true));

  const first = Math.min(...validTimes), last = Math.max(...validTimes);
  const models = (forecastData?.models || []).filter(model => !model.comparison_only);
  const preferred = _ensembleData.model === 'icon_global' ? 'icon_global' : 'icon_eu';
  const overlay = models.find(model => model.model_id === preferred) ||
    models.find(model => model.model_id === forecastData.winner_model_id) || models[0];
  if (overlay) {
    const hours = overlay.hours.filter(hour => {
      const time = fcPlotTime(hour.time_utc);
      return time != null && time >= first && time <= last;
    });
    const directions = direction ? timeline.flatMap((time, i) =>
      Number.isFinite(time) && Number.isFinite(directionReference[i]) ? [[time, directionReference[i]]] : []) : [];
    const y = hours.map(hour => {
      if (!direction) return Number.isFinite(hour.ws_ms) ? hour.ws_ms * MS_TO_KT : null;
      if (!Number.isFinite(hour.wd_deg)) return null;
      const time = fcPlotTime(hour.time_utc);
      const closest = directions.reduce((best, point) =>
        !best || Math.abs(point[0] - time) < Math.abs(best[0] - time) ? point : best, null);
      if (!closest || Math.abs(closest[0] - time) > cadence / 2) return null;
      return hour.wd_deg + 360 * Math.round((closest[1] - hour.wd_deg) / 360);
    });
    if (y.some(Number.isFinite)) traces.push({
      type: 'scatter', mode: 'lines+markers', name: overviewModelName(overlay) + ' (det.)',
      x: hours.map(hour => hour.time_utc), y, connectgaps: false,
      line: {color: '#263c50', width: 1.55}, marker: {size: 3},
      customdata: y.map(value => Number.isFinite(value) ? format(value) : ''),
      hovertemplate: '%{customdata}<extra>%{fullData.name}</extra>',
    });
  }

  const yaxis = LIGHT_YAXIS(direction ? 'Direction (°)' : 'Wind (kt)');
  if (direction) {
    delete yaxis.rangemode;
    const values = [...rows.flatMap(row => [row.p10, row.p90]), ...traces.flatMap(trace => trace.y || [])].filter(Number.isFinite);
    if (values.length) {
      const min = Math.min(...values), max = Math.max(...values);
      const step = max - min < 90 ? 15 : max - min < 225 ? 45 : 90;
      const ticks = [];
      for (let value = Math.floor(min / step) * step; value <= max + step; value += step) ticks.push(value);
      const pad = Math.max(5, (max - min) * .06);
      Object.assign(yaxis, {range: [min - pad, max + pad], tickvals: ticks, ticktext: ticks.map(value => wrap(value) + '°')});
    }
  }
  const xaxis = {...LIGHT_XAXIS};
  if (validTimes.length) xaxis.range = [first - width * .65, last + width * .65];
  fcLocalPlot(el, traces, {
    ...LIGHT_LAYOUT, height: 245, margin: {t: 34, b: 42, l: 56, r: 16},
    legend: {orientation: 'h', x: 0, y: 1.15}, hovermode: 'x unified', shapes, xaxis, yaxis,
  }, {responsive: true, displayModeBar: false}, {compactTime: true});
}

// ── Gradient wind (925 hPa) ──────────────────────────────────────────────────────
async function loadGradientWind() {
  const requestData = forecastData;
  const pos = currentLatLon();
  const panel = document.getElementById('fcGradientPanel');
  const statusEl = document.getElementById('fcGradientStatus');
  if (!pos || !panel) return;

  panel.style.display = '';
  if (statusEl) statusEl.textContent = 'Loading…';

  const hoursAhead = forecastHoursAhead();

  try {
    const resp = await fetch(
      `/api/gradient-wind?lat=${pos.lat}&lon=${pos.lon}&hours=${Math.min(hoursAhead, 168)}`
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 120)}`);
    const result = await resp.json();
    if (requestData !== forecastData) return;
    _gradientData = result;
    if (statusEl) statusEl.textContent = _gradientData.model;
    renderGradientChart();
  } catch (err) {
    if (requestData !== forecastData) return;
    if (statusEl) statusEl.textContent = `unavailable: ${err.message}`;
  }
}

function renderGradientChart() {
  const el = document.getElementById('fcGradientChart');
  if (!el || !_gradientData) return;
  const { times, ws925_kt, wd925_deg, ws10_kt, wd10_deg } = _gradientData;

  const traces = [
    { x: times, y: ws925_kt, name: '925 hPa TWS (kt)',
      type: 'scatter', mode: 'lines+markers',
      line: { color: '#7c3aed', width: 2 },
      marker: { color: '#7c3aed', size: 4 },
      yaxis: 'y1' },
    { x: times, y: ws10_kt, name: '10 m TWS (kt)',
      type: 'scatter', mode: 'lines',
      line: { color: '#94a3b8', width: 1.5, dash: 'dash' },
      yaxis: 'y1' },
    { x: times, y: wd925_deg, name: '925 hPa TWD (deg)',
      type: 'scatter', mode: 'lines+markers',
      line: { color: '#dc2626', width: 1.5 },
      marker: { color: '#dc2626', size: 4 },
      connectgaps: false,
      yaxis: 'y2' },
    { x: times, y: wd10_deg, name: '10 m TWD (deg)',
      type: 'scatter', mode: 'lines',
      line: { color: '#f87171', width: 1.5, dash: 'dash' },
      connectgaps: false,
      yaxis: 'y2' },
  ];

  fcLocalPlot(el, traces, {
    ...LIGHT_LAYOUT,
    height: 365,
    margin: { t: 20, b: 50, l: 51, r: 18 },
    legend: { orientation: 'h', x: 0, y: 1.12, font: { size: 10 } },
    xaxis: { ...LIGHT_XAXIS, anchor: 'y2' },
    yaxis: { ...LIGHT_YAXIS('Wind · kt'), domain: [.45, 1], zeroline: false },
    yaxis2: {
      title: 'Direction · °', domain: [0, .34],
      range: [0, 360], dtick: 90,
      gridcolor: '#e2e8f0',
      tickfont: { color: '#dc2626' },
      titlefont: { color: '#dc2626' },
    },
  }, { responsive: true, displayModeBar: false });
}

// â”€â”€ Hourly forecast table â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function renderForecastTable() {
  const wrap = document.getElementById('fcTableWrap');
  if (!wrap) return;

  const mf = mastheadFactor();
  const winner = overviewSeries();
  if (!winner) { wrap.style.display = 'none'; return; }
  wrap.innerHTML = '';
  wrap.style.display = '';

  const heading = document.createElement('div');
  heading.className = 'fc-chart-title';
  heading.textContent = `Hourly forecast · ${overviewSourceLabel(winner)}`;
  wrap.appendChild(heading);

  const scrollWrap = document.createElement('div');
  scrollWrap.className = 'fc-table-scroll';

  const hasPrecip = winner.hours.some(h => h.precip_mm != null);
  let colHtml = `<th>Time (${appTime.label()})</th><th>TWS p10–p90 (kt)</th>`;
  colHtml += '<th>Gust max (kt)</th><th>TWD p10–p90 ( deg)</th><th>Temp ( degC)</th>';
  if (hasPrecip) colHtml += '<th>Rain</th>';
  colHtml += '<th class="note-col">Notes</th>';

  const table = document.createElement('table');
  table.className = 'fc-table';
  table.innerHTML = `<thead><tr>${colHtml}</tr></thead>`;

  const tbody = document.createElement('tbody');
  for (const hour of winner.hours) {
    const ws_kt = hour.corrected_ws_ms != null ? (hour.corrected_ws_ms * MS_TO_KT * mf).toFixed(1) : (hour.ws_ms != null ? (hour.ws_ms * MS_TO_KT * mf).toFixed(1) : null);
    const wsRange = hour.ws_p10_ms != null && hour.ws_p90_ms != null ? `${(hour.ws_p10_ms * MS_TO_KT * mf).toFixed(1)}–${(hour.ws_p90_ms * MS_TO_KT * mf).toFixed(1)}` : (ws_kt ?? ' - ');
    const gust_kt = (hour.corrected_gust_ms ?? hour.gust_ms) != null ? ((hour.corrected_gust_ms ?? hour.gust_ms) * MS_TO_KT * mf).toFixed(1) : null;
    const wd = hour.wd_p10_deg != null && hour.wd_p90_deg != null ? `${Math.round(hour.wd_p10_deg)}–${Math.round(hour.wd_p90_deg)}°` : (hour.corrected_wd_deg ?? hour.wd_deg) != null ? Math.round(hour.corrected_wd_deg ?? hour.wd_deg) + '°' : ' - ';
    const temp = hour.temp_c != null ? hour.temp_c.toFixed(1) : ' - ';
    const precip = hour.precip_mm != null ? hour.precip_mm.toFixed(2) : ' - ';

    const label = fcLocalTime(hour.time_utc);
    const wsColor = ws_kt != null ? windSpeedColor(+ws_kt) : '';
    const gustColor = gust_kt != null ? windSpeedColor(+gust_kt) : '';

    const tr = document.createElement('tr');
    let cells = `<td class="fc-time">${label}</td>`;
    cells += `<td class="fc-num" style="background:${wsColor}">${wsRange}</td>`;
    cells += `<td class="fc-num" style="background:${gustColor}">${gust_kt ?? ' - '}</td>`;
    cells += `<td class="fc-num">${wd}</td>`;
    cells += `<td class="fc-num">${temp}</td>`;
    if (hasPrecip) cells += `<td class="fc-num">${precip}</td>`;
    cells += `<td class="note-cell" contenteditable="true"></td>`;
    tr.innerHTML = cells;
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  scrollWrap.appendChild(table);
  wrap.appendChild(scrollWrap);
}


// Forecast workspace: render archived results without issuing provider requests.
function fcEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
}
function fcAge(iso) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (!Number.isFinite(minutes)) return 'at an unknown time';
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${(minutes / 60).toFixed(1)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
}
function resetForecastLocation() {
  _forecastRequest += 1;
  forecastData = null; _forecastValidation = null; _forecastComparison = null;
  _ensembleData = null; _gradientData = null;
  _winnerModelId = ''; _biasWsMs = 0; _validationQueryId = '';
  overviewPinModelId = '';
  overviewHiddenModelIds.clear();
  overviewMapTimeline = {times: []};
  document.getElementById('fcRunBtn').disabled = false;
  document.getElementById('fcStatus').textContent = '';
  document.getElementById('fcFreshness').classList.remove('is-stale');
  document.getElementById('fcBestPanel').style.display = 'none';
  document.getElementById('fcDetailDialog')?.close();
  document.getElementById('fcSourceDialog')?.close();
  document.getElementById('wxDetails').open = false;
  document.querySelectorAll('#fcIconEpsRow, #fcGradientPanel, #fcTempPrecipRow, #fcTableWrap').forEach(el => { el.style.display = 'none'; });
  document.getElementById('fcModelToggles').replaceChildren();
  document.getElementById('fcExtrasStatus').textContent = '';
  document.getElementById('fcGradientPanel').style.display = 'none';
  document.getElementById('fcIconEpsRow').style.display = 'none';
  globalThis.renderRioForecast?.(null);
  overviewHour = null;
  globalThis.overviewMap?.renderForecast(null, null);
  renderOverviewForecast();
  if (typeof bfClearArchivedRange === 'function') bfClearArchivedRange();
  renderNowStations(null); renderForecastChanges(); renderAllCharts();
  if (typeof renderBriefingTab === 'function' && document.getElementById('tab-briefing').classList.contains('active')) renderBriefingTab();
}
function fcArchiveNote(data) {
  const fallbacks = data?.archive_fallbacks || [];
  if (!fallbacks.length) return '';
  return ' · Archived data: ' + fallbacks.map(item =>
    `${item.model_id} (fetched ${fcLocalTime(item.fetched_at_utc)}, available through ${fcLocalTime(item.last_valid_time_utc)})`
  ).join('; ');
}

function renderPreparedForecast(data, validation = null, comparison = null) {
  validation = validation || (data.observation_points ? {observation_points: data.observation_points, stations_used: data.stations_used || [], station_series: data.station_series || []} : _forecastValidation);
  forecastData = data;
  if (typeof bfClearArchivedRange === 'function') bfClearArchivedRange();
  globalThis.renderRioForecast?.(data);
  _forecastValidation = validation; _forecastComparison = comparison;
  _winnerModelId = data.winner_model_id || validation?.winner_model_id || '';
  globalThis.overviewMap?.renderForecast(data, validation);
  renderOverviewForecast();
  _validationQueryId = validation?.query_id || '';
  _biasWsMs = data.bias_ws_ms || 0;
  _ensembleData = null; _gradientData = null;
  _selectedModels = new Set(forecastComparisonSeries().map(m => m.model_id));
  const cal = data.calibration || {};
  document.getElementById('fcStatus').textContent = cal.status === 'insufficient_history'
    ? 'Limited local history · raw forecast where correction is unavailable.' : `Correction: ${fcBiasSource(cal)} · model weights: ${cal.model_weight_window_hours || 6}h`;
  document.getElementById('fcExtrasStatus').textContent = '';
  document.getElementById('fcGradientPanel').style.display = 'none';
  document.getElementById('fcIconEpsRow').style.display = 'none';
  renderNowStations(validation); renderForecastChanges(); renderModelToggles(); renderAllCharts();
  if (document.getElementById('wxDetails').open && typeof renderWeatherTab === 'function') renderWeatherTab(true);
  resizeForecastCharts();
  if (document.getElementById('tab-briefing').classList.contains('active') && typeof renderBriefingTab === 'function') renderBriefingTab();
}
function renderNowStations(validation) {
  _forecastValidation = validation;
  if (globalThis.renderOverviewObservations?.(validation)) return;
  const container = document.getElementById('fcNowStations');
  container.replaceChildren();
  const latest = new Map();
  const rioPoints = typeof currentRioObservationPoints === 'function' ? currentRioObservationPoints() : [];
  for (const point of [...rioPoints, ...(validation?.observation_points || [])]) {
    const old = latest.get(point.station_id);
    if (!old || new Date(point.time_utc) > new Date(old.time_utc)) latest.set(point.station_id, point);
  }
  const points = [...latest.values()].sort((a, b) => new Date(b.time_utc) - new Date(a.time_utc)).slice(0, 6);
  if (!points.length) { const p = document.createElement('p'); p.className = 'fc-empty'; p.textContent = 'No recent station observations available for this location.'; container.append(p); return; }
  points.forEach(point => {
    const station = (validation?.stations_used || []).find(s => s.station_id === point.station_id);
    const rioAirportName = typeof rioPointSelected === 'function' && rioPointSelected()
      ? { METAR_SBRJ: 'Santos Dumont', METAR_SBGL: 'Galeão' }[point.station_id] : '';
    const stationName = station?.name || rioAirportName || point.station_id;
    const item = document.createElement('button');
    item.className = 'fc-now-station';
    item.type = 'button';
    item.addEventListener('click', () => openForecastStation(point.station_id));
    item.setAttribute('aria-label', `View observed and forecast wind at ${stationName}`);
    const name = document.createElement('span'); name.className = 'fc-now-name'; name.textContent = stationName;
    const wind = document.createElement('span'); wind.className = 'fc-now-wind';
    wind.textContent = Number.isFinite(point.ws_ms) ? `${(point.ws_ms * MS_TO_KT).toFixed(1)} kt` : '—';
    const dir = document.createElement('span'); dir.textContent = Number.isFinite(point.wd_deg) ? `${Math.round(point.wd_deg)}°` : '—'; wind.append(dir);
    if (Number.isFinite(point.gust_ms)) {
      const gust = document.createElement('span'); gust.textContent = `gust ${(point.gust_ms * MS_TO_KT).toFixed(1)} kt`; wind.append(gust);
    }
    const age = document.createElement('span'); age.className = 'fc-now-age'; age.textContent = `${point.source || 'Station'} · ${fcAge(point.time_utc)}`;
    age.title = fcLocalTime(point.time_utc);
    if (Date.now() - new Date(point.time_utc).getTime() > (rioAirportName ? 90 : 180) * 60000) {
      age.classList.add('is-stale'); age.textContent += ' · stale';
    }
    const hint = document.createElement('span'); hint.className = 'fc-now-hint';
    hint.textContent = rioAirportName ? 'Airport wind station · history ↗' : 'Observed vs forecast ↗';
    item.append(name, wind, age, hint); container.append(item);
  });
  appendObservationCredits(container, [...latest.values()]);
}
function fcBiasSource(cal) {
  const sources = {recent_6h:'rolling 6h',recent_3h:'last 3h',fallback_6h:'6h fallback',fallback_24h:'24h fallback',fallback_48h:'48h fallback',historical:'historical fallback',raw:'no recent correction',mixed:'different windows per model'};
  return sources[cal.bias_source] || (cal.bias_window_hours ? `last ${cal.bias_window_hours}h` : 'awaiting evidence');
}
function renderBiasSummary() {
  const cal = forecastData?.calibration || {};
  const drift = cal.drift || {};
  let summary = forecastData ? `Bias: ${fcBiasSource(cal)}.` : 'Current correction is assessed separately from the analysis history.';
  if (cal.latest_observation_utc) summary += ` Latest observation ${fcAge(cal.latest_observation_utc)}.`;
  if (Number.isFinite(drift.delta_speed_ms)) {
    summary += ` Recent bias change: ${fcSigned(drift.delta_speed_ms * MS_TO_KT)} kt`;
    if (Number.isFinite(drift.delta_direction_deg)) summary += ` / ${fcSigned(drift.delta_direction_deg, 0)}°`;
    summary += ` across ${drift.station_count || 0} matched stations.`;
  } else if (forecastData) summary += ' Not enough matched observations to assess a bias change.';
  const bias = document.getElementById('fcBiasSummary'); bias.textContent = summary;
  bias.classList.toggle('is-stale', ['changing','changed','shifting','drift_detected'].includes(drift.status));
}
function renderForecastChanges() {
  renderBiasSummary();
  const container = document.getElementById('fcRunComparison'); container.replaceChildren();
  const comparison = _forecastComparison;
  const models = comparison?.models || [];
  if (!models.length) {
    const p = document.createElement('p'); p.className = 'fc-empty';
    p.textContent = selectedLocationRecord?.monitoring_enabled ? 'A comparison appears after two different forecasts have been collected.' : 'Follow a saved location to compare successive forecasts.';
    container.append(p); return;
  }
  const note = document.createElement('p'); note.className = 'fc-comparison-note';
  note.textContent = 'Raw wind at matching valid times. Source cycles where available; otherwise the last changed saved forecasts.'; container.append(note);
  const table = document.createElement('table'); table.className = 'fc-comparison-table';
  table.innerHTML = '<thead><tr><th>Model</th><th>Mean wind change</th><th>Largest change</th><th>Direction</th><th>Matched times</th></tr></thead>';
  const body = document.createElement('tbody');
  models.forEach(model => {
    const row = document.createElement('tr');
    const values = [model.model_id,fcSigned(Number.isFinite(model.mean_ws_change_ms) ? model.mean_ws_change_ms * MS_TO_KT : null) + ' kt',Number.isFinite(model.max_abs_ws_change_ms) ? (model.max_abs_ws_change_ms * MS_TO_KT).toFixed(1) + ' kt' : '—',fcSigned(model.mean_wd_change_deg, 0) + '°',model.overlap_hours];
    values.forEach((value, index) => {
      const td = document.createElement('td');
      if (index === 0) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'fc-model-detail';
        button.textContent = `${value} ↗`; button.addEventListener('click', () => openForecastChange(model.model_id)); td.append(button);
      } else td.textContent = value ?? '—';
      row.append(td);
    }); body.append(row);
  });
  table.append(body); const wrap = document.createElement('div'); wrap.className = 'fc-comparison-scroll'; wrap.append(table); container.append(wrap);

}
function fcRefreshTimeLabels() {
  renderOverviewForecast();
  if (!forecastData) return;
  renderNowStations(_forecastValidation);
  renderForecastChanges();
  renderAllCharts();
  renderBiasSummary();
  if (document.getElementById('wxDetails').open && typeof renderWeatherTab === 'function') renderWeatherTab();
  resizeForecastCharts();
}

function resizeForecastCharts() {
  requestAnimationFrame(() => {
    document.querySelectorAll('.tab-panel.active .js-plotly-plot').forEach(el => { if (el.offsetWidth && el.offsetHeight) Plotly.Plots.resize(el); });
  });
}
document.getElementById('wxDetails').addEventListener('toggle', e => { if (e.target.open && forecastData && typeof renderWeatherTab === 'function') { renderWeatherTab(); resizeForecastCharts(); } });
document.addEventListener('rio-race-window-change', () => {
  renderOverviewForecast();
  if (forecastData) renderAllCharts();
});
const forecastDetailLoads = new Map();
function ensureForecastDetail(view, retry = false) {
  const snapshot = forecastData;
  if (!snapshot) return;
  const button = document.getElementById('fcLoadExtras');
  const label = document.getElementById('fcExtrasStatus');
  const upper = view === 'upperair';
  const loaded = upper ? _gradientData : _ensembleData;
  let request = forecastDetailLoads.get(view);
  if (!loaded && (request?.snapshot !== snapshot || retry && !request.pending)) {
    request = {snapshot, pending: true};
    forecastDetailLoads.set(view, request);
    const load = upper ? loadGradientWind : loadEnsemble;
    load().finally(() => {
      request.pending = false;
      if (snapshot === forecastData && forecastWorkspaceView === view) ensureForecastDetail(view);
    });
  }
  const pending = !loaded && request?.pending;
  button.hidden = !!loaded || !!pending;
  button.textContent = upper ? 'Retry upper-air data' : 'Retry ensemble data';
  label.textContent = pending ? (upper ? 'Loading 925 hPa and surface wind…' : 'Loading ICON-EPS…') : '';
}
document.getElementById('fcLoadExtras').addEventListener('click', () => ensureForecastDetail(forecastWorkspaceView, true));

function renderForecastSourceDialog() {
  const winner = overviewSeries();
  const panel = document.getElementById('fcVerificationPanel');
  panel.hidden = !winner;
  document.getElementById('fcSourceProvenance').textContent = winner
    ? document.getElementById('overviewForecastSource').textContent
    : 'Load a forecast to see model sources and correction evidence.';
  if (winner) renderVerification();
}
document.getElementById('fcSourceOpen').addEventListener('click', () => {
  const dialog = document.getElementById('fcSourceDialog');
  if (!dialog.open) dialog.showModal();
  renderForecastSourceDialog();
});
document.getElementById('fcPinModel').addEventListener('change', event => {
  overviewPinModelId = event.target.value;
  renderOverviewForecast();
  renderForecastWorkspace();
});
document.getElementById('fcShowBlend').addEventListener('change', renderForecastWorkspace);
for (const id of ['fcShowModelSpread', 'fcShowGusts']) {
  document.getElementById(id).addEventListener('change', renderBestForecastChart);
}
document.getElementById('fcForecastRange').addEventListener('change', renderBestForecastChart);
document.getElementById('fcRaceEdit').addEventListener('click', () => {
  const dialog = document.getElementById('rioRaceDialog');
  if (!dialog.open) dialog.showModal();
});
window.addEventListener('resize', () => {
  if (forecastData && _forecastIsMobile !== (window.innerWidth < 700)) renderBestForecastChart();
  resizeForecastCharts();
});
new ResizeObserver(resizeForecastCharts).observe(document.querySelector('.app-main'));


function fcPlotTime(iso) {
  const time = appTime.parse(iso).getTime();
  return Number.isFinite(time) ? time : null;
}
function fcPlotTraces(traces, layout) {
  return traces.map(original => {
    const trace = {...original};
    const axis = layout['yaxis' + ((original.yaxis || 'y').slice(1))] || {};
    const direction = axis.range?.[0] === 0 && axis.range?.[1] === 360;
    if (!direction || !original.mode?.includes('lines') || !original.y?.length) return trace;
    // Insert a gap without discarding either endpoint of a north crossing.
    const fields = ['x', 'y', 'text', 'customdata'].filter(key => Array.isArray(trace[key]));
    const arrays = Object.fromEntries(fields.map(key => [key, []]));
    original.y.forEach((value, i) => {
      if (i > 0 && value != null && original.y[i - 1] != null && Math.abs(value - original.y[i - 1]) > 180) {
        fields.forEach(key => arrays[key].push(key === 'x' ? trace.x[i] : null));
      }
      fields.forEach(key => arrays[key].push(trace[key][i]));
    });
    return {...trace, ...arrays, connectgaps: false};
  });
}
function fcLocalPlot(target, traces, layout, options, timeOptions) {
  return appTime.plot(target, fcPlotTraces(traces, layout), layout, options, timeOptions);
}
