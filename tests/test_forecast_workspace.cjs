// node --test tests/test_forecast_workspace.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function sourceFunction(file, name) {
  const source = readFileSync(path.join(__dirname, '../app/static', file), 'utf8');
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}

test('Overview includes the native half-hour slots and keeps pin values at equivalent UTC times', () => {
  const ctx = vm.createContext({fcPlotTime: iso => Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : null});
  vm.runInContext(sourceFunction('forecast.js', 'overviewTimelineHours'), ctx);
  const first = {time_utc: '2026-12-02T11:00:00-03:00', ws_ms: 5};
  const last = {time_utc: '2026-12-02T15:00:00Z', ws_ms: 7};
  const hours = ctx.overviewTimelineHours({hours: [last, first]}, [
    '2026-12-02T14:30:00Z', '2026-12-02T14:00:00Z', '2026-12-02T11:30:00-03:00', 'invalid',
  ]);
  assert.deepEqual(Array.from(hours, h => [h.time_utc, h.ws_ms]), [
    [first.time_utc, 5], ['2026-12-02T14:30:00Z', undefined], [last.time_utc, 7],
  ]);
});

test('Overview auto range focuses the race with context and allows a full forecast view', () => {
  const ctx = vm.createContext({fcPlotTime: Date.parse});
  vm.runInContext(sourceFunction('forecast.js', 'overviewForecastRange'), ctx);
  const time = hour => '2026-12-02T' + String(hour).padStart(2, '0') + ':00:00Z';
  const times = [time(4), time(23)];
  const race = {start: time(14), end: time(16)};
  const now = Date.parse(time(8));
  assert.deepEqual(Array.from(ctx.overviewForecastRange(times, 'auto', race, now)), [Date.parse(time(12)), Date.parse(time(18))]);
  assert.deepEqual(Array.from(ctx.overviewForecastRange(times, '24', race, now)), [now, Date.parse(time(23))]);
  assert.equal(ctx.overviewForecastRange(times, 'all', race, now), null);
});

test('race chart compares directions across north and preserves the run marker provenance', () => {
  const ctx = vm.createContext({fcPlotTime: Date.parse});
  for (const name of ['unwrapWindDirections', 'overviewVisibleValues', 'overviewDirectionScale']) {
    vm.runInContext(sourceFunction('forecast.js', name), ctx);
  }
  const x = ['2026-12-02T15:00:00Z', '2026-12-02T15:30:00Z', '2026-12-02T16:00:00Z'];
  const global = {x, y: [356, null, 2], yaxis: 'y2', legendgroup: 'gfs'};
  const wrf = {x, y: [4, 10, 6], yaxis: 'y2', legendgroup: 'wrf'};
  const run = {x: [x[1]], y: [10], customdata: ['00Z'], marker: {symbol: 'diamond'}, yaxis: 'y2', legendgroup: 'wrf'};
  const result = ctx.overviewDirectionScale([wrf, global, run], x.filter((_, i) => i !== 1).map(Date.parse));
  assert.deepEqual(Array.from(result.traces[0].y), [4, 10, 6]);
  assert.deepEqual(Array.from(result.traces[1].y), [-4, null, 2]);
  assert.deepEqual(Array.from(result.traces[2].y), [10]);
  assert.deepEqual(Array.from(result.traces[2].customdata[0]), ['00Z', 10]);
  assert.deepEqual(Array.from(result.axis.ticktext), ['345°', '0°', '15°']);
});

test('Wind models are enabled initially and the calibrated blend starts as a separate opt-in', () => {
  const box = {checked: false};
  const models = [{model_id: 'gfs_global'}, {model_id: 'wrf_333m', comparison_only: true}];
  const blend = {hours: [{}]};
  const ctx = vm.createContext({overviewWindModels: () => models, forecastData: {blend},
    overviewHiddenModelIds: new Set(), document: {getElementById: () => box}});
  vm.runInContext(sourceFunction('forecast.js', 'overviewVisibleWindSeries'), ctx);
  assert.deepEqual(Array.from(ctx.overviewVisibleWindSeries().models), models);
  assert.equal(ctx.overviewVisibleWindSeries().blend, null);
  ctx.overviewHiddenModelIds.add('gfs_global');
  box.checked = true;
  assert.deepEqual(Array.from(ctx.overviewVisibleWindSeries().models), [models[1]]);
  assert.equal(ctx.overviewVisibleWindSeries().blend, blend);
});

