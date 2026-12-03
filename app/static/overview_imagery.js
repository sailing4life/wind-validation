(() => {
  const SATELLITE_URL = '/api/overview/satellite';
  const SATELLITE_SOURCE = 'https://www.star.nesdis.noaa.gov/GOES/sector.php?sat=G19&sector=ssa';
  const SATELLITE_LOOP = 'https://www.star.nesdis.noaa.gov/GOES/sector_band.php?sat=G19&sector=ssa&band=GEOCOLOR&length=12';
  const RADAR_SOURCE = 'https://dashboardradar.cor.rio/';
  const SATELLITE_INTERVAL = 10 * 60 * 1000;
  const RADAR_INTERVAL = 2 * 60 * 1000;
  const RADAR_MATCH = 12 * 60 * 1000;

  let panel;
  let preview;
  let satelliteTime;
  let satelliteExpand;
  let satelliteDialog;
  let satelliteDialogImage;
  let satelliteDialogTime;
  let satelliteView;
  let satelliteStatus;
  let satelliteFrame;
  let radarToggle;
  let radarStatus;
  let radarMode;
  let radarModeLabel;
  let radarFrames = [];
  let radarFrame;
  let displayedUrl = '';
  let mapTime = null;
  let imageRevision = 0;
  let radarState = '';
  let radarRevision = 0;
  let satelliteRevision = 0;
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
      const view = globalThis.overviewMap?.radarEchoState?.();
      const detail = {
        clear: 'No radar echoes in this view',
        echoes: 'Radar echoes in this view',
        outside: 'Outside the radar image',
      }[view];
      const observed = `Mendanha · ${appTime.format(radarFrame.time_utc)} (${appTime.label()})`;
      radarStatus.textContent = detail ? `${observed} · ${detail}` : observed;
    }
  }

  function renderSatelliteTime() {
    const time = satelliteFrame?.observedUtc;
    satelliteTime.hidden = !time;
    if (time) {
      const zone = appTime.label();
      satelliteTime.dateTime = time;
      satelliteTime.textContent = `${appTime.format(time)} ${zone.startsWith('Rio ·') ? 'Rio' : zone}`;
      satelliteDialogTime.textContent = `${appTime.format(time)} · ${zone}`;
    } else {
      satelliteDialogTime.textContent = 'Observation time appears in UTC on the image.';
    }
  }

  function renderSatelliteDialog() {
    satelliteDialogImage.src = satelliteFrame.url;
    satelliteDialogImage.alt = satelliteFrame.alt;
    renderSatelliteTime();
  }

  function removeSatellite() {
    if (satelliteDialog.open) satelliteDialog.close();
    preview.querySelector('img')?.remove();
    if (satelliteFrame) URL.revokeObjectURL(satelliteFrame.url);
    satelliteFrame = null;
    satelliteExpand.hidden = true;
    renderSatelliteTime();
  }

  function mount(element) {
    panel = element;
    const header = add(panel, 'header', '', 'overview-imagery-header');
    const title = add(header, 'div', '', 'overview-imagery-title');
    const heading = add(title, 'h2', 'Satellite');
    heading.id = 'overviewImageryHeading';
    add(title, 'p', 'GOES‑19 · GeoColor');
    satelliteTime = add(header, 'time', '', 'overview-imagery-time');
    satelliteTime.id = 'overviewSatelliteTime';
    satelliteTime.hidden = true;

    preview = add(panel, 'div', '', 'overview-satellite-frame');
    preview.id = 'overviewSatelliteFrame';
    satelliteStatus = add(preview, 'p', 'Loading satellite image…', 'overview-satellite-status');
    satelliteStatus.setAttribute('role', 'status');
    satelliteExpand = add(preview, 'button', '', 'overview-satellite-expand');
    satelliteExpand.type = 'button';
    satelliteExpand.hidden = true;
    satelliteExpand.setAttribute('aria-label', 'Enlarge satellite image');
    satelliteExpand.setAttribute('aria-haspopup', 'dialog');
    satelliteExpand.setAttribute('aria-controls', 'overviewSatelliteDialog');
    add(satelliteExpand, 'span', '⤢').setAttribute('aria-hidden', 'true');

    const controls = add(panel, 'div', '', 'overview-imagery-controls');
    satelliteView = add(controls, 'select');
    satelliteView.id = 'overviewSatelliteView';
    satelliteView.setAttribute('aria-label', 'Satellite view');
    add(satelliteView, 'option', 'Rio coast').value = 'rio';
    add(satelliteView, 'option', 'Southern South America').value = 'regional';
    satelliteView.value = 'rio';
    radarToggle = document.getElementById('overviewRadarToggle');
    radarStatus = document.getElementById('overviewRadarStatus');
    radarMode = document.getElementById('overviewRadarMode');
    radarModeLabel = document.getElementById('overviewRadarModeLabel');

    satelliteDialog = add(panel, 'dialog', '', 'overview-satellite-dialog');
    satelliteDialog.id = 'overviewSatelliteDialog';
    satelliteDialog.setAttribute('aria-labelledby', 'overviewSatelliteDialogTitle');
    satelliteDialog.setAttribute('aria-describedby', 'overviewSatelliteDialogTime');
    const dialogHeader = add(satelliteDialog, 'div', '', 'overview-satellite-dialog-header');
    add(dialogHeader, 'h2', 'Satellite image').id = 'overviewSatelliteDialogTitle';
    const closeForm = add(dialogHeader, 'form');
    closeForm.method = 'dialog';
    const close = add(closeForm, 'button', 'Close', 'btn-secondary');
    close.type = 'submit';
    close.autofocus = true;
    satelliteDialogTime = add(satelliteDialog, 'p');
    satelliteDialogTime.id = 'overviewSatelliteDialogTime';
    satelliteDialogImage = add(satelliteDialog, 'img');
    satelliteDialog.addEventListener('close', () => satelliteDialogImage.removeAttribute('src'));
    satelliteExpand.addEventListener('click', () => {
      if (!satelliteFrame || satelliteDialog.open) return;
      renderSatelliteDialog();
      satelliteDialog.showModal();
    });

    const links = add(panel, 'div', '', 'overview-imagery-links');
    sourceLink(links, SATELLITE_SOURCE, 'CIRA / NOAA GOES‑19');
    sourceLink(links, SATELLITE_LOOP, 'Satellite loop ↗');
    sourceLink(links, RADAR_SOURCE, 'COR Rio radar ↗');

    satelliteView.addEventListener('change', () => {
      satelliteRevision++;
      satelliteCheckedAt = 0;
      removeSatellite();
      satelliteStatus.textContent = 'Loading satellite image…';
      satelliteStatus.hidden = false;
      refresh();
    });
    radarToggle.addEventListener('change', () => {
      if (radarToggle.checked) refreshRadar(Date.now());
      else clearRadar();
    });
    radarMode?.addEventListener('change', selectRadarFrame);
    document.addEventListener('overview-map-time-selected', event => {
      mapTime = event.detail;
      if (radarToggle.checked && radarMode?.value !== 'live') selectRadarFrame();
    });
    appTime.onChange(() => {
      renderSatelliteTime();
      renderRadarStatus();
    });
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

  function satelliteUnavailable(revision) {
    if (revision !== satelliteRevision) return;
    satelliteStatus.textContent = satelliteFrame ? 'Could not refresh the satellite image.' : 'Satellite image unavailable.';
    satelliteStatus.hidden = false;
  }

  async function refreshSatellite(now) {
    if (now - satelliteCheckedAt < SATELLITE_INTERVAL) return;
    satelliteCheckedAt = now;
    const revision = ++satelliteRevision;
    const view = satelliteView.value;
    const alt = view === 'rio'
      ? 'Detail of the GOES‑19 GeoColor image with Rio de Janeiro marked. The observation time is printed on the image in UTC.'
      : 'GOES‑19 GeoColor satellite image of southern South America. The observation time is printed on the image in UTC.';
    try {
      const response = await fetch(`${SATELLITE_URL}?view=${view}&v=${Math.floor(now / SATELLITE_INTERVAL)}`);
      if (!response.ok) throw new Error('Satellite request failed');
      const image = await response.blob();
      if (revision !== satelliteRevision) return;
      const time = appTime.parse(response.headers.get('X-Observation-Time'));
      const observedUtc = Number.isFinite(time.getTime()) ? time.toISOString() : null;
      const url = URL.createObjectURL(image);
      const nextImage = document.createElement('img');
      nextImage.alt = alt;
      nextImage.decoding = 'async';
      nextImage.addEventListener('load', () => {
        if (revision !== satelliteRevision) {
          URL.revokeObjectURL(url);
          return;
        }
        const previousUrl = satelliteFrame?.url;
        preview.querySelector('img')?.remove();
        preview.prepend(nextImage);
        satelliteFrame = {url, alt, observedUtc};
        satelliteExpand.hidden = false;
        satelliteStatus.hidden = true;
        if (satelliteDialog.open) renderSatelliteDialog();
        else renderSatelliteTime();
        if (previousUrl) URL.revokeObjectURL(previousUrl);
      }, {once: true});
      nextImage.addEventListener('error', () => {
        URL.revokeObjectURL(url);
        satelliteUnavailable(revision);
      }, {once: true});
      nextImage.src = url;
    } catch {
      satelliteUnavailable(revision);
    }
  }

  function publishRadarTimes() {
    if (radarModeLabel) radarModeLabel.hidden = !radarToggle.checked;
    if (typeof CustomEvent !== 'function') return;
    document.dispatchEvent(new CustomEvent('overview-radar-times', {
      detail: radarToggle.checked ? radarFrames.map(frame => frame.time_utc) : [],
    }));
  }

  function clearRadar() {
    radarRevision++;
    imageRevision++;
    radarCheckedAt = 0;
    radarFrames = [];
    radarFrame = null;
    displayedUrl = '';
    radarState = '';
    globalThis.overviewMap?.setRadar(null);
    publishRadarTimes();
    renderRadarStatus();
  }

  async function selectRadarFrame() {
    if (!radarToggle.checked || !radarFrames.length) return;
    const now = Date.now();
    const target = Date.parse(mapTime);
    const live = radarMode?.value === 'live' || !Number.isFinite(target);
    const latest = radarFrames.at(-1);
    const candidate = live ? latest : radarFrames.reduce((a, b) => (
      Math.abs(Date.parse(b.time_utc) - target) < Math.abs(Date.parse(a.time_utc) - target) ? b : a
    ));
    const future = !live && target > now;
    const missing = !live && Math.abs(Date.parse(candidate.time_utc) - target) > RADAR_MATCH;
    if (future || missing || (live && latest.stale)) {
      imageRevision++;
      displayedUrl = '';
      globalThis.overviewMap?.setRadar(null);
      radarFrame = null;
      radarState = future ? 'Radar observations are available for past times.'
        : missing ? 'No Mendanha scan within 12 minutes of the selected time.'
          : `Mendanha frame from ${appTime.format(latest.time_utc)} (${appTime.label()}) is stale.`;
      renderRadarStatus();
      return;
    }
    if (displayedUrl === candidate.image_url) return;
    displayedUrl = candidate.image_url;
    const revision = ++imageRevision;
    radarFrame = null;
    radarState = 'Loading radar image…';
    renderRadarStatus();
    const attached = await globalThis.overviewMap?.setRadar(candidate, renderRadarStatus);
    if (revision !== imageRevision) return;
    if (attached === false) {
      displayedUrl = '';
      radarState = 'This Mendanha image is unavailable. Try another scan time.';
    } else {
      radarFrame = candidate;
      radarState = '';
    }
    renderRadarStatus();
  }

  async function refreshRadar(now) {
    if (!radarToggle.checked || now - radarCheckedAt < RADAR_INTERVAL) return;
    radarCheckedAt = now;
    if (radarModeLabel) radarModeLabel.hidden = false;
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
      radarFrames = (frame.frames || [frame]).filter(scan => scan.image_url && Number.isFinite(Date.parse(scan.time_utc)))
        .sort((a, b) => Date.parse(a.time_utc) - Date.parse(b.time_utc));
      publishRadarTimes();
      await selectRadarFrame();
    } catch {
      if (revision !== radarRevision) return;
      imageRevision++;
      displayedUrl = '';
      globalThis.overviewMap?.setRadar(null);
      radarFrame = null;
      radarFrames = [];
      publishRadarTimes();
      radarState = 'Radar overlay unavailable. Open COR Rio radar for the source view.';
    }
    renderRadarStatus();
  }

  function refresh() {
    if (!panel || panel.hidden || document.hidden) return;
    const now = Date.now();
    if (onScreen) refreshSatellite(now);
    refreshRadar(now);
  }

  globalThis.renderOverviewImagery = location => {
    const element = document.getElementById('overviewImagery');
    if (!element) return;
    element.hidden = !appTime.isRio(location);
    document.getElementById('overviewRadarControls').hidden = element.hidden;
    if (element.hidden) {
      if (satelliteDialog?.open) satelliteDialog.close();
      if (radarToggle?.checked) {
        radarToggle.checked = false;
        clearRadar();
      }
      return;
    }
    if (!panel) mount(element);
    refresh();
  };
})();
