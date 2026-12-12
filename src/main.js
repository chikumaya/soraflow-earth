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
import { NowcastTileManager, formatNowcastJst } from './data/jmaNowcast.js';
import { ScalarOverlayRenderer } from './engine/scalarOverlay.js';
import { WindParticleRenderer } from './engine/windParticles.js';
import { WeatherMapLayer } from './engine/weatherMapLayer.js';
import { ControlPanel } from './ui/controlPanel.js';
import { TimelineDock } from './ui/timelineDock.js';
import { JmaDrawer } from './ui/jmaDrawer.js';

const HOURS_PER_SEC_AT_1X = 0.25;
const MINUTES_PER_SEC_AT_1X = 1.25;
const HOUR_MS = 3600000;
const MIN_MS = 60000;
const TOTAL_SPAN_HOURS = MAX_OFFSET_HOURS - MIN_OFFSET_HOURS;
const VALID_OVERLAYS = new Set(['cloud_precip', 'wind', 'mslp', 'temp', 'none']);
const VALID_LEVELS = new Set(['surface', '850hPa', '500hPa', '250hPa']);
const HASH_THROTTLE_MS = 350;

function clampOffset(offset) {
  if (!Number.isFinite(offset)) return -24;
  return Math.max(MIN_OFFSET_HOURS, Math.min(MAX_OFFSET_HOURS, offset));
}

