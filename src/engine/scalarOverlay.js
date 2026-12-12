/**
 * SoraFlow Earth — Scalar Field & Solar Day/Night Ocean Overlay Renderer
 *
 * Renders the cosmic deep-space backdrop, subtle atmospheric limb glow,
 * solar-illuminated Day/Night Ocean sphere, and high-speed bilinearly smoothed
 * scalar heatmaps (wind speed, mean sea-level pressure, temperature, precipitation).
 * Also exports temperature and precipitation color ramps for pins & charts.
 */

import { getSolarElevationSin, getSolarSubpoint } from '../geo/projection.js';

export const TEMPERATURE_PIN_STOPS = Object.freeze([
  Object.freeze([-10, '#4f46e5']),
  Object.freeze([-2, '#3b82f6']),
  Object.freeze([4, '#06b6d4']),
  Object.freeze([10, '#10b981']),
  Object.freeze([16, '#84cc16']),
  Object.freeze([22, '#facc15']),
  Object.freeze([28, '#f97316']),
  Object.freeze([34, '#ef4444']),
]);

export const PRECIPITATION_PIN_STOPS = Object.freeze([
  Object.freeze([0, '#64748b']),
  Object.freeze([0.2, '#38bdf8']),
  Object.freeze([1.5, '#0ea5e9']),
  Object.freeze([4.0, '#10b981']),
  Object.freeze([8.0, '#facc15']),
  Object.freeze([15.0, '#fb923c']),
  Object.freeze([25.0, '#f43f5e']),
]);

const RAMPS = {
  wind: [
    [0, 6, 17, 36, 255],
    [3.5, 9, 50, 78, 255],
    [7.5, 11, 91, 110, 255],
    [12.5, 16, 185, 129, 255],
    [19, 253, 224, 71, 255],
    [26, 251, 146, 60, 255],
    [34, 244, 63, 94, 255],
    [45, 245, 208, 254, 255],
  ],
  mslp: [
    [950, 147, 51, 234, 255],
    [972, 79, 70, 229, 255],
    [992, 29, 78, 216, 255],
    [1005, 15, 76, 92, 255],
    [1013, 22, 59, 72, 255],
    [1021, 56, 96, 78, 255],
    [1029, 180, 83, 9, 255],
    [1037, 245, 158, 11, 255],
    [1045, 253, 224, 71, 255],
  ],
  temp: [
    [-25, 49, 46, 129, 255],
    [-12, 37, 99, 235, 255],
    [0, 34, 211, 238, 255],
    [10, 16, 185, 129, 255],
    [19, 132, 204, 22, 255],
    [26, 250, 204, 21, 255],
    [33, 249, 115, 22, 255],
    [40, 220, 38, 38, 255],
  ],
  precip: [
    [0, 6, 17, 36, 0],
    [0.15, 14, 116, 144, 0],
    [0.5, 56, 189, 248, 170],
    [2.5, 37, 99, 235, 214],
    [7.0, 250, 204, 21, 234],
    [14.0, 251, 146, 60, 244],
    [25.0, 244, 63, 94, 252],
  ],
};

