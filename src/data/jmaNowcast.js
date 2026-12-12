/**
 * SoraFlow Earth — 気象庁 高解像度降水ナウキャスト (hrpns) & 降水短時間予報 (rasrf) クライアント
 *
 * 気象庁防災情報 CDN (`Access-Control-Allow-Origin: *`) から 5分刻み (-180分〜+60分) の
 * 雨雲レーダータイルおよび短時間予報 (+1h〜+15h) タイルを取得し、4x4 モザイク (1024x1024) として
 * 3D 地球儀投影・地点ピン・シークバー折れ線グラフへ供給する。
 */

import { normalizeLon } from '../geo/projection.js';

const NOWCAST_N1_URL = 'https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json';
const NOWCAST_N2_URL = 'https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N2.json';
const RASRF_URL = 'https://www.jma.go.jp/bosai/jmatile/data/rasrf/targetTimes.json';

const HOUR_MS = 3600000;
const MIN_MS = 60000;
const JST_OFFSET_MS = 9 * HOUR_MS;
const REFRESH_INTERVAL_MS = 5 * MIN_MS;
const FETCH_TIMEOUT_MS = 8000;
const MAX_CONCURRENT_TILES = 8;
const MAX_ATLAS_CACHE = 36;
const NOWCAST_STORAGE_KEY = 'soraflow-jma-nowcast-v1';

let memoryNowcastCache = null;

function computeNowcastExpiresAt(latestAnalysisUtcMs, frames, nowMs = Date.now()) {
  const maxOffsetMin =
    Array.isArray(frames) && frames.length > 0 ? frames[frames.length - 1].offsetMinutes : 0;
  if (maxOffsetMin < 60) {
    return nowMs + 45000;
  }
  const candidate = Number.isFinite(latestAnalysisUtcMs)
    ? latestAnalysisUtcMs + 6 * MIN_MS + 15000
    : nowMs + REFRESH_INTERVAL_MS;
  return Math.min(Math.max(candidate, nowMs + 60000), nowMs + 10 * MIN_MS);
}

function readCachedNowcast(nowMs = Date.now()) {
  if (
    memoryNowcastCache &&
    memoryNowcastCache.available &&
    Array.isArray(memoryNowcastCache.frames) &&
    memoryNowcastCache.frames.length > 0 &&
    Number.isFinite(memoryNowcastCache.expiresAt) &&
    nowMs < memoryNowcastCache.expiresAt
  ) {
    return { ...memoryNowcastCache, fromCache: true };
  }
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage?.getItem(NOWCAST_STORAGE_KEY) : null;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      parsed.available &&
      Array.isArray(parsed.frames) &&
      parsed.frames.length > 0 &&
      Number.isFinite(parsed.expiresAt) &&
      nowMs < parsed.expiresAt
    ) {
      memoryNowcastCache = parsed;
      return { ...parsed, fromCache: true };
    }
  } catch {
    // Ignore localStorage restrictions or malformed cache entries
  }
  return null;
}

function writeCachedNowcast(entry) {
  memoryNowcastCache = entry;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(NOWCAST_STORAGE_KEY, JSON.stringify(entry));
    }
  } catch {
    // Ignore localStorage quota or private browsing errors
  }
}

// JMA Radar Coverage Domain (Japan & surrounding seas)
export const NOWCAST_LON_MIN = 114.0;
export const NOWCAST_LON_MAX = 155.0;
export const NOWCAST_LAT_MIN = 14.0;
export const NOWCAST_LAT_MAX = 48.0;

// Standard JMA High-Resolution Precipitation Nowcast palette -> representative mm/h
const JMA_RADAR_PALETTE = [
  [242, 242, 255, 0.5],  // ~1 mm/h未満 (極微弱・水色白)
  [160, 210, 255, 1.5],  // 1-5 mm/h (水色)
  [33, 140, 255, 4.0],   // 5-10 mm/h (青)
  [0, 65, 255, 8.0],     // 10-20 mm/h (濃青)
  [250, 245, 0, 15.0],   // 20-30 mm/h (黄)
  [255, 153, 0, 25.0],   // 30-50 mm/h (橙)
  [255, 40, 0, 42.0],    // 50-80 mm/h (赤)
  [180, 0, 104, 65.0],   // 80+ mm/h (紫)
];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function tileXToLon(x, z) {
  return (x / (1 << z)) * 360 - 180;
}

