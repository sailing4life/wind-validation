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
  const wrfRun = document.getElementById('overviewWrfRun');
  const wrfRunLabel = document.getElementById('overviewWrfRunLabel');
  const wrfField = document.getElementById('overviewWrfField');
  const gribImport = document.getElementById('overviewGribImport');
  const gribFile = document.getElementById('overviewGribFile');
  const wrfTime = document.getElementById('overviewWrfTime');
  const wrfFit = document.getElementById('overviewWrfFit');
  const wrfStatus = document.getElementById('overviewWrfStatus');
  const wrfLegend = document.getElementById('overviewWrfLegend');
  const mapHint = document.getElementById('overviewMapHint');
  const gribModelNames = {
    wrf_rio: 'WRF 1 km', wrf_333m: 'WRF 333 m', wrf_3km: 'WRF 3 km', wrf_9km: 'WRF 9 km',
    fuxicfd_baai_150m: 'FuXi-CFD Bay 150 m', fuxicfd_baan_30m: 'FuXi-CFD Course 30 m',
  };
  const wrfColours = [[220, 239, 233], [117, 196, 210], [85, 184, 129], [241, 163, 68], [200, 95, 94]];
  const cloudColours = [[211, 228, 238], [177, 196, 219], [135, 155, 194], [95, 110, 166], [60, 67, 117]];
  const tempColours = [[65, 98, 176], [106, 192, 220], [236, 234, 162], [238, 158, 66], [176, 51, 61]];
  const gribFields = {
    wind: ['Wind · 10 m', 'kt', [0, 8, 16, 24, 32], wrfColours],
    rain: ['Precipitation rate', 'mm/h', [0, 0.5, 2, 8, 25], [[240, 248, 255], [101, 193, 223], [49, 118, 185], [123, 66, 162], [189, 39, 93]]],
    cloud: ['Total cloud', '%', [0, 25, 50, 75, 100], cloudColours],
    low_cloud: ['Low cloud', '%', [0, 25, 50, 75, 100], cloudColours],
    temp_2m: ['Temperature · 2 m', '°C', [8, 16, 24, 32, 40], tempColours],
    rh_2m: ['Relative humidity · 2 m', '%', [0, 25, 50, 75, 100], cloudColours],
    temp_925: ['Temperature · 925 hPa', '°C', [0, 8, 16, 24, 32], tempColours],
    rh_925: ['Relative humidity · 925 hPa', '%', [0, 25, 50, 75, 100], cloudColours],
    wind_925: ['Wind · 925 hPa', 'kt', [0, 10, 20, 30, 40], wrfColours],
    mslp: ['Sea-level pressure', 'hPa', [990, 1000, 1010, 1020, 1030], tempColours],
    gust: ['Wind gusts', 'kt', [0, 10, 20, 30, 40], wrfColours],
    solar_flux: ['Surface solar radiation', 'W/m²', [0, 250, 500, 750, 1000], tempColours],
    current: ['Surface current', 'kt', [0, 0.1, 0.25, 0.5, 1], wrfColours],
  };
  const gribUploads = new Map();
  const gribCatalogs = new Map();
  let gribRuns = [];
  let gribRunsKey = '';
  let runRequest = null;
  let catalogRequest = null;
  let gribSource = '';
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
  let gribPointPopup = null;
  let gribPointRequest = null;
  let fitNextGrid = false;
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
    const layer = L.imageOverlay(key, frame.bounds, {
      pane: wrfPane('overviewRadar', 410), opacity: 0.62, interactive: false,
    });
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

  function wrfPane(name, zIndex, target = map) {
    const pane = target.getPane(name) || target.createPane(name);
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
    const [,,, colours] = gribFields[grid.layer || 'wind'];
    const ticks = gribFields[grid.layer || 'wind'][2];
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const index = row * width + col;
        const u = grid.u10?.[index], v = grid.v10?.[index];
        const value = grid.values ? grid.values[index] : (u == null || v == null ? null : Math.hypot(u, v) * knotsPerMetrePerSecond);
        if (!Number.isFinite(value) || (grid.layer === 'rain' && value === 0)) continue;
        const upper = ticks.findIndex(tick => tick > value);
        const high = upper < 0 ? ticks.length - 1 : Math.max(1, upper);
        const low = high - 1;
        const fraction = Math.max(0, Math.min(1, (value - ticks[low]) / (ticks[high] - ticks[low])));
        const a = colours[low], b = colours[high];
        const pixel = ((height - row - 1) * width + col) * 4;
        for (let band = 0; band < 3; band++) pixels.data[pixel + band] = a[band] + fraction * (b[band] - a[band]);
        pixels.data[pixel + 3] = 255;
      }
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL();
  }

  function wrfWindArrow(u, v, calm = 0.5) {
    const bearing = Math.atan2(u, v) * 180 / Math.PI;
    const shape = Math.hypot(u, v) < calm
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

  function gridArrows(grid, pane, rowStep, colStep, view) {
    const {latitudes, longitudes, u10, v10} = grid;
    const layers = [];
    const calm = grid.layer === 'current' ? 0.025 : 0.5;
    for (let row = Math.floor(rowStep / 2); row < latitudes.length; row += rowStep) {
      for (let col = Math.floor(colStep / 2); col < longitudes.length; col += colStep) {
        const index = row * longitudes.length + col;
        if (!Number.isFinite(u10[index]) || !Number.isFinite(v10[index])) continue;
        const position = [latitudes[row], longitudes[col]];
        if (view && !view.contains(position)) continue;
        layers.push(L.marker(position, {
          pane, icon: wrfWindArrow(u10[index], v10[index], calm), interactive: false, keyboard: false,
        }));
      }
    }
    return layers;
  }

  function drawCurrentGrid(grid, target, shading, pane) {
    const vectors = L.layerGroup([]);
    const layer = L.layerGroup([shading, vectors]);
    const {latitudes, longitudes} = grid;

    function redraw() {
      const start = target.project([latitudes[0], longitudes[0]]);
      const end = target.project([latitudes.at(-1), longitudes.at(-1)]);
      // Keep about 30 screen pixels between arrows, down to one arrow per native grid point.
      const rowStep = Math.max(1, Math.ceil(30 * (latitudes.length - 1) / Math.abs(end.y - start.y)));
      const colStep = Math.max(1, Math.ceil(30 * (longitudes.length - 1) / Math.abs(end.x - start.x)));
      const visible = target.getBounds().pad(0.06);
      vectors.clearLayers();
      for (const arrow of gridArrows(grid, pane, rowStep, colStep, visible)) vectors.addLayer(arrow);
    }

    layer.on('add', () => {
      target.on('moveend', redraw);
      redraw();
    });
    layer.on('remove', () => target.off('moveend', redraw));
    return layer;
  }

  function drawWrfGrid(grid, target = map) {
    const {latitudes, longitudes, u10, v10} = grid;
    const width = longitudes?.length, height = latitudes?.length;
    const cells = width * height;
    if (!(width > 1 && height > 1) || (grid.values ? grid.values.length !== cells : u10?.length !== cells || v10?.length !== cells)) {
      throw new Error('Empty GRIB grid.');
    }
    const shading = L.imageOverlay(
      wrfGridImage(grid), wrfBounds(grid),
      {pane: wrfPane('overviewWrfShading', 390, target), opacity: grid.values || grid.layer === 'current' ? 0.60 : 0.44, interactive: false},
    );
    if (grid.values) return L.layerGroup([shading]);
    const arrowPane = wrfPane('overviewWrfArrows', 420, target);
    if (grid.layer === 'current') return drawCurrentGrid(grid, target, shading, arrowPane);
    return L.layerGroup([shading, ...gridArrows(grid, arrowPane, Math.ceil(height / 10), Math.ceil(width / 12))]);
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
    return !!(onForecast && wrfToggle?.checked && pointCoordinates(currentLocation) &&
      (appTime.isRio(currentLocation) || gribUploads.has(wrfModel?.value)));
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
    const name = gribModelNames[grid.model_id] || gribUploads.get(wrfModel?.value) || 'GRIB';
    const interval = grid.interval_start_utc ? ` · mean since ${appTime.format(grid.interval_start_utc)}` : '';
    const reading = diagnosticPinReading(grid);
    wrfStatus.textContent = `${name} · ${appTime.format(grid.time_utc)} · ${appTime.label()} · run ${appTime.format(grid.run_time_utc)}${interval}${reading}`;
    wrfStatus.title = `Model run ${new Date(grid.run_time_utc).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }

  function diagnosticPinReading(grid) {
    if (!grid.values && grid.layer !== 'current' && grid.layer !== 'wind_925') return '';
    const [lat, lon] = pointCoordinates(currentLocation);
    const nearest = (axis, coordinate) => axis.reduce((i, value, j) => (
      Math.abs(value - coordinate) < Math.abs(axis[i] - coordinate) ? j : i
    ), 0);
    const index = nearest(grid.latitudes, lat) * grid.longitudes.length + nearest(grid.longitudes, lon);
    const reading = gribReading(grid, index);
    return reading ? ' · Pin ' + reading : ' · No data at pin';
  }

  function gribReading(grid, index) {
    if (grid.values) {
      const value = grid.values[index];
      return Number.isFinite(value) ? value.toFixed(1) + ' ' + gribFields[grid.layer][1] : null;
    }
    const u = (grid.u || grid.u10)?.[index], v = (grid.v || grid.v10)?.[index];
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    const speed = Math.hypot(u, v) * knotsPerMetrePerSecond;
    const bearing = Math.atan2(u, v) * 180 / Math.PI;
    const direction = speed < 0.05 ? '' : grid.layer === 'current'
      ? ' toward ' + degrees(bearing) + '°' : ' from ' + degrees(bearing + 180) + '°';
    return speed.toFixed(2) + ' kt' + direction;
  }

  async function renderGribPoint() {
    if (!gribPointPopup) return;
    gribPointRequest?.abort();
    gribPointRequest = null;
    const {lat, lng} = gribPointPopup.getLatLng();
    const grid = wrfDisplayed?.grid;
    const field = grid?.layer || 'wind';
    const body = popup('GRIB at clicked point', lat.toFixed(4) + '°, ' + lng.toFixed(4) + '°');
    const reading = cardText('p', '', grid ? 'Reading the native GRIB…' : 'No GRIB grid at the selected time.');
    body.append(reading);
    if (grid) {
      const name = gribModelNames[grid.model_id] || gribUploads.get(grid.model_id) || 'GRIB';
      appendLine(body, [name, gribFields[field][0], appTime.format(grid.time_utc)].join(' · '), 'small');
    }
    const usePoint = cardText('button', 'overview-map-history', 'Set forecast point here');
    usePoint.type = 'button';
    usePoint.addEventListener('click', () => selectForecastMapPoint({lat, lng}));
    body.append(usePoint);
    gribPointPopup.setContent(body);
    if (!grid) return;
    const source = grid.run_id ? 'wrf_grib_' + grid.run_id : grid.source;
    if (!source) {
      reading.textContent = 'This GRIB source is unavailable.';
      return;
    }
    const request = new AbortController();
    gribPointRequest = request;
    try {
      const params = new URLSearchParams({lat, lon: lng, source, layer: field, time_utc: grid.time_utc, point_only: true});
      const response = await fetch('/api/grib/map-grid?' + params, {signal: request.signal});
      if (gribPointRequest !== request) return;
      if (response.status === 404) {
        reading.textContent = 'Outside the GRIB grid or no value at this time.';
        return;
      }
      if (!response.ok) throw new Error('GRIB sample unavailable.');
      const point = await response.json();
      if (gribPointRequest !== request) return;
      reading.textContent = gribReading(point, 0) || 'No data at the nearest grid point.';
      if (point.latitudes?.length && point.longitudes?.length) {
        const detail = 'Grid point · ' + point.latitudes[0].toFixed(4) + '°, ' + point.longitudes[0].toFixed(4) + '°';
        body.insertBefore(cardText('small', '', detail), usePoint);
      }
    } catch (error) {
      if (gribPointRequest === request) reading.textContent = 'The GRIB value is temporarily unavailable.';
    }
  }

  function inspectGribPoint(latlng) {
    if (!wrfActive()) return false;
    if (!gribPointPopup) {
      gribPointPopup = L.popup({maxWidth: 280}).on('remove', () => {
        gribPointRequest?.abort();
        gribPointRequest = null;
        gribPointPopup = null;
      });
    }
    gribPointPopup.setLatLng(latlng);
    renderGribPoint();
    gribPointPopup.openOn(map);
    return true;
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
    renderGribPoint();
  }

  function showWrfGrid(key, grid) {
    const layer = drawWrfGrid(grid);
    updateWrfTimes(grid.valid_times_utc?.length ? grid.valid_times_utc : [grid.time_utc]);
    renderWrfTimeChoices();
    showWrfStatus(grid);
    wrfDisplayed = {key, grid, layer};
    map.addLayer(layer);
    if (fitNextGrid) {
      fitNextGrid = false;
      map.fitBounds(wrfBounds(grid), {padding: [16, 16], maxZoom: 13});
    }
    renderGribPoint();
    if (wrfLegend) {
      wrfLegend.hidden = false;
      const [label, unit, ticks, colours] = gribFields[grid.layer || 'wind'];
      const field = document.getElementById('overviewWrfLegendField');
      const ramp = document.getElementById('overviewWrfRamp');
      const scale = document.getElementById('overviewWrfTicks');
      if (field && ramp && scale) {
        field.textContent = label;
        ramp.style.background = `linear-gradient(90deg, ${colours.map(rgb => `rgb(${rgb.join(',')})`).join(',')})`;
        scale.replaceChildren(...ticks.map((tick, i) => cardText('span', '', i === ticks.length - 1 ? `${tick} ${unit}` : tick)));
      }
    }
    if (wrfFit) wrfFit.disabled = false;
    publishTimeline();
  }

  function gribOption(value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }

  function renderGribRuns() {
    if (!wrfRun) return;
    const previous = wrfRun.value;
    wrfRun.replaceChildren(gribOption('', 'Auto'), ...gribRuns.map(run => (
      gribOption(run.run_id, appTime.format(run.run_time_utc))
    )));
    wrfRun.value = gribRuns.some(run => run.run_id === previous) ? previous : '';
  }

  async function loadGribRuns(pos, model) {
    if (!wrfRun || !wrfControls.open || !gribModelNames[model]) return;
    const key = new URLSearchParams({lat: pos[0], lon: pos[1], model_id: model}).toString();
    if (gribRunsKey === key || runRequest === key) return;
    runRequest = key;
    try {
      const response = await fetch(`/api/grib/map-runs?${key}`);
      if (!response.ok) return;
      const runs = await response.json();
      if (runRequest !== key) return;
      gribRuns = runs;
      gribRunsKey = key;
      renderGribRuns();
      refreshWrf();
    } finally {
      if (runRequest === key) runRequest = null;
    }
  }

  function renderGribFields(source, layer) {
    if (!wrfField) return;
    const catalog = gribCatalogs.get(source);
    wrfField.replaceChildren(...Object.entries(gribFields).map(([key, [label]]) => {
      const option = gribOption(key, label);
      option.disabled = catalog ? !catalog.layers[key] && key !== layer : key !== 'wind';
      if (catalog && !catalog.layers[key]) option.textContent += ' · missing';
      return option;
    }));
    wrfField.value = layer;
  }

  async function loadGribCatalog(source) {
    if (!wrfField || !wrfControls.open || !source || gribCatalogs.has(source) || catalogRequest === source) return;
    catalogRequest = source;
    try {
      const response = await fetch(`/api/grib/map-catalog?source=${encodeURIComponent(source)}`);
      if (!response.ok) return;
      const catalog = await response.json();
      gribCatalogs.set(source, catalog);
      if (gribCatalogs.size > 24) gribCatalogs.delete(gribCatalogs.keys().next().value);
      if (gribSource === source) {
        renderGribFields(source, wrfField.value);
        refreshWrf();
      }
    } finally {
      if (catalogRequest === source) catalogRequest = null;
    }
  }

  async function refreshWrf() {
    if (!wrfControls || !wrfToggle) return;
    const pos = pointCoordinates(currentLocation);
    const rio = pos && appTime.isRio(currentLocation);
    wrfControls.hidden = !pos;
    if (mapHint) mapHint.textContent = wrfActive()
      ? 'Click the map to inspect the GRIB' : 'Click the map to choose a forecast point';
    if (wrfToggle) wrfToggle.disabled = !rio && !gribUploads.has(wrfModel?.value);
    if (!wrfActive()) {
      gribPointPopup?.remove();
      clearWrfGrid();
      if (wrfTime) wrfTime.disabled = true;
      publishTimeline();
      return;
    }
    const nativeModels = forecast?.models?.filter(model => gribModelNames[model.model_id] && model.native_grib_id) || [];
    const preferred = nativeModels.find(model => model.model_id === 'wrf_rio') || nativeModels[0];
    if (wrfModel && !wrfModelChosen && preferred && wrfModel.value !== preferred.model_id) {
      wrfModel.value = preferred.model_id;
      wrfTimeChoice = '';
      wrfTimes = [];
    }
    const model = wrfModel?.value || preferred?.model_id || 'wrf_rio';
    const nativeModel = nativeModels.find(series => series.model_id === model);
    const uploaded = gribUploads.has(model);
    if (wrfRunLabel) wrfRunLabel.hidden = uploaded;
    loadGribRuns(pos, model).catch(() => {});
    const layer = wrfField?.value || 'wind';
    const requested = wrfTimeChoice || chosenHour || pointForecast()?.hour.time_utc;
    let time = appTime.parse(requested);
    const matchingRun = gribRuns.find(run => run.model_id === model &&
      (!Number.isFinite(time.getTime()) || (Date.parse(run.first_valid_time_utc) <= time && time <= Date.parse(run.last_valid_time_utc))));
    const run = wrfRun?.value || matchingRun?.run_id || nativeModel?.native_grib_id ||
      gribRuns.find(item => item.model_id === model)?.run_id;
    const source = uploaded ? model : run ? `wrf_grib_${run}` : '';
    if (gribSource !== source) {
      gribSource = source;
      renderGribFields(source, layer);
    }
    loadGribCatalog(source).catch(() => {});
    const catalog = gribCatalogs.get(source);
    const catalogTimes = catalog?.layers[layer];
    const gridTimes = gribRuns.find(item => item.run_id === run)?.valid_times_utc;
    const timelineKey = `${model}:${run || ''}:${layer}:${!!catalog}`;
    if (wrfTimelineKey !== timelineKey) {
      wrfTimelineKey = timelineKey;
      updateWrfTimes(catalogTimes || (layer === 'wind' && !uploaded
        ? gridTimes || nativeModel?.hours?.map(hour => hour.time_utc) || [] : []));
      if (!wrfTimes.includes(wrfTimeChoice)) wrfTimeChoice = '';
      time = appTime.parse(wrfTimeChoice || chosenHour || pointForecast()?.hour.time_utc);
      renderPoint();
    }
    renderWrfTimeChoices();
    if ((catalog && !catalogTimes) || (layer !== 'wind' && !source)) {
      clearWrfGrid();
      if (wrfStatus) wrfStatus.textContent = `${gribFields[layer][0]} is missing from this GRIB.`;
      publishTimeline();
      return;
    }
    const diagnostic = uploaded || layer !== 'wind';
    const params = new URLSearchParams({lat: pos[0], lon: pos[1]});
    if (diagnostic) {
      params.set('source', source);
      params.set('layer', layer);
    } else {
      params.set('model_id', model);
      if (run) params.set('run_id', run);
    }
    if (Number.isFinite(time.getTime())) params.set('time_utc', time.toISOString());
    const key = `/api/${diagnostic ? 'grib/map-grid' : 'wrf/wind-grid'}?${params}`;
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
    if (wrfStatus) wrfStatus.textContent = `Loading ${gribFields[layer][0].toLowerCase()}…`;
    publishTimeline();
    try {
      const response = await fetch(key, {signal: request.controller.signal});
      if (wrfRequest !== request) return;
      if (response.status === 404) {
        if (!diagnostic && wrfModel && !wrfModelChosen && !nativeModels.length && model === 'wrf_rio' && !run) {
          wrfModel.value = 'wrf_333m';
          wrfRequest = null;
          refreshWrf();
          return;
        }
        if (wrfStatus) wrfStatus.textContent = diagnostic
          ? `No ${gribFields[layer][0].toLowerCase()} frame for this time and area.`
          : `No archived ${gribModelNames[model]} wind for this time and area.`;
        return;
      }
      if (!response.ok) throw new Error('WRF request failed.');
      const grid = await response.json();
      if (wrfRequest !== request) return;
      if (diagnostic) {
        grid.model_id = model;
        grid.source = source;
        grid.valid_times_utc = catalogTimes;
        if (grid.u) {
          grid.u10 = grid.u;
          grid.v10 = grid.v;
        }
      }
      showWrfGrid(key, grid);
      wrfCache.set(key, {grid, checkedAt: Date.now()});
      if (wrfCache.size > 6) wrfCache.delete(wrfCache.keys().next().value);
    } catch (error) {
      if (wrfRequest === request && wrfStatus) wrfStatus.textContent = 'The selected GRIB layer is unavailable.';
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
    fitNextGrid = true;
    gribRuns = [];
    gribRunsKey = '';
    runRequest = null;
    renderGribRuns();
    wrfTimeChoice = '';
    wrfTimes = [];
    wrfTimelineKey = null;
    renderPoint();
    refreshWrf();
  });
  wrfControls?.addEventListener('toggle', () => {
    if (wrfControls.open) refreshWrf();
  });
  for (const control of [wrfRun, wrfField]) {
    control?.addEventListener('change', () => {
      wrfTimeChoice = '';
      refreshWrf();
    });
  }
  gribImport?.addEventListener('click', () => gribFile.click());
  gribFile?.addEventListener('change', async () => {
    const file = gribFile.files[0];
    if (!file) return;
    const body = new FormData();
    body.append('file', file);
    gribImport.disabled = true;
    try {
      const response = await fetch('/api/upload-grib?viewer=true', {method: 'POST', body});
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'GRIB import failed.');
      const {model_id: model, filename, catalog} = data;
      gribUploads.set(model, filename);
      gribCatalogs.set(model, catalog);
      wrfModel.append(gribOption(model, filename));
      wrfModel.value = model;
      wrfModelChosen = true;
      wrfToggle.checked = true;
      gribSource = model;
      const layer = catalog.layers[wrfField.value] ? wrfField.value : Object.keys(catalog.layers)[0];
      renderGribFields(model, layer);
      const now = Date.now();
      const times = catalog.layers[layer];
      wrfTimeChoice = utcTime(times.reduce((a, b) => Math.abs(Date.parse(a) - now) <= Math.abs(Date.parse(b) - now) ? a : b));
      refreshWrf();
    } catch (error) {
      wrfStatus.textContent = error.message;
    } finally {
      gribImport.disabled = false;
      gribFile.value = '';
    }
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
      hour, name: model === blend ? 'Calibrated blend' : gribModelNames[model.model_id] || modelNames[model.model_id] || model.model_id,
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
      gribPointPopup?.remove();
      fitNextGrid = false;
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
      gribRuns = [];
      gribRunsKey = '';
      runRequest = null;
      renderGribRuns();
      if (wrfModel && !gribUploads.has(wrfModel.value)) wrfModel.value = 'wrf_rio';
      if (wrfModel) wrfModelChosen = gribUploads.has(wrfModel.value);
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
    renderGribRuns();
    if (wrfDisplayed) showWrfStatus(wrfDisplayed.grid);
  });
  return {
    sync, setLocation, renderForecast, renderCoastal, renderValidation, focusStation, setForecastHour,
    setForecastReference, setRadar, radarEchoState, renderCards, timeline, inspectGribPoint,
    rioReliefBounds,
    currentGridLayer: (grid, target) => drawWrfGrid({...grid, u10: grid.u, v10: grid.v}, target),
    currentGridBounds: wrfBounds,
    currentScale: gribFields.current,
  };
})();

globalThis.renderOverviewObservations = globalThis.overviewMap.renderCards;