// Solar elevation sin(h) -> Day/Twilight/Night ocean RGB ramp
const OCEAN_SOLAR_STOPS = [
  [-1.0, 3, 8, 20, 255],     // #030814 deep midnight abyss
  [-0.24, 4, 11, 25, 255],
  [-0.14, 5, 14, 31, 255],   // #050e1f night ocean boundary
  [-0.08, 34, 34, 60, 255],
  [-0.03, 80, 54, 78, 255],  // twilight plum
  [0.01, 112, 68, 66, 255],  // warm dusk amber-plum glow
  [0.045, 58, 82, 112, 255],
  [0.08, 23, 82, 128, 255],  // #175280 sunlit daytime ocean edge
  [0.42, 28, 94, 142, 255],
  [0.85, 33, 104, 156, 255], // #21689c rich mid-tone cerulean
  [1.0, 36, 112, 164, 255],
];

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function rgbToHex(r, g, b) {
  const toHex = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgbaStop(val, hex) {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const num = parseInt(clean, 16);
  return [val, (num >> 16) & 255, (num >> 8) & 255, num & 255, 255];
}

const TEMP_PIN_RGBA_STOPS = TEMPERATURE_PIN_STOPS.map(([v, hex]) => hexToRgbaStop(v, hex));
const PRECIP_PIN_RGBA_STOPS = PRECIPITATION_PIN_STOPS.map(([v, hex]) => hexToRgbaStop(v, hex));

function sampleRamp(stops, value, out) {
  const n = stops.length;
  if (!Number.isFinite(value)) {
    const s = stops[0];
    out[0] = s[1];
    out[1] = s[2];
    out[2] = s[3];
    out[3] = s[4];
    return out;
  }

  if (value <= stops[0][0]) {
    const s = stops[0];
    out[0] = s[1];
    out[1] = s[2];
    out[2] = s[3];
    out[3] = s[4];
    return out;
  }

  const last = stops[n - 1];
  if (value >= last[0]) {
    out[0] = last[1];
    out[1] = last[2];
    out[2] = last[3];
    out[3] = last[4];
    return out;
  }

  for (let i = 0; i < n - 1; i += 1) {
    const a = stops[i];
    const b = stops[i + 1];
    if (value <= b[0]) {
      const span = b[0] - a[0];
      const t = span > 0 ? (value - a[0]) / span : 0;
      out[0] = (a[1] + (b[1] - a[1]) * t + 0.5) | 0;
      out[1] = (a[2] + (b[2] - a[2]) * t + 0.5) | 0;
      out[2] = (a[3] + (b[3] - a[3]) * t + 0.5) | 0;
      out[3] = (a[4] + (b[4] - a[4]) * t + 0.5) | 0;
      return out;
    }
  }

  out[0] = last[1];
  out[1] = last[2];
  out[2] = last[3];
  out[3] = last[4];
  return out;
}

const PIN_TMP_RGBA = [0, 0, 0, 255];

/**
 * Interpolate a hex color string along TEMPERATURE_PIN_STOPS for a given temperature (°C).
 * @param {number} tempC
 * @returns {string}
 */
export function getTemperaturePinColor(tempC) {
  const val = Number.isFinite(tempC) ? tempC : 15;
  sampleRamp(TEMP_PIN_RGBA_STOPS, val, PIN_TMP_RGBA);
  return rgbToHex(PIN_TMP_RGBA[0], PIN_TMP_RGBA[1], PIN_TMP_RGBA[2]);
}

/**
 * Interpolate a hex color string along PRECIPITATION_PIN_STOPS for precipitation (mm/h).
 * @param {number} precipMm
 * @returns {string}
 */
export function getPrecipitationPinColor(precipMm) {
  const val = Number.isFinite(precipMm) ? Math.max(0, precipMm) : 0;
  sampleRamp(PRECIP_PIN_RGBA_STOPS, val, PIN_TMP_RGBA);
  return rgbToHex(PIN_TMP_RGBA[0], PIN_TMP_RGBA[1], PIN_TMP_RGBA[2]);
}

/**
 * Sample vivid earth.nullschool.net-inspired RGBA color for a scalar field value.
 *
 * @param {string} overlayMode - "cloud_precip" | "wind" | "mslp" | "temp" | "precip" | "none"
 * @param {number} value
 * @param {number[]|Uint8ClampedArray} [outRgba]
 * @returns {number[]|Uint8ClampedArray}
 */
export function getColorForValue(overlayMode, value, outRgba) {
  const out = outRgba || [0, 0, 0, 255];
  const mode = overlayMode === 'cloud_precip' ? 'precip' : overlayMode;
  const stops = RAMPS[mode];
  if (!stops) {
    out[0] = 6;
    out[1] = 17;
    out[2] = 36;
    out[3] = 0;
    return out;
  }

  if (mode === 'precip' && (!Number.isFinite(value) || value < 0.15)) {
    out[0] = 6;
    out[1] = 17;
    out[2] = 36;
    out[3] = 0;
    return out;
  }

  return sampleRamp(stops, value, out);
}

const LUT_SIZE = 512;
const MODE_LUTS = {};

function getModeLut(overlayMode) {
  if (MODE_LUTS[overlayMode]) return MODE_LUTS[overlayMode];
  const stops = RAMPS[overlayMode];
  if (!stops) return null;

  const min = overlayMode === 'precip' ? 0.15 : stops[0][0];
  const max = stops[stops.length - 1][0];
  const span = max - min;
  const lut = new Uint8Array(LUT_SIZE * 4);
  const tmp = [0, 0, 0, 255];

  for (let i = 0; i < LUT_SIZE; i += 1) {
    const t = i / (LUT_SIZE - 1);
    const val = min + t * span;
    sampleRamp(stops, val, tmp);
    const off = i << 2;
    lut[off] = tmp[0];
    lut[off + 1] = tmp[1];
    lut[off + 2] = tmp[2];
    lut[off + 3] = tmp[3];
  }

  const entry = {
    min,
    scale: (LUT_SIZE - 1) / span,
    isPrecip: overlayMode === 'precip',
    data: lut,
  };
  MODE_LUTS[overlayMode] = entry;
  return entry;
}

// Precompute 512-entry solar elevation ocean RGB LUT + night shadow multiplier LUT
const OCEAN_LUT = new Uint8Array(LUT_SIZE * 4);
const DAY_MUL_LUT = new Float32Array(LUT_SIZE);
(() => {
  const tmp = [0, 0, 0, 255];
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const elevSin = -1 + (2 * i) / (LUT_SIZE - 1);
    sampleRamp(OCEAN_SOLAR_STOPS, elevSin, tmp);
    const off = i << 2;
    OCEAN_LUT[off] = tmp[0];
    OCEAN_LUT[off + 1] = tmp[1];
    OCEAN_LUT[off + 2] = tmp[2];
    OCEAN_LUT[off + 3] = 255;
    DAY_MUL_LUT[i] = 0.62 + 0.38 * smoothstep(-0.14, 0.08, elevSin);
  }
})();

