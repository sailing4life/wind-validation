/* Overview drilldowns and a single selected forecast chart surface. */
let forecastWorkspaceView = 'best';
let forecastDetailStation = null;
const stationWindModelLabels = {wrf_rio: 'WRF 1 km', wrf_333m: 'WRF 333 m'};

const forecastViewText = {
  best: ['Wind forecast', ''],
  uncertainty: ['Ensemble', 'ICON-EPS distributions. Boxes show P25–P75, the centre line is the median, and whiskers show P10–P90.'],
  upperair: ['Upper air', 'Compare surface wind with the wind at 925 hPa.'],
  weather: ['Weather', 'Temperature and hourly rainfall from the loaded models.'],
  table: ['Hourly table', 'Wind, gusts and direction at the model times.'],
  report: ['Weather report', 'A written outlook based on the loaded models.'],
};

function selectForecastView(name) {
  forecastWorkspaceView = name;
  document.querySelectorAll('[data-forecast-view]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.forecastView === name));
  });
  renderForecastWorkspace();
  resizeForecastCharts();
}

function renderForecastWorkspace() {
  const view = forecastWorkspaceView;
  const series = forecastData?.models;
  const ready = !!series?.some(model => model.hours?.length);
  document.getElementById('fcChartsEmpty').hidden = ready;
  const {models, blend} = overviewVisibleWindSeries();
  document.getElementById('overviewForecastHeading').textContent =
    view === 'best' && globalThis.rioRaceForecastContext?.([...models, blend]).active ? 'Wind during the race' : forecastViewText[view][0];
  const description = document.getElementById('fcChartDescription');
  description.textContent = forecastViewText[view][1];
  description.parentElement.hidden = !ready || !description.textContent;
  document.querySelectorAll('[data-chart-view]').forEach(panel => {
    panel.hidden = panel.id === 'fcWeatherEmpty' || !ready || (panel.dataset.chartView !== view &&
      !(panel.dataset.chartView === 'extras' && ['uncertainty', 'upperair'].includes(view)));
  });
  if (document.getElementById('fcSourceDialog').open) renderForecastSourceDialog();
  if (!ready || !document.getElementById('tab-forecast').classList.contains('active')) return;
  if (view === 'best') renderBestForecastChart();
  if (view === 'uncertainty') { renderIconEpsCharts(); ensureForecastDetail(view); }
  if (view === 'weather') {
    renderTempChart(); renderPrecipChart();
    const unavailable = ['fcTempPanel', 'fcPrecipPanel'].every(id => document.getElementById(id).style.display === 'none');
    document.getElementById('fcTempPrecipRow').style.display = unavailable ? 'none' : '';
    document.getElementById('fcWeatherEmpty').hidden = !unavailable;
  }
  if (view === 'upperair') { if (_gradientData) renderGradientChart(); ensureForecastDetail(view); }
  if (view === 'table') renderForecastTable();
  if (view === 'report') {
    document.getElementById('wxDetails').open = true;
    if (typeof renderWeatherTab === 'function') renderWeatherTab();
  }
}

// Avoid drawing a false 359° → 1° sweep through the whole compass.
function forecastDetailTrace(points, field, name, color, direction = false, dash = 'solid') {
  const x = [], y = [];
  let previous = null;
  points.forEach(point => {
    const raw = typeof field === 'function' ? field(point) : point[field];
    const value = Number.isFinite(raw) ? (direction ? (raw % 360 + 360) % 360 : raw * MS_TO_KT) : null;
    if (direction && previous !== null && value !== null && Math.abs(value - previous) > 180) {
      x.push(point.time_utc); y.push(null);
    }
    x.push(point.time_utc); y.push(value); previous = value;
  });
  return {x, y, name, type: 'scatter', mode: 'lines+markers', connectgaps: false,
    line: {color, width: 2, dash}, marker: {size: 4}};
}