test('Raw model curves mark all native samples and keep adjustments out of model comparison', () => {
  const ctx = vm.createContext({fcPlotTime: () => null, comparisonSeriesLabel: () => 'WRF 333 m',
    forecastRunMarkers: () => []});
  vm.runInContext(sourceFunction('forecast.js', 'forecastWindTraces'), ctx);
  const hours = [
    {time_utc: '2026-12-02T14:00:00Z', ws_ms: 5.13, corrected_ws_ms: 8, gust_ms: 6, wd_deg: 350},
    {time_utc: '2026-12-02T14:30:00Z', ws_ms: null, corrected_ws_ms: 7, gust_ms: null, wd_deg: null},
  ];
  const [speed, direction, gust] = ctx.forecastWindTraces({model_id: 'wrf_333m', hours},
    {color: '#16a34a', factor: 2, gusts: true});
  assert.equal(speed.name, 'WRF 333 m');
  assert.equal(speed.mode, 'lines+markers');
  assert.equal(speed.line.shape, 'linear');
  assert.deepEqual(Array.from(speed.x), hours.map(hour => hour.time_utc));
  assert.deepEqual(Array.from(speed.y), [10.26, null]);
  assert.deepEqual(Array.from(direction.y), [350, null]);
  assert.deepEqual(Array.from(gust.y), [12, null]);
  assert.equal(gust.line.dash, 'dash');
});

test('briefing accepts UTC, explicit offsets and legacy timestamps without shifting instants', () => {
  const ctx = vm.createContext({});
  vm.runInContext(sourceFunction('briefing.js', 'bfParseUtc'), ctx);
  const expected = Date.parse('2026-09-22T10:00:00Z');
  for (const value of ['2026-09-22T10:00:00Z', '2026-09-22T10:00:00+00:00',
    '2026-09-22T12:00:00+02:00', '2026-09-22T05:00:00-0500', '2026-09-22T10:00:00']) {
    assert.equal(ctx.bfParseUtc(value).getTime(), expected, value);
  }
});

test('briefing filters by instants across offset formats and allows the first hour as the end', () => {
  const fields = {bfRangeStart: {value: '0'}, bfRangeEnd: {value: '0'}};
  const ctx = vm.createContext({document: {getElementById: id => fields[id]}, forecastData: {
    models: [{hours: [{time_utc: '2026-09-22T10:00:00Z'}, {time_utc: '2026-09-22T11:00:00Z'}]}],
  }});
  for (const name of ['bfParseUtc', 'bfGetRangeTimes', 'bfFilterHours']) vm.runInContext(sourceFunction('briefing.js', name), ctx);
  const rows = [{time_utc: '2026-09-22T12:00:00+02:00'}, {time_utc: '2026-09-22T13:00:00+02:00'}];
  assert.deepEqual(ctx.bfFilterHours(rows), [rows[0]]);
});

test('Rio briefing selects native wind maps independently for both WRF resolutions', () => {
  const selector = {value: ''};
  const fields = {bfModelOverride: selector};
  const fine = {model_id: 'wrf_333m', provider: 'WRF 333 m', native_grib_id: 'fine-archive'};
  const coarse = {model_id: 'wrf_rio', provider: 'WRF 1 km', native_grib_id: 'coarse-archive'};
  const other = {model_id: 'gfs_global'};
  const forecastData = {models: [fine, coarse, other]};
  const ctx = vm.createContext({document: {getElementById: id => fields[id]}, forecastData,
    _winnerModelId: 'gfs_global', bfRegionIsRio: () => true,
  });
  for (const name of ['bfGetActiveModel', 'bfNativeWindmapModel', 'bfModelLabel']) {
    vm.runInContext(sourceFunction('briefing.js', name), ctx);
  }
  assert.equal(ctx.bfModelLabel(fine), 'WRF 333 m');
  assert.equal(ctx.bfModelLabel(coarse), 'WRF 1 km');
  assert.equal(ctx.bfModelLabel(other), 'gfs_global');
  assert.equal(ctx.bfNativeWindmapModel(), 'wrf_grib_coarse-archive');
  selector.value = 'wrf_333m';
  assert.equal(ctx.bfNativeWindmapModel(), 'wrf_grib_fine-archive');
  selector.value = 'wrf_rio';
  assert.equal(ctx.bfNativeWindmapModel(), 'wrf_grib_coarse-archive');
  forecastData.models = [fine, other];
  assert.equal(ctx.bfNativeWindmapModel(), null);
  selector.value = '';
  assert.equal(ctx.bfNativeWindmapModel(), 'wrf_grib_fine-archive');
  selector.value = 'gfs_global';
  assert.equal(ctx.bfNativeWindmapModel(), null);
  selector.value = 'upload_other';
  assert.equal(ctx.bfNativeWindmapModel(), 'upload_other');
});