function tileYToLat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / (1 << z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function lonToTileXFloat(lon, z) {
  return ((lon + 180) / 360) * (1 << z);
}

function latToTileYFloat(lat, z) {
  const latRad = (clamp(lat, -85.05, 85.05) * Math.PI) / 180;
  return (
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) * 0.5) *
    (1 << z)
  );
}

/**
 * 気象庁タイムスタンプ "YYYYMMDDHHmmss" (UTC) を UTC エポックミリ秒へ変換する。
 * @param {string} str
 * @returns {number}
 */
export function parseJmaTimestampUtcMs(str) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(str || '').trim());
  if (!m) return NaN;
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

/**
 * ナウキャスト時刻 (UTC ms) を JST 表示オブジェクトへ整形する。
 * @param {number} utcMs
 * @param {number} latestAnalysisUtcMs
 */
export function formatNowcastJst(utcMs, latestAnalysisUtcMs) {
  const safeUtc = Number.isFinite(utcMs) ? utcMs : Date.now();
  const safeBase = Number.isFinite(latestAnalysisUtcMs) ? latestAnalysisUtcMs : safeUtc;
  const d = new Date(safeUtc + JST_OFFSET_MS);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');

  const diffMin = Math.round((safeUtc - safeBase) / MIN_MS);
  let offsetTagJa;
  if (Math.abs(diffMin) < 1) {
    offsetTagJa = '最新実況';
  } else if (diffMin < 0) {
    offsetTagJa = `${diffMin}分 実況`;
  } else {
    offsetTagJa = `+${diffMin}分 予測`;
  }

  return {
    dateTimeJa: `${mm}/${dd} ${hh}:${mi} JST`,
    shortDateJa: `${mm}/${dd}`,
    timeOnlyJa: `${hh}:${mi}`,
    offsetTagJa,
    offsetMinutes: diffMin,
  };
}

/**
 * 気象庁レーダー PNG の RGBA 値を概算降水量 (mm/h) へ逆変換する。
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a
 * @returns {number}
 */
export function decodeJmaRadarRgbaToMm(r, g, b, a) {
  if (a < 24) return 0;
  let bestDist = Infinity;
  let bestMm = 0.5;
  for (let i = 0; i < JMA_RADAR_PALETTE.length; i += 1) {
    const p = JMA_RADAR_PALETTE[i];
    const dr = r - p[0];
    const dg = g - p[1];
    const db = b - p[2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestMm = p[3];
    }
  }
  return bestMm;
}

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'default' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 気象庁高解像度降水ナウキャスト (N1/N2) と降水短時間予報 (rasrf) の時刻一覧を取得する。
 * 次回5分更新予定時刻まではローカルキャッシュを使用し、常に非例外で状態オブジェクトを返す。
 * @param {{ forceRefresh?: boolean }} [options]
 */
