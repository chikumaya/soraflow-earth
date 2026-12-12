import { CAMERA_PRESETS, normalizeLon } from '../geo/projection.js';
import {
  ALTITUDE_LEVELS,
  MAX_OFFSET_HOURS,
  MIN_OFFSET_HOURS,
  OVERLAY_MODES,
  SYNOPTIC_SCENARIOS,
  msToKnots,
  windDirToJa,
} from '../data/synopticModel.js';
import {
  getLegendConfig,
  getNowcastLegendConfig,
  getPinLegendConfig,
  getPrecipitationPinColor,
  getTemperaturePinColor,
} from '../engine/scalarOverlay.js';

const TOTAL_SPAN_HOURS = MAX_OFFSET_HOURS - MIN_OFFSET_HOURS;
const SVG_NS = 'http://www.w3.org/2000/svg';
const SPARK_W = 264;
const SPARK_H = 44;
const SPARK_PAD_Y = 5;

const OVERLAY_LABELS = {
  cloud_precip: '雲・降水',
  temp: '気温',
  wind: '風速',
  mslp: '海面気圧',
  none: '昼夜のみ',
  precip: '降水',
};

const PIN_METRIC_ITEMS = [
  { id: 'temp', label: '気温 (°C)' },
  { id: 'precip', label: '降水量 (mm/h)' },
];

const LEVEL_LABELS = {
  surface: '地上',
  '850hPa': '850hPa',
  '500hPa': '500hPa',
  '250hPa': '250hPa',
};

const MAP_LAYER_ITEMS = [
  { key: 'showIsobars', label: '等圧線' },
  { key: 'showFrontsAndCenters', label: '高・低・前線' },
  { key: 'showWind', label: '気流粒子' },
  { key: 'showNowcast', label: '雨雲レーダー' },
  { key: 'showGraticule', label: '緯経線' },
  { key: 'showCities', label: '地点ピン' },
];

const PROJECTION_ITEMS = [
  { id: 'orthographic', label: '正射投影' },
  { id: 'equirectangular', label: '正距円筒' },
];

function normalizeList(collection, fallbackMap) {
  const arr = Array.isArray(collection) ? collection : Object.values(collection || {});
  return arr.map((item) => {
    if (typeof item === 'string') {
      return { id: item, label: fallbackMap?.[item] || item };
    }
    const id = item.id || item.key || item.value;
    return {
      ...item,
      id,
      label: item.label || item.labelJa || item.title || fallbackMap?.[id] || id,
    };
  });
}

