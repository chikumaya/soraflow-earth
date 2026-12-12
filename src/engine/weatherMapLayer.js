import { COASTLINES, MAJOR_CITIES } from '../geo/coastlines.js';
import {
  NOWCAST_LAT_MAX,
  NOWCAST_LAT_MIN,
  NOWCAST_LON_MAX,
  NOWCAST_LON_MIN,
} from '../data/jmaNowcast.js';
import { getSolarElevationSin, getSolarSubpoint } from '../geo/projection.js';
import { getPrecipitationPinColor, getTemperaturePinColor } from './scalarOverlay.js';

const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

const DEFAULT_OPTIONS = {
  utcMs: 0,
  showIsobars: true,
  showFrontsAndCenters: true,
  showGraticule: true,
  showCities: true,
  probe: null,
  overlayMode: 'cloud_precip',
  pinMetric: 'temp',
  nowcastAtlas: null,
  nowcastRadarSampler: null,
};

const ISOBAR_MIN_HPA = 936;
const ISOBAR_MAX_HPA = 1052;
const ISOBAR_STEP_HPA = 4;
const ISOBAR_LEVEL_COUNT = ((ISOBAR_MAX_HPA - ISOBAR_MIN_HPA) / ISOBAR_STEP_HPA) + 1;

const MAX_LABEL_BOXES = 160;
const LUT_SIZE = 512;

// Extra global metro centers for subtle night-side urban light glow when globe is spun
const EXTRA_NIGHT_HUBS = [
  [116.40, 39.90], // Beijing
  [114.17, 22.32], // Hong Kong
  [120.98, 14.60], // Manila
  [100.50, 13.75], // Bangkok
  [103.82, 1.35],  // Singapore
  [106.85, -6.21], // Jakarta
  [-0.12, 51.51],  // London
  [2.35, 48.86],   // Paris
  [-74.00, 40.71], // New York
  [-118.24, 34.05], // Los Angeles
];

// Solar elevation sin(h) -> Day/Twilight/Night landmass terrain RGB
const TERRAIN_SOLAR_STOPS = [
  [-1.0, 15, 26, 46, 255],    // #0f1a2e night dark slate-indigo
  [-0.16, 17, 29, 51, 255],
  [-0.10, 30, 36, 58, 255],
  [-0.04, 68, 52, 72, 255],
  [0.00, 88, 66, 77, 255],    // #58424d twilight bronze/plum
  [0.03, 102, 75, 72, 255],
  [0.08, 77, 112, 85, 255],   // #4d7055 sunlit warm sage-olive
  [0.42, 88, 120, 90, 255],
  [0.85, 99, 128, 94, 255],   // #63805e sunlit warm earth
  [1.0, 104, 134, 98, 255],
];

// Translucent foreground temperature wash (-25..+38 °C)
const TEMP_WASH_STOPS = [
  [-25, 49, 46, 129, 148],
  [-12, 37, 99, 235, 148],
  [0, 34, 211, 238, 148],
  [10, 16, 185, 129, 146],
  [19, 132, 204, 22, 146],
  [26, 250, 204, 21, 148],
  [33, 249, 115, 22, 150],
  [38, 220, 38, 38, 152],
];

// Foreground rain intensity (0.15..22 mm/h)
const RAIN_STOPS = [
  [0.15, 56, 189, 248, 115],  // #38bdf8 vivid cyan
  [1.5, 37, 99, 235, 184],    // #2563eb electric blue
  [5.0, 250, 204, 21, 212],   // #facc15 yellow
  [12.0, 251, 146, 60, 224],  // #fb923c orange
  [22.0, 244, 63, 94, 232],   // #f43f5e magenta-rose
];

// Foreground snow intensity when surface temp <= 1.5 °C (0.15..10 mm/h)
const SNOW_STOPS = [
  [0.15, 186, 230, 253, 126], // #bae6fd icy frost-blue
  [2.5, 224, 242, 254, 194],  // #e0f2fe crisp ice-white
  [8.0, 248, 250, 252, 224],  // #f8fafc bright snow
];

/**
 * Clamp a numeric value to [min, max].
 * @param {number} v
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(v, min, max) {
  return v < min ? min : (v > max ? max : v);
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sampleStops(stops, value, out) {
  const n = stops.length;
  if (!Number.isFinite(value) || value <= stops[0][0]) {
    const s = stops[0];
    out[0] = s[1]; out[1] = s[2]; out[2] = s[3]; out[3] = s[4];
    return;
  }
  const last = stops[n - 1];
  if (value >= last[0]) {
    out[0] = last[1]; out[1] = last[2]; out[2] = last[3]; out[3] = last[4];
    return;
  }
  for (let i = 0; i < n - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (value <= b[0]) {
      const span = b[0] - a[0];
      const t = span > 0 ? (value - a[0]) / span : 0;
      out[0] = (a[1] + (b[1] - a[1]) * t + 0.5) | 0;
      out[1] = (a[2] + (b[2] - a[2]) * t + 0.5) | 0;
      out[2] = (a[3] + (b[3] - a[3]) * t + 0.5) | 0;
      out[3] = (a[4] + (b[4] - a[4]) * t + 0.5) | 0;
      return;
    }
  }
}

function buildLinearLut(stops, minVal, maxVal) {
  const lut = new Uint8Array(LUT_SIZE * 4);
  const tmp = [0, 0, 0, 255];
  const span = maxVal - minVal;
  for (let i = 0; i < LUT_SIZE; i++) {
    const v = minVal + (i / (LUT_SIZE - 1)) * span;
    sampleStops(stops, v, tmp);
    const off = i << 2;
    lut[off] = tmp[0];
    lut[off + 1] = tmp[1];
    lut[off + 2] = tmp[2];
    lut[off + 3] = tmp[3];
  }
  return lut;
}

const TERRAIN_LUT = buildLinearLut(TERRAIN_SOLAR_STOPS, -1, 1);
const TEMP_WASH_LUT = buildLinearLut(TEMP_WASH_STOPS, -25, 38);
const RAIN_LUT = buildLinearLut(RAIN_STOPS, 0.15, 22.0);
const SNOW_LUT = buildLinearLut(SNOW_STOPS, 0.15, 8.0);

const DAY_FACTOR_LUT = new Float32Array(LUT_SIZE);
const NIGHT_GLOW_LUT = new Float32Array(LUT_SIZE);
(() => {
  for (let i = 0; i < LUT_SIZE; i++) {
    const elevSin = -1 + (2 * i) / (LUT_SIZE - 1);
    DAY_FACTOR_LUT[i] = smoothstep(-0.14, 0.10, elevSin);
    NIGHT_GLOW_LUT[i] = smoothstep(-0.02, -0.18, elevSin);
  }
})();

function makeCameraKey(cam) {
  return (
    `${cam.mode}|${cam.lon.toFixed(4)}|${cam.lat.toFixed(4)}|` +
    `${cam.scaleFactor.toFixed(4)}|${cam.cx.toFixed(2)}|${cam.cy.toFixed(2)}|` +
    `${cam.radius.toFixed(2)}|${cam.width}|${cam.height}`
  );
}

/**
 * Normalize longitude delta to [-180, 180].
 * @param {number} dLon
 * @returns {number}
 */
function wrapDeltaLon(dLon) {
  let d = dLon % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

function getLevelSurfaceTempOffset(level) {
  if (level === '850hPa') return 8.8;
  if (level === '500hPa') return 28.0;
  if (level === '250hPa') return 51.5;
  return 0;
}

function formatPinMetricLabel(name, sample, pinMetric) {
  if (pinMetric === 'precip') {
    const p = Number.isFinite(sample?.precip) ? Math.max(0, sample.precip) : 0;
    const valStr = p < 0.1 ? '0mm' : (p < 10 ? `${p.toFixed(1)}mm` : `${Math.round(p)}mm`);
    return `${name} ${valStr}`;
  }
  const tRaw = Number.isFinite(sample?.temp) ? sample.temp : 0;
  const tRound = Math.round(tRaw) || 0;
  return `${name} ${tRound}°`;
}

/**
 * Precompute unit-sphere 3D geometry, winding orientation, and bounding cap for coastlines.
 * Supports both raw `Array<[lon, lat]>` rings and `{ points: Array<[lon, lat]>, closed?: boolean }` objects.
 * @param {Array} rawCoastlines
 * @returns {Array<object>}
 */
function prepareCoastlines(rawCoastlines) {
  if (!Array.isArray(rawCoastlines)) return [];
  const prepared = [];

  for (let r = 0; r < rawCoastlines.length; r++) {
    const item = rawCoastlines[r];
    const pts = Array.isArray(item) ? item : item && item.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;

    // Strip duplicate closing vertex if first == last on the sphere
    let n = pts.length;
    if (n > 2) {
      const f = pts[0];
      const l = pts[n - 1];
      if (Math.abs(wrapDeltaLon(l[0] - f[0])) < 1e-4 && Math.abs(l[1] - f[1]) < 1e-4) {
        n -= 1;
      }
    }
    if (n < 2) continue;

    const lons = new Float32Array(n);
    const lats = new Float32Array(n);
    const ex = new Float32Array(n);
    const ey = new Float32Array(n);
    const ez = new Float32Array(n);

    let sx = 0;
    let sy = 0;
    let sz = 0;
    let minLon = 999;
    let maxLon = -999;
    let minLat = 999;
    let maxLat = -999;

    for (let i = 0; i < n; i++) {
      const lon = pts[i][0];
      const lat = pts[i][1];
      lons[i] = lon;
      lats[i] = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;

      const lonR = lon * DEG2RAD;
      const latR = lat * DEG2RAD;
      const cosLat = Math.cos(latR);
      const x = cosLat * Math.cos(lonR);
      const y = cosLat * Math.sin(lonR);
      const z = Math.sin(latR);
      ex[i] = x;
      ey[i] = y;
      ez[i] = z;
      sx += x;
      sy += y;
      sz += z;
    }

    // Center unit vector for bounding cap and spherical signed area
    const sLen = Math.hypot(sx, sy, sz);
    const cx = sLen > 1e-6 ? sx / sLen : ex[0];
    const cy = sLen > 1e-6 ? sy / sLen : ey[0];
    const cz = sLen > 1e-6 ? sz / sLen : ez[0];

    let minDot = 1;
    for (let i = 0; i < n; i++) {
      const dot = cx * ex[i] + cy * ey[i] + cz * ez[i];
      if (dot < minDot) minDot = dot;
    }
    minDot = clamp(minDot, -1, 1);
    const capAngle = Math.acos(minDot);
    const sinCap = Math.sin(capAngle);

    // Determine closure
    const first = pts[0];
    const last = pts[pts.length - 1];
    const explicitClosed = !Array.isArray(item) && typeof item.closed === 'boolean' ? item.closed : null;
    const endDistDeg = Math.hypot(wrapDeltaLon(last[0] - first[0]), last[1] - first[1]);
    const isClosed = explicitClosed !== null ? explicitClosed : (n >= 3 && (endDistDeg < 6 || (maxLon - minLon) > 300));

    // Compute signed spherical solid angle to orient closed rings CCW (interior on left)
    let signedArea = 0;
    if (isClosed && n >= 3) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ax = ex[i], ay = ey[i], az = ez[i];
        const bx = ex[j], by = ey[j], bz = ez[j];

        const cxaX = cy * az - cz * ay;
        const cxaY = cz * ax - cx * az;
        const cxaZ = cx * ay - cy * ax;
        const det = cxaX * bx + cxaY * by + cxaZ * bz;

        const cDotA = cx * ax + cy * ay + cz * az;
        const aDotB = ax * bx + ay * by + az * bz;
        const bDotC = bx * cx + by * cy + bz * cz;
        signedArea += 2 * Math.atan2(det, 1 + cDotA + aDotB + bDotC);
      }
    }

    // Reverse vertex order if CW so every closed polygon is consistently CCW
    if (isClosed && signedArea < 0) {
      for (let i = 0, j = n - 1; i < j; i++, j--) {
        let tmp = lons[i]; lons[i] = lons[j]; lons[j] = tmp;
        tmp = lats[i]; lats[i] = lats[j]; lats[j] = tmp;
        tmp = ex[i]; ex[i] = ex[j]; ex[j] = tmp;
        tmp = ey[i]; ey[i] = ey[j]; ey[j] = tmp;
        tmp = ez[i]; ez[i] = ez[j]; ez[j] = tmp;
      }
    }

    const spansAntimeridian360 = (maxLon - minLon) > 300;
    const isAntarctica = spansAntimeridian360 && maxLat < -50;

    prepared.push({
      n,
      lons,
      lats,
      ex,
      ey,
      ez,
      cx,
      cy,
      cz,
      sinCap,
      isClosed,
      isAntarctica,
    });
  }

  return prepared;
}

/**
 * Normalize city list defensively across minor field variations.
 * Primary stations appear before secondary stations.
 * @param {Array} rawCities
 * @returns {Array<object>}
 */
function prepareCities(rawCities) {
  if (!Array.isArray(rawCities)) return [];
  const primary = [];
  const secondary = [];
  for (let i = 0; i < rawCities.length; i++) {
    const c = rawCities[i];
    if (!c || !Number.isFinite(c.lon) || !Number.isFinite(c.lat)) continue;
    const entry = {
      id: c.id || String(i),
      name: c.name || c.nameJa || c.id || '',
      lon: c.lon,
      lat: c.lat,
      primary: Boolean(c.primary),
    };
    if (entry.primary) primary.push(entry);
    else secondary.push(entry);
  }
  return primary.concat(secondary);
}

/**
 * Vector map, Day/Night terrain & clouds/precip/temp foreground (`#geo-canvas`),
 * plus razor-sharp Marching Squares isobars, JMA fronts/centers, and
 * temperature/precipitation-colored station pins (`#pins-canvas` above `#wind-canvas`).
 */