export async function fetchNowcastTimelines(options = {}) {
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh) {
    const cached = readCachedNowcast(Date.now());
    if (cached) return cached;
  }

  const fallbackBase = Math.floor(Date.now() / (5 * MIN_MS)) * (5 * MIN_MS);

  const [n1Res, n2Res, rasrfRes] = await Promise.allSettled([
    fetchJsonWithTimeout(NOWCAST_N1_URL),
    fetchJsonWithTimeout(NOWCAST_N2_URL),
    fetchJsonWithTimeout(RASRF_URL),
  ]);

  const n1Raw = n1Res.status === 'fulfilled' && Array.isArray(n1Res.value) ? n1Res.value : [];
  const n2Raw = n2Res.status === 'fulfilled' && Array.isArray(n2Res.value) ? n2Res.value : [];
  const rasrfRaw =
    rasrfRes.status === 'fulfilled' && Array.isArray(rasrfRes.value) ? rasrfRes.value : [];

  if (n1Raw.length === 0 && n2Raw.length === 0) {
    return {
      available: false,
      reasonJa: '気象庁ナウキャスト時刻表を取得できませんでした（オフラインまたは通信制限）。',
      latestAnalysisUtcMs: fallbackBase,
      frames: [],
      extendedFrames: [],
      fetchedAt: Date.now(),
    };
  }

  let latestAnalysisUtcMs = -Infinity;
  const nowcMap = new Map();

  const ingestNowc = (entry, isAnalysisSource) => {
    if (!entry || !Array.isArray(entry.elements) || !entry.elements.includes('hrpns')) return;
    const validUtcMs = parseJmaTimestampUtcMs(entry.validtime);
    const baseUtcMs = parseJmaTimestampUtcMs(entry.basetime);
    if (!Number.isFinite(validUtcMs) || !Number.isFinite(baseUtcMs)) return;

    if (isAnalysisSource && validUtcMs > latestAnalysisUtcMs) {
      latestAnalysisUtcMs = validUtcMs;
    }

    const prev = nowcMap.get(entry.validtime);
    if (!prev || baseUtcMs > prev.baseUtcMs) {
      nowcMap.set(entry.validtime, {
        kind: 'hrpns',
        basetime: entry.basetime,
        validtime: entry.validtime,
        baseUtcMs,
        validUtcMs,
      });
    }
  };

  for (const item of n1Raw) ingestNowc(item, true);
  for (const item of n2Raw) ingestNowc(item, false);

  if (!Number.isFinite(latestAnalysisUtcMs)) {
    for (const item of nowcMap.values()) {
      if (item.baseUtcMs > latestAnalysisUtcMs) latestAnalysisUtcMs = item.baseUtcMs;
    }
  }
  if (!Number.isFinite(latestAnalysisUtcMs)) {
    latestAnalysisUtcMs = fallbackBase;
  }

  const frames = [];
  for (const item of nowcMap.values()) {
    const offsetMinutes = Math.round((item.validUtcMs - latestAnalysisUtcMs) / MIN_MS);
    if (offsetMinutes >= -190 && offsetMinutes <= 70) {
      frames.push({
        kind: 'hrpns',
        basetime: item.basetime,
        validtime: item.validtime,
        baseUtcMs: item.baseUtcMs,
        validUtcMs: item.validUtcMs,
        offsetMinutes,
        isForecast: item.validUtcMs > latestAnalysisUtcMs,
      });
    }
  }
  frames.sort((a, b) => a.validUtcMs - b.validUtcMs);

  const maxNowcastValidMs =
    frames.length > 0 ? frames[frames.length - 1].validUtcMs : latestAnalysisUtcMs;

  // Deduplicate rasrf keeping the latest basetime per validtime beyond hrpns horizon
  const rasrfMap = new Map();
  for (const entry of rasrfRaw) {
    if (!entry || !Array.isArray(entry.elements) || !entry.elements.includes('rasrf')) continue;
    const validUtcMs = parseJmaTimestampUtcMs(entry.validtime);
    const baseUtcMs = parseJmaTimestampUtcMs(entry.basetime);
    if (!Number.isFinite(validUtcMs) || !Number.isFinite(baseUtcMs)) continue;
    if (validUtcMs <= maxNowcastValidMs) continue;

    const prev = rasrfMap.get(entry.validtime);
    if (!prev || baseUtcMs > prev.baseUtcMs) {
      rasrfMap.set(entry.validtime, {
        kind: 'rasrf',
        basetime: entry.basetime,
        validtime: entry.validtime,
        baseUtcMs,
        validUtcMs,
        offsetMinutes: Math.round((validUtcMs - latestAnalysisUtcMs) / MIN_MS),
        isForecast: true,
      });
    }
  }

  const extendedFrames = frames.concat(
    Array.from(rasrfMap.values()).sort((a, b) => a.validUtcMs - b.validUtcMs)
  );

  const fetchedAt = Date.now();
  const expiresAt = computeNowcastExpiresAt(latestAnalysisUtcMs, frames, fetchedAt);
  const result = {
    available: frames.length > 0,
    reasonJa: frames.length > 0 ? '' : '有効なナウキャスト時刻データが見つかりません。',
    latestAnalysisUtcMs,
    frames,
    extendedFrames,
    fetchedAt,
    expiresAt,
  };
  if (result.available) {
    writeCachedNowcast(result);
  }
  return result;
}

function buildTileWindow(camera) {
  // Default full-Japan 4x4 mosaic at z=5 (lon 112.5..157.5, lat 11.18..48.92)
  const scale = Number(camera?.scaleFactor) || 1;
  const camLon = Number.isFinite(camera?.lon) ? normalizeLon(camera.lon) : 139.2;
  const camLat = Number.isFinite(camera?.lat) ? camera.lat : 34.88;

  if (
    scale >= 1.55 &&
    camLon >= 118 &&
    camLon <= 152 &&
    camLat >= 18 &&
    camLat <= 48
  ) {
    const z = 6;
    const cx = lonToTileXFloat(camLon, z);
    const cy = latToTileYFloat(camLat, z);
    const xMin = clamp(Math.floor(cx - 2), 52, 56);
    const yMin = clamp(Math.floor(cy - 2), 22, 26);
    return { z, xMin, xMax: xMin + 3, yMin, yMax: yMin + 3 };
  }

  return { z: 5, xMin: 26, xMax: 29, yMin: 11, yMax: 14 };
}

