const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(fetchRadar, fetchSatellite = async () => satelliteResponse()) {
  const byId = {};
  const images = [];
  const radarLayers = [];
  const satelliteRequests = [];
  const documentHandlers = new Map();
  const revokedUrls = [];
  let urlIndex = 0;
  let timeChanged;
  let zone = 'Rio · UTC−03:00';
  let radarView = 'clear';
  let radarViewChanged;
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.handlers = new Map();
    }
    set id(value) { byId[value] = this; }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    setAttribute() {}
    removeAttribute(name) { delete this[name]; }
    append(element) { this.children.push(element); element.parent = this; }
    prepend(element) { this.children.unshift(element); element.parent = this; }
    remove() { this.parent.children = this.parent.children.filter(element => element !== this); }
    querySelector(tag) { return this.children.find(element => element.tag === tag); }
    dispatch(type) { this.handlers.get(type)(); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
  }

  const panel = new Element('section');
  panel.id = 'overviewImagery';
  const radarControls = new Element('div');
  radarControls.id = 'overviewRadarControls';
  const radarToggle = new Element('input');
  radarToggle.id = 'overviewRadarToggle';
  const radarStatus = new Element('p');
  radarStatus.id = 'overviewRadarStatus';
  radarControls.append(radarToggle);
  radarControls.append(radarStatus);
  const context = vm.createContext({
    document: {
      getElementById: id => byId[id],
      createElement(tag) {
        const element = new Element(tag);
        if (tag === 'img') images.push(element);
        return element;
      },
      addEventListener(type, handler) { documentHandlers.set(type, handler); },
    },
    setInterval() {},
    fetch: url => {
      if (!url.startsWith('/api/overview/satellite')) return fetchRadar(url);
      satelliteRequests.push(url);
      return fetchSatellite(url);
    },
    URL: {
      createObjectURL: () => `blob:test-${++urlIndex}`,
      revokeObjectURL: url => revokedUrls.push(url),
    },
    overviewMap: {
      setRadar(frame, onViewChange) {
        radarLayers.push(frame);
        radarViewChanged = onViewChange;
      },
      radarEchoState: () => radarView,
    },
    appTime: {
      isRio: location => location?.name === 'SSL Rio',
      format: () => zone === 'UTC' ? '29 Nov, 14:05' : '29 Nov, 11:05',
      parse: value => new Date(value ?? NaN),
      label: () => zone,
      onChange: action => { timeChanged = action; },
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../app/static/overview_imagery.js'), 'utf8'), context);
  return {
    context, panel, byId, images, radarLayers, satelliteRequests, revokedUrls,
    switchZone: next => { zone = next; timeChanged(); },
    changeRadarView: next => { radarView = next; radarViewChanged(); },
    selectMapTime: detail => documentHandlers.get('overview-map-time-selected')({detail}),
  };
}

const file = {image_url: '/api/overview/radar/test.png', time_utc: '2026-11-29T14:05:03Z'};
const response = frame => ({ok: true, json: async () => frame});
const satelliteResponse = (time = null) => ({
  ok: true, headers: {get: name => name === 'X-Observation-Time' ? time : null},
  blob: async () => ({}),
});
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('radar follows historical map times and hides across a gap in scans', async () => {
  const old = {image_url: '/api/overview/radar/old.png', time_utc: '2026-11-29T13:40:00Z', stale: true};
  const {context, byId, radarLayers, selectMapTime} = setup(async () => response({...file, frames: [old, file]}));
  context.renderOverviewImagery({name: 'SSL Rio'});
  const toggle = byId.overviewRadarToggle;
  toggle.checked = true;
  toggle.dispatch('change');
  await nextTurn();
  selectMapTime(old.time_utc);
  await nextTurn();
  assert.equal(radarLayers.at(-1), old);
  selectMapTime('2026-11-29T13:00:00Z');
  await nextTurn();
  assert.equal(radarLayers.at(-1), null);
  assert.match(byId.overviewRadarStatus.textContent, /No Mendanha scan/);
});

test('Rio loads the satellite independently and mounts the radar layer when enabled', async () => {
  const {context, panel, byId, images, radarLayers, satelliteRequests, changeRadarView} = setup(async () => response(file));
  context.renderOverviewImagery({name: 'Scheveningen'});
  assert.equal(panel.hidden, true);
  assert.equal(byId.overviewRadarControls.hidden, true);
  assert.equal(images.length, 0);
  context.renderOverviewImagery({name: 'SSL Rio'});
  assert.equal(panel.hidden, false);
  assert.equal(byId.overviewRadarControls.hidden, false);
  await nextTurn();
  assert.match(satelliteRequests[0], /^\/api\/overview\/satellite\?view=rio&/);
  const image = images.at(-1);
  image.dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), image);

  const toggle = byId.overviewRadarToggle;
  toggle.checked = true;
  toggle.dispatch('change');
  await nextTurn();
  assert.deepEqual(radarLayers, [file]);
  assert.match(byId.overviewRadarStatus.textContent, /Mendanha.*11:05.*Rio.*No radar echoes in this view/);
  changeRadarView('echoes');
  assert.match(byId.overviewRadarStatus.textContent, / · Radar echoes in this view$/);
  context.renderOverviewImagery({name: 'Scheveningen'});
  assert.equal(radarLayers.at(-1), null);
  assert.equal(toggle.checked, false);
});

test('switching to the broad satellite image ignores the earlier Rio image and time', async () => {
  const {context, byId, images, revokedUrls, satelliteRequests} = setup(async () => response(file),
    async url => satelliteResponse(url.includes('view=rio') ? file.time_utc : null));
  context.renderOverviewImagery({name: 'SSL Rio'});
  await nextTurn();
  const old = images.at(-1);
  const view = byId.overviewSatelliteView;
  view.value = 'regional';
  view.dispatch('change');
  old.dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), undefined);
  assert.deepEqual(revokedUrls, [old.src]);
  assert.match(satelliteRequests[1], /\?view=regional&/);
  await nextTurn();
  const next = images.at(-1);
  next.dispatch('load');
  assert.equal(byId.overviewSatelliteFrame.querySelector('img'), next);
  assert.equal(byId.overviewSatelliteTime.hidden, true);
  const enlarge = byId.overviewSatelliteFrame.querySelector('button');
  enlarge.dispatch('click');
  assert.match(byId.overviewSatelliteDialogTime.textContent, /UTC on the image/);
});

test('enlarging the Rio image uses its observation timestamp and display time zone', async () => {
  const {context, byId, images, switchZone} = setup(async () => response(file),
    async () => satelliteResponse(file.time_utc));
  context.renderOverviewImagery({name: 'SSL Rio'});
  await nextTurn();
  const image = images.at(-1);
  image.dispatch('load');
  assert.equal(byId.overviewSatelliteTime.hidden, false);
  assert.equal(byId.overviewSatelliteTime.dateTime, '2026-11-29T14:05:03.000Z');
  assert.equal(byId.overviewSatelliteTime.textContent, '29 Nov, 11:05 Rio');

  const dialog = byId.overviewSatelliteDialog;
  byId.overviewSatelliteFrame.querySelector('button').dispatch('click');
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector('img').src, image.src);
  switchZone('UTC');
  assert.equal(byId.overviewSatelliteTime.textContent, '29 Nov, 14:05 UTC');
  assert.equal(byId.overviewSatelliteDialogTime.textContent, '29 Nov, 14:05 · UTC');
  dialog.close();
  assert.equal(dialog.querySelector('img').src, undefined);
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