const LEGEND_SPECS = {
  cloud_precip: {
    title: '雲・降水 (前景)',
    unit: 'mm/h',
    stops: [
      { value: 0, label: '雲域', color: '#dbeafe' },
      { value: 0.2, label: '0.2', color: '#38bdf8' },
      { value: 2.5, label: '2.5', color: '#2563eb' },
      { value: 7, label: '7', color: '#facc15' },
      { value: 14, label: '14', color: '#fb923c' },
      { value: 25, label: '25+', color: '#f43f5e' },
    ],
  },
  wind: {
    title: '風速',
    unit: 'm/s',
    ticks: [
      { value: 0, label: '0' },
      { value: 8, label: '8' },
      { value: 16, label: '16' },
      { value: 25, label: '25' },
      { value: 35, label: '35' },
      { value: 45, label: '45+' },
    ],
  },
  mslp: {
    title: '海面気圧',
    unit: 'hPa',
    ticks: [
      { value: 950, label: '950' },
      { value: 975, label: '975' },
      { value: 995, label: '995' },
      { value: 1013, label: '1013' },
      { value: 1030, label: '1030' },
      { value: 1045, label: '1045' },
    ],
  },
  temp: {
    title: '気温 (前景)',
    unit: '°C',
    ticks: [
      { value: -25, label: '-25' },
      { value: -10, label: '-10' },
      { value: 0, label: '0' },
      { value: 15, label: '15' },
      { value: 28, label: '28' },
      { value: 40, label: '40' },
    ],
  },
  precip: {
    title: '降水量',
    unit: 'mm/h',
    ticks: [
      { value: 0, label: '0' },
      { value: 0.5, label: '0.5' },
      { value: 2.5, label: '2.5' },
      { value: 7, label: '7' },
      { value: 14, label: '14' },
      { value: 25, label: '25+' },
    ],
  },
  none: {
    title: '昼夜の太陽光照',
    unit: '',
    stops: [
      { value: -1, label: '夜', color: '#050e1f' },
      { value: -0.08, label: '薄明', color: '#50364e' },
      { value: 0, label: '明暗界', color: '#704442' },
      { value: 0.12, label: '朝夕', color: '#175280' },
      { value: 0.85, label: '昼', color: '#21689c' },
    ],
  },
};

const LEGEND_CACHE = {};
const PIN_LEGEND_CACHE = {};

export const JMA_NOWCAST_STOPS = Object.freeze([
  Object.freeze({ value: 0.2, label: '0.2', color: '#e2e8f0' }),
  Object.freeze({ value: 1, label: '1', color: '#a0d2ff' }),
  Object.freeze({ value: 5, label: '5', color: '#218cff' }),
  Object.freeze({ value: 10, label: '10', color: '#0041ff' }),
  Object.freeze({ value: 20, label: '20', color: '#faf500' }),
  Object.freeze({ value: 30, label: '30', color: '#ff9900' }),
  Object.freeze({ value: 50, label: '50', color: '#ff2800' }),
  Object.freeze({ value: 80, label: '80+', color: '#b40068' }),
]);

let NOWCAST_LEGEND_CACHE = null;

