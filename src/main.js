import {
  CAMERA_PRESETS,
  DEFAULT_CAMERA,
  GeoProjection,
  normalizeLon,
  parseHash,
} from './geo/projection.js';
import { MAJOR_CITIES } from './geo/coastlines.js';
import {
  MAX_OFFSET_HOURS,
  MIN_OFFSET_HOURS,
  SYNOPTIC_SCENARIOS,
  SynopticField,
  formatJstTimestamp,
  getBaseSynopticTimeMs,
} from './data/synopticModel.js';
import { LiveWeatherField } from './data/liveWeatherGrid.js';
import { fetchJmaWeatherMaps } from './data/jmaWeatherMap.js';
import { ScalarOverlayRenderer } from './engine/scalarOverlay.js';
import { WindParticleRenderer } from './engine/windParticles.js';
import { WeatherMapLayer } from './engine/weatherMapLayer.js';
import { ControlPanel } from './ui/controlPanel.js';
import { TimelineDock } from './ui/timelineDock.js';
import { JmaDrawer } from './ui/jmaDrawer.js';

const HOURS_PER_SEC_AT_1X = 6;
const HOUR_MS = 3600000;
const TOTAL_SPAN_HOURS = MAX_OFFSET_HOURS - MIN_OFFSET_HOURS;
const VALID_OVERLAYS = new Set(['cloud_precip', 'wind', 'mslp', 'temp', 'none']);
const VALID_LEVELS = new Set(['surface', '850hPa', '500hPa', '250hPa']);
const HASH_THROTTLE_MS = 350;

function clampOffset(offset) {
  if (!Number.isFinite(offset)) return -24;
  return Math.max(MIN_OFFSET_HOURS, Math.min(MAX_OFFSET_HOURS, offset));
}

function resolveProbeLabel(lon, lat) {
  const normLon = normalizeLon(lon);
  let bestCity = null;
  let bestDist = Infinity;
  for (const city of MAJOR_CITIES) {
    const dLon = normalizeLon(normLon - city.lon) * Math.cos((city.lat * Math.PI) / 180);
    const dLat = lat - city.lat;
    const dist = Math.hypot(dLon, dLat);
    if (dist < bestDist) {
      bestDist = dist;
      bestCity = city;
    }
  }
  if (bestCity && bestDist <= 0.45) {
    return bestCity.name;
  }
  if (bestCity && bestDist <= 2.2) {
    return `${bestCity.name}付近`;
  }
  return '観測地点';
}

function matchPresetId(camera) {
  for (const p of CAMERA_PRESETS) {
    const dLon = Math.abs(normalizeLon(camera.lon - p.lon));
    const dLat = Math.abs(camera.lat - p.lat);
    const dScale = Math.abs(camera.scaleFactor - p.scaleFactor);
    if (dLon < 0.25 && dLat < 0.25 && dScale < 0.04) {
      return p.id;
    }
  }
  return null;
}

