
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

// ── map ──────────────────────────────────────────────────────────────────────
const map = L.map("map").setView([50.5, 7.0], 5);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: "&copy; OpenStreetMap contributors",
}).addTo(map);

const stationLayer = L.layerGroup().addTo(map);
const obsLayer     = L.layerGroup().addTo(map);

map.on("click", (e) => {
  const { lat, lng } = e.latlng;
  latInput.value = lat.toFixed(4);
  lonInput.value = lng.toFixed(4);
  document.getElementById('savedLocation').value = '';
  locationSelectionChanged(null);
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

async function refreshRioObservations() {
  if (!rioPointSelected()) return;
  const version = locationSelectionVersion;
  if (rioObservationPending === version) return;
  rioObservationPending = version;
  const status = document.getElementById('fcRioNowStatus');
  const query = new URLSearchParams({ lat: latInput.value, lon: lonInput.value, radius_km: radiusInput.value });
  try {
    const response = await fetch(`/api/rio/observations?${query}`);
    if (!response.ok) throw new Error('Coastal observations unavailable');
    const data = await response.json();
    if (version !== locationSelectionVersion || !rioPointSelected()) return;
    rioObservationData = data;
    globalThis.overviewMap?.renderCoastal(data);
    const freshCount = (data.observation_points || []).filter(p =>
      Date.now() - Date.parse(p.time_utc) <= (data.fresh_for_minutes || 90) * 60000).length;
    status.textContent = freshCount ? ''
      : 'The live airport feed returned no recent reports within the selected radius.';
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
  latestSeries = []; latestStationSeries = []; drawCharts();
  rankingBody.replaceChildren(); stationsList.replaceChildren(); modelToggles.replaceChildren();
  metaBlock.replaceChildren(); stationLayer.clearLayers(); obsLayer.clearLayers();
  document.getElementById('stationEvidence').style.display = 'none';
  windowInfo.textContent = 'No analysis loaded for this location';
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

document.getElementById('rioTimeZone')?.addEventListener('change', e => {
  appTime.setMode(e.target.value);
  refreshRioTimeLabels();
  renderRioForecast();
  if (!forecastData) renderNowStations(_forecastValidation);
  if (typeof fcRefreshTimeLabels === 'function') fcRefreshTimeLabels();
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
  const cssW = Math.max(300, Math.floor(canvas.parentElement.getBoundingClientRect().width - 28));
  canvas.width        = cssW * dpr;
  canvas.height       = cssH * dpr;
  canvas.style.width  = cssW + "px";
  canvas.style.height = cssH + "px";
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);
  return { ctx, cssW, cssH };
}

function drawLineChart(canvas, cssH, obsVals, modelLines, times, { minY, maxY, yTicks, yLabel }) {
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
  const labelEvery = Math.max(1, Math.floor(n / 8));
  times.forEach((iso, i) => {
    if (i % labelEvery !== 0 && i !== n - 1) return;
    const x = xAt(i);
    ctx.strokeStyle = "#e2e8f0"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.top + H); ctx.lineTo(x, pad.top + H + 4); ctx.stroke();
    const t = new Date(iso);
    const label = `${String(t.getUTCDate()).padStart(2,"0")}/${String(t.getUTCMonth()+1).padStart(2,"0")} ${String(t.getUTCHours()).padStart(2,"0")}:00`;
    ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
    ctx.fillText(label, x, pad.top + H + 14);
  });

  function drawLine(vals, color, lineWidth) {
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
  if (obsVals.some(v => v != null)) drawLine(obsVals, "#16a34a", 2.2);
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
  const labelEvery = Math.max(1, Math.floor(n / 8));
  times.forEach((iso, i) => {
    if (i % labelEvery !== 0 && i !== n - 1) return;
    const x = xAt(i);
    ctx.strokeStyle = "#e2e8f0"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.top + H); ctx.lineTo(x, pad.top + H + 4); ctx.stroke();
    const t = new Date(iso);
    const label = `${String(t.getUTCDate()).padStart(2,"0")}/${String(t.getUTCMonth()+1).padStart(2,"0")} ${String(t.getUTCHours()).padStart(2,"0")}:00`;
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

function updateChartStatus() {
  if (!latestSeries.length) return;
  if (querySource === "expedition") { chartStatus.textContent = ""; chartStatus.className = "chart-status"; return; }
  const pts = latestSeries[0].points;
  const obsVals = pts.map(p => p.obs_ws_ms);
  const hasObs = obsVals.some(v => v != null);

  if (!hasObs) {
    chartStatus.textContent = "No observation data in window — check live sources.";
    chartStatus.className = "chart-status warn";
    return;
  }

  const lastObsIdx = obsVals.reduce((best, v, i) => (v != null ? i : best), -1);
  if (lastObsIdx >= 0) {
    const lastObsTime = new Date(pts[lastObsIdx].time_utc);
    const ageH = (Date.now() - lastObsTime.getTime()) / 3_600_000;
    if (ageH > 6) {
      chartStatus.textContent = `Observations end ${ageH.toFixed(1)}h ago — NCEI ISD data has 24–72h publication delay.`;
      chartStatus.className = "chart-status warn";
      return;
    }
  }
  chartStatus.textContent = "";
  chartStatus.className = "chart-status";
}

function analysisRunTime(point) {
  return analysisMode === "pin" ? point.model_run_time_utc : point.model_run_time_utc_obs;
}

function analysisChartLine(series, vals, markers = false) {
  return {vals, color: getModelColor(series.model_id), markers,
    runMarkers: [...modelRunTransitions(series.points, vals, analysisRunTime).keys()]};
}

function drawCharts() {
  if (!latestSeries.length) return;
  updateChartStatus();

  const wsField  = analysisMode === "pin" ? "model_ws_ms"  : "model_ws_ms_obs";
  const wdField  = analysisMode === "pin" ? "model_wd_deg" : "model_wd_deg_obs";
  const times    = latestSeries[0].points.map(p => p.time_utc);
  const MS_TO_KT = 1.94384;

  if (errorMode) {
    document.getElementById("speedLabel").textContent = "Speed error (kt)";
    document.getElementById("dirLabel").textContent   = "Dir error (°)";

    const speedErrLines = [], dirErrLines = [];
    for (const s of latestSeries) {
      if (!selectedModels.has(s.model_id)) continue;
      const speedErrors = s.points.map(p => p.obs_ws_ms != null && p[wsField] != null
        ? (p[wsField] - p.obs_ws_ms) * MS_TO_KT : null);
      const directionErrors = s.points.map(p => {
        const obs = p.obs_wd_deg, mod = p[wdField];
        if (obs == null || mod == null) return null;
        const diff = Math.abs(obs - mod) % 360;
        return diff > 180 ? 360 - diff : diff;
      });
      speedErrLines.push(analysisChartLine(s, speedErrors, s.comparison_only));
      dirErrLines.push(analysisChartLine(s, directionErrors, s.comparison_only));
    }

    // symmetric speed error axis
    const allErr = speedErrLines.flatMap(l => l.vals).filter(v => v != null);
    const absMax = allErr.length ? Math.max(Math.abs(Math.min(...allErr)), Math.abs(Math.max(...allErr))) : 5;
    const bound  = Math.max(absMax * 1.2, 2);
    const errStep = bound <= 5 ? 1 : bound <= 15 ? 2 : bound <= 30 ? 5 : 10;
    const errTicks = [];
    for (let v = -Math.ceil(bound / errStep) * errStep; v <= bound + errStep * 0.4; v += errStep) errTicks.push(+v.toFixed(6));

    drawLineChart(timePlot, 170, [], speedErrLines, times, {
      minY: errTicks[0], maxY: errTicks[errTicks.length - 1],
      yTicks: errTicks,
      yLabel: v => (v > 0 ? "+" : "") + v.toFixed(0),
    });

    drawLineChart(dirPlot, 130, [], dirErrLines, times, {
      minY: 0, maxY: 180,
      yTicks: [0, 45, 90, 135, 180],
      yLabel: v => v + "°",
    });
  } else {
    document.getElementById("speedLabel").textContent = "Wind speed (kt)";
    document.getElementById("dirLabel").textContent   = "Wind direction (°)";

    const obsWs = latestSeries[0].points.map(p => p.obs_ws_ms  != null ? p.obs_ws_ms  * MS_TO_KT : null);
    const obsWd = latestSeries[0].points.map(p => p.obs_wd_deg);

    const speedLines = [], dirLines = [];
    for (const s of latestSeries) {
      if (!selectedModels.has(s.model_id)) continue;
      speedLines.push(analysisChartLine(s, s.points.map(p => p[wsField] != null ? p[wsField] * MS_TO_KT : null), s.comparison_only));
      dirLines.push(analysisChartLine(s, s.points.map(p => p[wdField])));
    }

    const allWs  = [...obsWs, ...speedLines.flatMap(l => l.vals)].filter(v => v != null);
    const rawMax = allWs.length ? Math.max(...allWs) : 20;
    const wsMax  = Math.max(rawMax * 1.2, 5);
    const step   = wsMax <= 10 ? 2 : wsMax <= 25 ? 5 : 10;
    const wsTicks = [];
    for (let v = 0; v <= wsMax + step * 0.5; v += step) wsTicks.push(v);

    drawLineChart(timePlot, 170, obsWs, speedLines, times, {
      minY: 0, maxY: wsTicks[wsTicks.length - 1],
      yTicks: wsTicks,
      yLabel: v => v.toFixed(0),
    });

    const compassLabel = v => ({ 0: "N", 90: "E", 180: "S", 270: "W", 360: "N" }[v] ?? v + "°");
    drawScatterChart(dirPlot, 130, obsWd, dirLines, times, {
      minY: 0, maxY: 360,
      yTicks: [0, 90, 180, 270, 360],
      yLabel: compassLabel,
    });
  }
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
  // ── window info ──
  windowInfo.textContent =
    `${fmtUTC(data.window_start_utc)} → ${fmtUTC(data.window_end_utc)}`;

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

  // ── ranking table ──
  const seriesById = new Map((data.time_series || []).map(series => [series.model_id, series]));
  data.models.forEach((row) => {
    const series = seriesById.get(row.model_id);
    const label = series?.comparison_only ? comparisonSeriesLabel(series) : row.model_id;
    const status = row.status === 'comparison_only' ? 'Comparison only' : row.status;
    const tr = document.createElement("tr");
    if (row.model_id === data.winner_model_id) tr.className = "winner-row";
    const isWinner = row.model_id === data.winner_model_id;
    const badgeCls = row.status === "ok" ? "badge-ok" : row.status === "excluded" ? "badge-excl" : "badge-insuf";
    const note = (row.reasons || []).join(", ");
    const runTip = row.run_time_utc ? `title="Run: ${fmtUTC(row.run_time_utc)}"` : "";
    tr.innerHTML = `
      <td class="model-cell ${isWinner ? "winner-cell" : ""}" ${runTip}>${fcEscape(label)}${isWinner ? " ★" : ""}</td>
      <td>${fmt2(row.vector_rmse_uv)}</td>
      <td>${fmt2(row.rmse_ws)}</td>
      <td>${fmt2(row.bias_ws)}</td>
      <td>${row.n_samples}</td>
      <td><span class="badge ${badgeCls}" title="${fcEscape(note)}">${fcEscape(status)}</span></td>
    `;
    rankingBody.appendChild(tr);
  });

  // ── stations list ──
  stationLayer.clearLayers();
  data.stations_used.forEach((s) => {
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
    li.addEventListener('click', () => renderStationEvidence(s.station_id));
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
  drawCharts();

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

function renderStationEvidence(stationId) {
  const series = latestStationSeries.find(s => s.station_id === stationId);
  const panel = document.getElementById('stationEvidence');
  const canvas = document.getElementById('stationTimePlot');
  if (!series || !panel || !canvas) return;
  panel.style.display = '';
  document.getElementById('stationEvidenceTitle').textContent = `Station evidence · ${stationId}`;
  const times = series.points.map(p => p.time_utc);
  const lines = [...selectedModels].map(id => ({
    vals: series.points.map(p => p[id] != null ? p[id] * 1.94384 : null),
    color: getModelColor(id),
    markers: latestSeries.some(model => model.model_id === id && model.comparison_only),
  }));
  const values = [...series.points.map(p => p.obs_ws_ms).filter(v => v != null), ...lines.flatMap(l => l.vals).filter(v => v != null)].map(v => v * (v > 30 ? 1 : 1));
  const max = Math.max(10, ...(values.length ? values : [10]));
  const bound = Math.ceil(max / 5) * 5;
  drawLineChart(canvas, 280, series.points.map(p => p.obs_ws_ms != null ? p.obs_ws_ms * 1.94384 : null), lines, times, { minY: 0, maxY: bound, yTicks: Array.from({length: bound / 5 + 1}, (_,i) => i * 5), yLabel: v => `${v}` });
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ── chart hover (crosshair + tooltip) ────────────────────────────────────────
const PAD_LEFT = 42, PAD_RIGHT = 10;

function onChartMouseMove(e) {
  if (!latestSeries.length) return;
  const n = latestSeries[0].points.length;
  if (n === 0) return;

  const rect = e.currentTarget.getBoundingClientRect();
  const W    = rect.width - PAD_LEFT - PAD_RIGHT;
  if (W <= 0) return;

  const x    = e.clientX - rect.left;
  const frac = Math.max(0, Math.min(1, (x - PAD_LEFT) / W));
  const idx  = Math.round(frac * (n - 1));

  const MS_TO_KT = 1.94384;
  const wsField  = analysisMode === "pin" ? "model_ws_ms"  : "model_ws_ms_obs";
  const wdField  = analysisMode === "pin" ? "model_wd_deg" : "model_wd_deg_obs";
  const pt = latestSeries[0].points[idx];
  const t  = new Date(pt.time_utc);
  const ts = `${String(t.getUTCDate()).padStart(2,"0")}/${String(t.getUTCMonth()+1).padStart(2,"0")} ${String(t.getUTCHours()).padStart(2,"0")}:${String(t.getUTCMinutes()).padStart(2,"0")} UTC`;

  let html = `<b style="color:#94a3b8">${ts}</b>`;
  if (errorMode) {
    html += `<span style="color:#94a3b8;font-size:10px"> (model − obs)</span>`;
    for (const s of latestSeries) {
      if (!selectedModels.has(s.model_id)) continue;
      const p = s.points[idx];
      const obsWs = p.obs_ws_ms, modWs = p[wsField];
      if (obsWs == null || modWs == null) continue;
      const errWs = (modWs - obsWs) * MS_TO_KT;
      let errWd = null;
      if (p.obs_wd_deg != null && p[wdField] != null) {
        const diff = Math.abs(p.obs_wd_deg - p[wdField]) % 360;
        errWd = diff > 180 ? 360 - diff : diff;
      }
      html += `<br><span style="color:${getModelColor(s.model_id)}">${s.model_id}: ${errWs > 0 ? "+" : ""}${errWs.toFixed(1)} kt`;
      if (errWd != null) html += ` &nbsp;${errWd.toFixed(0)}°`;
      html += `${analysisRunTooltip(p)}</span>`;
    }
  } else {
    if (pt.obs_ws_ms != null) {
      html += `<br><span style="color:#4ade80">Obs: ${(pt.obs_ws_ms * MS_TO_KT).toFixed(1)} kt`;
      if (pt.obs_wd_deg != null) html += ` &nbsp;${pt.obs_wd_deg.toFixed(0)}°`;
      html += `</span>`;
    }
    for (const s of latestSeries) {
      if (!selectedModels.has(s.model_id)) continue;
      const p = s.points[idx];
      const ws = p[wsField], wd = p[wdField];
      if (ws == null) continue;
      html += `<br><span style="color:${getModelColor(s.model_id)}">${s.model_id}: ${(ws * MS_TO_KT).toFixed(1)} kt`;
      if (wd != null) html += ` &nbsp;${wd.toFixed(0)}°`;
      html += `${analysisRunTooltip(p)}</span>`;
    }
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
    analysisMode = radio.value;
    drawCharts();
  });
});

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
    document.getElementById("analysisModeWrap").style.display   = isExp ? "none" : "";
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

  // ── window info ──
  windowInfo.textContent =
    `${fmtUTC(data.window_start_utc)} → ${fmtUTC(data.window_end_utc)} · ${data.n_samples} log samples`;

  // ── meta block ──
  metaBlock.innerHTML = `
    <div class="meta-row"><span class="meta-label">Winner:</span> ${data.winner_model_id ?? "—"}</div>
    <div class="meta-row">
      <span class="meta-label">Source:</span> expedition log (GPS+TWS+TWD) &nbsp;
      <span class="meta-label">Samples:</span> ${data.n_samples} @ ${intervalMin} min
    </div>
  `;

  // ── ranking table ──
  data.models.forEach((row) => {
    const tr = document.createElement("tr");
    if (row.model_id === data.winner_model_id) tr.className = "winner-row";
    const isWinner = row.model_id === data.winner_model_id;
    const badgeCls = row.status === "ok" ? "badge-ok" : row.status === "excluded" ? "badge-excl" : "badge-insuf";
    const note = (row.reasons || []).join(", ");
    tr.innerHTML = `
      <td class="model-cell ${isWinner ? "winner-cell" : ""}">${row.model_id}${isWinner ? " ★" : ""}</td>
      <td>${fmt2(row.vector_rmse_uv)}</td>
      <td>${fmt2(row.rmse_ws)}</td>
      <td>${fmt2(row.bias_ws)}</td>
      <td>${row.n_samples}</td>
      <td><span class="badge ${badgeCls}" title="${note}">${row.status}</span></td>
    `;
    rankingBody.appendChild(tr);
  });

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
  populateModelToggles(latestSeries, data.winner_model_id, {});
  drawCharts();

  // Pass winner + bias to the forecast tab and pre-load forecast + ensemble
  // (same behaviour as point validation; uses the sidebar lat/lon inputs)
  const winnerRow = (data.models || []).find(m => m.model_id === data.winner_model_id);
  if (typeof setForecastParams === 'function') {
    setForecastParams(null, null, data.winner_model_id ?? '', winnerRow?.bias_ws ?? 0, data.query_id ?? '');
  }
  if (typeof loadForecast === 'function') loadForecast();
}
