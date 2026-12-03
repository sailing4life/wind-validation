const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({wrf = false, diagnostic = false} = {}) {
  const element = (tag = '') => ({
    tag, children: [], style: {}, events: {}, hidden: false, clientWidth: 600, clientHeight: 400,
    append(...children) {
      this.children.push(...children);
      children.forEach(child => { child.parentElement = this; });
    },
    prepend(child) { this.append(child); },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    setAttribute() {},
    addEventListener(name, listener) { this.events[name] = listener; },
    click() { this.events.click?.(); },
    scrollIntoView() {},
    getContext() {
      let drawnImage;
      return {
        createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4)}),
        putImageData: pixels => { this.pixels = pixels.data; },
        drawImage: image => { drawnImage = image; },
        getImageData: () => ({data: drawnImage.pixels}),
      };
    },
    toDataURL() { return 'data:image/png;base64,grid'; },
  });
  const container = element('map');
  const sidebar = element('sidebar');
  const host = element('overview');
  sidebar.append(container);
  let forecastTabActive = true;
  let reliefCovered = false;
  const overview = element('panel');
  const nowStations = element('observations');
  const elements = {
    sidebarMapHome: sidebar, fcOverviewMapHost: host, fcOverview: overview, fcNowStations: nowStations,
    'tab-forecast': {classList: {contains: () => forecastTabActive}},
  };
  if (wrf) {
    for (const id of ['Controls', 'Toggle', 'Model', 'Time', 'Fit', 'Status', 'Legend']) {
      elements[`overviewWrf${id}`] = element(id);
    }
    elements.overviewWrfToggle.checked = true;
    elements.overviewWrfModel.value = 'wrf_rio';
  }
  if (diagnostic) {
    for (const id of ['Field', 'Run', 'RunLabel']) elements[`overviewWrf${id}`] = element(id);
    elements.overviewWrfField.value = 'wind';
  }
  const panes = new Map(), requests = [], canvases = [], timelineEvents = [];
  const mapLayers = new Set();
  const mapEvents = new Map();
  const map = {
    getContainer: () => container, addLayer: layer => mapLayers.add(layer), removeLayer: layer => mapLayers.delete(layer),
    setView() {}, getBounds: () => ({contains: () => true}), invalidateSize() {},
    on(names, listener) { for (const name of names.split(' ')) mapEvents.set(name, listener); },
    panTo(coords) { this.lastCenter = coords; },
    fitBounds(bounds, options) { this.lastFit = {bounds, options}; },
    getPane: name => panes.get(name),
    createPane(name) { const pane = element(name); panes.set(name, pane); return pane; },
  };
  const observationGroup = {
    layers: [], clearLayers() { this.layers.length = 0; },
  };
  const layers = {
    layerGroup: children => children ? {
      layers: children, events: {},
      on(name, callback) { this.events[name] = callback; },
      clearLayers() { this.layers.length = 0; },
      addLayer(layer) { this.layers.push(layer); },
    } : observationGroup,
    divIcon: options => options,
    latLngBounds: () => ({contains: () => reliefCovered}),
    marker(coords, options) {
      return {
        coords, options, isPopupOpen() { return this.popupOpen; },
        bindPopup(body) { this.body = body; return this; }, setPopupContent(body) { return this.bindPopup(body); },
        addTo(layer) { if (layer === map) map.addLayer(this); else layer.layers.push(this); return this; },
        setLatLng(value) { this.coords = value; return this; }, setIcon(icon) { this.options.icon = icon; return this; },
        openPopup() { this.popupOpen = true; }, closePopup() { this.popupOpen = false; },
        getLatLng() { return this.coords; },
      };
    },
    imageOverlay(url, bounds, options) {
      return {url, bounds, options, events: {}, once(name, fn) { this.events[name] = fn; }};
    },
  };
  const stationLayer = {}, obsLayer = {};
  const openedHistories = [];
  const context = vm.createContext({
    map, L: layers, stationLayer, obsLayer,
    document: {getElementById: id => elements[id], dispatchEvent(event) {
      assert.equal(event.type, 'overview-map-timeline-change');
      timelineEvents.push(JSON.parse(JSON.stringify(event.detail)));
    }, createElement(tag) {
      const e = element(tag);
      if (tag === 'canvas') canvases.push(e);
      return e;
    }},
    requestAnimationFrame: callback => { callback(); return 0; },
    appTime: {format: iso => iso, parse: iso => new Date(iso || NaN), label: () => 'Rio · UTC−03:00',
      onChange() {}, isRio: location => location?.lat < 0},
    CustomEvent: class { constructor(type, {detail}) { this.type = type; this.detail = detail; } },
    URLSearchParams, AbortController,
    fetch: (url, {signal} = {}) => new Promise(resolve => requests.push({
      path: new URL(url, 'https://wind-validation.invalid').pathname,
      params: new URL(url, 'https://wind-validation.invalid').searchParams, signal,
      resolve: (grid, status = 200) => resolve({status, ok: status === 200, json: async () => grid}),
    })),
    fcAge: () => 'just now', rioPointSelected: () => true,
    openForecastStation: (id, detail) => openedHistories.push({id, ...JSON.parse(JSON.stringify(detail))}),
    rioBuoyReadings: buoy => buoy.wave_height_m == null
      ? [] : [{name: 'Waves', time: buoy.wave_time_utc, values: [`Hs ${buoy.wave_height_m.toFixed(2)} m`]}],
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../app/static/overview_map.js'), 'utf8'), context);
  return {
    controller: context.overviewMap, container, sidebar, host, map, mapLayers, stationLayer, obsLayer,
    observationGroup, nowStations, overview, openedHistories, renderTable: context.renderOverviewObservations,
    elements, panes, requests, canvases, timelineEvents,
    activateForecast(active) { forecastTabActive = active; },
    moveMap() { mapEvents.get('moveend')(); },
    setReliefCoverage(covered) { reliefCovered = covered; mapEvents.get('moveend')(); },
  };
}

const descendants = node => [node, ...node.children.flatMap(descendants)];

test('current arrows use progressively more native points as the view zooms in', () => {
  const f = fixture();
  const axis = Array.from({length: 12}, (_, i) => i);
  const grid = {layer: 'current', latitudes: axis, longitudes: axis, u: axis.flatMap(() => axis.map(() => 1)),
    v: axis.flatMap(() => axis.map(() => 0))};
  grid.u[6 * axis.length + 6] = null;
  const listeners = new Set();
  let pixelsPerCell = 8;
  let visible = () => true;
  const target = {...f.map,
    project: ([lat, lon]) => ({x: lon * pixelsPerCell, y: -lat * pixelsPerCell}),
    getBounds: () => ({pad: () => ({contains: point => visible(point)})}),
    on(name, callback) { assert.equal(name, 'moveend'); listeners.add(callback); },
    off(name, callback) { assert.equal(name, 'moveend'); listeners.delete(callback); },
  };
  const layer = f.controller.currentGridLayer(grid, target);
  const [shading, vectors] = layer.layers;
  layer.events.add();
  assert.equal(vectors.layers.length, 8);

  pixelsPerCell = 40;
  visible = ([lat, lon]) => lat >= 4 && lat <= 8 && lon >= 4 && lon <= 8;
  for (const refresh of listeners) refresh();
  assert.equal(vectors.layers.length, 24);
  assert.ok(vectors.layers.every(arrow => visible(arrow.coords)));
  assert.ok(vectors.layers.some(arrow => arrow.coords.join(',') === '5,5'));
  assert.ok(vectors.layers.every(arrow => arrow.coords.join(',') !== '6,6'));
  assert.equal(layer.layers[0], shading);
  assert.equal(f.canvases.length, 1);
  assert.deepEqual(f.requests, []);
  layer.events.remove();
  assert.equal(listeners.size, 0);
});

test('the same map stays above forecast charts and moves to Analysis with its own data', () => {
  const f = fixture();
  f.controller.sync();
  assert.equal(f.container.parentElement, f.host);
  assert.ok(f.sidebar.hidden);
  assert.ok(f.mapLayers.has(f.observationGroup));
  assert.ok(!f.mapLayers.has(f.stationLayer));
  f.overview.hidden = true;
  f.controller.sync();
  assert.equal(f.container.parentElement, f.host);
  assert.ok(f.mapLayers.has(f.observationGroup));
  f.activateForecast(false);
  f.controller.sync();
  assert.equal(f.container.parentElement, f.sidebar);
  assert.ok(!f.sidebar.hidden);
  assert.ok(!f.mapLayers.has(f.observationGroup));
  assert.ok(f.mapLayers.has(f.stationLayer) && f.mapLayers.has(f.obsLayer));
});

test('choosing a GRIB field uses the selected run and replaces wind arrows with a scalar layer', async () => {
  const f = fixture({wrf: true, diagnostic: true});
  const run = 'a'.repeat(64);
  const time = '2026-12-03T14:00:00Z';
  const data = {
    model_id: 'wrf_rio', run_id: run, run_time_utc: time,
    first_valid_time_utc: time, last_valid_time_utc: time, valid_times_utc: [time],
  };
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  f.controller.sync();
  f.controller.setLocation({lat: -22.92, lon: -43.16, name: 'SSL Rio'});
  f.controller.setForecastHour(time);
  f.controller.renderForecast({models: [{model_id: 'wrf_rio', native_grib_id: run, hours: [{time_utc: time}]}]});
  f.elements.overviewWrfControls.open = true;
  f.elements.overviewWrfControls.events.toggle();
  f.requests.find(r => r.path === '/api/grib/map-runs').resolve([data]);
  f.requests.find(r => r.path === '/api/grib/map-catalog').resolve({layers: {wind: [time], cloud: [time]}});
  await nextTurn();
  const choices = f.elements.overviewWrfField.children;
  assert.equal(choices.find(item => item.value === 'rain').disabled, true);
  assert.equal(choices.find(item => item.value === 'cloud').disabled, false);
  f.elements.overviewWrfField.value = 'cloud';
  f.elements.overviewWrfField.events.change();
  const request = f.requests.at(-1);
  assert.equal(request.path, '/api/grib/map-grid');
  assert.equal(request.params.get('source'), `wrf_grib_${run}`);
  assert.equal(request.params.get('layer'), 'cloud');
  request.resolve({
    layer: 'cloud', time_utc: time, run_time_utc: time, latitudes: [-23, -22.8], longitudes: [-43.3, -43.1],
    values: [75, 63, null, 25],
  });
  await nextTurn();
  const rendered = [...f.mapLayers].find(layer => layer.layers?.[0]?.url?.startsWith('data:image/'));
  assert.equal(rendered.layers.length, 1);
  assert.match(f.elements.overviewWrfStatus.textContent, /Pin 63\.0 %/);
});

test('station popups show coastal data and the selected forecast hour stays at the pin', () => {
  const f = fixture();
  f.controller.sync();
  f.controller.setLocation({lat: -22.923, lon: -43.162, name: 'SSL Rio'});
  const time = new Date().toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  f.controller.renderCoastal({
    buoys: [{id: 'RJ-4', name: 'RJ-4', lat: -22.971, lon: -43.150, wave_height_m: 1.12, wave_time_utc: time}],
    observation_points: [{station_id: 'METAR_SBRJ', lat: -22.910, lon: -43.16, ws_ms: 4, wd_deg: 140, time_utc: time, source: 'metar'}],
  });
  const buoy = f.observationGroup.layers.find(marker => marker.options.title === 'RJ-4');
  assert.ok(buoy.body.children.some(line => line.textContent === 'Waves · Hs 1.12 m'));
  assert.ok(f.controller.focusStation('RJ-4'));
  assert.ok(buoy.isPopupOpen());
  const airport = f.observationGroup.layers.find(marker => marker.options.title === 'Santos Dumont');
  assert.ok(airport.body.children.some(line => line.textContent === 'Airport wind station'));

  f.controller.renderForecast({models: [{model_id: 'gfs_global', hours: [
    {time_utc: later, ws_ms: 8, wd_deg: 120},
    {time_utc: time, ws_ms: 5, wd_deg: 140},
  ]}]}, null);
  f.controller.setForecastHour(time);
  const pin = [...f.mapLayers].find(layer => layer.options?.title === 'Forecast at pin');
  assert.ok(pin.body.children.some(line => line.textContent === '9.7 kt · from 140°'));
  assert.ok(pin.body.children.some(line => line.textContent === `GFS · ${time}`));
  f.controller.setLocation({lat: 52.08, lon: 4.27, name: 'Scheveningen'});
  assert.equal(f.observationGroup.layers.length, 0);
});

test('radar attaches to Overview and clears without changing the forecast pin', async () => {
  const f = fixture();
  f.controller.sync();
  const done = f.controller.setRadar({image_url: '/api/radar/frame.png', bounds: [[-23, -44], [-22, -43]]});
  const layer = [...f.mapLayers].find(layer => layer.url);
  assert.equal(layer.options.interactive, false);
  layer.events.load();
  assert.equal(await done, true);
  f.activateForecast(false);
  f.controller.sync();
  assert.ok(!f.mapLayers.has(layer));
  f.activateForecast(true);
  f.controller.sync();
  assert.ok(f.mapLayers.has(layer));
  await f.controller.setRadar(null);
  assert.ok(!f.mapLayers.has(layer));
});

test('radar reports echoes only when the projected map view contains a visible pixel', async () => {
  const f = fixture();
  f.controller.sync();
  const rect = (left, top, width, height) => ({left, top, width, height, right: left + width, bottom: top + height});
  let view = rect(10, 10, 30, 30);
  f.container.getBoundingClientRect = () => view;
  const states = [];
  const done = f.controller.setRadar({image_url: '/api/radar/frame.png', bounds: [[-23, -44], [-22, -43]]},
    () => states.push(f.controller.radarEchoState()));
  const layer = [...f.mapLayers].find(layer => layer.url);
  const pixels = new Uint8ClampedArray(16);
  pixels[15] = 255;
  layer.getElement = () => ({
    naturalWidth: 2, naturalHeight: 2, pixels, getBoundingClientRect: () => rect(0, 0, 100, 100),
  });
  layer.events.load();
  await done;

  assert.equal(f.controller.radarEchoState(), 'clear');
  view = rect(60, 60, 20, 20);
  f.moveMap();
  view = rect(101, 101, 20, 20);
  f.moveMap();
  assert.deepEqual(states, ['echoes', 'outside']);
  assert.equal(f.canvases.length, 1);
});

test('Rio relief stays below weather layers and falls back outside its coverage', () => {
  const f = fixture();
  f.controller.sync();
  f.controller.setLocation({lat: -22.923, lon: -43.162});
  f.setReliefCoverage(true);
  const relief = [...f.mapLayers].find(layer => layer.layers?.[0]?.url === '/static/rio-relief.webp');
  assert.equal(relief.layers[0].options.attribution, 'ESA WorldCover 2021 · Copernicus DEM GLO-30');
  assert.equal(f.panes.get('overviewRioRelief').style.zIndex, 250);
  assert.ok(relief.layers.slice(1).every(marker => !marker.options.interactive));

  f.setReliefCoverage(false);
  assert.ok(!f.mapLayers.has(relief));
  f.setReliefCoverage(true);
  assert.ok(f.mapLayers.has(relief));
  f.activateForecast(false);
  f.controller.sync();
  assert.ok(!f.mapLayers.has(relief));
  f.activateForecast(true);
  f.controller.sync();
  assert.ok(f.mapLayers.has(relief));
  relief.layers[0].events.error();
  assert.ok(!f.mapLayers.has(relief));
});

test('WRF follows the forecast card, can select native half hours, and stays below observations', async () => {
  const f = fixture({wrf: true});
  const time = '2026-12-02T09:00:00.000Z', halfHour = '2026-12-02T09:30:00.000Z';
  const run = '2026-12-02T00:00:00Z';
  const grid = {
    model_id: 'wrf_333m', run_id: 'fine-run', run_time_utc: run,
    time_utc: halfHour, valid_times_utc: [halfHour, '2026-12-02T06:00:00-03:00', 'bogus', time],
    latitudes: [-23, -22.8], longitudes: [-43.25, -43.0],
    u10: [8, null, 0, 0], v10: [0, null, 0, 6],
  };
  f.controller.sync();
  f.controller.setLocation({lat: -22.923, lon: -43.162});
  f.controller.renderForecast({models: [
    {model_id: 'wrf_rio', native_grib_id: 'coarse-run', hours: [{time_utc: time, ws_ms: 4}]},
    {model_id: 'wrf_333m', native_grib_id: 'fine-run', hours: [{time_utc: halfHour, ws_ms: 6}]},
  ]}, null);
  f.controller.setForecastHour(time);
  assert.ok(f.requests[0].signal.aborted);
  const fromCard = f.requests.at(-1);
  assert.equal(fromCard.params.get('time_utc'), time);
  assert.equal(fromCard.params.get('model_id'), 'wrf_rio');
  assert.equal(fromCard.params.get('run_id'), 'coarse-run');

  f.elements.overviewWrfModel.value = 'wrf_333m';
  f.elements.overviewWrfModel.events.change();
  assert.ok(fromCard.signal.aborted);
  await f.requests.at(-1).resolve(null, 404);
  await new Promise(setImmediate);
  assert.match(f.elements.overviewWrfStatus.textContent, /No archived WRF 333 m/);
  assert.equal(f.elements.overviewWrfTime.disabled, false);
  assert.ok(f.elements.overviewWrfTime.children.some(option => option.value === halfHour));

  f.elements.overviewWrfTime.value = halfHour;
  f.elements.overviewWrfTime.events.change();
  const fine = f.requests.at(-1);
  assert.equal(fine.params.get('time_utc'), halfHour);
  assert.equal(fine.params.get('run_id'), 'fine-run');
  assert.deepEqual(f.timelineEvents.at(-1), {
    times: [halfHour], source: 'explicit', requestedTime: halfHour, resolvedTime: null,
  });
  fromCard.resolve({...grid, model_id: 'wrf_rio'});
  fine.resolve(grid);
  await new Promise(setImmediate);
  assert.ok(f.mapLayers.has(f.observationGroup));
  const pin = [...f.mapLayers].find(layer => layer.options?.title === 'Forecast at pin');
  assert.ok(pin.body.children.some(line => line.textContent === '11.7 kt'));
  assert.ok(pin.body.children.some(line => line.textContent === `WRF 333 m · ${halfHour}`));
  assert.deepEqual(f.timelineEvents.at(-1), {
    times: [time, halfHour], source: 'explicit', requestedTime: halfHour, resolvedTime: halfHour,
  });
  f.controller.timeline().pop();
  assert.deepEqual(Array.from(f.controller.timeline()), [time, halfHour]);
  const layer = [...f.mapLayers].find(layer => layer.layers?.[0]?.url);
  assert.equal(layer.layers[0].options.pane, 'overviewWrfShading');
  assert.equal(layer.layers.length, 4, 'one translucent raster and three valid grid arrows');
  assert.ok(layer.layers[1].options.icon.html.includes('rotate(90deg)'));
  assert.equal(layer.layers[1].options.interactive, false);
  assert.equal(f.panes.get('overviewWrfShading').style.zIndex, 390);
  assert.equal(f.panes.get('overviewWrfArrows').style.zIndex, 420);
  assert.equal(f.canvases[0].pixels[15], 0, 'missing south-east vector must stay transparent');
  assert.match(f.elements.overviewWrfStatus.textContent, /WRF 333 m.*09:30.*Rio/);
  assert.equal(f.elements.overviewWrfLegend.hidden, false);
  assert.equal(f.elements.overviewWrfFit.disabled, false);
  f.elements.overviewWrfFit.click();
  assert.deepEqual(JSON.parse(JSON.stringify(f.map.lastFit.bounds)), [[-23, -43.25], [-22.8, -43]]);

  f.controller.setForecastHour(time, true);
  assert.equal(f.elements.overviewWrfTime.value, '');
  assert.ok(!f.mapLayers.has(layer));
  assert.ok(pin.body.children.some(line => line.textContent === '7.8 kt'));
  const pending = f.requests.at(-1);
  pending.resolve(grid);
  await new Promise(setImmediate);
  assert.deepEqual(f.timelineEvents.at(-1), {
    times: [time, halfHour], source: 'follow', requestedTime: time, resolvedTime: halfHour,
  });
  assert.ok(pin.body.children.some(line => line.textContent === `WRF 1 km · ${time}`));

  f.controller.setForecastHour('2026-12-02T10:00:00.000Z');
  const outside = f.requests.at(-1);
  f.elements.overviewWrfToggle.checked = false;
  await f.elements.overviewWrfToggle.events.change();
  assert.ok(outside.signal.aborted);
  outside.resolve(grid);
  await new Promise(setImmediate);
  assert.ok(![...f.mapLayers].some(layer => layer.layers?.[0]?.url), 'late grid must stay hidden');
  assert.equal(f.elements.overviewWrfLegend.hidden, true);
  assert.equal(f.elements.overviewWrfFit.disabled, true);
  assert.equal(f.elements.overviewWrfTime.disabled, true);
  assert.deepEqual(f.timelineEvents.at(-1), {
    times: [], source: 'follow', requestedTime: null, resolvedTime: null,
  });
});

test('Rio observation cards keep individual reading times and availability', () => {
  const f = fixture();
  const time = new Date().toISOString();
  const airportTime = new Date(Date.now() - 2 * 3600_000).toISOString();
  f.controller.renderCoastal({
    observation_points: [
      {station_id: 'METAR_SBRJ', lat: -22.91, lon: -43.16, ws_ms: 4, wd_deg: 140, time_utc: airportTime},
      {station_id: 'METAR_SBGL', lat: -22.81, lon: -43.25, ws_ms: 1.029, wd_deg: null, direction_variable: true, time_utc: time},
    ],
    buoys: [
      {id: 'CDRJ-1', name: 'Ilha do Pai', lat: -22.991, lon: -43.101,
        wave_height_m: 1.12, wave_time_utc: time, observes: ['waves', 'swell']},
      {id: 'RJ-3', name: 'RJ-3', lat: -22.984, lon: -43.174,
        source_url: 'https://www.simcosta.furg.br/', status: 'source_link', observes: ['wind', 'waves']},
    ],
  });
  assert.ok(f.renderTable(null));
  const grid = descendants(f.nowStations).find(node => node.className === 'overview-observation-cards');
  const labels = descendants(grid).map(node => node.textContent);
  assert.equal(grid.children.length, 4);
  assert.ok(labels.includes('Santos Dumont') && labels.includes('Ilha do Pai') && labels.includes('RJ-3'));
  assert.ok(labels.includes('7.8 kt') && labels.includes('from 140°') && labels.includes('Hs 1.12 m'));
  assert.ok(labels.includes('Galeão') && labels.includes('2.0 kt') && labels.includes('Variable direction'));
  assert.ok(labels.includes('No swell report') && labels.includes('No wind sensor') && labels.includes('Source link only'));
  assert.ok(descendants(grid).some(node => node.tag === 'time' && node.dateTime === time));
  assert.ok(descendants(grid).some(node =>
    node.tag === 'time' && node.dateTime === airportTime && node.className === 'is-stale'));
  assert.ok(descendants(grid).some(node => node.tag === 'button' && node.title === 'Show Ilha do Pai on map'));
  const note = descendants(f.nowStations).find(node => node.className === 'overview-observation-note');
  assert.match(note.textContent, /airport and coastal stations, when matching archived forecasts are available/);
});

test('wind cards and popups open station history while map focus stays available', () => {
  const f = fixture();
  f.controller.sync();
  f.controller.setLocation({lat: -22.923, lon: -43.162, name: 'SSL Rio'});
  const time = '2026-11-28T12:00:00Z';
  const earlier = '2026-11-28T11:00:00Z';
  const newer = '2026-11-28T12:30:00Z';
  const metar = [
    {time_utc: earlier, obs_ws_ms: 7, obs_wd_deg: 135},
    {time_utc: time, obs_ws_ms: 8, obs_wd_deg: 140},
  ];
  const metarSeries = [{time_utc: earlier, obs_ws_ms: 7, obs_wd_deg: 135, gfs_global: 6}];
  const buoyWind = [{time_utc: earlier, obs_ws_ms: 4, obs_wd_deg: 120}];
  const buoySeries = [{time_utc: earlier, gfs_global: 5, model_wd_deg: {gfs_global: 111}}];
  const evidence = {
    station_series: [{station_id: 'METAR_SBRJ', points: metarSeries}],
    stations_used: [
      {station_id: 'NO-DATA', name: 'No data', lat: -22.90, lon: -43.26},
      {station_id: 'RJ-4', name: 'RJ-4', station_type: 'coastal_buoy', lat: -22.98, lon: -43.16},
    ],
    observation_points: [{station_id: 'RJ-4', time_utc: newer, ws_ms: 2, wd_deg: 125}],
  };
  f.controller.renderValidation(evidence);
  f.controller.renderCoastal({
    observation_points: [
      {station_id: 'METAR_SBRJ', lat: -22.91, lon: -43.16, ws_ms: 8, wd_deg: 140, time_utc: time},
    ],
    observation_history: {METAR_SBRJ: metar},
    station_series: [{station_id: 'RJ-4', points: buoySeries}],
    buoys: [
      {id: 'RJ-4', name: 'RJ-4', lat: -22.98, lon: -43.16, wind_speed_kt: 1.943844,
        wind_direction_deg: 130, wind_time_utc: time, wind_history: buoyWind},
      {id: 'CDRJ-1', name: 'Ilha do Pai', lat: -22.991, lon: -43.101,
        wave_height_m: 1.12, wave_time_utc: time, observes: ['waves', 'swell']},
    ],
  });
  assert.ok(f.renderTable(evidence));
  const grid = descendants(f.nowStations).find(node => node.className === 'overview-observation-cards');
  assert.equal(descendants(grid).filter(node => node.className === 'overview-observation-title' && node.textContent === 'RJ-4').length, 1);
  const button = title => descendants(grid).find(node => node.tag === 'button' && node.title === title);
  button('Open wind history for Santos Dumont').click();
  assert.deepEqual(f.openedHistories.pop(), {id: 'METAR_SBRJ', name: 'Santos Dumont',
    points: metar, series: metarSeries, archive: false});

  const mapButton = descendants(button('Open wind history for RJ-4').parentElement)
    .find(node => node.tag === 'button' && node.textContent === 'Map ↗');
  mapButton.click();
  const buoy = f.observationGroup.layers.find(marker => marker.options.title === 'RJ-4');
  assert.ok(buoy.isPopupOpen());
  assert.equal(f.observationGroup.layers.filter(marker => marker.options.title === 'RJ-4').length, 1);
  assert.ok(buoy.body.children.some(line => line.textContent === 'Wind · 3.9 kt · from 125°'));
  const popupAction = descendants(buoy.body).find(node => node.tag === 'button' && node.textContent === 'Wind history ↗');
  popupAction.click();
  assert.deepEqual(f.openedHistories.pop(), {id: 'RJ-4', name: 'RJ-4', series: buoySeries, archive: true,
    points: [...buoyWind, {time_utc: time, obs_ws_ms: 1, obs_wd_deg: 130}, {time_utc: newer, obs_ws_ms: 2, obs_wd_deg: 125}]});

  button('Show Ilha do Pai on map').click();
  const waveOnly = f.observationGroup.layers.find(marker => marker.options.title === 'Ilha do Pai');
  assert.ok(waveOnly.isPopupOpen());
  assert.ok(!descendants(waveOnly.body).some(node => node.className === 'overview-map-history'));
  assert.ok(button('Show No data on map'));
  assert.equal(f.openedHistories.length, 0);
});
