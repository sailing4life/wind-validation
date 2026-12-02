/* Venue clock and Plotly labels. Chart coordinates and source timestamps stay UTC. */
const appTime = (() => {
  const rioZone = 'America/Sao_Paulo';
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const listeners = new Set();
  const formatters = new Map();
  const plotUpdates = new WeakMap();
  let venueZone = deviceZone;
  let displayMode = 'location';

  function parse(value) {
    if (value == null || value === '') return new Date(NaN);
    if (typeof value !== 'string') return new Date(value);
    const iso = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) +(?=\d{2}:)/, '$1T');
    return new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + 'Z');
  }

  function isRio(location) {
    const name = String(location?.name ?? '').trim().toLowerCase();
    const { lat, lon } = location || {};
    return /^ssl\s+rio\b/.test(name) ||
      (lat != null && lon != null && lat >= -23.2 && lat <= -22.55 && lon >= -43.65 && lon <= -42.8);
  }

  function notify() {
    listeners.forEach(listener => listener());
  }

  function setLocation(location) {
    let nextZone = location?.time_zone || location?.timezone || (isRio(location) ? rioZone : deviceZone);
    try {
      new Intl.DateTimeFormat('en-GB', {timeZone: nextZone});
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      nextZone = isRio(location) ? rioZone : deviceZone;
    }
    if (nextZone === venueZone) return;
    venueZone = nextZone;
    notify();
  }

  function setMode(mode) {
    const nextMode = mode === 'utc' ? 'utc' : 'location';
    if (displayMode === nextMode) return;
    displayMode = nextMode;
    notify();
  }

  function zone() {
    return displayMode === 'utc' ? 'UTC' : venueZone;
  }

  function label() {
    return zone() === rioZone ? 'Rio · UTC−03:00' : zone();
  }

  function format(value, options = {day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'}) {
    const date = parse(value);
    if (!Number.isFinite(date.getTime())) return 'unknown time';
    return formatter(options).format(date);
  }

  function formatter(options) {
    const timeZone = zone();
    const key = JSON.stringify([timeZone, options]);
    if (!formatters.has(key)) {
      formatters.set(key, new Intl.DateTimeFormat('en-GB', {
        ...options, timeZone, hourCycle: 'h23',
      }));
    }
    return formatters.get(key);
  }

  function plotTicks(times, range, {compactTime, maxTicks}) {
    const values = range ? range.map(value => parse(value).getTime()) : times;
    if (!values.length || !values.every(Number.isFinite)) return {};
    const first = Math.min(...values);
    const last = Math.max(...values);
    const minutes = (last - first) / 60000;
    const intervals = [1, 5, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 10080];
    const intervalCount = minutes / maxTicks;
    const step = (intervals.find(interval => interval >= intervalCount) || Math.ceil(intervalCount)) * 60000;
    const tickvals = [];
    for (let time = Math.ceil(first / step) * step; time <= last; time += step) tickvals.push(time);
    if (!tickvals.length) tickvals.push(first);
    const date = time => format(time, {day: '2-digit', month: 'short'});
    const multipleDays = date(first) !== date(last);
    const offset = time => formatter({timeZoneName: 'shortOffset'}).formatToParts(parse(time))
      .find(part => part.type === 'timeZoneName')?.value;
    const showOffset = compactTime && offset(first) !== offset(last);
    const clock = time => format(time, {hour: '2-digit', minute: '2-digit', ...(showOffset && {timeZoneName: 'shortOffset'})});
    const ticktext = tickvals.map((time, index) => {
      if (!compactTime) return `${date(time)}<br>${clock(time)}`;
      const newDay = multipleDays && (!index || date(tickvals[index - 1]) !== date(time));
      return newDay ? `${clock(time)}<br>${date(time)}` : clock(time);
    });
    return {tickmode: 'array', tickvals, ticktext};
  }

  function plot(target, traces, layout, options, {compactTime = false, maxTicks = 8, showRace = true} = {}) {
    const graph = typeof target === 'string' ? document.getElementById(target) : target;
    const dates = [];
    const sampleDates = [];
    const localized = traces.map(trace => {
      if (!Array.isArray(trace.x)) return trace;
      const values = trace.y || trace.median;
      const x = trace.x.map((value, index) => {
        const ms = parse(value).getTime();
        if (!Number.isFinite(ms)) return null;
        dates.push(ms);
        if (Number.isFinite(values?.[index])) sampleDates.push(ms);
        return ms;
      });
      if (!['scatter', 'bar'].includes(trace.type) || ['skip', 'none'].includes(trace.hoverinfo)) return {...trace, x};
      const hovertext = x.map(time => time == null ? '' : format(time, {day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset'}));
      const template = trace.hovertemplate || '%{y}<extra>%{fullData.name}</extra>';
      return {...trace, x, hovertext, hovertemplate: `%{hovertext}<br>${template}`};
    });
    const axis = layout.xaxis || {};
    const race = showRace && graph?.id && /^fc(?:Best|Ensemble|IconEps|Temp|Precip|Gradient)/.test(graph.id)
      ? globalThis.rioRaceForecastContext?.().active : null;
    const start = race ? Math.max(parse(race.start).getTime(), Math.min(...sampleDates)) : NaN;
    const end = race ? Math.min(parse(race.end).getTime(), Math.max(...sampleDates)) : NaN;
    const covered = start < end && sampleDates.some(time => time >= start && time <= end);
    const shapes = covered ? [...(layout.shapes || []), {
      type: 'rect', xref: 'x', yref: 'paper',
      x0: start, x1: end,
      y0: 0, y1: 1, line: {width: 0}, fillcolor: 'rgba(192,168,113,0.21)', layer: 'below',
    }] : layout.shapes;
    const xaxis = {
      ...axis, type: 'date',
      title: {...axis.title, text: compactTime ? label() : `Time (${label()})`},
      hoverformat: '%d %b %H:%M UTC',
      ...plotTicks(dates, axis.range, {compactTime, maxTicks}),
    };
    const update = event => {
      const range = event['xaxis.range'] ||
        (event['xaxis.range[0]'] != null ? [event['xaxis.range[0]'], event['xaxis.range[1]']] : null);
      if (range || event['xaxis.autorange']) {
        const ticks = plotTicks(dates, range, {compactTime, maxTicks});
        if (ticks.tickvals) Plotly.relayout(graph, {'xaxis.tickvals': ticks.tickvals, 'xaxis.ticktext': ticks.ticktext});
      }
    };
    const previous = plotUpdates.get(graph);
    if (previous) graph.removeListener?.('plotly_relayout', previous);
    plotUpdates.set(graph, update);
    const drawing = Plotly.newPlot(graph, localized, {...layout, shapes, xaxis}, options);
    drawing.then(() => {
      if (plotUpdates.get(graph) === update) graph.on('plotly_relayout', update);
    });
    return drawing;
  }

  return {
    parse, isRio, setLocation, setMode, zone, label, format, plot,
    mode: () => displayMode,
    locationZone: () => venueZone,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
})();

globalThis.appTime = appTime;