test('direction curves keep both sides of north without drawing a 358 degree turn', () => {
  const ctx = vm.createContext({MS_TO_KT: 1.94384});
  vm.runInContext(sourceFunction('forecast_workspace.js', 'forecastDetailTrace'), ctx);
  const points = [{time_utc: 'a', direction: 359, speed: 5}, {time_utc: 'b', direction: 1, speed: 6}];
  const direction = ctx.forecastDetailTrace(points, 'direction', 'Observed', 'green', true);
  assert.deepEqual(Array.from(direction.y), [359, null, 1]);
  assert.deepEqual(Array.from(direction.x), ['a', 'b', 'b']);
  assert.equal(ctx.forecastDetailTrace(points, 'speed', 'Observed', 'green').y[0], 9.7192);
});

test('station drilldown compares only the selected station and selected model', async () => {
  const fields = {fcDetailModel: {value: 'icon'}, fcDetailStatus: {textContent: ''}};
  const time = '2026-11-29T10:00:00Z';
  let plotted;
  const ctx = vm.createContext({MS_TO_KT: 1.94384, forecastDetailStation: null, _winnerModelId: 'icon',
    document: {getElementById: id => fields[id]},
    _forecastValidation: {station_series: [
      {station_id: 'B', points: [{time_utc: time, obs_ws_ms: 99, icon: 99}]},
      {station_id: 'A', points: [{time_utc: time, obs_ws_ms: 5, obs_wd_deg: 270, icon: 6, model_wd_deg: {icon: 280}}]},
    ]}, plotForecastDetail: (speed, direction) => { plotted = {speed, direction}; },
    openForecastDetail() {}, forecastStationModels() {},
  });
  for (const name of ['forecastDetailTrace', 'forecastStationHistoryWindow', 'renderForecastStation']) {
    vm.runInContext(sourceFunction('forecast_workspace.js', name), ctx);
  }
  vm.runInContext('async ' + sourceFunction('forecast_workspace.js', 'openForecastStation'), ctx);
  await ctx.openForecastStation('A');
  assert.equal(plotted.speed[0].y[0], 5 * 1.94384);
  assert.equal(plotted.speed[1].y[0], 6 * 1.94384);
  assert.equal(plotted.direction[0].y[0], 270);
  assert.equal(plotted.direction[1].y[0], 280);
  await ctx.openForecastStation('A', {points: [
    {time_utc: '2026-11-29T11:00:00Z', obs_ws_ms: 7, obs_wd_deg: 200},
    {time_utc: '2026-11-29T11:30:00Z', obs_ws_ms: 8, obs_wd_deg: 220},
  ]});
  assert.deepEqual(Array.from(plotted.speed[0].y), [5, 7, 8].map(speed => speed * 1.94384));
  ctx._forecastValidation.station_series = [];
  ctx._forecastValidation.observation_points = [{station_id: 'A', time_utc: time, ws_ms: 5, wd_deg: 270}];
  await ctx.openForecastStation('A');
  assert.equal(plotted.speed[0].y[0], 5 * 1.94384);
  assert.equal(plotted.speed[1].y.length, 0, 'missing station forecasts must not be replaced by a pin forecast');
  assert.match(fields.fcDetailStatus.textContent, /No archived forecast history/);
});

