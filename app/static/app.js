
const MODEL_COLORS = ["#2563eb","#dc2626","#d97706","#7c3aed","#0891b2","#be185d","#ea580c","#0f766e"];

function appendObservationCredits(container, points) {
  if (!points.some(point => point.source === 'dublin_bay_buoy')) return;
  const credit = document.createElement('p');
  credit.className = 'observation-credit';
  credit.append(document.createTextNode('Data from '));
  const link = document.createElement('a');
  link.href = 'https://dublinbaybuoy.com/developers';
  link.textContent = 'Dublin Bay Buoy';
  credit.append(link, document.createTextNode(', sourced from Irish Lights MetOcean and Open-Meteo.'));
  container.append(credit);
}

// ── DOM refs ─────────────────────────────────────────────────────────────────
const latInput       = document.getElementById("lat");
const lonInput       = document.getElementById("lon");
const radiusInput    = document.getElementById("radius");
const hoursBackInput = document.getElementById("hoursBack");
const runBtn         = document.getElementById("run");
const rankingBody    = document.querySelector("#ranking tbody");
const stationsList   = document.getElementById("stations");
const metaBlock      = document.getElementById("meta");
const windowInfo     = document.getElementById("window-info");
const timePlot       = document.getElementById("timePlot");
const dirPlot        = document.getElementById("dirPlot");
const chartStatus    = document.getElementById("chart-status");
const modelToggles   = document.getElementById("modelToggles");
const analysisStationSelect = document.getElementById('analysisStation');
const analysisHistoryPreset = document.getElementById('analysisHistoryPreset');

// ── map ──────────────────────────────────────────────────────────────────────
const map = L.map("map").setView([50.5, 7.0], 5);
function addMapBasemap(target) {
  return L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(target);
}
addMapBasemap(map);

const stationLayer = L.layerGroup().addTo(map);
const obsLayer     = L.layerGroup().addTo(map);

function selectForecastMapPoint({lat, lng}) {
  latInput.value = lat.toFixed(4);
  lonInput.value = lng.toFixed(4);
  document.getElementById('savedLocation').value = '';
  locationSelectionChanged(null);
}

map.on("click", (e) => {
  if (!globalThis.overviewMap?.inspectGribPoint?.(e.latlng)) selectForecastMapPoint(e.latlng);
});

const savedLocations = new Map();
let selectedLocationRecord = null;
let snapshotRequest = 0;
let snapshotComputedAt = null;
let locationSelectionVersion = 0;
let preserveManualAnalysis = false;
let preserveManualForecast = false;
let rioObservationData = null;
let rioObservationPending = null;

function rioPointSelected() {
  return typeof appTime !== 'undefined' && appTime.locationZone() === 'America/Sao_Paulo' && querySource === 'point';
}

function refreshRioTimeLabels() {
  const timeLabel = document.getElementById('fcNowTimeLabel');
  if (timeLabel) timeLabel.textContent = `Observed wind · ${appTime.label()}`;
  const zoneSelect = document.getElementById('rioTimeZone');
  if (zoneSelect) zoneSelect.value = appTime.mode();
}

function refreshRioLocation() {
  if (typeof appTime === 'undefined' || typeof renderRioLocation !== 'function') return;
  const location = selectedLocationRecord || { lat: Number(latInput.value), lon: Number(lonInput.value) };
  const activeLocation = querySource === 'point' ? location : null;
  appTime.setLocation(activeLocation);
  renderRioLocation(activeLocation);
  globalThis.overviewMap?.setLocation(activeLocation);
  globalThis.renderOverviewImagery?.(activeLocation);
  if (!rioPointSelected()) appTime.setMode('location');
  refreshRioTimeLabels();
  const link = document.getElementById('currentsNav');
  const inRio = rioPointSelected();
  link.href = inRio ? 'https://pam.marinha.mil.br/bg.html' : '/currents';
  link.title = inRio ? 'Brazilian Navy · Guanabara Bay currents' : 'SHOM tidal current atlas · Pornichet / La Baule';
  if (inRio) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  } else {
    link.removeAttribute('target');
    link.removeAttribute('rel');
  }
  const raceButton = document.getElementById('rioRaceOpen');
  if (raceButton) raceButton.hidden = !inRio;
  const timeDisplay = document.getElementById('rioTimeDisplay');
  if (timeDisplay) timeDisplay.hidden = !inRio;
  const nowStatus = document.getElementById('fcRioNowStatus');
  nowStatus.hidden = !inRio;
  nowStatus.textContent = inRio ? 'Checking station reports…' : '';
  const marineKey = document.getElementById('overviewMarineKey');
  if (marineKey) marineKey.hidden = !inRio;
  renderNowStations(_forecastValidation);
  if (inRio) {
    refreshRioObservations();
    if (typeof bfRaceSelectionChanged === 'function') bfRaceSelectionChanged();
  }
}

function rioBuoyReadings(buoy) {
  return [
    ['Wind', 'wind', buoy.wind_time_utc, [
      Number.isFinite(buoy.wind_speed_kt) ? `${buoy.wind_speed_kt.toFixed(1)} kt` : '',
      Number.isFinite(buoy.wind_direction_deg) ? `${Math.round(buoy.wind_direction_deg) % 360}°` : '',
      Number.isFinite(buoy.gust_kt) ? `gust ${buoy.gust_kt.toFixed(1)} kt` : '',
    ]],
    ['Waves', 'wave', buoy.wave_time_utc, [
      Number.isFinite(buoy.wave_height_m) ? `Hs ${buoy.wave_height_m.toFixed(2)} m` : '',
      Number.isFinite(buoy.wave_period_s) ? `Tp ${buoy.wave_period_s.toFixed(1)} s` : '',
      Number.isFinite(buoy.wave_direction_deg) ? `from ${Math.round(buoy.wave_direction_deg) % 360}°` : '',
    ]],
    ['Swell', 'swell', buoy.swell_time_utc, [
      Number.isFinite(buoy.swell_height_m) ? `Hs ${buoy.swell_height_m.toFixed(2)} m` : '',
      Number.isFinite(buoy.swell_period_s) ? `Tp ${buoy.swell_period_s.toFixed(1)} s` : '',
      Number.isFinite(buoy.swell_direction_deg) ? `from ${Math.round(buoy.swell_direction_deg) % 360}°` : '',
    ]],
  ].map(([name, group, time, values]) => ({
    name, time, values: values.filter(Boolean),
    stale: buoy[`${group}_status`] === 'stale' || Date.now() - Date.parse(time) > 2 * 3_600_000,
  })).filter(reading => reading.time && reading.values.length);
}

function currentRioObservationPoints() {
  return rioPointSelected() ? rioObservationData?.observation_points || [] : [];
}

function rioAirportCheckText(data) {
  const check = Date.parse(data?.checked_at_utc);
  if (!Number.isFinite(check)) return '';
  const recent = (data.observation_points || []).some(report =>
    Date.now() - Date.parse(report.time_utc) <= (data.fresh_for_minutes || 90) * 60000);
  const checkedAt = appTime.format(check, {hour: '2-digit', minute: '2-digit'});
  return `METAR feed checked ${checkedAt} · ${appTime.label()}${recent ? '' : ' · No recent airport reports'}`;
}

async function refreshRioObservations() {
  if (!rioPointSelected()) return;
  const version = locationSelectionVersion;
  if (rioObservationPending === version) return;
  rioObservationPending = version;
  const status = document.getElementById('fcRioNowStatus');
  const query = new URLSearchParams({ lat: latInput.value, lon: lonInput.value, radius_km: radiusInput.value });
  try {
    const response = await fetch(`/api/rio/observations?${query}`);
    if (!response.ok) throw new Error('Rio observations unavailable');
    const data = await response.json();
    if (version !== locationSelectionVersion || !rioPointSelected()) return;
    rioObservationData = data;
    globalThis.overviewMap?.renderCoastal(data);
    status.textContent = rioAirportCheckText(data);
    renderNowStations(_forecastValidation);
  } catch (_) {
    if (version !== locationSelectionVersion || !rioPointSelected()) return;
    status.textContent = 'Station refresh failed. Last available reports are shown.';
    renderNowStations(_forecastValidation);
  } finally {
    if (rioObservationPending === version) rioObservationPending = null;
  }
}