/**
 * Returns legend configuration for JMA High-Resolution Precipitation Nowcast radar overlay.
 *
 * @returns {{ title: string, unit: string, stops: Array<{ value: number, label: string, color: string }> }}
 */
export function getNowcastLegendConfig() {
  if (!NOWCAST_LEGEND_CACHE) {
    NOWCAST_LEGEND_CACHE = {
      title: '高解像度ナウキャスト (気象庁)',
      unit: 'mm/h',
      stops: JMA_NOWCAST_STOPS.map((s) => ({ ...s })),
    };
  }
  return NOWCAST_LEGEND_CACHE;
}

/**
 * Returns legend configuration for the bottom colorbar widget.
 *
 * @param {string} overlayMode
 * @returns {{ title: string, unit: string, stops: Array<{ value: number, label: string, color: string }> }}
 */
export function getLegendConfig(overlayMode) {
  const key = overlayMode in LEGEND_SPECS ? overlayMode : 'none';
  if (LEGEND_CACHE[key]) {
    return LEGEND_CACHE[key];
  }

  const spec = LEGEND_SPECS[key];
  let stops;
  if (Array.isArray(spec.stops)) {
    stops = spec.stops.map((s) => ({ ...s }));
  } else {
    const rgba = [0, 0, 0, 255];
    stops = spec.ticks.map((tick) => {
      if (key === 'precip' && tick.value < 0.15) {
        return {
          value: tick.value,
          label: tick.label,
          color: '#061124',
        };
      }
      getColorForValue(key, tick.value, rgba);
      return {
        value: tick.value,
        label: tick.label,
        color: rgbToHex(rgba[0], rgba[1], rgba[2]),
      };
    });
  }

  const cfg = {
    title: spec.title,
    unit: spec.unit,
    stops,
  };
  LEGEND_CACHE[key] = cfg;
  return cfg;
}

/**
 * Returns legend configuration for the active pin & timeline graph metric.
 *
 * @param {"temp"|"precip"} pinMetric
 * @returns {{ title: string, unit: string, stops: Array<{ value: number, label: string, color: string }> }}
 */
export function getPinLegendConfig(pinMetric = 'temp') {
  const key = pinMetric === 'precip' ? 'precip' : 'temp';
  if (PIN_LEGEND_CACHE[key]) {
    return PIN_LEGEND_CACHE[key];
  }

  const cfg =
    key === 'precip'
      ? {
          title: 'ピン・グラフ: 降水量',
          unit: 'mm/h',
          stops: PRECIPITATION_PIN_STOPS.map(([v, color]) => ({
            value: v,
            label: v >= 25 ? '25+' : String(v),
            color,
          })),
        }
      : {
          title: 'ピン・グラフ: 気温',
          unit: '°C',
          stops: TEMPERATURE_PIN_STOPS.map(([v, color]) => ({
            value: v,
            label: String(v),
            color,
          })),
        };

  PIN_LEGEND_CACHE[key] = cfg;
  return cfg;
}

function buildStars(count) {
  const stars = new Float32Array(count * 3);
  let seed = 0x5f3759df;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < count; i += 1) {
    const idx = i * 3;
    stars[idx] = rand();
    stars[idx + 1] = rand();
    stars[idx + 2] = 0.12 + rand() * 0.42;
  }
  return stars;
}

function makeCameraKey(cam) {
  return (
    `${cam.mode}|${cam.lon.toFixed(4)}|${cam.lat.toFixed(4)}|` +
    `${cam.scaleFactor.toFixed(4)}|${cam.cx.toFixed(2)}|${cam.cy.toFixed(2)}|` +
    `${cam.radius.toFixed(2)}|${cam.width}|${cam.height}`
  );
}

const DEG2RAD = Math.PI / 180;

/**
 * Renders smooth cosmic backdrop, solar Day/Night ocean sphere, and
 * scalar field heatmap overlays onto #overlay-canvas.
 */