function clampMinutes(minutes, bounds) {
  const minM = Number.isFinite(bounds?.min) ? bounds.min : -180;
  const maxM = Number.isFinite(bounds?.max) ? bounds.max : 60;
  if (!Number.isFinite(minutes)) return 0;
  return Math.max(minM, Math.min(maxM, minutes));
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
    timelineMode: 'synoptic',
    offsetHours: initialOffset,
    nowcastMinutes: -60,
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
      showNowcast: true,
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
  let nowcastVersion = 0;
  let lastNotifiedNowcastOnMap = false;

  const nowcastManager = new NowcastTileManager({
    onUpdate() {
      nowcastVersion += 1;
      needsGeoRender = true;
      needsUiSync = true;
    },
  });

  function getActiveField() {
    return state.dataMode === 'live' && liveField ? liveField : synopticField;
  }

  function getEffectiveTiming() {
    const field = getActiveField();
    const activeBaseMs = field.baseTimeMs ?? baseTimeMs;
    if (state.timelineMode === 'nowcast') {
      const utcMs = nowcastManager.latestAnalysisUtcMs + state.nowcastMinutes * MIN_MS;
      const effectiveOffsetHours = clampOffset((utcMs - activeBaseMs) / HOUR_MS);
      return { field, activeBaseMs, utcMs, effectiveOffsetHours };
    }
    const utcMs = activeBaseMs + state.offsetHours * HOUR_MS;
    return { field, activeBaseMs, utcMs, effectiveOffsetHours: state.offsetHours };
  }

  function resolveActiveNowcastAtlas(utcMs) {
    if (!state.layers.showNowcast || !nowcastManager.available) return null;
    if (state.timelineMode === 'nowcast') {
      return nowcastManager.requestAtlasForMinutes(state.nowcastMinutes, projection.getCamera(), {
        prefetch: state.isPlaying,
      });
    }
    if (state.dataMode === 'live') {
      return nowcastManager.requestAtlasForUtcMs(utcMs, projection.getCamera(), {
        allowExtended: true,
        prefetch: state.isPlaying,
      });
    }
    return null;
  }

  function getUiControlState(nowcastActiveOnMap = lastNotifiedNowcastOnMap) {
    return {
      ...state,
      nowcastAvailable: nowcastManager.available,
      nowcastActiveOnMap: Boolean(nowcastActiveOnMap),
    };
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
      const timing = getEffectiveTiming();
      const nextHash = projection.formatHash(
        timing.effectiveOffsetHours,
        state.overlayMode,
        state.level
      );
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
    controlPanel.updateControls(getUiControlState());
  }

  function resetCameraToJapan() {
    projection.setCamera(DEFAULT_CAMERA);
    state.projectionMode = DEFAULT_CAMERA.mode;
    state.activePresetId = 'japan';
    markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
    controlPanel.updateControls(getUiControlState());
  }

  function setTimelineMode(mode) {
    const nextMode = mode === 'nowcast' ? 'nowcast' : 'synoptic';
    if (state.timelineMode === nextMode) return;
    state.timelineMode = nextMode;

    if (nextMode === 'nowcast') {
      state.layers.showNowcast = true;
      const bounds = nowcastManager.getTimeBoundsMinutes();
      state.nowcastMinutes = clampMinutes(state.nowcastMinutes, bounds);
      nowcastManager.ensureFresh();

      const cam = projection.getCamera();
      const dLon = Math.abs(normalizeLon(cam.lon - DEFAULT_CAMERA.lon));
      const dLat = Math.abs(cam.lat - DEFAULT_CAMERA.lat);
      if (dLon > 55 || dLat > 40) {
        projection.setCamera(DEFAULT_CAMERA);
        state.projectionMode = DEFAULT_CAMERA.mode;
        state.activePresetId = 'japan';
        windParticles.clearTrails();
        windParticles.invalidateProjectionCache();
        overlayRenderer.rebuildProjectionCache(projection);
      }

      if (state.dataMode !== 'live' && !liveField && !state.isLoadingLive) {
        triggerLiveFetch({ silentFallback: true });
      }
      if (!nowcastManager.available) {
        showToast(nowcastManager.reasonJa || '気象庁ナウキャストを取得しています…', {
          isInfo: true,
          durationMs: 4200,
        });
      }
    }

    markFieldAndViewDirty();
    controlPanel.updateControls(getUiControlState());
  }

  async function triggerLiveFetch({ silentFallback = false } = {}) {
    if (state.isLoadingLive) return;
    const token = ++liveFetchToken;
    state.isLoadingLive = true;
    state.liveError = null;
    controlPanel.updateControls(getUiControlState());
    const timing = getEffectiveTiming();
    updateTopStatusPill(timing.field.getSynopticFeatures(timing.effectiveOffsetHours), timing);

    try {
      const fetched = await LiveWeatherField.fetchEastAsiaGrid(synopticField);
      if (token !== liveFetchToken) return;
      liveField = fetched;
      state.isLoadingLive = false;
      state.dataMode = 'live';
      state.dataVersion += 1;
      markFieldAndViewDirty();
      controlPanel.updateControls(getUiControlState());
      if (!silentFallback) {
        showToast('Open-Meteo から東アジア7日間実測＋72時間予想データを取得しました。', {
          isInfo: true,
          durationMs: 4200,
        });
      }
    } catch (err) {
      if (token !== liveFetchToken) return;
      state.isLoadingLive = false;
      const reason =
        err instanceof Error && err.message ? err.message : '気象データの取得に失敗しました';
      state.liveError = reason;
      controlPanel.updateControls(getUiControlState());
      const errTiming = getEffectiveTiming();
      updateTopStatusPill(
        errTiming.field.getSynopticFeatures(errTiming.effectiveOffsetHours),
        errTiming
      );
      if (!silentFallback) {
        showToast(`ライブデータを取得できませんでした（${reason}）。モデル表示を継続します。`, {
          isInfo: false,
          durationMs: 6500,
        });
      }
    }
  }

  const controlPanel = new ControlPanel({
    containerEl: controlRoot,
    legendEl,
    callbacks: {
      onSwapChannels() {
        toggleTempPrecipSwap();
      },
      onToggleNowcastMode() {
        setTimelineMode(state.timelineMode === 'nowcast' ? 'synoptic' : 'nowcast');
      },
      onFetchLive() {
        triggerLiveFetch({ silentFallback: false });
      },
      onSelectScenario(scenarioId) {
        liveFetchToken += 1;
        state.isLoadingLive = false;
        state.liveError = null;
        state.dataMode = 'scenario';
        state.scenarioId = scenarioId;
        state.dataVersion += 1;
        if (state.timelineMode === 'nowcast') {
          state.timelineMode = 'synoptic';
        }
        synopticField.setScenario(scenarioId);
        hideToast();
        markFieldAndViewDirty();
        controlPanel.updateControls(getUiControlState());
      },
      onSelectOverlay(overlayId) {
        if (state.overlayMode === overlayId) return;
        state.overlayMode = overlayId;
        needsOverlayRender = true;
        needsGeoRender = true;
        needsUiSync = true;
        scheduleHashUpdate();
        controlPanel.updateControls(getUiControlState());
      },
      onSelectPinMetric(pinMetric) {
        const nextMetric = pinMetric === 'precip' ? 'precip' : 'temp';
        if (state.pinMetric === nextMetric) return;
        state.pinMetric = nextMetric;
        needsGeoRender = true;
        needsUiSync = true;
        controlPanel.updateControls(getUiControlState());
      },
      onSelectLevel(levelId) {
        if (state.level === levelId) return;
        state.level = levelId;
        windParticles.clearTrails();
        markFieldAndViewDirty();
        controlPanel.updateControls(getUiControlState());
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
          needsUiSync = true;
        }
        controlPanel.updateControls(getUiControlState());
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
        controlPanel.updateControls(getUiControlState());
      },
      onSelectProjection(projMode) {
        if (state.projectionMode === projMode) return;
        state.projectionMode = projMode;
        projection.setCamera({ mode: projMode });
        markFieldAndViewDirty({ clearTrails: true, rebuildProjection: true });
        controlPanel.updateControls(getUiControlState());
      },
    },
  });

  const timelineDock = new TimelineDock(timelineEl, {
    onSelectTimelineMode(mode) {
      setTimelineMode(mode);
    },
    onTogglePlay() {
      state.isPlaying = !state.isPlaying;
      needsUiSync = true;
    },
    onStep(delta) {
      if (state.timelineMode === 'nowcast') {
        const bounds = nowcastManager.getTimeBoundsMinutes();
        const snapped = Math.round(state.nowcastMinutes / 5) * 5 + delta;
        state.nowcastMinutes = clampMinutes(snapped, bounds);
      } else {
        state.offsetHours = clampOffset(Math.round(state.offsetHours) + delta);
      }
      markFieldAndViewDirty();
    },
    onJumpToOffset(targetVal) {
      if (state.timelineMode === 'nowcast') {
        const bounds = nowcastManager.getTimeBoundsMinutes();
        state.nowcastMinutes = clampMinutes(targetVal, bounds);
      } else {
        state.offsetHours = clampOffset(targetVal);
      }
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
      if (state.timelineMode === 'nowcast') {
        const bounds = nowcastManager.getTimeBoundsMinutes();
        state.nowcastMinutes = clampMinutes(val, bounds);
      } else {
        state.offsetHours = clampOffset(val);
      }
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

  function updateTopStatusPill(features, timing) {
    const field = timing?.field || getActiveField();
    const scenario = field.getScenario?.();
    const activeBaseMs = timing?.activeBaseMs ?? field.baseTimeMs ?? baseTimeMs;

    if (state.timelineMode === 'nowcast') {
      const snappedNowcastMin = Math.round(state.nowcastMinutes / 5) * 5;
      const hudNowcUtcMs = nowcastManager.latestAnalysisUtcMs + snappedNowcastMin * MIN_MS;
      const tsNowc = formatNowcastJst(
        hudNowcUtcMs,
        nowcastManager.latestAnalysisUtcMs
      );
      hudTimeBadge.textContent = tsNowc.dateTimeJa;
      hudOffsetBadge.textContent = tsNowc.offsetTagJa;
      hudOffsetBadge.classList.remove('is-past', 'is-now', 'is-forecast');
      if (Math.abs(tsNowc.offsetMinutes) < 1) {
        hudOffsetBadge.classList.add('is-now');
      } else if (tsNowc.offsetMinutes < 0) {
        hudOffsetBadge.classList.add('is-past');
      } else {
        hudOffsetBadge.classList.add('is-forecast');
      }
      hudPatternTag.textContent = '高解像度降水ナウキャスト (5分)';

      liveStatusPill.classList.remove('is-live', 'is-loading', 'is-fallback');
      if (state.isLoadingLive) {
        liveStatusPill.classList.add('is-loading');
        liveStatusText.textContent = '実測気流を取得中…';
      } else if (nowcastManager.available && state.dataMode === 'live') {
        liveStatusPill.classList.add('is-live');
        liveStatusText.textContent = '実測気流＋気象庁レーダー';
      } else if (nowcastManager.available) {
        liveStatusPill.classList.add('is-live');
        liveStatusText.textContent = '気象庁レーダー (5分)';
      } else {
        liveStatusPill.classList.add('is-fallback');
        liveStatusText.textContent = 'オフライン待機';
      }
      return;
    }

    const offsetH = timing?.effectiveOffsetHours ?? state.offsetHours;
    const ts = formatJstTimestamp(activeBaseMs, offsetH);

    hudTimeBadge.textContent = ts?.dateTimeJa || '--/-- --:00 JST';
    hudOffsetBadge.textContent = ts?.offsetTagJa || '実況(現在)';
    hudOffsetBadge.classList.remove('is-past', 'is-now', 'is-forecast');
    if (Math.abs(offsetH) <= 0.5) {
      hudOffsetBadge.classList.add('is-now');
    } else if (offsetH < 0) {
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
    const timing = getEffectiveTiming();
    const { field, activeBaseMs, utcMs, effectiveOffsetHours } = timing;
    const features = field.getSynopticFeatures(effectiveOffsetHours);
    const scenario = field.getScenario?.();
    const activeAtlas = resolveActiveNowcastAtlas(utcMs);
    const nowcastActiveOnMap = Boolean(
      activeAtlas &&
        (state.overlayMode === 'cloud_precip' ||
          state.overlayMode === 'precip' ||
          state.overlayMode === 'none')
    );
    const nowcastRadarSampler = activeAtlas
      ? (lon, lat) => nowcastManager.sampleMmAt(lon, lat, activeAtlas)
      : null;

    if (nowcastActiveOnMap !== lastNotifiedNowcastOnMap) {
      lastNotifiedNowcastOnMap = nowcastActiveOnMap;
      controlPanel.updateControls(getUiControlState(nowcastActiveOnMap));
    }

    if (needsOverlayRender) {
      overlayRenderer.render(
        projection,
        field,
        effectiveOffsetHours,
        state.level,
        state.overlayMode,
        utcMs
      );
      needsOverlayRender = false;
    }

    if (needsGeoRender) {
      weatherMapLayer.render(projection, field, effectiveOffsetHours, state.level, {
        utcMs,
        showIsobars: state.layers.showIsobars,
        showFrontsAndCenters: state.layers.showFrontsAndCenters,
        showGraticule: state.layers.showGraticule,
        showCities: state.layers.showCities,
        probe: state.probe,
        overlayMode: state.overlayMode,
        pinMetric: state.pinMetric,
        nowcastAtlas: activeAtlas,
        nowcastRadarSampler,
      });
      needsGeoRender = false;
    }

    if (needsFieldGridRebuild && state.layers.showWind) {
      windParticles.rebuildFieldGrid(projection, field, effectiveOffsetHours, state.level);
      needsFieldGridRebuild = false;
    }

    if (needsUiSync) {
      const probeKey = `${state.timelineMode}:${state.dataMode}:${state.scenarioId}:${state.dataVersion}:${
        state.timelineMode === 'nowcast' ? nowcastVersion : 0
      }:${state.probe.lon.toFixed(3)}:${state.probe.lat.toFixed(3)}`;
      if (probeKey !== cachedProbeSeriesKey) {
        cachedProbeSeriesKey = probeKey;
        cachedProbeSeries =
          state.timelineMode === 'nowcast'
            ? nowcastManager.sampleNowcastSeriesAt(
                state.probe.lon,
                state.probe.lat,
                field,
                activeBaseMs,
                'surface'
              )
            : field.samplePointSeries(state.probe.lon, state.probe.lat, 'surface', 2);
      }

      const surfaceSample = field.sampleField(
        state.probe.lon,
        state.probe.lat,
        effectiveOffsetHours,
        'surface'
      );
      const probeRadarMm = activeAtlas
        ? nowcastManager.sampleMmAt(state.probe.lon, state.probe.lat, activeAtlas)
        : null;
      const effectivePrecip =
        probeRadarMm !== null && Number.isFinite(probeRadarMm)
          ? probeRadarMm
          : surfaceSample?.precip ?? 0;

      updateTopStatusPill(features, timing);
      controlPanel.updateProbe(field, {
        probe: state.probe,
        offsetHours: effectiveOffsetHours,
        level: state.level,
        dataVersion: state.dataVersion,
        pinMetric: state.pinMetric,
        radarMmOverride: probeRadarMm,
      });
      timelineDock.update({
        timelineMode: state.timelineMode,
        offsetHours: state.offsetHours,
        nowcastMinutes: state.nowcastMinutes,
        nowcastBounds: nowcastManager.getTimeBoundsMinutes(),
        nowcastAvailable: nowcastManager.available,
        isPlaying: state.isPlaying,
        speed: state.speed,
        events: features?.events || scenario?.events || [],
        pointSeries: cachedProbeSeries,
        tempSeries: cachedProbeSeries,
        probeLabel: state.probe.labelJa,
        probeLon: state.probe.lon,
        probeLat: state.probe.lat,
        currentTemp: surfaceSample?.temp ?? 0,
        currentPrecip: effectivePrecip,
        baseTimeMs:
          state.timelineMode === 'nowcast' ? nowcastManager.latestAnalysisUtcMs : activeBaseMs,
        pinMetric: state.pinMetric,
        isSwapped: state.overlayMode === 'temp' && state.pinMetric === 'precip',
      });
      jmaDrawer.update(effectiveOffsetHours, features);
      needsUiSync = false;
    }
  }

  function tick(now) {
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
    lastFrameTime = now;

    if (state.isPlaying && !isScrubbing) {
      if (state.timelineMode === 'nowcast') {
        const bounds = nowcastManager.getTimeBoundsMinutes();
        const spanMin = Math.max(5, bounds.max - bounds.min);
        let nextMin = state.nowcastMinutes + dt * MINUTES_PER_SEC_AT_1X * state.speed;
        if (nextMin > bounds.max) {
          nextMin = bounds.min + ((nextMin - bounds.max) % spanMin);
        }
        state.nowcastMinutes = nextMin;
      } else {
        let nextOffset = state.offsetHours + dt * HOURS_PER_SEC_AT_1X * state.speed;
        if (nextOffset > MAX_OFFSET_HOURS) {
          nextOffset = MIN_OFFSET_HOURS + ((nextOffset - MAX_OFFSET_HOURS) % TOTAL_SPAN_HOURS);
        }
        state.offsetHours = nextOffset;
      }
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
      controlPanel.updateControls(getUiControlState());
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
      controlPanel.updateControls(getUiControlState());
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
      if (state.timelineMode === 'nowcast') {
        const stepMin = e.shiftKey ? -30 : -5;
        const bounds = nowcastManager.getTimeBoundsMinutes();
        state.nowcastMinutes = clampMinutes(
          Math.round(state.nowcastMinutes / 5) * 5 + stepMin,
          bounds
        );
      } else {
        const step = e.shiftKey ? -24 : -3;
        state.offsetHours = clampOffset(Math.round(state.offsetHours) + step);
      }
      markFieldAndViewDirty();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (state.timelineMode === 'nowcast') {
        const stepMin = e.shiftKey ? 30 : 5;
        const bounds = nowcastManager.getTimeBoundsMinutes();
        state.nowcastMinutes = clampMinutes(
          Math.round(state.nowcastMinutes / 5) * 5 + stepMin,
          bounds
        );
      } else {
        const step = e.shiftKey ? 24 : 3;
        state.offsetHours = clampOffset(Math.round(state.offsetHours) + step);
      }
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
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      setTimelineMode(state.timelineMode === 'nowcast' ? 'synoptic' : 'nowcast');
    }
  });

  let prevViewportW = window.innerWidth || initW;

  function handleResize() {
    const rect = globeStage.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || window.innerWidth || 1));
    const h = Math.max(1, Math.round(rect.height || window.innerHeight || 1));
    const vw = window.innerWidth || w;

    if (prevViewportW >= 1200 && vw < 1200) {
      controlPanel.toggleDrawer(false);
    }
    if (prevViewportW >= 1100 && vw < 1100) {
      jmaDrawer.toggle(false);
    }
    if (prevViewportW > 960 && vw <= 960) {
      controlPanel.toggleDrawer(false);
      jmaDrawer.toggle(false);
    }
    prevViewportW = vw;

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

  // Initial Control Sync & Background JMA Weather Map + Nowcast Fetch
  controlPanel.updateControls(getUiControlState());
  syncAllLayersAndUi();

  fetchJmaWeatherMaps()
    .then((res) => {
      jmaDrawer.setChartsState(res);
    })
    .catch(() => {
      jmaDrawer.setChartsState({ available: false, charts: [] });
    });

  nowcastManager
    .init()
    .then((res) => {
      if (res?.available) {
        const bounds = nowcastManager.getTimeBoundsMinutes();
        state.nowcastMinutes = clampMinutes(state.nowcastMinutes, bounds);
      }
      controlPanel.updateControls(getUiControlState());
      needsGeoRender = true;
      needsUiSync = true;
    })
    .catch(() => {
      controlPanel.updateControls(getUiControlState());
    });

  lastFrameTime = performance.now();
  rafId = window.requestAnimationFrame(tick);

  window.addEventListener('beforeunload', () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    if (hashTimer) window.clearTimeout(hashTimer);
    if (toastTimer) window.clearTimeout(toastTimer);
    resizeObserver?.disconnect();
    window.removeEventListener('resize', handleResize);
    nowcastManager.destroy();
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