function buildTileUrl(frame, z, x, y) {
  if (frame.kind === 'rasrf') {
    return `https://www.jma.go.jp/bosai/jmatile/data/rasrf/${frame.basetime}/none/${frame.validtime}/surf/rasrf/${z}/${x}/${y}.png`;
  }
  return `https://www.jma.go.jp/bosai/jmatile/data/nowc/${frame.basetime}/none/${frame.validtime}/surf/hrpns/${z}/${x}/${y}.png`;
}

/**
 * 気象庁ナウキャスト / 短時間予報の 4x4 タイルアトラス管理クラス。
 * アンチフリッカー LRU キャッシュ・同時接続数制限・CORS安全ピクセル抽出を備える。
 */
export class NowcastTileManager {
  /**
   * @param {{ onUpdate?: () => void }} [options]
   */
  constructor(options = {}) {
    this.onUpdate = options.onUpdate || null;
    this.available = false;
    this.reasonJa = '気象庁ナウキャストを確認中…';
    this.latestAnalysisUtcMs = Math.floor(Date.now() / (5 * MIN_MS)) * (5 * MIN_MS);
    this.frames = [];
    this.extendedFrames = [];
    this.fetchedAt = 0;
    this.expiresAt = 0;

    this._atlasCache = new Map(); // key -> atlas
    this._inFlightAtlases = new Set();
    this._lastReadyAtlas = null;
    this._queue = [];
    this._activeDownloads = 0;
    this._initPromise = null;
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doRefresh().finally(() => {
      this._initPromise = null;
    });
    return this._initPromise;
  }

  async ensureFresh() {
    if (!this.fetchedAt || Date.now() >= this.expiresAt) {
      return this.init();
    }
    return {
      available: this.available,
      latestAnalysisUtcMs: this.latestAnalysisUtcMs,
      frames: this.frames,
      extendedFrames: this.extendedFrames,
    };
  }

  async _doRefresh() {
    const res = await fetchNowcastTimelines();
    this.available = Boolean(res.available);
    this.reasonJa = res.reasonJa || '';
    this.latestAnalysisUtcMs = res.latestAnalysisUtcMs;
    this.frames = res.frames || [];
    this.extendedFrames = res.extendedFrames || [];
    this.fetchedAt = res.fetchedAt || Date.now();
    this.expiresAt = res.expiresAt || (this.fetchedAt + REFRESH_INTERVAL_MS);
    this.onUpdate?.();
    return res;
  }

  getTimeBoundsMinutes() {
    if (this.frames.length >= 2) {
      return {
        min: this.frames[0].offsetMinutes,
        max: this.frames[this.frames.length - 1].offsetMinutes,
      };
    }
    return { min: -180, max: 60 };
  }

  /**
   * offsetMinutes に最も近いフレームを取得し、必要に応じて前フレームを返してチラつきを防ぐ。
   * @param {number} offsetMinutes
   * @param {object} camera
   * @param {{ prefetch?: boolean }} [opts]
   */
  requestAtlasForMinutes(offsetMinutes, camera, opts = {}) {
    if (!this.available || this.frames.length === 0) return null;
    const idx = this._findNearestIndex(this.frames, this.latestAnalysisUtcMs + offsetMinutes * MIN_MS);
    if (idx < 0) return null;
    return this._requestFrameIndex(this.frames, idx, camera, opts);
  }

  /**
   * 任意の UTC 時刻に対応するナウキャスト/短時間予報アトラスを取得する。
   * @param {number} utcMs
   * @param {object} camera
   * @param {{ allowExtended?: boolean, prefetch?: boolean }} [opts]
   */
  requestAtlasForUtcMs(utcMs, camera, opts = {}) {
    if (!this.available) return null;
    const list = opts.allowExtended && this.extendedFrames.length > 0 ? this.extendedFrames : this.frames;
    if (list.length === 0) return null;

    const minUtc = list[0].validUtcMs - 10 * MIN_MS;
    const maxUtc = list[list.length - 1].validUtcMs + 35 * MIN_MS;
    if (utcMs < minUtc || utcMs > maxUtc) return null;

    const idx = this._findNearestIndex(list, utcMs);
    if (idx < 0) return null;
    return this._requestFrameIndex(list, idx, camera, opts);
  }