function plotForecastDetail(speed, direction) {
  const layout = {...LIGHT_LAYOUT, height: 270, margin: {t: 15, b: 65, l: 48, r: 15},
    xaxis: {...LIGHT_XAXIS}, legend: {orientation: 'h', y: -0.35}, hovermode: 'x unified'};
  fcLocalPlot('fcDetailTws', speed, {...layout, yaxis: LIGHT_YAXIS('kt')}, {responsive: true, displayModeBar: false});
  fcLocalPlot('fcDetailTwd', direction, {...layout,
    yaxis: {title: '°', range: [0, 360], tickvals: [0, 90, 180, 270, 360], gridcolor: '#e2e8f0'}},
    {responsive: true, displayModeBar: false});
}

function openForecastDetail(title, eyebrow, description) {
  document.getElementById('fcDetailTitle').textContent = title;
  document.getElementById('fcDetailEyebrow').textContent = eyebrow;
  document.getElementById('fcDetailDescription').textContent = description;
  document.getElementById('fcDetailStatus').textContent = '';
  document.getElementById('fcDetailAnalysis').hidden = !forecastDetailStation;
  const dialog = document.getElementById('fcDetailDialog');
  if (!dialog.open) dialog.showModal();
}

function forecastStationModels(series, preferred) {
  const fields = new Set(['time_utc', 'obs_ws_ms', 'obs_wd_deg', 'model_wd_deg']);
  const ids = new Set();
  for (const point of series) {
    for (const [key, value] of Object.entries(point)) {
      if (!fields.has(key) && Number.isFinite(value)) ids.add(key);
    }
    for (const [key, value] of Object.entries(point.model_wd_deg || {})) {
      if (Number.isFinite(value)) ids.add(key);
    }
  }
  const select = document.getElementById('fcDetailModel');
  select.replaceChildren(...[...ids].map(id => new Option(stationWindModelLabels[id] || id, id)));
  if (ids.has(preferred)) select.value = preferred;
  document.getElementById('fcDetailModelLabel').hidden = !ids.size;
}

async function openForecastStation(stationId, detail = {}) {
  const evidence = _forecastValidation || {};
  const station = (evidence.stations_used || []).find(item => item.station_id === stationId);
  const series = detail.series?.length ? detail.series
    : (evidence.station_series || []).find(item => item.station_id === stationId)?.points || [];
  const live = detail.points?.length ? detail.points : (evidence.observation_points || [])
    .filter(point => point.station_id === stationId)
    .map(point => ({time_utc: point.time_utc, obs_ws_ms: point.ws_ms, obs_wd_deg: point.wd_deg}));
  const hour = point => Math.floor(Date.parse(point.time_utc) / 3_600_000);
  const liveHours = new Set(live.map(hour));
  const observations = [...series.filter(point => !liveHours.has(hour(point))), ...live]
    .sort((a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc));
  const history = {stationId, series, observations, nativeWrfSeries: [], loading: !!detail.archive, failed: false};
  forecastDetailStation = history;
  openForecastDetail(detail.name || station?.name || stationId, 'Station history',
    'Latest 12 hours of available measured and forecast wind at this station. Times use the selected display zone.');
  forecastStationModels(series, _winnerModelId);
  renderForecastStation();
  if (!detail.archive) return;
  try {
    const response = await fetch(`/api/rio/station-history/${encodeURIComponent(stationId)}`);
    if (!response.ok) throw new Error('Station history unavailable');
    const result = await response.json();
    if (result.points?.length) history.series = result.points;
    if (result.observations?.length) {
      const archivedHours = new Set(result.observations.map(hour));
      history.observations = [
        ...history.observations.filter(point => !archivedHours.has(hour(point))), ...result.observations,
      ].sort((a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc));
    }
    history.nativeWrfSeries = result.native_wrf_points || [];
  } catch {
    history.failed = true;
  }
  if (forecastDetailStation !== history || !document.getElementById('fcDetailDialog').open) return;
  history.loading = false;
  forecastStationModels([...history.series, ...history.nativeWrfSeries], document.getElementById('fcDetailModel').value || _winnerModelId);
  renderForecastStation();
}

function forecastStationHistoryWindow(series, observations) {
  const latest = Math.max(...[...series, ...observations].map(point => Date.parse(point.time_utc)).filter(Number.isFinite));
  const start = latest - 12 * 3_600_000;
  const withinWindow = point => Date.parse(point.time_utc) >= start;
  return {series: series.filter(withinWindow), observations: observations.filter(withinWindow)};
}