function beginManualForecast() {
  preserveManualForecast = true;
  snapshotRequest += 1;
}

function showSavedForecast() {
  // Invalidate any on-demand response still in flight before resuming polling.
  _forecastRequest += 1;
  preserveManualForecast = false;
  snapshotComputedAt = null;
  document.getElementById('fcRunBtn').disabled = false;
  return loadLocationSnapshot();
}

function locationSelectionChanged(location) {
  selectedLocationRecord = location || null;
  locationSelectionVersion += 1;
  preserveManualAnalysis = false;
  preserveManualForecast = false;
  snapshotRequest += 1;
  snapshotComputedAt = null;
  document.getElementById('monitoringControls').hidden = !location;
  document.getElementById('monitoringStatus').textContent = '';
  if (location) {
    latInput.value = location.lat; lonInput.value = location.lon; radiusInput.value = location.radius_km;
    map.setView([location.lat, location.lon], 11);
    document.getElementById('monitoringEnabled').checked = !!location.monitoring_enabled;
    document.getElementById('monitoringStart').value = location.monitoring_start || '';
    document.getElementById('monitoringEnd').value = location.monitoring_end || '';
  }
  rioObservationData = null;
  if (typeof bfClearArchivedRange === 'function') bfClearArchivedRange();
  if (typeof resetForecastLocation === 'function') resetForecastLocation();
  refreshRioLocation();
  latestSeries = []; latestStationSeries = []; currentAnalysis = null;
  analysisStationId = null; stationAnalysisSeries = []; analysisStationNames.clear();
  analysisMode = 'pin'; loadedAnalysisHours = null;
  rankingBody.replaceChildren(); stationsList.replaceChildren(); modelToggles.replaceChildren();
  metaBlock.replaceChildren(); stationLayer.clearLayers(); obsLayer.clearLayers();
  refreshAnalysisControls();
  updateAnalysisWindow();
  drawCharts();
  updateLocationHeading();
  updateSidebarAction();
  document.getElementById('fcSavedBtn').hidden = !location?.monitoring_enabled;
  if (location) localStorage.setItem('wind-location-id', String(location.id));
  else localStorage.removeItem('wind-location-id');
  if (location?.monitoring_enabled) loadLocationSnapshot();
}

function updateSidebarAction() {
  const inAnalysis = document.getElementById('tab-validation').classList.contains('active');
  runBtn.textContent = querySource === 'expedition' ? 'Analyse Expedition log' : inAnalysis ? 'Run analysis' : 'Analyse + Forecast';
}

function updateLocationHeading() {
  const name = selectedLocationRecord?.name || `Point ${Number(latInput.value).toFixed(3)}, ${Number(lonInput.value).toFixed(3)}`;
  document.getElementById('fcLocationTitle').textContent = name;
  const locationButton = document.getElementById('sidebarToggle');
  if (locationButton) locationButton.textContent = selectedLocationRecord?.name || 'Location';
  document.getElementById('fcFreshness').textContent = selectedLocationRecord?.monitoring_enabled
    ? 'Loading the latest saved forecast…' : 'On demand · load a forecast or analyse recent observations.';
}

async function loadSavedLocations(preferredId) {
  const sel = document.getElementById('savedLocation');
  try {
    const r = await fetch('/api/locations');
    if (!r.ok) throw new Error('Locations unavailable');
    const result = await r.json();
    const locations = Array.isArray(result) ? result : result.locations || [];
    savedLocations.clear(); sel.replaceChildren(new Option('Unsaved point', ''));
    locations.forEach(x => { savedLocations.set(String(x.id), x); sel.add(new Option(x.name + (x.monitoring_enabled ? ' · following' : ''), String(x.id))); });
    const selected = String(preferredId || localStorage.getItem('wind-location-id') || locations.find(x => x.monitoring_enabled)?.id || '');
    if (savedLocations.has(selected)) { sel.value = selected; locationSelectionChanged(savedLocations.get(selected)); }
  } catch (_) {
    document.getElementById('monitoringStatus').textContent = 'Saved locations are unavailable.';
  }
}

async function loadLocationSnapshot() {
  const location = selectedLocationRecord;
  if (!location?.monitoring_enabled || querySource !== 'point' || preserveManualForecast) return;
  const requestId = ++snapshotRequest;
  const freshness = document.getElementById('fcFreshness');
  const retained = !!snapshotComputedAt;
  freshness.textContent = retained ? `Saved ${fcAge(snapshotComputedAt)} · checking for updates…` : 'Preparing this location · waiting for its first complete forecast.';
  try {
    const r = await fetch(`/api/locations/${encodeURIComponent(location.id)}/snapshot`);
    if (!r.ok) throw new Error(`Saved forecast unavailable (${r.status})`);
    const snapshot = await r.json();
    if (requestId !== snapshotRequest || selectedLocationRecord?.id !== location.id) return;
    const hasData = snapshot.forecast && snapshot.validation;
    if (hasData && snapshot.computed_at_utc !== snapshotComputedAt) {
      const viewingAnalysis = document.getElementById('tab-validation').classList.contains('active');
      if (!preserveManualAnalysis && (!viewingAnalysis || !latestSeries.length)) renderValidationResult(snapshot.validation, {loadForecast: false});
      renderPreparedForecast(snapshot.forecast, snapshot.validation, snapshot.run_comparison);
      snapshotComputedAt = snapshot.computed_at_utc;
    } else if (hasData) {
      // Age labels advance even when the saved forecast has not changed.
      renderNowStations(snapshot.validation);
      renderBiasSummary();
    }
    const date = snapshotComputedAt;
    const intervalSeconds = snapshot.refresh_interval_seconds || 10800;
    // Allow for source processing after the configured wait between cycles.
    const stale = date && Date.now() - new Date(date).getTime() > (intervalSeconds + 1800) * 1000;
    const cadence = intervalSeconds >= 3600 ? `${+(intervalSeconds / 3600).toFixed(1)}h` : `${Math.round(intervalSeconds / 60)} min`;
    const today = new Date().toISOString().slice(0, 10);
    const schedule = location.monitoring_start && today < location.monitoring_start ? `Scheduled from ${location.monitoring_start}` : location.monitoring_end && today > location.monitoring_end ? `Monitoring ended ${location.monitoring_end}` : null;
    const status = snapshot.last_error || snapshot.status === 'error' ? 'Update failed' : schedule || (snapshot.status === 'pending' ? 'Update pending' : stale ? 'Update overdue' : 'Following automatically');
    freshness.textContent = date ? `${status} · every ${cadence} · saved ${fcAge(date)} · ${fcLocalTime(date)}` : `${status} · every ${cadence} · the first forecast is not ready yet. Use Load Forecast to run it now.`;
    freshness.textContent += fcArchiveNote(snapshot.forecast);
    freshness.classList.toggle('is-stale', !!stale || !!snapshot.last_error || snapshot.status === 'error');
    const savedHours = snapshot.forecast?.hours_ahead;
    document.getElementById('fcStatus').textContent = date
      ? (savedHours ? `${savedHours}h saved forecast` : 'Saved forecast')
      : 'Waiting for background collection.';
  } catch (err) {
    if (requestId !== snapshotRequest) return;
    freshness.textContent = `${err.message}.${retained ? ` Showing the forecast saved ${fcAge(snapshotComputedAt)}.` : ' Try refresh again shortly.'}`;
    freshness.classList.add('is-stale');
  }
}

