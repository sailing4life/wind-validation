const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

function load(file, names, context) {
  const script = readFileSync(join(__dirname, '../app/static', file), 'utf8');
  for (const name of names) {
    const start = script.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, name);
    vm.runInContext(script.slice(start, script.indexOf('\n}', start) + 2), context);
  }
  return context;
}

test('station charts and matched-vector errors use station forecasts, with no pin fallback', () => {
  const analysis = load('app.js', ['stationAnalysisChartSeries', 'stationAnalysisMetrics'], vm.createContext({}));
  const station = {points: [
    {time_utc: '2026-12-02T09:00:00Z', obs_ws_ms: 5, obs_wd_deg: 359, wrf_rio: 5, model_wd_deg: {wrf_rio: 1}},
    {time_utc: '2026-12-02T10:00:00Z', obs_ws_ms: 6, obs_wd_deg: 220, wrf_rio: 8},
  ]};
  const source = [{model_id: 'wrf_rio', points: [{model_ws_ms: 99}]}, {model_id: 'ifs'}];
  const [wrf, ifs] = analysis.stationAnalysisChartSeries(station, source);
  assert.equal(wrf.points[0].model_ws_ms_obs, 5);
  assert.equal(wrf.points[0].model_wd_deg_obs, 1);
  assert.equal(wrf.points[1].model_wd_deg_obs, undefined);
  assert.equal(ifs.points[0].model_ws_ms_obs, undefined);
  assert.equal(analysis.stationAnalysisMetrics(wrf).n_samples, 1);
  assert.ok(Math.abs(analysis.stationAnalysisMetrics(wrf).vector_rmse_uv - 0.174524) < 1e-6);
  assert.equal(analysis.stationAnalysisMetrics(ifs).n_samples, 0);
});

test('both plots follow the selected station and direction differences cross north by the shortest signed angle', () => {
  const nodes = {speedLabel: {}, dirLabel: {}, analysisChartTitle: {}};
  const plots = [];
  const ctx = vm.createContext({
    document: {getElementById: id => nodes[id]},
    currentAnalysisSeries: () => [{model_id: 'wrf', points: [
      {time_utc: '2026-12-02T09:00:00Z', obs_ws_ms: 4, obs_wd_deg: 359, model_ws_ms: 1, model_ws_ms_obs: 6, model_wd_deg_obs: 1},
      {time_utc: '2026-12-02T10:00:00Z', obs_ws_ms: 5, obs_wd_deg: 1, model_ws_ms: 2, model_ws_ms_obs: 4, model_wd_deg_obs: 359},
    ]}],
    analysisTimelinePoints: series => series[0].points,
    analysisStationId: 'SBRJ', analysisStationLabel: () => 'Santos Dumont',
    selectedModels: new Set(['wrf']), analysisMode: 'obs', querySource: 'point',
    runBtn: {disabled: false}, updateChartStatus() {}, errorMode: false,
    MS_TO_KT: 1.94384, timePlot: {}, dirPlot: {},
    analysisChartLine: (series, vals) => ({vals}),
    drawLineChart: (...args) => plots.push(args),
    drawScatterChart: (...args) => plots.push(args),
  });
  load('forecast.js', ['fcDirectionShift'], ctx);
  load('app.js', ['drawCharts'], ctx);
  ctx.drawCharts();
  assert.equal(nodes.analysisChartTitle.textContent, 'Observed vs Forecast · Santos Dumont');
  assert.deepEqual(Array.from(plots[0][3][0].vals), [6 * 1.94384, 4 * 1.94384]);
  assert.deepEqual(Array.from(plots[1][3][0].vals), [1, 359]);
  assert.equal(plots[0][5].observationDots, true);
  ctx.errorMode = true;
  ctx.drawCharts();
  assert.deepEqual(Array.from(plots[2][3][0].vals), [2 * 1.94384, -1.94384]);
  assert.deepEqual(Array.from(plots[3][3][0].vals), [2, -2]);
});

test('station observations stay on the loaded time axis when model forecasts are missing', () => {
  const points = [
    {time_utc: '2026-12-01T22:00:00Z', obs_ws_ms: null},
    {time_utc: '2026-12-01T23:00:00Z', obs_ws_ms: 0},
    {time_utc: '2026-12-02T00:00:00Z', obs_ws_ms: null},
    {time_utc: '2026-12-02T01:00:00Z', obs_wd_deg: 180},
  ];
  const chartStatus = {};
  const ctx = vm.createContext({
    querySource: 'point', analysisStationId: 'RJ-4', selectedModels: new Set(),
    chartStatus, latestStationSeries: [{station_id: 'RJ-4', points}],
    currentAnalysis: {observation_points: [{station_id: 'RJ-4', time_utc: '2026-12-02T01:51:00Z'}]},
    Date: {now: () => Date.parse('2026-12-02T07:30:00Z')},
    appTime: {parse: time => new Date(time), format: time => time.slice(11, 16)},
  });
  load('app.js', ['analysisTimelinePoints', 'updateChartStatus'], ctx);
  assert.equal(ctx.analysisTimelinePoints([]), points);
  ctx.updateChartStatus([], points);
  assert.match(chartStatus.textContent, /2 hours with wind readings · 23:00 → 01:00/);
  assert.match(chartStatus.textContent, /No enabled forecast at this station/);
  assert.doesNotMatch(chartStatus.textContent, /ago/);
});

test('an edited history duration asks to reload while the loaded duration stays authoritative', () => {
  const nodes = {analysisCustomHours: {}, analysisHistoryStatus: {}};
  const ctx = vm.createContext({
    document: {getElementById: id => nodes[id]},
    hoursBackInput: {value: '72'},
    analysisHistoryPreset: {},
    loadedAnalysisHours: 48,
  });
  load('app.js', ['refreshAnalysisHistoryControls'], ctx);
  ctx.refreshAnalysisHistoryControls();
  assert.equal(ctx.analysisHistoryPreset.value, '72');
  assert.equal(nodes.analysisCustomHours.hidden, true);
  assert.equal(ctx.loadedAnalysisHours, 48);
  assert.match(nodes.analysisHistoryStatus.textContent, /Run analysis/);
  ctx.hoursBackInput.value = '36';
  ctx.loadedAnalysisHours = 36;
  ctx.refreshAnalysisHistoryControls();
  assert.equal(ctx.analysisHistoryPreset.value, 'custom');
  assert.equal(nodes.analysisCustomHours.hidden, false);
  assert.equal(nodes.analysisHistoryStatus.textContent, '');
});
