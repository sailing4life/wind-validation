const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../app/static/briefing_synoptic_map.js'), 'utf8');

function setup() {
  const shapes = [];
  const layer = {
    addTo() { return this; },
    clearLayers() { shapes.length = 0; },
  };
  const chart = {
    moved: 0, invalidateSize() {},
    fitBounds(bounds) { this.bounds = bounds; this.moved += 1; },
    remove() { this.removed = true; },
  };
  function shape(kind, coordinates, style) {
    return {
      kind, coordinates, style,
      bindTooltip(label) { this.label = label; return this; },
      addTo() { shapes.push(this); return this; },
    };
  }
  const L = {
    map: () => chart, tileLayer: () => ({addTo() {}}),
    layerGroup: () => layer, latLngBounds: points => points,
    circleMarker: (point, style) => shape('marker', point, style),
    polyline: (points, style) => shape('line', points, style),
  };
  const context = vm.createContext({window: {}, L});
  vm.runInContext(source, context);
  return {controller: context.window.briefingSynopticMap, chart, shapes};
}

const bulletin = `
PART ONE - WARNINGS. COLD FRONT BETWEEN 20S055W AND 21S050W.
 PART TWO - WEATHER ANALYSIS AT 291200
LOW 1010 AT 24S036W. HIGH 1022 AT 30S024W. Q-STNR FRONT
AT 24S029W AND 25S021W.
INTERTROPICAL CONVERGENCE ZONE (ITCZ) AT 06N020W,
05N030W, 06N040W AND 05N050W.
PART THREE - WEATHER FCST VALID FM 291200 TO 301200. LOW 995 AT 36S020W.
`;

test('plots only current analysis positions and preserves all reported vertices', () => {
  const {controller, chart, shapes} = setup();
  const host = {};
  assert.ok(controller.hasSystems(bulletin));
  assert.ok(controller.render(host, bulletin));
  const lines = shapes.filter(shape => shape.kind === 'line');
  const markers = shapes.filter(shape => shape.kind === 'marker');
  assert.deepEqual(markers.map(marker => marker.label), ['Rio', 'L 1010 hPa', 'H 1022 hPa']);
  assert.equal(lines.length, 3, 'stationary front has alternating strokes plus the ITCZ');
  assert.equal(JSON.stringify(lines[0].coordinates), '[[-24,-29],[-25,-21]]');
  assert.equal(JSON.stringify(lines[2].coordinates), '[[6,-20],[5,-30],[6,-40],[5,-50]]');
  assert.equal(chart.bounds.length, 5, 'the initial view fits Rio, fronts and pressure centers');
  controller.render(host, bulletin);
  assert.equal(chart.moved, 1, 'an unchanged bulletin keeps the user map view');
});

test('recognizes explicit coordinate formats and withholds unpositioned systems', () => {
  const {controller, chart, shapes} = setup();
  assert.equal(controller.hasSystems('Warm front moving slowly northeast.'), false);
  assert.equal(controller.hasSystems('ITCZ along 94N020W and 06N030W.'), false);
  const host = {};
  assert.ok(controller.render(host, 'COLD FRT FROM 24.5° S / 043.7° W TO 29S025W. HIGH AT 28S050W.'));
  assert.equal(shapes.find(shape => shape.label === 'Cold front').coordinates[0].join(','), '-24.5,-43.7');
  assert.equal(shapes.find(shape => shape.label === 'H').coordinates.join(','), '-28,-50');
  assert.equal(controller.render(host, ''), false);
  assert.ok(chart.removed);
});