document.getElementById('savedLocation').addEventListener('change', e => locationSelectionChanged(savedLocations.get(e.target.value)));
document.getElementById('fcSavedBtn').addEventListener('click', showSavedForecast);
[latInput, lonInput, radiusInput].forEach(input => input.addEventListener('change', () => {
  document.getElementById('savedLocation').value = ''; locationSelectionChanged(null);
}));
document.getElementById('saveLocationBtn').addEventListener('click', async () => {
  const name = prompt('Location name'); if (!name?.trim()) return;
  try {
    const r = await fetch('/api/locations', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name:name.trim(),lat:+latInput.value,lon:+lonInput.value,radius_km:+radiusInput.value})});
    if (!r.ok) throw new Error('Could not save location');
    const result = await r.json();
    await loadSavedLocations(result.id || result.location?.id);
    if (!result.id && !result.location?.id) {
      const location = [...savedLocations.values()].find(x => x.name === name.trim());
      if (location) { document.getElementById('savedLocation').value = String(location.id); locationSelectionChanged(location); }
    }
  } catch (err) { alert(err.message); }
});
document.getElementById('saveMonitoringBtn').addEventListener('click', async () => {
  if (!selectedLocationRecord) return;
  const id = selectedLocationRecord.id;
  const button = document.getElementById('saveMonitoringBtn');
  const status = document.getElementById('monitoringStatus');
  const start = document.getElementById('monitoringStart').value || null;
  const end = document.getElementById('monitoringEnd').value || null;
  if (start && end && start > end) { status.textContent = 'End date must be on or after start date.'; return; }
  button.disabled = true; status.textContent = 'Saving…';
  try {
    const r = await fetch(`/api/locations/${encodeURIComponent(id)}/monitoring`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({monitoring_enabled:document.getElementById('monitoringEnabled').checked, monitoring_start:start, monitoring_end:end})});
    if (!r.ok) throw new Error('Could not update monitoring');
    await loadSavedLocations(id); status.textContent = 'Monitoring settings saved.';
  } catch (err) { status.textContent = err.message; }
  finally { button.disabled = false; }
});
document.addEventListener('DOMContentLoaded', () => {
  updateLocationHeading();
  refreshRioLocation();
  loadSavedLocations();
});
setInterval(() => { if (!document.hidden && selectedLocationRecord?.monitoring_enabled) loadLocationSnapshot(); }, 60000);
setInterval(() => { if (!document.hidden) refreshRioObservations(); }, 300000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshRioObservations(); });

document.getElementById('rioTimeZone')?.addEventListener('change', e => {
  appTime.setMode(e.target.value);
  refreshRioTimeLabels();
  const nowStatus = document.getElementById('fcRioNowStatus');
  if (nowStatus?.textContent.startsWith('METAR feed checked ') && rioObservationData) {
    nowStatus.textContent = rioAirportCheckText(rioObservationData);
  }
  renderRioForecast();
  if (!forecastData) renderNowStations(_forecastValidation);
  if (typeof fcRefreshTimeLabels === 'function') fcRefreshTimeLabels();
  updateAnalysisWindow();
  drawCharts();
  if (typeof bfRefreshTimeLabels === 'function') bfRefreshTimeLabels();
  if (typeof bfRenderPressureCharts === 'function' && !forecastData) bfRaceSelectionChanged();
});

// ── state ────────────────────────────────────────────────────────────────────
let latestSeries    = [];
let selectedModels  = new Set();
let analysisMode    = "pin";  // "pin" | "obs"
let errorMode       = false;
let hoverIndex      = null;
let querySource     = "point";  // "point" | "expedition"
let expeditionTrack = null;     // Leaflet polyline for expedition mode
let latestStationSeries = [];
let currentAnalysis = null;
let analysisStationId = null;
let stationAnalysisSeries = [];
let loadedAnalysisHours = null;
const analysisStationNames = new Map();
const modelColorMap = new Map();

// ── tooltip ──────────────────────────────────────────────────────────────────
const tooltip = document.createElement("div");
tooltip.style.cssText = [
  "position:fixed", "pointer-events:none", "display:none",
  "background:#1e293b", "color:#f8fafc", "font-size:11px",
  "padding:6px 10px", "border-radius:6px", "line-height:1.7",
  "z-index:9999", "white-space:nowrap", "box-shadow:0 2px 8px rgba(0,0,0,.35)",
  "font-family:'Segoe UI',system-ui,sans-serif",
].join(";");
document.body.appendChild(tooltip);

function getModelColor(modelId) {
  if (!modelColorMap.has(modelId)) {
    modelColorMap.set(modelId, MODEL_COLORS[modelColorMap.size % MODEL_COLORS.length]);
  }
  return modelColorMap.get(modelId);
}

// ── wind barb helpers ────────────────────────────────────────────────────────
function windBarbSVG(wdDeg, wsMs, color) {
  const SIZE = 48, cx = SIZE / 2, cy = SIZE / 2;
  const kt = wsMs * 1.944;

  if (kt < 2.5) {
    return `<svg width="${SIZE}" height="${SIZE}" style="overflow:visible" xmlns="http://www.w3.org/2000/svg">
      <circle cx="${cx}" cy="${cy}" r="5"  fill="none" stroke="${color}" stroke-width="1.5"/>
      <circle cx="${cx}" cy="${cy}" r="9"  fill="none" stroke="${color}" stroke-width="1.5"/>
    </svg>`;
  }

  const STAFF = 22, BARB = 11, HALF = 6, SEP = 5;
  const tipY  = cy - STAFF;
  let elems = [];
  elems.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${tipY}" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`);
  elems.push(`<circle cx="${cx}" cy="${cy}" r="2.5" fill="${color}"/>`);

  let rem = kt, offset = 0;
  while (rem >= 47.5) {
    const y0 = tipY + offset, y1 = y0 + SEP + 1;
    elems.push(`<polygon points="${cx},${y0} ${cx+BARB},${y0+(SEP+1)*0.5} ${cx},${y1}" fill="${color}"/>`);
    offset += SEP + 3; rem -= 50;
  }
  while (rem >= 7.5) {
    const y0 = tipY + offset;
    elems.push(`<line x1="${cx}" y1="${y0}" x2="${cx+BARB}" y2="${y0+BARB*0.35}" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`);
    offset += SEP; rem -= 10;
  }
  if (rem >= 2.5) {
    if (offset === 0) offset = SEP;
    const y0 = tipY + offset;
    elems.push(`<line x1="${cx}" y1="${y0}" x2="${cx+HALF}" y2="${y0+HALF*0.35}" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`);
  }

  return `<svg width="${SIZE}" height="${SIZE}" style="overflow:visible" xmlns="http://www.w3.org/2000/svg">
    <g transform="rotate(${wdDeg}, ${cx}, ${cy})">${elems.join("")}</g>
  </svg>`;
}

function windBarbMarker(lat, lon, wdDeg, wsMs, color) {
  return L.marker([lat, lon], {
    icon: L.divIcon({
      html: windBarbSVG(wdDeg, wsMs, color),
      className: "",
      iconSize: [48, 48],
      iconAnchor: [24, 24],
    }),
    zIndexOffset: 100,
  });
}

// ── model toggles ────────────────────────────────────────────────────────────
function populateModelToggles(series, winner, runTimes) {
  modelToggles.innerHTML = "";
  selectedModels.clear();

  series.forEach((s) => {
    const color   = getModelColor(s.model_id);
    const isWinner = s.model_id === winner;
    const isActive = isWinner || (s.comparison_only && s.points.some(point =>
      point.model_ws_ms != null || point.model_ws_ms_obs != null));
    if (isActive) selectedModels.add(s.model_id);
    const label = s.comparison_only ? comparisonSeriesLabel(s) : s.model_id;

    const runLabel = fmtRun(runTimes[s.model_id]);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "model-toggle" + (isActive ? " active" : "");
    btn.style.setProperty("--mt-color", color);
    btn.dataset.modelId = s.model_id;
    btn.innerHTML = `<span class="mt-dot"></span>${fcEscape(label)}${isWinner ? " ★" : ""}${runLabel ? `<span class="mt-run">${runLabel}</span>` : ""}`;
    btn.addEventListener("click", () => {
      if (selectedModels.has(s.model_id)) {
        selectedModels.delete(s.model_id);
        btn.classList.remove("active");
      } else {
        selectedModels.add(s.model_id);
        btn.classList.add("active");
      }
      drawCharts();
    });
    modelToggles.appendChild(btn);
  });

  if (selectedModels.size === 0 && series.length > 0) {
    selectedModels.add(series[0].model_id);
    modelToggles.firstElementChild?.classList.add("active");
  }
}

