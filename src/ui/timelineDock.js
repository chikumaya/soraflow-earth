import { MAX_OFFSET_HOURS, MIN_OFFSET_HOURS } from '../data/synopticModel.js';
import { getSolarElevationSin, getSolarSubpoint } from '../geo/projection.js';
import {
  getPrecipitationPinColor,
  getTemperaturePinColor,
} from '../engine/scalarOverlay.js';

const SYNOPTIC_SPAN_HOURS = MAX_OFFSET_HOURS - MIN_OFFSET_HOURS;
const HOUR_MS = 3600000;
const MIN_MS = 60000;
const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_W = 800;
const CHART_H = 70;
const CHART_PAD_TOP = 8;
const CHART_PAD_BOTTOM = 12;

const SYNOPTIC_MILESTONES = [
  { val: -168, label: '7日前', kind: 'past' },
  { val: -72, label: '3日前', kind: 'past' },
  { val: 0, label: '現在', kind: 'now' },
  { val: 24, label: '+24h', kind: 'forecast' },
  { val: 48, label: '+48h', kind: 'forecast' },
  { val: 72, label: '+72h', kind: 'forecast' },
];

const NOWCAST_MILESTONES = [
  { val: -180, label: '3時間前', kind: 'past' },
  { val: -120, label: '2時間前', kind: 'past' },
  { val: -60, label: '1時間前', kind: 'past' },
  { val: 0, label: '最新実況', kind: 'now' },
  { val: 30, label: '+30分', kind: 'forecast' },
  { val: 60, label: '+60分', kind: 'forecast' },
];

const SPEEDS = [0.25, 0.5, 1, 2, 4];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * Fritsch-Carlson monotone cubic Bezier path builder (prevents overshoot/ringing).
 * @param {Array<{ x: number, y: number }>} pts
 * @param {number} yBottom
 * @returns {{ lineD: string, areaD: string }}
 */