export class WeatherMapLayer {
  /**
   * @param {HTMLCanvasElement} geoCanvas
   * @param {HTMLCanvasElement|null} [pinsCanvas=null]
   */
  constructor(geoCanvas, pinsCanvas = null) {
    this.canvas = geoCanvas || null;
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
    this.pinsCanvas = pinsCanvas || null;
    this.pinsCtx = this.pinsCanvas ? this.pinsCanvas.getContext('2d') : null;

    this.width = 1;
    this.height = 1;
    this.dpr = 1;

    // Offscreen canvases for Day/Night source-atop terrain & smooth foreground atmos
    const hasDoc = typeof document !== 'undefined';
    this._landCanvas = hasDoc ? document.createElement('canvas') : null;
    this._landCtx = this._landCanvas ? this._landCanvas.getContext('2d') : null;
    this._terrainOffCanvas = hasDoc ? document.createElement('canvas') : null;
    this._terrainOffCtx = this._terrainOffCanvas ? this._terrainOffCanvas.getContext('2d') : null;
    this._fgOffCanvas = hasDoc ? document.createElement('canvas') : null;
    this._fgOffCtx = this._fgOffCanvas ? this._fgOffCanvas.getContext('2d') : null;
    this._radarOffCanvas = hasDoc ? document.createElement('canvas') : null;
    this._radarOffCtx = this._radarOffCanvas ? this._radarOffCanvas.getContext('2d') : null;

    this._step = 4;
    this._gridW = 0;
    this._gridH = 0;
    this._fgStep = 7;
    this._fgGridW = 0;
    this._fgGridH = 0;
    this._radarStep = 2;
    this._radarGridW = 0;
    this._radarGridH = 0;
    this._terrainImgData = null;
    this._fgImgData = null;
    this._radarImgData = null;

    // Cached screen-cell projection & trig lookup (zero per-frame projection math)
    this._cacheLon = new Float32Array(0);
    this._cacheLat = new Float32Array(0);
    this._cacheVis = new Uint8Array(0);
    this._cacheSinLat = new Float32Array(0);
    this._cacheCosLat = new Float32Array(0);
    this._cacheSinLon = new Float32Array(0);
    this._cacheCosLon = new Float32Array(0);
    this._cacheCityGlow = new Float32Array(0);

    // Separate coarser cached grid for smooth atmospheric foreground (clouds/precip/temp) -> 60fps
    this._fgLon = new Float32Array(0);
    this._fgLat = new Float32Array(0);
    this._fgVis = new Uint8Array(0);
    this._fgSinLat = new Float32Array(0);
    this._fgCosLat = new Float32Array(0);
    this._fgSinLon = new Float32Array(0);
    this._fgCosLon = new Float32Array(0);

    // Fine cached Web-Mercator lookup for JMA High-Res Nowcast radar tiles
    this._radarVis = new Uint8Array(0);
    this._radarNormX = new Float32Array(0);
    this._radarNormY = new Float32Array(0);
    this._radarFeather = new Float32Array(0);

    this._cachedCamKey = '';

    this._coastlines = prepareCoastlines(COASTLINES);
    this._cities = prepareCities(MAJOR_CITIES);
    this._renderedCityFlags = new Uint8Array(this._cities.length);
    this._hasRenderedPins = false;
    this._lastShowCities = true;

    // Pre-allocated primary city pin-head table so primary pills never occlude sibling primary pins
    const maxPrimary = Math.max(16, this._cities.length);
    this._primaryHeadIdx = new Int32Array(maxPrimary);
    this._primaryHeadX0 = new Float32Array(maxPrimary);
    this._primaryHeadY0 = new Float32Array(maxPrimary);
    this._primaryHeadX1 = new Float32Array(maxPrimary);
    this._primaryHeadY1 = new Float32Array(maxPrimary);
    this._primaryHeadCount = 0;

    // Precompute urban glow coordinates (all prepared cities + extra global hubs)
    const glowPts = [];
    for (let i = 0; i < this._cities.length; i++) {
      glowPts.push([this._cities[i].lon, this._cities[i].lat, this._cities[i].primary ? 1.0 : 0.65]);
    }
    for (let i = 0; i < EXTRA_NIGHT_HUBS.length; i++) {
      glowPts.push([EXTRA_NIGHT_HUBS[i][0], EXTRA_NIGHT_HUBS[i][1], 0.85]);
    }
    this._glowHubs = glowPts;

    // Pre-allocated reusable output objects (zero per-call GC)
    this._projOut = { x: 0, y: 0, visible: false };
    this._projOut2 = { x: 0, y: 0, visible: false };
    this._projOut3 = { x: 0, y: 0, visible: false };
    this._invOut = { lon: 0, lat: 0, visible: false };
    this._sampleOut = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
    this._sampleOutA = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
    this._sampleOutB = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
    this._tmpSun = { latDeg: 0, lonDeg: 0, sinDec: 0, cosDec: 1, lonRad: 0 };
    this._edgePairRet = [0, 0];
    this._edgeGeoRet = [0, 0];

    // Pre-allocated coastline vertex scratch buffers
    let maxVerts = 512;
    for (let i = 0; i < this._coastlines.length; i++) {
      if (this._coastlines[i].n > maxVerts) maxVerts = this._coastlines[i].n;
    }
    this._ringX = new Float32Array(maxVerts * 2 + 16);
    this._ringY = new Float32Array(maxVerts * 2 + 16);
    this._ringZ = new Float32Array(maxVerts * 2 + 16);

    // Pre-allocated horizon-stitching scratch buffers
    this._chainPtsX = new Float32Array(maxVerts * 2 + 64);
    this._chainPtsY = new Float32Array(maxVerts * 2 + 64);
    this._chains = [];
    for (let i = 0; i < 32; i++) {
      this._chains.push({ start: 0, len: 0, inAngle: 0, outAngle: 0, used: false });
    }
    this._chainOrder = new Int32Array(64);

    // Pre-allocated Marching Squares sampling grid buffers
    this._maxCols = 185;
    this._maxRows = 95;
    const gridCap = this._maxCols * this._maxRows;
    this._gridLon = new Float32Array(this._maxCols);
    this._gridLat = new Float32Array(this._maxRows);
    this._mslpGrid = new Float32Array(gridCap);
    this._gridX = new Float32Array(gridCap);
    this._gridY = new Float32Array(gridCap);
    this._gridVis = new Uint8Array(gridCap);

    // Pre-allocated contour segment pools per isobar level
    this._segCapacityPerLevel = 4096;
    this._levelSegCoords = [];
    this._levelSegCounts = new Int32Array(ISOBAR_LEVEL_COUNT);
    for (let i = 0; i < ISOBAR_LEVEL_COUNT; i++) {
      this._levelSegCoords.push(new Float32Array(this._segCapacityPerLevel * 4));
    }

    // Pre-allocated isobar label candidate pool
    this._maxIsobarLabels = 256;
    this._isoLabelsX = new Float32Array(this._maxIsobarLabels);
    this._isoLabelsY = new Float32Array(this._maxIsobarLabels);
    this._isoLabelsAngle = new Float32Array(this._maxIsobarLabels);
    this._isoLabelsVal = new Int32Array(this._maxIsobarLabels);
    this._isoLabelsLastX = new Float32Array(ISOBAR_LEVEL_COUNT);
    this._isoLabelsLastY = new Float32Array(ISOBAR_LEVEL_COUNT);
    this._isoLabelCount = 0;

    // Placed label positions for per-value spacing checks
    this._placedIsoX = new Float32Array(64);
    this._placedIsoY = new Float32Array(64);
    this._placedIsoVal = new Int32Array(64);

    // Pre-allocated front polyline scratch buffers
    this._frontCap = 512;
    this._frontLon = new Float32Array(this._frontCap);
    this._frontLat = new Float32Array(this._frontCap);
    this._frontPx = new Float32Array(this._frontCap);
    this._frontPy = new Float32Array(this._frontCap);
    this._frontVis = new Uint8Array(this._frontCap);
    this._frontBreak = new Uint8Array(this._frontCap);

    // Shared label collision bounding boxes [x0, y0, x1, y1]
    this._boxX0 = new Float32Array(MAX_LABEL_BOXES);
    this._boxY0 = new Float32Array(MAX_LABEL_BOXES);
    this._boxX1 = new Float32Array(MAX_LABEL_BOXES);
    this._boxY1 = new Float32Array(MAX_LABEL_BOXES);
    this._boxCount = 0;

    // Reusable render options and equirectangular bounds
    this._renderOpts = { ...DEFAULT_OPTIONS };
    this._eqBounds = { wrapW: 1, minX: 0, maxX: 1, minY: 0, maxY: 1, bottomY: 1 };
  }

  /**
   * Resize geoCanvas, optional pinsCanvas, and persistent land-mask canvas (DPR capped at 2).
   * @param {number} width CSS pixel width
   * @param {number} height CSS pixel height
   */
  resize(width, height) {
    const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;
    const dpr = Math.min(Math.max(rawDpr, 1), 2);
    const w = Math.max(1, Number(width) || 1);
    const h = Math.max(1, Number(height) || 1);

    const pxW = Math.max(1, Math.round(w * dpr));
    const pxH = Math.max(1, Math.round(h * dpr));

    if (this.width === w && this.height === h && this.dpr === dpr) {
      if (this.pinsCanvas && (this.pinsCanvas.width !== pxW || this.pinsCanvas.height !== pxH)) {
        this.pinsCanvas.width = pxW;
        this.pinsCanvas.height = pxH;
      }
      return;
    }

    this.dpr = dpr;
    this.width = w;
    this.height = h;

    if (this.canvas) {
      if (this.canvas.width !== pxW) this.canvas.width = pxW;
      if (this.canvas.height !== pxH) this.canvas.height = pxH;
    }
    if (this.pinsCanvas) {
      if (this.pinsCanvas.width !== pxW) this.pinsCanvas.width = pxW;
      if (this.pinsCanvas.height !== pxH) this.pinsCanvas.height = pxH;
    }
    if (this._landCanvas) {
      if (this._landCanvas.width !== pxW) this._landCanvas.width = pxW;
      if (this._landCanvas.height !== pxH) this._landCanvas.height = pxH;
    }
    this._cachedCamKey = '';
  }

  /**
   * Hit-test visible city pins within an 18px radius (checks both pin tip & head center).
   * @param {number} screenX
   * @param {number} screenY
   * @param {object} projection
   * @returns {{ id: string, name: string, lon: number, lat: number } | null}
   */
  findCityPinAt(screenX, screenY, projection) {
    if (!projection || !Number.isFinite(screenX) || !Number.isFinite(screenY)) {
      return null;
    }
    if (this._lastShowCities === false) {
      return null;
    }

    const cam = projection.getCamera();
    const w = cam.width || this.width;
    const h = cam.height || this.height;
    const scale = cam.scaleFactor || 1;
    const out = this._projOut;
    const useRenderedFilter = this._hasRenderedPins;

    let bestCity = null;
    let bestDist = 18.0001;

    for (let i = 0; i < this._cities.length; i++) {
      const city = this._cities[i];
      if (useRenderedFilter) {
        if (!this._renderedCityFlags[i]) continue;
      } else {
        if (!city.primary && scale < 0.65) continue;
        if (scale < 0.52 && i >= 6) continue;
      }

      projection.project(city.lon, city.lat, out);
      if (!out.visible) continue;
      const x = out.x;
      const y = out.y;
      if (x < -10 || x > w + 10 || y < -10 || y > h + 10) continue;

      const dTip = Math.hypot(screenX - x, screenY - y);
      const dHead = Math.hypot(screenX - x, screenY - (y - 10.5));
      const d = dTip < dHead ? dTip : dHead;
      if (d <= bestDist) {
        bestDist = d;
        bestCity = city;
      }
    }

    if (!bestCity) return null;
    return {
      id: bestCity.id,
      name: bestCity.name,
      lon: bestCity.lon,
      lat: bestCity.lat,
    };
  }

  /**
   * Render Pass 1 onto `#geo-canvas` (Day/Night land, coastlines, graticule, foreground clouds/precip/temp)
   * and Pass 2 onto `#pins-canvas` (isobars, fronts, pressure centers, temperature/precip pins, probe halo).
   *
   * @param {object} projection GeoProjection instance
   * @param {object|null} fieldProvider SynopticField or LiveWeatherField instance
   * @param {number} offsetHours Timeline offset hours in [-168, 72]
   * @param {string} level Altitude level ('surface' | '850hPa' | '500hPa' | '250hPa')
   * @param {object} [options] Layer toggles, utcMs, pinMetric, and probe location
   */
  render(projection, fieldProvider, offsetHours, level, options) {
    const ctx = this.ctx;
    if (!ctx || !projection) return;

    const opts = this._renderOpts;
    opts.utcMs = Number.isFinite(options?.utcMs) ? options.utcMs : Date.now();
    opts.showIsobars = options?.showIsobars ?? true;
    opts.showFrontsAndCenters = options?.showFrontsAndCenters ?? true;
    opts.showGraticule = options?.showGraticule ?? true;
    opts.showCities = options?.showCities ?? true;
    opts.probe = options?.probe ?? null;
    opts.overlayMode = options?.overlayMode ?? 'cloud_precip';
    opts.pinMetric = options?.pinMetric === 'precip' ? 'precip' : 'temp';
    opts.nowcastAtlas = options?.nowcastAtlas || null;
    opts.nowcastRadarSampler =
      typeof options?.nowcastRadarSampler === 'function' ? options.nowcastRadarSampler : null;

    const cam = projection.getCamera();
    const w = cam.width || this.width;
    const h = cam.height || this.height;
    if (this.width !== w || this.height !== h) {
      this.resize(w, h);
    }

    const isOrtho = cam.mode === 'orthographic';
    if (!isOrtho) {
      this._computeEquirectBounds(projection, cam, w, h);
    }

    const needSolarGround =
      opts.overlayMode !== 'wind' && opts.overlayMode !== 'mslp';
    const needForegroundAtmos =
      Boolean(fieldProvider) &&
      (opts.overlayMode === 'cloud_precip' ||
        opts.overlayMode === 'precip' ||
        opts.overlayMode === 'temp');
    const needNowcastRadar =
      Boolean(opts.nowcastAtlas && opts.nowcastAtlas.pixels) &&
      (opts.overlayMode === 'cloud_precip' ||
        opts.overlayMode === 'precip' ||
        opts.overlayMode === 'none');

    if (needSolarGround || needForegroundAtmos || needNowcastRadar) {
      const camKey = makeCameraKey(cam);
      if (
        this._cachedCamKey !== camKey ||
        !this._terrainImgData ||
        !this._fgImgData ||
        !this._radarImgData
      ) {
        this._rebuildProjectionCache(projection, cam);
      }
    }

    const sun = getSolarSubpoint(opts.utcMs, this._tmpSun);

    // =========================================================================
    // PASS 1: `#geo-canvas` — Background Ground + Coastlines + Graticule + Foreground Clouds/Precip/Temp + Radar
    // =========================================================================
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.save();
    this._clipViewport(ctx, cam, isOrtho);

    // 1. Day/Night Landmass Ground + Crisp Coastlines
    this._renderLandAndCoastlines(ctx, projection, cam, opts.overlayMode, sun);

    // 2. 15° Graticule
    if (opts.showGraticule) {
      this._renderGraticule(ctx, projection, cam);
    }

    // 3. Foreground Clouds / Precipitation / Temperature Wash (ABOVE day/night land & coastlines)
    if (needForegroundAtmos) {
      this._renderForegroundAtmos(
        ctx,
        fieldProvider,
        offsetHours,
        level,
        opts.overlayMode,
        sun,
        needNowcastRadar
      );
    }

    // 3b. JMA High-Resolution Precipitation Nowcast / Short-Range Radar Tiles (Web Mercator -> 3D Globe)
    if (needNowcastRadar) {
      this._renderNowcastRadar(ctx, opts.nowcastAtlas);
    }

    ctx.restore();
    ctx.restore();

    // =========================================================================
    // PASS 2: `#pins-canvas` (above `#wind-canvas`) — Isobars, Fronts, Centers, Pins, Probe
    // =========================================================================
    const pinCtx = this.pinsCtx || ctx;
    const hasSeparatePinsCanvas = Boolean(this.pinsCtx);

    pinCtx.save();
    if (hasSeparatePinsCanvas) {
      pinCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      pinCtx.clearRect(0, 0, w, h);
    }
    pinCtx.save();
    this._clipViewport(pinCtx, cam, isOrtho);

    this._boxCount = 0;
    this._isoLabelCount = 0;
    this._renderedCityFlags.fill(0);
    this._lastShowCities = opts.showCities;
    this._hasRenderedPins = true;

    // 4. Marching Squares 4 hPa Isobars
    if (opts.showIsobars && fieldProvider) {
      this._renderIsobars(pinCtx, projection, cam, fieldProvider, offsetHours, level);
    }

    // 5 & 6. JMA Weather Fronts & Pressure Centers
    if (opts.showFrontsAndCenters && fieldProvider) {
      const features = fieldProvider.getSynopticFeatures
        ? fieldProvider.getSynopticFeatures(offsetHours)
        : null;
      if (features) {
        if (Array.isArray(features.fronts) && features.fronts.length > 0) {
          this._renderFronts(pinCtx, projection, cam, fieldProvider, offsetHours, features.fronts);
        }
        if (Array.isArray(features.centers) && features.centers.length > 0) {
          this._renderCenters(pinCtx, projection, cam, features.centers);
        }
      }
    }

    // Match probe against known city station (if close) so it gets priority & isn't duplicated
    const hasProbe =
      Boolean(opts.probe) &&
      Number.isFinite(opts.probe.lon) &&
      Number.isFinite(opts.probe.lat);
    let probedCityIdx = -1;
    if (hasProbe) {
      probedCityIdx = this._findClosestCityIndex(opts.probe.lon, opts.probe.lat, 0.35);
    }

    // Collect visible primary pin heads first so no primary city pill ever covers a sibling primary pin
    this._collectPrimaryPinHeads(projection, cam, opts.showCities, probedCityIdx);

    // 7a. Selected probe city pin (priority 1, never culled by collision avoidance)
    if (hasProbe && probedCityIdx >= 0 && opts.showCities) {
      this._renderSingleCityPin(
        pinCtx,
        projection,
        cam,
        fieldProvider,
        offsetHours,
        probedCityIdx,
        opts.pinMetric,
        true
      );
    }

    // 7b. Primary City Pins
    if (opts.showCities) {
      this._renderCityPins(
        pinCtx,
        projection,
        cam,
        fieldProvider,
        offsetHours,
        opts.pinMetric,
        true,
        probedCityIdx
      );
    }

    // 7c. Custom Probe Pin (before isobar labels & secondary pins so active probe is never occluded)
    if (hasProbe && (probedCityIdx < 0 || !opts.showCities)) {
      this._renderCustomProbePin(
        pinCtx,
        projection,
        cam,
        fieldProvider,
        offsetHours,
        opts.probe,
        opts.pinMetric
      );
    }

    // 7d. Isobar Numeric Labels (after primary pins & probe so station pills take precedence)
    if (opts.showIsobars && this._isoLabelCount > 0) {
      this._renderIsobarLabels(pinCtx);
    }

    // 7e. Secondary City Pins
    if (opts.showCities) {
      this._renderCityPins(
        pinCtx,
        projection,
        cam,
        fieldProvider,
        offsetHours,
        opts.pinMetric,
        false,
        probedCityIdx
      );
    }

    pinCtx.restore();
    pinCtx.restore();
  }

