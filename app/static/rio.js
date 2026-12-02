/* Race windows are entered in Rio wall time and compared as UTC instants. */
(() => {
  const venueClock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const modelLabels = {
    ecmwf_global: {name: 'ECMWF IFS', provider: 'ECMWF'},
    gfs_global: {name: 'GFS', provider: 'NOAA'},
    icon_global: {name: 'ICON Global', provider: 'DWD'},
  };
  const dayMs = 86400000;
  const hourMs = 3600000;
  const knotsPerMetrePerSecond = 1.943844;
  const controls = document.getElementById('rioControls');
  const dateInput = document.getElementById('rioRaceDate');
  const fromInput = document.getElementById('rioRaceFrom');
  const toInput = document.getElementById('rioRaceTo');
  const status = document.getElementById('rioRaceStatus');
  const forecastPanel = document.getElementById('rioRaceForecast');
  const forecastContent = document.getElementById('rioRaceForecastContent');
  let locationKey = null;
  let windowUtc = null;
  let forecast = null;
  const raceForecastMessages = {
    unset: 'Choose a race window to compare the models.',
    past: 'The saved race window has ended. Choose new race times to compare the current forecast.',
    unavailable: 'Load a forecast to compare the models for this race window.',
    outside: 'No loaded wind forecast has values in the selected race window.',
  };

  function venueDateTime(instant) {
    const parts = Object.fromEntries(venueClock.formatToParts(instant).map(part => [part.type, part.value]));
    return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }

  function venueInstant(date, time) {
    const requested = `${date}T${time}`;
    const nominal = Date.parse(requested + ':00Z');
    if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 16) !== requested) return null;

    // Use offsets on both sides of the date, round-tripping to reject missing hours.
    for (const probe of [nominal - dayMs, nominal + dayMs]) {
      const offset = Date.parse(venueDateTime(probe) + ':00Z') - probe;
      const candidate = nominal - offset;
      if (venueDateTime(candidate) === requested) return new Date(candidate).toISOString();
    }
    return null;
  }

  function toUtcWindow({date, from, to}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(from) ||
        !/^\d{2}:\d{2}$/.test(to) || from === to) return null;
    const start = venueInstant(date, from);
    if (!start) return null;
    const nextDay = new Date(Date.parse(date + 'T00:00:00Z') + dayMs).toISOString().slice(0, 10);
    const end = venueInstant(to < from ? nextDay : date, to);
    return end && Date.parse(end) > Date.parse(start) ? {start, end} : null;
  }

  function readWindow() {
    try {
      const stored = JSON.parse(localStorage.getItem(locationKey));
      if (stored && toUtcWindow(stored)) return stored;
    } catch {
      // The controls can still be used with browser storage disabled.
    }
    return {date: venueDateTime(Date.now()).slice(0, 10), from: '', to: ''};
  }

  function updateStatus({saved, status: state}) {
    if (!saved) {
      status.textContent = 'Set the race date and times in Rio time.';
      return;
    }
    const dates = `${appTime.format(saved.start)} → ${appTime.format(saved.end)} (${appTime.label()})`;
    status.textContent = raceForecastMessages[state] ? `${dates} · ${raceForecastMessages[state]}` : dates;
  }

  function notifyWindowChanged() {
    renderForecast();
    document.dispatchEvent(new CustomEvent('rio-race-window-change', {detail: getWindow()}));
  }

  function applyWindow() {
    const requested = {date: dateInput.value, from: fromInput.value, to: toInput.value};
    const nextWindow = toUtcWindow(requested);
    if (!nextWindow) {
      status.textContent = 'Enter a valid race date and two different times.';
      dateInput.reportValidity();
      fromInput.reportValidity();
      toInput.reportValidity();
      return;
    }
    windowUtc = nextWindow;
    try {
      localStorage.setItem(locationKey, JSON.stringify(requested));
    } catch {
      // Keep the current window in memory.
    }
    notifyWindowChanged();
  }

  function clearWindow() {
    try {
      localStorage.removeItem(locationKey);
    } catch {
      // Clearing the current window still works without browser storage.
    }
    fromInput.value = '';
    toInput.value = '';
    dateInput.value = venueDateTime(Date.now()).slice(0, 10);
    windowUtc = null;
    notifyWindowChanged();
  }

  function getWindow() {
    return windowUtc ? {...windowUtc} : null;
  }

  // Keep the saved window available for Briefing and historical work. A live
  // forecast uses it only while it is relevant to the selected model data.
  function forecastWindow(series = forecast?.models) {
    const saved = getWindow();
    if (!saved) return {saved, active: null, status: 'unset'};
    const start = Date.parse(saved.start);
    const end = Date.parse(saved.end);
    if (end < Date.now()) return {saved, active: null, status: 'past'};
    const modelsWithHours = (Array.isArray(series) ? series : [series]).filter(model => model?.hours?.length);
    if (!modelsWithHours.length) return {saved, active: null, status: 'unavailable'};
    const covered = modelsWithHours.some(model => model.hours.some(hour => {
      const time = appTime.parse(hour.time_utc).getTime();
      return time >= start && time <= end && Number.isFinite(hour.corrected_ws_ms ?? hour.ws_ms);
    }));
    return covered ? {saved, active: saved, status: 'active'} : {saved, active: null, status: 'outside'};
  }

  function renderLocation(location) {
    if (!controls) return;
    const key = appTime.isRio(location)
      ? `wind-rio-race-window:${location.id ?? `${Number(location.lat).toFixed(4)},${Number(location.lon).toFixed(4)}`}`
      : null;
    controls.hidden = forecastPanel.hidden = !key;
    if (key === locationKey) return;

    locationKey = key;
    windowUtc = null;
    forecast = null;
    if (!key) {
      forecastContent.replaceChildren();
      return;
    }

    const saved = readWindow();
    dateInput.value = saved.date;
    fromInput.value = saved.from;
    toInput.value = saved.to;
    windowUtc = toUtcWindow(saved);
    renderForecast();
  }

  function inWindow(series, start, end) {
    const hoursByTime = new Map();
    for (const hour of series?.hours || []) {
      const time = appTime.parse(hour.time_utc).getTime();
      if (time >= start && time <= end && Number.isFinite(hour.ws_ms)) {
        hoursByTime.set(time, {...hour, time});
      }
    }
    return [...hoursByTime.values()].sort((a, b) => a.time - b.time);
  }

  function direction(degrees) {
    return `${((Math.round(degrees) % 360) + 360) % 360}°`;
  }

  function directionChange(from, to) {
    return ((to - from + 540) % 360) - 180;
  }

  function largestSustainedTurn(hours) {
    let largest = null;
    for (let i = 1; i + 1 < hours.length; i += 1) {
      const [before, turn, after] = hours.slice(i - 1, i + 2);
      if (turn.time - before.time !== hourMs || after.time - turn.time !== hourMs ||
          ![before, turn, after].every(hour => Number.isFinite(hour.wd_deg) && hour.ws_ms * knotsPerMetrePerSecond >= 4)) {
        continue;
      }
      const delta = directionChange(before.wd_deg, turn.wd_deg);
      const retained = directionChange(before.wd_deg, after.wd_deg);
      if (Math.abs(delta) < 20 || Math.sign(delta) !== Math.sign(retained) || Math.abs(retained) < Math.abs(delta) * 0.67) continue;
      if (!largest || Math.abs(delta) > Math.abs(largest.delta)) largest = {delta, time: turn.time};
    }
    return largest ? `${Math.round(Math.abs(largest.delta))}° ${largest.delta > 0 ? 'veers' : 'backs'} · ${appTime.format(largest.time)}` : '—';
  }

  function describeWind(hours) {
    const speeds = hours.map(hour => hour.ws_ms * knotsPerMetrePerSecond);
    const low = Math.min(...speeds).toFixed(1);
    const high = Math.max(...speeds).toFixed(1);
    const bearings = hours.filter(hour => Number.isFinite(hour.wd_deg) && hour.ws_ms * knotsPerMetrePerSecond >= 2);
    const directions = bearings.length ? [direction(bearings[0].wd_deg), direction(bearings.at(-1).wd_deg)] : [];
    const gusts = hours.filter(hour => Number.isFinite(hour.gust_ms)).map(hour => hour.gust_ms * knotsPerMetrePerSecond);
    return [
      low === high ? low : `${low}–${high}`,
      directions[0] === directions[1] ? (directions[0] || '—') : directions.join(' → '),
      gusts.length ? Math.max(...gusts).toFixed(1) : '—',
      largestSustainedTurn(hours),
    ];
  }

  function provenance(series, fallback) {
    const parts = [];
    if (series?.run_time_utc) parts.push(`Run ${appTime.format(series.run_time_utc)}`);
    const fetched = fallback?.fetched_at_utc || series?.fetched_at_utc;
    if (fetched) parts.push(`${fallback ? 'Archive fetched' : 'Fetched'} ${appTime.format(fetched)}`);
    else if (fallback) parts.push('Archive');
    return parts.join(' · ') || 'Run time unavailable';
  }

  function makeElement(tag, text, classname) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (classname) node.className = classname;
    return node;
  }

  function renderForecast(data = forecast) {
    forecast = data;
    if (!locationKey || !forecastContent) return;
    const context = forecastWindow();
    updateStatus(context);
    forecastContent.replaceChildren();
    const {active, status: state} = context;
    if (!active) {
      forecastContent.append(makeElement('p', raceForecastMessages[state], 'fc-empty'));
      return;
    }

    const start = Date.parse(active.start);
    const end = Date.parse(active.end);
    const models = new Map((data.models || []).map(series => [series.model_id, series]));
    const ids = [...new Set([...Object.keys(modelLabels), ...models.keys()])];
    const hoursByModel = new Map(ids.map(id => [id, inWindow(models.get(id), start, end)]));
    const available = [...hoursByModel.values()].filter(hours => hours.length);
    const timesByModel = available.map(hours => new Set(hours.map(hour => hour.time)));
    const common = new Set(
      timesByModel.length > 1 ? [...timesByModel[0]].filter(time => timesByModel.every(times => times.has(time))) : [],
    );
    const coverage = !available.length ? 'No models contain wind data in this window.'
      : available.length === 1 ? 'One model covers the race window.'
      : common.size ? `${common.size} common forecast ${common.size === 1 ? 'time' : 'times'}.`
      : 'Models cover different times in this window.';
    forecastContent.append(makeElement('p', `Raw 10 m wind · ${appTime.label()} · ${coverage}`, 'fc-status'));

    const table = makeElement('table', '', 'rio-race-table');
    const headings = makeElement('tr');
    for (const label of ['Model', 'TWS (kt)', 'TWD first → last', 'Peak gust (kt)', 'Sustained turn', 'Source time']) {
      const th = makeElement('th', label);
      th.scope = 'col';
      headings.append(th);
    }
    const head = makeElement('thead');
    head.append(headings);
    const body = makeElement('tbody');
    for (const id of ids) {
      const series = models.get(id);
      const hours = hoursByModel.get(id);
      const fallback = data.archive_fallbacks?.find(item => item.model_id === id);
      const row = makeElement('tr');
      const title = makeElement('th', modelLabels[id]?.name || id);
      title.scope = 'row';
      const provider = series?.provider || modelLabels[id]?.provider;
      if (provider) title.append(makeElement('small', provider));
      row.append(title);
      if (!hours.length) {
        const cell = makeElement('td', series?.hours?.length ? 'No hours in window' : 'Forecast unavailable');
        cell.colSpan = 4;
        row.append(cell);
      } else {
        const compared = common.size ? hours.filter(hour => common.has(hour.time)) : hours;
        describeWind(compared).forEach(value => row.append(makeElement('td', value)));
      }
      row.append(makeElement('td', series ? provenance(series, fallback) : '—'));
      body.append(row);
    }
    table.append(head, body);
    const scroll = makeElement('div', '', 'rio-race-table-wrap');
    scroll.append(table);
    forecastContent.append(scroll);
  }

  globalThis.rioRaceWindow = getWindow;
  globalThis.rioRaceForecastContext = forecastWindow;
  globalThis.renderRioLocation = renderLocation;
  globalThis.renderRioForecast = renderForecast;
  if (!controls) return;
  document.getElementById('rioRaceApply').addEventListener('click', applyWindow);
  document.getElementById('rioRaceClear').addEventListener('click', clearWindow);
  appTime.onChange(() => {
    if (!locationKey) return;
    renderForecast();
  });
})();