function buildMonotonePaths(pts, yBottom) {
  const n = pts.length;
  if (n < 2) return { lineD: '', areaD: '' };

  const dx = new Float64Array(n - 1);
  const dy = new Float64Array(n - 1);
  const slope = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = Math.max(1e-4, pts[i + 1].x - pts[i].x);
    dy[i] = pts[i + 1].y - pts[i].y;
    slope[i] = dy[i] / dx[i];
  }

  const m = new Float64Array(n);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (slope[i - 1] * slope[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (slope[i - 1] + slope[i]) * 0.5;
    }
  }

  for (let i = 0; i < n - 1; i += 1) {
    if (Math.abs(slope[i]) < 1e-6) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / slope[i];
      const b = m[i + 1] / slope[i];
      const sq = a * a + b * b;
      if (sq > 9) {
        const tau = 3 / Math.sqrt(sq);
        m[i] = tau * a * slope[i];
        m[i + 1] = tau * b * slope[i];
      }
    }
  }

  const parts = [`M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const h = dx[i] / 3;
    const c1x = pts[i].x + h;
    const c1y = pts[i].y + m[i] * h;
    const c2x = pts[i + 1].x - h;
    const c2y = pts[i + 1].y - m[i + 1] * h;
    parts.push(
      `C${c1x.toFixed(1)},${c1y.toFixed(1)},${c2x.toFixed(1)},${c2y.toFixed(1)},${pts[i + 1].x.toFixed(1)},${pts[i + 1].y.toFixed(1)}`
    );
  }

  const lineD = parts.join('');
  const lastX = pts[n - 1].x.toFixed(1);
  const firstX = pts[0].x.toFixed(1);
  const yb = yBottom.toFixed(1);
  const areaD = `${lineD}L${lastX},${yb}L${firstX},${yb}Z`;
  return { lineD, areaD };
}

function interpolateSeriesValue(series, fieldKey, offsetHours, fallback = 0) {
  if (!Array.isArray(series) || series.length === 0) return fallback;
  if (series.length === 1) {
    const val = series[0]?.[fieldKey];
    return Number.isFinite(val) ? val : fallback;
  }

  let lo = 0;
  let hi = series.length - 1;
  if (offsetHours <= series[0].offsetHours) {
    return Number.isFinite(series[0][fieldKey]) ? series[0][fieldKey] : fallback;
  }
  if (offsetHours >= series[hi].offsetHours) {
    return Number.isFinite(series[hi][fieldKey]) ? series[hi][fieldKey] : fallback;
  }

  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (series[mid].offsetHours <= offsetHours) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const a = series[lo];
  const b = series[hi];
  const span = b.offsetHours - a.offsetHours;
  const t = span > 0 ? clamp((offsetHours - a.offsetHours) / span, 0, 1) : 0;
  const va = Number.isFinite(a[fieldKey]) ? a[fieldKey] : fallback;
  const vb = Number.isFinite(b[fieldKey]) ? b[fieldKey] : fallback;
  return va + (vb - va) * t;
}

export class TimelineDock {
  /**
   * @param {HTMLElement} containerEl
   * @param {object} callbacks
   */
  constructor(containerEl, callbacks = {}) {
    this.containerEl = containerEl;
    this.callbacks = callbacks;
    this._eventsSignature = '';
    this._activeTimelineMode = 'synoptic';
    this._nowcastBounds = { min: -180, max: 60 };

    this._lastSeriesRef = null;
    this._lastSeriesKey = '';
    this._cachedSeries = [];
    this._cachedMetric = 'temp';
    this._yMin = 0;
    this._yMax = 30;
    this._tmpSun = { latDeg: 0, lonDeg: 0, sinDec: 0, cosDec: 1, lonRad: 0 };

    this._buildDom();
  }

  _buildDom() {
    this.containerEl.textContent = '';

    // 1. Mode Switch + Transport + Milestone Chips + Speed Selector Header
    const head = document.createElement('div');
    head.className = 'timeline-head';

    // Segmented Mode Switch: 10日間 総観 | 雨雲ナウキャスト (5分)
    const modeSwitch = document.createElement('div');
    modeSwitch.className = 'timeline-mode-switch';
    modeSwitch.setAttribute('role', 'group');
    modeSwitch.setAttribute('aria-label', 'タイムラインモード切替');

    this.synopticModeBtn = document.createElement('button');
    this.synopticModeBtn.type = 'button';
    this.synopticModeBtn.id = 'btn-mode-synoptic';
    this.synopticModeBtn.className = 'mode-switch-btn is-active';
    this.synopticModeBtn.textContent = '10日間 総観';
    this.synopticModeBtn.title = '7日前〜+72h 総観タイムラプス (Nキーで切替)';
    this.synopticModeBtn.addEventListener('click', () => {
      this.callbacks.onSelectTimelineMode?.('synoptic');
    });

    this.nowcastModeBtn = document.createElement('button');
    this.nowcastModeBtn.type = 'button';
    this.nowcastModeBtn.id = 'btn-mode-nowcast';
    this.nowcastModeBtn.className = 'mode-switch-btn is-nowcast';
    this.nowcastModeBtn.title = '気象庁 高解像度降水ナウキャスト 5分刻み (-3h〜+60分) (Nキー)';

    this.radarDotEl = document.createElement('span');
    this.radarDotEl.className = 'radar-dot';
    this.radarDotEl.setAttribute('aria-hidden', 'true');
    const nowcastLabel = document.createElement('span');
    nowcastLabel.textContent = '雨雲ナウキャスト (5分)';
    this.nowcastModeBtn.append(this.radarDotEl, nowcastLabel);
    this.nowcastModeBtn.addEventListener('click', () => {
      this.callbacks.onSelectTimelineMode?.('nowcast');
    });

    modeSwitch.append(this.synopticModeBtn, this.nowcastModeBtn);

    const transport = document.createElement('div');
    transport.className = 'timeline-transport';

    this.stepBackMajorBtn = this._makeStepBtn('majorBack', '-24h');
    this.stepBackMinorBtn = this._makeStepBtn('minorBack', '-3h');

    this.playBtn = document.createElement('button');
    this.playBtn.type = 'button';
    this.playBtn.id = 'btn-play-pause';
    this.playBtn.className = 'dock-btn dock-btn-play';
    this.playBtn.title = '再生 / 一時停止 (Spaceキー)';
    this.playBtn.addEventListener('click', () => {
      this.callbacks.onTogglePlay?.();
    });

    this.stepFwdMinorBtn = this._makeStepBtn('minorFwd', '+3h');
    this.stepFwdMajorBtn = this._makeStepBtn('majorFwd', '+24h');

    transport.append(
      this.stepBackMajorBtn,
      this.stepBackMinorBtn,
      this.playBtn,
      this.stepFwdMinorBtn,
      this.stepFwdMajorBtn
    );

    const milestoneRow = document.createElement('div');
    milestoneRow.className = 'milestone-row';
    this.milestoneBtns = [];
    for (let i = 0; i < SYNOPTIC_MILESTONES.length; i += 1) {
      const ms = SYNOPTIC_MILESTONES[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `milestone-chip tabular-nums is-${ms.kind}`;
      btn.textContent = ms.label;
      btn.dataset.val = String(ms.val);
      btn.addEventListener('click', () => {
        this.callbacks.onJumpToOffset?.(Number(btn.dataset.val));
      });
      milestoneRow.appendChild(btn);
      this.milestoneBtns.push({ btn, val: ms.val });
    }

    const speedGroup = document.createElement('div');
    speedGroup.className = 'speed-group';
    speedGroup.setAttribute('role', 'group');
    speedGroup.setAttribute('aria-label', '再生速度');
    this.speedBtns = new Map();
    for (const sp of SPEEDS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'speed-btn tabular-nums';
      btn.textContent = `${sp}x`;
      btn.title = `再生速度 ${sp}x`;
      btn.dataset.speed = String(sp);
      btn.addEventListener('click', () => {
        this.callbacks.onSpeedChange?.(sp);
      });
      speedGroup.appendChild(btn);
      this.speedBtns.set(sp, btn);
    }

    head.append(modeSwitch, transport, milestoneRow, speedGroup);

    // 2. Compact Selected-Location Line Chart Header + Swap Channel Toggle
    const chartMeta = document.createElement('div');
    chartMeta.className = 'timeline-chart-meta';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'timeline-chart-title-group';

    this.chartDotEl = document.createElement('span');
    this.chartDotEl.className = 'timeline-chart-dot';
    this.chartDotEl.setAttribute('aria-hidden', 'true');

    this.chartTitleEl = document.createElement('span');
    this.chartTitleEl.className = 'timeline-chart-title';
    this.chartTitleEl.textContent = '東京 · 10日間 気温推移';

    this.chartValueEl = document.createElement('span');
    this.chartValueEl.className = 'timeline-chart-val tabular-nums';
    this.chartValueEl.textContent = '--°C';

    titleGroup.append(this.chartDotEl, this.chartTitleEl, this.chartValueEl);

    const actionsGroup = document.createElement('div');
    actionsGroup.className = 'timeline-chart-actions';

    this.chartRangeEl = document.createElement('span');
    this.chartRangeEl.className = 'timeline-chart-range tabular-nums';
    this.chartRangeEl.textContent = '--';

    this.swapBtn = document.createElement('button');
    this.swapBtn.type = 'button';
    this.swapBtn.id = 'btn-swap-channels';
    this.swapBtn.className = 'swap-channel-btn';
    this.swapBtn.title = '前景とピン/グラフの「雲・降水 ⇄ 気温」を入替 (Xキー)';
    this.swapBtn.textContent = '⇄ 降水・気温 入替';
    this.swapBtn.addEventListener('click', () => {
      this.callbacks.onSwapChannels?.();
    });

    actionsGroup.append(this.chartRangeEl, this.swapBtn);
    chartMeta.append(titleGroup, actionsGroup);

    // 3. Integrated Line Graph + Scrubber Track
    const scrubberWrap = document.createElement('div');
    scrubberWrap.className = 'scrubber-wrap';

    const chartSurface = document.createElement('div');
    chartSurface.className = 'scrubber-chart-surface';

    this.chartSvg = createSvgEl('svg', {
      class: 'scrubber-chart-svg',
      viewBox: `0 0 ${CHART_W} ${CHART_H}`,
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    });

    const defs = createSvgEl('defs');
    this.lineGrad = createSvgEl('linearGradient', {
      id: 'timeline-line-grad',
      x1: '0',
      y1: String(CHART_H - CHART_PAD_BOTTOM),
      x2: '0',
      y2: String(CHART_PAD_TOP),
      gradientUnits: 'userSpaceOnUse',
    });

    this.areaGrad = createSvgEl('linearGradient', {
      id: 'timeline-area-grad',
      x1: '0',
      y1: String(CHART_PAD_TOP),
      x2: '0',
      y2: String(CHART_H - CHART_PAD_BOTTOM),
      gradientUnits: 'userSpaceOnUse',
    });
    defs.append(this.lineGrad, this.areaGrad);

    this.dayNightGroup = createSvgEl('g', { class: 'chart-day-night-group' });

    const nowX = ((0 - MIN_OFFSET_HOURS) / SYNOPTIC_SPAN_HOURS) * CHART_W;
    this.forecastZone = createSvgEl('rect', {
      x: nowX.toFixed(1),
      y: 0,
      width: (CHART_W - nowX).toFixed(1),
      height: CHART_H,
      fill: 'rgba(251, 191, 36, 0.07)',
    });

    this.guidesGroup = createSvgEl('g', { class: 'chart-guides-group' });

    this.areaPath = createSvgEl('path', {
      fill: 'url(#timeline-area-grad)',
      stroke: 'none',
    });

    this.curvePath = createSvgEl('path', {
      fill: 'none',
      stroke: 'url(#timeline-line-grad)',
      'stroke-width': '2.1',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });

    const nowPct = ((0 - MIN_OFFSET_HOURS) / SYNOPTIC_SPAN_HOURS) * 100;
    this.nowLineHtml = document.createElement('div');
    this.nowLineHtml.className = 'scrubber-now-line';
    this.nowLineHtml.style.left = `${nowPct}%`;

    this.chartSvg.append(
      defs,
      this.dayNightGroup,
      this.forecastZone,
      this.guidesGroup,
      this.areaPath,
      this.curvePath
    );

    this.edgeTopLabel = document.createElement('span');
    this.edgeTopLabel.className = 'scrubber-edge-label is-top tabular-nums';
    this.edgeTopLabel.textContent = '--';

    this.edgeBottomLabel = document.createElement('span');
    this.edgeBottomLabel.className = 'scrubber-edge-label is-bottom tabular-nums';
    this.edgeBottomLabel.textContent = '--';

    this.forecastTagEl = document.createElement('span');
    this.forecastTagEl.className = 'scrubber-forecast-chip';
    this.forecastTagEl.textContent = '+72h 予想域';

    chartSurface.append(
      this.chartSvg,
      this.nowLineHtml,
      this.edgeTopLabel,
      this.edgeBottomLabel,
      this.forecastTagEl
    );

    this.playheadLine = document.createElement('div');
    this.playheadLine.className = 'scrubber-playhead-line';

    this.playheadDot = document.createElement('div');
    this.playheadDot.className = 'scrubber-playhead-dot';

    this.eventsContainer = document.createElement('div');
    this.eventsContainer.className = 'scrubber-events';

    this.rangeInput = document.createElement('input');
    this.rangeInput.type = 'range';
    this.rangeInput.id = 'timeline-scrubber';
    this.rangeInput.className = 'scrubber-input';
    this.rangeInput.min = String(MIN_OFFSET_HOURS);
    this.rangeInput.max = String(MAX_OFFSET_HOURS);
    this.rangeInput.step = '0.05';
    this.rangeInput.value = '0';
    this.rangeInput.setAttribute('aria-label', '10日間タイムライン（7日前〜72時間予想）');

    let isScrubbing = false;
    this.rangeInput.addEventListener('pointerdown', () => {
      isScrubbing = true;
      this.callbacks.onScrubStart?.();
    });
    this.rangeInput.addEventListener('input', () => {
      if (!isScrubbing) {
        this.callbacks.onScrubStart?.();
        isScrubbing = true;
      }
      this.callbacks.onScrub?.(Number(this.rangeInput.value));
    });
    const finishScrub = () => {
      if (!isScrubbing) return;
      isScrubbing = false;
      this.callbacks.onScrubEnd?.();
    };
    this.rangeInput.addEventListener('change', finishScrub);
    this.rangeInput.addEventListener('pointerup', finishScrub);
    this.rangeInput.addEventListener('pointercancel', finishScrub);

    scrubberWrap.append(
      chartSurface,
      this.playheadLine,
      this.playheadDot,
      this.eventsContainer,
      this.rangeInput
    );

    // 4. Scale Labels
    this.scaleRow = document.createElement('div');
    this.scaleRow.className = 'timeline-scale-labels tabular-nums';
    this.scalePastEl = document.createElement('span');
    this.scalePastEl.className = 'scale-past';
    this.scalePastEl.textContent = '-168h (7日前) · 過去実測/解析';
    this.scaleNowEl = document.createElement('span');
    this.scaleNowEl.className = 'scale-now';
    this.scaleNowEl.textContent = '0h 実況 (現在)';
    this.scaleForecastEl = document.createElement('span');
    this.scaleForecastEl.className = 'scale-forecast';
    this.scaleForecastEl.textContent = '気象庁72時間予想 (+72h)';
    this.scaleRow.append(this.scalePastEl, this.scaleNowEl, this.scaleForecastEl);

    this.containerEl.append(head, chartMeta, scrubberWrap, this.scaleRow);
  }

  _makeStepBtn(slot, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dock-btn tabular-nums';
    btn.textContent = label;
    btn.dataset.stepDelta =
      slot === 'majorBack'
        ? '-24'
        : slot === 'minorBack'
        ? '-3'
        : slot === 'minorFwd'
        ? '3'
        : '24';
    btn.addEventListener('click', () => {
      this.callbacks.onStep?.(Number(btn.dataset.stepDelta));
    });
    return btn;
  }

  _syncTimelineModeChrome(timelineMode, nowcastBounds) {
    const isNowcast = timelineMode === 'nowcast';
    const minVal = isNowcast ? nowcastBounds.min : MIN_OFFSET_HOURS;
    const maxVal = isNowcast ? nowcastBounds.max : MAX_OFFSET_HOURS;
    const span = Math.max(1, maxVal - minVal);
    const nowPct = clamp(((0 - minVal) / span) * 100, 0, 100);
    const nowX = (nowPct / 100) * CHART_W;

    this.forecastZone.setAttribute('x', nowX.toFixed(1));
    this.forecastZone.setAttribute('width', Math.max(0, CHART_W - nowX).toFixed(1));
    this.nowLineHtml.style.left = `${nowPct.toFixed(2)}%`;

    this.rangeInput.min = String(minVal);
    this.rangeInput.max = String(maxVal);
    this.rangeInput.step = isNowcast ? '5' : '0.05';
    this.rangeInput.setAttribute(
      'aria-label',
      isNowcast
        ? '高解像度降水ナウキャスト 5分刻みタイムライン'
        : '10日間タイムライン（7日前〜72時間予想）'
    );

    if (isNowcast) {
      this.stepBackMajorBtn.textContent = '-30分';
      this.stepBackMajorBtn.dataset.stepDelta = '-30';
      this.stepBackMajorBtn.title = '-30分移動';
      this.stepBackMinorBtn.textContent = '-5分';
      this.stepBackMinorBtn.dataset.stepDelta = '-5';
      this.stepBackMinorBtn.title = '-5分移動';
      this.stepFwdMinorBtn.textContent = '+5分';
      this.stepFwdMinorBtn.dataset.stepDelta = '5';
      this.stepFwdMinorBtn.title = '+5分移動';
      this.stepFwdMajorBtn.textContent = '+30分';
      this.stepFwdMajorBtn.dataset.stepDelta = '30';
      this.stepFwdMajorBtn.title = '+30分移動';

      this.forecastTagEl.textContent = '+60分 予測';
      this.scalePastEl.textContent = `${minVal}分 (3時間前) · 気象庁レーダー実況`;
      this.scaleNowEl.textContent = '0分 最新実況';
      this.scaleForecastEl.textContent = `高解像度降水ナウキャスト予測 (+${maxVal}分)`;
    } else {
      this.stepBackMajorBtn.textContent = '-24h';
      this.stepBackMajorBtn.dataset.stepDelta = '-24';
      this.stepBackMajorBtn.title = '-24時間移動';
      this.stepBackMinorBtn.textContent = '-3h';
      this.stepBackMinorBtn.dataset.stepDelta = '-3';
      this.stepBackMinorBtn.title = '-3時間移動';
      this.stepFwdMinorBtn.textContent = '+3h';
      this.stepFwdMinorBtn.dataset.stepDelta = '3';
      this.stepFwdMinorBtn.title = '+3時間移動';
      this.stepFwdMajorBtn.textContent = '+24h';
      this.stepFwdMajorBtn.dataset.stepDelta = '24';
      this.stepFwdMajorBtn.title = '+24時間移動';

      this.forecastTagEl.textContent = '+72h 予想域';
      this.scalePastEl.textContent = '-168h (7日前) · 過去実測/解析';
      this.scaleNowEl.textContent = '0h 実況 (現在)';
      this.scaleForecastEl.textContent = '気象庁72時間予想 (+72h)';
    }

    const milestones = isNowcast ? NOWCAST_MILESTONES : SYNOPTIC_MILESTONES;
    for (let i = 0; i < this.milestoneBtns.length; i += 1) {
      const ms = milestones[i];
      const entry = this.milestoneBtns[i];
      if (!ms || !entry) continue;
      entry.val = ms.val;
      entry.btn.textContent = ms.label;
      entry.btn.dataset.val = String(ms.val);
      entry.btn.className = `milestone-chip tabular-nums is-${ms.kind}`;
    }
  }

  setEvents(events = []) {
    const list = Array.isArray(events) ? events : [];
    const sig = list.map((ev) => `${ev.offsetHours}:${ev.label}:${ev.severity}`).join('|');
    if (sig === this._eventsSignature) return;
    this._eventsSignature = sig;

    this.eventsContainer.textContent = '';
    for (const ev of list) {
      const clamped = Math.max(
        MIN_OFFSET_HOURS,
        Math.min(MAX_OFFSET_HOURS, Number(ev.offsetHours) || 0)
      );
      const pct = ((clamped - MIN_OFFSET_HOURS) / SYNOPTIC_SPAN_HOURS) * 100;

      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `event-dot severity-${ev.severity || 'info'}`;
      dot.style.left = `${pct.toFixed(2)}%`;
      dot.setAttribute('aria-label', `${ev.label} (${clamped > 0 ? `+${clamped}h` : `${clamped}h`})`);

      const tip = document.createElement('span');
      tip.className = 'event-dot-tooltip tabular-nums';
      if (pct < 14) {
        tip.style.left = '0';
        tip.style.transform = 'none';
      } else if (pct > 86) {
        tip.style.left = 'auto';
        tip.style.right = '0';
        tip.style.transform = 'none';
      }
      const offsetTag = clamped === 0 ? '現在' : clamped > 0 ? `+${clamped}h` : `${clamped}h`;
      tip.textContent = `${offsetTag} · ${ev.label}`;
      dot.appendChild(tip);

      dot.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
      });
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onJumpToOffset?.(clamped);
      });

      this.eventsContainer.appendChild(dot);
    }
  }

  _rebuildChart({
    series,
    pinMetric,
    baseTimeMs,
    probeLon,
    probeLat,
    timelineMode,
    xMinHours,
    xMaxHours,
  }) {
    this._cachedSeries = series;
    this._cachedMetric = pinMetric;
    const xSpanHours = Math.max(0.5, xMaxHours - xMinHours);

    // 1. Rebuild local solar day/night bands across [xMinHours, xMaxHours]
    this.dayNightGroup.textContent = '';
    const baseMs = Number.isFinite(baseTimeMs) ? baseTimeMs : Date.now();
    const lon = Number.isFinite(probeLon) ? probeLon : 139.77;
    const lat = Number.isFinite(probeLat) ? probeLat : 35.68;

    let runKind = null;
    let runStartHour = xMinHours;
    const flushRun = (endHour) => {
      if (!runKind || endHour <= runStartHour) return;
      const x0 = ((runStartHour - xMinHours) / xSpanHours) * CHART_W;
      const x1 = ((endHour - xMinHours) / xSpanHours) * CHART_W;
      const w = Math.max(0.5, x1 - x0);
      if (runKind === 'night') {
        this.dayNightGroup.appendChild(
          createSvgEl('rect', {
            x: x0.toFixed(1),
            y: 0,
            width: w.toFixed(1),
            height: CHART_H,
            fill: 'rgba(1, 4, 14, 0.56)',
          })
        );
      } else if (runKind === 'twilight') {
        this.dayNightGroup.appendChild(
          createSvgEl('rect', {
            x: x0.toFixed(1),
            y: 0,
            width: w.toFixed(1),
            height: CHART_H,
            fill: 'rgba(251, 146, 60, 0.12)',
          })
        );
      } else {
        this.dayNightGroup.appendChild(
          createSvgEl('rect', {
            x: x0.toFixed(1),
            y: 0,
            width: w.toFixed(1),
            height: CHART_H,
            fill: 'rgba(56, 189, 248, 0.11)',
          })
        );
        this.dayNightGroup.appendChild(
          createSvgEl('rect', {
            x: x0.toFixed(1),
            y: 0,
            width: w.toFixed(1),
            height: 2,
            fill: 'rgba(253, 224, 71, 0.42)',
          })
        );
      }
    };

    const solarStep = timelineMode === 'nowcast' ? 0.1 : 1;
    for (let h = xMinHours; h < xMaxHours - 1e-6; h += solarStep) {
      const sun = getSolarSubpoint(baseMs + (h + solarStep * 0.5) * HOUR_MS, this._tmpSun);
      const elev = getSolarElevationSin(lon, lat, sun);
      const kind = elev > 0.08 ? 'day' : elev >= -0.14 ? 'twilight' : 'night';
      if (kind !== runKind) {
        flushRun(h);
        runKind = kind;
        runStartHour = h;
      }
    }
    flushRun(xMaxHours);

    // 2. Compute Y bounds and gradient stops
    this.guidesGroup.textContent = '';
    this.lineGrad.textContent = '';
    this.areaGrad.textContent = '';

    const fieldKey = pinMetric === 'precip' ? 'precip' : 'temp';
    const usableH = CHART_H - CHART_PAD_TOP - CHART_PAD_BOTTOM;
    const yBottom = CHART_H - CHART_PAD_BOTTOM;

    if (!series.length) {
      this._yMin = 0;
      this._yMax = pinMetric === 'precip' ? 10 : 30;
      this.curvePath.setAttribute('d', '');
      this.areaPath.setAttribute('d', '');
      this.edgeTopLabel.textContent = '--';
      this.edgeBottomLabel.textContent = '--';
      this.chartRangeEl.textContent = '--';
      return;
    }

    let rawMin = Infinity;
    let rawMax = -Infinity;
    for (const pt of series) {
      const val = Number(pt?.[fieldKey]);
      if (!Number.isFinite(val)) continue;
      if (val < rawMin) rawMin = val;
      if (val > rawMax) rawMax = val;
    }
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
      rawMin = 0;
      rawMax = 10;
    }

    let yMin;
    let yMax;
    if (pinMetric === 'precip') {
      rawMin = 0;
      yMin = 0;
      yMax = Math.max(4, rawMax * 1.16);
      this.edgeTopLabel.textContent = `${rawMax.toFixed(1)} mm/h`;
      this.edgeBottomLabel.textContent = '0 mm/h';
      this.chartRangeEl.textContent = `最大 ${rawMax.toFixed(1)} mm/h`;
    } else {
      const span = Math.max(3, rawMax - rawMin);
      const pad = span * 0.16;
      yMin = rawMin - pad;
      yMax = rawMax + pad;
      this.edgeTopLabel.textContent = `${rawMax.toFixed(1)}°C`;
      this.edgeBottomLabel.textContent = `${rawMin.toFixed(1)}°C`;
      this.chartRangeEl.textContent = `最低 ${rawMin.toFixed(1)}° / 最高 ${rawMax.toFixed(1)}°C`;
    }

    this._yMin = yMin;
    this._yMax = yMax;

    const toX = (h) => ((h - xMinHours) / xSpanHours) * CHART_W;
    const toY = (val) => {
      const r = yMax > yMin ? clamp((val - yMin) / (yMax - yMin), 0, 1) : 0.5;
      return CHART_PAD_TOP + usableH * (1 - r);
    };

    // 3. Reference horizontal guides
    if (pinMetric === 'temp') {
      if (yMin <= 0 && yMax >= 0) {
        const y0 = toY(0).toFixed(1);
        this.guidesGroup.appendChild(
          createSvgEl('line', {
            x1: 0,
            y1: y0,
            x2: CHART_W,
            y2: y0,
            stroke: 'rgba(125, 211, 252, 0.36)',
            'stroke-width': '1',
            'stroke-dasharray': '4 3',
          })
        );
      } else {
        const yMid = (CHART_PAD_TOP + usableH * 0.5).toFixed(1);
        this.guidesGroup.appendChild(
          createSvgEl('line', {
            x1: 0,
            y1: yMid,
            x2: CHART_W,
            y2: yMid,
            stroke: 'rgba(148, 184, 232, 0.16)',
            'stroke-width': '1',
            'stroke-dasharray': '3 4',
          })
        );
      }
    } else {
      const yBase = yBottom.toFixed(1);
      const yMid = toY(yMax * 0.5).toFixed(1);
      this.guidesGroup.appendChild(
        createSvgEl('line', {
          x1: 0,
          y1: yMid,
          x2: CHART_W,
          y2: yMid,
          stroke: 'rgba(56, 189, 248, 0.18)',
          'stroke-width': '1',
          'stroke-dasharray': '3 4',
        })
      );
      this.guidesGroup.appendChild(
        createSvgEl('line', {
          x1: 0,
          y1: yBase,
          x2: CHART_W,
          y2: yBase,
          stroke: 'rgba(148, 184, 232, 0.22)',
          'stroke-width': '1',
        })
      );
    }

    // 4. Color-mapped vertical stroke & area gradients
    const stopsCount = 6;
    for (let i = 0; i <= stopsCount; i += 1) {
      const frac = i / stopsCount;
      const valAtFrac = yMin + (yMax - yMin) * frac;
      const color =
        pinMetric === 'precip'
          ? getPrecipitationPinColor(valAtFrac)
          : getTemperaturePinColor(valAtFrac);

      this.lineGrad.appendChild(
        createSvgEl('stop', {
          offset: `${(frac * 100).toFixed(0)}%`,
          'stop-color': color,
          'stop-opacity': '0.96',
        })
      );

      const topVal = yMax - (yMax - yMin) * frac;
      const areaColor =
        pinMetric === 'precip'
          ? getPrecipitationPinColor(topVal)
          : getTemperaturePinColor(topVal);
      const areaOpacity =
        pinMetric === 'precip'
          ? (0.34 - frac * 0.29).toFixed(2)
          : (0.28 - frac * 0.24).toFixed(2);
      this.areaGrad.appendChild(
        createSvgEl('stop', {
          offset: `${(frac * 100).toFixed(0)}%`,
          'stop-color': areaColor,
          'stop-opacity': areaOpacity,
        })
      );
    }

    // 5. Monotone cubic polyline path
    const pts = series.map((pt) => ({
      x: toX(pt.offsetHours),
      y: toY(Number.isFinite(pt?.[fieldKey]) ? pt[fieldKey] : yMin),
    }));
    const { lineD, areaD } = buildMonotonePaths(pts, yBottom);
    this.curvePath.setAttribute('d', lineD);
    this.areaPath.setAttribute('d', areaD);
  }

  update({
    timelineMode = 'synoptic',
    offsetHours = 0,
    nowcastMinutes = 0,
    nowcastBounds = { min: -180, max: 60 },
    nowcastAvailable = false,
    isPlaying,
    speed,
    events,
    pointSeries,
    tempSeries,
    probeLabel = '観測地点',
    probeLon = 139.77,
    probeLat = 35.68,
    currentTemp,
    currentPrecip,
    baseTimeMs,
    pinMetric = 'temp',
    isSwapped = false,
  }) {
    const isNowcast = timelineMode === 'nowcast';
    const safeBounds = {
      min: Number.isFinite(nowcastBounds?.min) ? nowcastBounds.min : -180,
      max: Number.isFinite(nowcastBounds?.max) ? nowcastBounds.max : 60,
    };

    if (
      timelineMode !== this._activeTimelineMode ||
      safeBounds.min !== this._nowcastBounds.min ||
      safeBounds.max !== this._nowcastBounds.max
    ) {
      this._activeTimelineMode = timelineMode;
      this._nowcastBounds = safeBounds;
      this._syncTimelineModeChrome(timelineMode, safeBounds);
    }

    this.synopticModeBtn.classList.toggle('is-active', !isNowcast);
    this.synopticModeBtn.setAttribute('aria-pressed', String(!isNowcast));
    this.nowcastModeBtn.classList.toggle('is-active', isNowcast);
    this.nowcastModeBtn.setAttribute('aria-pressed', String(isNowcast));
    this.radarDotEl.classList.toggle('is-ready', Boolean(nowcastAvailable));

    this.eventsContainer.classList.toggle('hidden', isNowcast);
    if (!isNowcast && events) {
      this.setEvents(events);
    }

    const activeMetric = pinMetric === 'precip' ? 'precip' : 'temp';
    const series = Array.isArray(pointSeries)
      ? pointSeries
      : Array.isArray(tempSeries)
      ? tempSeries
      : [];

    const xMinHours = isNowcast ? safeBounds.min / 60 : MIN_OFFSET_HOURS;
    const xMaxHours = isNowcast ? safeBounds.max / 60 : MAX_OFFSET_HOURS;
    const firstPt = series[0];
    const lastPt = series[series.length - 1];
    let precipSum = 0;
    for (let i = 0; i < series.length; i += 1) {
      precipSum += Number(series[i]?.precip) || 0;
    }
    const seriesKey =
      `${timelineMode}|${xMinHours.toFixed(2)}:${xMaxHours.toFixed(2)}|${activeMetric}|${
        baseTimeMs ?? 0
      }|${Number(probeLon).toFixed(3)}|${Number(probeLat).toFixed(3)}|` +
      `${series.length}|${firstPt?.temp?.toFixed?.(2) ?? ''}|${lastPt?.temp?.toFixed?.(2) ?? ''}|` +
      `${precipSum.toFixed(2)}`;

    if (series !== this._lastSeriesRef || seriesKey !== this._lastSeriesKey) {
      this._lastSeriesRef = series;
      this._lastSeriesKey = seriesKey;
      this._rebuildChart({
        series,
        pinMetric: activeMetric,
        baseTimeMs,
        probeLon,
        probeLat,
        timelineMode,
        xMinHours,
        xMaxHours,
      });
    }

    const activeVal = isNowcast
      ? clamp(nowcastMinutes, safeBounds.min, safeBounds.max)
      : clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);
    const activeHours = isNowcast ? activeVal / 60 : activeVal;
    const xSpanHours = Math.max(0.5, xMaxHours - xMinHours);
    const pct = ((activeHours - xMinHours) / xSpanHours) * 100;

    this.rangeInput.value = isNowcast ? String(Math.round(activeVal / 5) * 5) : activeVal.toFixed(2);
    this.playheadLine.style.left = `${pct.toFixed(3)}%`;

    const fieldKey = activeMetric === 'precip' ? 'precip' : 'temp';
    const fallbackVal =
      activeMetric === 'precip'
        ? Number.isFinite(currentPrecip)
          ? currentPrecip
          : 0
        : Number.isFinite(currentTemp)
        ? currentTemp
        : 15;
    const curveVal = interpolateSeriesValue(this._cachedSeries, fieldKey, activeHours, fallbackVal);
    const displayVal =
      activeMetric === 'precip'
        ? Number.isFinite(currentPrecip)
          ? currentPrecip
          : curveVal
        : Number.isFinite(currentTemp)
        ? currentTemp
        : curveVal;

    const span = this._yMax - this._yMin;
    const normY = span > 0 ? clamp((curveVal - this._yMin) / span, 0, 1) : 0.5;
    const yPx = CHART_PAD_TOP + (CHART_H - CHART_PAD_TOP - CHART_PAD_BOTTOM) * (1 - normY);
    const yPct = (yPx / CHART_H) * 100;

    const dotColor =
      activeMetric === 'precip'
        ? getPrecipitationPinColor(displayVal)
        : getTemperaturePinColor(displayVal);

    this.playheadDot.style.left = `${pct.toFixed(3)}%`;
    this.playheadDot.style.top = `${yPct.toFixed(2)}%`;
    this.playheadDot.style.backgroundColor = dotColor;
    this.playheadDot.style.boxShadow = `0 0 10px ${dotColor}, 0 0 4px rgba(255, 255, 255, 0.85)`;

    this.chartDotEl.style.backgroundColor = dotColor;
    this.chartDotEl.style.boxShadow = `0 0 8px ${dotColor}`;
    const spanTitle = isNowcast ? 'ナウキャスト 4時間' : '10日間';
    this.chartTitleEl.textContent = `${probeLabel || '観測地点'} · ${spanTitle} ${
      activeMetric === 'precip' ? '降水量推移' : '気温推移'
    }`;
    this.chartValueEl.textContent =
      activeMetric === 'precip' ? `${displayVal.toFixed(1)} mm/h` : `${displayVal.toFixed(1)}°C`;

    this.swapBtn.classList.toggle('is-swapped', Boolean(isSwapped));
    this.swapBtn.setAttribute('aria-pressed', String(Boolean(isSwapped)));

    this.playBtn.textContent = isPlaying ? '⏸ 一時停止' : '▶ 再生';
    this.playBtn.setAttribute('aria-pressed', String(isPlaying));

    const activeTol = isNowcast ? 3 : 1.5;
    for (const entry of this.milestoneBtns) {
      const isActive = Math.abs(activeVal - entry.val) <= activeTol;
      entry.btn.classList.toggle('is-active', isActive);
    }

    for (const [sp, btn] of this.speedBtns.entries()) {
      const active = Math.abs(speed - sp) < 0.01;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  destroy() {
    this.containerEl.textContent = '';
  }
}