  /**
   * Release pre-allocated typed array buffers and offscreen canvases.
   */
  destroy() {
    this._ringX = new Float32Array(0);
    this._ringY = new Float32Array(0);
    this._ringZ = new Float32Array(0);
    this._chainPtsX = new Float32Array(0);
    this._chainPtsY = new Float32Array(0);
    this._mslpGrid = new Float32Array(0);
    this._gridX = new Float32Array(0);
    this._gridY = new Float32Array(0);
    this._gridVis = new Uint8Array(0);
    this._levelSegCoords = [];
    this._frontLon = new Float32Array(0);
    this._frontLat = new Float32Array(0);
    this._frontPx = new Float32Array(0);
    this._frontPy = new Float32Array(0);
    this._frontVis = new Uint8Array(0);
    this._frontBreak = new Uint8Array(0);

    this._cacheLon = new Float32Array(0);
    this._cacheLat = new Float32Array(0);
    this._cacheVis = new Uint8Array(0);
    this._cacheSinLat = new Float32Array(0);
    this._cacheCosLat = new Float32Array(0);
    this._cacheSinLon = new Float32Array(0);
    this._cacheCosLon = new Float32Array(0);
    this._cacheCityGlow = new Float32Array(0);
    this._fgLon = new Float32Array(0);
    this._fgLat = new Float32Array(0);
    this._fgVis = new Uint8Array(0);
    this._fgSinLat = new Float32Array(0);
    this._fgCosLat = new Float32Array(0);
    this._fgSinLon = new Float32Array(0);
    this._fgCosLon = new Float32Array(0);
    this._radarVis = new Uint8Array(0);
    this._radarNormX = new Float32Array(0);
    this._radarNormY = new Float32Array(0);
    this._radarFeather = new Float32Array(0);
    this._terrainImgData = null;
    this._fgImgData = null;
    this._radarImgData = null;

    if (this._landCanvas) { this._landCanvas.width = 0; this._landCanvas.height = 0; }
    if (this._terrainOffCanvas) { this._terrainOffCanvas.width = 0; this._terrainOffCanvas.height = 0; }
    if (this._fgOffCanvas) { this._fgOffCanvas.width = 0; this._fgOffCanvas.height = 0; }
    if (this._radarOffCanvas) { this._radarOffCanvas.width = 0; this._radarOffCanvas.height = 0; }

    this.ctx = null;
    this.canvas = null;
    this.pinsCtx = null;
    this.pinsCanvas = null;
  }

  _clipViewport(ctx, cam, isOrtho) {
    if (isOrtho) {
      ctx.beginPath();
      ctx.arc(cam.cx, cam.cy, cam.radius, 0, TWO_PI);
      ctx.clip();
    } else {
      const eq = this._eqBounds;
      ctx.beginPath();
      ctx.rect(eq.minX, eq.minY, Math.max(1, eq.maxX - eq.minX), Math.max(1, eq.maxY - eq.minY));
      ctx.clip();
    }
  }

