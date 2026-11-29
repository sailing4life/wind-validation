/* One Leaflet instance serves the forecast overview and the analysis sidebar. */
globalThis.overviewMap = (() => {
  const container = map.getContainer();
  const observations = L.layerGroup();
  const stationMarkers = new Map();
  const weatherNames = {METAR_SBRJ: 'Santos Dumont', METAR_SBGL: 'Galeão'};
  const coastalArchiveStations = new Set(['RJ-4', 'SANTA-CRUZ']);
  const modelNames = {ecmwf_global: 'ECMWF IFS', gfs_global: 'GFS', icon_global: 'ICON Global'};
  const knotsPerMetrePerSecond = 1.943844;
  let onForecast = false;
  let currentLocation = null;
  let forecastMarker = null;
  let chosenHour = null;
  let forecast = null;
  let validation = null;
  let coastal = null;
  let layoutFrame = 0;
  let radar = null;

  function resizeMap() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      if (container.clientWidth && container.clientHeight) map.invalidateSize({animate: false});
    });
  }

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeMap).observe(container);

  function sync() {
    const forecastTab = document.getElementById('tab-forecast');
    const home = document.getElementById('sidebarMapHome');
    const host = document.getElementById('fcOverviewMapHost');
    if (!home || !host) return;
    onForecast = forecastTab?.classList.contains('active');
    if (onForecast) {
      if (container.parentElement !== host) host.append(container);
      home.hidden = true;
      map.removeLayer(stationLayer);
      map.removeLayer(obsLayer);
      map.addLayer(observations);
      if (radar) map.addLayer(radar.layer);
    } else {
      if (container.parentElement !== home) home.prepend(container);
      home.hidden = false;
      map.removeLayer(observations);
      map.addLayer(stationLayer);
      map.addLayer(obsLayer);
      if (radar) map.removeLayer(radar.layer);
    }
    resizeMap();
  }

  function setRadar(frame) {
    const key = frame?.image_url;
    if (key && radar?.key === key) return radar.done;
    if (radar) {
      map.removeLayer(radar.layer);
      radar.finish(false);
      radar = null;
    }
    if (!key || !frame.bounds) return Promise.resolve(false);
    const layer = L.imageOverlay(key, frame.bounds, {opacity: 0.62, interactive: false, zIndex: 180});
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    layer.once('load', () => finish(true));
    layer.once('error', () => finish(false));
    radar = {key, layer, done, finish};
    if (onForecast) map.addLayer(layer);
    return done;
  }

  function pointCoordinates(item) {
    return Number.isFinite(item?.lat) && Number.isFinite(item?.lon) ? [item.lat, item.lon] : null;
  }

  function windSpeed(ms) {
    return Number.isFinite(ms) ? ms * knotsPerMetrePerSecond : null;
  }

  function degrees(value) {
    return Math.round((value % 360 + 360) % 360) % 360;
  }

  function windText(speed, direction, gust) {
    return [
      Number.isFinite(speed) ? `${speed.toFixed(1)} kt` : '',
      Number.isFinite(direction) ? `from ${degrees(direction)}°` : '',
      Number.isFinite(gust) ? `gust ${gust.toFixed(1)} kt` : '',
    ].filter(Boolean).join(' · ');
  }

  function stationWindReading(point, maxAge) {
    const text = windText(windSpeed(point?.ws_ms), point?.wd_deg, windSpeed(point?.gust_ms));
    return text && point?.time_utc ? {
      name: 'Wind', time: point.time_utc, values: [text], stale: Date.now() - Date.parse(point.time_utc) > maxAge * 60_000,
    } : null;
  }

  function icon(kind, label, direction, status = '') {
    const badge = document.createElement('div');
    badge.className = `overview-map-badge overview-map-badge--${kind}${status ? ` is-${status}` : ''}`;
    const glyph = document.createElement('span');
    glyph.className = 'overview-map-glyph';
    glyph.textContent = Number.isFinite(direction) ? '↑' : {forecast: '◆', coastal: '●', airport: '▲', station: '●'}[kind];
    if (Number.isFinite(direction)) glyph.style.transform = `rotate(${degrees(direction + 180)}deg)`;
    badge.append(glyph);
    if (label) {
      const value = document.createElement('span');
      value.className = 'overview-map-value';
      value.textContent = label;
      badge.append(value);
    }
    return L.divIcon({className: 'overview-map-icon', html: badge, iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -14]});
  }

  function popup(title, detail = '') {
    const body = document.createElement('div');
    body.className = 'overview-map-popup';
    const heading = document.createElement('strong');
    heading.textContent = title;
    body.append(heading);
    if (detail) appendLine(body, detail, 'small');
    return body;
  }

  function appendLine(body, value, element = 'p') {
    const line = document.createElement(element);
    line.textContent = value;
    body.append(line);
  }

  function addProvider(body, sourceUrl, label = 'Station source ↗') {
    if (!sourceUrl?.startsWith('https://')) return;
    const source = document.createElement('a');
    source.href = sourceUrl;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.textContent = label;
    body.append(source);
  }

  function addObservationMarker(id, coords, markerIcon, name, body) {
    const marker = L.marker(coords, {icon: markerIcon, title: name, keyboard: true})
      .bindPopup(body, {maxWidth: 240})
      .addTo(observations);
    stationMarkers.set(id, marker);
  }

  function isObservedWind(point) {
    return Number.isFinite(Date.parse(point.time_utc))
      && (Number.isFinite(point.obs_ws_ms) || Number.isFinite(point.obs_wd_deg));
  }

  function hasStationWind(points) {
    return points.some(({time_utc, model_wd_deg, ...values}) => Number.isFinite(Date.parse(time_utc))
      && (Object.values(values).some(Number.isFinite) || Object.values(model_wd_deg || {}).some(Number.isFinite)));
  }

  function canOpenWindHistory(row) {
    return !row.sourceOnly && (row.windHistory.length > 0 || row.stationSeries.length > 0);
  }

  function openWindHistory(row) {
    const points = [...row.windHistory].sort((a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc));
    openForecastStation(row.id, {
      name: row.name, points, series: row.stationSeries, archive: coastalArchiveStations.has(row.id),
    });
  }

  function observationRows(evidence) {
    const newest = new Map();
    const history = new Map();
    const series = new Map();
    const stations = new Map((evidence?.stations_used || []).map(station => [station.station_id, station]));
    const marineStations = new Map((coastal?.buoys || []).map(station => [station.id, station]));
    const addWindPoint = (id, point) => {
      if (!isObservedWind(point)) return;
      if (!history.has(id)) history.set(id, new Map());
      history.get(id).set(Date.parse(point.time_utc), point);
    };
    for (const station of [...(evidence?.station_series || []), ...(coastal?.station_series || [])]) {
      if (!series.has(station.station_id) && hasStationWind(station.points || [])) {
        series.set(station.station_id, station.points);
      }
    }
    for (const point of [...(evidence?.observation_points || []), ...(coastal?.observation_points || [])]) {
      const prior = newest.get(point.station_id);
      if (!prior || Date.parse(point.time_utc) > Date.parse(prior.time_utc)) newest.set(point.station_id, point);
      addWindPoint(point.station_id, {time_utc: point.time_utc, obs_ws_ms: point.ws_ms, obs_wd_deg: point.wd_deg});
    }
    for (const [id, points] of Object.entries(coastal?.observation_history || {})) {
      for (const point of points) addWindPoint(id, point);
    }
    const ids = [...new Set([...newest.keys(), ...stations.keys(), ...history.keys()])].filter(id => !marineStations.has(id));
    const rows = ids.map(id => {
      const point = newest.get(id);
      const station = stations.get(id);
      const stationType = point?.station_type || station?.station_type;
      const airport = stationType === 'airport' || !!weatherNames[id];
      const marine = stationType === 'coastal_buoy' || stationType === 'coastal_station';
      const reading = stationWindReading(point, airport ? coastal?.fresh_for_minutes || 90 : marine ? 120 : 180);
      return {
        id, name: station?.name || weatherNames[id] || id,
        kind: airport ? 'airport' : marine ? 'coastal' : 'station',
        coords: pointCoordinates(point) || pointCoordinates(station),
        detail: airport ? 'Airport wind station' : marine ? 'Coastal wind station' : 'Wind observation',
        provider: point?.source || station?.source,
        windHistory: [...(history.get(id)?.values() || [])], stationSeries: series.get(id) || [],
        sensorTypes: ['wind'], speed: windSpeed(point?.ws_ms), direction: point?.wd_deg,
        readings: reading ? [reading] : [],
      };
    });

    for (const [id, station] of marineStations) {
      for (const point of station.wind_history || []) addWindPoint(id, point);
      const latestWind = {
        time_utc: station.wind_time_utc,
        obs_ws_ms: Number.isFinite(station.wind_speed_kt) ? station.wind_speed_kt / knotsPerMetrePerSecond : null,
        obs_wd_deg: station.wind_direction_deg,
      };
      if (!history.get(id)?.has(Date.parse(latestWind.time_utc))) addWindPoint(id, latestWind);
      const point = newest.get(id);
      const validationWind = stationWindReading(point, 120);
      const coastalReadings = rioBuoyReadings(station);
      const coastalWind = coastalReadings.find(reading => reading.name === 'Wind');
      const useValidationWind = validationWind && (!coastalWind || Date.parse(validationWind.time) > Date.parse(coastalWind.time));
      const readings = useValidationWind
        ? [validationWind, ...coastalReadings.filter(reading => reading.name !== 'Wind')] : coastalReadings;
      const windHistory = [...(history.get(id)?.values() || [])];
      rows.push({
        id, name: station.name, kind: 'coastal', coords: pointCoordinates(station),
        detail: station.exposure || 'Coastal station', provider: station.source, sourceUrl: station.source_url,
        archiveUrl: station.archive_url, archiveLabel: station.archive_label,
        sensorTypes: station.observes || [], knownSensors: true, readings,
        sourceOnly: station.status === 'source_link' && !readings.length && !windHistory.length,
        windHistory, stationSeries: series.get(id) || [],
        speed: useValidationWind ? windSpeed(point.ws_ms) : station.wind_speed_kt,
        direction: useValidationWind ? point.wd_deg : station.wind_direction_deg, waveHeight: station.wave_height_m,
      });
    }
    return rows;
  }

  function readingAge(reading) {
    return `${appTime.format(reading.time)} · ${fcAge(reading.time)}${reading.stale ? ' · stale' : ''}`;
  }

  function renderObservations() {
    const openId = [...stationMarkers].find(([, marker]) => marker.isPopupOpen())?.[0];
    observations.clearLayers();
    stationMarkers.clear();
    if (!currentLocation) return;
    for (const row of observationRows(validation)) {
      if (!row.coords) continue;
      const body = popup(row.name, row.detail);
      for (const reading of row.readings) {
        appendLine(body, `${reading.name} · ${reading.values.join(' · ')}`);
        appendLine(body, readingAge(reading), 'small');
      }
      if (!row.readings.length) appendLine(body, row.sourceOnly ? 'Check the provider for readings.' : 'No report in the loaded window.', 'small');
      if (row.provider) appendLine(body, row.provider, 'small');
      addProvider(body, row.sourceUrl);
      if (canOpenWindHistory(row)) {
        const history = cardText('button', 'overview-map-history', 'Wind history ↗');
        history.type = 'button';
        history.addEventListener('click', () => openWindHistory(row));
        body.append(history);
      }
      const wind = row.readings.find(reading => reading.name === 'Wind');
      const waves = row.readings.find(reading => reading.name === 'Waves');
      const value = wind && Number.isFinite(row.speed) ? `${row.speed.toFixed(1)} kt`
        : waves && Number.isFinite(row.waveHeight) ? `${row.waveHeight.toFixed(2)} m` : '';
      const status = (wind || waves)?.stale ? 'stale' : row.readings.length ? '' : 'unavailable';
      addObservationMarker(row.id, row.coords,
        icon(row.kind, value, wind ? row.direction : null, status), row.name, body);
    }
    if (onForecast && openId) stationMarkers.get(openId)?.openPopup();
  }

  function cardText(tag, className, value) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  }

  function observationCard(row) {
    const card = document.createElement('div');
    card.className = 'overview-observation-card';
    const hasHistory = canOpenWindHistory(row);
    const body = document.createElement(hasHistory || row.coords ? 'button' : 'div');
    body.className = 'overview-observation-body';
    if (hasHistory) {
      body.type = 'button';
      body.title = `Open wind history for ${row.name}`;
      body.addEventListener('click', () => openWindHistory(row));
    } else if (row.coords) {
      body.type = 'button';
      body.title = `Show ${row.name} on map`;
      body.addEventListener('click', () => focusStation(row.id));
    }
    body.append(cardText('span', 'overview-observation-title', row.name));
    if (row.detail) body.append(cardText('small', 'overview-observation-detail', row.detail));

    for (const [index, reading] of row.readings.entries()) {
      const measure = document.createElement('span');
      measure.className = `overview-observation-reading${index === 0 ? ' is-primary' : ''}`;
      const [main, ...details] = reading.values.join(' · ').split(' · ');
      const time = cardText('time', reading.stale ? 'is-stale' : '', readingAge(reading));
      time.dateTime = reading.time;
      measure.append(cardText('span', 'overview-observation-label', reading.name),
        cardText('strong', 'overview-observation-value', main));
      if (details.length) measure.append(cardText('small', '', details.join(' · ')));
      measure.append(time);
      body.append(measure);
    }

    if (row.sourceOnly && !row.readings.length) {
      body.append(cardText('small', 'overview-observation-missing', 'Source link only'));
    } else {
      for (const [kind, name] of [['wind', 'Wind'], ['waves', 'Waves'], ['swell', 'Swell']]) {
        if (row.sensorTypes.includes(kind) && !row.readings.some(reading => reading.name === name)) {
          body.append(cardText('small', 'overview-observation-missing', `No ${kind} report`));
        }
      }
      if (row.knownSensors && row.sensorTypes.length) {
        if (!row.sensorTypes.includes('wind') && !row.readings.some(reading => reading.name === 'Wind')) {
          body.append(cardText('small', 'overview-observation-detail', 'No wind sensor'));
        }
        if (!row.sensorTypes.some(kind => kind === 'waves' || kind === 'swell')
          && !row.readings.some(reading => reading.name !== 'Wind')) {
          body.append(cardText('small', 'overview-observation-detail', 'No wave sensor'));
        }
      }
      if (!row.sensorTypes.length && !row.readings.length) {
        body.append(cardText('small', 'overview-observation-missing', 'No recent report'));
      }
    }
    if (hasHistory) body.append(cardText('span', 'overview-observation-history', 'Wind history ↗'));
    card.append(body);
    const links = document.createElement('span');
    links.className = 'overview-observation-links';
    addProvider(links, row.sourceUrl, 'Source ↗');
    addProvider(links, row.archiveUrl, row.archiveLabel || 'Archive ↗');
    if (hasHistory && row.coords) {
      const showMap = cardText('button', 'overview-station-map', 'Map ↗');
      showMap.type = 'button';
      showMap.setAttribute('aria-label', `Show ${row.name} on map`);
      showMap.addEventListener('click', () => focusStation(row.id));
      links.append(showMap);
    }
    if (links.children.length) card.append(links);
    return card;
  }

  function renderCards(evidence) {
    if (!rioPointSelected()) return false;
    const host = document.getElementById('fcNowStations');
    if (!host) return false;
    host.replaceChildren();
    const latest = row => Math.max(0, ...row.readings.map(reading => Date.parse(reading.time) || 0));
    const rows = observationRows(evidence).sort((a, b) => latest(b) - latest(a));
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'fc-empty';
      empty.textContent = coastal ? 'No station reports available in this area.' : 'Station reports have not loaded.';
      host.append(empty);
      return true;
    }
    const cards = document.createElement('div');
    cards.className = 'overview-observation-cards';
    for (const row of rows) cards.append(observationCard(row));
    host.append(cards);
    if (rows.some(row => row.kind === 'airport' || row.kind === 'coastal')) {
      const note = document.createElement('p');
      note.className = 'overview-observation-note';
      note.textContent = 'Calibration uses nearby wind measurements, including airport and coastal stations, when matching archived forecasts are available.';
      host.append(note);
    }
    return true;
  }

  function pointForecast() {
    const models = forecast?.models || [];
    const blend = forecast?.blend?.hours?.length ? forecast.blend : null;
    const model = blend || models.find(model => model.model_id === forecast.winner_model_id) || models[0];
    const hours = model?.hours || [];
    const selected = Date.parse(chosenHour);
    const firstFuture = hours.find(hour => Date.parse(hour.time_utc) >= Date.now());
    const current = firstFuture || hours.findLast(hour => Date.now() - Date.parse(hour.time_utc) <= 3_600_000);
    const hour = chosenHour ? hours.find(hour => Date.parse(hour.time_utc) === selected) : current;
    if (!hour) return null;
    return {
      hour, name: blend ? 'Model blend' : modelNames[model.model_id] || model.model_id,
      speed: windSpeed(blend ? hour.corrected_ws_ms ?? hour.ws_ms : hour.ws_ms),
      direction: blend ? hour.corrected_wd_deg ?? hour.wd_deg : hour.wd_deg,
      gust: windSpeed(blend ? hour.corrected_gust_ms ?? hour.gust_ms : hour.gust_ms),
    };
  }

  function renderPoint() {
    const coords = pointCoordinates(currentLocation);
    if (!coords) {
      if (forecastMarker) map.removeLayer(forecastMarker);
      forecastMarker = null;
      return;
    }
    const next = pointForecast();
    const body = popup('Forecast at pin', currentLocation.name || `${coords[0].toFixed(4)}, ${coords[1].toFixed(4)}`);
    if (next) {
      appendLine(body, windText(next.speed, next.direction, next.gust));
      appendLine(body, `${next.name} · ${appTime.format(next.hour.time_utc)}`, 'small');
    } else {
      appendLine(body, chosenHour ? 'No values at this forecast time.' : 'Load a forecast to show wind at this point.', 'small');
    }
    const markerIcon = icon('forecast', next?.speed == null ? '' : `${next.speed.toFixed(1)} kt`, next?.direction);
    if (forecastMarker) {
      forecastMarker.setLatLng(coords).setIcon(markerIcon).setPopupContent(body);
      return;
    }
    forecastMarker = L.marker(coords, {icon: markerIcon, title: 'Forecast at pin', zIndexOffset: 500})
      .bindPopup(body, {maxWidth: 240}).addTo(map);
  }

  function setLocation(location) {
    const previous = currentLocation;
    currentLocation = location;
    const samePoint = (previous?.lat === location?.lat && previous?.lon === location?.lon && !!previous === !!location);
    if (!samePoint) {
      coastal = null;
      validation = null;
      forecast = null;
      chosenHour = null;
      forecastMarker?.closePopup();
      const coords = pointCoordinates(location);
      if (coords && appTime.isRio(location)) map.setView(coords, 12, {animate: false});
      else if (coords && !map.getBounds().contains(coords)) map.panTo(coords, {animate: false});
    }
    renderObservations();
    renderPoint();
  }

  function renderForecast(data, evidence) {
    forecast = data;
    if (!data) chosenHour = null;
    validation = evidence || data;
    renderObservations();
    renderPoint();
  }

  function renderCoastal(data) {
    coastal = data;
    renderObservations();
  }

  function renderValidation(data) {
    validation = data;
    renderObservations();
  }

  function focusStation(id) {
    const marker = stationMarkers.get(id);
    if (!onForecast || !marker) return false;
    map.panTo(marker.getLatLng());
    marker.openPopup();
    container.scrollIntoView({block: 'nearest'});
    return true;
  }

  function setForecastHour(time) {
    chosenHour = time || null;
    renderPoint();
  }

  appTime.onChange(() => { renderPoint(); renderObservations(); });
  return {sync, setLocation, renderForecast, renderCoastal, renderValidation, focusStation, setForecastHour, setRadar, renderCards};
})();

globalThis.renderOverviewObservations = globalThis.overviewMap.renderCards;
