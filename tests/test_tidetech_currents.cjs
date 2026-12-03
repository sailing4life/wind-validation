const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

test('Currents unlocks privately and keeps map and forecast table on one timeline', async () => {
  const elements = new Map();
  function element() {
    return {
      children: [], events: {}, dataset: {}, style: {}, value: '',
      addEventListener(name, callback) { this.events[name] = callback; },
      append(child) { this.children.push(child); },
      replaceChildren(...children) { this.children = children; },
      insertRow() { const row = element(); this.append(row); return row; },
      insertCell() { const cell = element(); this.append(cell); return cell; },
      setAttribute(name, val) { this[name] = val; },
      removeAttribute(name) { delete this[name]; },
    };
  }
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const table = getElement('tideCurrentsTable');
  const body = element();
  table.tBodies = [body];
  table.querySelectorAll = () => body.children.map(row => row.children[0].children[0]);
  const times = ['2026-12-03T00:00:00+00:00', '2026-12-03T00:30:00+00:00'];
  const layerTimes = [];
  const requests = [];
  const map = {setView: () => map, on() {}, fitBounds() {}, invalidateSize() {}, removeLayer() {},
    createPane: () => ({style: {}})};
  const pin = {addTo: () => pin, bindTooltip() {}};
  const context = vm.createContext({
    AbortController, URLSearchParams, Intl,
    Date: class extends Date { static now() { return Date.parse(times[1]); } },
    document: {getElementById: getElement, createElement: element},
    fetch: async (url, options) => {
      requests.push({url, code: options.headers['X-TideTech-Viewer-Code']});
      const data = url.includes('/status') ? {configured: true}
        : url.includes('/catalog') ? {times_utc: times, source: 'TideTech', published_utc: times[0]}
        : url.includes('/series') ? times.map((time, index) => ({time_utc: time, speed_kt: 0.17 - index * 0.01, set_deg: 175}))
        : {time_utc: new URL(url, 'https://test.invalid').searchParams.get('time_utc')};
      return {ok: true, json: async () => data};
    },
    addMapBasemap() {},
    L: {map: () => map, imageOverlay: () => ({addTo() {}}), marker: () => pin, latLngBounds: () => []},
    overviewMap: {
      currentScale: ['Surface current', 'kt', [0, 1], [[0, 0, 0], [255, 255, 255]]],
      currentGridLayer: grid => ({addTo() { layerTimes.push(grid.time_utc); return this; }}),
      currentGridBounds: () => [],
    },
  });
  vm.runInContext(readFileSync(join(__dirname, '../app/static/tidetech_currents.js'), 'utf8'), context);
  await context.tidetechCurrents.activate();
  const form = getElement('tideCurrentsUnlock');
  assert.equal(form.hidden, false);
  assert.deepEqual(requests.map(call => call.code), [undefined]);

  getElement('tideCurrentsCode').value = 'local-test-code';
  await form.events.submit({preventDefault() {}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(form.hidden, true);
  assert.equal(getElement('tideCurrentsCode').value, '');
  assert.equal(getElement('tideCurrentsContent').hidden, false);
  assert.equal(body.children[1].children[1].textContent, '0.16');
  assert.equal(table.querySelectorAll()[1]['aria-current'], 'time');

  table.querySelectorAll()[0].events.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(layerTimes, [times[1], times[0]]);
  assert.equal(table.querySelectorAll()[0]['aria-current'], 'time');
  assert.equal(requests.filter(call => call.url.includes('/series')).length, 1);
  assert(requests.slice(1).every(call => call.code === 'local-test-code' && !call.url.includes(call.code)));
});