  _rebuildProjectionCache(projection, cam) {
    const w = cam.width || this.width || 1;
    const h = cam.height || this.height || 1;
    const area = w * h;
    const step = area <= 900_000 ? 3 : 4;
    const gw = Math.max(2, Math.ceil(w / step));
    const gh = Math.max(2, Math.ceil(h / step));
    const total = gw * gh;

    this._step = step;
    if (this._gridW !== gw || this._gridH !== gh) {
      this._gridW = gw;
      this._gridH = gh;
      if (this._terrainOffCanvas && this._terrainOffCtx) {
        this._terrainOffCanvas.width = gw;
        this._terrainOffCanvas.height = gh;
        this._terrainImgData = this._terrainOffCtx.createImageData(gw, gh);
      }
    }

    const fgStep = area <= 900_000 ? 6 : 7;
    const fgW = Math.max(2, Math.ceil(w / fgStep));
    const fgH = Math.max(2, Math.ceil(h / fgStep));
    const fgTotal = fgW * fgH;

    this._fgStep = fgStep;
    if (this._fgGridW !== fgW || this._fgGridH !== fgH) {
      this._fgGridW = fgW;
      this._fgGridH = fgH;
      if (this._fgOffCanvas && this._fgOffCtx) {
        this._fgOffCanvas.width = fgW;
        this._fgOffCanvas.height = fgH;
        this._fgImgData = this._fgOffCtx.createImageData(fgW, fgH);
      }
    }

    const radarStep = area <= 1_400_000 ? 2 : 3;
    const radarW = Math.max(2, Math.ceil(w / radarStep));
    const radarH = Math.max(2, Math.ceil(h / radarStep));
    const radarTotal = radarW * radarH;

    this._radarStep = radarStep;
    if (this._radarGridW !== radarW || this._radarGridH !== radarH) {
      this._radarGridW = radarW;
      this._radarGridH = radarH;
      if (this._radarOffCanvas && this._radarOffCtx) {
        this._radarOffCanvas.width = radarW;
        this._radarOffCanvas.height = radarH;
        this._radarImgData = this._radarOffCtx.createImageData(radarW, radarH);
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
      this._cacheCityGlow = new Float32Array(total);
    }

    if (this._fgLon.length !== fgTotal) {
      this._fgLon = new Float32Array(fgTotal);
      this._fgLat = new Float32Array(fgTotal);
      this._fgVis = new Uint8Array(fgTotal);
      this._fgSinLat = new Float32Array(fgTotal);
      this._fgCosLat = new Float32Array(fgTotal);
      this._fgSinLon = new Float32Array(fgTotal);
      this._fgCosLon = new Float32Array(fgTotal);
    }

    if (this._radarVis.length !== radarTotal) {
      this._radarVis = new Uint8Array(radarTotal);
      this._radarNormX = new Float32Array(radarTotal);
      this._radarNormY = new Float32Array(radarTotal);
      this._radarFeather = new Float32Array(radarTotal);
    }

    const lonArr = this._cacheLon;
    const latArr = this._cacheLat;
    const visArr = this._cacheVis;
    const sinLatArr = this._cacheSinLat;
    const cosLatArr = this._cacheCosLat;
    const sinLonArr = this._cacheSinLon;
    const cosLonArr = this._cacheCosLon;
    const glowArr = this._cacheCityGlow;
    const tmp = this._invOut;

    const isOrtho = cam.mode === 'orthographic';
    const cx = cam.cx;
    const cy = cam.cy;
    const radius = cam.radius;
    const edgeMaxSq = (radius + step * 1.75) * (radius + step * 1.75);

    const glowSigma = clamp(0.92 / Math.sqrt(cam.scaleFactor || 1), 0.42, 1.5);
    const invSigmaSq = 1 / (glowSigma * glowSigma);
    const maxGlowLatDelta = glowSigma * 2.4;
    const hubs = this._glowHubs;
    const hubCount = hubs.length;

    let idx = 0;
    for (let gy = 0; gy < gh; gy++) {
      const py = (gy + 0.5) * step;
      const dy = py - cy;
      for (let gx = 0; gx < gw; gx++) {
        const px = (gx + 0.5) * step;
        const res = projection.invert(px, py, tmp) || tmp;

        let lon = 0;
        let lat = 0;
        let vis = 0;

        if (res.visible) {
          lon = res.lon;
          lat = res.lat;
          vis = 1;
        } else if (isOrtho && radius > 0) {
          const dx = px - cx;
          const distSq = dx * dx + dy * dy;
          if (distSq <= edgeMaxSq && distSq > 1e-6) {
            const dist = Math.sqrt(distSq);
            const scale = (radius * 0.996) / dist;
            const rimRes = projection.invert(cx + dx * scale, cy + dy * scale, tmp) || tmp;
            if (rimRes.visible) {
              lon = rimRes.lon;
              lat = rimRes.lat;
              vis = 2;
            }
          }
        }

        visArr[idx] = vis;
        if (vis !== 0) {
          lonArr[idx] = lon;
          latArr[idx] = lat;
          const latR = lat * DEG2RAD;
          const lonR = lon * DEG2RAD;
          const cosLat = Math.cos(latR);
          sinLatArr[idx] = Math.sin(latR);
          cosLatArr[idx] = cosLat;
          sinLonArr[idx] = Math.sin(lonR);
          cosLonArr[idx] = Math.cos(lonR);

          let glow = 0;
          for (let hIdx = 0; hIdx < hubCount; hIdx++) {
            const hub = hubs[hIdx];
            const dLat = lat - hub[1];
            if (dLat > maxGlowLatDelta || dLat < -maxGlowLatDelta) continue;
            const dLon = wrapDeltaLon(lon - hub[0]) * cosLat;
            const r2 = (dLon * dLon + dLat * dLat) * invSigmaSq;
            if (r2 < 5.2) {
              const gVal = hub[2] * Math.exp(-r2);
              if (gVal > glow) glow = gVal;
            }
          }
          glowArr[idx] = glow;
        } else {
          glowArr[idx] = 0;
        }
        idx++;
      }
    }

    // Build coarser foreground atmospheric projection cache (clouds / precip / temp)
    const fgLonArr = this._fgLon;
    const fgLatArr = this._fgLat;
    const fgVisArr = this._fgVis;
    const fgSinLatArr = this._fgSinLat;
    const fgCosLatArr = this._fgCosLat;
    const fgSinLonArr = this._fgSinLon;
    const fgCosLonArr = this._fgCosLon;
    const fgEdgeMaxSq = (radius + fgStep * 1.75) * (radius + fgStep * 1.75);

    let fgIdx = 0;
    for (let gy = 0; gy < fgH; gy++) {
      const py = (gy + 0.5) * fgStep;
      const dy = py - cy;
      for (let gx = 0; gx < fgW; gx++) {
        const px = (gx + 0.5) * fgStep;
        const res = projection.invert(px, py, tmp) || tmp;

        let lon = 0;
        let lat = 0;
        let vis = 0;

        if (res.visible) {
          lon = res.lon;
          lat = res.lat;
          vis = 1;
        } else if (isOrtho && radius > 0) {
          const dx = px - cx;
          const distSq = dx * dx + dy * dy;
          if (distSq <= fgEdgeMaxSq && distSq > 1e-6) {
            const dist = Math.sqrt(distSq);
            const scale = (radius * 0.996) / dist;
            const rimRes = projection.invert(cx + dx * scale, cy + dy * scale, tmp) || tmp;
            if (rimRes.visible) {
              lon = rimRes.lon;
              lat = rimRes.lat;
              vis = 2;
            }
          }
        }

        fgVisArr[fgIdx] = vis;
        if (vis !== 0) {
          fgLonArr[fgIdx] = lon;
          fgLatArr[fgIdx] = lat;
          const latR = lat * DEG2RAD;
          const lonR = lon * DEG2RAD;
          fgSinLatArr[fgIdx] = Math.sin(latR);
          fgCosLatArr[fgIdx] = Math.cos(latR);
          fgSinLonArr[fgIdx] = Math.sin(lonR);
          fgCosLonArr[fgIdx] = Math.cos(lonR);
        }
        fgIdx++;
      }
    }

    // Build fine Web-Mercator lookup cache for JMA High-Resolution Nowcast radar warping
    const rVis = this._radarVis;
    const rNormX = this._radarNormX;
    const rNormY = this._radarNormY;
    const rFeather = this._radarFeather;
    let rIdx = 0;
    for (let gy = 0; gy < radarH; gy++) {
      const py = (gy + 0.5) * radarStep;
      for (let gx = 0; gx < radarW; gx++) {
        const px = (gx + 0.5) * radarStep;
        const res = projection.invert(px, py, tmp) || tmp;
        if (
          res.visible &&
          res.lon >= NOWCAST_LON_MIN &&
          res.lon <= NOWCAST_LON_MAX &&
          res.lat >= NOWCAST_LAT_MIN &&
          res.lat <= NOWCAST_LAT_MAX
        ) {
          rVis[rIdx] = 1;
          rNormX[rIdx] = (res.lon + 180) / 360;
          const latRad = clamp(res.lat, -85, 85) * DEG2RAD;
          rNormY[rIdx] =
            (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) * 0.5;
          rFeather[rIdx] =
            smoothstep(NOWCAST_LON_MIN, NOWCAST_LON_MIN + 1.5, res.lon) *
            smoothstep(NOWCAST_LON_MAX, NOWCAST_LON_MAX - 1.5, res.lon) *
            smoothstep(NOWCAST_LAT_MIN, NOWCAST_LAT_MIN + 1.5, res.lat) *
            smoothstep(NOWCAST_LAT_MAX, NOWCAST_LAT_MAX - 1.5, res.lat);
        } else {
          rVis[rIdx] = 0;
        }
        rIdx++;
      }
    }

    this._cachedCamKey = makeCameraKey(cam);
  }

  _computeEquirectBounds(projection, cam, w, h) {
    const out = this._projOut;
    projection.project(cam.lon - 90, 0, out);
    const xL = out.x;
    projection.project(cam.lon + 90, 0, out);
    const wrapW = Math.max(1, Math.abs(out.x - xL) * 2);
    const halfWrap = wrapW * 0.5;

    projection.project(cam.lon, 90, out);
    const topY = out.y;
    projection.project(cam.lon, -90, out);
    const bottomY = out.y;

    this._eqBounds.wrapW = wrapW;
    this._eqBounds.minX = Math.max(0, cam.cx - halfWrap);
    this._eqBounds.maxX = Math.min(w, cam.cx + halfWrap);
    this._eqBounds.minY = Math.max(0, topY);
    this._eqBounds.maxY = Math.min(h, bottomY);
    this._eqBounds.bottomY = bottomY;
  }

  /**
   * Draw 15° graticule gridlines (30°/equator stronger, 15° faint).
   */
  _renderGraticule(ctx, projection, cam) {
    const isOrtho = cam.mode === 'orthographic';
    const wrapW = isOrtho ? cam.radius * 2 : this._eqBounds.wrapW;
    const jumpSq = isOrtho
      ? (cam.radius * 0.45) * (cam.radius * 0.45)
      : (wrapW * 0.42) * (wrapW * 0.42);
    const out = this._projOut;
    const out2 = this._projOut2;

    for (let pass = 0; pass < 2; pass++) {
      ctx.beginPath();

      for (let lat = -75; lat <= 75; lat += 15) {
        const isMajor = (lat % 30) === 0;
        if ((pass === 1) !== isMajor) continue;

        let prevVis = false;
        let prevX = 0;
        let prevY = 0;
        let prevLon = -180;

        for (let lon = -180; lon <= 180; lon += 4) {
          projection.project(lon, lat, out);
          const vis = Boolean(out.visible);
          if (lon > -180) {
            if (prevVis && vis) {
              const dx = out.x - prevX;
              const dy = out.y - prevY;
              if (dx * dx + dy * dy <= jumpSq) {
                ctx.lineTo(out.x, out.y);
              } else if (!isOrtho) {
                const unwrapX = out.x > prevX ? out.x - wrapW : out.x + wrapW;
                ctx.lineTo(unwrapX, out.y);
                const prevWrapX = prevX > out.x ? prevX - wrapW : prevX + wrapW;
                ctx.moveTo(prevWrapX, prevY);
                ctx.lineTo(out.x, out.y);
              } else {
                ctx.moveTo(out.x, out.y);
              }
            } else if (isOrtho && prevVis !== vis) {
              this._findHorizonPoint(projection, prevLon, lat, lon, lat, prevVis, out2);
              if (prevVis) {
                ctx.lineTo(out2.x, out2.y);
              } else {
                ctx.moveTo(out2.x, out2.y);
                ctx.lineTo(out.x, out.y);
              }
            } else if (vis) {
              ctx.moveTo(out.x, out.y);
            }
          } else if (vis) {
            ctx.moveTo(out.x, out.y);
          }

          prevVis = vis;
          prevX = out.x;
          prevY = out.y;
          prevLon = lon;
        }
      }

      for (let lon = -180; lon < 180; lon += 15) {
        const isMajor = (lon % 30) === 0;
        if ((pass === 1) !== isMajor) continue;

        let prevVis = false;
        let prevX = 0;
        let prevY = 0;
        let prevLat = -84;

        for (let lat = -84; lat <= 84; lat += 4) {
          projection.project(lon, lat, out);
          const vis = Boolean(out.visible);
          if (lat > -84) {
            if (prevVis && vis) {
              const dx = out.x - prevX;
              const dy = out.y - prevY;
              if (dx * dx + dy * dy <= jumpSq) {
                ctx.lineTo(out.x, out.y);
              } else {
                ctx.moveTo(out.x, out.y);
              }
            } else if (isOrtho && prevVis !== vis) {
              this._findHorizonPoint(projection, lon, prevLat, lon, lat, prevVis, out2);
              if (prevVis) {
                ctx.lineTo(out2.x, out2.y);
              } else {
                ctx.moveTo(out2.x, out2.y);
                ctx.lineTo(out.x, out.y);
              }
            } else if (vis) {
              ctx.moveTo(out.x, out.y);
            }
          } else if (vis) {
            ctx.moveTo(out.x, out.y);
          }

          prevVis = vis;
          prevX = out.x;
          prevY = out.y;
          prevLat = lat;
        }
      }

      ctx.strokeStyle = pass === 1 ? 'rgba(182, 212, 246, 0.22)' : 'rgba(148, 178, 218, 0.11)';
      ctx.lineWidth = pass === 1 ? 0.85 : 0.6;
      ctx.stroke();
    }
  }

  /**
   * Binary-search exact horizon crossing point along a geographic segment.
   */
  _findHorizonPoint(projection, lonA, latA, lonB, latB, aVisible, out) {
    let lo = 0;
    let hi = 1;
    const dLon = wrapDeltaLon(lonB - lonA);
    const dLat = latB - latA;
    for (let iter = 0; iter < 6; iter++) {
      const mid = (lo + hi) * 0.5;
      projection.project(lonA + dLon * mid, latA + dLat * mid, out);
      if (Boolean(out.visible) === aVisible) lo = mid;
      else hi = mid;
    }
    const t = aVisible ? lo : hi;
    projection.project(lonA + dLon * t, latA + dLat * t, out);
  }

  /**
   * Render solar-illuminated (or translucent heatmap-mode) landmass polygons and crisp coastlines.
   */
  _renderLandAndCoastlines(ctx, projection, cam, overlayMode, sun) {
    const isOrtho = cam.mode === 'orthographic';
    const isTranslucentHeatmap = overlayMode === 'wind' || overlayMode === 'mslp';

    if (isTranslucentHeatmap || !this._landCtx || !this._terrainImgData || !this._terrainOffCtx) {
      // Translucent dark tint so wind/mslp heatmap shines through cleanly
      ctx.beginPath();
      if (isOrtho) {
        this._traceLandOrtho(ctx, cam);
      } else {
        this._traceLandEquirect(ctx, projection);
      }
      ctx.fillStyle = isTranslucentHeatmap ? 'rgba(15, 23, 38, 0.34)' : 'rgba(22, 36, 56, 0.82)';
      ctx.fill();
    } else {
      // Day/Night solar-illuminated landmass terrain masked onto closed land polygons via source-atop
      const landCtx = this._landCtx;
      const w = cam.width || this.width;
      const h = cam.height || this.height;

      landCtx.save();
      landCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      landCtx.globalCompositeOperation = 'source-over';
      landCtx.clearRect(0, 0, w, h);

      landCtx.beginPath();
      this._clipViewport(landCtx, cam, isOrtho);

      landCtx.beginPath();
      if (isOrtho) {
        this._traceLandOrtho(landCtx, cam);
      } else {
        this._traceLandEquirect(landCtx, projection);
      }
      landCtx.fillStyle = '#1b2b3e';
      landCtx.fill();

      // Rasterize solar-illuminated terrain + subtle night urban lights
      this._rasterizeSolarTerrain(sun);
      this._terrainOffCtx.putImageData(this._terrainImgData, 0, 0);

      landCtx.globalCompositeOperation = 'source-atop';
      landCtx.imageSmoothingEnabled = true;
      landCtx.imageSmoothingQuality = 'medium';
      landCtx.drawImage(
        this._terrainOffCanvas,
        0,
        0,
        this._gridW * this._step,
        this._gridH * this._step
      );
      landCtx.globalCompositeOperation = 'source-over';
      landCtx.restore();

      ctx.drawImage(this._landCanvas, 0, 0, w, h);
    }

    // Crisp coastline strokes above land fill
    ctx.beginPath();
    if (isOrtho) {
      this._strokeCoastlinesOrtho(ctx, cam);
    } else {
      this._strokeCoastlinesEquirect(ctx, projection);
    }
    ctx.strokeStyle = 'rgba(218, 234, 255, 0.65)';
    ctx.lineWidth = 1.0;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  _rasterizeSolarTerrain(sun) {
    const data = this._terrainImgData.data;
    const visArr = this._cacheVis;
    const sinLatArr = this._cacheSinLat;
    const cosLatArr = this._cacheCosLat;
    const sinLonArr = this._cacheSinLon;
    const cosLonArr = this._cacheCosLon;
    const glowArr = this._cacheCityGlow;
    const total = visArr.length;

    const sinDec = sun.sinDec;
    const cosDec = sun.cosDec;
    const cosSunLon = Math.cos(sun.lonRad);
    const sinSunLon = Math.sin(sun.lonRad);

    for (let i = 0; i < total; i++) {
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
      const tOff = bin << 2;

      let r = TERRAIN_LUT[tOff];
      let g = TERRAIN_LUT[tOff + 1];
      let b = TERRAIN_LUT[tOff + 2];

      const glow = glowArr[i];
      if (glow > 0.02) {
        const nightW = NIGHT_GLOW_LUT[bin];
        if (nightW > 0.02) {
          const strength = glow * nightW;
          r += (strength * 120) | 0;
          g += (strength * 88) | 0;
          b += (strength * 34) | 0;
        }
      }

      data[p] = r > 255 ? 255 : r;
      data[p + 1] = g > 255 ? 255 : g;
      data[p + 2] = b > 255 ? 255 : b;
      data[p + 3] = 255;
    }

    if (typeof getSolarElevationSin === 'function' && total === 0) {
      getSolarElevationSin(0, 0, sun);
    }
  }

  /**
   * Render smooth foreground clouds, precipitation (rain/snow), or translucent thermal wash
   * ABOVE day/night land & coastlines and UNDERNEATH `#wind-canvas` streamlines.
   */
  _renderForegroundAtmos(
    ctx,
    fieldProvider,
    offsetHours,
    level,
    overlayMode,
    sun,
    suppressRadarDomain = false
  ) {
    if (!this._fgImgData || !this._fgOffCtx || !this._fgOffCanvas) return;

    const data = this._fgImgData.data;
    const lonArr = this._fgLon;
    const latArr = this._fgLat;
    const visArr = this._fgVis;
    const sinLatArr = this._fgSinLat;
    const cosLatArr = this._fgCosLat;
    const sinLonArr = this._fgSinLon;
    const cosLonArr = this._fgCosLon;
    const total = visArr.length;
    const sample = this._sampleOut;

    const sinDec = sun.sinDec;
    const cosDec = sun.cosDec;
    const cosSunLon = Math.cos(sun.lonRad);
    const sinSunLon = Math.sin(sun.lonRad);

    const isCloudPrecip = overlayMode === 'cloud_precip';
    const isTempMode = overlayMode === 'temp';
    const levelTempOffset = getLevelSurfaceTempOffset(level);
    const rainScale = 511 / (22.0 - 0.15);
    const snowScale = 511 / (8.0 - 0.15);
    const tempScale = 511 / (38 - -25);

    for (let i = 0; i < total; i++) {
      const p = i << 2;
      if (visArr[i] === 0) {
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
        data[p + 3] = 0;
        continue;
      }

      fieldProvider.sampleFast(lonArr[i], latArr[i], offsetHours, level, sample);

      let elevSin =
        sinLatArr[i] * sinDec +
        cosLatArr[i] * cosDec * (cosLonArr[i] * cosSunLon + sinLonArr[i] * sinSunLon);
      if (elevSin < -1) elevSin = -1;
      else if (elevSin > 1) elevSin = 1;
      let sBin = ((elevSin + 1) * 255.5 + 0.5) | 0;
      if (sBin < 0) sBin = 0;
      else if (sBin > 511) sBin = 511;
      const dayT = DAY_FACTOR_LUT[sBin];

      if (isTempMode) {
        const tVal = Number.isFinite(sample.temp) ? sample.temp : 15;
        let tBin = ((tVal - -25) * tempScale + 0.5) | 0;
        if (tBin < 0) tBin = 0;
        else if (tBin > 511) tBin = 511;
        const tOff = tBin << 2;

        let outR = TEMP_WASH_LUT[tOff];
        let outG = TEMP_WASH_LUT[tOff + 1];
        let outB = TEMP_WASH_LUT[tOff + 2];
        let outA = TEMP_WASH_LUT[tOff + 3] / 255;

        const cloud = Number.isFinite(sample.cloudCover) ? sample.cloudCover : 0;
        if (cloud > 35) {
          const wFrac = (cloud - 35) / 65;
          const wA = (wFrac > 1 ? 1 : wFrac) * 0.14;
          const wR = 152 + 92 * dayT;
          const wG = 174 + 75 * dayT;
          const wB = 202 + 53 * dayT;
          const combA = wA + outA * (1 - wA);
          if (combA > 1e-4) {
            outR = (wR * wA + outR * outA * (1 - wA)) / combA;
            outG = (wG * wA + outG * outA * (1 - wA)) / combA;
            outB = (wB * wA + outB * outA * (1 - wA)) / combA;
            outA = combA;
          }
        }

        data[p] = (outR + 0.5) | 0;
        data[p + 1] = (outG + 0.5) | 0;
        data[p + 2] = (outB + 0.5) | 0;
        data[p + 3] = (outA * 255 + 0.5) | 0;
        continue;
      }

      // Cloud veil (only in cloud_precip) + Rain / Snow precipitation bands
      let outR = 0;
      let outG = 0;
      let outB = 0;
      let outA = 0;

      if (isCloudPrecip) {
        const cloud = Number.isFinite(sample.cloudCover) ? sample.cloudCover : 0;
        if (cloud > 9) {
          const cNorm = cloud >= 100 ? 1 : (cloud - 9) / 91;
          const cSmooth = cNorm * cNorm * (3 - 2 * cNorm);
          // Up to 0.60 in sunlit day, 0.46 at night so coastlines & terminator stay crisp
          outA = cSmooth * (0.46 + 0.14 * dayT);
          outR = 130 + 114 * dayT;
          outG = 155 + 94 * dayT;
          outB = 190 + 65 * dayT;
        }
      }

      const precip = Number.isFinite(sample.precip) ? sample.precip : 0;
      const inRadarDomain =
        suppressRadarDomain &&
        lonArr[i] >= NOWCAST_LON_MIN &&
        lonArr[i] <= NOWCAST_LON_MAX &&
        latArr[i] >= NOWCAST_LAT_MIN &&
        latArr[i] <= NOWCAST_LAT_MAX;
      if (precip > 0.15 && !inRadarDomain) {
        const surfTemp = (Number.isFinite(sample.temp) ? sample.temp : 15) + levelTempOffset;
        let pR, pG, pB, pA;

        if (surfTemp <= 1.5) {
          let pBin = ((precip - 0.15) * snowScale + 0.5) | 0;
          if (pBin < 0) pBin = 0;
          else if (pBin > 511) pBin = 511;
          const pOff = pBin << 2;
          pR = SNOW_LUT[pOff];
          pG = SNOW_LUT[pOff + 1];
          pB = SNOW_LUT[pOff + 2];
          pA = SNOW_LUT[pOff + 3] / 255;
        } else {
          let pBin = ((precip - 0.15) * rainScale + 0.5) | 0;
          if (pBin < 0) pBin = 0;
          else if (pBin > 511) pBin = 511;
          const pOff = pBin << 2;
          pR = RAIN_LUT[pOff];
          pG = RAIN_LUT[pOff + 1];
          pB = RAIN_LUT[pOff + 2];
          pA = RAIN_LUT[pOff + 3] / 255;
        }

        if (outA > 0.005) {
          const combA = pA + outA * (1 - pA);
          outR = (pR * pA + outR * outA * (1 - pA)) / combA;
          outG = (pG * pA + outG * outA * (1 - pA)) / combA;
          outB = (pB * pA + outB * outA * (1 - pA)) / combA;
          outA = combA;
        } else {
          outR = pR;
          outG = pG;
          outB = pB;
          outA = pA;
        }
      }

      if (outA <= 0.003) {
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
        data[p + 3] = 0;
      } else {
        data[p] = (outR + 0.5) | 0;
        data[p + 1] = (outG + 0.5) | 0;
        data[p + 2] = (outB + 0.5) | 0;
        data[p + 3] = (outA * 255 + 0.5) | 0;
      }
    }

    this._fgOffCtx.putImageData(this._fgImgData, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(
      this._fgOffCanvas,
      0,
      0,
      this._fgGridW * this._fgStep,
      this._fgGridH * this._fgStep
    );
  }

  /**
   * Warp JMA Web-Mercator radar atlas pixels onto the 3D orthographic/equirectangular globe.
   */
  _renderNowcastRadar(ctx, atlas) {
    if (!atlas || !atlas.pixels || !this._radarImgData || !this._radarOffCtx || !this._radarOffCanvas) {
      return;
    }

    const data = this._radarImgData.data;
    const rVis = this._radarVis;
    const rNormX = this._radarNormX;
    const rNormY = this._radarNormY;
    const rFeather = this._radarFeather;
    const total = rVis.length;

    const pixels = atlas.pixels;
    const aw = atlas.width;
    const ah = atlas.height;
    const zScale = 256 * (1 << atlas.z);
    const xOffset = atlas.xMin * 256;
    const yOffset = atlas.yMin * 256;

    for (let i = 0; i < total; i++) {
      const p = i << 2;
      if (rVis[i] === 0) {
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
        data[p + 3] = 0;
        continue;
      }

      const tx = (rNormX[i] * zScale - xOffset) | 0;
      const ty = (rNormY[i] * zScale - yOffset) | 0;
      if (tx < 0 || tx >= aw || ty < 0 || ty >= ah) {
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
        data[p + 3] = 0;
        continue;
      }

      const sIdx = (ty * aw + tx) << 2;
      const a = pixels[sIdx + 3];
      if (a < 16) {
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
        data[p + 3] = 0;
        continue;
      }

      data[p] = pixels[sIdx];
      data[p + 1] = pixels[sIdx + 1];
      data[p + 2] = pixels[sIdx + 2];
      data[p + 3] = (a * rFeather[i] * 0.92 + 0.5) | 0;
    }

    this._radarOffCtx.putImageData(this._radarImgData, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      this._radarOffCanvas,
      0,
      0,
      this._radarGridW * this._radarStep,
      this._radarGridH * this._radarStep
    );
  }

  /**
   * Trace closed 3D-rotated orthographic landmass polygons (with exact horizon stitching).
   */
  _traceLandOrtho(ctx, cam) {
    const lon0 = cam.lon * DEG2RAD;
    const lat0 = cam.lat * DEG2RAD;
    const sinLon0 = Math.sin(lon0);
    const cosLon0 = Math.cos(lon0);
    const sinLat0 = Math.sin(lat0);
    const cosLat0 = Math.cos(lat0);

    const eEx = -sinLon0;
    const eEy = cosLon0;
    const eNx = -sinLat0 * cosLon0;
    const eNy = -sinLat0 * sinLon0;
    const eNz = cosLat0;
    const eFx = cosLat0 * cosLon0;
    const eFy = cosLat0 * sinLon0;
    const eFz = sinLat0;

    const cx = cam.cx;
    const cy = cam.cy;
    const radius = cam.radius;
    const rings = this._coastlines;

    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (!ring.isClosed) continue;

      const centerDot = ring.cx * eFx + ring.cy * eFy + ring.cz * eFz;
      if (centerDot < -ring.sinCap - 0.03) continue;

      const n = ring.n;
      const rx = this._ringX;
      const ry = this._ringY;
      const rz = this._ringZ;
      const ex = ring.ex;
      const ey = ring.ey;
      const ez = ring.ez;

      let visCount = 0;
      let firstBackIdx = -1;
      for (let i = 0; i < n; i++) {
        const vx = ex[i];
        const vy = ey[i];
        const vz = ez[i];
        let z = vx * eFx + vy * eFy + vz * eFz;
        if (Math.abs(z) < 1e-6) z = 1e-6;
        rx[i] = vx * eEx + vy * eEy;
        ry[i] = vx * eNx + vy * eNy + vz * eNz;
        rz[i] = z;
        if (z > 0) {
          visCount++;
        } else if (firstBackIdx < 0) {
          firstBackIdx = i;
        }
      }

      if (visCount === 0) continue;

      if (visCount === n) {
        ctx.moveTo(cx + radius * rx[0], cy - radius * ry[0]);
        for (let i = 1; i < n; i++) {
          ctx.lineTo(cx + radius * rx[i], cy - radius * ry[i]);
        }
        ctx.closePath();
        continue;
      }

      this._appendHorizonClippedPolygon(ctx, cx, cy, radius, n, rx, ry, rz, firstBackIdx);
    }
  }

  /**
   * Stroke orthographic coastlines clipped to the front hemisphere.
   */
  _strokeCoastlinesOrtho(ctx, cam) {
    const lon0 = cam.lon * DEG2RAD;
    const lat0 = cam.lat * DEG2RAD;
    const sinLon0 = Math.sin(lon0);
    const cosLon0 = Math.cos(lon0);
    const sinLat0 = Math.sin(lat0);
    const cosLat0 = Math.cos(lat0);

    const eEx = -sinLon0;
    const eEy = cosLon0;
    const eNx = -sinLat0 * cosLon0;
    const eNy = -sinLat0 * sinLon0;
    const eNz = cosLat0;
    const eFx = cosLat0 * cosLon0;
    const eFy = cosLat0 * sinLon0;
    const eFz = sinLat0;

    const cx = cam.cx;
    const cy = cam.cy;
    const radius = cam.radius;
    const rings = this._coastlines;

    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      const centerDot = ring.cx * eFx + ring.cy * eFy + ring.cz * eFz;
      if (centerDot < -ring.sinCap - 0.03) continue;

      const n = ring.n;
      const rx = this._ringX;
      const ry = this._ringY;
      const rz = this._ringZ;
      const ex = ring.ex;
      const ey = ring.ey;
      const ez = ring.ez;

      let visCount = 0;
      for (let i = 0; i < n; i++) {
        const vx = ex[i];
        const vy = ey[i];
        const vz = ez[i];
        const z = vx * eFx + vy * eFy + vz * eFz;
        rx[i] = vx * eEx + vy * eEy;
        ry[i] = vx * eNx + vy * eNy + vz * eNz;
        rz[i] = z;
        if (z >= 0) visCount++;
      }
      if (visCount === 0) continue;

      const edgeCount = ring.isClosed ? n : n - 1;
      let penDown = false;

      for (let i = 0; i < edgeCount; i++) {
        const j = (i + 1) % n;
        const zA = rz[i];
        const zB = rz[j];
        const visA = zA >= 0;
        const visB = zB >= 0;

        if (visA && visB) {
          if (!penDown) {
            ctx.moveTo(cx + radius * rx[i], cy - radius * ry[i]);
            penDown = true;
          }
          ctx.lineTo(cx + radius * rx[j], cy - radius * ry[j]);
        } else if (visA && !visB) {
          const t = zA / (zA - zB);
          let hx = rx[i] + t * (rx[j] - rx[i]);
          let hy = ry[i] + t * (ry[j] - ry[i]);
          const hLen = Math.hypot(hx, hy) || 1;
          hx /= hLen;
          hy /= hLen;
          if (!penDown) {
            ctx.moveTo(cx + radius * rx[i], cy - radius * ry[i]);
          }
          ctx.lineTo(cx + radius * hx, cy - radius * hy);
          penDown = false;
        } else if (!visA && visB) {
          const t = -zA / (zB - zA);
          let hx = rx[i] + t * (rx[j] - rx[i]);
          let hy = ry[i] + t * (ry[j] - ry[i]);
          const hLen = Math.hypot(hx, hy) || 1;
          hx /= hLen;
          hy /= hLen;
          ctx.moveTo(cx + radius * hx, cy - radius * hy);
          ctx.lineTo(cx + radius * rx[j], cy - radius * ry[j]);
          penDown = true;
        } else {
          penDown = false;
        }
      }
    }
  }

  /**
   * Clip a CCW spherical polygon against Z > 0 and stitch boundary chains via CCW horizon arcs.
   */
  _appendHorizonClippedPolygon(ctx, cx, cy, radius, n, rx, ry, rz, firstBackIdx) {
    let ptCount = 0;
    let chainCount = 0;
    let inChain = false;
    let curStart = 0;
    let curInAngle = 0;

    for (let k = 0; k < n; k++) {
      const i = (firstBackIdx + k) % n;
      const j = (i + 1) % n;
      const zA = rz[i];
      const zB = rz[j];

      if (!inChain && zA < 0 && zB > 0) {
        const t = -zA / (zB - zA);
        let hx = rx[i] + t * (rx[j] - rx[i]);
        let hy = ry[i] + t * (ry[j] - ry[i]);
        const hLen = Math.hypot(hx, hy) || 1;
        hx /= hLen;
        hy /= hLen;

        curStart = ptCount;
        curInAngle = Math.atan2(hy, hx);
        if (curInAngle < 0) curInAngle += TWO_PI;

        this._ensureChainPointCapacity(ptCount + 2);
        this._chainPtsX[ptCount] = cx + radius * hx;
        this._chainPtsY[ptCount] = cy - radius * hy;
        ptCount++;
        this._chainPtsX[ptCount] = cx + radius * rx[j];
        this._chainPtsY[ptCount] = cy - radius * ry[j];
        ptCount++;
        inChain = true;
      } else if (inChain && zB > 0) {
        this._ensureChainPointCapacity(ptCount + 1);
        this._chainPtsX[ptCount] = cx + radius * rx[j];
        this._chainPtsY[ptCount] = cy - radius * ry[j];
        ptCount++;
      } else if (inChain && zB < 0) {
        const t = zA / (zA - zB);
        let hx = rx[i] + t * (rx[j] - rx[i]);
        let hy = ry[i] + t * (ry[j] - ry[i]);
        const hLen = Math.hypot(hx, hy) || 1;
        hx /= hLen;
        hy /= hLen;

        this._ensureChainPointCapacity(ptCount + 1);
        this._chainPtsX[ptCount] = cx + radius * hx;
        this._chainPtsY[ptCount] = cy - radius * hy;
        ptCount++;

        let outAngle = Math.atan2(hy, hx);
        if (outAngle < 0) outAngle += TWO_PI;

        while (chainCount >= this._chains.length) {
          this._chains.push({ start: 0, len: 0, inAngle: 0, outAngle: 0, used: false });
        }
        const ch = this._chains[chainCount];
        ch.start = curStart;
        ch.len = ptCount - curStart;
        ch.inAngle = curInAngle;
        ch.outAngle = outAngle;
        ch.used = false;
        chainCount++;
        inChain = false;
      }
    }

    if (chainCount === 0) return;

    const ptsX = this._chainPtsX;
    const ptsY = this._chainPtsY;

    if (chainCount === 1) {
      const ch = this._chains[0];
      ctx.moveTo(ptsX[ch.start], ptsY[ch.start]);
      for (let p = 1; p < ch.len; p++) {
        ctx.lineTo(ptsX[ch.start + p], ptsY[ch.start + p]);
      }
      ctx.arc(cx, cy, radius, -ch.outAngle, -ch.inAngle, true);
      ctx.closePath();
      return;
    }

    if (this._chainOrder.length < chainCount) {
      this._chainOrder = new Int32Array(chainCount * 2);
    }
    const order = this._chainOrder;
    for (let i = 0; i < chainCount; i++) order[i] = i;
    for (let i = 1; i < chainCount; i++) {
      const key = order[i];
      const keyAngle = this._chains[key].inAngle;
      let k = i - 1;
      while (k >= 0 && this._chains[order[k]].inAngle > keyAngle) {
        order[k + 1] = order[k];
        k--;
      }
      order[k + 1] = key;
    }

    for (let startIdx = 0; startIdx < chainCount; startIdx++) {
      const firstCh = this._chains[order[startIdx]];
      if (firstCh.used) continue;

      let curOrd = startIdx;
      let started = false;
      for (let guard = 0; guard < chainCount; guard++) {
        const ch = this._chains[order[curOrd]];
        if (ch.used) break;
        ch.used = true;

        if (!started) {
          ctx.moveTo(ptsX[ch.start], ptsY[ch.start]);
          started = true;
        } else {
          ctx.lineTo(ptsX[ch.start], ptsY[ch.start]);
        }
        for (let p = 1; p < ch.len; p++) {
          ctx.lineTo(ptsX[ch.start + p], ptsY[ch.start + p]);
        }

        let nextOrd = 0;
        for (let m = 0; m < chainCount; m++) {
          if (this._chains[order[m]].inAngle > ch.outAngle) {
            nextOrd = m;
            break;
          }
        }
        const nextCh = this._chains[order[nextOrd]];
        ctx.arc(cx, cy, radius, -ch.outAngle, -nextCh.inAngle, true);
        curOrd = nextOrd;
        if (curOrd === startIdx) break;
      }
      if (started) ctx.closePath();
    }
  }

  _ensureChainPointCapacity(needed) {
    if (needed <= this._chainPtsX.length) return;
    const nextCap = Math.max(needed, this._chainPtsX.length * 2);
    const nx = new Float32Array(nextCap);
    const ny = new Float32Array(nextCap);
    nx.set(this._chainPtsX);
    ny.set(this._chainPtsY);
    this._chainPtsX = nx;
    this._chainPtsY = ny;
  }

  /**
   * Trace closed landmass polygons in equirectangular projection with antimeridian wrapping.
   */
  _traceLandEquirect(ctx, projection) {
    const out = this._projOut;
    const rings = this._coastlines;
    const eq = this._eqBounds;
    const wrapW = eq.wrapW;
    const halfWrap = wrapW * 0.5;
    const bottomY = eq.bottomY;
    const clipMinX = eq.minX - 4;
    const clipMaxX = eq.maxX + 4;

    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (!ring.isClosed) continue;
      const n = ring.n;
      const rx = this._ringX;
      const ry = this._ringY;

      let minX = 1e9;
      let maxX = -1e9;

      for (let i = 0; i < n; i++) {
        projection.project(ring.lons[i], ring.lats[i], out);
        let x = out.x;
        if (i > 0) {
          while (x - rx[i - 1] > halfWrap) x -= wrapW;
          while (x - rx[i - 1] < -halfWrap) x += wrapW;
        }
        rx[i] = x;
        ry[i] = out.y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }

      if (ring.isAntarctica) {
        const dir = rx[n - 1] >= rx[0] ? 1 : -1;
        const wrapEndX = rx[0] + dir * wrapW;
        if (wrapEndX < minX) minX = wrapEndX;
        if (wrapEndX > maxX) maxX = wrapEndX;

        for (let shift = -wrapW; shift <= wrapW; shift += wrapW) {
          if (maxX + shift < clipMinX || minX + shift > clipMaxX) continue;
          ctx.moveTo(rx[0] + shift, ry[0]);
          for (let i = 1; i < n; i++) {
            ctx.lineTo(rx[i] + shift, ry[i]);
          }
          ctx.lineTo(wrapEndX + shift, ry[0]);
          ctx.lineTo(wrapEndX + shift, bottomY);
          ctx.lineTo(rx[0] + shift, bottomY);
          ctx.closePath();
        }
        continue;
      }

      for (let shift = -wrapW; shift <= wrapW; shift += wrapW) {
        if (maxX + shift < clipMinX || minX + shift > clipMaxX) continue;
        ctx.moveTo(rx[0] + shift, ry[0]);
        for (let i = 1; i < n; i++) {
          ctx.lineTo(rx[i] + shift, ry[i]);
        }
        ctx.closePath();
      }
    }
  }