export class ScalarOverlayRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.offCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    this.offCtx = this.offCanvas ? this.offCanvas.getContext('2d') : null;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.step = 4;
    this.gridW = 0;
    this.gridH = 0;

    this._imgData = null;
    this._cacheLon = new Float32Array(0);
    this._cacheLat = new Float32Array(0);
    this._cacheVis = new Uint8Array(0);
    this._cacheSinLat = new Float32Array(0);
    this._cacheCosLat = new Float32Array(0);
    this._cacheSinLon = new Float32Array(0);
    this._cacheCosLon = new Float32Array(0);
    this._cachedCamKey = '';

    this._mapMinX = 0;
    this._mapMinY = 0;
    this._mapMaxX = 0;
    this._mapMaxY = 0;

    this._tmpGeo = { lon: 0, lat: 0, visible: false };
    this._tmpSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
    this._tmpSun = { latDeg: 0, lonDeg: 0, sinDec: 0, cosDec: 1, lonRad: 0 };
    this._stars = buildStars(110);
  }

  /**
   * Resize canvas dimensions (DPR capped at 2) and invalidate projection cache.
   */
  resize(width, height) {
    const fallbackW = typeof window !== 'undefined' ? window.innerWidth : 1;
    const fallbackH = typeof window !== 'undefined' ? window.innerHeight : 1;
    const w = Math.max(1, Math.round(width || this.canvas?.clientWidth || fallbackW || 1));
    const h = Math.max(1, Math.round(height || this.canvas?.clientHeight || fallbackH || 1));
    const dpr = Math.min(
      2,
      Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1)
    );

    if (this.width === w && this.height === h && this.dpr === dpr) {
      return;
    }

    this.width = w;
    this.height = h;
    this.dpr = dpr;

    if (this.canvas) {
      const pixelW = Math.round(w * dpr);
      const pixelH = Math.round(h * dpr);
      if (this.canvas.width !== pixelW) this.canvas.width = pixelW;
      if (this.canvas.height !== pixelH) this.canvas.height = pixelH;
      if (this.ctx) {
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }
    this._cachedCamKey = '';
  }

  /**
   * Cache screen-cell -> (lon, lat, visible) and trig cache at fast overlay resolution.
   */
  rebuildProjectionCache(projection) {
    if (!projection) return;
    const cam = projection.getCamera();
    const w = cam.width || this.width || 1;
    const h = cam.height || this.height || 1;

    if (this.width !== w || this.height !== h) {
      this.resize(w, h);
    }

    const area = w * h;
    const step = area <= 900_000 ? 3 : 4;
    const gw = Math.max(2, Math.ceil(w / step));
    const gh = Math.max(2, Math.ceil(h / step));
    const total = gw * gh;

    this.step = step;
    if (this.gridW !== gw || this.gridH !== gh) {
      this.gridW = gw;
      this.gridH = gh;
      if (this.offCanvas && this.offCtx) {
        this.offCanvas.width = gw;
        this.offCanvas.height = gh;
        this._imgData = this.offCtx.createImageData(gw, gh);
      }
    }

    if (this._cacheLon.length !== total) {
      this._cacheLon = new Float32Array(total);
      this._cacheLat = new Float32Array(total);
      this._cacheVis = new Uint8Array(total);
      this._cacheSinLat = new Float32Array(total);
      this._cacheCosLat = new Float32Array(total);
      this._cacheSinLon = new Float32Array(total);
      this._cacheCosLon = new Float32Array(total);
    }

    const lonArr = this._cacheLon;
    const latArr = this._cacheLat;
    const visArr = this._cacheVis;
    const sinLatArr = this._cacheSinLat;
    const cosLatArr = this._cacheCosLat;
    const sinLonArr = this._cacheSinLon;
    const cosLonArr = this._cacheCosLon;
    const tmp = this._tmpGeo;

    const isOrtho = cam.mode !== 'equirectangular';
    const cx = cam.cx;
    const cy = cam.cy;
    const radius = cam.radius;
    const edgeMaxSq = (radius + step * 1.75) * (radius + step * 1.75);

    let minX = w;
    let minY = h;
    let maxX = 0;
    let maxY = 0;

    let idx = 0;
    for (let gy = 0; gy < gh; gy += 1) {
      const py = (gy + 0.5) * step;
      const dy = py - cy;
      for (let gx = 0; gx < gw; gx += 1) {
        const px = (gx + 0.5) * step;
        const res = projection.invert(px, py, tmp) || tmp;

        if (res.visible) {
          lonArr[idx] = res.lon;
          latArr[idx] = res.lat;
          visArr[idx] = 1;
          const latR = res.lat * DEG2RAD;
          const lonR = res.lon * DEG2RAD;
          sinLatArr[idx] = Math.sin(latR);
          cosLatArr[idx] = Math.cos(latR);
          sinLonArr[idx] = Math.sin(lonR);
          cosLonArr[idx] = Math.cos(lonR);

          if (!isOrtho) {
            if (px - step * 0.5 < minX) minX = px - step * 0.5;
            if (px + step * 0.5 > maxX) maxX = px + step * 0.5;
            if (py - step * 0.5 < minY) minY = py - step * 0.5;
            if (py + step * 0.5 > maxY) maxY = py + step * 0.5;
          }
        } else if (isOrtho && radius > 0) {
          const dx = px - cx;
          const distSq = dx * dx + dy * dy;
          if (distSq <= edgeMaxSq && distSq > 1e-6) {
            const dist = Math.sqrt(distSq);
            const scale = (radius * 0.996) / dist;
            const rimRes = projection.invert(cx + dx * scale, cy + dy * scale, tmp) || tmp;
            if (rimRes.visible) {
              lonArr[idx] = rimRes.lon;
              latArr[idx] = rimRes.lat;
              visArr[idx] = 2;
              const latR = rimRes.lat * DEG2RAD;
              const lonR = rimRes.lon * DEG2RAD;
              sinLatArr[idx] = Math.sin(latR);
              cosLatArr[idx] = Math.cos(latR);
              sinLonArr[idx] = Math.sin(lonR);
              cosLonArr[idx] = Math.cos(lonR);
            } else {
              visArr[idx] = 0;
            }
          } else {
            visArr[idx] = 0;
          }
        } else {
          visArr[idx] = 0;
        }
        idx += 1;
      }
    }

    if (!isOrtho) {
      if (typeof projection.project === 'function') {
        const topRight = projection.project(cam.lon + 179.999, 90);
        const bottomLeft = projection.project(cam.lon - 179.999, -90);
        if (topRight && bottomLeft && Number.isFinite(topRight.x) && Number.isFinite(bottomLeft.x)) {
          this._mapMinX = clamp(bottomLeft.x, 0, w);
          this._mapMaxX = clamp(topRight.x, 0, w);
          this._mapMinY = clamp(topRight.y, 0, h);
          this._mapMaxY = clamp(bottomLeft.y, 0, h);
        } else {
          this._mapMinX = maxX > minX ? clamp(minX, 0, w) : 0;
          this._mapMaxX = maxX > minX ? clamp(maxX, 0, w) : w;
          this._mapMinY = maxY > minY ? clamp(minY, 0, h) : 0;
          this._mapMaxY = maxY > minY ? clamp(maxY, 0, h) : h;
        }
      } else if (maxX <= minX || maxY <= minY) {
        this._mapMinX = 0;
        this._mapMinY = 0;
        this._mapMaxX = w;
        this._mapMaxY = h;
      } else {
        this._mapMinX = clamp(minX, 0, w);
        this._mapMinY = clamp(minY, 0, h);
        this._mapMaxX = clamp(maxX, 0, w);
        this._mapMaxY = clamp(maxY, 0, h);
      }
    }

    this._cachedCamKey = makeCameraKey(cam);
  }

  /**
   * Render space backdrop, atmospheric limb glow, Day/Night ocean sphere, and scalar heatmap.
   */
  render(
    projection,
    fieldProvider,
    offsetHours,
    level,
    overlayMode = 'cloud_precip',
    utcMs = Date.now()
  ) {
    if (!projection || !this.ctx) return;
    const cam = projection.getCamera();
    const w = cam.width || this.width || this.canvas?.clientWidth || 1;
    const h = cam.height || this.height || this.canvas?.clientHeight || 1;

    if (this.width !== w || this.height !== h) {
      this.resize(w, h);
    }

    const camKey = makeCameraKey(cam);
    if (this._cachedCamKey !== camKey || (this.offCanvas && !this._imgData)) {
      this.rebuildProjectionCache(projection);
    }

    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Cosmic deep space background
    ctx.fillStyle = '#02050d';
    ctx.fillRect(0, 0, w, h);

    const isOrtho = cam.mode !== 'equirectangular';
    const cx = cam.cx;
    const cy = cam.cy;
    const radius = cam.radius;

    // Subtle deep-space ambient nebula gradient behind the Earth
    if (isOrtho && radius > 0) {
      const spaceGlow = ctx.createRadialGradient(cx, cy, radius * 0.75, cx, cy, radius * 1.48);
      spaceGlow.addColorStop(0, 'rgba(13, 35, 72, 0.34)');
      spaceGlow.addColorStop(0.55, 'rgba(6, 17, 40, 0.16)');
      spaceGlow.addColorStop(1, 'rgba(2, 5, 13, 0)');
      ctx.fillStyle = spaceGlow;
      ctx.fillRect(0, 0, w, h);
    }

    // Subtle crisp starfield in outer space
    const stars = this._stars;
    const rOuterSq = (radius + 6) * (radius + 6);
    ctx.fillStyle = '#dbeafe';
    for (let i = 0; i < stars.length; i += 3) {
      const sx = stars[i] * w;
      const sy = stars[i + 1] * h;
      if (isOrtho && radius > 0) {
        const dx = sx - cx;
        const dy = sy - cy;
        if (dx * dx + dy * dy < rOuterSq) continue;
      } else if (
        sx >= this._mapMinX &&
        sx <= this._mapMaxX &&
        sy >= this._mapMinY &&
        sy <= this._mapMaxY
      ) {
        continue;
      }
      ctx.globalAlpha = stars[i + 2];
      ctx.fillRect(sx, sy, 1.2, 1.2);
    }
    ctx.globalAlpha = 1;

    // 2. Atmospheric blue limb glow around orthographic globe
    if (isOrtho && radius > 0) {
      const limbGlow = ctx.createRadialGradient(
        cx,
        cy,
        Math.max(1, radius * 0.96),
        cx,
        cy,
        radius * 1.13
      );
      limbGlow.addColorStop(0, 'rgba(56, 189, 248, 0.30)');
      limbGlow.addColorStop(0.28, 'rgba(37, 99, 235, 0.17)');
      limbGlow.addColorStop(0.65, 'rgba(14, 116, 144, 0.05)');
      limbGlow.addColorStop(1, 'rgba(2, 5, 13, 0)');
      ctx.fillStyle = limbGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 1.13, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. Clip to sphere/map & paint base ocean
    ctx.save();
    if (isOrtho && radius > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.clip();

      ctx.fillStyle = '#061124';
      ctx.fillRect(cx - radius - 1, cy - radius - 1, radius * 2 + 2, radius * 2 + 2);
    } else {
      const mw = Math.max(1, this._mapMaxX - this._mapMinX);
      const mh = Math.max(1, this._mapMaxY - this._mapMinY);
      ctx.beginPath();
      ctx.rect(this._mapMinX, this._mapMinY, mw, mh);
      ctx.clip();

      ctx.fillStyle = '#061124';
      ctx.fillRect(this._mapMinX, this._mapMinY, mw, mh);
    }

    // 4. Solar Day/Night Ocean or Solar-Modulated Scalar Heatmap
    const safeUtcMs = Number.isFinite(utcMs) ? utcMs : Date.now();
    const sun = getSolarSubpoint(safeUtcMs, this._tmpSun);
    const sinDec = sun.sinDec;
    const cosDec = sun.cosDec;
    const cosSunLon = Math.cos(sun.lonRad);
    const sinSunLon = Math.sin(sun.lonRad);

    const useHeatmap = (overlayMode === 'wind' || overlayMode === 'mslp') && fieldProvider;
    const activeLut = useHeatmap ? getModeLut(overlayMode) : null;

    if (this._imgData && this.offCtx) {
      const data = this._imgData.data;
      const lonArr = this._cacheLon;
      const latArr = this._cacheLat;
      const visArr = this._cacheVis;
      const sinLatArr = this._cacheSinLat;
      const cosLatArr = this._cacheCosLat;
      const sinLonArr = this._cacheSinLon;
      const cosLonArr = this._cacheCosLon;
      const total = visArr.length;

      if (activeLut) {
        const sample = this._tmpSample;
        const lut = activeLut.data;
        const lutMin = activeLut.min;
        const lutScale = activeLut.scale;
        const isMslp = overlayMode === 'mslp';

        for (let i = 0; i < total; i += 1) {
          const p = i << 2;
          if (visArr[i] === 0) {
            data[p] = 0;
            data[p + 1] = 0;
            data[p + 2] = 0;
            data[p + 3] = 0;
            continue;
          }

          fieldProvider.sampleFast(lonArr[i], latArr[i], offsetHours, level, sample);
          let val = isMslp
            ? sample.mslp
            : Number.isFinite(sample.speed)
              ? sample.speed
              : Math.hypot(sample.u || 0, sample.v || 0);
          if (!Number.isFinite(val)) val = lutMin;

          let bin = ((val - lutMin) * lutScale + 0.5) | 0;
          if (bin < 0) bin = 0;
          else if (bin > 511) bin = 511;
          const lOff = bin << 2;

          let elevSin =
            sinLatArr[i] * sinDec +
            cosLatArr[i] * cosDec * (cosLonArr[i] * cosSunLon + sinLonArr[i] * sinSunLon);
          if (elevSin < -1) elevSin = -1;
          else if (elevSin > 1) elevSin = 1;
          const sBin = ((elevSin + 1) * 255.5 + 0.5) | 0;
          const mul = DAY_MUL_LUT[sBin < 0 ? 0 : sBin > 511 ? 511 : sBin];
          const bBoost = 1 + (1 - mul) * 0.14;

          data[p] = (lut[lOff] * mul + 0.5) | 0;
          data[p + 1] = (lut[lOff + 1] * mul + 0.5) | 0;
          const bVal = (lut[lOff + 2] * mul * bBoost + 0.5) | 0;
          data[p + 2] = bVal > 255 ? 255 : bVal;
          data[p + 3] = lut[lOff + 3];
        }
      } else {
        // Day/Night Ocean rasterization ("cloud_precip", "temp", "precip", "none")
        for (let i = 0; i < total; i += 1) {
          const p = i << 2;
          if (visArr[i] === 0) {
            data[p] = 0;
            data[p + 1] = 0;
            data[p + 2] = 0;
            data[p + 3] = 0;
            continue;
          }

          let elevSin =
            sinLatArr[i] * sinDec +
            cosLatArr[i] * cosDec * (cosLonArr[i] * cosSunLon + sinLonArr[i] * sinSunLon);
          if (elevSin < -1) elevSin = -1;
          else if (elevSin > 1) elevSin = 1;

          let bin = ((elevSin + 1) * 255.5 + 0.5) | 0;
          if (bin < 0) bin = 0;
          else if (bin > 511) bin = 511;
          const oOff = bin << 2;

          data[p] = OCEAN_LUT[oOff];
          data[p + 1] = OCEAN_LUT[oOff + 1];
          data[p + 2] = OCEAN_LUT[oOff + 2];
          data[p + 3] = 255;
        }
      }

      this.offCtx.putImageData(this._imgData, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(
        this.offCanvas,
        0,
        0,
        this.gridW * this.step,
        this.gridH * this.step
      );
    }

    // Fallback reference check so getSolarElevationSin stays tree-shake-safe if inspected
    if (!this._imgData && typeof getSolarElevationSin === 'function') {
      getSolarElevationSin(cam.lon, cam.lat, sun);
    }

    // 5. Spherical depth shading & subtle atmosphere Fresnel inner rim
    if (isOrtho && radius > 0) {
      const shade = ctx.createRadialGradient(cx, cy, radius * 0.72, cx, cy, radius);
      shade.addColorStop(0, 'rgba(2, 5, 13, 0)');
      shade.addColorStop(0.78, 'rgba(2, 6, 16, 0.12)');
      shade.addColorStop(0.96, 'rgba(2, 6, 16, 0.28)');
      shade.addColorStop(0.992, 'rgba(56, 189, 248, 0.16)');
      shade.addColorStop(1, 'rgba(125, 211, 252, 0.28)');
      ctx.fillStyle = shade;
      ctx.fillRect(cx - radius - 1, cy - radius - 1, radius * 2 + 2, radius * 2 + 2);
    }

    ctx.restore();

    // Crisp outer spherical rim accent
    if (isOrtho && radius > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius + 0.5, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.26)';
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      const mw = Math.max(1, this._mapMaxX - this._mapMinX);
      const mh = Math.max(1, this._mapMaxY - this._mapMinY);
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.22)';
      ctx.lineWidth = 1;
      ctx.strokeRect(this._mapMinX + 0.5, this._mapMinY + 0.5, mw - 1, mh - 1);
    }
  }

  destroy() {
    this._imgData = null;
    this._cacheLon = new Float32Array(0);
    this._cacheLat = new Float32Array(0);
    this._cacheVis = new Uint8Array(0);
    this._cacheSinLat = new Float32Array(0);
    this._cacheCosLat = new Float32Array(0);
    this._cacheSinLon = new Float32Array(0);
    this._cacheCosLon = new Float32Array(0);
    this._cachedCamKey = '';
    if (this.offCanvas) {
      this.offCanvas.width = 0;
      this.offCanvas.height = 0;
    }
  }
}
