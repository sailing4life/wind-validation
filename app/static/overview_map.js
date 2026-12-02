/* One Leaflet instance serves the forecast overview and the analysis sidebar. */
globalThis.overviewMap = (() => {
  const container = map.getContainer();
  const observations = L.layerGroup();
  const stationMarkers = new Map();
  const weatherNames = {METAR_SBRJ: 'Santos Dumont', METAR_SBGL: 'Galeão'};
  const coastalArchiveStations = new Set(['RJ-4', 'SANTA-CRUZ']);
  const modelNames = {ecmwf_global: 'ECMWF IFS', gfs_global: 'GFS', icon_global: 'ICON Global'};
  const knotsPerMetrePerSecond = 1.943844;
  const wrfControls = document.getElementById('overviewWrfControls');
  const wrfToggle = document.getElementById('overviewWrfToggle');
  const wrfModel = document.getElementById('overviewWrfModel');
  const wrfTime = document.getElementById('overviewWrfTime');
  const wrfFit = document.getElementById('overviewWrfFit');
  const wrfStatus = document.getElementById('overviewWrfStatus');
  const wrfLegend = document.getElementById('overviewWrfLegend');
  const wrfNames = {wrf_rio: 'WRF 1 km', wrf_333m: 'WRF 333 m'};
  const wrfColours = [[220, 239, 233], [117, 196, 210], [85, 184, 129], [241, 163, 68], [200, 95, 94]];
  const rioReliefBounds = [[-23.02, -43.3975], [-22.8, -42.9175]];
  const rioReliefLabels = [
    [-22.915, -43.232, 'Rio de Janeiro'],
    [-22.866, -43.152, 'Baía de Guanabara'],
    [-22.908, -43.09, 'Niterói'],
    [-22.959, -43.215, 'Pão de Açúcar'],
  ];
  const wrfCache = new Map();
  let rioRelief = null;
  let rioReliefVisible = false;
  let rioReliefFailed = false;
  let wrfDisplayed = null;
  let wrfRequest = null;
  let wrfModelChosen = false;
  let wrfTimeChoice = '';
  let wrfTimes = [];
  let wrfTimeOptions = null;
  let wrfTimelineKey = null;
  let publishedTimeline = null;
  let onForecast = false;
  let currentLocation = null;
  let forecastMarker = null;
  let chosenHour = null;
  let forecast = null;
  let forecastReference = null;
  let validation = null;
  let coastal = null;
  let layoutFrame = 0;
  let radar = null;

  function showRioRelief() {
    const show = onForecast && appTime.isRio(currentLocation) && !rioReliefFailed &&
      L.latLngBounds?.(rioReliefBounds).contains(map.getBounds());
    if (!!show === rioReliefVisible) return;
    rioReliefVisible = !!show;
    if (!show) {
      if (rioRelief) map.removeLayer(rioRelief);
      return;
    }
    if (!rioRelief) {
      const base = L.imageOverlay('/static/rio-relief.webp', rioReliefBounds, {
        pane: wrfPane('overviewRioRelief', 250), interactive: false, alt: '',
        attribution: 'ESA WorldCover 2021 · Copernicus DEM GLO-30',
      });
      base.once('error', () => {
        rioReliefFailed = true;
        showRioRelief();
      });
      const labelPane = wrfPane('overviewRioReliefLabels', 430);
      const labels = rioReliefLabels.map(([lat, lon, name]) => L.marker([lat, lon], {
        pane: labelPane, interactive: false, keyboard: false,
        icon: L.divIcon({className: 'overview-relief-label', iconSize: [0, 0], iconAnchor: [0, 0],
          html: `<span aria-hidden="true">${name}</span>`}),
      }));
      rioRelief = L.layerGroup([base, ...labels]);
    }
    map.addLayer(rioRelief);
  }

  function resizeMap() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      if (container.clientWidth && container.clientHeight) map.invalidateSize({animate: false});
      showRioRelief();
      radar?.onViewChange?.();
    });
  }

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeMap).observe(container);
  map.on?.('moveend zoomend', () => {
    showRioRelief();
    radar?.onViewChange?.();
  });

  function sync() {
    const forecastTab = document.getElementById('tab-forecast');
    const home = document.getElementById('sidebarMapHome');
    const host = document.getElementById('fcOverviewMapHost');
    if (!home || !host) return;
    onForecast = forecastTab?.classList.contains('active');
    if (onForecast) {
      if (container.parentElement !== host) host.append(container);
      home.hidden = true;
      map.removeLayer(stationLayer);
      map.removeLayer(obsLayer);
      map.addLayer(observations);
      if (radar) map.addLayer(radar.layer);
    } else {
      if (container.parentElement !== home) home.prepend(container);
      home.hidden = false;
      map.removeLayer(observations);
      map.addLayer(stationLayer);
      map.addLayer(obsLayer);
      if (radar) map.removeLayer(radar.layer);
    }
    resizeMap();
    renderPoint();
    refreshWrf();
  }

  function setRadar(frame, onViewChange) {
    const key = frame?.image_url;
    if (key && radar?.key === key) return radar.done;
    if (radar) {
      map.removeLayer(radar.layer);
      radar.finish(false);
      radar = null;
    }
    if (!key || !frame.bounds) return Promise.resolve(false);
    const layer = L.imageOverlay(key, frame.bounds, {opacity: 0.62, interactive: false, zIndex: 180});
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    layer.once('load', () => finish(true));
    layer.once('error', () => finish(false));
    radar = {key, layer, done, finish, onViewChange};
    if (onForecast) map.addLayer(layer);
    return done;
  }

  function radarEchoState() {
    const image = radar?.layer.getElement?.();
    if (!onForecast || !image?.naturalWidth) return null;
    const {naturalWidth: width, naturalHeight: height} = image;
    const frame = image.getBoundingClientRect();
    const view = container.getBoundingClientRect();
    if (!frame.width || !frame.height || !view.width || !view.height) return null;

    // Sample the same projected rectangle that Leaflet draws on the map.
    const left = Math.max(0, Math.floor((view.left - frame.left) * width / frame.width));
    const top = Math.max(0, Math.floor((view.top - frame.top) * height / frame.height));
    const right = Math.min(width, Math.ceil((view.right - frame.left) * width / frame.width));
    const bottom = Math.min(height, Math.ceil((view.bottom - frame.top) * height / frame.height));
    if (left >= right || top >= bottom) return 'outside';

    if (radar.pixels === undefined) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        radar.pixels = context.getImageData(0, 0, width, height).data;
      } catch {
        radar.pixels = null;
      }
    }
    if (!radar.pixels) return null;
    for (let row = top; row < bottom; row++) {
      for (let col = left; col < right; col++) {
        if (radar.pixels[(row * width + col) * 4 + 3]) return 'echoes';
      }
    }
    return 'clear';
  }

  function wrfPane(name, zIndex) {
    const pane = map.getPane(name) || map.createPane(name);
    pane.style.zIndex = zIndex;
    pane.style.pointerEvents = 'none';
    return name;
  }

  function wrfGridImage(grid) {
    const width = grid.longitudes.length, height = grid.latitudes.length;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    const pixels = context.createImageData(width, height);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const index = row * width + col;
        const u = grid.u10[index], v = grid.v10[index];
        if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
        const colour = Math.min(4, Math.hypot(u, v) * knotsPerMetrePerSecond / 8);
        const lower = Math.floor(colour);
        const fraction = colour - lower;
        const a = wrfColours[lower], b = wrfColours[Math.min(4, lower + 1)];
        const pixel = ((height - row - 1) * width + col) * 4;
        for (let band = 0; band < 3; band++) pixels.data[pixel + band] = a[band] + fraction * (b[band] - a[band]);
        pixels.data[pixel + 3] = 255;
      }
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL();
  }

  function wrfWindArrow(u, v) {
    const bearing = Math.atan2(u, v) * 180 / Math.PI;
    const shape = Math.hypot(u, v) < 0.5
      ? '<circle cx="9" cy="9" r="2"/>'
      : '<path d="M9 15V3m-4 4 4-4 4 4"/>';
    return L.divIcon({
      className: 'overview-wrf-arrow', iconSize: [18, 18], iconAnchor: [9, 9],
      html: `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" style="transform:rotate(${bearing}deg)" fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="#fff" stroke-width="3.3" opacity=".8">${shape}</g><g stroke="#183451" stroke-width="1.45">${shape}</g></svg>`,
    });
  }

  function wrfBounds({latitudes, longitudes}) {
    return [[latitudes[0], longitudes[0]], [latitudes.at(-1), longitudes.at(-1)]];
  }

  function drawWrfGrid(grid) {
    const {latitudes, longitudes, u10, v10} = grid;
    const width = longitudes?.length, height = latitudes?.length;
    if (!(width > 1 && height > 1) || u10?.length !== width * height || v10?.length !== u10.length) {
      throw new Error('Empty WRF grid.');
    }
    const layers = [L.imageOverlay(
      wrfGridImage(grid), wrfBounds(grid),
      {pane: wrfPane('overviewWrfShading', 390), opacity: 0.44, interactive: false},
    )];
    const arrowPane = wrfPane('overviewWrfArrows', 420);
    const rowStep = Math.ceil(height / 10), colStep = Math.ceil(width / 12);
    for (let row = Math.floor(rowStep / 2); row < height; row += rowStep) {
      for (let col = Math.floor(colStep / 2); col < width; col += colStep) {
        const index = row * width + col;
        if (!Number.isFinite(u10[index]) || !Number.isFinite(v10[index])) continue;
        layers.push(L.marker([latitudes[row], longitudes[col]], {
          pane: arrowPane, icon: wrfWindArrow(u10[index], v10[index]),
          interactive: false, keyboard: false,
        }));
      }
    }
    return L.layerGroup(layers);
  }

  function renderWrfTimeChoices(relabel = false) {
    if (!wrfTime) return;
    if (relabel || wrfTimeOptions !== wrfTimes) {
      const option = (value, label) => {
        const element = document.createElement('option');
        element.value = value;
        element.textContent = label;
        return element;
      };
      wrfTime.replaceChildren(option('', 'Follow map time'), ...wrfTimes.map(time => option(time, appTime.format(time))));
      wrfTimeOptions = wrfTimes;
    }
    wrfTime.value = wrfTimeChoice;
    wrfTime.disabled = !wrfToggle.checked || !wrfTimes.length;
  }

  function wrfActive() {
    return !!(onForecast && wrfToggle?.checked && pointCoordinates(currentLocation) && appTime.isRio(currentLocation));
  }

  function utcTime(value) {
    const time = appTime.parse(value);
    return Number.isFinite(time.getTime()) ? time.toISOString() : null;
  }

  function updateWrfTimes(values) {
    const next = [...new Set(values.map(utcTime).filter(Boolean))].sort();
    if (next.length !== wrfTimes.length || next.some((time, index) => time !== wrfTimes[index])) wrfTimes = next;
  }

  function timeline() {
    return wrfActive() ? [...wrfTimes] : [];
  }

  function publishTimeline() {
    if (typeof CustomEvent !== 'function') return;
    const active = wrfActive();
    const detail = {
      times: timeline(),
      source: active && wrfTimeChoice ? 'explicit' : 'follow',
      requestedTime: active ? utcTime(wrfTimeChoice || chosenHour || pointForecast()?.hour.time_utc) : null,
      resolvedTime: active ? utcTime(wrfDisplayed?.grid.time_utc) : null,
    };
    const key = JSON.stringify(detail);
    if (publishedTimeline === key) return;
    publishedTimeline = key;
    document.dispatchEvent(new CustomEvent('overview-map-timeline-change', {detail}));
  }

  function showWrfStatus(grid) {
    if (!wrfStatus) return;
    const name = wrfNames[grid.model_id];
    wrfStatus.textContent = `${name} · ${appTime.format(grid.time_utc)} · ${appTime.label()} · run ${appTime.format(grid.run_time_utc)}`;
    wrfStatus.title = `Model run ${new Date(grid.run_time_utc).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }

  function clearWrfGrid() {
    if (wrfRequest) wrfRequest.controller.abort();
    wrfRequest = null;
    if (wrfDisplayed) map.removeLayer(wrfDisplayed.layer);
    wrfDisplayed = null;
    if (wrfLegend) wrfLegend.hidden = true;
    if (wrfFit) wrfFit.disabled = true;
    if (wrfStatus) {
      wrfStatus.textContent = '';
      wrfStatus.title = '';
    }
  }

  function showWrfGrid(key, grid) {
    const layer = drawWrfGrid(grid);
    updateWrfTimes(grid.valid_times_utc?.length ? grid.valid_times_utc : [grid.time_utc]);
    renderWrfTimeChoices();
    showWrfStatus(grid);
    wrfDisplayed = {key, grid, layer};
    map.addLayer(layer);
    if (wrfLegend) wrfLegend.hidden = false;
    if (wrfFit) wrfFit.disabled = false;
    publishTimeline();
  }

  async function refreshWrf() {
    if (!wrfControls || !wrfToggle) return;
    const pos = pointCoordinates(currentLocation);
    const rio = pos && appTime.isRio(currentLocation);
    wrfControls.hidden = !rio;
    if (!wrfActive()) {
      clearWrfGrid();
      if (wrfTime) wrfTime.disabled = true;
      publishTimeline();
      return;
    }
    const nativeModels = forecast?.models?.filter(model => wrfNames[model.model_id] && model.native_grib_id) || [];
    const preferred = nativeModels.find(model => model.model_id === 'wrf_rio') || nativeModels[0];
    if (wrfModel && !wrfModelChosen && preferred && wrfModel.value !== preferred.model_id) {
      wrfModel.value = preferred.model_id;
      wrfTimeChoice = '';
      wrfTimes = [];
    }
    const model = wrfModel?.value || preferred?.model_id || 'wrf_rio';
    const nativeModel = nativeModels.find(series => series.model_id === model);
    const run = nativeModel?.native_grib_id;
    const timelineKey = `${model}:${run || ''}`;
    if (wrfTimelineKey !== timelineKey) {
      wrfTimelineKey = timelineKey;
      updateWrfTimes(nativeModel?.hours?.map(hour => hour.time_utc) || []);
      if (!wrfTimes.includes(wrfTimeChoice)) wrfTimeChoice = '';
      renderPoint();
    }
    renderWrfTimeChoices();
    const requested = wrfTimeChoice || chosenHour || pointForecast()?.hour.time_utc;
    const params = new URLSearchParams({lat: pos[0], lon: pos[1], model_id: model});
    if (run) params.set('run_id', run);
    const time = appTime.parse(requested);
    if (Number.isFinite(time.getTime())) params.set('time_utc', time.toISOString());
    const key = params.toString();
    if (wrfRequest?.key === key || wrfDisplayed?.key === key) {
      publishTimeline();
      return;
    }
    clearWrfGrid();
    const cached = wrfCache.get(key);
    if (cached && (run || Date.now() - cached.checkedAt < 60_000)) {
      showWrfGrid(key, cached.grid);
      return;
    }
    const request = {key, controller: new AbortController()};
    wrfRequest = request;
    if (wrfStatus) wrfStatus.textContent = 'Loading WRF wind…';
    publishTimeline();
    try {
      const response = await fetch(`/api/wrf/wind-grid?${key}`, {signal: request.controller.signal});
      if (wrfRequest !== request) return;
      if (response.status === 404) {
        if (wrfModel && !wrfModelChosen && !nativeModels.length && model === 'wrf_rio') {
          wrfModel.value = 'wrf_333m';
          wrfRequest = null;
          refreshWrf();
          return;
        }
        if (wrfStatus) wrfStatus.textContent = `No archived ${wrfNames[model]} wind for this time and area.`;
        return;
      }
      if (!response.ok) throw new Error('WRF request failed.');
      const grid = await response.json();
      if (wrfRequest !== request) return;
      showWrfGrid(key, grid);
      wrfCache.set(key, {grid, checkedAt: Date.now()});
      if (wrfCache.size > 6) wrfCache.delete(wrfCache.keys().next().value);
    } catch (error) {
      if (wrfRequest === request && wrfStatus) wrfStatus.textContent = 'WRF wind layer is temporarily unavailable.';
    } finally {
      if (wrfRequest === request) wrfRequest = null;
    }
  }

  wrfToggle?.addEventListener('change', () => {
    renderPoint();
    return refreshWrf();
  });
  wrfModel?.addEventListener('change', () => {
    wrfModelChosen = true;
    wrfTimeChoice = '';
    wrfTimes = [];
    wrfTimelineKey = null;
    renderPoint();
    refreshWrf();
  });
  wrfTime?.addEventListener('change', () => {
    wrfTimeChoice = wrfTime.value;
    renderPoint();
    refreshWrf();
  });
  wrfFit?.addEventListener('click', () => {
    if (wrfDisplayed) map.fitBounds(wrfBounds(wrfDisplayed.grid), {padding: [16, 16], maxZoom: 13});
  });

  function pointCoordinates(item) {
    return Number.isFinite(item?.lat) && Number.isFinite(item?.lon) ? [item.lat, item.lon] : null;
  }

  function windSpeed(ms) {
    return Number.isFinite(ms) ? ms * knotsPerMetrePerSecond : null;
  }

  function degrees(value) {
    return Math.round((value % 360 + 360) % 360) % 360;
  }

  function windText(speed, direction, gust) {
    return [
      Number.isFinite(speed) ? `${speed.toFixed(1)} kt` : '',
      Number.isFinite(direction) ? `from ${degrees(direction)}°` : '',
      Number.isFinite(gust) ? `gust ${gust.toFixed(1)} kt` : '',
    ].filter(Boolean).join(' · ');
  }

  function stationWindReading(point, maxAge) {
    const text = [
      windText(windSpeed(point?.ws_ms), point?.wd_deg, windSpeed(point?.gust_ms)),
      point?.direction_variable ? 'Variable direction' : '',
    ].filter(Boolean).join(' · ');
    return text && point?.time_utc ? {
      name: 'Wind', time: point.time_utc, values: [text], stale: Date.now() - Date.parse(point.time_utc) > maxAge * 60_000,
    } : null;
  }

  function icon(kind, label, direction, status = '') {
    const badge = document.createElement('div');
    badge.className = `overview-map-badge overview-map-badge--${kind}${status ? ` is-${status}` : ''}`;
    const glyph = document.createElement('span');
    glyph.className = 'overview-map-glyph';
    glyph.textContent = Number.isFinite(direction) ? '↑' : {forecast: '◆', coastal: '●', airport: '▲', station: '●'}[kind];
    if (Number.isFinite(direction)) glyph.style.transform = `rotate(${degrees(direction + 180)}deg)`;
    badge.append(glyph);
    if (label) {
      const value = document.createElement('span');
      value.className = 'overview-map-value';
      value.textContent = label;
      badge.append(value);
    }
    return L.divIcon({className: 'overview-map-icon', html: badge, iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -14]});
  }

  function popup(title, detail = '') {
    const body = document.createElement('div');
    body.className = 'overview-map-popup';
    const heading = document.createElement('strong');
    heading.textContent = title;
    body.append(heading);
    if (detail) appendLine(body, detail, 'small');
    return body;
  }

  function appendLine(body, value, element = 'p') {
    const line = document.createElement(element);
    line.textContent = value;
    body.append(line);
  }

  function addProvider(body, sourceUrl, label = 'Station source ↗') {
    if (!sourceUrl?.startsWith('https://')) return;
    const source = document.createElement('a');
    source.href = sourceUrl;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.textContent = label;
    body.append(source);
  }

  function addObservationMarker(id, coords, markerIcon, name, body) {
    const marker = L.marker(coords, {icon: markerIcon, title: name, keyboard: true})
      .bindPopup(body, {maxWidth: 240})
      .addTo(observations);
    stationMarkers.set(id, marker);
  }

  function isObservedWind(point) {
    return Number.isFinite(Date.parse(point.time_utc))
      && (Number.isFinite(point.obs_ws_ms) || Number.isFinite(point.obs_wd_deg));
  }

  function hasStationWind(points) {
    return points.some(({time_utc, model_wd_deg, ...values}) => Number.isFinite(Date.parse(time_utc))
      && (Object.values(values).some(Number.isFinite) || Object.values(model_wd_deg || {}).some(Number.isFinite)));
  }

  function canOpenWindHistory(row) {
    return !row.sourceOnly && (row.windHistory.length > 0 || row.stationSeries.length > 0);
  }

  function openWindHistory(row) {
    const points = [...row.windHistory].sort((a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc));
    openForecastStation(row.id, {
      name: row.name, points, series: row.stationSeries, archive: coastalArchiveStations.has(row.id),
    });
  }

  function observationRows(evidence) {
    const newest = new Map();
    const history = new Map();
    const series = new Map();
    const stations = new Map((evidence?.stations_used || []).map(station => [station.station_id, station]));
    const marineStations = new Map((coastal?.buoys || []).map(station => [station.id, station]));
    const addWindPoint = (id, point) => {
      if (!isObservedWind(point)) return;
      if (!history.has(id)) history.set(id, new Map());
      history.get(id).set(Date.parse(point.time_utc), point);
    };
    for (const station of [...(evidence?.station_series || []), ...(coastal?.station_series || [])]) {
      if (!series.has(station.station_id) && hasStationWind(station.points || [])) {
        series.set(station.station_id, station.points);
      }
    }
    for (const point of [...(evidence?.observation_points || []), ...(coastal?.observation_points || [])]) {
      const prior = newest.get(point.station_id);
      if (!prior || Date.parse(point.time_utc) >= Date.parse(prior.time_utc)) newest.set(point.station_id, point);
      addWindPoint(point.station_id, {time_utc: point.time_utc, obs_ws_ms: point.ws_ms, obs_wd_deg: point.wd_deg});
    }
    for (const [id, points] of Object.entries(coastal?.observation_history || {})) {
      for (const point of points) addWindPoint(id, point);
    }
    const ids = [...new Set([...newest.keys(), ...stations.keys(), ...history.keys()])].filter(id => !marineStations.has(id));
    const rows = ids.map(id => {
      const point = newest.get(id);
      const station = stations.get(id);
      const stationType = point?.station_type || station?.station_type;
      const airport = stationType === 'airport' || !!weatherNames[id];
      const marine = stationType === 'coastal_buoy' || stationType === 'coastal_station';
      const reading = stationWindReading(point, airport ? coastal?.fresh_for_minutes || 90 : marine ? 120 : 180);
      return {
        id, name: station?.name || weatherNames[id] || id,
        kind: airport ? 'airport' : marine ? 'coastal' : 'station',
        coords: pointCoordinates(point) || pointCoordinates(station),
        detail: airport ? 'Airport wind station' : marine ? 'Coastal wind station' : 'Wind observation',
        provider: point?.source || station?.source,
        windHistory: [...(history.get(id)?.values() || [])], stationSeries: series.get(id) || [],
        sensorTypes: ['wind'], speed: windSpeed(point?.ws_ms), direction: point?.wd_deg,
        readings: reading ? [reading] : [],
      };
    });

    for (const [id, station] of marineStations) {
      for (const point of station.wind_history || []) addWindPoint(id, point);
      const latestWind = {
        time_utc: station.wind_time_utc,
        obs_ws_ms: Number.isFinite(station.wind_speed_kt) ? station.wind_speed_kt / knotsPerMetrePerSecond : null,
        obs_wd_deg: station.wind_direction_deg,
      };
      if (!history.get(id)?.has(Date.parse(latestWind.time_utc))) addWindPoint(id, latestWind);
      const point = newest.get(id);
      const validationWind = stationWindReading(point, 120);
      const coastalReadings = rioBuoyReadings(station);
      const coastalWind = coastalReadings.find(reading => reading.name === 'Wind');
      const useValidationWind = validationWind && (!coastalWind || Date.parse(validationWind.time) > Date.parse(coastalWind.time));
      const readings = useValidationWind
        ? [validationWind, ...coastalReadings.filter(reading => reading.name !== 'Wind')] : coastalReadings;
      const windHistory = [...(history.get(id)?.values() || [])];
      rows.push({
        id, name: station.name, kind: 'coastal', coords: pointCoordinates(station),
        detail: station.exposure || 'Coastal station', provider: station.source, sourceUrl: station.source_url,
        archiveUrl: station.archive_url, archiveLabel: station.archive_label,
        sensorTypes: station.observes || [], knownSensors: true, readings,
        sourceOnly: station.status === 'source_link' && !readings.length && !windHistory.length,
        windHistory, stationSeries: series.get(id) || [],
        speed: useValidationWind ? windSpeed(point.ws_ms) : station.wind_speed_kt,
        direction: useValidationWind ? point.wd_deg : station.wind_direction_deg, waveHeight: station.wave_height_m,
      });
    }
    return rows;
  }

  function readingAge(reading) {
    return `${appTime.format(reading.time)} · ${fcAge(reading.time)}${reading.stale ? ' · stale' : ''}`;
  }

  function renderObservations() {
    const openId = [...stationMarkers].find(([, marker]) => marker.isPopupOpen())?.[0];
    observations.clearLayers();
    stationMarkers.clear();
    if (!currentLocation) return;
    for (const row of observationRows(validation)) {
      if (!row.coords) continue;
      const body = popup(row.name, row.detail);
      for (const reading of row.readings) {
        appendLine(body, `${reading.name} · ${reading.values.join(' · ')}`);
        appendLine(body, readingAge(reading), 'small');
      }
      if (!row.readings.length) appendLine(body, row.sourceOnly ? 'Check the provider for readings.' : 'No report in the loaded window.', 'small');
      if (row.provider) appendLine(body, row.provider, 'small');
      addProvider(body, row.sourceUrl);
      if (canOpenWindHistory(row)) {
        const history = cardText('button', 'overview-map-history', 'Wind history ↗');
        history.type = 'button';
        history.addEventListener('click', () => openWindHistory(row));
        body.append(history);
      }
      const wind = row.readings.find(reading => reading.name === 'Wind');
      const waves = row.readings.find(reading => reading.name === 'Waves');
      const value = wind && Number.isFinite(row.speed) ? `${row.speed.toFixed(1)} kt`
        : waves && Number.isFinite(row.waveHeight) ? `${row.waveHeight.toFixed(2)} m` : '';
      const status = (wind || waves)?.stale ? 'stale' : row.readings.length ? '' : 'unavailable';
      addObservationMarker(row.id, row.coords,
        icon(row.kind, value, wind ? row.direction : null, status), row.name, body);
    }
    if (onForecast && openId) stationMarkers.get(openId)?.openPopup();
  }

  function cardText(tag, className, value) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  }

  function observationCard(row) {
    const card = document.createElement('div');
    card.className = 'overview-observation-card';
    const hasHistory = canOpenWindHistory(row);
    const body = document.createElement(hasHistory || row.coords ? 'button' : 'div');
    body.className = 'overview-observation-body';
    if (hasHistory) {
      body.type = 'button';
      body.title = `Open wind history for ${row.name}`;
      body.addEventListener('click', () => openWindHistory(row));
    } else if (row.coords) {
      body.type = 'button';
      body.title = `Show ${row.name} on map`;
      body.addEventListener('click', () => focusStation(row.id));
    }
    body.append(cardText('span', 'overview-observation-title', row.name));
    if (row.detail) body.append(cardText('small', 'overview-observation-detail', row.detail));

    for (const [index, reading] of row.readings.entries()) {
      const measure = document.createElement('span');
      measure.className = `overview-observation-reading${index === 0 ? ' is-primary' : ''}`;
      const [main, ...details] = reading.values.join(' · ').split(' · ');
      const time = cardText('time', reading.stale ? 'is-stale' : '', readingAge(reading));
      time.dateTime = reading.time;
      measure.append(cardText('span', 'overview-observation-label', reading.name),
        cardText('strong', 'overview-observation-value', main));
      if (details.length) measure.append(cardText('small', '', details.join(' · ')));
      measure.append(time);
      body.append(measure);
    }

    if (row.sourceOnly && !row.readings.length) {
      body.append(cardText('small', 'overview-observation-missing', 'Source link only'));
    } else {
      for (const [kind, name] of [['wind', 'Wind'], ['waves', 'Waves'], ['swell', 'Swell']]) {
        if (row.sensorTypes.includes(kind) && !row.readings.some(reading => reading.name === name)) {
          body.append(cardText('small', 'overview-observation-missing', `No ${kind} report`));
        }
      }
      if (row.knownSensors && row.sensorTypes.length) {
        if (!row.sensorTypes.includes('wind') && !row.readings.some(reading => reading.name === 'Wind')) {
          body.append(cardText('small', 'overview-observation-detail', 'No wind sensor'));
        }
        if (!row.sensorTypes.some(kind => kind === 'waves' || kind === 'swell')
          && !row.readings.some(reading => reading.name !== 'Wind')) {
          body.append(cardText('small', 'overview-observation-detail', 'No wave sensor'));
        }
      }
      if (!row.sensorTypes.length && !row.readings.length) {
        body.append(cardText('small', 'overview-observation-missing', 'No recent report'));
      }
    }
    if (hasHistory) body.append(cardText('span', 'overview-observation-history', 'Wind history ↗'));
    card.append(body);
    const links = document.createElement('span');
    links.className = 'overview-observation-links';
    addProvider(links, row.sourceUrl, 'Source ↗');
    addProvider(links, row.archiveUrl, row.archiveLabel || 'Archive ↗');
    if (hasHistory && row.coords) {
      const showMap = cardText('button', 'overview-station-map', 'Map ↗');
      showMap.type = 'button';
      showMap.setAttribute('aria-label', `Show ${row.name} on map`);
      showMap.addEventListener('click', () => focusStation(row.id));
      links.append(showMap);
    }
    if (links.children.length) card.append(links);
    return card;
  }

  function renderCards(evidence) {
    if (!rioPointSelected()) return false;
    const host = document.getElementById('fcNowStations');
    if (!host) return false;
    host.replaceChildren();
    const latest = row => Math.max(0, ...row.readings.map(reading => Date.parse(reading.time) || 0));
    const rows = observationRows(evidence).sort((a, b) => latest(b) - latest(a));
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'fc-empty';
      empty.textContent = coastal ? 'No station reports available in this area.' : 'Station reports have not loaded.';
      host.append(empty);
      return true;
    }
    const cards = document.createElement('div');
    cards.className = 'overview-observation-cards';
    for (const row of rows) cards.append(observationCard(row));
    host.append(cards);
    if (rows.some(row => row.kind === 'airport' || row.kind === 'coastal')) {
      const note = document.createElement('p');
      note.className = 'overview-observation-note';
      note.textContent = 'Calibration uses nearby wind measurements, including airport and coastal stations, when matching archived forecasts are available.';
      host.append(note);
    }
    return true;
  }

  function pointForecast(time = chosenHour, fallbackModelId) {
    const models = forecast?.models || [];
    const blend = forecast?.blend?.hours?.length ? forecast.blend : null;
    let model = forecastReference || blend || models.find(model => model.model_id === forecast.winner_model_id) || models[0];
    const hours = model?.hours || [];
    const selected = appTime.parse(time).getTime();
    const firstFuture = hours.find(hour => Date.parse(hour.time_utc) >= Date.now());
    const current = firstFuture || hours.findLast(hour => Date.now() - Date.parse(hour.time_utc) <= 3_600_000);
    let hour = time ? hours.find(hour => appTime.parse(hour.time_utc).getTime() === selected) : current;
    if (!hour && time && fallbackModelId) {
      model = models.find(series => series.model_id === fallbackModelId);
      hour = model?.hours?.find(item => appTime.parse(item.time_utc).getTime() === selected);
    }
    if (!hour) return null;
    const adjusted = model === blend || model === forecastReference;
    return {
      hour, name: model === blend ? 'Calibrated blend' : wrfNames[model.model_id] || modelNames[model.model_id] || model.model_id,
      speed: windSpeed(adjusted ? hour.corrected_ws_ms ?? hour.ws_ms : hour.ws_ms),
      direction: adjusted ? hour.corrected_wd_deg ?? hour.wd_deg : hour.wd_deg,
      gust: windSpeed(adjusted ? hour.corrected_gust_ms ?? hour.gust_ms : hour.gust_ms),
    };
  }

  function renderPoint() {
    const coords = pointCoordinates(currentLocation);
    if (!coords) {
      if (forecastMarker) map.removeLayer(forecastMarker);
      forecastMarker = null;
      return;
    }
    const active = wrfActive();
    const time = (active && wrfTimeChoice) || chosenHour;
    const next = pointForecast(time, active ? wrfModel?.value : undefined);
    const body = popup('Forecast at pin', currentLocation.name || `${coords[0].toFixed(4)}, ${coords[1].toFixed(4)}`);
    if (next) {
      appendLine(body, windText(next.speed, next.direction, next.gust));
      appendLine(body, `${next.name} · ${appTime.format(next.hour.time_utc)}`, 'small');
    } else {
      appendLine(body, time ? `No values at ${appTime.format(time)}.` : 'Load a forecast to show wind at this point.', 'small');
    }
    const markerIcon = icon('forecast', next?.speed == null ? '' : `${next.speed.toFixed(1)} kt`, next?.direction);
    if (forecastMarker) {
      forecastMarker.setLatLng(coords).setIcon(markerIcon).setPopupContent(body);
      return;
    }
    forecastMarker = L.marker(coords, {icon: markerIcon, title: 'Forecast at pin', zIndexOffset: 500})
      .bindPopup(body, {maxWidth: 240}).addTo(map);
  }

  function setLocation(location) {
    const previous = currentLocation;
    currentLocation = location;
    const samePoint = (previous?.lat === location?.lat && previous?.lon === location?.lon && !!previous === !!location);
    if (!samePoint) {
      coastal = null;
      validation = null;
      forecast = null;
      forecastReference = null;
      chosenHour = null;
      wrfCache.clear();
      wrfModelChosen = false;
      wrfTimeChoice = '';
      wrfTimes = [];
      wrfTimelineKey = null;
      if (wrfModel) wrfModel.value = 'wrf_rio';
      forecastMarker?.closePopup();
      const coords = pointCoordinates(location);
      if (coords && appTime.isRio(location)) map.setView(coords, 12, {animate: false});
      else if (coords && !map.getBounds().contains(coords)) map.panTo(coords, {animate: false});
    }
    renderObservations();
    renderPoint();
    showRioRelief();
    refreshWrf();
  }

  function renderForecast(data, evidence) {
    forecast = data;
    forecastReference = null;
    if (!data) chosenHour = null;
    validation = evidence || data;
    renderObservations();
    renderPoint();
    refreshWrf();
  }

  function renderCoastal(data) {
    coastal = data;
    renderObservations();
  }

  function renderValidation(data) {
    validation = data;
    renderObservations();
  }

  function focusStation(id) {
    const marker = stationMarkers.get(id);
    if (!onForecast || !marker) return false;
    map.panTo(marker.getLatLng());
    marker.openPopup();
    container.scrollIntoView({block: 'nearest'});
    return true;
  }

  function setForecastHour(time, selectedByUser = false) {
    if (chosenHour !== (time || null) || selectedByUser) wrfTimeChoice = '';
    chosenHour = time || null;
    renderPoint();
    refreshWrf();
  }

  function setForecastReference(model) {
    if (model === forecastReference) return;
    forecastReference = model;
    renderPoint();
  }

  appTime.onChange(() => {
    renderPoint();
    renderObservations();
    renderWrfTimeChoices(true);
    if (wrfDisplayed) showWrfStatus(wrfDisplayed.grid);
  });
  return {sync, setLocation, renderForecast, renderCoastal, renderValidation, focusStation, setForecastHour, setForecastReference, setRadar, radarEchoState, renderCards, timeline};
})();

globalThis.renderOverviewObservations = globalThis.overviewMap.renderCards;
