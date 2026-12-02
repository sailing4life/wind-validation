const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function source(file) {
  return readFileSync(path.join(__dirname, '../app/static', file), 'utf8');
}

function loadFunction(context, file, name) {
  const code = source(file);
  const start = code.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  vm.runInContext(code.slice(start, code.indexOf('\n}', start) + 2), context);
}

test('Forecast and Briefing compare whole UTC hours, preserving native traces and Forecast run markers', () => {
  const rows = times => times.map(([time_utc, ws_ms, run_time_utc]) => ({
    time_utc, ws_ms, wd_deg: 180, run_time_utc,
  }));
  const models = [
    {model_id: 'ecmwf', hours: rows([
      ['2026-11-30T09:00:00Z', 4, '2026-11-30T00:00:00Z'],
      ['2026-11-30T10:00:00Z', 5, '2026-11-29T21:00:00-03:00'],
      ['2026-11-30T11:00:00Z', 5, '2026-11-30T06:00:00Z'],
    ])},
    {model_id: 'icon', hours: rows([
      ['2026-11-30T06:00:00-03:00', 8], ['2026-11-30T10:00:00+00:00', null], ['2026-11-30T11:00:00+00:00', 9],
    ])},
    {model_id: 'wrf', hours: rows([
      ['2026-11-30T09:00:00+00:00', 6], ['2026-11-30T09:30:00Z', 30], ['2026-11-30T10:30:00Z', 30], ['2026-11-30T11:00:00Z', 7],
    ])},
    {model_id: 'archive', comparison_only: true, run_time_utc: '2026-11-30T06:00:00Z',
      hours: rows([['2026-11-30T09:00:00Z', 50]])},
  ];
  const MS_TO_KT = 1.94384;
  const graphs = new Map();
  const capture = (element, traces) => graphs.set(element.id, traces);
  const context = vm.createContext({
    MS_TO_KT, forecastData: {models}, _selectedModels: new Set(models.map(m => m.model_id)), _ensembleData: null,
    document: {getElementById: id => ({id, style: {}, checked: true})},
    LIGHT_LAYOUT: {}, LIGHT_XAXIS: {}, LIGHT_YAXIS: () => ({}), modelColor: () => 'blue',
    bfGetCheckedModels: () => null, bfFilterHours: hours => hours, fcLocalPlot: capture,
    overviewModelName: model => model.model_id,
  });
  vm.runInContext(source('timezone.js'), context);
  context.appTime.plot = capture;
  for (const name of ['computeEnsembleStats', 'ensembleWindTraces', 'forecastComparisonSeries',
    'comparisonSeriesLabel', 'modelRunTransitions', 'forecastRunMarkers', 'forecastWindTraces',
    'overviewComparisonTraces']) loadFunction(context, 'forecast.js', name);
  for (const name of ['renderBriefingEnsembleCharts', 'bfConfidenceAuto']) loadFunction(context, 'briefing.js', name);

  const overview = context.overviewComparisonTraces(models, models[0], 1, true);
  graphs.set('overviewSpeed', overview.filter(trace => !trace.yaxis));
  graphs.set('overviewDirection', overview.filter(trace => trace.yaxis === 'y2'));
  context.renderBriefingEnsembleCharts(true);
  const round = value => +value.toFixed(2);
  for (const id of ['overviewSpeed', 'bfEnsembleChart']) {
    const traces = graphs.get(id);
    assert.ok(traces.find(trace => trace.name === 'wrf').x.includes('2026-11-30T09:30:00Z'));
    assert.ok(traces.some(trace => trace.name?.startsWith('archive')));
    const mean = traces.find(trace => trace.name === (id === 'overviewSpeed' ? 'Model mean' : 'Ensemble mean'));
    assert.deepEqual(Array.from(mean.x), ['09', '10', '11'].map(h => `2026-11-30T${h}:00:00.000Z`));
    assert.deepEqual(Array.from(mean.y), [round(6 * MS_TO_KT), null, round(7 * MS_TO_KT)]);
    assert.deepEqual(Array.from(mean.customdata), [3, 1, 3]);
    assert.deepEqual(Array.from(traces.find(trace => trace.fill === 'tonexty').y),
      [round(4 * MS_TO_KT), null, round(5 * MS_TO_KT)]);
  }
  assert.match(context.bfConfidenceAuto().detail, /model sigma 3\.9 kn/);

  for (const [id, expectedWind] of [
    ['overviewSpeed', [7.8, 9.7]], ['overviewDirection', [180, 180]],
  ]) {
    const markers = graphs.get(id).filter(trace => trace.marker?.symbol === 'diamond');
    assert.deepEqual(Array.from(markers, trace => trace.legendgroup), ['ecmwf', 'archive']);
    assert.deepEqual(Array.from(markers[0].x), ['2026-11-30T09:00:00Z', '2026-11-30T11:00:00Z']);
    assert.deepEqual(Array.from(markers[0].y), expectedWind);
    assert.deepEqual(Array.from(markers[0].customdata), ['2026-11-30 00:00 UTC', '2026-11-30 06:00 UTC']);
    assert.deepEqual(Array.from(markers[1].x), ['2026-11-30T09:00:00Z']);
  }
});


test('ICON-EPS direction ribbon stays continuous through north and preserves gaps', () => {
  let result;
  const context = vm.createContext({
    _ensembleData: {twd: {times: ['01', '02', '03', '04'], p50: [355, 4, null, 8],
      p10_dev: [-12, -10, null, -8], p25_dev: [-4, -2, null, -3],
      p75_dev: [4, 2, null, 3], p90_dev: [12, 10, null, 8]}},
    renderEpsRibbon: (...args) => { result = args; },
  });
  for (const name of ['unwrapWindDirections', '_renderEpsTwdChart']) loadFunction(context, 'forecast.js', name);
  context._renderEpsTwdChart();
  assert.deepEqual(Array.from(result[3]), [355, 364, null, 368]);
  assert.deepEqual(Array.from(result[2], values => Array.from(values)), [
    [343, 354, null, 360], [351, 362, null, 365], [359, 366, null, 371], [367, 374, null, 376],
  ]);
  assert.equal(result[4], true);
});
