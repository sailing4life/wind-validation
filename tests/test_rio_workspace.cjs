const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const rio = {id: 7, name: 'SSL rio', lat: -22.93, lon: -43.16};

function setup() {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.value = '';
      this.content = '';
      this.children = [];
      this.handlers = new Map();
    }
    get textContent() { return this.content + this.children.map(child => child.textContent).join(' '); }
    set textContent(value) { this.content = value; this.children = []; }
    append(...children) { this.children.push(...children); }
    replaceChildren() { this.textContent = ''; }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    click() { this.handlers.get('click')(); }
    reportValidity() {}
  }

  class TestDate extends Date {
    static now() { return Date.parse('2026-12-07T01:00:00Z'); }
  }

  const ids = ['Controls', 'RaceDate', 'RaceFrom', 'RaceTo', 'RaceApply', 'RaceClear',
    'RaceStatus', 'RaceForecast', 'RaceForecastContent'];
  const elements = Object.fromEntries(ids.map(key => [key, new Element(key)]));
  const storage = new Map();
  const events = [];
  const context = vm.createContext({
    Date: TestDate,
    document: {
      getElementById: id => elements[id.slice(3)],
      createElement: tag => new Element(tag),
      dispatchEvent: event => events.push(event),
    },
    localStorage: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    CustomEvent: class {
      constructor(type, {detail}) { this.type = type; this.detail = detail; }
    },
  });
  for (const file of ['timezone.js', 'rio.js']) {
    vm.runInContext(readFileSync(path.join(__dirname, '../app/static', file), 'utf8'), context);
  }
  context.location = rio;
  vm.runInContext('appTime.setLocation(location); renderRioLocation(location);', context);
  return {elements, context, events};
}

function apply(elements, date, from, to) {
  elements.RaceDate.value = date;
  elements.RaceFrom.value = from;
  elements.RaceTo.value = to;
  elements.RaceApply.click();
}

test('Rio defaults to its calendar date and an entered window survives the UTC display toggle', () => {
  const {context, elements, events} = setup();
  assert.equal(elements.RaceDate.value, '2026-12-06');
  assert.equal(context.rioRaceWindow(), null);
  vm.runInContext("appTime.setMode('utc')", context);
  apply(elements, '2026-12-07', '13:10', '16:00');
  assert.equal(context.rioRaceWindow().start, '2026-12-07T16:10:00.000Z');
  assert.equal(context.rioRaceWindow().end, '2026-12-07T19:00:00.000Z');
  assert.match(elements.RaceStatus.textContent, /16:10.*19:00.*UTC/);
  assert.equal(events.at(-1).type, 'rio-race-window-change');
  assert.equal(events.at(-1).detail.start, context.rioRaceWindow().start);
  vm.runInContext("appTime.setMode('location')", context);
  assert.match(elements.RaceStatus.textContent, /13:10.*16:00.*Rio/);
  assert.equal(elements.RaceFrom.value, '13:10');
});

test('an overnight race window restores only for the same site and can be cleared', () => {
  const {context, elements, events} = setup();
  apply(elements, '2026-12-31', '23:00', '01:00');
  assert.equal(context.rioRaceWindow().start, '2027-01-01T02:00:00.000Z');
  assert.equal(context.rioRaceWindow().end, '2027-01-01T04:00:00.000Z');
  context.renderRioLocation({...rio, id: 8});
  assert.equal(context.rioRaceWindow(), null);
  context.renderRioLocation({id: 3, lat: 52, lon: 5});
  assert.equal(elements.Controls.hidden, true);
  assert.equal(elements.RaceForecast.hidden, true);
  context.renderRioLocation(rio);
  assert.equal(elements.RaceFrom.value, '23:00');
  assert.equal(context.rioRaceWindow().end, '2027-01-01T04:00:00.000Z');
  apply(elements, '2026-12-31', '23:00', '23:00');
  assert.match(elements.RaceStatus.textContent, /Enter a valid race date/);
  assert.equal(context.rioRaceWindow().end, '2027-01-01T04:00:00.000Z');
  elements.RaceClear.click();
  assert.equal(context.rioRaceWindow(), null);
  assert.equal(events.at(-1).detail, null);
  assert.equal(elements.RaceDate.value, '2026-12-06');
});