  _findNearestIndex(list, targetUtcMs) {
    if (!list || list.length === 0) return -1;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < list.length; i += 1) {
      const d = Math.abs(list[i].validUtcMs - targetUtcMs);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  _requestFrameIndex(list, idx, camera, opts) {
    const frame = list[idx];
    const win = buildTileWindow(camera);
    const key = `${frame.kind}:${frame.basetime}:${frame.validtime}:${win.z}:${win.xMin}:${win.yMin}`;

    const cached = this._atlasCache.get(key);
    if (cached) {
      // Touch LRU
      this._atlasCache.delete(key);
      this._atlasCache.set(key, cached);
      this._lastReadyAtlas = cached;
      if (opts.prefetch) {
        this._prefetchNeighbors(list, idx, camera);
      }
      return cached;
    }

    if (!this._inFlightAtlases.has(key)) {
      this._loadAtlas(key, frame, win);
    }

    if (opts.prefetch) {
      this._prefetchNeighbors(list, idx, camera);
    }

    // Fallback to nearest complete atlas at same validtime (e.g. z=5 while z=6 loads) or closest time
    return this._findFallbackAtlas(frame.validUtcMs) || this._lastReadyAtlas;
  }

  _prefetchNeighbors(list, idx, camera) {
    const win = buildTileWindow(camera);
    for (let step = 1; step <= 2; step += 1) {
      const nIdx = idx + step;
      if (nIdx >= list.length) break;
      const nf = list[nIdx];
      const nKey = `${nf.kind}:${nf.basetime}:${nf.validtime}:${win.z}:${win.xMin}:${win.yMin}`;
      if (!this._atlasCache.has(nKey) && !this._inFlightAtlases.has(nKey)) {
        this._loadAtlas(nKey, nf, win);
      }
    }
  }

  _findFallbackAtlas(targetUtcMs) {
    let best = null;
    let bestDist = 4 * HOUR_MS;
    for (const atlas of this._atlasCache.values()) {
      if (!atlas || !atlas.isComplete) continue;
      const dist = Math.abs(atlas.validUtcMs - targetUtcMs);
      if (dist < bestDist) {
        bestDist = dist;
        best = atlas;
      }
    }
    return best;
  }

  _loadAtlas(key, frame, win) {
    this._inFlightAtlases.add(key);

    const cols = win.xMax - win.xMin + 1;
    const rows = win.yMax - win.yMin + 1;
    const width = cols * 256;
    const height = rows * 256;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      this._inFlightAtlases.delete(key);
      return;
    }

    const totalTiles = cols * rows;
    let remaining = totalTiles;

    const finalize = () => {
      this._inFlightAtlases.delete(key);
      let pixels = null;
      try {
        pixels = ctx.getImageData(0, 0, width, height).data;
      } catch {
        // Guard against any unexpected CORS canvas taint
        return;
      }

      const atlas = {
        key,
        kind: frame.kind,
        basetime: frame.basetime,
        validtime: frame.validtime,
        validUtcMs: frame.validUtcMs,
        offsetMinutes: frame.offsetMinutes,
        isForecast: frame.isForecast,
        z: win.z,
        xMin: win.xMin,
        xMax: win.xMax,
        yMin: win.yMin,
        yMax: win.yMax,
        lonMin: tileXToLon(win.xMin, win.z),
        lonMax: tileXToLon(win.xMax + 1, win.z),
        latMax: tileYToLat(win.yMin, win.z),
        latMin: tileYToLat(win.yMax + 1, win.z),
        width,
        height,
        pixels,
        isComplete: true,
      };

      if (this._atlasCache.size >= MAX_ATLAS_CACHE) {
        const oldestKey = this._atlasCache.keys().next().value;
        if (oldestKey !== undefined) {
          this._atlasCache.delete(oldestKey);
        }
      }
      this._atlasCache.set(key, atlas);
      this._lastReadyAtlas = atlas;
      this.onUpdate?.();
    };

    for (let ry = 0; ry < rows; ry += 1) {
      const ty = win.yMin + ry;
      for (let rx = 0; rx < cols; rx += 1) {
        const tx = win.xMin + rx;
        const url = buildTileUrl(frame, win.z, tx, ty);
        const dx = rx * 256;
        const dy = ry * 256;
        this._enqueueTile(url, (img) => {
          if (img) {
            try {
              ctx.drawImage(img, dx, dy, 256, 256);
            } catch {
              // Ignore malformed image
            }
          }
          remaining -= 1;
          if (remaining === 0) {
            finalize();
          }
        });
      }
    }
  }