test('Overview station history remains a 12-hour window when Analysis loads two days', () => {
  const ctx = vm.createContext({});
  vm.runInContext(sourceFunction('forecast_workspace.js', 'forecastStationHistoryWindow'), ctx);
  const point = time_utc => ({time_utc});
  const older = point('2026-11-29T00:00:00Z');
  const before = point('2026-11-30T04:29:00Z');
  const boundary = point('2026-11-30T04:30:00Z');
  const latest = point('2026-11-30T13:30:00-03:00');
  const result = ctx.forecastStationHistoryWindow([older, boundary], [before, latest]);
  assert.deepEqual(Array.from(result.series), [boundary]);
  assert.deepEqual(Array.from(result.observations), [latest]);
});

test('map time uses the nearest native forecast time and commits only on selection', () => {
  const values = {
    overviewForecastTime: {setAttribute() {}}, overviewMapTime: {}, overviewPinWind: {},
  };
  const moves = [];
  const first = '2026-12-02T15:00:00Z';
  const half = '2026-12-02T15:30:00Z';
  const ctx = vm.createContext({
    MS_TO_KT: 1.94384,
    overviewHours: [{time_utc: first}, {time_utc: half, ws_ms: 5, wd_deg: 120}],
    overviewHour: first,
    document: {getElementById: id => values[id]},
    appTime: {label: () => 'Rio time'},
    fcPlotTime: value => Number.isFinite(value) ? value : Date.parse(value),
    fcLocalTime: value => value,
    mastheadFactor: () => 1,
    overviewMap: {setForecastHour: (...args) => moves.push(args)},
  });
  for (const name of ['closestOverviewHour', 'publishOverviewMapTime', 'setOverviewHour', 'selectOverviewChartHour']) {
    vm.runInContext(sourceFunction('forecast.js', name), ctx);
  }
  ctx.setOverviewHour(1, {syncMap: false});
  assert.equal(values.overviewMapTime.value, half);
  assert.equal(moves.length, 0);
  assert.equal(ctx.overviewHour, first);
  ctx.selectOverviewChartHour({points: [{x: Date.parse(half) - 60_000}]});
  assert.deepEqual(moves, [[half, true]]);
  assert.equal(ctx.overviewHour, half);
  assert.equal(values.overviewPinWind.value, '9.7 kt · 120°');
});


test('Forecast Change shows real WRF initialization times rather than the polling timestamps', () => {
  const calls = [];
  const ctx = vm.createContext({
    _forecastComparison: {
      previous_computed_at_utc: '17:20',
      current_computed_at_utc: '17:30',
      models: [{model_id: 'wrf_rio', previous_run_time_utc: '03:00', current_run_time_utc: '09:00', hours: []}],
    },
    forecastDetailStation: null, document: {getElementById: () => ({})},
    fcLocalTime: time => time, openForecastDetail: (...args) => calls.push(args),
    forecastDetailTrace: () => ({}), plotForecastDetail: () => {},
  });
  vm.runInContext(sourceFunction('forecast_workspace.js', 'openForecastChange'), ctx);
  ctx.openForecastChange('wrf_rio');
  assert.match(calls[0][2], /Previous: 03:00 · Latest: 09:00. Model initialization times/);
  assert.doesNotMatch(calls[0][2], /17:(20|30)/);
});

test('Forecast Change labels unknown cycles as saved forecasts with model-specific times', () => {
  const calls = [];
  const ctx = vm.createContext({
    _forecastComparison: {
      previous_computed_at_utc: '17:20',
      current_computed_at_utc: '17:30',
      models: [{model_id: 'gfs_global', previous_computed_at_utc: '16:00', current_computed_at_utc: '16:10', hours: []}],
    },
    forecastDetailStation: null, document: {getElementById: () => ({})},
    fcLocalTime: time => time, openForecastDetail: (...args) => calls.push(args),
    forecastDetailTrace: () => ({}), plotForecastDetail: () => {},
  });
  vm.runInContext(sourceFunction('forecast_workspace.js', 'openForecastChange'), ctx);
  ctx.openForecastChange('gfs_global');
  assert.match(calls[0][2], /Previous: 16:00 · Latest: 16:10. Saved forecast times; model cycles unavailable/);
});