test('model comparison uses common timestamps, shows missing and archived sources, and detects a persistent turn across north', () => {
  const {context, elements} = setup();
  apply(elements, '2026-12-07', '13:00', '16:00');
  function hour(hour, ws_ms, wd_deg, gust_ms = null) {
    return {time_utc: `2026-12-07T${hour}:00:00Z`, ws_ms, wd_deg, gust_ms};
  }
  const data = {models: [
    {model_id: 'ecmwf_global', run_time_utc: '2026-12-07T06:00:00Z', hours: [
      hour(16, 3, 350), hour(17, 4, 20), hour(18, 5, 25), hour(19, 10, 150, 18),
    ]},
    {model_id: 'gfs_global', hours: [hour(16, 6, 130, 8), hour(17, 6, 140), hour(18, 6, 145)]},
  ], archive_fallbacks: [{model_id: 'gfs_global', fetched_at_utc: '2026-12-07T05:00:00Z'}]};
  context.renderRioForecast(data);
  const summary = elements.RaceForecastContent.textContent;
  assert.match(summary, /3 common forecast times/);
  assert.match(summary, /5\.8–9\.7/);
  assert.match(summary, /350° → 25°/);
  assert.match(summary, /30° veers.*14:00/);
  assert.match(summary, /Run.*03:00/);
  assert.match(summary, /Archive fetched.*02:00/);
  assert.match(summary, /15\.6/);
  assert.match(summary, /ICON Global.*Forecast unavailable/);
  assert.doesNotMatch(summary, /19\.4|35\.0/);

  apply(elements, '2026-12-08', '13:00', '16:00');
  assert.equal(context.rioRaceForecastContext().status, 'outside');
  assert.match(elements.RaceForecastContent.textContent, /No loaded wind forecast has values in the selected race window/);
  assert.ok(elements.RaceForecastContent.children.every(child => child.tag === 'p'));
});

test('a saved historical window stays available for briefs but does not control the live forecast', () => {
  const {context, elements} = setup();
  apply(elements, '2026-12-05', '13:00', '16:00');
  const historical = {model_id: 'gfs_global', hours: [{time_utc: '2026-12-05T17:00:00Z', ws_ms: 5}]};
  context.renderRioForecast({models: [historical]});
  assert.equal(context.rioRaceWindow().start, '2026-12-05T16:00:00.000Z');
  assert.equal(context.rioRaceForecastContext(historical).active, null);
  assert.equal(context.rioRaceForecastContext().status, 'past');
  assert.match(elements.RaceStatus.textContent, /saved race window has ended/);
  assert.match(elements.RaceForecastContent.textContent, /Choose new race times/);
  assert.equal(elements.RaceDate.value, '2026-12-05');
});

test('forecast context requires a sampled wind value in the window for the selected model', () => {
  const {context, elements} = setup();
  apply(elements, '2026-12-07', '13:15', '13:30');
  assert.equal(context.rioRaceForecastContext().status, 'unavailable');
  const sparse = {model_id: 'gfs_global', hours: [
    {time_utc: '2026-12-07T16:00:00Z', ws_ms: 3},
    {time_utc: '2026-12-07T16:15:00Z', ws_ms: null},
    {time_utc: '2026-12-07T17:00:00Z', ws_ms: 5},
  ]};
  const covered = {model_id: 'wrf_rio', hours: [{time_utc: '2026-12-07T16:30:00Z', ws_ms: 0}]};
  context.renderRioForecast({models: [sparse, covered]});
  assert.equal(context.rioRaceForecastContext().active.end, '2026-12-07T16:30:00.000Z');
  assert.equal(context.rioRaceForecastContext(covered).status, 'active');
  assert.equal(context.rioRaceForecastContext(sparse).status, 'outside');
});
