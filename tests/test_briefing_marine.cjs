const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = name => readFileSync(path.join(__dirname, '../app/static', name), 'utf8');

class Element {
  constructor() {
    this.children = [];
    this.hidden = false;
    this.style = {};
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  insertRow() { return this.addElement(); }
  insertCell() { return this.addElement(); }
  createTHead() { return this.addElement(); }
  createTBody() { return this.addElement(); }
  createCaption() { return this.addElement(); }
  addElement() {
    const child = new Element();
    this.append(child);
    return child;
  }
}

function setup() {
  const elements = Object.fromEntries([
    'bfTideTable', 'bfCurrentChart', 'bfCurrentMeta', 'bfCurrentStatus', 'bfCurrentLinks',
  ].map(id => [id, new Element()]));
  const range = {startTime: '2026-12-02T10:00:00-03:00', endTime: '2026-12-02T14:00:00Z'};
  const plots = [];
  const context = vm.createContext({
    range,
    URLSearchParams,
    currentLatLon: () => ({lat: -22.925, lon: -43.1433}),
    forecastHoursAhead: () => 48,
    document: {
      getElementById: id => elements[id] || null,
      createElement: () => new Element(),
      addEventListener() {},
      querySelectorAll: () => [],
    },
    Plotly: {purge(chart) { delete chart.data; }},
    LIGHT_LAYOUT: {},
    LIGHT_XAXIS: {},
    LIGHT_YAXIS: title => ({title}),
  });
  vm.runInContext(source('timezone.js'), context);
  vm.runInContext(source('briefing.js'), context);
  vm.runInContext("bfArchivedRange = range; appTime.setLocation({name: 'SSL Rio'});", context);
  context.appTime.plot = (chart, traces, layout) => {
    chart.data = traces;
    plots.push({traces, layout});
  };
  return {context, elements, plots};
}

test('full and crew exports embed the original TideTech briefing PNG', async () => {
  const {context, elements} = setup();
  elements.bfPrintBtn = {textContent: 'Print'};
  elements.bfPrintCrewBtn = {textContent: 'Print crew'};
  context.bfChartAsImg = async () => '';
  context.bfEnsureEnsembleRendered = async () => false;
  context.bfConfidenceAuto = () => null;
  context.bfFetchAndRenderCurrent = async () => {};
  context.bfGetCurrentData = async () => null;
  const time = '2026-12-02T13:00:00Z';
  const png = 'iVBORw0KGgo=';
  context.briefingTideTech = {
    selected: () => true,
    mapsForBriefing: async () => [{time_utc: time, png_b64: png}],
  };
  let html;
  context.window = {
    location: {origin: 'https://wind-validation.invalid'},
    open: () => ({document: {open() {}, write(content) { html = content; }, close() {}}}),
  };
  for (const crew of [false, true]) {
    html = '';
    await context.bfExportPrint(crew);
    assert.ok(html.includes('5 · TideTech current maps'));
    assert.ok(html.includes(`<img src="data:image/png;base64,${png}" alt="TideTech surface current map">`));
  }
});

test('Rio tide table keeps source heights and nearby events across the selected local window', () => {
  const {context, elements} = setup();
  const event = (hour, type, height_m) => ({time_utc: hour + 'Z', type, height_m});
  context._bfRenderCurrentChart({region: 'rio', tide_extremes: [
    event('2026-12-02T15:00:00', 'low', 0.39),
    event('2026-12-02T13:00:00', 'high', 1.17),
    event('2026-12-02T06:00:00', 'high', 1.04),
    event('2026-12-02T11:00:00', 'low', 0.43),
    event('2026-12-02T13:30:00', 'low', null),
  ]});
  const [table, caption] = elements.bfTideTable.children;
  assert.match(table.children[0].textContent, /Ilha Fiscal tide.*Rio/);
  assert.match(caption.textContent, /chart datum/);
  const rows = table.children[2].children;
  assert.deepEqual(rows.map(row => row.children[1].textContent), ['Low water', 'High water', 'Low water']);
  assert.deepEqual(rows.map(row => row.children[2].textContent), ['0.43', '1.17', '0.39']);
  assert.match(rows[1].children[0].children[0].textContent, /10:00/);
  assert.equal(rows[1].children[0].children[0].dateTime, '2026-12-02T13:00:00.000Z');
});

test('Rio current uses native forecast speed and set, leaving slack set unspecified', () => {
  const {context, elements, plots} = setup();
  const tide = {time_utc: '2026-12-02T13:30:00Z', type: 'high', height_m: 1.12};
  context._bfRenderCurrentChart({region: 'rio', tide_extremes: [tide], current: {
    source: 'ADCIRC', interval_minutes: 30,
    hours: [
      {time_utc: '2026-12-02T14:00:00Z', speed_kt: 0.7, direction_deg: 4},
      {time_utc: '2026-12-02T13:00:00Z', speed_kt: 0.5, direction_deg: 358},
      {time_utc: '2026-12-02T12:30:00Z', speed_kt: 2, direction_deg: 120},
      {time_utc: '2026-12-02T10:30:00-03:00', speed_kt: 0, direction_deg: 200},
    ],
  }});
  const [{traces, layout}] = plots;
  assert.deepEqual(Array.from(traces[0].y), [0.5, 0, 0.7]);
  assert.deepEqual(Array.from(traces[1].y), [358, null, 4]);
  assert.equal(traces[1].mode, 'markers');
  assert.equal(layout.xaxis.anchor, 'y2');
  assert.match(elements.bfCurrentMeta.textContent, /ADCIRC.*30 min/);
  assert.equal(elements.bfCurrentChart.hidden, false);
  assert.equal(elements.bfCurrentStatus.hidden, true);

  context._bfRenderCurrentChart({region: 'rio', tide_extremes: [tide], current: {
    hours: [], message: 'No model coverage at this pin.',
  }});
  assert.equal(elements.bfCurrentChart.hidden, true);
  assert.equal(elements.bfCurrentChart.data, undefined);
  assert.equal(elements.bfCurrentStatus.textContent, 'No model coverage at this pin.');
  assert.equal(elements.bfTideTable.hidden, false);
  assert.deepEqual(elements.bfCurrentLinks.children.map(link => link.textContent), [
    'Ilha Fiscal tide source ↗', 'Guanabara Bay current forecast ↗',
  ]);
});

test('Rio current queries the selected UTC instants with padding reserved for tide extremes', () => {
  const {context} = setup();
  const query = new URLSearchParams(context.bfCurrentQuery());
  assert.equal(query.get('start_utc'), '2026-12-02T13:00:00.000Z');
  assert.equal(query.get('end_utc'), '2026-12-02T14:00:00.000Z');
  assert.equal(query.get('tide_padding_hours'), '6');
});

test('The existing hourly current payload still plots outside Rio', () => {
  const {context, elements, plots} = setup();
  context._bfRenderCurrentChart({hours: [
    {time_utc: '2026-12-02T13:30:00Z', speed_kt: 1.2, direction_deg: null},
  ], source: 'SHOM'});
  assert.equal(elements.bfTideTable.hidden, true);
  assert.equal(elements.bfCurrentMeta.textContent, 'SHOM');
  assert.equal(plots[0].traces.length, 1);
  assert.equal(plots[0].layout.xaxis.anchor, 'y');
});