function bootstrap() {
  const globeStage = document.getElementById('globe-stage');
  const overlayCanvas = document.getElementById('overlay-canvas');
  const geoCanvas = document.getElementById('geo-canvas');
  const windCanvas = document.getElementById('wind-canvas');
  const pinsCanvas = document.getElementById('pins-canvas');

  const controlRoot = document.getElementById('control-panel-root');
  const legendEl = document.getElementById('colorbar-legend');
  const timelineEl = document.getElementById('timeline-dock');
  const jmaDrawerEl = document.getElementById('jma-drawer');
  const jmaModalEl = document.getElementById('jma-modal');

  const hudTimeBadge = document.getElementById('hud-time-badge');
  const hudOffsetBadge = document.getElementById('hud-offset-badge');
  const hudPatternTag = document.getElementById('hud-pattern-tag');
  const liveStatusPill = document.getElementById('live-status-pill');
  const liveStatusText = document.getElementById('live-status-text');

  const statusToast = document.getElementById('status-toast');
  const statusToastMsg = document.getElementById('status-toast-msg');
  const statusToastClose = document.getElementById('status-toast-close');

  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const initialReducedMotion = Boolean(motionQuery?.matches);

  const parsedHash = parseHash(window.location.hash);
  const initialCamera = parsedHash?.camera ? { ...DEFAULT_CAMERA, ...parsedHash.camera } : { ...DEFAULT_CAMERA };
  const rawOverlay = parsedHash?.overlay === 'precip' ? 'cloud_precip' : parsedHash?.overlay;
  const initialOverlay = VALID_OVERLAYS.has(rawOverlay) ? rawOverlay : 'cloud_precip';
  const initialLevel = VALID_LEVELS.has(parsedHash?.level) ? parsedHash.level : 'surface';
  const initialOffset = parsedHash ? clampOffset(parsedHash.offsetHours) : -24;

  const scenariosList = Array.isArray(SYNOPTIC_SCENARIOS)
    ? SYNOPTIC_SCENARIOS
    : Object.values(SYNOPTIC_SCENARIOS || {});
  const defaultScenarioId = scenariosList[0]?.id || 'winter_cyclone';

  const state = {
    scenarioId: defaultScenarioId,
    dataMode: 'scenario',
    dataVersion: 1,
    offsetHours: initialOffset,
    isPlaying: !initialReducedMotion,
    speed: 1,
    reducedMotion: initialReducedMotion,
    overlayMode: initialOverlay,
    pinMetric: 'temp',
    level: initialLevel,
    projectionMode: initialCamera.mode || 'orthographic',
    activePresetId: matchPresetId(initialCamera),
    layers: {
      showIsobars: true,
      showFrontsAndCenters: true,
      showWind: true,
      showGraticule: true,
      showCities: true,
    },
    probe: {
      lon: 139.77,
      lat: 35.68,
      labelJa: '東京',
    },
    isLoadingLive: false,
    liveError: null,
  };

  const baseTimeMs = getBaseSynopticTimeMs();
  const synopticField = new SynopticField(state.scenarioId, baseTimeMs);
  let liveField = null;
  let liveFetchToken = 0;

  function getActiveField() {
    return state.dataMode === 'live' && liveField ? liveField : synopticField;
  }

  const stageRect = globeStage.getBoundingClientRect();
  const initW = Math.max(1, Math.round(stageRect.width || window.innerWidth || 1280));
  const initH = Math.max(1, Math.round(stageRect.height || window.innerHeight || 800));

  const projection = new GeoProjection(initW, initH, initialCamera);
  const overlayRenderer = new ScalarOverlayRenderer(overlayCanvas);
  const weatherMapLayer = new WeatherMapLayer(geoCanvas, pinsCanvas);
  const windParticles = new WindParticleRenderer(windCanvas, {
    particleCount: 4200,
    reducedMotion: state.reducedMotion,
    enabled: state.layers.showWind,
  });

  overlayRenderer.resize(initW, initH);
  weatherMapLayer.resize(initW, initH);
  windParticles.resize(initW, initH);
  overlayRenderer.rebuildProjectionCache(projection);

  let isScrubbing = false;
  let needsOverlayRender = true;
  let needsGeoRender = true;
  let needsFieldGridRebuild = true;
  let needsUiSync = true;
  let cachedProbeSeriesKey = '';
  let cachedProbeSeries = [];
  let hashTimer = null;
  let lastWrittenHash = '';
  let toastTimer = null;
  let lastFrameTime = performance.now();
  let rafId = null;

  function showToast(message, { isInfo = false, durationMs = 6000 } = {}) {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    statusToastMsg.textContent = message;
    statusToast.classList.toggle('is-info', isInfo);
    statusToast.classList.remove('hidden');
    if (durationMs > 0) {
      toastTimer = window.setTimeout(() => {
        statusToast.classList.add('hidden');
      }, durationMs);
    }
  }

  function hideToast() {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    statusToast.classList.add('hidden');
  }

  function scheduleHashUpdate() {
    if (hashTimer !== null) return;
    hashTimer = window.setTimeout(() => {
      hashTimer = null;
      const nextHash = projection.formatHash(state.offsetHours, state.overlayMode, state.level);
      if (nextHash && nextHash !== lastWrittenHash) {
        lastWrittenHash = nextHash;
        try {
          window.history.replaceState(null, '', nextHash);
        } catch {
          // Ignore sandboxed history restrictions
        }
      }
    }, HASH_THROTTLE_MS);
  }

  function markFieldAndViewDirty({ clearTrails = false, rebuildProjection = false } = {}) {
    if (clearTrails) {
      windParticles.clearTrails();
    }
    if (rebuildProjection) {
      windParticles.invalidateProjectionCache();
      overlayRenderer.rebuildProjectionCache(projection);
    }
    needsOverlayRender = true;
    needsGeoRender = true;
    needsFieldGridRebuild = true;
    needsUiSync = true;
    scheduleHashUpdate();
  }

  function toggleTempPrecipSwap() {
    if (state.overlayMode === 'temp' && state.pinMetric === 'precip') {
      state.overlayMode = 'cloud_precip';
      state.pinMetric = 'temp';
    } else {
      state.overlayMode = 'temp';
      state.pinMetric = 'precip';
    }
    needsOverlayRender = true;
    needsGeoRender = true;
    needsUiSync = true;
    scheduleHashUpdate();
    controlPanel.updateControls(state);
  }

  function resetCameraToJapan() {
    projection.setCamera(DEFAULT_CAMERA);
    state.projectionMode = DEFAULT_CAMERA.mode;
    state.activePresetId = 'japan';
    markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
    controlPanel.updateControls(state);
  }

  async function triggerLiveFetch() {
    if (state.isLoadingLive) return;
    const token = ++liveFetchToken;
    state.isLoadingLive = true;
    state.liveError = null;
    controlPanel.updateControls(state);
    updateTopStatusPill(getActiveField().getSynopticFeatures(state.offsetHours));

    try {
      const fetched = await LiveWeatherField.fetchEastAsiaGrid(synopticField);
      if (token !== liveFetchToken) return;
      liveField = fetched;
      state.isLoadingLive = false;
      state.dataMode = 'live';
      state.dataVersion += 1;
      markFieldAndViewDirty();
      controlPanel.updateControls(state);
      showToast('Open-Meteo から東アジア7日間実測＋72時間予想データを取得しました。', {
        isInfo: true,
        durationMs: 4200,
      });
    } catch (err) {
      if (token !== liveFetchToken) return;
      state.isLoadingLive = false;
      const reason =
        err instanceof Error && err.message ? err.message : '気象データの取得に失敗しました';
      state.liveError = reason;
      controlPanel.updateControls(state);
      updateTopStatusPill(getActiveField().getSynopticFeatures(state.offsetHours));
      showToast(`ライブデータを取得できませんでした（${reason}）。モデル表示を継続します。`, {
        isInfo: false,
        durationMs: 6500,
      });
    }
  }

  const controlPanel = new ControlPanel({
    containerEl: controlRoot,
    legendEl,
    callbacks: {
      onSwapChannels() {
        toggleTempPrecipSwap();
      },
      onFetchLive() {
        triggerLiveFetch();
      },
      onSelectScenario(scenarioId) {
        liveFetchToken += 1;
        state.isLoadingLive = false;
        state.liveError = null;
        state.dataMode = 'scenario';
        state.scenarioId = scenarioId;
        state.dataVersion += 1;
        synopticField.setScenario(scenarioId);
        hideToast();
        markFieldAndViewDirty();
        controlPanel.updateControls(state);
      },
      onSelectOverlay(overlayId) {
        if (state.overlayMode === overlayId) return;
        state.overlayMode = overlayId;
        needsOverlayRender = true;
        needsGeoRender = true;
        needsUiSync = true;
        scheduleHashUpdate();
        controlPanel.updateControls(state);
      },
      onSelectPinMetric(pinMetric) {
        const nextMetric = pinMetric === 'precip' ? 'precip' : 'temp';
        if (state.pinMetric === nextMetric) return;
        state.pinMetric = nextMetric;
        needsGeoRender = true;
        needsUiSync = true;
        controlPanel.updateControls(state);
      },
      onSelectLevel(levelId) {
        if (state.level === levelId) return;
        state.level = levelId;
        windParticles.clearTrails();
        markFieldAndViewDirty();
        controlPanel.updateControls(state);
      },
      onToggleLayer(layerKey) {
        if (!(layerKey in state.layers)) return;
        state.layers[layerKey] = !state.layers[layerKey];
        if (layerKey === 'showWind') {
          windParticles.setEnabled(state.layers.showWind);
          if (state.layers.showWind) {
            needsFieldGridRebuild = true;
          }
        } else {
          needsGeoRender = true;
        }
        controlPanel.updateControls(state);
      },
      onSelectPreset(preset) {
        if (!preset) return;
        projection.setCamera({
          lon: preset.lon,
          lat: preset.lat,
          scaleFactor: preset.scaleFactor,
        });
        state.activePresetId = preset.id;
        markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
        controlPanel.updateControls(state);
      },
      onSelectProjection(projMode) {
        if (state.projectionMode === projMode) return;
        state.projectionMode = projMode;
        projection.setCamera({ mode: projMode });
        markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
        controlPanel.updateControls(state);
      },
    },
  });

  const timelineDock = new TimelineDock(timelineEl, {
    onTogglePlay() {
      state.isPlaying = !state.isPlaying;
      needsUiSync = true;
    },
    onStep(delta) {
      state.offsetHours = clampOffset(Math.round(state.offsetHours) + delta);
      markFieldAndViewDirty();
    },
    onJumpToOffset(targetOffset) {
      state.offsetHours = clampOffset(targetOffset);
      markFieldAndViewDirty();
    },
    onSpeedChange(speed) {
      state.speed = speed;
      needsUiSync = true;
    },
    onSwapChannels() {
      toggleTempPrecipSwap();
    },
    onScrubStart() {
      isScrubbing = true;
      state.isPlaying = false;
      needsUiSync = true;
    },
    onScrub(val) {
      state.offsetHours = clampOffset(val);
      markFieldAndViewDirty();
    },
    onScrubEnd() {
      isScrubbing = false;
      needsUiSync = true;
    },
  });

  const jmaDrawer = new JmaDrawer({
    containerEl: jmaDrawerEl,
    modalEl: jmaModalEl,
  });

  function updateTopStatusPill(features) {
    const field = getActiveField();
    const scenario = field.getScenario?.();
    const activeBaseMs = field.baseTimeMs ?? baseTimeMs;
    const ts = formatJstTimestamp(activeBaseMs, state.offsetHours);

    hudTimeBadge.textContent = ts?.dateTimeJa || '--/-- --:00 JST';
    hudOffsetBadge.textContent = ts?.offsetTagJa || '実況(現在)';
    hudOffsetBadge.classList.remove('is-past', 'is-now', 'is-forecast');
    if (Math.abs(state.offsetHours) <= 0.5) {
      hudOffsetBadge.classList.add('is-now');
    } else if (state.offsetHours < 0) {
      hudOffsetBadge.classList.add('is-past');
    } else {
      hudOffsetBadge.classList.add('is-forecast');
    }

    hudPatternTag.textContent =
      features?.patternTagJa || scenario?.title || '総観場解析';

    liveStatusPill.classList.remove('is-live', 'is-loading', 'is-fallback');
    if (state.isLoadingLive) {
      liveStatusPill.classList.add('is-loading');
      liveStatusText.textContent = 'ライブ取得中…';
    } else if (state.dataMode === 'live') {
      liveStatusPill.classList.add('is-live');
      liveStatusText.textContent = 'ライブ実測＋72h予想';
    } else if (state.liveError) {
      liveStatusPill.classList.add('is-fallback');
      liveStatusText.textContent = 'オフライン維持';
    } else {
      liveStatusText.textContent = '10日間モデル';
    }
  }

  function syncAllLayersAndUi() {
    const field = getActiveField();
    const features = field.getSynopticFeatures(state.offsetHours);
    const scenario = field.getScenario?.();
    const activeBaseMs = field.baseTimeMs ?? baseTimeMs;
    const utcMs = activeBaseMs + state.offsetHours * HOUR_MS;

    if (needsOverlayRender) {
      overlayRenderer.render(
        projection,
        field,
        state.offsetHours,
        state.level,
        state.overlayMode,
        utcMs
      );
      needsOverlayRender = false;
    }

    if (needsGeoRender) {
      weatherMapLayer.render(projection, field, state.offsetHours, state.level, {
        utcMs,
        showIsobars: state.layers.showIsobars,
        showFrontsAndCenters: state.layers.showFrontsAndCenters,
        showGraticule: state.layers.showGraticule,
        showCities: state.layers.showCities,
        probe: state.probe,
        overlayMode: state.overlayMode,
        pinMetric: state.pinMetric,
      });
      needsGeoRender = false;
    }

    if (needsFieldGridRebuild && state.layers.showWind) {
      windParticles.rebuildFieldGrid(projection, field, state.offsetHours, state.level);
      needsFieldGridRebuild = false;
    }

    if (needsUiSync) {
      const probeKey = `${state.dataMode}:${state.scenarioId}:${state.dataVersion}:${state.probe.lon.toFixed(
        3
      )}:${state.probe.lat.toFixed(3)}`;
      if (probeKey !== cachedProbeSeriesKey) {
        cachedProbeSeriesKey = probeKey;
        cachedProbeSeries = field.samplePointSeries(
          state.probe.lon,
          state.probe.lat,
          'surface',
          2
        );
      }

      const surfaceSample = field.sampleField(
        state.probe.lon,
        state.probe.lat,
        state.offsetHours,
        'surface'
      );

      updateTopStatusPill(features);
      controlPanel.updateProbe(field, {
        probe: state.probe,
        offsetHours: state.offsetHours,
        level: state.level,
        dataVersion: state.dataVersion,
        pinMetric: state.pinMetric,
      });
      timelineDock.update({
        offsetHours: state.offsetHours,
        isPlaying: state.isPlaying,
        speed: state.speed,
        events: features?.events || scenario?.events || [],
        pointSeries: cachedProbeSeries,
        tempSeries: cachedProbeSeries,
        probeLabel: state.probe.labelJa,
        probeLon: state.probe.lon,
        probeLat: state.probe.lat,
        currentTemp: surfaceSample?.temp ?? 0,
        currentPrecip: surfaceSample?.precip ?? 0,
        baseTimeMs: activeBaseMs,
        pinMetric: state.pinMetric,
        isSwapped: state.overlayMode === 'temp' && state.pinMetric === 'precip',
      });
      jmaDrawer.update(state.offsetHours, features);
      needsUiSync = false;
    }
  }

  function tick(now) {
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
    lastFrameTime = now;

    if (state.isPlaying && !isScrubbing) {
      let nextOffset = state.offsetHours + dt * HOURS_PER_SEC_AT_1X * state.speed;
      if (nextOffset > MAX_OFFSET_HOURS) {
        nextOffset = MIN_OFFSET_HOURS + ((nextOffset - MAX_OFFSET_HOURS) % TOTAL_SPAN_HOURS);
      }
      state.offsetHours = nextOffset;
      needsOverlayRender = true;
      needsGeoRender = true;
      needsFieldGridRebuild = state.layers.showWind;
      needsUiSync = true;
      scheduleHashUpdate();
    }

    if (needsOverlayRender || needsGeoRender || needsFieldGridRebuild || needsUiSync) {
      syncAllLayersAndUi();
    }

    if (state.layers.showWind) {
      windParticles.stepAndRender(dt);
    }

    rafId = window.requestAnimationFrame(tick);
  }

  // Pointer Drag / Click-to-Probe / Wheel Zoom on Globe Stage
  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let isDragging = false;

  globeStage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerId !== null) return;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    lastX = e.clientX;
    lastY = e.clientY;
    isDragging = false;
    try {
      globeStage.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
  });

  globeStage.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointerId) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;

    if (!isDragging && Math.hypot(e.clientX - startX, e.clientY - startY) > 4) {
      isDragging = true;
      globeStage.classList.add('is-dragging');
    }

    if (isDragging && (dx !== 0 || dy !== 0)) {
      state.activePresetId = null;
      projection.dragBy(dx, dy);
      markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
      controlPanel.updateControls(state);
    }
  });

  function finishPointerInteraction(e, allowClickProbe) {
    if (e.pointerId !== activePointerId) return;
    const movedDist = Math.hypot(e.clientX - startX, e.clientY - startY);
    const wasDragging = isDragging;

    activePointerId = null;
    isDragging = false;
    globeStage.classList.remove('is-dragging');
    try {
      if (globeStage.hasPointerCapture?.(e.pointerId)) {
        globeStage.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic events
    }

    if (allowClickProbe && !wasDragging && movedDist <= 4) {
      const rect = globeStage.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const clickedCity = state.layers.showCities
        ? weatherMapLayer.findCityPinAt?.(sx, sy, projection)
        : null;
      if (clickedCity) {
        state.probe = {
          lon: clickedCity.lon,
          lat: clickedCity.lat,
          labelJa: clickedCity.name,
        };
        needsGeoRender = true;
        needsUiSync = true;
        return;
      }

      const hit = projection.invert(sx, sy);
      if (hit && hit.visible) {
        const lon = normalizeLon(hit.lon);
        state.probe = {
          lon,
          lat: hit.lat,
          labelJa: resolveProbeLabel(lon, hit.lat),
        };
        needsGeoRender = true;
        needsUiSync = true;
      }
    }
  }

  globeStage.addEventListener('pointerup', (e) => finishPointerInteraction(e, true));
  globeStage.addEventListener('pointercancel', (e) => finishPointerInteraction(e, false));

  globeStage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const dy =
        e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      if (!Number.isFinite(dy) || dy === 0) return;
      const factor = Math.max(0.76, Math.min(1.32, Math.exp(-dy * 0.0014)));
      state.activePresetId = null;
      projection.zoomBy(factor);
      markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
      controlPanel.updateControls(state);
    },
    { passive: false }
  );

  statusToastClose.addEventListener('click', hideToast);

  // Keyboard Shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      jmaDrawer.closeModal();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }

    if (e.code === 'Space') {
      e.preventDefault();
      state.isPlaying = !state.isPlaying;
      needsUiSync = true;
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const step = e.shiftKey ? -24 : -3;
      state.offsetHours = clampOffset(Math.round(state.offsetHours) + step);
      markFieldAndViewDirty();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.shiftKey ? 24 : 3;
      state.offsetHours = clampOffset(Math.round(state.offsetHours) + step);
      markFieldAndViewDirty();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      resetCameraToJapan();
    } else if (e.key === 'e' || e.key === 'E') {
      e.preventDefault();
      controlPanel.toggleDrawer();
    } else if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      jmaDrawer.toggle();
    } else if (e.key === 'x' || e.key === 'X') {
      e.preventDefault();
      toggleTempPrecipSwap();
    }
  });

  function handleResize() {
    const rect = globeStage.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || window.innerWidth || 1));
    const h = Math.max(1, Math.round(rect.height || window.innerHeight || 1));
    projection.setViewport(w, h);
    overlayRenderer.resize(w, h);
    weatherMapLayer.resize(w, h);
    windParticles.resize(w, h);
    markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
  }

  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(globeStage);
  }
  window.addEventListener('resize', handleResize);

  if (motionQuery?.addEventListener) {
    motionQuery.addEventListener('change', (e) => {
      state.reducedMotion = e.matches;
      windParticles.setReducedMotion(state.reducedMotion);
      if (state.reducedMotion) {
        state.isPlaying = false;
      }
      needsUiSync = true;
    });
  }

  // Initial Control Sync & Background JMA Weather Map Fetch
  controlPanel.updateControls(state);
  syncAllLayersAndUi();

  fetchJmaWeatherMaps()
    .then((res) => {
      jmaDrawer.setChartsState(res);
    })
    .catch(() => {
      jmaDrawer.setChartsState({ available: false, charts: [] });
    });

  lastFrameTime = performance.now();
  rafId = window.requestAnimationFrame(tick);

  window.addEventListener('beforeunload', () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    if (hashTimer) window.clearTimeout(hashTimer);
    if (toastTimer) window.clearTimeout(toastTimer);
    resizeObserver?.disconnect();
    window.removeEventListener('resize', handleResize);
    windParticles.destroy();
    overlayRenderer.destroy();
    weatherMapLayer.destroy?.();
    controlPanel.destroy();
    timelineDock.destroy();
    jmaDrawer.destroy();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
