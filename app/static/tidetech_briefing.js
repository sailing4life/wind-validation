/* Use the Currents session for private forecasts and printable briefing maps. */
globalThis.briefingTideTech = (() => {
  const elements = Object.fromEntries([
    'Controls', 'Source', 'MapOption', 'MapStep', 'Unlock', 'Code', 'Maps', 'MapStatus',
  ].map(name => [name, document.getElementById('bfTideTech' + name)]));
  const client = globalThis.tidetechCurrents;
  let supported = false;
  let sourcePicked = false;
  let mapJob = null;
  let chartJob = null;

  function selected() {
    return supported && elements.Source?.value === 'tidetech';
  }

  function range(query) {
    const params = new URLSearchParams(query);
    const start = params.get('start_utc') || new Date().toISOString();
    const end = params.get('end_utc') ||
      new Date(Date.parse(start) + Number(params.get('hours') || 12) * 3600000).toISOString();
    return {lat: params.get('lat'), lon: params.get('lon'), start_utc: start, end_utc: end};
  }

  function data(hours = [], message = '') {
    return {
      hours, message, source: 'TideTech · Rio Currents',
      source_url: 'https://www.tidetech.org/', interval_minutes: 30,
    };
  }

  function current(query) {
    if (!client.isUnlocked()) return Promise.resolve(data([], 'Enter your access code to load TideTech currents.'));
    const params = range(query);
    const key = new URLSearchParams(params).toString();
    if (chartJob?.key === key && Date.now() - chartJob.checkedAt < 300000) return chartJob.pending;
    const pending = client.request('series', params)
      .then(rows => data(rows.map(row => ({...row, direction_deg: row.set_deg}))))
      .catch(error => {
        if (chartJob?.key === key) chartJob = null;
        return data([], error.message);
      });
    chartJob = {key, pending, checkedAt: Date.now()};
    return pending;
  }

  function mapStatus(message) {
    elements.MapStatus.textContent = message;
    elements.MapStatus.hidden = !message;
  }

  function renderMaps(frames) {
    elements.Maps.replaceChildren(...frames.map(frame => {
      const figure = document.createElement('figure');
      figure.className = 'bf-windmap-fig';
      const img = document.createElement('img');
      img.alt = 'TideTech current map';
      img.src = 'data:image/png;base64,' + frame.png_b64;
      img.loading = 'lazy';
      const caption = document.createElement('figcaption');
      caption.textContent = bfFmt(frame.time_utc) + ' · ' + appTime.label();
      bfMakeImageExpandable(img, caption.textContent);
      figure.append(img, caption);
      return figure;
    }));
    elements.Maps.hidden = !frames.length;
  }

  async function fetchMaps(params, step, signal) {
    const start = Date.parse(params.start_utc), end = Date.parse(params.end_utc);
    const batchSize = 3 * 3600000;
    const frames = new Map();
    for (let cursor = start; cursor <= end; cursor += batchSize) {
      const batchEnd = Math.min(end, cursor + batchSize);
      try {
        const batch = await client.request('briefing-maps', {
          ...params, start_utc: new Date(cursor).toISOString(),
          end_utc: new Date(batchEnd).toISOString(), step_minutes: step, image_format: 'png',
        }, signal);
        for (const frame of batch) frames.set(frame.time_utc, frame);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      if (batchEnd === end) break;
    }
    return [...frames.values()];
  }

  function mapsForBriefing() {
    if (!elements.Maps) return Promise.resolve([]);
    const query = bfCurrentQuery();
    const step = elements.MapStep.value;
    if (!selected() || !step || !query || !client.isUnlocked()) {
      mapJob?.controller.abort();
      mapJob = null;
      renderMaps([]);
      mapStatus('');
      return Promise.resolve([]);
    }
    const params = range(query);
    const key = new URLSearchParams({...params, step_minutes: step}).toString();
    if (mapJob?.key === key && Date.now() - mapJob.checkedAt < 300000) return mapJob.pending;
    mapJob?.controller.abort();
    const controller = new AbortController();
    const job = {key, controller, checkedAt: Date.now(), pending: null};
    mapJob = job;
    renderMaps([]);
    mapStatus('Loading TideTech maps…');
    job.pending = fetchMaps(params, step, controller.signal).then(frames => {
      if (mapJob !== job) return [];
      renderMaps(frames);
      mapStatus(frames.length ? '' : 'No TideTech maps in this time window.');
      return frames;
    }).catch(error => {
      if (mapJob === job) {
        mapStatus(error.message);
        mapJob = null;
      }
      return [];
    });
    return job.pending;
  }

  function configure(rio) {
    if (!elements.Controls) return;
    supported = rio;
    elements.Controls.hidden = !rio;
    if (rio && !sourcePicked && client.isUnlocked()) elements.Source.value = 'tidetech';
    elements.Unlock.hidden = !selected() || client.isUnlocked();
    elements.MapOption.hidden = !selected() || !client.isUnlocked();
    mapsForBriefing();
  }

  elements.Source?.addEventListener('change', () => {
    sourcePicked = true;
    bfFetchAndRenderCurrent();
  });
  elements.MapStep?.addEventListener('change', mapsForBriefing);
  elements.Unlock?.addEventListener('submit', async event => {
    event.preventDefault();
    const accessCode = elements.Code.value;
    elements.Code.value = '';
    const button = elements.Unlock.querySelector('button');
    button.disabled = true;
    try {
      await client.unlock(accessCode);
      chartJob = null;
      await bfFetchAndRenderCurrent();
    } catch (error) {
      const status = document.getElementById('bfCurrentStatus');
      status.textContent = error.message;
      status.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
  return {configure, selected, current, mapsForBriefing};
})();