function renderForecastStation() {
  if (!forecastDetailStation) return;
  const {loading, failed, nativeWrfSeries} = forecastDetailStation;
  const select = document.getElementById('fcDetailModel');
  const model = select.value;
  const modelLabel = select.selectedOptions?.[0]?.textContent || model;
  const modelSeries = nativeWrfSeries.some(point => Number.isFinite(point[model]))
    ? nativeWrfSeries : forecastDetailStation.series;
  const {series, observations} = forecastStationHistoryWindow(modelSeries, forecastDetailStation.observations);
  const speed = [forecastDetailTrace(observations, 'obs_ws_ms', 'Observed', '#15803d')];
  const direction = [forecastDetailTrace(observations, 'obs_wd_deg', 'Observed', '#15803d', true)];
  if (model) {
    speed.push(forecastDetailTrace(series, model, modelLabel, '#2563eb', false, 'dash'));
    direction.push(forecastDetailTrace(series, point => point.model_wd_deg?.[model], modelLabel, '#2563eb', true, 'dash'));
  }
  const hasModel = !!model && series.some(point => Number.isFinite(point[model]) || Number.isFinite(point.model_wd_deg?.[model]));
  const hasDirection = direction.some(trace => trace.y.some(Number.isFinite));
  document.getElementById('fcDetailStatus').textContent = loading ? 'Loading archived forecasts…'
    : failed ? 'Could not load archived forecasts. Available readings are shown.'
    : !hasModel ? 'No archived forecast history for this station yet. Available observations are shown.'
    : !hasDirection ? 'Wind direction history is unavailable for this window.' : '';
  plotForecastDetail(speed, direction);
}

function openForecastChange(modelId) {
  const comparison = _forecastComparison;
  const model = comparison?.models?.find(item => item.model_id === modelId);
  if (!model) return;
  forecastDetailStation = null;
  const modelRuns = model.previous_run_time_utc && model.current_run_time_utc;
  const previous = modelRuns ? model.previous_run_time_utc : (model.previous_computed_at_utc || comparison.previous_computed_at_utc);
  const current = modelRuns ? model.current_run_time_utc : (model.current_computed_at_utc || comparison.current_computed_at_utc);
  const basis = model.cycle_source === 'open_meteo_single_runs' ? 'Model initialization times (Open-Meteo Single Runs)'
    : modelRuns ? 'Model initialization times' : 'Saved forecast times; model cycles unavailable';
  openForecastDetail(modelId, 'Forecast change',
    `Previous: ${fcLocalTime(previous)} · Latest: ${fcLocalTime(current)}. ${basis}; matching valid times.`);
  document.getElementById('fcDetailModelLabel').hidden = true;
  const traces = direction => [
    forecastDetailTrace(model.hours, direction ? 'previous_wd_deg' : 'previous_ws_ms', 'Previous', '#64748b', direction, 'dash'),
    forecastDetailTrace(model.hours, direction ? 'current_wd_deg' : 'current_ws_ms', 'Latest', '#2563eb', direction),
  ];
  plotForecastDetail(traces(false), traces(true));
}

document.querySelectorAll('[data-forecast-view]').forEach(button => {
  button.addEventListener('click', () => {
    const view = button.dataset.forecastView;
    if (view !== forecastWorkspaceView) selectForecastView(view);
  });
});
document.getElementById('fcDetailAnalysis').addEventListener('click', () => {
  const {stationId} = forecastDetailStation || {};
  if (!stationId) return;
  document.getElementById('fcDetailDialog').close();
  document.querySelector('[data-tab="validation"]').click();
  selectAnalysisStation(stationId, document.getElementById('fcDetailTitle').textContent);
});
document.getElementById('fcDetailModel').addEventListener('change', renderForecastStation);
document.getElementById('fcDetailClose').addEventListener('click', () => document.getElementById('fcDetailDialog').close());
document.getElementById('fcDetailDialog').addEventListener('click', event => {
  if (event.target !== event.currentTarget) return;
  const bounds = event.currentTarget.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
});
selectForecastView('best');