  /**
   * Stroke coastlines in equirectangular projection with antimeridian wrapping.
   */
  _strokeCoastlinesEquirect(ctx, projection) {
    const out = this._projOut;
    const rings = this._coastlines;
    const eq = this._eqBounds;
    const wrapW = eq.wrapW;
    const halfWrap = wrapW * 0.5;
    const clipMinX = eq.minX - 4;
    const clipMaxX = eq.maxX + 4;

    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      const n = ring.n;
      const rx = this._ringX;
      const ry = this._ringY;

      let minX = 1e9;
      let maxX = -1e9;
      for (let i = 0; i < n; i++) {
        projection.project(ring.lons[i], ring.lats[i], out);
        let x = out.x;
        if (i > 0) {
          while (x - rx[i - 1] > halfWrap) x -= wrapW;
          while (x - rx[i - 1] < -halfWrap) x += wrapW;
        }
        rx[i] = x;
        ry[i] = out.y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }

      if (ring.isAntarctica) {
        const dir = rx[n - 1] >= rx[0] ? 1 : -1;
        const wrapEndX = rx[0] + dir * wrapW;
        if (wrapEndX < minX) minX = wrapEndX;
        if (wrapEndX > maxX) maxX = wrapEndX;
        for (let shift = -wrapW; shift <= wrapW; shift += wrapW) {
          if (maxX + shift < clipMinX || minX + shift > clipMaxX) continue;
          ctx.moveTo(rx[0] + shift, ry[0]);
          for (let i = 1; i < n; i++) {
            ctx.lineTo(rx[i] + shift, ry[i]);
          }
          ctx.lineTo(wrapEndX + shift, ry[0]);
        }
        continue;
      }

      for (let shift = -wrapW; shift <= wrapW; shift += wrapW) {
        if (maxX + shift < clipMinX || minX + shift > clipMaxX) continue;
        ctx.moveTo(rx[0] + shift, ry[0]);
        for (let i = 1; i < n; i++) {
          ctx.lineTo(rx[i] + shift, ry[i]);
        }
        if (ring.isClosed) {
          ctx.closePath();
        }
      }
    }
  }

  /**
   * Sample MSLP on a lat/lon grid, run Marching Squares for 4 hPa isobars, and render lines + labels.
   */
  _renderIsobars(ctx, projection, cam, fieldProvider, offsetHours, level) {
    const isOrtho = cam.mode === 'orthographic';
    const w = cam.width || this.width;
    const h = cam.height || this.height;

    let lonMin = -180;
    let lonMax = 180;
    let latMin = -80;
    let latMax = 80;
    let dLon = 2.0;
    let dLat = 2.0;

    if (isOrtho && cam.scaleFactor >= 1.25 && Math.abs(cam.lat) < 62) {
      const halfSpanLat = clamp(56 / cam.scaleFactor + 10, 14, 78);
      latMin = Math.max(-80, Math.floor(cam.lat - halfSpanLat));
      latMax = Math.min(80, Math.ceil(cam.lat + halfSpanLat));
      const cosMid = Math.max(0.35, Math.cos(cam.lat * DEG2RAD));
      const halfSpanLon = clamp((64 / cam.scaleFactor) / cosMid + 12, 18, 170);
      if (halfSpanLon < 165) {
        lonMin = Math.floor(cam.lon - halfSpanLon);
        lonMax = Math.ceil(cam.lon + halfSpanLon);
        dLon = 1.25;
        dLat = 1.25;
      }
    }

    const cols = Math.min(this._maxCols, Math.floor((lonMax - lonMin) / dLon) + 1);
    const rows = Math.min(this._maxRows, Math.floor((latMax - latMin) / dLat) + 1);
    if (cols < 2 || rows < 2) return;

    const gLon = this._gridLon;
    const gLat = this._gridLat;
    for (let c = 0; c < cols; c++) gLon[c] = lonMin + c * dLon;
    for (let r = 0; r < rows; r++) gLat[r] = latMax - r * dLat;

    const mslpGrid = this._mslpGrid;
    const gridX = this._gridX;
    const gridY = this._gridY;
    const gridVis = this._gridVis;
    const out = this._projOut;
    const sampleOut = this._sampleOut;

    for (let r = 0; r < rows; r++) {
      const lat = gLat[r];
      const rowOffset = r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowOffset + c;
        projection.project(gLon[c], lat, out);
        gridX[idx] = out.x;
        gridY[idx] = out.y;
        gridVis[idx] = out.visible ? 1 : 0;
      }
    }

    let minMslp = 2000;
    let maxMslp = 0;
    for (let r = 0; r < rows; r++) {
      const lat = gLat[r];
      const rowOffset = r * cols;
      const rPrev = r > 0 ? (r - 1) * cols : rowOffset;
      const rNext = r + 1 < rows ? (r + 1) * cols : rowOffset;

      for (let c = 0; c < cols; c++) {
        const idx = rowOffset + c;
        let needSample = gridVis[idx] === 1;
        if (!needSample && isOrtho) {
          const cPrev = c > 0 ? c - 1 : c;
          const cNext = c + 1 < cols ? c + 1 : c;
          needSample = (
            gridVis[rPrev + cPrev] | gridVis[rPrev + c] | gridVis[rPrev + cNext] |
            gridVis[rowOffset + cPrev] | gridVis[rowOffset + cNext] |
            gridVis[rNext + cPrev] | gridVis[rNext + c] | gridVis[rNext + cNext]
          ) === 1;
        } else if (!isOrtho) {
          needSample = true;
        }

        if (!needSample) {
          mslpGrid[idx] = 1013;
          continue;
        }

        fieldProvider.sampleFast(gLon[c], lat, offsetHours, level, sampleOut);
        const p = Number.isFinite(sampleOut.mslp) ? sampleOut.mslp : 1013;
        mslpGrid[idx] = p;
        if (gridVis[idx]) {
          if (p < minMslp) minMslp = p;
          if (p > maxMslp) maxMslp = p;
        }
      }
    }

    if (minMslp > maxMslp) return;

    this._levelSegCounts.fill(0);
    this._isoLabelCount = 0;
    this._isoLabelsLastX.fill(-9999);
    this._isoLabelsLastY.fill(-9999);

    const startLvIdx = Math.max(0, Math.floor((minMslp - ISOBAR_MIN_HPA) / ISOBAR_STEP_HPA));
    const endLvIdx = Math.min(ISOBAR_LEVEL_COUNT - 1, Math.ceil((maxMslp - ISOBAR_MIN_HPA) / ISOBAR_STEP_HPA));
    if (startLvIdx > endLvIdx) return;

    const wrapW = isOrtho ? cam.radius * 2 : this._eqBounds.wrapW;
    const jumpSq = isOrtho
      ? (cam.radius * 0.45) * (cam.radius * 0.45)
      : (wrapW * 0.42) * (wrapW * 0.42);
    const labelMaxR2 = isOrtho ? (cam.radius * 0.87) * (cam.radius * 0.87) : 1e12;
    const out2 = this._projOut2;
    const out3 = this._projOut3;

    for (let r = 0; r < rows - 1; r++) {
      const row0 = r * cols;
      const row1 = row0 + cols;
      const lat0 = gLat[r];
      const lat1 = gLat[r + 1];
      const isLabelRow = (r % 7) === 2;

      for (let c = 0; c < cols - 1; c++) {
        const i0 = row0 + c;
        const i1 = i0 + 1;
        const i2 = row1 + c + 1;
        const i3 = row1 + c;

        const visMask = gridVis[i0] | gridVis[i1] | gridVis[i2] | gridVis[i3];
        if (visMask === 0) continue;

        const allVis = (gridVis[i0] & gridVis[i1] & gridVis[i2] & gridVis[i3]) === 1;

        const v0 = mslpGrid[i0];
        const v1 = mslpGrid[i1];
        const v2 = mslpGrid[i2];
        const v3 = mslpGrid[i3];

        let cellMin = v0 < v1 ? v0 : v1;
        if (v2 < cellMin) cellMin = v2;
        if (v3 < cellMin) cellMin = v3;
        let cellMax = v0 > v1 ? v0 : v1;
        if (v2 > cellMax) cellMax = v2;
        if (v3 > cellMax) cellMax = v3;

        const cLo = Math.max(startLvIdx, Math.ceil((cellMin - ISOBAR_MIN_HPA) / ISOBAR_STEP_HPA));
        const cHi = Math.min(endLvIdx, Math.floor((cellMax - ISOBAR_MIN_HPA) / ISOBAR_STEP_HPA));
        if (cLo > cHi) continue;

        const x0 = gridX[i0], y0 = gridY[i0];
        let x1 = gridX[i1];
        const y1 = gridY[i1];
        let x2 = gridX[i2];
        const y2 = gridY[i2];
        const x3 = gridX[i3], y3 = gridY[i3];

        let eqWrappedCell = false;
        if (!isOrtho) {
          const dx01 = x1 - x0;
          if (dx01 * dx01 > jumpSq) {
            eqWrappedCell = true;
            x1 = x1 > x0 ? x1 - wrapW : x1 + wrapW;
            x2 = x2 > x3 ? x2 - wrapW : x2 + wrapW;
          }
        }

        const lon0 = gLon[c];
        const lon1 = gLon[c + 1];
        const isLabelCell = (isLabelRow && (c % 4) === 1) || ((c % 9) === 4 && (r % 3) === 1);

        for (let lv = cLo; lv <= cHi; lv++) {
          const iso = ISOBAR_MIN_HPA + lv * ISOBAR_STEP_HPA;
          const mask = (v0 >= iso ? 8 : 0) | (v1 >= iso ? 4 : 0) | (v2 >= iso ? 2 : 0) | (v3 >= iso ? 1 : 0);
          if (mask === 0 || mask === 15) continue;

          let e0a = -1, e0b = -1, e1a = -1, e1b = -1;
          switch (mask) {
            case 1:  e0a = 3; e0b = 2; break;
            case 2:  e0a = 2; e0b = 1; break;
            case 3:  e0a = 3; e0b = 1; break;
            case 4:  e0a = 1; e0b = 0; break;
            case 5: {
              const avg = (v0 + v1 + v2 + v3) * 0.25;
              if (avg >= iso) { e0a = 3; e0b = 0; e1a = 2; e1b = 1; }
              else            { e0a = 3; e0b = 2; e1a = 1; e1b = 0; }
              break;
            }
            case 6:  e0a = 2; e0b = 0; break;
            case 7:  e0a = 3; e0b = 0; break;
            case 8:  e0a = 0; e0b = 3; break;
            case 9:  e0a = 0; e0b = 2; break;
            case 10: {
              const avg = (v0 + v1 + v2 + v3) * 0.25;
              if (avg >= iso) { e0a = 0; e0b = 1; e1a = 2; e1b = 3; }
              else            { e0a = 0; e0b = 3; e1a = 1; e1b = 2; }
              break;
            }
            case 11: e0a = 0; e0b = 1; break;
            case 12: e0a = 1; e0b = 3; break;
            case 13: e0a = 1; e0b = 2; break;
            case 14: e0a = 2; e0b = 3; break;
          }

          if (e0a >= 0) {
            this._emitContourEdgePair(
              lv, iso, e0a, e0b, allVis, isOrtho, eqWrappedCell, wrapW, projection, out2, out3,
              x0, y0, x1, y1, x2, y2, x3, y3,
              v0, v1, v2, v3, lon0, lon1, lat0, lat1,
              isLabelCell, labelMaxR2, cam, w, h
            );
          }
          if (e1a >= 0) {
            this._emitContourEdgePair(
              lv, iso, e1a, e1b, allVis, isOrtho, eqWrappedCell, wrapW, projection, out2, out3,
              x0, y0, x1, y1, x2, y2, x3, y3,
              v0, v1, v2, v3, lon0, lon1, lat0, lat1,
              false, labelMaxR2, cam, w, h
            );
          }
        }
      }
    }

    // Batch-stroke minor 4 hPa isobars first, then major 20 hPa isobars (with subtle shadow halo for bright clouds)
    ctx.lineCap = 'round';
    for (let pass = 0; pass < 2; pass++) {
      ctx.beginPath();
      for (let lv = startLvIdx; lv <= endLvIdx; lv++) {
        const iso = ISOBAR_MIN_HPA + lv * ISOBAR_STEP_HPA;
        const isMajor = (iso % 20) === 0;
        if ((pass === 1) !== isMajor) continue;

        const count = this._levelSegCounts[lv];
        if (count === 0) continue;
        const coords = this._levelSegCoords[lv];
        const limit = count * 4;
        for (let k = 0; k < limit; k += 4) {
          ctx.moveTo(coords[k], coords[k + 1]);
          ctx.lineTo(coords[k + 2], coords[k + 3]);
        }
      }

      if (pass === 0) {
        ctx.strokeStyle = 'rgba(214, 226, 242, 0.32)';
        ctx.lineWidth = 0.85;
        ctx.stroke();
      } else {
        ctx.strokeStyle = 'rgba(2, 6, 16, 0.28)';
        ctx.lineWidth = 2.3;
        ctx.stroke();

        ctx.strokeStyle = 'rgba(241, 245, 249, 0.74)';
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }
    }
  }

  /**
   * Draw clean non-overlapping numeric labels along major 20 hPa isobars.
   */
  _renderIsobarLabels(ctx) {
    ctx.save();
    ctx.font = '600 10.5px "Inter", "SF Mono", "Hiragino Kaku Gothic ProN", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const minSameLevelSq = 160 * 160;
    let placedCount = 0;

    for (let i = 0; i < this._isoLabelCount; i++) {
      const lx = this._isoLabelsX[i];
      const ly = this._isoLabelsY[i];
      const val = this._isoLabelsVal[i];

      let tooCloseSame = false;
      for (let j = 0; j < placedCount; j++) {
        if (this._placedIsoVal[j] !== val) continue;
        const dx = lx - this._placedIsoX[j];
        const dy = ly - this._placedIsoY[j];
        if (dx * dx + dy * dy < minSameLevelSq) {
          tooCloseSame = true;
          break;
        }
      }
      if (tooCloseSame) continue;
      if (!this._reserveLabelBox(lx - 26, ly - 11, lx + 26, ly + 11)) continue;

      if (placedCount < this._placedIsoX.length) {
        this._placedIsoX[placedCount] = lx;
        this._placedIsoY[placedCount] = ly;
        this._placedIsoVal[placedCount] = val;
        placedCount++;
      }

      let ang = this._isoLabelsAngle[i];
      if (ang > Math.PI * 0.5) ang -= Math.PI;
      else if (ang < -Math.PI * 0.5) ang += Math.PI;

      const label = String(val);
      ctx.save();
      ctx.translate(lx, ly);
      ctx.rotate(ang);
      ctx.strokeStyle = 'rgba(2, 6, 16, 0.90)';
      ctx.lineWidth = 3.2;
      ctx.strokeText(label, 0, 0);
      ctx.fillStyle = 'rgba(232, 240, 252, 0.92)';
      ctx.fillText(label, 0, 0);
      ctx.restore();
    }
    ctx.restore();
  }

  _pushIsobarSegment(lv, ax, ay, bx, by) {
    const count = this._levelSegCounts[lv];
    if (count >= this._segCapacityPerLevel) {
      const nextCap = this._segCapacityPerLevel * 2;
      for (let i = 0; i < ISOBAR_LEVEL_COUNT; i++) {
        const grown = new Float32Array(nextCap * 4);
        grown.set(this._levelSegCoords[i]);
        this._levelSegCoords[i] = grown;
      }
      this._segCapacityPerLevel = nextCap;
    }

    const coords = this._levelSegCoords[lv];
    const base = count * 4;
    coords[base] = ax;
    coords[base + 1] = ay;
    coords[base + 2] = bx;
    coords[base + 3] = by;
    this._levelSegCounts[lv] = count + 1;
  }

  _emitContourEdgePair(
    lv, iso, edgeA, edgeB, allVis, isOrtho, eqWrappedCell, wrapW, projection, out, outAlt,
    x0, y0, x1, y1, x2, y2, x3, y3,
    v0, v1, v2, v3, lon0, lon1, lat0, lat1,
    allowLabel, labelMaxR2, cam, w, h
  ) {
    let ax = 0, ay = 0, bx = 0, by = 0;

    if (allVis) {
      const ptA = this._interpEdgeScreen(edgeA, iso, x0, y0, x1, y1, x2, y2, x3, y3, v0, v1, v2, v3);
      ax = ptA[0]; ay = ptA[1];
      const ptB = this._interpEdgeScreen(edgeB, iso, x0, y0, x1, y1, x2, y2, x3, y3, v0, v1, v2, v3);
      bx = ptB[0]; by = ptB[1];
    } else {
      const gA = this._interpEdgeGeo(edgeA, iso, lon0, lon1, lat0, lat1, v0, v1, v2, v3);
      const gLonA = gA[0], gLatA = gA[1];
      projection.project(gLonA, gLatA, out);
      ax = out.x; ay = out.y;
      const visA = Boolean(out.visible);

      const gB = this._interpEdgeGeo(edgeB, iso, lon0, lon1, lat0, lat1, v0, v1, v2, v3);
      const gLonB = gB[0], gLatB = gB[1];
      projection.project(gLonB, gLatB, outAlt);
      bx = outAlt.x; by = outAlt.y;
      const visB = Boolean(outAlt.visible);

      if (!visA && !visB) return;
      if (isOrtho && visA !== visB) {
        this._findHorizonPoint(projection, gLonA, gLatA, gLonB, gLatB, visA, out);
        if (!visA) {
          ax = out.x; ay = out.y;
        } else {
          bx = out.x; by = out.y;
        }
      }
      if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) return;
      if (isOrtho) {
        const maxJump = cam.radius * 0.35;
        if ((bx - ax) * (bx - ax) + (by - ay) * (by - ay) > maxJump * maxJump) return;
      }
    }

    this._pushIsobarSegment(lv, ax, ay, bx, by);
    if (eqWrappedCell) {
      const shift = Math.max(ax, bx) > cam.cx ? -wrapW : wrapW;
      this._pushIsobarSegment(lv, ax + shift, ay, bx + shift, by);
    }

    if (allowLabel && (iso % 20) === 0 && this._isoLabelCount < this._maxIsobarLabels) {
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      if (mx > 40 && mx < w - 40 && my > 40 && my < h - 40) {
        const dx = mx - cam.cx;
        const dy = my - cam.cy;
        if (!isOrtho || (dx * dx + dy * dy <= labelMaxR2)) {
          const ldx = mx - this._isoLabelsLastX[lv];
          const ldy = my - this._isoLabelsLastY[lv];
          if (ldx * ldx + ldy * ldy >= 4225) {
            this._isoLabelsLastX[lv] = mx;
            this._isoLabelsLastY[lv] = my;
            const idx = this._isoLabelCount++;
            this._isoLabelsX[idx] = mx;
            this._isoLabelsY[idx] = my;
            this._isoLabelsAngle[idx] = Math.atan2(by - ay, bx - ax);
            this._isoLabelsVal[idx] = iso;
          }
        }
      }
    }
  }

  _interpEdgeScreen(edge, iso, x0, y0, x1, y1, x2, y2, x3, y3, v0, v1, v2, v3) {
    let t = 0.5;
    let x = 0;
    let y = 0;
    if (edge === 0) {
      t = clamp(v1 !== v0 ? (iso - v0) / (v1 - v0) : 0.5, 0, 1);
      x = x0 + t * (x1 - x0);
      y = y0 + t * (y1 - y0);
    } else if (edge === 1) {
      t = clamp(v2 !== v1 ? (iso - v1) / (v2 - v1) : 0.5, 0, 1);
      x = x1 + t * (x2 - x1);
      y = y1 + t * (y2 - y1);
    } else if (edge === 2) {
      t = clamp(v3 !== v2 ? (iso - v2) / (v3 - v2) : 0.5, 0, 1);
      x = x2 + t * (x3 - x2);
      y = y2 + t * (y3 - y2);
    } else {
      t = clamp(v0 !== v3 ? (iso - v3) / (v0 - v3) : 0.5, 0, 1);
      x = x3 + t * (x0 - x3);
      y = y3 + t * (y0 - y3);
    }
    this._edgePairRet[0] = x;
    this._edgePairRet[1] = y;
    return this._edgePairRet;
  }

  _interpEdgeGeo(edge, iso, lon0, lon1, lat0, lat1, v0, v1, v2, v3) {
    let t = 0.5;
    let lon = lon0;
    let lat = lat0;
    if (edge === 0) {
      t = clamp(v1 !== v0 ? (iso - v0) / (v1 - v0) : 0.5, 0, 1);
      lon = lon0 + t * (lon1 - lon0);
      lat = lat0;
    } else if (edge === 1) {
      t = clamp(v2 !== v1 ? (iso - v1) / (v2 - v1) : 0.5, 0, 1);
      lon = lon1;
      lat = lat0 + t * (lat1 - lat0);
    } else if (edge === 2) {
      t = clamp(v3 !== v2 ? (iso - v2) / (v3 - v2) : 0.5, 0, 1);
      lon = lon1 + t * (lon0 - lon1);
      lat = lat1;
    } else {
      t = clamp(v0 !== v3 ? (iso - v3) / (v0 - v3) : 0.5, 0, 1);
      lon = lon0;
      lat = lat1 + t * (lat0 - lat1);
    }
    this._edgeGeoRet[0] = lon;
    this._edgeGeoRet[1] = lat;
    return this._edgeGeoRet;
  }

  /**
   * Render JMA weather fronts (cold, warm, stationary, occluded) with smooth spline interpolation and glyphs.
   */
  _renderFronts(ctx, projection, cam, fieldProvider, offsetHours, fronts) {
    const isOrtho = cam.mode === 'orthographic';
    const wrapW = isOrtho ? cam.radius * 2 : this._eqBounds.wrapW;
    const jumpSq = isOrtho
      ? (cam.radius * 0.45) * (cam.radius * 0.45)
      : (wrapW * 0.42) * (wrapW * 0.42);
    const out = this._projOut;
    const out2 = this._projOut2;
    const glyphScale = clamp(cam.scaleFactor, 0.8, 1.35);

    for (let f = 0; f < fronts.length; f++) {
      const front = fronts[f];
      if (!front || !Array.isArray(front.points) || front.points.length < 2) continue;

      const pts = front.points;
      const m = pts.length;

      const subSteps = 8;
      const needed = (m - 1) * subSteps + 1;
      this._ensureFrontCapacity(needed);

      const fLon = this._frontLon;
      const fLat = this._frontLat;

      let prevCtrlLon = pts[0][0];
      let dCount = 0;

      for (let seg = 0; seg < m - 1; seg++) {
        const p0 = pts[Math.max(0, seg - 1)];
        const p1 = pts[seg];
        const p2 = pts[seg + 1];
        const p3 = pts[Math.min(m - 1, seg + 2)];

        const l1 = seg === 0 ? p1[0] : prevCtrlLon;
        const l2 = l1 + wrapDeltaLon(p2[0] - p1[0]);
        const l0 = l1 + wrapDeltaLon(p0[0] - p1[0]);
        const l3 = l2 + wrapDeltaLon(p3[0] - p2[0]);
        prevCtrlLon = l2;

        const stepsHere = seg === m - 2 ? subSteps + 1 : subSteps;
        for (let s = 0; s < stepsHere; s++) {
          const t = s / subSteps;
          const t2 = t * t;
          const t3 = t2 * t;

          const lon = 0.5 * (
            (2 * l1) +
            (-l0 + l2) * t +
            (2 * l0 - 5 * l1 + 4 * l2 - l3) * t2 +
            (-l0 + 3 * l1 - 3 * l2 + l3) * t3
          );
          const lat = clamp(0.5 * (
            (2 * p1[1]) +
            (-p0[1] + p2[1]) * t +
            (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
            (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
          ), -85, 85);

          fLon[dCount] = lon;
          fLat[dCount] = lat;
          dCount++;
        }
      }

      const fPx = this._frontPx;
      const fPy = this._frontPy;
      const fVis = this._frontVis;
      const fBreak = this._frontBreak;
      let anyVisible = false;

      for (let i = 0; i < dCount; i++) {
        projection.project(fLon[i], fLat[i], out);
        fPx[i] = out.x;
        fPy[i] = out.y;
        const vis = out.visible ? 1 : 0;
        fVis[i] = vis;
        if (vis) anyVisible = true;
        if (i === 0) {
          fBreak[i] = 1;
        } else {
          const dx = out.x - fPx[i - 1];
          const dy = out.y - fPy[i - 1];
          fBreak[i] = (!vis || !fVis[i - 1] || (dx * dx + dy * dy > jumpSq)) ? 1 : 0;
        }
      }
      if (!anyVisible) continue;

      const normalSign = this._resolveFrontNormalSign(
        projection, front, fLon, fLat, fPx, fPy, fVis, dCount, fieldProvider, offsetHours
      );

      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      this._traceFrontPath(ctx, projection, isOrtho, fLon, fLat, fPx, fPy, fVis, fBreak, dCount, out2);
      ctx.strokeStyle = 'rgba(2, 6, 16, 0.58)';
      ctx.lineWidth = 4.2;
      ctx.stroke();

      const fType = front.type;
      if (fType === 'stationary') {
        this._strokeStationaryFrontSegments(ctx, fPx, fPy, fVis, fBreak, dCount, normalSign, glyphScale);
      } else {
        const strokeColor = fType === 'cold'
          ? '#38bdf8'
          : (fType === 'warm' ? '#fb7185' : '#c084fc');
        this._traceFrontPath(ctx, projection, isOrtho, fLon, fLat, fPx, fPy, fVis, fBreak, dCount, out2);
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 2.25;
        ctx.stroke();

        this._drawFrontGlyphs(ctx, fType, fPx, fPy, fVis, fBreak, dCount, normalSign, glyphScale);
      }

      ctx.restore();
    }
  }

  _resolveFrontNormalSign(projection, front, fLon, fLat, fPx, fPy, fVis, dCount, fieldProvider, offsetHours) {
    let mid = Math.floor(dCount * 0.5);
    if (!fVis[mid] || mid === 0 || mid >= dCount - 1) {
      mid = -1;
      for (let i = 1; i < dCount - 1; i++) {
        if (fVis[i] && fVis[i - 1] && fVis[i + 1]) {
          mid = i;
          break;
        }
      }
    }
    if (mid < 1) return 1;

    const tx = fPx[mid + 1] - fPx[mid - 1];
    const ty = fPy[mid + 1] - fPy[mid - 1];
    const tLen = Math.hypot(tx, ty);
    if (tLen < 1e-4) return 1;

    const nx = -ty / tLen;
    const ny = tx / tLen;

    const mLon = fLon[mid];
    const mLat = fLat[mid];
    const gLon = fLon[mid + 1] - fLon[mid - 1];
    const gLat = fLat[mid + 1] - fLat[mid - 1];
    const cosLat = Math.max(0.25, Math.cos(mLat * DEG2RAD));

    const stepLat = 2.2;
    const stepLon = 2.2 / cosLat;

    const gx = gLon * cosLat;
    const gy = gLat;
    const gLen = Math.hypot(gx, gy) || 1;
    const geoNx = (-gy / gLen) * stepLon;
    const geoNy = (gx / gLen) * stepLat;

    const lonA = mLon + geoNx;
    const latA = clamp(mLat + geoNy, -85, 85);
    const lonB = mLon - geoNx;
    const latB = clamp(mLat - geoNy, -85, 85);

    const pPlus = this._projOut;
    projection.project(lonA, latA, pPlus);
    const screenDx = pPlus.x - fPx[mid];
    const screenDy = pPlus.y - fPy[mid];
    const sideSignMatchesPlus = (screenDx * nx + screenDy * ny) >= 0;

    const sOutA = this._sampleOutA;
    const sOutB = this._sampleOutB;
    fieldProvider.sampleFast(lonA, latA, offsetHours, 'surface', sOutA);
    fieldProvider.sampleFast(lonB, latB, offsetHours, 'surface', sOutB);

    const dTemp = sOutA.temp - sOutB.temp;
    if (Math.abs(dTemp) > 0.35) {
      const wantWarmSide = front.type === 'cold';
      const targetIsA = wantWarmSide ? (dTemp > 0) : (dTemp < 0);
      if (targetIsA) return sideSignMatchesPlus ? 1 : -1;
      return sideSignMatchesPlus ? -1 : 1;
    }

    const isNorth = mLat >= 0;
    if (front.type === 'cold') {
      const eqY = isNorth ? 1 : -1;
      return (ny * eqY + nx * 0.45) >= 0 ? 1 : -1;
    }
    const poleY = isNorth ? -1 : 1;
    return (ny * poleY + nx * 0.45) >= 0 ? 1 : -1;
  }

  _traceFrontPath(ctx, projection, isOrtho, fLon, fLat, fPx, fPy, fVis, fBreak, dCount, out) {
    ctx.beginPath();
    for (let i = 0; i < dCount; i++) {
      const vis = fVis[i] === 1;
      if (i === 0) {
        if (vis) ctx.moveTo(fPx[0], fPy[0]);
        continue;
      }
      const prevVis = fVis[i - 1] === 1;
      if (vis && prevVis && fBreak[i] === 0) {
        ctx.lineTo(fPx[i], fPy[i]);
      } else if (isOrtho && vis !== prevVis) {
        this._findHorizonPoint(projection, fLon[i - 1], fLat[i - 1], fLon[i], fLat[i], prevVis, out);
        if (prevVis) {
          ctx.lineTo(out.x, out.y);
        } else {
          ctx.moveTo(out.x, out.y);
          ctx.lineTo(fPx[i], fPy[i]);
        }
      } else if (vis) {
        ctx.moveTo(fPx[i], fPy[i]);
      }
    }
  }

  _drawFrontGlyphs(ctx, fType, fPx, fPy, fVis, fBreak, dCount, normalSign, scale) {
    const spacing = 22 * scale;
    const size = 5.4 * scale;

    let totalVisLen = 0;
    for (let i = 1; i < dCount; i++) {
      if (fVis[i] === 1 && fVis[i - 1] === 1 && fBreak[i] === 0) {
        totalVisLen += Math.hypot(fPx[i] - fPx[i - 1], fPy[i] - fPy[i - 1]);
      }
    }

    let accum = (fType === 'occluded' && totalVisLen >= 10 && totalVisLen < spacing)
      ? totalVisLen * 0.5
      : spacing * 0.45;
    let glyphIndex = 0;

    for (let i = 1; i < dCount; i++) {
      if (fVis[i] === 0 || fVis[i - 1] === 0 || fBreak[i] === 1) {
        accum = spacing * 0.45;
        continue;
      }

      const x0 = fPx[i - 1];
      const y0 = fPy[i - 1];
      const x1 = fPx[i];
      const y1 = fPy[i];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const segLen = Math.hypot(dx, dy);
      if (segLen < 0.5) continue;

      const tx = dx / segLen;
      const ty = dy / segLen;
      const nx = -ty * normalSign;
      const ny = tx * normalSign;

      let pos = accum;
      while (pos <= segLen) {
        const cx = x0 + tx * pos;
        const cy = y0 + ty * pos;

        if (fType === 'cold') {
          this._fillTriangleGlyph(ctx, cx, cy, tx, ty, nx, ny, size, '#38bdf8');
        } else if (fType === 'warm') {
          this._fillSemicircleGlyph(ctx, cx, cy, tx, ty, nx, ny, size * 0.88, '#fb7185');
        } else if (fType === 'occluded') {
          if ((glyphIndex & 1) === 0) {
            this._fillTriangleGlyph(ctx, cx, cy, tx, ty, nx, ny, size, '#c084fc');
          } else {
            this._fillSemicircleGlyph(ctx, cx, cy, tx, ty, nx, ny, size * 0.86, '#c084fc');
          }
        }
        glyphIndex++;
        pos += spacing;
      }
      accum = pos - segLen;
    }
  }

  _strokeStationaryFrontSegments(ctx, fPx, fPy, fVis, fBreak, dCount, normalSign, scale) {
    const spacing = 21 * scale;
    const size = 5.2 * scale;
    let accum = 0;
    let parity = 0;

    for (let i = 1; i < dCount; i++) {
      if (fVis[i] === 0 || fVis[i - 1] === 0 || fBreak[i] === 1) {
        accum = 0;
        continue;
      }

      const x0 = fPx[i - 1];
      const y0 = fPy[i - 1];
      const x1 = fPx[i];
      const y1 = fPy[i];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const segLen = Math.hypot(dx, dy);
      if (segLen < 0.5) continue;

      const tx = dx / segLen;
      const ty = dy / segLen;
      const nx = -ty * normalSign;
      const ny = tx * normalSign;

      let cursor = 0;
      while (cursor < segLen) {
        const remain = spacing - accum;
        const step = Math.min(remain, segLen - cursor);
        const sx0 = x0 + tx * cursor;
        const sy0 = y0 + ty * cursor;
        const sx1 = x0 + tx * (cursor + step);
        const sy1 = y0 + ty * (cursor + step);

        const isWarmHalf = (parity & 1) === 0;
        ctx.beginPath();
        ctx.moveTo(sx0, sy0);
        ctx.lineTo(sx1, sy1);
        ctx.strokeStyle = isWarmHalf ? '#ef4444' : '#38bdf8';
        ctx.lineWidth = 2.25;
        ctx.stroke();

        const halfMark = spacing * 0.5;
        if (accum <= halfMark && accum + step >= halfMark) {
          const d = halfMark - accum;
          const gx = sx0 + tx * d;
          const gy = sy0 + ty * d;
          if (isWarmHalf) {
            this._fillSemicircleGlyph(ctx, gx, gy, tx, ty, nx, ny, size * 0.86, '#ef4444');
          } else {
            this._fillTriangleGlyph(ctx, gx, gy, tx, ty, -nx, -ny, size, '#38bdf8');
          }
        }

        cursor += step;
        accum += step;
        if (accum >= spacing - 1e-4) {
          accum = 0;
          parity++;
        }
      }
    }
  }

  _fillTriangleGlyph(ctx, cx, cy, tx, ty, nx, ny, size, color) {
    const halfBase = size * 0.82;
    const tipDist = size * 1.48;
    ctx.beginPath();
    ctx.moveTo(cx - tx * halfBase, cy - ty * halfBase);
    ctx.lineTo(cx + nx * tipDist, cy + ny * tipDist);
    ctx.lineTo(cx + tx * halfBase, cy + ty * halfBase);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  _fillSemicircleGlyph(ctx, cx, cy, tx, ty, nx, ny, radius, color) {
    const baseAngle = Math.atan2(ty, tx);
    const cross = tx * ny - ty * nx;
    const anticlockwise = cross < 0;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, baseAngle, baseAngle + Math.PI, anticlockwise);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  _ensureFrontCapacity(needed) {
    if (needed <= this._frontCap) return;
    const nextCap = Math.max(needed, this._frontCap * 2);
    this._frontLon = new Float32Array(nextCap);
    this._frontLat = new Float32Array(nextCap);
    this._frontPx = new Float32Array(nextCap);
    this._frontPy = new Float32Array(nextCap);
    this._frontVis = new Uint8Array(nextCap);
    this._frontBreak = new Uint8Array(nextCap);
    this._frontCap = nextCap;
  }

  /**
   * Render JMA pressure center badges (`高`, `低`, `台`), central pressures, and movement vectors.
   */
  _renderCenters(ctx, projection, cam, centers) {
    const out = this._projOut;
    const out2 = this._projOut2;
    const w = cam.width || this.width;
    const h = cam.height || this.height;

    for (let i = 0; i < centers.length; i++) {
      const c = centers[i];
      if (!c || !Number.isFinite(c.lon) || !Number.isFinite(c.lat)) continue;

      projection.project(c.lon, c.lat, out);
      if (!out.visible) continue;
      const x = out.x;
      const y = out.y;
      if (x < -45 || x > w + 45 || y < -45 || y > h + 45) continue;

      const type = c.type === 'H' || c.type === 'T' ? c.type : 'L';
      const color = type === 'H' ? '#38bdf8' : (type === 'T' ? '#ec4899' : '#f43f5e');
      const bgGlow = type === 'H'
        ? 'rgba(56, 189, 248, 0.16)'
        : (type === 'T' ? 'rgba(236, 72, 153, 0.22)' : 'rgba(244, 63, 94, 0.16)');
      const glyph = type === 'H' ? '高' : (type === 'T' ? '台' : '低');

      // Reserve tight circle badge box + lower central-pressure box (avoiding oversized corners)
      const badgeR = type === 'T' ? 16 : 12.5;
      this._forceReserveLabelBox(x - badgeR, y - badgeR, x + badgeR, y + badgeR);
      if (Number.isFinite(c.mslp)) {
        this._forceReserveLabelBox(x - 16, y + badgeR, x + 16, y + 24);
      }

      if (Number.isFinite(c.moveDirDeg)) {
        const dirRad = c.moveDirDeg * DEG2RAD;
        const cosLat = Math.max(0.25, Math.cos(c.lat * DEG2RAD));
        const stepLat = Math.cos(dirRad) * 2.5;
        const stepLon = (Math.sin(dirRad) * 2.5) / cosLat;
        projection.project(c.lon + stepLon, clamp(c.lat + stepLat, -85, 85), out2);
        const vx = out2.x - x;
        const vy = out2.y - y;
        const vLen = Math.hypot(vx, vy);
        if (vLen > 1e-3) {
          const ux = vx / vLen;
          const uy = vy / vLen;
          const speedLen = Number.isFinite(c.moveSpeedKt) ? clamp(26 + c.moveSpeedKt * 0.45, 28, 44) : 32;
          const ax0 = x + ux * 15;
          const ay0 = y + uy * 15;
          const ax1 = x + ux * speedLen;
          const ay1 = y + uy * speedLen;

          ctx.save();
          ctx.strokeStyle = 'rgba(2, 6, 16, 0.72)';
          ctx.lineWidth = 3.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(ax0, ay0);
          ctx.lineTo(ax1, ay1);
          ctx.stroke();

          ctx.strokeStyle = color;
          ctx.lineWidth = 1.65;
          ctx.beginPath();
          ctx.moveTo(ax0, ay0);
          ctx.lineTo(ax1, ay1);
          ctx.stroke();

          const headLen = 5.5;
          const px = -uy;
          const py = ux;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.moveTo(ax1 + ux * 2, ay1 + uy * 2);
          ctx.lineTo(ax1 - ux * headLen + px * 3.2, ay1 - uy * headLen + py * 3.2);
          ctx.lineTo(ax1 - ux * headLen - px * 3.2, ay1 - uy * headLen - py * 3.2);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }

      ctx.save();

      if (type === 'T') {
        ctx.beginPath();
        ctx.arc(x, y, 20, 0, TWO_PI);
        ctx.fillStyle = bgGlow;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(x, y, 16.5, 0, TWO_PI);
        ctx.strokeStyle = 'rgba(2, 6, 16, 0.62)';
        ctx.lineWidth = 2.8;
        ctx.stroke();

        ctx.beginPath();
        ctx.setLineDash([4, 3]);
        ctx.arc(x, y, 16.5, 0, TWO_PI);
        ctx.strokeStyle = 'rgba(244, 114, 182, 0.92)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.beginPath();
        ctx.arc(x, y, 15.5, 0, TWO_PI);
        ctx.fillStyle = bgGlow;
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(x, y, 11.5, 0, TWO_PI);
      ctx.fillStyle = 'rgba(6, 12, 26, 0.88)';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.55;
      ctx.stroke();

      ctx.font = '700 12.5px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = color;
      ctx.fillText(glyph, x, y + 0.5);

      if (Number.isFinite(c.mslp)) {
        const pText = String(Math.round(c.mslp));
        ctx.font = '700 10.5px "Inter", "SF Mono", "Hiragino Kaku Gothic ProN", sans-serif';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(2, 6, 16, 0.94)';
        ctx.lineWidth = 3.2;
        ctx.strokeText(pText, x, y + 18.5);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(pText, x, y + 18.5);
      }

      ctx.restore();
    }
  }

  _collectPrimaryPinHeads(projection, cam, showCities, probedCityIdx) {
    this._primaryHeadCount = 0;
    if (!showCities) return;

    const w = cam.width || this.width;
    const h = cam.height || this.height;
    const scale = cam.scaleFactor || 1;
    const out = this._projOut;

    for (let i = 0; i < this._cities.length; i++) {
      const city = this._cities[i];
      if (!city.primary) continue;
      if (scale < 0.52 && i >= 6) continue;

      projection.project(city.lon, city.lat, out);
      if (!out.visible) continue;
      const x = out.x;
      const y = out.y;
      if (x < 10 || x > w - 10 || y < 18 || y > h - 10) continue;

      const isProbe = i === probedCityIdx;
      const headY = isProbe ? y - 12.0 : y - 10.5;
      const x0 = x - 6.5;
      const x1 = x + 6.5;
      const y0 = headY - 7.0;
      const y1 = y + 2.0;

      if (!isProbe) {
        if (this._overlapsReserved(x0, y0, x1, y1)) continue;
        if (this._overlapsPrimaryHeads(x0, y0, x1, y1, -1)) continue;
      }

      const idx = this._primaryHeadCount;
      if (idx < this._primaryHeadIdx.length) {
        this._primaryHeadIdx[idx] = i;
        this._primaryHeadX0[idx] = x0;
        this._primaryHeadY0[idx] = y0;
        this._primaryHeadX1[idx] = x1;
        this._primaryHeadY1[idx] = y1;
        this._primaryHeadCount = idx + 1;
      }
    }
  }

  _overlapsPrimaryHeads(x0, y0, x1, y1, skipCityIdx) {
    const count = this._primaryHeadCount;
    const idxs = this._primaryHeadIdx;
    const hx0 = this._primaryHeadX0;
    const hy0 = this._primaryHeadY0;
    const hx1 = this._primaryHeadX1;
    const hy1 = this._primaryHeadY1;
    for (let i = 0; i < count; i++) {
      if (idxs[i] === skipCityIdx) continue;
      if (x0 < hx1[i] && x1 > hx0[i] && y0 < hy1[i] && y1 > hy0[i]) {
        return true;
      }
    }
    return false;
  }

  _findClosestCityIndex(lon, lat, maxDegDist) {
    let bestIdx = -1;
    let bestDist = maxDegDist;
    for (let i = 0; i < this._cities.length; i++) {
      const city = this._cities[i];
      const cosLat = Math.max(0.25, Math.cos(city.lat * DEG2RAD));
      const dLon = wrapDeltaLon(lon - city.lon) * cosLat;
      const dLat = lat - city.lat;
      const d = Math.hypot(dLon, dLat);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  _renderCityPins(ctx, projection, cam, fieldProvider, offsetHours, pinMetric, primaryPass, skipIdx) {
    const scale = cam.scaleFactor || 1;
    if (!primaryPass && scale < 0.65) return;

    ctx.save();
    ctx.font = '600 10.5px "Inter", "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (let i = 0; i < this._cities.length; i++) {
      if (i === skipIdx) continue;
      const city = this._cities[i];
      if (city.primary !== primaryPass) continue;
      if (scale < 0.52 && i >= 6) continue;

      this._drawCityPinCore(ctx, projection, cam, fieldProvider, offsetHours, i, pinMetric, false);
    }

    ctx.restore();
  }

  _renderSingleCityPin(ctx, projection, cam, fieldProvider, offsetHours, cityIdx, pinMetric, isProbe) {
    ctx.save();
    ctx.font = '600 10.5px "Inter", "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    this._drawCityPinCore(ctx, projection, cam, fieldProvider, offsetHours, cityIdx, pinMetric, isProbe);

    ctx.restore();
  }

  _selectPinPillRect(x, y, headY, pillW, pillH, w, h, isProbe, skipHeadCityIdx, checkPrimaryHeads) {
    const rX = x + 8;
    const rY = clamp(headY - pillH * 0.5, 6, h - pillH - 6);
    const lX = x - 8 - pillW;
    const lY = rY;
    const bX = clamp(x - pillW * 0.5, 6, w - pillW - 6);
    const bY = isProbe ? y + 10 : y + 3;
    const aX = bX;
    const aY = isProbe ? headY - 8 - pillH : headY - 7 - pillH;

    const isFree = (px, py) => {
      if (px < 6 || px + pillW > w - 6 || py < 6 || py + pillH > h - 6) return false;
      const x0 = px - 1;
      const y0 = py - 1;
      const x1 = px + pillW + 1;
      const y1 = py + pillH + 1;
      if (this._overlapsReserved(x0, y0, x1, y1)) return false;
      if (checkPrimaryHeads && this._overlapsPrimaryHeads(x0, y0, x1, y1, skipHeadCityIdx)) return false;
      return true;
    };

    if (isFree(rX, rY)) return [rX, rY, true];
    if (isFree(lX, lY)) return [lX, lY, true];
    if (isFree(bX, bY)) return [bX, bY, true];
    if (isFree(aX, aY)) return [aX, aY, true];

    const fallbackX = rX + pillW <= w - 8 ? rX : Math.max(6, lX);
    return [fallbackX, rY, false];
  }

  _drawCityPinCore(ctx, projection, cam, fieldProvider, offsetHours, cityIdx, pinMetric, isProbe) {
    const city = this._cities[cityIdx];
    const out = this._projOut;
    projection.project(city.lon, city.lat, out);
    if (!out.visible) return;

    const x = out.x;
    const y = out.y;
    const w = cam.width || this.width;
    const h = cam.height || this.height;
    if (x < 10 || x > w - 10 || y < 18 || y > h - 10) return;

    const sample = this._sampleOut;
    if (fieldProvider) {
      fieldProvider.sampleFast(city.lon, city.lat, offsetHours, 'surface', sample);
    } else {
      sample.temp = 15;
      sample.precip = 0;
    }

    if (pinMetric === 'precip' && typeof this._renderOpts.nowcastRadarSampler === 'function') {
      const radarMm = this._renderOpts.nowcastRadarSampler(city.lon, city.lat);
      if (radarMm !== null && Number.isFinite(radarMm)) {
        sample.precip = radarMm;
      }
    }

    const pinColor =
      pinMetric === 'precip'
        ? getPrecipitationPinColor(sample.precip)
        : getTemperaturePinColor(sample.temp);
    const pillText = formatPinMetricLabel(city.name, sample, pinMetric);

    const textW = ctx.measureText(pillText).width;
    const pillW = Math.ceil(textW) + 10;
    const pillH = 16;
    const headY = isProbe ? y - 12.0 : y - 10.5;

    const headX0 = x - 6.0;
    const headX1 = x + 6.0;
    const headY0 = headY - 6.5;
    const headY1 = y + 1.5;

    if (!isProbe && this._overlapsReserved(headX0, headY0, headX1, headY1)) {
      return;
    }

    const checkPrimaryHeads = city.primary || isProbe;
    const placed = this._selectPinPillRect(
      x,
      y,
      headY,
      pillW,
      pillH,
      w,
      h,
      isProbe,
      cityIdx,
      checkPrimaryHeads
    );
    const pillX = placed[0];
    const pillY = placed[1];
    const placedCleanly = placed[2];

    if (!isProbe) {
      if (!placedCleanly) return;
      this._reserveLabelBox(headX0, headY0, headX1, headY1);
      this._reserveLabelBox(pillX - 1, pillY - 1, pillX + pillW + 1, pillY + pillH + 1);
    } else {
      this._forceReserveLabelBox(headX0, headY0, headX1, headY1);
      this._forceReserveLabelBox(pillX - 1, pillY - 1, pillX + pillW + 1, pillY + pillH + 1);
    }

    this._renderedCityFlags[cityIdx] = 1;

    this._drawTeardropPinAndPill(ctx, x, y, headY, pinColor, pillText, pillX, pillY, pillW, pillH, isProbe);
  }

  _renderCustomProbePin(ctx, projection, cam, fieldProvider, offsetHours, probe, pinMetric) {
    const out = this._projOut;
    projection.project(probe.lon, probe.lat, out);
    if (!out.visible) return;

    const x = out.x;
    const y = out.y;
    const w = cam.width || this.width;
    const h = cam.height || this.height;
    if (x < -16 || x > w + 16 || y < -16 || y > h + 16) return;

    const sample = this._sampleOut;
    if (fieldProvider) {
      fieldProvider.sampleFast(probe.lon, probe.lat, offsetHours, 'surface', sample);
    } else {
      sample.temp = 15;
      sample.precip = 0;
    }

    if (pinMetric === 'precip' && typeof this._renderOpts.nowcastRadarSampler === 'function') {
      const radarMm = this._renderOpts.nowcastRadarSampler(probe.lon, probe.lat);
      if (radarMm !== null && Number.isFinite(radarMm)) {
        sample.precip = radarMm;
      }
    }

    const pinColor =
      pinMetric === 'precip'
        ? getPrecipitationPinColor(sample.precip)
        : getTemperaturePinColor(sample.temp);
    const pillText = formatPinMetricLabel(probe.labelJa || '観測地点', sample, pinMetric);

    ctx.save();
    ctx.font = '600 10.5px "Inter", "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    const pillW = Math.ceil(ctx.measureText(pillText).width) + 10;
    const pillH = 16;
    const headY = y - 12.0;

    const placed = this._selectPinPillRect(
      x,
      y,
      headY,
      pillW,
      pillH,
      w,
      h,
      true,
      -1,
      false
    );
    const pillX = placed[0];
    const pillY = placed[1];

    this._forceReserveLabelBox(x - 6.5, headY - 7.0, x + 6.5, y + 2.0);
    this._forceReserveLabelBox(pillX - 1, pillY - 1, pillX + pillW + 1, pillY + pillH + 1);

    this._drawTeardropPinAndPill(ctx, x, y, headY, pinColor, pillText, pillX, pillY, pillW, pillH, true);
    ctx.restore();
  }

  _drawTeardropPinAndPill(ctx, x, y, headY, pinColor, pillText, pillX, pillY, pillW, pillH, isProbe) {
    const r = isProbe ? 6.2 : 5.2;
    const cosA = 0.866;
    const sinA = 0.50;
    const leftX = x - r * cosA;
    const leftY = headY + r * sinA;
    const rightX = x + r * cosA;
    const rightY = headY + r * sinA;
    const ctrlY = y - (isProbe ? 4.4 : 3.8);

    // Selected probe outer double-ring halo (◎) centered on exact point (x, y)
    if (isProbe) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, 13.5, 0, TWO_PI);
      ctx.fillStyle = pinColor;
      ctx.globalAlpha = 0.22;
      ctx.fill();

      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(x, y, 8.2, 0, TWO_PI);
      ctx.strokeStyle = 'rgba(2, 6, 16, 0.88)';
      ctx.lineWidth = 3.2;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(x, y, 8.2, 0, TWO_PI);
      ctx.strokeStyle = pinColor;
      ctx.lineWidth = 1.9;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(x, y, 4.4, 0, TWO_PI);
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.92)';
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(x, headY, 9.8, 0, TWO_PI);
      ctx.fillStyle = pinColor;
      ctx.globalAlpha = 0.26;
      ctx.fill();
      ctx.restore();
    }

    // Teardrop pin body
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x - r * 0.36, ctrlY, leftX, leftY);
    ctx.arc(x, headY, r, Math.PI - 0.5236, 0.5236, false);
    ctx.quadraticCurveTo(x + r * 0.36, ctrlY, x, y);
    ctx.closePath();

    ctx.fillStyle = pinColor;
    ctx.fill();
    ctx.strokeStyle = '#020617';
    ctx.lineWidth = isProbe ? 2.0 : 1.5;
    ctx.stroke();

    if (isProbe) {
      ctx.beginPath();
      ctx.arc(x, headY, r - 0.6, 0, TWO_PI);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.84)';
      ctx.lineWidth = 1.0;
      ctx.stroke();
    }

    // Bright center dot inside pin head
    ctx.beginPath();
    ctx.arc(x, headY, isProbe ? 2.2 : 1.85, 0, TWO_PI);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();

    // Compact rounded pill label
    this._traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 4.5);
    ctx.fillStyle = isProbe ? 'rgba(6, 14, 28, 0.92)' : 'rgba(4, 9, 20, 0.82)';
    ctx.fill();
    ctx.strokeStyle = isProbe ? pinColor : 'rgba(148, 184, 232, 0.34)';
    ctx.lineWidth = isProbe ? 1.2 : 0.9;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.fillText(pillText, pillX + 5, pillY + pillH * 0.5 + 0.5);
  }

  _traceRoundedRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  _overlapsReserved(x0, y0, x1, y1) {
    const count = this._boxCount;
    const bx0 = this._boxX0;
    const by0 = this._boxY0;
    const bx1 = this._boxX1;
    const by1 = this._boxY1;

    for (let i = 0; i < count; i++) {
      if (x0 < bx1[i] && x1 > bx0[i] && y0 < by1[i] && y1 > by0[i]) {
        return true;
      }
    }
    return false;
  }

  /**
   * Unconditionally reserve a bounding box for high-priority overlays (probe, pressure centers).
   */
  _forceReserveLabelBox(x0, y0, x1, y1) {
    const count = this._boxCount;
    if (count < MAX_LABEL_BOXES) {
      this._boxX0[count] = x0;
      this._boxY0[count] = y0;
      this._boxX1[count] = x1;
      this._boxY1[count] = y1;
      this._boxCount = count + 1;
    }
  }

  /**
   * Check and reserve an axis-aligned label bounding box without allocating objects.
   * @returns {boolean} true if non-overlapping and reserved
   */
  _reserveLabelBox(x0, y0, x1, y1) {
    if (this._overlapsReserved(x0, y0, x1, y1)) {
      return false;
    }
    this._forceReserveLabelBox(x0, y0, x1, y1);
    return true;
  }
}
