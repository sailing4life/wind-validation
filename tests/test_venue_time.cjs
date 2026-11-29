const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  const plots = [];
  const relayouts = [];
  const context = vm.createContext({
    Plotly: {
      newPlot: (target, traces, layout) => {
        plots.push({traces, layout});
        return Promise.resolve(target);
      },
      relayout: (_, layout) => relayouts.push(layout),
    },
  });
  const source = readFileSync(path.join(__dirname, '../app/static/timezone.js'), 'utf8');
  return {appTime: vm.runInContext(source + '\nappTime', context), plots, relayouts};
}

test('the existing SSL rio name selects race time and handles the UTC date rollover', () => {
  const {appTime} = setup();
  const originalZone = appTime.zone();
  appTime.setLocation({name: 'SSL rio'});
  assert.equal(appTime.zone(), 'America/Sao_Paulo');
  assert.match(appTime.format('2026-12-07T16:00:00Z'), /13:00/);
  assert.match(appTime.format('2026-12-07T01:00:00Z'), /06 Dec.*22:00/);

  appTime.setMode('utc');
  assert.match(appTime.format('2026-12-07T01:00:00Z'), /07 Dec.*01:00/);
  assert.equal(appTime.locationZone(), 'America/Sao_Paulo');
  appTime.setMode('location');
  appTime.setLocation({name: 'Europe', lat: 52, lon: 4});
  assert.equal(appTime.zone(), originalZone);
});

test('UTC timestamps, source offsets and dates without zones represent the same instant', () => {
  const {appTime} = setup();
  const expected = Date.parse('2026-12-07T16:00:00Z');
  for (const value of ['2026-12-07T16:00:00Z', '2026-12-07T13:00:00-03:00', '2026-12-07T16:00:00', '2026-12-07 16:00:00']) {
    assert.equal(appTime.parse(value).getTime(), expected);
  }
});

test('Plotly uses UTC positions across a daylight-saving fold and shows the selected local offset', async () => {
  const {appTime, plots, relayouts} = setup();
  const handlers = {};
  const graph = {on: (event, handler) => {handlers[event] = handler;}};
  appTime.setLocation({time_zone: 'Europe/Amsterdam'});
  const x = ['2026-10-25T00:30:00Z', '2026-10-25T02:30:00+01:00'];
  await appTime.plot(graph, [{type: 'scatter', x, y: [5, 6]}], {}, {});
  assert.equal(plots[0].traces[0].x[1] - plots[0].traces[0].x[0], 3600000);
  assert.match(plots[0].traces[0].hovertext[0], /02:30 GMT\+2/);
  assert.match(plots[0].traces[0].hovertext[1], /02:30 GMT\+1/);
  assert.match(plots[0].layout.xaxis.title.text, /Europe\/Amsterdam/);
  assert.ok(plots[0].layout.xaxis.ticktext.some(label => label.includes('02:30')));

  handlers.plotly_relayout({'xaxis.range[0]': '2026-10-25 00:45:00', 'xaxis.range[1]': '2026-10-25 01:15:00'});
  assert.equal(relayouts.length, 1);
  assert.ok(relayouts[0]['xaxis.tickvals'].every(time => time >= Date.parse('2026-10-25T00:45:00Z')));
});
