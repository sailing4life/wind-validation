const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(fetch) {
  const byId = {};
  const images = [];
  const radarLayers = [];
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.handlers = new Map();
    }
    set id(value) { byId[value] = this; }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    setAttribute() {}
    append(element) { this.children.push(element); }
    prepend(element) { this.children.unshift(element); }
    querySelector(tag) { return this.children.find(element => element.tag === tag); }
    dispatch(type) { this.handlers.get(type)(); }
  }

  const panel = new Element('section');
  panel.id = 'overviewImagery';
  const context = vm.createContext({
    document: {
      getElementById: id => byId[id],
      createElement(tag) {
        const element = new Element(tag);
        if (tag === 'img') images.push(element);
        return element;
      },
      addEventListener() {},
    },
    setInterval() {},
    fetch,
    overviewMap: {setRadar: frame => radarLayers.push(frame)},
    appTime: {
      isRio: location => location?.name === 'SSL Rio',
      format: () => '29 Nov, 11:05',
      label: () => 'Rio · UTC−03:00',
      onChange() {},
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../app/static/overview_imagery.js'), 'utf8'), context);
  return {context, panel, byId, images, radarLayers};
}

const file = {image_url: '/api/overview/radar/test.png', time_utc: '2026-11-29T14:05:03Z'};
const response = frame => ({ok: true, json: async () => frame});
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('Rio loads the satellite independently and mounts the radar layer when enabled', async () => {
  const {context, panel, byId, images, radarLayers} = setup(async () => response(file));
  context.renderOverviewImagery({name: 'Scheveningen'});
  assert.equal(panel.hidden, true);
  assert.equal(images.length, 0);
  context.renderOverviewImagery({name: 'SSL Rio'});
  assert.equal(panel.hidden, false);
  assert.match(images[0].src, /^\/api\/overview\/satellite\?view=rio&/);
  images[0].dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), images[0]);

  const toggle = byId.overviewRadarToggle;
  toggle.checked = true;
  toggle.dispatch('change');
  await nextTurn();
  assert.deepEqual(radarLayers, [file]);
  assert.match(byId.overviewRadarStatus.textContent, /Mendanha.*11:05.*Rio/);
  context.renderOverviewImagery({name: 'Scheveningen'});
  assert.equal(radarLayers.at(-1), null);
  assert.equal(toggle.checked, false);
});

test('switching to the broad satellite image ignores the earlier Rio request', () => {
  const {context, byId, images} = setup(async () => response(file));
  context.renderOverviewImagery({name: 'SSL Rio'});
  const view = byId.overviewSatelliteView;
  view.value = 'regional';
  view.dispatch('change');
  images[0].dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), undefined);
  assert.match(images[1].src, /\?view=regional&/);
  images[1].dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), images[1]);
});

test('a radar request finishing after the layer is switched off does not re-enable it', async () => {
  let finish;
  const pending = new Promise(resolve => {finish = resolve;});
  const {context, byId, radarLayers} = setup(() => pending);
  context.renderOverviewImagery({name: 'SSL Rio'});
  const toggle = byId.overviewRadarToggle;
  toggle.checked = true;
  toggle.dispatch('change');
  toggle.checked = false;
  toggle.dispatch('change');
  finish(response(file));
  await nextTurn();
  assert.deepEqual(radarLayers, [null]);
  assert.equal(byId.overviewRadarStatus.hidden, true);
});