// ── chart drawing ────────────────────────────────────────────────────────────
function setupCanvas(canvas, cssH) {
  const dpr  = window.devicePixelRatio || 1;
  const parent = canvas.parentElement;
  const style = window.getComputedStyle(parent);
  const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
  const cssW = Math.max(120, Math.floor(parent.clientWidth - (Number.isFinite(padding) ? padding : 0)));
  canvas.width        = cssW * dpr;
  canvas.height       = cssH * dpr;
  canvas.style.width  = cssW + "px";
  canvas.style.height = cssH + "px";
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);
  return { ctx, cssW, cssH };
}

function analysisTickIndices(count, width) {
  const ticks = Math.min(count, Math.max(2, Math.floor(width / 100)));
  if (ticks <= 1) return [0];
  return Array.from({length: ticks}, (_, index) => Math.round(index * (count - 1) / (ticks - 1)));
}

function drawLineChart(canvas, cssH, obsVals, modelLines, times, { minY, maxY, yTicks, yLabel, observationDots = false }) {
  const { ctx, cssW } = setupCanvas(canvas, cssH);
  const pad = { left: 42, right: 10, top: 10, bottom: 36 };
  const W = cssW - pad.left - pad.right;
  const H = cssH - pad.top  - pad.bottom;
  const n = times.length;
  if (n === 0) return;

  const xAt = (i) => pad.left + (i / Math.max(1, n - 1)) * W;
  const yAt = (v) => pad.top  + (1 - (v - minY) / (maxY - minY)) * H;

  ctx.font = `11px "Segoe UI", system-ui, sans-serif`;

  // grid + y-axis labels
  yTicks.forEach((v, idx) => {
    const y = yAt(v);
    if (v === 0 && minY < 0) {
      ctx.strokeStyle = "#94a3b8"; ctx.lineWidth = 1.5;
    } else {
      ctx.strokeStyle = idx === 0 ? "#cbd5e1" : "#e2e8f0"; ctx.lineWidth = 1;
    }
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + W, y); ctx.stroke();
    ctx.fillStyle   = "#64748b";
    ctx.textAlign   = "right";
    ctx.fillText(yLabel(v), pad.left - 4, y + 4);
  });

  // axes
  ctx.strokeStyle = "#cbd5e1"; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.left, pad.top);
  ctx.lineTo(pad.left, pad.top + H);
  ctx.lineTo(pad.left + W, pad.top + H);
  ctx.stroke();

  // x-axis time ticks + labels
  analysisTickIndices(n, W).forEach(i => {
    const iso = times[i];
    const x = xAt(i);
    ctx.strokeStyle = "#e2e8f0"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.top + H); ctx.lineTo(x, pad.top + H + 4); ctx.stroke();
    const label = appTime.format(iso);
    ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
    ctx.fillText(label, x, pad.top + H + 14);
  });

  function drawLine(vals, color, lineWidth, showDots = false) {
    ctx.strokeStyle = color;
    ctx.lineWidth   = lineWidth;
    ctx.setLineDash([]);
    ctx.beginPath();
    let started = false;
    vals.forEach((v, i) => {
      if (v == null) { started = false; return; }
      const x = xAt(i);
      const y = yAt(Math.max(minY, Math.min(maxY, v)));
      if (!started) { ctx.moveTo(x, y); started = true; }
      else          { ctx.lineTo(x, y); }
    });
    ctx.stroke();
    ctx.fillStyle = color;
    vals.forEach((value, i) => {
      if (value == null || (!showDots && (vals[i - 1] != null || vals[i + 1] != null))) return;
      ctx.beginPath();
      ctx.arc(xAt(i), yAt(Math.max(minY, Math.min(maxY, value))), 2.4, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // model lines (thinner, drawn first so obs is on top)
  modelLines.forEach(({ vals, color, markers }) => {
    drawLine(vals, color, 1.8);
    if (!markers) return;
    ctx.fillStyle = color;
    vals.forEach((value, i) => {
      if (value == null) return;
      ctx.beginPath();
      ctx.arc(xAt(i), yAt(Math.max(minY, Math.min(maxY, value))), 2.5, 0, Math.PI * 2);
      ctx.fill();
    });
  });
  // obs line (slightly thicker, on top)
  if (obsVals.some(v => v != null)) drawLine(obsVals, "#16a34a", 2.2, observationDots);
  drawRunDiamonds(ctx, modelLines, xAt, v => yAt(Math.max(minY, Math.min(maxY, v))));

  // crosshair
  if (hoverIndex != null && hoverIndex >= 0 && hoverIndex < n) {
    const x = xAt(hoverIndex);
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth   = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + H); ctx.stroke();
    ctx.setLineDash([]);
  }
}

function drawScatterChart(canvas, cssH, obsVals, modelLines, times, { minY, maxY, yTicks, yLabel }) {
  // Like drawLineChart but uses dots — avoids 0/360 wrap artifacts for direction
  const { ctx, cssW } = setupCanvas(canvas, cssH);
  const pad = { left: 42, right: 10, top: 10, bottom: 36 };
  const W = cssW - pad.left - pad.right;
  const H = cssH - pad.top  - pad.bottom;
  const n = times.length;
  if (n === 0) return;

  const xAt = (i) => pad.left + (i / Math.max(1, n - 1)) * W;
  const yAt = (v) => pad.top  + (1 - (v - minY) / (maxY - minY)) * H;

  ctx.font = `11px "Segoe UI", system-ui, sans-serif`;

  // grid + y-axis labels
  yTicks.forEach((v, idx) => {
    const y = yAt(v);
    ctx.strokeStyle = idx === 0 ? "#cbd5e1" : "#e2e8f0";
    ctx.lineWidth   = 1;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + W, y); ctx.stroke();
    ctx.fillStyle   = "#64748b";
    ctx.textAlign   = "right";
    ctx.fillText(yLabel(v), pad.left - 4, y + 4);
  });

  // axes
  ctx.strokeStyle = "#cbd5e1"; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.left, pad.top);
  ctx.lineTo(pad.left, pad.top + H);
  ctx.lineTo(pad.left + W, pad.top + H);
  ctx.stroke();

  // x-axis time ticks + labels
  analysisTickIndices(n, W).forEach(i => {
    const iso = times[i];
    const x = xAt(i);
    ctx.strokeStyle = "#e2e8f0"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.top + H); ctx.lineTo(x, pad.top + H + 4); ctx.stroke();
    const label = appTime.format(iso);
    ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
    ctx.fillText(label, x, pad.top + H + 14);
  });

  function drawDots(vals, color, r) {
    ctx.fillStyle = color;
    vals.forEach((v, i) => {
      if (v == null) return;
      const x = xAt(i);
      const y = yAt(Math.max(minY, Math.min(maxY, v)));
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // model dots first, obs dots on top
  modelLines.forEach(({ vals, color }) => drawDots(vals, color + "cc", 2.5));
  if (obsVals.some(v => v != null)) drawDots(obsVals, "#16a34a", 3.5);
  drawRunDiamonds(ctx, modelLines, xAt, v => yAt(Math.max(minY, Math.min(maxY, v))));

  // crosshair
  if (hoverIndex != null && hoverIndex >= 0 && hoverIndex < n) {
    const x = xAt(hoverIndex);
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth   = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + H); ctx.stroke();
    ctx.setLineDash([]);
  }
}

function drawRunDiamonds(ctx, lines, xAt, yAt) {
  ctx.lineWidth = 1.8;
  ctx.fillStyle = "#fff";
  for (const {vals, color, runMarkers = []} of lines) {
    ctx.strokeStyle = color;
    for (const i of runMarkers) {
      const x = xAt(i), y = yAt(vals[i]);
      ctx.beginPath();
      ctx.moveTo(x, y - 4.5);
      ctx.lineTo(x + 4.5, y);
      ctx.lineTo(x, y + 4.5);
      ctx.lineTo(x - 4.5, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }
}

function currentAnalysisSeries() {
  return analysisStationId ? stationAnalysisSeries : latestSeries;
}

function analysisStationLabel(id) {
  return analysisStationNames.get(id) || rioObservationData?.buoys?.find(station => station.id === id)?.name || id;
}

function refreshAnalysisControls() {
  if (!analysisStationSelect) return;
  const stations = new Set([
    ...latestStationSeries.map(station => station.station_id),
    ...(currentAnalysis?.stations_used || []).map(station => station.station_id),
  ]);
  if (analysisStationId) stations.add(analysisStationId);
  analysisStationSelect.replaceChildren(
    new Option('Forecast pin', 'pin'),
    new Option('All observation stations', 'obs'),
    ...Array.from(stations, id => new Option(analysisStationLabel(id), `station:${id}`)),
  );
  analysisStationSelect.value = analysisStationId ? `station:${analysisStationId}` : analysisMode;
  document.querySelectorAll('input[name="analysisMode"]').forEach(radio => {
    radio.checked = !analysisStationId && radio.value === analysisMode;
  });
}

function updateAnalysisWindow() {
  const valid = currentAnalysis?.window_start_utc && currentAnalysis?.window_end_utc;
  const samples = querySource === 'expedition' && currentAnalysis?.n_samples != null
    ? ` · ${currentAnalysis.n_samples} log samples` : '';
  windowInfo.textContent = valid
    ? `${appTime.format(currentAnalysis.window_start_utc)} → ${appTime.format(currentAnalysis.window_end_utc)} · ${appTime.label()}${samples}`
    : 'No analysis loaded';
  document.querySelectorAll('#tab-validation .chart-tz').forEach(label => label.textContent = appTime.label());
  refreshAnalysisHistoryControls();
}

function refreshAnalysisHistoryControls() {
  const hours = Number(hoursBackInput.value);
  const preset = [24, 48, 72].includes(hours) ? String(hours) : 'custom';
  const custom = document.getElementById('analysisCustomHours');
  if (analysisHistoryPreset) {
    analysisHistoryPreset.value = preset;
    if (custom) custom.hidden = preset !== 'custom';
  }
  const status = document.getElementById('analysisHistoryStatus');
  if (status) status.textContent = loadedAnalysisHours && hours !== loadedAnalysisHours
    ? 'Run analysis to apply this history length.' : '';
}

function stationAnalysisChartSeries(station, models) {
  if (!station) return [];
  return models.map(model => ({
    ...model,
    points: station.points.map(point => ({
      time_utc: point.time_utc,
      obs_ws_ms: point.obs_ws_ms,
      obs_wd_deg: point.obs_wd_deg,
      model_ws_ms_obs: point[model.model_id],
      model_wd_deg_obs: point.model_wd_deg?.[model.model_id],
      model_run_time_utc_obs: point.model_run_time_utc?.[model.model_id],
    })),
  }));
}

function stationAnalysisMetrics(series) {
  let n = 0, speedSum = 0, speedSquared = 0, vectorSquared = 0;
  for (const point of series.points) {
    const {obs_ws_ms: obs, obs_wd_deg: obsDir, model_ws_ms_obs: model, model_wd_deg_obs: modelDir} = point;
    if (![obs, obsDir, model, modelDir].every(Number.isFinite)) continue;
    const deviation = model - obs;
    const angle = (modelDir - obsDir) * Math.PI / 180;
    n += 1;
    speedSum += deviation;
    speedSquared += deviation ** 2;
    vectorSquared += (model * Math.cos(angle) - obs) ** 2 + (model * Math.sin(angle)) ** 2;
  }
  return {
    model_id: series.model_id,
    n_samples: n,
    vector_rmse_uv: n ? Math.sqrt(vectorSquared / n) : null,
    rmse_ws: n ? Math.sqrt(speedSquared / n) : null,
    bias_ws: n ? speedSum / n : null,
    status: series.comparison_only ? 'Comparison only' : n ? 'Matched hours' : 'No matched hours',
  };
}

function renderAnalysisRanking() {
  rankingBody.replaceChildren();
  const note = document.getElementById('analysisRankingNote');
  if (note) note.textContent = analysisStationId
    ? 'Hourly wind pairs at this station. Each model shows its own sample count.'
    : 'Validation ranking across observation stations in the loaded period.';
  if (!currentAnalysis) return;
  const byModel = new Map(latestSeries.map(series => [series.model_id, series]));
  const rows = analysisStationId
    ? stationAnalysisSeries.map(stationAnalysisMetrics).sort((a, b) => (a.vector_rmse_uv ?? Infinity) - (b.vector_rmse_uv ?? Infinity))
    : currentAnalysis.models || [];
  for (const row of rows) {
    const series = byModel.get(row.model_id);
    const label = series?.comparison_only ? comparisonSeriesLabel(series) : row.model_id;
    const rankingStatus = row.status === 'comparison_only' ? 'Comparison only' : row.status;
    const isWinner = !analysisStationId && row.model_id === currentAnalysis.winner_model_id;
    const badge = row.status === 'ok' || (analysisStationId && row.n_samples) ? 'badge-ok'
      : row.status === 'excluded' ? 'badge-excl' : 'badge-insuf';
    const reason = (row.reasons || []).join(', ');
    const run = !analysisStationId && row.run_time_utc ? `title="Run: ${fmtUTC(row.run_time_utc)}"` : '';
    const tr = document.createElement('tr');
    if (isWinner) tr.className = 'winner-row';
    tr.innerHTML = `
      <td class="model-cell ${isWinner ? 'winner-cell' : ''}" ${run}>${fcEscape(label)}${isWinner ? ' ★' : ''}</td>
      <td>${fmt2(row.vector_rmse_uv)}</td>
      <td>${fmt2(row.rmse_ws)}</td>
      <td>${fmt2(row.bias_ws)}</td>
      <td>${row.n_samples}</td>
      <td><span class="badge ${badge}" title="${fcEscape(reason)}">${fcEscape(rankingStatus)}</span></td>
    `;
    rankingBody.appendChild(tr);
  }
}

function updateAnalysisStationSeries() {
  const station = latestStationSeries.find(item => item.station_id === analysisStationId);
  stationAnalysisSeries = stationAnalysisChartSeries(station, latestSeries);
}

function setAnalysisContext(mode, stationId = null) {
  analysisMode = mode;
  analysisStationId = stationId;
  hoverIndex = null;
  tooltip.style.display = 'none';
  updateAnalysisStationSeries();
  refreshAnalysisControls();
  renderAnalysisRanking();
  drawCharts();
}

function selectAnalysisStation(stationId, label) {
  if (!stationId) return;
  if (label) analysisStationNames.set(stationId, label);
  setAnalysisContext('obs', stationId);
}

function analysisTimelinePoints(series) {
  return analysisStationId
    ? latestStationSeries.find(station => station.station_id === analysisStationId)?.points || []
    : series[0]?.points || [];
}

function updateChartStatus(series, points) {
  if (querySource === 'expedition') { chartStatus.textContent = ''; chartStatus.className = 'chart-status'; return; }
  if (!points.length) {
    chartStatus.textContent = analysisStationId && currentAnalysis
      ? 'This analysis did not return station history. Run analysis again to check for available reports.'
      : 'Run analysis to load observations and archived forecasts.';
    chartStatus.className = 'chart-status';
    return;
  }
  const observed = points.filter(point => Number.isFinite(point.obs_ws_ms) || Number.isFinite(point.obs_wd_deg));
  const last = observed.at(-1);
  if (!last) {
    chartStatus.textContent = 'No observations in the loaded period.';
    chartStatus.className = 'chart-status warn';
    return;
  }
  const messages = [];
  let warn = false;
  let lastTime = appTime.parse(last.time_utc).getTime();
  if (analysisStationId) {
    const first = observed[0];
    const dateRange = first === last ? appTime.format(last.time_utc)
      : `${appTime.format(first.time_utc)} → ${appTime.format(last.time_utc)}`;
    messages.push(`${observed.length} ${observed.length === 1 ? 'hour' : 'hours'} with wind readings · ${dateRange}`);
    const lastReport = currentAnalysis?.observation_points?.find(point => point.station_id === analysisStationId);
    const exactTime = appTime.parse(lastReport?.time_utc).getTime();
    if (Number.isFinite(exactTime) && exactTime >= lastTime) lastTime = exactTime;
    if (!series.some(model => selectedModels.has(model.model_id) &&
      model.points.some(point => Number.isFinite(point.model_ws_ms_obs) || Number.isFinite(point.model_wd_deg_obs)))) {
      messages.push('No enabled forecast at this station.');
      warn = true;
    }
  }
  const age = (Date.now() - lastTime) / 3_600_000;
  if (age > 6) {
    messages.push(`Latest observation in this analysis was ${age.toFixed(1)} h ago.`);
    warn = true;
  }
  chartStatus.textContent = messages.join(' · ');
  chartStatus.className = warn ? 'chart-status warn' : 'chart-status';
}

function analysisRunTime(point) {
  return analysisMode === 'pin' ? point.model_run_time_utc : point.model_run_time_utc_obs;
}

function analysisChartLine(series, vals, markers = false) {
  return {vals, color: getModelColor(series.model_id), markers,
    runMarkers: [...modelRunTransitions(series.points, vals, analysisRunTime).keys()]};
}

function drawCharts() {
  const series = currentAnalysisSeries();
  const title = document.getElementById('analysisChartTitle');
  if (title) title.textContent = analysisStationId ? `Observed vs Forecast · ${analysisStationLabel(analysisStationId)}`
    : querySource === 'expedition' ? 'Expedition measurements vs forecast' : 'Observed vs Forecast';
  const points = analysisTimelinePoints(series);
  if (!points.length) {
    for (const canvas of [timePlot, dirPlot]) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    if (!runBtn.disabled && (!currentAnalysis || analysisStationId)) updateChartStatus(series, points);
    return;
  }
  if (!runBtn.disabled) updateChartStatus(series, points);

  const wsField = analysisMode === 'pin' ? 'model_ws_ms' : 'model_ws_ms_obs';
  const wdField = analysisMode === 'pin' ? 'model_wd_deg' : 'model_wd_deg_obs';
  const times = points.map(point => point.time_utc);
  const toKnots = value => Number.isFinite(value) ? value * MS_TO_KT : null;
  const speedLabel = document.getElementById('speedLabel');
  const dirLabel = document.getElementById('dirLabel');
  speedLabel.textContent = errorMode ? 'Wind speed error (kt)' : 'Wind speed (kt)';
  dirLabel.textContent = errorMode ? 'Wind direction error (°)' : 'Wind direction (°)';

  const speedLines = [], directionLines = [];
  for (const model of series) {
    if (!selectedModels.has(model.model_id)) continue;
    const speed = model.points.map(point => {
      if (!errorMode) return toKnots(point[wsField]);
      return Number.isFinite(point[wsField]) && Number.isFinite(point.obs_ws_ms)
        ? toKnots(point[wsField] - point.obs_ws_ms) : null;
    });
    const direction = model.points.map(point => errorMode
      ? fcDirectionShift(point.obs_wd_deg, point[wdField]) : point[wdField]);
    speedLines.push(analysisChartLine(model, speed, model.comparison_only));
    directionLines.push(analysisChartLine(model, direction, model.comparison_only));
  }
  const obsSpeed = errorMode ? [] : points.map(point => toKnots(point.obs_ws_ms));
  const obsDirection = errorMode ? [] : points.map(point => point.obs_wd_deg);
  const speeds = [...obsSpeed, ...speedLines.flatMap(line => line.vals)].filter(Number.isFinite);
  const speedMax = speeds.length ? Math.max(...speeds.map(Math.abs)) : 5;
  const step = speedMax <= 9 ? 2 : speedMax <= 22 ? 5 : 10;
  const maxY = Math.max(step, Math.ceil(speedMax * 1.1 / step) * step);
  const minY = errorMode ? -maxY : 0;
  const ticks = Array.from({length: (maxY - minY) / step + 1}, (_, i) => minY + i * step);
  const signed = value => `${errorMode && value > 0 ? '+' : ''}${value}`;
  drawLineChart(timePlot, 208, obsSpeed, speedLines, times, {
    minY, maxY, yTicks: ticks, yLabel: signed, observationDots: !!analysisStationId,
  });

  const compass = value => ({0: 'N', 90: 'E', 180: 'S', 270: 'W', 360: 'N'}[value]);
  const directionAxis = errorMode
    ? {minY: -180, maxY: 180, yTicks: [-180, -90, 0, 90, 180], yLabel: value => `${signed(value)}°`}
    : {minY: 0, maxY: 360, yTicks: [0, 90, 180, 270, 360], yLabel: compass};
  drawScatterChart(dirPlot, 168, obsDirection, directionLines, times, directionAxis);
}

// ── utility ──────────────────────────────────────────────────────────────────
function fmtUTC(iso) {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,"0")}-${String(d.getUTCDate()).padStart(2,"0")} ${String(d.getUTCHours()).padStart(2,"0")}:00 UTC`;
}
function fmtRun(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  const mon = d.toLocaleString("en", { month: "short", timeZone: "UTC" });
  return `${mon} ${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2,"0")}z`;
}
function analysisRunTooltip(point) {
  const run = analysisRunTime(point);
  return run ? ` <small>· run ${fmtRun(run)}</small>` : "";
}
function fmt2(v) { return v != null ? Number(v).toFixed(2) : "—"; }

// ── main validation ──────────────────────────────────────────────────────────
async function runValidation() {
  if (querySource === "expedition") { return runExpeditionValidation(); }
  const inAnalysis = document.getElementById('tab-validation').classList.contains('active');
  if (!inAnalysis) beginManualForecast();
  if (inAnalysis) preserveManualAnalysis = true;
  const followedAnalysis = !!selectedLocationRecord?.monitoring_enabled && inAnalysis;
  const forecastGeneration = _forecastRequest;
  const locationGeneration = locationSelectionVersion;
  runBtn.disabled = true;
  runBtn.textContent = "Loading…";
  metaBlock.innerHTML = "";
  rankingBody.innerHTML = "";
  stationsList.innerHTML = "";
  modelToggles.innerHTML = "";
  chartStatus.textContent = "Fetching…";
  chartStatus.className = "chart-status";

  // Elapsed ticker — slow sources can make this take minutes; show signs of life
  const t0 = Date.now();
  const ticker = setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    chartStatus.textContent = `Fetching observations + models… ${s}s` +
      (s >= 60 ? "  (slow sources are skipped automatically)" : "");
  }, 1000);

  const payload = {
    lat:        Number(latInput.value),
    lon:        Number(lonInput.value),
    radius_km:  Number(radiusInput.value),
    hours_back: Number(hoursBackInput.value),
  };

  let data;
  try {
    const resp = await fetch("/v1/validate-point", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      metaBlock.innerHTML = `<span class="meta-error">Error ${resp.status}: ${fcEscape(txt.slice(0, 200))}</span>`;
      chartStatus.textContent = "Validation failed.";
      chartStatus.className = "chart-status warn";
      return;
    }
    data = await resp.json();
    if (locationGeneration !== locationSelectionVersion) return;
  } catch (err) {
    metaBlock.innerHTML = `<span class="meta-error">Request failed: ${fcEscape(err.message)}</span>`;
    chartStatus.textContent = "Validation failed.";
    chartStatus.className = "chart-status warn";
    return;
  } finally {
    clearInterval(ticker);
    runBtn.disabled = false;
    updateSidebarAction();
  }
  chartStatus.textContent = "";

  const prepareForecast = !followedAnalysis && forecastGeneration === _forecastRequest;
  renderValidationResult(data, {loadForecast: prepareForecast, updateNow: prepareForecast});
}

function renderValidationResult(data, {loadForecast = true, updateNow = true} = {}) {
  data = {observation_points:[],source_provenance:[],stations_used:[],models:[],...data};
  chartStatus.textContent = '';
  rankingBody.replaceChildren(); stationsList.replaceChildren(); modelToggles.replaceChildren();
  currentAnalysis = data;
  loadedAnalysisHours = (appTime.parse(data.window_end_utc) - appTime.parse(data.window_start_utc)) / 3_600_000;
  updateAnalysisWindow();

  // ── meta block ──
  const obsCount  = data.observation_points.length;
  const srcLabels = data.source_provenance.length ? data.source_provenance.join(" + ") : "none";

  let obsAgeStr = "—", obsAgeWarn = false;
  if (obsCount > 0) {
    const latestMs = Math.max(...data.observation_points.map(p => new Date(p.time_utc).getTime()));
    const ageH = (Date.now() - latestMs) / 3_600_000;
    obsAgeStr  = ageH < 1 ? `${Math.round(ageH * 60)} min ago` : `${ageH.toFixed(1)}h ago`;
    obsAgeWarn = ageH > 6;
  }

  metaBlock.innerHTML = `
    <div class="meta-row"><span class="meta-label">Winner:</span> ${fcEscape(data.winner_model_id ?? "—")}</div>
    <div class="meta-row">
      <span class="meta-label">Obs sources:</span> ${fcEscape(srcLabels)} (${obsCount} points) &nbsp;
      <span class="meta-label">Latest obs:</span>
      <span${obsAgeWarn ? ' style="color:#b45309"' : ""}>${obsAgeStr}</span>
    </div>
    <div class="meta-row"><span class="meta-label">Country:</span> ${fcEscape(data.stations_used[0]?.country ?? "—")} &nbsp; <span class="meta-label">Stations:</span> ${data.stations_used.length}</div>
    <div class="meta-row" style="color:#94a3b8;font-size:11px">Computed ${fmtUTC(data.computed_at_utc)}</div>
  `;
  appendObservationCredits(metaBlock, data.observation_points);

  // ── stations list ──
  stationLayer.clearLayers();
  data.stations_used.forEach((s) => {
    if (s.name) analysisStationNames.set(s.station_id, s.name);
    const li = document.createElement("li");
    li.className = "station-item";
    li.innerHTML = `
      <span class="station-id">${fcEscape(s.station_id)}</span>
      <div>
        <span class="source-tag source-${fcEscape(s.source)}">${fcEscape(s.source)}</span>
        <div class="station-detail">${s.lat.toFixed(3)}, ${s.lon.toFixed(3)} &nbsp; ${s.elevation_m !== null ? s.elevation_m + "m" : ""}</div>
      </div>
    `;
    stationsList.appendChild(li);
    li.style.cursor = 'pointer';
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    const selectStation = () => {
      selectAnalysisStation(s.station_id);
      analysisStationSelect?.focus();
    };
    li.addEventListener('click', selectStation);
    li.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectStation();
      }
    });
    L.circleMarker([s.lat, s.lon], {
      radius: 4, color: "#475569", fillColor: "#94a3b8", fillOpacity: 0.7,
    })
      .bindPopup(`<b>${fcEscape(s.station_id)}</b><br/>Source: ${fcEscape(s.source)}<br/>${s.lat.toFixed(3)}, ${s.lon.toFixed(3)}`)
      .addTo(stationLayer);
  });

  // ── obs barbs ──
  obsLayer.clearLayers();
  if (obsCount === 0) {
    chartStatus.textContent = "No observation data returned — check live sources and logs.";
    chartStatus.className = "chart-status warn";
  }
  data.observation_points.forEach((obs) => {
    windBarbMarker(obs.lat, obs.lon, obs.wd_deg, obs.ws_ms, "#16a34a")
      .bindPopup(
        `<b>${fcEscape(obs.station_id)}</b> (${fcEscape(obs.source)})<br/>` +
        `${obs.ws_ms.toFixed(1)} m/s &nbsp; ${obs.wd_deg.toFixed(0)}° &nbsp; ` +
        `<span style="color:#64748b">${fmtUTC(obs.time_utc)}</span>`
      )
      .addTo(obsLayer);
  });
  globalThis.overviewMap?.renderValidation(data);

  // ── charts ──
  latestSeries = data.time_series || [];
  latestStationSeries = data.station_series || [];
  modelColorMap.clear();
  const runTimes = {};
  (data.models || []).forEach(m => { if (m.run_time_utc) runTimes[m.model_id] = m.run_time_utc; });
  populateModelToggles(latestSeries, data.winner_model_id, runTimes);
  setAnalysisContext(analysisMode, analysisStationId);

  // Pass params to forecast tab and pre-load forecast + ensemble in background
  const winnerRow = (data.models || []).find(m => m.model_id === data.winner_model_id);
  if (loadForecast && typeof setForecastParams === 'function') {
    setForecastParams(
      data.lat,
      data.lon,
      data.winner_model_id ?? '',
      winnerRow?.bias_ws ?? 0,
      data.query_id ?? '',
    );
  }
  if (updateNow && typeof renderNowStations === 'function') renderNowStations(data);
  if (loadForecast && typeof window.loadForecast === 'function') window.loadForecast();
}

// ── chart hover (crosshair + tooltip) ────────────────────────────────────────
const PAD_LEFT = 42, PAD_RIGHT = 10;

function onChartMouseMove(e) {
  const series = currentAnalysisSeries();
  const points = analysisTimelinePoints(series);
  const n = points.length;
  if (n === 0) return;

  const rect = e.currentTarget.getBoundingClientRect();
  const W = rect.width - PAD_LEFT - PAD_RIGHT;
  if (W <= 0) return;
  const x = e.clientX - rect.left;
  const frac = Math.max(0, Math.min(1, (x - PAD_LEFT) / W));
  const idx = Math.round(frac * (n - 1));
  const wsField = analysisMode === 'pin' ? 'model_ws_ms' : 'model_ws_ms_obs';
  const wdField = analysisMode === 'pin' ? 'model_wd_deg' : 'model_wd_deg_obs';
  const point = points[idx];
  const signed = value => errorMode && value > 0 ? '+' : '';
  const formatWind = (speed, direction) => [
    Number.isFinite(speed) ? `${signed(speed)}${(speed * MS_TO_KT).toFixed(1)} kt` : '',
    Number.isFinite(direction) ? `${signed(direction)}${direction.toFixed(0)}°` : '',
  ].filter(Boolean).join(' · ');
  const obs = formatWind(point.obs_ws_ms, point.obs_wd_deg);
  let html = `<b style="color:#94a3b8">${appTime.format(point.time_utc)} · ${appTime.label()}</b>`;
  if (errorMode) html += '<span style="color:#94a3b8;font-size:10px"> · model − observation</span>';
  else if (obs) html += `<br><span style="color:#4ade80">Obs: ${obs}</span>`;
  for (const model of series) {
    if (!selectedModels.has(model.model_id)) continue;
    const point = model.points[idx];
    if (!point) continue;
    const speed = errorMode
      ? (Number.isFinite(point[wsField]) && Number.isFinite(point.obs_ws_ms) ? point[wsField] - point.obs_ws_ms : null)
      : point[wsField];
    const direction = errorMode ? fcDirectionShift(point.obs_wd_deg, point[wdField]) : point[wdField];
    const value = formatWind(speed, direction);
    if (value) html += `<br><span style="color:${getModelColor(model.model_id)}">${fcEscape(model.model_id)}: ${value}${analysisRunTooltip(point)}</span>`;
  }

  tooltip.innerHTML = html;
  tooltip.style.display = "block";
  // keep tooltip within viewport
  const tipW = tooltip.offsetWidth || 190;
  const left = (e.clientX + 14 + tipW > window.innerWidth) ? e.clientX - tipW - 8 : e.clientX + 14;
  tooltip.style.left = left + "px";
  tooltip.style.top  = (e.clientY - 10) + "px";

  if (hoverIndex !== idx) {
    hoverIndex = idx;
    drawCharts();
  }
}

function onChartMouseLeave() {
  hoverIndex = null;
  tooltip.style.display = "none";
  drawCharts();
}

[timePlot, dirPlot].forEach(canvas => {
  canvas.addEventListener("mousemove",  onChartMouseMove);
  canvas.addEventListener("mouseleave", onChartMouseLeave);
  canvas.style.cursor = "crosshair";
});

// ── event listeners ──────────────────────────────────────────────────────────
document.querySelectorAll('input[name="analysisMode"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    setAnalysisContext(radio.value);
  });
});

analysisStationSelect?.addEventListener('change', event => {
  const selected = event.target.value;
  if (selected.startsWith('station:')) selectAnalysisStation(selected.slice('station:'.length));
  else setAnalysisContext(selected);
});
analysisHistoryPreset?.addEventListener('change', event => {
  const custom = document.getElementById('analysisCustomHours');
  if (event.target.value === 'custom') {
    if (custom) custom.hidden = false;
    hoursBackInput.focus();
    return;
  }
  hoursBackInput.value = event.target.value;
  refreshAnalysisHistoryControls();
});
hoursBackInput.addEventListener('input', () => {
  const hours = Number(hoursBackInput.value);
  const status = document.getElementById('analysisHistoryStatus');
  if (status) status.textContent = loadedAnalysisHours && hours !== loadedAnalysisHours
    ? 'Run analysis to apply this history length.' : '';
});
hoursBackInput.addEventListener('change', refreshAnalysisHistoryControls);

document.getElementById("errorModeToggle").addEventListener("change", (e) => {
  errorMode = e.target.checked;
  drawCharts();
});

document.querySelectorAll('input[name="querySource"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    querySource = radio.value;
    locationSelectionVersion += 1;
    refreshRioLocation();
    const isExp = querySource === "expedition";
    if (isExp) {
      snapshotRequest += 1;
      document.querySelector('[data-tab="validation"]').click();
      runBtn.textContent = 'Analyse Expedition log';
    } else {
      updateSidebarAction();
      if (selectedLocationRecord?.monitoring_enabled) loadLocationSnapshot();
    }
    document.getElementById("pointInputs").style.display        = isExp ? "none" : "";
    document.getElementById("expeditionInputs").style.display   = isExp ? ""     : "none";
    const analysisModes = document.getElementById('analysisModeWrap');
    if (analysisModes) analysisModes.hidden = isExp;
    const stationField = document.getElementById('analysisStationField');
    if (stationField) stationField.hidden = isExp;
    updateSidebarAction();
  });
});

window.addEventListener("resize", () => drawCharts());
runBtn.addEventListener("click", runValidation);

// The location drawer is available from every workspace.
(function () {
  const toggle = document.getElementById('sidebarToggle');
  const sidebar = document.getElementById('locationSidebar');
  const overlay = document.getElementById('sidebarOverlay');
  if (!toggle || !sidebar || !overlay) return;

  function setOpen(open, returnFocus = false) {
    sidebar.classList.toggle('open', open);
    overlay.classList.toggle('open', open);
    sidebar.inert = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) sidebar.querySelector('input, select, button')?.focus();
    else if (returnFocus) toggle.focus();
    if (open) map.invalidateSize();
  }
  setOpen(false);
  toggle.addEventListener('click', () => setOpen(!sidebar.classList.contains('open')));
  overlay.addEventListener('click', () => setOpen(false, true));
  sidebar.querySelector('a[href="#validation"]')?.addEventListener('click', () => setOpen(false, true));
  sidebar.addEventListener('keydown', event => {
    if (event.key === 'Escape') setOpen(false, true);
  });
  runBtn.addEventListener('click', () => setOpen(false));
})();
document.getElementById('rioRaceOpen')?.addEventListener('click', () => {
  const dialog = document.getElementById('rioRaceDialog');
  if (!dialog.open) dialog.showModal();
});

// ── expedition log validation ─────────────────────────────────────────────────
async function runExpeditionValidation() {
  const fileInput = document.getElementById("expeditionFile");
  if (!fileInput.files.length) {
    metaBlock.innerHTML = '<span class="meta-error">Please select a .proc.csv expedition log file.</span>';
    return;
  }

  runBtn.disabled = true;
  runBtn.textContent = "Parsing…";
  metaBlock.innerHTML = "";
  rankingBody.innerHTML = "";
  stationsList.innerHTML = "";
  modelToggles.innerHTML = "";
  chartStatus.textContent = "Fetching model data for expedition track…";
  chartStatus.className = "chart-status";

  // Elapsed ticker — GRIB downloads can take a while; show signs of life
  const t0 = Date.now();
  const ticker = setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    chartStatus.textContent = `Fetching model data for expedition track… ${s}s` +
      (s >= 60 ? "  (slow sources are skipped automatically)" : "");
  }, 1000);

  const intervalMin = document.getElementById("expeditionInterval").value;
  const speedFile   = document.getElementById("gribSpeedFile");
  const dirFile     = document.getElementById("gribDirFile");
  const gribLabel   = (document.getElementById("gribLabel").value || "custom_aladin").trim();
  const formData = new FormData();
  formData.append("file", fileInput.files[0]);
  if (speedFile.files.length) formData.append("grib_speed", speedFile.files[0]);
  if (dirFile.files.length)   formData.append("grib_dir",   dirFile.files[0]);

  let data;
  try {
    const resp = await fetch(
      `/api/validate-expedition-log?interval_min=${intervalMin}&grib_label=${encodeURIComponent(gribLabel)}`,
      { method: "POST", body: formData },
    );
    if (!resp.ok) {
      let detail = `Error ${resp.status}`;
      try { const j = await resp.json(); detail += ": " + (j.detail || JSON.stringify(j)); }
      catch { detail += ": " + (await resp.text()).slice(0, 200); }
      metaBlock.innerHTML = `<span class="meta-error">${detail}</span>`;
      chartStatus.textContent = "Validation failed.";
      chartStatus.className = "chart-status warn";
      return;
    }
    data = await resp.json();
  } catch (err) {
    metaBlock.innerHTML = `<span class="meta-error">Request failed: ${fcEscape(err.message)}</span>`;
    chartStatus.textContent = "Validation failed.";
    chartStatus.className = "chart-status warn";
    return;
  } finally {
    clearInterval(ticker);
    runBtn.disabled = false;
    runBtn.textContent = "Analyse + Forecast";
  }
  chartStatus.textContent = "";

  currentAnalysis = data;
  loadedAnalysisHours = null;
  updateAnalysisWindow();

  // ── meta block ──
  metaBlock.innerHTML = `
    <div class="meta-row"><span class="meta-label">Winner:</span> ${data.winner_model_id ?? "—"}</div>
    <div class="meta-row">
      <span class="meta-label">Source:</span> expedition log (GPS+TWS+TWD) &nbsp;
      <span class="meta-label">Samples:</span> ${data.n_samples} @ ${intervalMin} min
    </div>
  `;

  // ── expedition track on map ──
  stationLayer.clearLayers();
  obsLayer.clearLayers();
  if (expeditionTrack) { map.removeLayer(expeditionTrack); expeditionTrack = null; }

  if (data.track && data.track.length > 0) {
    const coords = data.track.map(p => [p.lat, p.lon]);
    expeditionTrack = L.polyline(coords, { color: "#0369a1", weight: 2.5, opacity: 0.75 }).addTo(map);
    L.circleMarker(coords[0], { radius: 6, color: "#15803d", fillColor: "#15803d", fillOpacity: 1 })
      .bindPopup("Start: " + new Date(data.track[0].time_utc).toUTCString()).addTo(stationLayer);
    L.circleMarker(coords[coords.length - 1], { radius: 6, color: "#dc2626", fillColor: "#dc2626", fillOpacity: 1 })
      .bindPopup("End: " + new Date(data.track[data.track.length - 1].time_utc).toUTCString()).addTo(stationLayer);
    map.fitBounds(expeditionTrack.getBounds(), { padding: [30, 30] });
  }

  // ── stations panel — show track summary instead ──
  const li = document.createElement("li");
  li.style.cssText = "color:#64748b;font-size:12px;padding:4px 0;list-style:none";
  li.textContent = `Track: ${data.track?.length ?? 0} points, ${intervalMin} min interval`;
  stationsList.appendChild(li);

  // ── charts ──
  latestSeries = data.time_series || [];
  modelColorMap.clear();
  latestStationSeries = [];
  populateModelToggles(latestSeries, data.winner_model_id, {});
  setAnalysisContext('pin');

  // Pass winner + bias to the forecast tab and pre-load forecast + ensemble
  // (same behaviour as point validation; uses the sidebar lat/lon inputs)
  const winnerRow = (data.models || []).find(m => m.model_id === data.winner_model_id);
  if (typeof setForecastParams === 'function') {
    setForecastParams(null, null, data.winner_model_id ?? '', winnerRow?.bias_ws ?? 0, data.query_id ?? '');
  }
  if (typeof loadForecast === 'function') loadForecast();
}
