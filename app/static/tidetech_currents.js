/* Private Rio current forecasts, with map and point series on one timeline. */
globalThis.tidetechCurrents = (() => {
  const elements = Object.fromEntries([
    'Unlock', 'Code', 'Status', 'Content', 'Map', 'Time', 'Clock', 'Now',
    'Point', 'TableStatus', 'Table', 'Ramp', 'Ticks', 'Source',
  ].map(name => [name, document.getElementById(`tideCurrents${name}`)]));
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const pointName = 'Race area';
  const baseUrl = '/api/rio/tidetech';
  const frameCache = new Map();
  let selected = 0;
  let point = {lat: -22.925, lng: -43.154};
  let code = '';
  let catalog;
  let catalogLoadedAt = 0;
  let map;
  let pin;
  let layer;
  let bounds;
  let activeFrame;
  let activeSeries;
  let seriesKey;
  let opening = false;
  let pointLabel = pointName;

  function format(time) { return localTime.format(new Date(time)); }

  async function get(name, params, signal, accessCode = code) {
    const query = params ? `?${new URLSearchParams(params)}` : '';
    const response = await fetch(`${baseUrl}/${name}${query}`, {
      cache: 'no-store', signal, headers: accessCode ? {'X-TideTech-Viewer-Code': accessCode} : {},
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw Object.assign(new Error(payload?.detail || 'TideTech is temporarily unavailable.'), {status: response.status});
    }
    return response.json();
  }

  async function unlock(accessCode) {
    const incoming = await get('catalog', null, undefined, accessCode);
    code = accessCode;
    return incoming;
  }

  function clock(index) {
    const time = catalog.times_utc[index];
    const label = `${format(time)} · Rio`;
    elements.Clock.value = label;
    elements.Time.setAttribute('aria-valuetext', label);
  }

  function clearLayer() {
    if (layer) map.removeLayer(layer);
    layer = null;
  }

  function initMap() {
    if (map) {
      map.invalidateSize();
      return;
    }
    const [,,, colours] = globalThis.overviewMap.currentScale;
    const ticks = globalThis.overviewMap.currentScale[2];
    elements.Ramp.style.background = `linear-gradient(90deg, ${colours.map(rgb => `rgb(${rgb.join(',')})`).join(',')})`;
    elements.Ticks.replaceChildren(...ticks.map((tick, index) => {
      const el = document.createElement('span');
      el.textContent = index === ticks.length - 1 ? `${tick}+ kt` : tick;
      return el;
    }));
    map = L.map(elements.Map, {scrollWheelZoom: false}).setView(point, 12);
    addMapBasemap(map);
    const relief = map.createPane('currentsRioRelief');
    relief.style.zIndex = '250';
    relief.style.pointerEvents = 'none';
    L.imageOverlay('/static/rio-relief.webp', globalThis.overviewMap.rioReliefBounds, {
      pane: 'currentsRioRelief', interactive: false, alt: '',
      attribution: 'ESA WorldCover 2021 · Copernicus DEM GLO-30',
    }).addTo(map);
    pin = L.marker(point, {title: 'Current forecast point'}).addTo(map);
    updatePointLabel();
    map.on('click', event => {
      if (!bounds?.contains(event.latlng)) return;
      point = event.latlng;
      pointLabel = 'Selected point';
      pin.setLatLng(point);
      updatePointLabel();
      loadSeries();
    });
  }

  function updatePointLabel() {
    const label = `${pointLabel} · ${point.lat.toFixed(4)}°, ${point.lng.toFixed(4)}°`;
    elements.Point.textContent = label;
    pin.bindTooltip(label);
  }

  async function loadFrame() {
    const requested = catalog.times_utc[selected];
    const key = `${catalog.published_utc}:${requested}`;
    activeFrame?.abort();
    const request = new AbortController();
    activeFrame = request;
    elements.Status.textContent = 'Loading current map…';
    clearLayer();
    try {
      let grid = frameCache.get(key);
      if (!grid) {
        grid = await get('frame', {time_utc: requested}, request.signal);
        frameCache.set(key, grid);
        if (frameCache.size > 6) frameCache.delete(frameCache.keys().next().value);
      }
      if (activeFrame !== request) return;
      layer = globalThis.overviewMap.currentGridLayer(grid, map).addTo(map);
      const oldBounds = bounds;
      bounds = L.latLngBounds(globalThis.overviewMap.currentGridBounds(grid));
      if (!oldBounds) map.fitBounds(bounds, {padding: [12, 12], maxZoom: 13});
      elements.Status.textContent = '';
    } catch (error) {
      if (activeFrame === request) elements.Status.textContent = error.message;
    }
  }

  function markSelectedTime() {
    for (const button of elements.Table.querySelectorAll('button[data-time]')) {
      if (button.dataset.time === catalog.times_utc[selected]) button.setAttribute('aria-current', 'time');
      else button.removeAttribute('aria-current');
    }
  }

  async function loadSeries() {
    const start = catalog.times_utc[Math.floor(selected / 24) * 24];
    const key = `${catalog.published_utc}:${start}:${point.lat.toFixed(4)}:${point.lng.toFixed(4)}`;
    if (key === seriesKey) {
      markSelectedTime();
      return;
    }
    seriesKey = key;
    activeSeries?.abort();
    const request = new AbortController();
    activeSeries = request;
    const body = elements.Table.tBodies[0];
    body.replaceChildren();
    elements.TableStatus.textContent = 'Loading 12-hour forecast…';
    try {
      const rows = await get('series', {lat: point.lat, lon: point.lng, start_utc: start}, request.signal);
      if (activeSeries !== request) return;
      for (const row of rows) {
        const tr = body.insertRow();
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.time = row.time_utc;
        button.textContent = format(row.time_utc);
        button.addEventListener('click', () => select(catalog.times_utc.indexOf(row.time_utc)));
        tr.insertCell().append(button);
        tr.insertCell().textContent = row.speed_kt == null ? '—' : row.speed_kt.toFixed(2);
        tr.insertCell().textContent = row.set_deg == null ? '—' : String(row.set_deg).padStart(3, '0');
      }
      markSelectedTime();
      elements.TableStatus.textContent = rows.some(row => row.speed_kt != null) ? '' : 'No current values at the selected point.';
    } catch (error) {
      if (activeSeries !== request) return;
      seriesKey = null;
      elements.TableStatus.textContent = error.message;
    }
  }

  function closestIndex(target) {
    return catalog.times_utc.reduce((best, time, index) => (
      Math.abs(Date.parse(time) - target) < Math.abs(Date.parse(catalog.times_utc[best]) - target) ? index : best
    ), 0);
  }

  function select(index) {
    if (!catalog?.times_utc[index]) return;
    selected = index;
    elements.Time.value = index;
    clock(index);
    loadFrame();
    loadSeries();
  }

  async function loadCatalog(keepTime = false, verified = null) {
    const oldTime = keepTime && catalog ? Date.parse(catalog.times_utc[selected]) : Date.now();
    const incoming = verified || await get('catalog');
    catalog = incoming;
    catalogLoadedAt = Date.now();
    elements.Unlock.hidden = true;
    elements.Content.hidden = false;
    elements.Source.textContent = `${incoming.source} · through ${format(incoming.times_utc.at(-1))} Rio`;
    elements.Time.max = incoming.times_utc.length - 1;
    elements.Time.disabled = incoming.times_utc.length < 2;
    initMap();
    select(closestIndex(oldTime));
  }

  async function activate() {
    if (!elements.Unlock || opening) return;
    if (map) map.invalidateSize();
    if (catalog && Date.now() - catalogLoadedAt < 300_000) return;
    opening = true;
    try {
      if (code) {
        await loadCatalog(true);
      } else {
        const result = await get('status');
        elements.Unlock.hidden = !result.configured;
        elements.Status.textContent = result.configured ? '' : 'TideTech has not been configured for Wind Validation.';
      }
    } catch (error) {
      elements.Status.textContent = error.message;
    } finally {
      opening = false;
    }
  }

  elements.Unlock?.addEventListener('submit', async event => {
    event.preventDefault();
    if (opening) return;
    const accessCode = elements.Code.value;
    elements.Code.value = '';
    opening = true;
    elements.Status.textContent = 'Connecting to TideTech…';
    try {
      await loadCatalog(false, await unlock(accessCode));
    } catch (error) {
      elements.Status.textContent = error.message;
    } finally {
      opening = false;
    }
  });
  elements.Time?.addEventListener('input', () => clock(Number(elements.Time.value)));
  elements.Time?.addEventListener('change', () => select(Number(elements.Time.value)));
  elements.Now?.addEventListener('click', () => select(closestIndex(Date.now())));
  return {activate, unlock, request: get, isUnlocked: () => !!code};
})();
