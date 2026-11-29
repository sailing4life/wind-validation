const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../app/static/briefing.js'), 'utf8');
const noon = {kind: 'analysis', step_h: 0, valid_utc: '2026-11-29T12:00:00+00:00'};
const midnight = {kind: 'analysis', step_h: 0, valid_utc: '2026-11-29T00:00:00+00:00'};
const knownPosition = {lat: -22.925, lon: -43.1433};

function setup(payload) {
  const context = vm.createContext({
    currentLatLon: () => knownPosition,
    document: {getElementById: () => null, addEventListener() {}, querySelectorAll: () => []},
    payload,
  });
  vm.runInContext(source, context);
  vm.runInContext('_bfPressure = {key: bfPressureKey(), payload}', context);
  return context;
}

test('Rio starts on the original analysis from the marine bulletin cycle', () => {
  const context = setup({region: 'rio', charts: [noon, midnight], synopsis: {valid_utc: midnight.valid_utc}});
  assert.equal(vm.runInContext('bfVisiblePressureCharts()[0]', context), midnight);
  vm.runInContext('bfRioAnalysisCycle = payload.charts[0].valid_utc', context);
  assert.equal(vm.runInContext('bfVisiblePressureCharts()[0]', context), noon);
});

test('Rio uses the latest original when there is no matching bulletin cycle', () => {
  const context = setup({region: 'rio', charts: [noon, midnight], synopsis: {valid_utc: '2026-11-28T12:00:00+00:00'}});
  assert.equal(vm.runInContext('bfVisiblePressureCharts()[0]', context), noon);
});
