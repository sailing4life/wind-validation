(() => {
  const SATELLITE_URL = '/api/overview/satellite';
  const SATELLITE_SOURCE = 'https://www.star.nesdis.noaa.gov/GOES/sector.php?sat=G19&sector=ssa';
  const SATELLITE_LOOP = 'https://www.star.nesdis.noaa.gov/GOES/sector_band.php?sat=G19&sector=ssa&band=GEOCOLOR&length=12';
  const RADAR_SOURCE = 'https://dashboardradar.cor.rio/';
  const SATELLITE_INTERVAL = 10 * 60 * 1000;
  const RADAR_INTERVAL = 2 * 60 * 1000;

  let panel;
  let preview;
  let satelliteStatus;
  let radarToggle;
  let radarStatus;
  let radarFrame;
  let radarState = '';
  let radarRevision = 0;
  let satelliteCheckedAt = 0;
  let radarCheckedAt = 0;
  let onScreen = true;

  function add(parent, tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    parent.append(element);
    return element;
  }

  function sourceLink(parent, url, label) {
    const link = add(parent, 'a', label);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }

  function renderRadarStatus() {
    radarStatus.hidden = !radarToggle.checked;
    if (!radarToggle.checked) return;
    if (radarState) {
      radarStatus.textContent = radarState;
    } else if (radarFrame) {
      radarStatus.textContent = `Mendanha · ${appTime.format(radarFrame.time_utc)} (${appTime.label()})`;
    }
  }

  function mount(element) {
    panel = element;
    const header = add(panel, 'header', '', 'overview-imagery-header');
    const heading = add(header, 'h2', 'Satellite');
    heading.id = 'overviewImageryHeading';
    const toggleLabel = add(header, 'label', '', 'overview-radar-switch');
    radarToggle = add(toggleLabel, 'input');
    radarToggle.id = 'overviewRadarToggle';
    radarToggle.type = 'checkbox';
    radarToggle.setAttribute('aria-describedby', 'overviewRadarStatus');
    add(toggleLabel, 'span', 'Radar on map');

    preview = add(panel, 'div', '', 'overview-satellite-frame');
    preview.id = 'overviewSatelliteFrame';
    satelliteStatus = add(preview, 'p', 'Loading satellite image…', 'overview-satellite-status');
    satelliteStatus.setAttribute('role', 'status');

    const links = add(panel, 'div', '', 'overview-imagery-links');
    sourceLink(links, SATELLITE_SOURCE, 'NOAA GOES‑19');
    sourceLink(links, SATELLITE_LOOP, 'Satellite loop ↗');
    sourceLink(links, RADAR_SOURCE, 'COR Rio radar ↗');
    radarStatus = add(panel, 'p', '', 'overview-radar-status');
    radarStatus.id = 'overviewRadarStatus';
    radarStatus.setAttribute('role', 'status');
    radarStatus.hidden = true;

    radarToggle.addEventListener('change', () => {
      radarRevision++;
      radarCheckedAt = 0;
      radarState = '';
      radarFrame = null;
      if (radarToggle.checked) refreshRadar(Date.now());
      else {
        globalThis.overviewMap?.setRadar(null);
        renderRadarStatus();
      }
    });
    appTime.onChange(renderRadarStatus);
    if (typeof IntersectionObserver === 'function') {
      const observer = new IntersectionObserver(([entry]) => {
        onScreen = entry.isIntersecting;
        if (onScreen) refresh();
      }, {rootMargin: '150px'});
      observer.observe(preview);
    }
    document.addEventListener('visibilitychange', refresh);
    setInterval(refresh, 60000);
  }

  function refreshSatellite(now) {
    if (now - satelliteCheckedAt < SATELLITE_INTERVAL) return;
    satelliteCheckedAt = now;
    const nextImage = document.createElement('img');
    nextImage.alt = 'GOES‑19 GeoColor satellite image of southern South America. The observation time is printed on the image in UTC.';
    nextImage.decoding = 'async';
    nextImage.addEventListener('load', () => {
      preview.querySelector('img')?.remove();
      preview.prepend(nextImage);
      satelliteStatus.hidden = true;
    }, {once: true});
    nextImage.addEventListener('error', () => {
      const retained = !!preview.querySelector('img');
      satelliteStatus.textContent = retained ? 'Could not refresh the satellite image.' : 'Satellite image unavailable.';
      satelliteStatus.hidden = false;
    }, {once: true});
    nextImage.src = `${SATELLITE_URL}?v=${Math.floor(now / SATELLITE_INTERVAL)}`;
  }

  async function refreshRadar(now) {
    if (!radarToggle.checked || now - radarCheckedAt < RADAR_INTERVAL) return;
    radarCheckedAt = now;
    const revision = ++radarRevision;
    if (!radarFrame) {
      radarState = 'Loading radar…';
      renderRadarStatus();
    }
    try {
      const response = await fetch('/api/overview/radar');
      if (!response.ok) throw new Error('Radar request failed');
      const frame = await response.json();
      if (revision !== radarRevision) return;
      if (!frame?.image_url || !frame.time_utc) throw new Error('Radar frame missing');
      if (frame.stale) {
        globalThis.overviewMap?.setRadar(null);
        radarFrame = null;
        radarState = `Mendanha frame from ${appTime.format(frame.time_utc)} (${appTime.label()}) is stale.`;
      } else {
        const attached = await globalThis.overviewMap?.setRadar(frame);
        if (revision !== radarRevision) return;
        if (attached === false) throw new Error('Radar image unavailable');
        radarFrame = frame;
        radarState = '';
      }
    } catch {
      if (revision !== radarRevision) return;
      globalThis.overviewMap?.setRadar(null);
      radarFrame = null;
      radarState = 'Radar overlay unavailable. Open COR Rio radar for the source view.';
    }
    renderRadarStatus();
  }

  function refresh() {
    if (!panel || panel.hidden || document.hidden || !onScreen) return;
    const now = Date.now();
    refreshSatellite(now);
    refreshRadar(now);
  }

  globalThis.renderOverviewImagery = location => {
    const element = document.getElementById('overviewImagery');
    if (!element) return;
    element.hidden = !appTime.isRio(location);
    if (element.hidden) {
      if (radarToggle?.checked) {
        radarToggle.checked = false;
        radarRevision++;
        radarCheckedAt = 0;
        radarFrame = null;
        globalThis.overviewMap?.setRadar(null);
        renderRadarStatus();
      }
      return;
    }
    if (!panel) mount(element);
    refresh();
  };
})();
