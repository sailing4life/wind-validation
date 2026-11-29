/* Plot systems with explicitly reported positions in a CHM/WMO analysis. */
window.briefingSynopticMap = (() => {
  const RIO = [-22.9068, -43.1729];
  const position = String.raw`\d{1,2}(?:\.\d+)?\s*°?\s*[NS]\s*[/,]?\s*\d{1,3}(?:\.\d+)?\s*°?\s*[EW]\b`;
  const positionParts = /^([\d.]+)\s*°?\s*([NS])\s*[/,]?\s*([\d.]+)\s*°?\s*([EW])\b/;
  const separator = String.raw`\s*(?:,\s*(?:AND\s+)?|(?:AND|TO|THEN|VIA)\s+)(?:AT\s+)?`;
  const front = String.raw`(?:(?:QUASI[- ]STATIONARY|Q[- ]?STNR|STATIONARY|STNR|COLD|WARM|OCCLUDED|OCCL)\s+)?(?:FRONT|FRT)`;
  const convergence = String.raw`INTERTROPICAL CONVERGENCE ZONE(?:\s*\(ITCZ\))?|ITCZ`;
  const lineTypes = String.raw`(?:${front}|${convergence})`;
  const charts = new WeakMap();
  const lineStyles = {
    cold: ['Cold front', '#1659bc'],
    warm: ['Warm front', '#be302b'],
    stationary: ['Stationary front', '#1659bc', '8 8'],
    occluded: ['Occluded front', '#803f96'],
    front: ['Front', '#34485b'],
    itcz: ['ITCZ', '#82521e', '7 7'],
  };

  function coordinates(positionText) {
    const [, lat, northSouth, lon, eastWest] = positionText.match(positionParts) || [];
    if (!(Number(lat) <= 90 && Number(lon) <= 180)) return null;
    return [Number(lat) * (northSouth === 'S' ? -1 : 1), Number(lon) * (eastWest === 'W' ? -1 : 1)];
  }

  function lineType(name) {
    if (/^(INTERTROPICAL|ITCZ)/.test(name)) return 'itcz';
    if (/^(QUASI|Q[- ]?STNR|STNR|STATIONARY)/.test(name)) return 'stationary';
    if (/^COLD/.test(name)) return 'cold';
    if (/^WARM/.test(name)) return 'warm';
    if (/^OCCL/.test(name)) return 'occluded';
    return 'front';
  }

  function systems(text) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').toUpperCase();
    // The full bulletin also includes warnings and forecast areas with coordinates.
    const analysis = cleaned.match(/\bPART\s+(?:TWO|2)\s*[-–:]?\s*(?:WEATHER\s+)?ANALYSIS\b(.*?)(?=\bPART\s+(?:THREE|3)\b|$)/)?.[1] ?? cleaned;
    const pressure = new RegExp(String.raw`\b(LOW|HIGH)(?:\s+PRESSURE)?(?:\s+CENT(?:RE|ER))?(?:\s+(\d{3,4})(?:\s+HPA)?)?\s+(?:(?:CENTRED|CENTERED)\s+)?(?:AT|NEAR)\s+(${position})`, 'g');
    const line = new RegExp(String.raw`\b(${lineTypes})\s+(?:(?:EXTENDING|EXTENDS)\s+)?(?:AT|ALONG|FROM|BETWEEN)\s+(${position}(?:${separator}${position})*)`, 'g');
    const markers = [];
    for (const [, kind, hpa, point] of analysis.matchAll(pressure)) {
      if (hpa && (Number(hpa) < 870 || Number(hpa) > 1100)) continue;
      const coordinate = coordinates(point);
      if (coordinate) markers.push({kind: kind.toLowerCase(), hpa, points: [coordinate]});
    }
    for (const [, name, points] of analysis.matchAll(line)) {
      const values = [...points.matchAll(new RegExp(position, 'g'))].map(match => coordinates(match[0]));
      // Joining around an invalid position would imply an unreported segment.
      if (values.length && values.every(Boolean)) markers.push({kind: lineType(name), points: values});
    }
    return markers;
  }

  function addFeature(layer, feature) {
    const {kind, hpa, points} = feature;
    if (kind === 'high' || kind === 'low') {
      const isHigh = kind === 'high';
      L.circleMarker(points[0], {
        radius: 6, weight: 1.5, color: '#fff', fillColor: isHigh ? '#1659bc' : '#be302b', fillOpacity: 1,
      }).bindTooltip(`${isHigh ? 'H' : 'L'}${hpa ? ` ${hpa} hPa` : ''}`, {
        permanent: true, direction: 'bottom', offset: [0, 5],
        className: 'bf-synoptic-pressure-label',
      }).addTo(layer);
      return;
    }
    const [label, color, dashArray] = lineStyles[kind];
    const style = {color, weight: kind === 'itcz' ? 3 : 4, opacity: 0.96, dashArray};
    const shape = points.length > 1
      ? L.polyline(points, style)
      : L.circleMarker(points[0], {radius: 4, ...style, fillOpacity: 0.85, fillColor: color});
    shape.bindTooltip(label, {
      permanent: true, direction: 'top', offset: [0, -9], className: 'bf-synoptic-feature',
    }).addTo(layer);
    if (kind === 'stationary' && points.length > 1) {
      L.polyline(points, {...style, color: '#be302b', dashOffset: '8', interactive: false}).addTo(layer);
    }
  }

  function render(host, text) {
    if (!host || typeof L === 'undefined') return false;
    const features = systems(text);
    let chart = charts.get(host);
    if (!features.length) {
      if (chart) {
        chart.resize?.disconnect();
        chart.map.remove();
        charts.delete(host);
      }
      return false;
    }
    if (!chart) {
      const map = L.map(host, {scrollWheelZoom: false, minZoom: 2, zoomSnap: 0.25});
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18, attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map);
      const layer = L.layerGroup().addTo(map);
      const resize = typeof ResizeObserver === 'undefined' ? null
        : new ResizeObserver(() => { if (host.clientWidth && host.clientHeight) map.invalidateSize({animate: false}); });
      resize?.observe(host);
      chart = {map, layer, resize, featuresKey: ''};
      charts.set(host, chart);
    }
    const featuresKey = JSON.stringify(features);
    chart.map.invalidateSize({animate: false});
    if (chart.featuresKey === featuresKey) return true;
    chart.featuresKey = featuresKey;
    chart.layer.clearLayers();
    L.circleMarker(RIO, {radius: 5, color: '#fff', weight: 1.5, fillColor: '#15273b', fillOpacity: 1})
      .bindTooltip('Rio', {permanent: true, direction: 'left', offset: [-5, 0], className: 'bf-synoptic-rio-label'})
      .addTo(chart.layer);
    features.forEach(feature => addFeature(chart.layer, feature));
    const frontsAndCenters = features.filter(feature => feature.kind !== 'itcz');
    const focus = frontsAndCenters.length ? frontsAndCenters : features;
    chart.map.fitBounds(L.latLngBounds([RIO, ...focus.flatMap(feature => feature.points)]), {
      padding: [44, 38], maxZoom: 6,
    });
    return true;
  }

  return {hasSystems: text => systems(text).length > 0, render};
})();
