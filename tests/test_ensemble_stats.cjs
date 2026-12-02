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
    'fcPlotTime', 'overviewComparisonTraces']) loadFunction(context, 'forecast.js', name);
  for (const name of ['renderBriefingEnsembleCharts', 'bfConfidenceAuto']) loadFunction(context, 'briefing.js', name);

  const overview = context.overviewComparisonTraces(models, 1, true);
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
    assert.deepEqual(Array.from(markers[0].y, value => +value.toFixed(1)), expectedWind);
    assert.deepEqual(Array.from(markers[0].customdata), ['2026-11-30 00:00 UTC', '2026-11-30 06:00 UTC']);
    assert.deepEqual(Array.from(markers[1].x), ['2026-11-30T09:00:00Z']);
  }
});


function renderEps(data, models = []) {
  const plots = new Map();
  const context = vm.createContext({
    _ensembleData: data, forecastData: {models}, MS_TO_KT: 1.94384,
    document: {getElementById: id => ({id})},
    LIGHT_LAYOUT: {}, LIGHT_XAXIS: {}, LIGHT_YAXIS: title => ({title}),
    overviewModelName: model => model.provider,
    fcLocalPlot: (element, traces, layout) => plots.set(element.id, {traces, layout}),
  });
  vm.runInContext(source('timezone.js'), context);
  for (const name of ['fcPlotTime', 'unwrapWindDirections', 'renderEpsBoxes', '_renderEpsTwsChart', '_renderEpsTwdChart']) {
    loadFunction(context, 'forecast.js', name);
  }
  if (data.tws) context._renderEpsTwsChart();
  if (data.twd) context._renderEpsTwdChart();
  return plots;
}

test('ICON-EPS speed uses reported whiskers and quartiles at native half-hour slots', () => {
  const times = ['2026-12-02T13:00:00Z', '2026-12-02T10:30:00-03:00', '2026-12-02T14:00:00Z'];
  const data = {model: 'icon_global', tws: {times, p10: [4, 5, null], p25: [6, 8, null],
    p50: [10, 11, null], p75: [11, 12, null], p90: [14, 16, null]}};
  const wrf = {model_id: 'wrf_rio', provider: 'WRF 1 km', comparison_only: true, hours: [{time_utc: times[0], ws_ms: 20}]};
  const icon = {model_id: 'icon_global', provider: 'ICON Global', hours: [{time_utc: times[0], ws_ms: 4}]};
  const {traces} = renderEps(data, [wrf, icon]).get('fcIconEpsTwsChart');
  const box = traces.find(trace => trace.type === 'box');
  assert.deepEqual(Array.from(box.x), times.slice(0, 2).map(Date.parse));
  assert.equal(box.width, 30 * 60_000 * .54);
  assert.deepEqual(Array.from(box.lowerfence), [4, 5]);
  assert.deepEqual(Array.from(box.q1), [6, 8]);
  assert.deepEqual(Array.from(box.median), [10, 11]);
  assert.deepEqual(Array.from(box.q3), [11, 12]);
  assert.deepEqual(Array.from(box.upperfence), [14, 16]);
  assert.ok(traces.some(trace => trace.name === 'ICON Global (det.)'));
});

test('ICON-EPS direction boxes use unwrapped true medians and keep an archive mean distinct', () => {
  const times = ['13:00', '14:00', '15:00', '16:00'].map(time => '2026-12-02T' + time + ':00Z');
  const {traces, layout} = renderEps({twd: {times, p50: [355, 4, null, 8],
    p10_dev: [-12, -10, null, -8], p25_dev: [-4, -2, null, 3], p50_dev: [2, 1, null, null],
    p75_dev: [4, 2, null, 8], p90_dev: [12, 10, null, 12]}}).get('fcIconEpsTwdChart');
  const box = traces.find(trace => trace.type === 'box');
  assert.deepEqual(Array.from(box.median), [357, 365]);
  assert.deepEqual(Array.from(box.lowerfence), [343, 354]);
  assert.deepEqual(Array.from(box.upperfence), [367, 374]);
  assert.deepEqual(Array.from(box.x), times.slice(0, 2).map(Date.parse));
  assert.match(traces[1].customdata[1], /Median 5°/);
  assert.equal(traces[2].name, 'Circular mean (archive)');
  assert.deepEqual(Array.from(traces[2].y), [368]);
  assert.equal(layout.shapes.at(-1).y0, 371);
  assert.equal(layout.shapes.at(-1).y1, 376);
  assert.ok(layout.yaxis.ticktext.includes('0°'));
});