function formatCoords(lon, lat) {
  const normLon = normalizeLon(lon);
  const latStr = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}`;
  const lonStr = `${Math.abs(normLon).toFixed(2)}°${normLon >= 0 ? 'E' : 'W'}`;
  return `${latStr}, ${lonStr}`;
}

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export class ControlPanel {
  /**
   * @param {{ containerEl: HTMLElement, legendEl?: HTMLElement, callbacks: object }} config
   */
  constructor({ containerEl, legendEl = null, callbacks = {} }) {
    this.containerEl = containerEl;
    this.legendEl = legendEl;
    this.callbacks = callbacks;
    this.isOpen = typeof window !== 'undefined' ? window.innerWidth >= 1200 : true;

    this._seriesCacheKey = '';
    this._cachedSeries = [];
    this._windRange = { min: 0, max: 20 };
    this._mslpRange = { min: 990, max: 1030 };
    this._lastLegendKey = '';

    this._buildDom();
    this._syncDrawerVisibility();
  }

  _buildDom() {
    this.containerEl.textContent = '';

    // 1. Collapsible earth control drawer
    this.drawerEl = document.createElement('div');
    this.drawerEl.id = 'earth-drawer';
    this.drawerEl.className = 'earth-drawer glass-card';

    // Section: 雲・降水 / 気温 チャネル入替カード
    const swapSec = this._createSection('表示チャネル入替');
    this.swapBtn = document.createElement('button');
    this.swapBtn.type = 'button';
    this.swapBtn.id = 'btn-drawer-swap';
    this.swapBtn.className = 'pill-btn is-swap-btn';
    this.swapBtn.title = '前景とピン/グラフの「雲・降水 ⇄ 気温」を入れ替えます (Xキー)';

    const swapTopRow = document.createElement('div');
    swapTopRow.className = 'swap-btn-top';
    const swapLabel = document.createElement('span');
    swapLabel.textContent = '⇄ 雲・降水 / 気温 を入れ替え';
    const swapKbd = document.createElement('span');
    swapKbd.className = 'swap-kbd-tag';
    swapKbd.textContent = 'X';
    swapTopRow.append(swapLabel, swapKbd);

    this.swapStatusEl = document.createElement('div');
    this.swapStatusEl.className = 'swap-btn-status';
    this.swapStatusEl.textContent = '標準: 前景=雲・降水 / ピン=気温';

    this.swapBtn.append(swapTopRow, this.swapStatusEl);
    this.swapBtn.addEventListener('click', () => {
      this.callbacks.onSwapChannels?.();
    });
    swapSec.appendChild(this.swapBtn);
    this.drawerEl.appendChild(swapSec);

    // Section: データ (Live + Scenarios)
    const dataSec = this._createSection('データ');
    this.liveBtn = document.createElement('button');
    this.liveBtn.type = 'button';
    this.liveBtn.id = 'btn-live-fetch';
    this.liveBtn.className = 'pill-btn is-live-btn';
    const liveLabel = document.createElement('span');
    liveLabel.textContent = 'ライブ (過去7日〜+72h)';
    this.liveBadgeEl = document.createElement('span');
    this.liveBadgeEl.className = 'live-badge-mini';
    this.liveBadgeEl.textContent = 'Open-Meteo';
    this.liveBtn.append(liveLabel, this.liveBadgeEl);
    this.liveBtn.addEventListener('click', () => {
      this.callbacks.onFetchLive?.();
    });
    dataSec.appendChild(this.liveBtn);

    this.nowcastModeBtn = document.createElement('button');
    this.nowcastModeBtn.type = 'button';
    this.nowcastModeBtn.id = 'btn-drawer-nowcast';
    this.nowcastModeBtn.className = 'pill-btn is-scenario';
    this.nowcastModeBtn.title = '気象庁 高解像度降水ナウキャスト (5分刻み -3h〜+60分) (Nキー)';
    const nowcastLabel = document.createElement('span');
    nowcastLabel.textContent = '雨雲ナウキャスト (5分刻み)';
    this.nowcastBadgeEl = document.createElement('span');
    this.nowcastBadgeEl.className = 'swap-kbd-tag';
    this.nowcastBadgeEl.textContent = 'N';
    this.nowcastModeBtn.append(nowcastLabel, this.nowcastBadgeEl);
    this.nowcastModeBtn.addEventListener('click', () => {
      this.callbacks.onToggleNowcastMode?.();
    });
    dataSec.appendChild(this.nowcastModeBtn);

    const scenarioGrid = document.createElement('div');
    scenarioGrid.className = 'pill-grid';
    this.scenarioBtns = new Map();
    const scenarios = normalizeList(SYNOPTIC_SCENARIOS);
    for (const sc of scenarios) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn is-scenario';
      btn.dataset.scenarioId = sc.id;
      btn.title = sc.subtitle || sc.label;

      const textSpan = document.createElement('span');
      textSpan.textContent = sc.title || sc.label;
      btn.appendChild(textSpan);

      btn.addEventListener('click', () => {
        this.callbacks.onSelectScenario?.(sc.id);
      });
      scenarioGrid.appendChild(btn);
      this.scenarioBtns.set(sc.id, btn);
    }
    dataSec.appendChild(scenarioGrid);
    this.drawerEl.appendChild(dataSec);

    // Section: マップ前景
    const overlaySec = this._createSection('マップ前景');
    const overlayGrid = document.createElement('div');
    overlayGrid.className = 'pill-grid';
    this.overlayBtns = new Map();
    const overlays = normalizeList(OVERLAY_MODES, OVERLAY_LABELS);
    for (const ov of overlays) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.dataset.overlayId = ov.id;
      btn.textContent = OVERLAY_LABELS[ov.id] || ov.label;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectOverlay?.(ov.id);
      });
      overlayGrid.appendChild(btn);
      this.overlayBtns.set(ov.id, btn);
    }
    overlaySec.appendChild(overlayGrid);
    this.drawerEl.appendChild(overlaySec);

    // Section: ピン＆グラフ
    const pinSec = this._createSection('ピン＆グラフ');
    const pinGrid = document.createElement('div');
    pinGrid.className = 'pill-grid cols-2';
    this.pinMetricBtns = new Map();
    for (const item of PIN_METRIC_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.dataset.pinMetric = item.id;
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectPinMetric?.(item.id);
      });
      pinGrid.appendChild(btn);
      this.pinMetricBtns.set(item.id, btn);
    }
    pinSec.appendChild(pinGrid);
    this.drawerEl.appendChild(pinSec);

    // Section: 高度
    const levelSec = this._createSection('高度');
    const levelGrid = document.createElement('div');
    levelGrid.className = 'pill-grid cols-4';
    this.levelBtns = new Map();
    const levels = normalizeList(ALTITUDE_LEVELS, LEVEL_LABELS);
    for (const lv of levels) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn tabular-nums';
      btn.dataset.levelId = lv.id;
      btn.textContent = LEVEL_LABELS[lv.id] || lv.label;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectLevel?.(lv.id);
      });
      levelGrid.appendChild(btn);
      this.levelBtns.set(lv.id, btn);
    }
    levelSec.appendChild(levelGrid);
    this.drawerEl.appendChild(levelSec);

    // Section: 天気図表示
    const layerSec = this._createSection('天気図表示');
    const layerGrid = document.createElement('div');
    layerGrid.className = 'pill-grid';
    this.layerBtns = new Map();
    for (const item of MAP_LAYER_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.dataset.layerKey = item.key;
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        this.callbacks.onToggleLayer?.(item.key);
      });
      layerGrid.appendChild(btn);
      this.layerBtns.set(item.key, btn);
    }
    layerSec.appendChild(layerGrid);
    this.drawerEl.appendChild(layerSec);

    // Section: 視点・投影
    const viewSec = this._createSection('視点・投影');
    const presetGrid = document.createElement('div');
    presetGrid.className = 'pill-grid cols-2';
    this.presetBtns = new Map();
    const presets = normalizeList(CAMERA_PRESETS);
    for (const preset of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.dataset.presetId = preset.id;
      btn.textContent = preset.label;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectPreset?.(preset);
      });
      presetGrid.appendChild(btn);
      this.presetBtns.set(preset.id, btn);
    }
    viewSec.appendChild(presetGrid);

    const projGrid = document.createElement('div');
    projGrid.className = 'pill-grid cols-2';
    this.projectionBtns = new Map();
    for (const proj of PROJECTION_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.dataset.projMode = proj.id;
      btn.textContent = proj.label;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectProjection?.(proj.id);
      });
      projGrid.appendChild(btn);
      this.projectionBtns.set(proj.id, btn);
    }
    viewSec.appendChild(projGrid);
    this.drawerEl.appendChild(viewSec);

    // Attribution, License & Disclaimer Footer
    const attributionEl = document.createElement('footer');
    attributionEl.className = 'drawer-attribution';

    const makeLink = (href, text) => {
      const a = document.createElement('a');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = text;
      return a;
    };

    const meteoLine = document.createElement('div');
    meteoLine.append(
      '気象データ: ',
      makeLink('https://open-meteo.com/', 'Weather data by Open-Meteo.com'),
      ' (CC BY 4.0 · 非商用)'
    );

    const jmaLine = document.createElement('div');
    jmaLine.append(
      '天気図・雨雲出典: ',
      makeLink('https://www.jma.go.jp/bosai/weather_map/', '気象庁ホームページ'),
      '（天気図・高解像度降水ナウキャスト）'
    );

    const codeLine = document.createElement('div');
    codeLine.append(
      'コード: ',
      makeLink('https://github.com/chikumaya/soraflow-earth', 'GitHub (MIT License)')
    );

    const disclaimerEl = document.createElement('div');
    disclaimerEl.className = 'drawer-disclaimer';
    disclaimerEl.textContent =
      '※気象の直感的理解を目的とした可視化です。防災等の判断には気象庁の最新発表をご確認ください。';

    attributionEl.append(meteoLine, jmaLine, codeLine, disclaimerEl);
    this.drawerEl.appendChild(attributionEl);

    // 2. Always-visible Probe Telemetry Card
    this.probeCardEl = document.createElement('section');
    this.probeCardEl.id = 'probe-card';
    this.probeCardEl.className = 'probe-card glass-card';
    this.probeCardEl.setAttribute('aria-label', '選択地点の観測テレメトリ');

    const probeHeader = document.createElement('div');
    probeHeader.className = 'probe-header';
    const titleGroup = document.createElement('div');
    titleGroup.className = 'probe-title-group';
    this.probeReticleDotEl = document.createElement('span');
    this.probeReticleDotEl.className = 'probe-reticle-dot';
    this.probeReticleDotEl.setAttribute('aria-hidden', 'true');
    this.probeNameEl = document.createElement('span');
    this.probeNameEl.className = 'probe-location-name';
    this.probeNameEl.textContent = '東京';
    titleGroup.append(this.probeReticleDotEl, this.probeNameEl);

    this.probeCoordsEl = document.createElement('span');
    this.probeCoordsEl.className = 'probe-coords tabular-nums';
    this.probeCoordsEl.textContent = '35.68°N, 139.77°E';
    probeHeader.append(titleGroup, this.probeCoordsEl);

    const metricsGrid = document.createElement('div');
    metricsGrid.className = 'probe-metrics';

    const windTile = document.createElement('div');
    windTile.className = 'probe-metric probe-metric-wind';
    const windTextWrap = document.createElement('div');
    const windLabel = document.createElement('div');
    windLabel.className = 'probe-metric-label';
    windLabel.textContent = '風向・風速';
    this.probeWindEl = document.createElement('div');
    this.probeWindEl.className = 'probe-metric-val tabular-nums';
    this.probeWindEl.textContent = '-- m/s (-- kt) · --';
    windTextWrap.append(windLabel, this.probeWindEl);

    this.windArrowSvg = createSvgEl('svg', {
      class: 'probe-wind-arrow',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2.3',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    this.windArrowSvg.appendChild(
      createSvgEl('path', { d: 'M12 19V5M12 5l-5 5M12 5l5 5' })
    );
    windTile.append(windTextWrap, this.windArrowSvg);

    const mslpTile = this._createMetricTile('海面気圧');
    this.probeMslpEl = mslpTile.valEl;

    const tempTile = this._createMetricTile('気温', true);
    this.probeTempEl = tempTile.valEl;
    this.probeTempDotEl = tempTile.dotEl;

    const precipTile = this._createMetricTile('降水量', true);
    this.probePrecipEl = precipTile.valEl;
    this.probePrecipDotEl = precipTile.dotEl;

    metricsGrid.append(windTile, mslpTile.el, tempTile.el, precipTile.el);

    // Mini 10-day Dual Sparkline (-168h..+72h)
    const sparkWrap = document.createElement('div');
    sparkWrap.className = 'probe-sparkline-wrap';
    const sparkHead = document.createElement('div');
    sparkHead.className = 'probe-sparkline-head';
    const sparkTitle = document.createElement('span');
    sparkTitle.textContent = '10日間 風速·気圧';
    const sparkLegend = document.createElement('span');
    sparkLegend.className = 'spark-legend';
    sparkLegend.innerHTML =
      '<span class="spark-legend-item"><span class="spark-swatch" style="background:#38bdf8"></span>風速</span>' +
      '<span class="spark-legend-item"><span class="spark-swatch" style="background:#fbbf24"></span>気圧</span>';
    sparkHead.append(sparkTitle, sparkLegend);

    this.sparkSvg = createSvgEl('svg', {
      class: 'probe-sparkline-svg',
      viewBox: `0 0 ${SPARK_W} ${SPARK_H}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': '選択地点の風速と海面気圧の10日間推移グラフ',
    });

    const nowX = ((0 - MIN_OFFSET_HOURS) / TOTAL_SPAN_HOURS) * SPARK_W;
    this.sparkSvg.appendChild(
      createSvgEl('rect', {
        x: nowX.toFixed(1),
        y: 0,
        width: (SPARK_W - nowX).toFixed(1),
        height: SPARK_H,
        fill: 'rgba(251, 191, 36, 0.08)',
      })
    );
    this.sparkSvg.appendChild(
      createSvgEl('line', {
        x1: nowX.toFixed(1),
        y1: 0,
        x2: nowX.toFixed(1),
        y2: SPARK_H,
        stroke: 'rgba(52, 211, 153, 0.55)',
        'stroke-width': 1,
        'stroke-dasharray': '2 2',
      })
    );

    this.sparkMslpPath = createSvgEl('path', {
      fill: 'none',
      stroke: '#fbbf24',
      'stroke-width': 1.35,
      'stroke-opacity': 0.88,
      'stroke-linejoin': 'round',
    });
    this.sparkWindPath = createSvgEl('path', {
      fill: 'none',
      stroke: '#38bdf8',
      'stroke-width': 1.5,
      'stroke-linejoin': 'round',
    });
    this.sparkCursorLine = createSvgEl('line', {
      x1: nowX,
      y1: 0,
      x2: nowX,
      y2: SPARK_H,
      stroke: 'rgba(241, 245, 249, 0.85)',
      'stroke-width': 1.25,
    });
    this.sparkMslpDot = createSvgEl('circle', {
      cx: nowX,
      cy: SPARK_H / 2,
      r: 2.5,
      fill: '#fbbf24',
      stroke: '#02050d',
      'stroke-width': 1,
    });
    this.sparkWindDot = createSvgEl('circle', {
      cx: nowX,
      cy: SPARK_H / 2,
      r: 2.7,
      fill: '#38bdf8',
      stroke: '#02050d',
      'stroke-width': 1,
    });

    this.sparkSvg.append(
      this.sparkMslpPath,
      this.sparkWindPath,
      this.sparkCursorLine,
      this.sparkMslpDot,
      this.sparkWindDot
    );
    sparkWrap.append(sparkHead, this.sparkSvg);

    this.probeCardEl.append(probeHeader, metricsGrid, sparkWrap);

    // 3. Compact Toggle Row (`earth ☰`)
    const toggleRow = document.createElement('div');
    toggleRow.className = 'drawer-toggle-row';

    this.toggleBtn = document.createElement('button');
    this.toggleBtn.type = 'button';
    this.toggleBtn.id = 'btn-toggle-drawer';
    this.toggleBtn.className = 'earth-toggle-btn';
    this.toggleBtn.title = '設定パネルを開閉 (Eキー)';
    this.toggleBtn.innerHTML = '<span>earth ☰</span><span class="toggle-tag">設定</span>';
    this.toggleBtn.addEventListener('click', () => {
      this.toggleDrawer();
    });

    const kbdHint = document.createElement('span');
    kbdHint.className = 'kbd-hint-pill';
    kbdHint.title = 'ドラッグで回転 · クリックで地点観測 · Nで雨雲 · Xで入替 · Eで設定 · Mで天気図';
    kbdHint.textContent = 'N:雨雲 · X:入替 · E:設定';
    toggleRow.append(this.toggleBtn, kbdHint);

    this.containerEl.append(this.drawerEl, this.probeCardEl, toggleRow);
  }

  _createSection(title) {
    const sec = document.createElement('div');
    sec.className = 'drawer-section';
    const head = document.createElement('div');
    head.className = 'drawer-section-head';
    const label = document.createElement('span');
    label.className = 'drawer-section-label';
    label.textContent = title;
    head.appendChild(label);
    sec.appendChild(head);
    return sec;
  }

  _createMetricTile(label, withDot = false) {
    const el = document.createElement('div');
    el.className = 'probe-metric';
    const labelRow = document.createElement('div');
    labelRow.className = 'probe-metric-label-row';

    let dotEl = null;
    if (withDot) {
      dotEl = document.createElement('span');
      dotEl.className = 'probe-metric-dot';
      dotEl.setAttribute('aria-hidden', 'true');
      labelRow.appendChild(dotEl);
    }

    const lbl = document.createElement('span');
    lbl.className = 'probe-metric-label';
    lbl.textContent = label;
    labelRow.appendChild(lbl);

    const valEl = document.createElement('div');
    valEl.className = 'probe-metric-val tabular-nums';
    valEl.textContent = '--';
    el.append(labelRow, valEl);
    return { el, valEl, dotEl };
  }

  _syncDrawerVisibility() {
    this.drawerEl.classList.toggle('is-collapsed', !this.isOpen);
    this.toggleBtn.setAttribute('aria-expanded', String(this.isOpen));
  }

  toggleDrawer(forceState) {
    this.isOpen = typeof forceState === 'boolean' ? forceState : !this.isOpen;
    this._syncDrawerVisibility();
  }

  /**
   * Synchronize active button states and legend colorbar.
   */
  updateControls(state) {
    const isLive = state.dataMode === 'live';
    this.liveBtn.classList.toggle('is-active', isLive);
    this.liveBtn.classList.toggle('is-loading', Boolean(state.isLoadingLive));
    this.liveBadgeEl.textContent = state.isLoadingLive
      ? '取得中…'
      : isLive
      ? 'ライブ中'
      : 'Open-Meteo';

    const isNowcastMode = state.timelineMode === 'nowcast';
    this.nowcastModeBtn.classList.toggle('is-active', isNowcastMode);
    this.nowcastModeBtn.setAttribute('aria-pressed', String(isNowcastMode));
    this.nowcastBadgeEl.textContent = isNowcastMode
      ? '5分中'
      : state.nowcastAvailable
      ? 'N · 準備OK'
      : 'N';

    const pinMetric = state.pinMetric === 'precip' ? 'precip' : 'temp';
    const isStandard = state.overlayMode === 'cloud_precip' && pinMetric === 'temp';
    const isSwapped = state.overlayMode === 'temp' && pinMetric === 'precip';

    this.swapBtn.classList.toggle('is-swapped', isSwapped);
    this.swapBtn.setAttribute('aria-pressed', String(isSwapped));
    if (isStandard) {
      this.swapStatusEl.textContent = '標準: 前景=雲・降水 / ピン=気温';
    } else if (isSwapped) {
      this.swapStatusEl.textContent = '入替: 前景=気温 / ピン=降水量';
    } else {
      const fgLabel = OVERLAY_LABELS[state.overlayMode] || state.overlayMode;
      const pinLabel = pinMetric === 'precip' ? '降水量' : '気温';
      this.swapStatusEl.textContent = `カスタム: 前景=${fgLabel} / ピン=${pinLabel}`;
    }

    for (const [id, btn] of this.scenarioBtns.entries()) {
      const active = !isLive && state.scenarioId === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [id, btn] of this.overlayBtns.entries()) {
      const active = state.overlayMode === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [id, btn] of this.pinMetricBtns.entries()) {
      const active = pinMetric === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [id, btn] of this.levelBtns.entries()) {
      const active = state.level === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [key, btn] of this.layerBtns.entries()) {
      const active = Boolean(state.layers?.[key]);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [id, btn] of this.presetBtns.entries()) {
      const active = state.activePresetId === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const [id, btn] of this.projectionBtns.entries()) {
      const active = state.projectionMode === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    const nowcastActiveOnMap = Boolean(state.nowcastActiveOnMap);
    const legendKey = `${state.overlayMode}|${pinMetric}|${nowcastActiveOnMap ? 1 : 0}`;
    if (this.legendEl && legendKey !== this._lastLegendKey) {
      this._lastLegendKey = legendKey;
      this.renderLegend(state.overlayMode, pinMetric, nowcastActiveOnMap);
    }
  }

  _buildLegendBlock(cfg, fallbackText) {
    const block = document.createElement('div');
    block.className = 'legend-block';

    if (!cfg || !Array.isArray(cfg.stops) || cfg.stops.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'legend-empty';
      empty.textContent = fallbackText || cfg?.title || '昼夜の太陽光照';
      block.appendChild(empty);
      return block;
    }

    const titleCol = document.createElement('div');
    titleCol.className = 'legend-title-col';
    const titleEl = document.createElement('span');
    titleEl.className = 'legend-title';
    titleEl.textContent = cfg.title || '';
    const unitEl = document.createElement('span');
    unitEl.className = 'legend-unit tabular-nums';
    unitEl.textContent = cfg.unit || '';
    titleCol.append(titleEl, unitEl);

    const rampCol = document.createElement('div');
    rampCol.className = 'legend-ramp-col';

    const bar = document.createElement('div');
    bar.className = 'legend-bar';
    const stopColors = cfg.stops.map((s, idx) => {
      const pct = cfg.stops.length > 1 ? (idx / (cfg.stops.length - 1)) * 100 : 0;
      return `${s.color} ${pct.toFixed(1)}%`;
    });
    bar.style.background = `linear-gradient(90deg, ${stopColors.join(', ')})`;

    const ticks = document.createElement('div');
    ticks.className = 'legend-ticks tabular-nums';
    for (const stop of cfg.stops) {
      const span = document.createElement('span');
      span.textContent = stop.label ?? String(stop.value);
      ticks.appendChild(span);
    }

    rampCol.append(bar, ticks);
    block.append(titleCol, rampCol);
    return block;
  }

  renderLegend(overlayMode, pinMetric = 'temp', nowcastActiveOnMap = false) {
    if (!this.legendEl) return;
    this.legendEl.textContent = '';
    this.legendEl.classList.remove('hidden');

    const useNowcastLegend =
      nowcastActiveOnMap &&
      (overlayMode === 'cloud_precip' || overlayMode === 'precip' || overlayMode === 'none');
    const fgCfg = useNowcastLegend ? getNowcastLegendConfig() : getLegendConfig(overlayMode);
    const pinCfg = getPinLegendConfig(pinMetric);

    const fgBlock = this._buildLegendBlock(
      fgCfg,
      overlayMode === 'none' ? '前景: 昼夜の太陽光照' : ''
    );
    const divider = document.createElement('div');
    divider.className = 'legend-divider';
    divider.setAttribute('aria-hidden', 'true');
    const pinBlock = this._buildLegendBlock(pinCfg);

    this.legendEl.append(fgBlock, divider, pinBlock);
  }

  /**
   * Update telemetry readouts & dual sparkline cursor for the clicked/default probe.
   */
  updateProbe(
    fieldProvider,
    { probe, offsetHours, level, dataVersion = 0, pinMetric = 'temp', radarMmOverride = null }
  ) {
    if (!fieldProvider || !probe) return;

    this.probeNameEl.textContent = probe.labelJa || '観測地点';
    this.probeCoordsEl.textContent = formatCoords(probe.lon, probe.lat);

    const sample = fieldProvider.sampleField(probe.lon, probe.lat, offsetHours, level);
    const speed = Number.isFinite(sample?.speed) ? sample.speed : 0;
    const temp = Number.isFinite(sample?.temp) ? sample.temp : 0;
    const precip =
      radarMmOverride !== null && Number.isFinite(radarMmOverride)
        ? radarMmOverride
        : Number.isFinite(sample?.precip)
        ? sample.precip
        : 0;
    const mslp = Number.isFinite(sample?.mslp) ? sample.mslp : 1013;
    const kt = msToKnots(speed);
    const dirJa = windDirToJa(sample?.dirDeg ?? 0);

    const tempColor = getTemperaturePinColor(temp);
    const precipColor = getPrecipitationPinColor(precip);
    const activeColor = pinMetric === 'precip' ? precipColor : tempColor;

    this.probeReticleDotEl.style.borderColor = activeColor;
    this.probeReticleDotEl.style.boxShadow = `0 0 8px ${activeColor}`;
    if (this.probeTempDotEl) {
      this.probeTempDotEl.style.backgroundColor = tempColor;
    }
    if (this.probePrecipDotEl) {
      this.probePrecipDotEl.style.backgroundColor = precipColor;
    }

    this.probeWindEl.textContent = `${speed.toFixed(1)} m/s (${Math.round(kt)} kt) · ${dirJa}`;
    this.probeMslpEl.innerHTML = `${mslp.toFixed(1)}<span class="probe-unit">hPa</span>`;
    this.probeTempEl.innerHTML = `${temp.toFixed(1)}<span class="probe-unit">°C</span>`;
    this.probePrecipEl.innerHTML = `${precip.toFixed(1)}<span class="probe-unit">mm/h</span>`;

    if (Number.isFinite(sample?.u) && Number.isFinite(sample?.v) && speed > 0.05) {
      const flowDeg = (Math.atan2(sample.u, sample.v) * 180) / Math.PI;
      this.windArrowSvg.style.transform = `rotate(${flowDeg.toFixed(1)}deg)`;
      this.windArrowSvg.style.opacity = '1';
    } else {
      this.windArrowSvg.style.opacity = '0.35';
    }

    const cacheKey = `${probe.lon.toFixed(3)}:${probe.lat.toFixed(3)}:${dataVersion}:${level}`;
    if (cacheKey !== this._seriesCacheKey) {
      this._seriesCacheKey = cacheKey;
      this._rebuildSparklinePaths(fieldProvider, probe, level);
    }
    this._updateSparklineCursor(offsetHours);
  }

  _rebuildSparklinePaths(fieldProvider, probe, level) {
    const series =
      typeof fieldProvider.samplePointSeries === 'function'
        ? fieldProvider.samplePointSeries(probe.lon, probe.lat, level, 6)
        : [];
    this._cachedSeries = Array.isArray(series) ? series : [];

    if (this._cachedSeries.length < 2) {
      this.sparkWindPath.setAttribute('d', '');
      this.sparkMslpPath.setAttribute('d', '');
      return;
    }

    let minW = Infinity;
    let maxW = -Infinity;
    let minP = Infinity;
    let maxP = -Infinity;
    for (const pt of this._cachedSeries) {
      if (pt.speed < minW) minW = pt.speed;
      if (pt.speed > maxW) maxW = pt.speed;
      if (pt.mslp < minP) minP = pt.mslp;
      if (pt.mslp > maxP) maxP = pt.mslp;
    }

    this._windRange = {
      min: 0,
      max: Math.max(12, maxW * 1.12),
    };
    const pPad = Math.max(4, (10 - (maxP - minP)) * 0.5);
    this._mslpRange = {
      min: minP - pPad,
      max: maxP + pPad,
    };

    const usableH = SPARK_H - SPARK_PAD_Y * 2;
    const toX = (h) => ((h - MIN_OFFSET_HOURS) / TOTAL_SPAN_HOURS) * SPARK_W;
    const toY = (val, min, max) => {
      const t = max > min ? (val - min) / (max - min) : 0.5;
      return SPARK_PAD_Y + usableH * (1 - Math.max(0, Math.min(1, t)));
    };

    let dWind = '';
    let dMslp = '';
    this._cachedSeries.forEach((pt, idx) => {
      const cmd = idx === 0 ? 'M' : 'L';
      const x = toX(pt.offsetHours).toFixed(1);
      const yW = toY(pt.speed, this._windRange.min, this._windRange.max).toFixed(1);
      const yP = toY(pt.mslp, this._mslpRange.min, this._mslpRange.max).toFixed(1);
      dWind += `${cmd}${x},${yW}`;
      dMslp += `${cmd}${x},${yP}`;
    });

    this.sparkWindPath.setAttribute('d', dWind);
    this.sparkMslpPath.setAttribute('d', dMslp);
  }

  _updateSparklineCursor(offsetHours) {
    const clamped = Math.max(MIN_OFFSET_HOURS, Math.min(MAX_OFFSET_HOURS, offsetHours));
    const cx = (((clamped - MIN_OFFSET_HOURS) / TOTAL_SPAN_HOURS) * SPARK_W).toFixed(1);
    this.sparkCursorLine.setAttribute('x1', cx);
    this.sparkCursorLine.setAttribute('x2', cx);

    if (this._cachedSeries.length < 2) return;

    let idx = 0;
    while (idx < this._cachedSeries.length - 2 && this._cachedSeries[idx + 1].offsetHours < clamped) {
      idx += 1;
    }
    const a = this._cachedSeries[idx];
    const b = this._cachedSeries[idx + 1];
    const span = b.offsetHours - a.offsetHours;
    const t = span > 0 ? Math.max(0, Math.min(1, (clamped - a.offsetHours) / span)) : 0;
    const speed = a.speed + (b.speed - a.speed) * t;
    const mslp = a.mslp + (b.mslp - a.mslp) * t;

    const usableH = SPARK_H - SPARK_PAD_Y * 2;
    const toY = (val, min, max) => {
      const r = max > min ? (val - min) / (max - min) : 0.5;
      return (SPARK_PAD_Y + usableH * (1 - Math.max(0, Math.min(1, r)))).toFixed(1);
    };

    this.sparkWindDot.setAttribute('cx', cx);
    this.sparkWindDot.setAttribute('cy', toY(speed, this._windRange.min, this._windRange.max));
    this.sparkMslpDot.setAttribute('cx', cx);
    this.sparkMslpDot.setAttribute('cy', toY(mslp, this._mslpRange.min, this._mslpRange.max));
  }

  destroy() {
    this.containerEl.textContent = '';
    if (this.legendEl) this.legendEl.textContent = '';
  }
}
