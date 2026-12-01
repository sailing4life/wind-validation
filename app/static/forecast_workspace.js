/* Overview drilldowns and a single selected forecast chart surface. */
let forecastWorkspaceView = 'overview';
let forecastDetailStation = null;
const stationWindModelLabels = {wrf_rio: 'WRF 1 km', wrf_333m: 'WRF 333 m'};

function selectForecastView(name) {
  forecastWorkspaceView = name;
  document.querySelectorAll('[data-forecast-view]').forEach(button => {
    const active = button.dataset.forecastView === name;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll('[data-forecast-panel]').forEach(panel => {
    panel.hidden = panel.dataset.forecastPanel !== name;
  });
  if (name === 'weather') {
    document.getElementById('wxDetails').open = true;
    if (forecastData && typeof renderWeatherTab === 'function') renderWeatherTab();
  }
  renderForecastWorkspace();
  resizeForecastCharts();
}

function renderForecastWorkspace() {
  const view = document.getElementById('fcChartView').value;
  const series = view === 'comparison' ? forecastComparisonSeries() : forecastData?.models;
  const ready = !!series?.some(model => model.hours?.length);
  document.getElementById('fcChartsEmpty').hidden = ready;
  document.querySelectorAll('[data-chart-view]').forEach(panel => {
    panel.hidden = !ready || (panel.dataset.chartView !== view &&
      !(panel.dataset.chartView === 'extras' && ['uncertainty', 'upperair'].includes(view)));
  });
  const descriptions = {
    best: 'Expected wind, gusts and direction. Open a station on Overview to compare with observations.',
    comparison: 'Click a model to include or exclude it. Diamonds mark the first plotted value from each known run.',
    uncertainty: 'ICON-EPS members show how much the forecast may vary. Load ensemble detail when needed.',
    weather: 'Temperature and hourly rainfall from the loaded models.',
    upperair: 'Compare surface wind with the wind at 925 hPa (about 800 m). Load upper-air detail when needed.',
    table: 'Hourly values for the selected forecast, including wind and gusts.',
    calibration: 'How local observations adjust the forecast, and the history supporting the correction.',
  };
  document.getElementById('fcChartDescription').textContent = descriptions[view];
  document.getElementById('fcLoadExtras').textContent = view === 'upperair' ? 'Load upper-air detail' : 'Load ensemble detail';
  if (!ready || forecastWorkspaceView !== 'charts') return;
  if (view === 'best') renderBestForecastChart();
  if (view === 'comparison') { renderModelToggles(); renderEnsembleChart(); }
  if (view === 'uncertainty') renderIconEpsCharts();
  if (view === 'weather') {
    renderTempChart(); renderPrecipChart();
    document.getElementById('fcTempPrecipRow').style.display = '';
  }
  if (view === 'upperair' && _gradientData) renderGradientChart();
  if (view === 'table') renderForecastTable();
  if (view === 'calibration') renderVerification();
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
  const history = {series, observations, nativeWrfSeries: [], loading: !!detail.archive, failed: false};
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
  openForecastDetail(modelId, 'Forecast change',
    `Previous: ${fcLocalTime(comparison.previous_computed_at_utc)} · Latest: ${fcLocalTime(comparison.current_computed_at_utc)}. Same model, matching forecast hours.`);
  document.getElementById('fcDetailModelLabel').hidden = true;
  const traces = direction => [
    forecastDetailTrace(model.hours, direction ? 'previous_wd_deg' : 'previous_ws_ms', 'Previous', '#64748b', direction, 'dash'),
    forecastDetailTrace(model.hours, direction ? 'current_wd_deg' : 'current_ws_ms', 'Latest', '#2563eb', direction),
  ];
  plotForecastDetail(traces(false), traces(true));
}

document.querySelectorAll('[data-forecast-view]').forEach((button, index, buttons) => {
  button.addEventListener('click', () => selectForecastView(button.dataset.forecastView));
  button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus(); buttons[next].click();
  });
});
document.getElementById('fcExploreCharts').addEventListener('click', event => {
  event.preventDefault(); selectForecastView('charts'); document.getElementById('fcViewCharts').focus();
});
document.getElementById('fcChartView').addEventListener('change', () => selectForecastView('charts'));
document.getElementById('fcDetailModel').addEventListener('change', renderForecastStation);
document.getElementById('fcDetailClose').addEventListener('click', () => document.getElementById('fcDetailDialog').close());
document.getElementById('fcDetailDialog').addEventListener('click', event => {
  if (event.target !== event.currentTarget) return;
  const bounds = event.currentTarget.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
});
selectForecastView('overview');