  _enqueueTile(url, done) {
    this._queue.push({ url, done });
    this._drainQueue();
  }

  _drainQueue() {
    while (this._activeDownloads < MAX_CONCURRENT_TILES && this._queue.length > 0) {
      const job = this._queue.shift();
      this._activeDownloads += 1;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        this._activeDownloads -= 1;
        job.done(ok ? img : null);
        this._drainQueue();
      };
      img.onload = () => finish(true);
      img.onerror = () => finish(false);
      img.src = job.url;
    }
  }

  /**
   * ロード済みアトラスの指定緯度経度におけるレーダー降水量 (mm/h) をサンプリングする。
   * 範囲外または未ロード時は `null` を返す。
   * @param {number} lon
   * @param {number} lat
   * @param {object|null} atlas
   * @returns {number|null}
   */
  sampleMmAt(lon, lat, atlas) {
    if (!atlas || !atlas.pixels) return null;
    const normLon = normalizeLon(lon);
    if (
      normLon < NOWCAST_LON_MIN ||
      normLon > NOWCAST_LON_MAX ||
      lat < NOWCAST_LAT_MIN ||
      lat > NOWCAST_LAT_MAX
    ) {
      return null;
    }
    if (
      normLon < atlas.lonMin ||
      normLon > atlas.lonMax ||
      lat < atlas.latMin ||
      lat > atlas.latMax
    ) {
      return null;
    }

    const fx = lonToTileXFloat(normLon, atlas.z) - atlas.xMin;
    const fy = latToTileYFloat(lat, atlas.z) - atlas.yMin;
    const px = Math.floor(fx * 256);
    const py = Math.floor(fy * 256);
    if (px < 0 || px >= atlas.width || py < 0 || py >= atlas.height) {
      return null;
    }

    const idx = (py * atlas.width + px) << 2;
    const data = atlas.pixels;
    return decodeJmaRadarRgbaToMm(data[idx], data[idx + 1], data[idx + 2], data[idx + 3]);
  }

  /**
   * 選択地点の 5分刻み (-180..+60分) 時系列を生成する。
   * キャッシュ済みレーダーの降水量と気象フィールドの気温・風を融合する。
   */
  sampleNowcastSeriesAt(lon, lat, fallbackField, synopticBaseMs, level = 'surface') {
    const list = this.frames.length > 0 ? this.frames : [];
    const baseMs = Number.isFinite(synopticBaseMs) ? synopticBaseMs : this.latestAnalysisUtcMs;
    const out = [];

    if (list.length === 0) {
      for (let m = -180; m <= 60; m += 5) {
        const utcMs = this.latestAnalysisUtcMs + m * MIN_MS;
        const offH = clamp((utcMs - baseMs) / HOUR_MS, -168, 72);
        const s = fallbackField?.sampleField?.(lon, lat, offH, level);
        out.push({
          offsetHours: m / 60,
          offsetMinutes: m,
          validUtcMs: utcMs,
          temp: s?.temp ?? 15,
          precip: s?.precip ?? 0,
          speed: s?.speed ?? 0,
          mslp: s?.mslp ?? 1013,
        });
      }
      return out;
    }

    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      const offH = clamp((f.validUtcMs - baseMs) / HOUR_MS, -168, 72);
      const s = fallbackField?.sampleField?.(lon, lat, offH, level);
      const winZ5Key = `${f.kind}:${f.basetime}:${f.validtime}:5:26:11`;
      let atlas = this._atlasCache.get(winZ5Key) || null;
      if (!atlas) {
        const suffix = `${f.kind}:${f.basetime}:${f.validtime}:`;
        for (const [k, a] of this._atlasCache.entries()) {
          if (k.startsWith(suffix)) {
            const mmCheck = this.sampleMmAt(lon, lat, a);
            if (mmCheck !== null) {
              atlas = a;
              break;
            }
          }
        }
      }
      const radarMm = atlas ? this.sampleMmAt(lon, lat, atlas) : null;
      out.push({
        offsetHours: f.offsetMinutes / 60,
        offsetMinutes: f.offsetMinutes,
        validUtcMs: f.validUtcMs,
        temp: s?.temp ?? 15,
        precip: radarMm !== null ? radarMm : (s?.precip ?? 0),
        speed: s?.speed ?? 0,
        mslp: s?.mslp ?? 1013,
      });
    }
    return out;
  }

  destroy() {
    this._queue = [];
    this._atlasCache.clear();
    this._inFlightAtlases.clear();
    this._lastReadyAtlas = null;
  }
}
