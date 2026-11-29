const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const element = (tag = '') => ({
    tag, children: [], style: {}, hidden: false, clientWidth: 600, clientHeight: 400,
    append(...children) {
      this.children.push(...children);
      children.forEach(child => { child.parentElement = this; });
    },
    prepend(child) { this.append(child); },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    setAttribute() {},
    addEventListener() {},
    scrollIntoView() {},
  });
  const container = element('map');
  const sidebar = element('sidebar');
  const host = element('overview');
  sidebar.append(container);
  let forecastTabActive = true;
  const overview = element('panel');
  const nowStations = element('observations');
  const elements = {
    sidebarMapHome: sidebar, fcOverviewMapHost: host, fcOverview: overview, fcNowStations: nowStations,
    'tab-forecast': {classList: {contains: () => forecastTabActive}},
  };
  const mapLayers = new Set();
  const map = {
    getContainer: () => container, addLayer: layer => mapLayers.add(layer), removeLayer: layer => mapLayers.delete(layer),
    setView() {}, getBounds: () => ({contains: () => true}), invalidateSize() {},
    panTo(coords) { this.lastCenter = coords; },
  };
  const observationGroup = {
    layers: [], clearLayers() { this.layers.length = 0; },
  };
  const layers = {
    layerGroup: () => observationGroup, divIcon: options => options,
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
  const context = vm.createContext({
    map, L: layers, stationLayer, obsLayer,
    document: {getElementById: id => elements[id], createElement: element},
    requestAnimationFrame: callback => { callback(); return 0; },
    appTime: {format: iso => iso, onChange() {}, isRio: () => true},
    fcAge: () => 'just now', rioPointSelected: () => true,
    rioBuoyReadings: buoy => buoy.wave_height_m == null
      ? [] : [{name: 'Waves', time: buoy.wave_time_utc, values: [`Hs ${buoy.wave_height_m.toFixed(2)} m`]}],
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../app/static/overview_map.js'), 'utf8'), context);
  return {
    controller: context.overviewMap, container, sidebar, host, map, mapLayers, stationLayer, obsLayer,
    observationGroup, nowStations, overview, renderTable: context.renderOverviewObservations,
    activateForecast(active) { forecastTabActive = active; },
  };
}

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
  assert.ok(airport.body.children.some(line => line.textContent === 'Airport wind reference'));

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

test('Rio observation cards keep individual reading times and availability', () => {
  const f = fixture();
  const time = new Date().toISOString();
  const airportTime = new Date(Date.now() - 2 * 3600_000).toISOString();
  f.controller.renderCoastal({
    observation_points: [
      {station_id: 'METAR_SBRJ', lat: -22.91, lon: -43.16, ws_ms: 4, wd_deg: 140, time_utc: airportTime},
    ],
    buoys: [
      {id: 'CDRJ-1', name: 'Ilha do Pai', lat: -22.991, lon: -43.101,
        wave_height_m: 1.12, wave_time_utc: time, observes: ['waves', 'swell']},
      {id: 'RJ-3', name: 'RJ-3', lat: -22.984, lon: -43.174,
        source_url: 'https://www.simcosta.furg.br/', status: 'source_link', observes: ['wind', 'waves']},
    ],
  });
  assert.ok(f.renderTable(null));
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const grid = descendants(f.nowStations).find(node => node.className === 'overview-observation-cards');
  const labels = descendants(grid).map(node => node.textContent);
  assert.equal(grid.children.length, 3);
  assert.ok(labels.includes('Santos Dumont') && labels.includes('Ilha do Pai') && labels.includes('RJ-3'));
  assert.ok(labels.includes('7.8 kt') && labels.includes('from 140°') && labels.includes('Hs 1.12 m'));
  assert.ok(labels.includes('No swell report') && labels.includes('No wind sensor') && labels.includes('Source link only'));
  assert.ok(descendants(grid).some(node => node.tag === 'time' && node.dateTime === time));
  assert.ok(descendants(grid).some(node =>
    node.tag === 'time' && node.dateTime === airportTime && node.className === 'is-stale'));
  assert.ok(descendants(grid).some(node => node.tag === 'button' && node.title === 'Show Ilha do Pai on map'));
  assert.ok(descendants(f.nowStations).some(node => /excluded from race-area calibration/.test(node.textContent)));
});
