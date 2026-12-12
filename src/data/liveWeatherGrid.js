/**
 * SoraFlow Earth — Open-Meteo 実況・72時間予想 東アジア広域格子データプロバイダ
 *
 * Open-Meteo マルチロケーション API（9x7 = 63地点、過去7日〜+4日）を一括取得し、
 * 時空間バイリニア補間＋境界フェザリングで全球 `SynopticField` とシームレスに統合する。
 * `SynopticField` と同一インターフェースを実装する。
 */

import { normalizeLon } from "../geo/projection.js";
import {
  MIN_OFFSET_HOURS,
  MAX_OFFSET_HOURS,
  getBaseSynopticTimeMs,
  buildPointSeries,
} from "./synopticModel.js";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const HOUR_MS = 3600 * 1000;
const JST_OFFSET_MS = 9 * HOUR_MS;
const CACHE_NAME = "soraflow-earth-data-v1";
const CACHE_REQ_URL = "https://soraflow.local/cache/open-meteo-east-asia-v1.json";

let memoryLiveCache = null;

function computeOpenMeteoExpiresAt(nowMs = Date.now()) {
  const hourFloor = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const thisHourUpdate = hourFloor + 10 * 60 * 1000;
  const target = nowMs < thisHourUpdate ? thisHourUpdate : thisHourUpdate + HOUR_MS;
  return Math.max(target, nowMs + 3 * 60 * 1000);
}

async function readCachedLivePayload(expectedLen, nowMs = Date.now()) {
  if (
    memoryLiveCache &&
    Array.isArray(memoryLiveCache.payload) &&
    memoryLiveCache.payload.length === expectedLen &&
    Number.isFinite(memoryLiveCache.expiresAt) &&
    nowMs < memoryLiveCache.expiresAt
  ) {
    return memoryLiveCache.payload;
  }
  try {
    if (typeof caches === "undefined" || !caches?.open) return null;
    const cache = await caches.open(CACHE_NAME);
    const matched = await cache.match(CACHE_REQ_URL);
    if (!matched) return null;
    const entry = await matched.json();
    if (
      entry &&
      Array.isArray(entry.payload) &&
      entry.payload.length === expectedLen &&
      Number.isFinite(entry.expiresAt) &&
      nowMs < entry.expiresAt
    ) {
      memoryLiveCache = {
        payload: entry.payload,
        fetchedAt: entry.fetchedAt || nowMs,
        expiresAt: entry.expiresAt,
      };
      return entry.payload;
    }
  } catch {
    // Ignore Cache Storage access restrictions
  }
  return null;
}

async function writeCachedLivePayload(entry) {
  memoryLiveCache = entry;
  try {
    if (typeof caches === "undefined" || !caches?.open || typeof Response === "undefined") return;
    const cache = await caches.open(CACHE_NAME);
    await cache.put(
      CACHE_REQ_URL,
      new Response(JSON.stringify(entry), {
        headers: { "Content-Type": "application/json" },
      })
    );
  } catch {
    // Ignore Cache Storage quota or private browsing errors
  }
}

export const GRID_LATS = Object.freeze([14, 21, 28, 35, 42, 49, 56]);
export const GRID_LONS = Object.freeze([105, 114, 123, 132, 141, 150, 159, 168, 177]);

const NUM_LATS = GRID_LATS.length; // 7
const NUM_LONS = GRID_LONS.length; // 9
const NUM_POINTS = NUM_LATS * NUM_LONS; // 63
const LAT_MIN = GRID_LATS[0];
const LAT_MAX = GRID_LATS[NUM_LATS - 1];
const LAT_STEP = 7;
const LON_MIN = GRID_LONS[0];
const LON_MAX = GRID_LONS[NUM_LONS - 1];
const LON_STEP = 9;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Open-Meteo の JST 時刻文字列 "YYYY-MM-DDTHH:MM" を UTC エポック ms に変換する。
 */
function parseJstIsoToUtcMs(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || "");
  if (!match) return NaN;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(match[4]);
  const mm = Number(match[5]);
  return Date.UTC(y, m - 1, d, hh, mm, 0) - JST_OFFSET_MS;
}

function safeNum(val, fallback) {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

/**
 * Open-Meteo 実況＋72h予想フィールドクラス。
 */
export class LiveWeatherField {
  #fallbackModel;
  #baseTimeMs;
  #startOffsetHours;
  #numHours;

  #uGrid;
  #vGrid;
  #mslpGrid;
  #tempGrid;
  #precipGrid;
  #cloudGrid;

  #events;
  #mslpSlice = new Float32Array(NUM_POINTS);
  #tmpSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
  #fbSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
  #seriesSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };

  /**
   * @param {object} config
   */
  constructor({
    fallbackModel,
    baseTimeMs,
    startOffsetHours,
    numHours,
    uGrid,
    vGrid,
    mslpGrid,
    tempGrid,
    precipGrid,
    cloudGrid,
  }) {
    this.#fallbackModel = fallbackModel;
    this.#baseTimeMs = baseTimeMs;
    this.#startOffsetHours = startOffsetHours;
    this.#numHours = numHours;
    this.#uGrid = uGrid;
    this.#vGrid = vGrid;
    this.#mslpGrid = mslpGrid;
    this.#tempGrid = tempGrid;
    this.#precipGrid = precipGrid;
    this.#cloudGrid = cloudGrid instanceof Float32Array ? cloudGrid : new Float32Array(numHours * NUM_POINTS);
    this.#events = this.#detectTimelineEvents();
  }

  get baseTimeMs() {
    return this.#baseTimeMs;
  }

  /**
   * Open-Meteo 東アジア 9x7 格子を取得し、`LiveWeatherField` を生成する。
   * 次回更新時刻まではブラウザキャッシュを再利用し、失敗時は日本語の説明付き `Error` を投げる。
   * @param {import("./synopticModel.js").SynopticField} fallbackModel
   * @param {{ forceRefresh?: boolean }} [options]
   * @returns {Promise<LiveWeatherField>}
   */
  static async fetchEastAsiaGrid(fallbackModel, options = {}) {
    const forceRefresh = Boolean(options?.forceRefresh);
    let payload = !forceRefresh ? await readCachedLivePayload(NUM_POINTS, Date.now()) : null;

    if (!payload) {
      const lats = [];
      const lons = [];
      for (let r = 0; r < NUM_LATS; r++) {
        for (let c = 0; c < NUM_LONS; c++) {
          lats.push(GRID_LATS[r]);
          lons.push(GRID_LONS[c]);
        }
      }

      const url =
        `https://api.open-meteo.com/v1/forecast` +
        `?latitude=${lats.join(",")}` +
        `&longitude=${lons.join(",")}` +
        `&past_days=7&forecast_days=4` +
        `&hourly=wind_speed_10m,wind_direction_10m,pressure_msl,temperature_2m,precipitation,cloud_cover` +
        `&wind_speed_unit=ms&timezone=Asia%2FTokyo`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);

      let response;
      try {
        response = await fetch(url, { signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        if (err && err.name === "AbortError") {
          throw new Error("ライブ気象データの取得がタイムアウトしました（10秒）。シナリオモードで継続します。");
        }
        throw new Error("ライブ気象サーバーへ接続できませんでした（ネットワーク未接続またはCORS制限）。");
      }
      clearTimeout(timer);

      if (!response.ok) {
        throw new Error(`ライブ気象APIがエラー応答を返しました (HTTP ${response.status})。`);
      }

      try {
        payload = await response.json();
      } catch {
        throw new Error("ライブ気象データのJSON解析に失敗しました。");
      }

      if (!Array.isArray(payload) || payload.length !== NUM_POINTS) {
        if (payload && payload.error) {
          throw new Error(`ライブ気象APIエラー: ${payload.reason || "不明なエラー"}`);
        }
        throw new Error("ライブ気象データの格子点数が契約形式（63地点）と一致しませんでした。");
      }

      const firstTimeCheck = payload[0]?.hourly?.time;
      if (!Array.isArray(firstTimeCheck) || firstTimeCheck.length < 24) {
        throw new Error("ライブ気象データの時系列配列が不足しています。");
      }

      const nowMs = Date.now();
      await writeCachedLivePayload({
        payload,
        fetchedAt: nowMs,
        expiresAt: computeOpenMeteoExpiresAt(nowMs),
      });
    }

    const firstHourly = payload[0]?.hourly;
    const timeArr = firstHourly?.time;
    if (!Array.isArray(timeArr) || timeArr.length < 24) {
      throw new Error("ライブ気象データの時系列配列が不足しています。");
    }

    const numHours = timeArr.length;
    const firstTimeMs = parseJstIsoToUtcMs(timeArr[0]);
    if (!Number.isFinite(firstTimeMs)) {
      throw new Error("ライブ気象データの時刻フォーマットが不正です。");
    }

    const baseTimeMs = fallbackModel?.baseTimeMs ?? getBaseSynopticTimeMs();
    const startOffsetHours = (firstTimeMs - baseTimeMs) / HOUR_MS;

    const totalSize = numHours * NUM_POINTS;
    const uGrid = new Float32Array(totalSize);
    const vGrid = new Float32Array(totalSize);
    const mslpGrid = new Float32Array(totalSize);
    const tempGrid = new Float32Array(totalSize);
    const precipGrid = new Float32Array(totalSize);
    const cloudGrid = new Float32Array(totalSize);

    for (let p = 0; p < NUM_POINTS; p++) {
      const hObj = payload[p]?.hourly;
      if (!hObj) {
        throw new Error(`ライブ気象データの格子点 #${p} が欠落しています。`);
      }
      const wsArr = hObj.wind_speed_10m || [];
      const wdArr = hObj.wind_direction_10m || [];
      const pArr = hObj.pressure_msl || [];
      const tArr = hObj.temperature_2m || [];
      const rArr = hObj.precipitation || [];
      const cArr = hObj.cloud_cover || [];

      let lastWs = 4.0;
      let lastWd = 270.0;
      let lastP = 1013.0;
      let lastT = 15.0;
      let lastR = 0.0;
      let lastC = 30.0;

      for (let h = 0; h < numHours; h++) {
        const ws = safeNum(wsArr[h], lastWs);
        const wd = safeNum(wdArr[h], lastWd);
        const mslp = safeNum(pArr[h], lastP);
        const temp = safeNum(tArr[h], lastT);
        const precip = Math.max(0, safeNum(rArr[h], lastR));
        const cloud = clamp(safeNum(cArr[h], precip > 0.1 ? Math.max(lastC, 80) : lastC), 0, 100);

        lastWs = ws;
        lastWd = wd;
        lastP = mslp;
        lastT = temp;
        lastR = precip;
        lastC = cloud;

        const rad = wd * DEG2RAD;
        const idx = h * NUM_POINTS + p;
        uGrid[idx] = -ws * Math.sin(rad);
        vGrid[idx] = -ws * Math.cos(rad);
        mslpGrid[idx] = mslp;
        tempGrid[idx] = temp;
        precipGrid[idx] = precip;
        cloudGrid[idx] = cloud;
      }
    }

    return new LiveWeatherField({
      fallbackModel,
      baseTimeMs,
      startOffsetHours,
      numHours,
      uGrid,
      vGrid,
      mslpGrid,
      tempGrid,
      precipGrid,
      cloudGrid,
    });
  }

  /**
   * 互換インターフェース（ライブフィールドではシナリオ切替なし）。
   */
  setScenario() {}

  getScenario() {
    return {
      id: "live",
      title: "ライブ気象実況＋72h予想",
      shortTitle: "ライブ実測＋72h予想",
      subtitle: "Open-Meteo 東アジア9×7格子（過去7日間〜+72時間予報）",
      events: this.#events,
    };
  }

  #interpGrid(grid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1) {
    const v0 =
      grid[off0 + p00] * w00 +
      grid[off0 + p10] * w10 +
      grid[off0 + p01] * w01 +
      grid[off0 + p11] * w11;
    const v1 =
      grid[off1 + p00] * w00 +
      grid[off1 + p10] * w10 +
      grid[off1 + p01] * w01 +
      grid[off1 + p11] * w11;
    return v0 * wt0 + v1 * wt1;
  }

  #sampleGridPoint(h0, h1, ht, r0, r1, rt, c0, c1, ct, out) {
    const p00 = r0 * NUM_LONS + c0;
    const p10 = r0 * NUM_LONS + c1;
    const p01 = r1 * NUM_LONS + c0;
    const p11 = r1 * NUM_LONS + c1;

    const w00 = (1 - ct) * (1 - rt);
    const w10 = ct * (1 - rt);
    const w01 = (1 - ct) * rt;
    const w11 = ct * rt;

    const off0 = h0 * NUM_POINTS;
    const off1 = h1 * NUM_POINTS;
    const wt0 = 1 - ht;
    const wt1 = ht;

    out.u = this.#interpGrid(this.#uGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
    out.v = this.#interpGrid(this.#vGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
    out.mslp = this.#interpGrid(this.#mslpGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
    out.temp = this.#interpGrid(this.#tempGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
    out.precip = this.#interpGrid(this.#precipGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
    out.cloudCover = this.#interpGrid(this.#cloudGrid, off0, off1, p00, p10, p01, p11, w00, w10, w01, w11, wt0, wt1);
  }

  /**
   * 高速ゼロアロケーション気象場サンプリング（東アジア内は実測格子、境界で全球背景モデルへ滑らかに接続）。
   */
  sampleFast(lonDeg, latDeg, offsetHours, level = "surface", out) {
    const target = out || this.#tmpSample;
    const lon = normalizeLon(lonDeg);
    const lat = clamp(latDeg, -89.9, 89.9);
    const t = clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);

    // 領域外はそのまま全球背景モデルを利用
    if (lon <= LON_MIN || lon >= LON_MAX || lat <= LAT_MIN || lat >= LAT_MAX) {
      return this.#fallbackModel.sampleFast(lonDeg, latDeg, t, level, target);
    }

    const wLon = smoothstep(LON_MIN, LON_MIN + 8, lon) * smoothstep(LON_MAX, LON_MAX - 8, lon);
    const wLat = smoothstep(LAT_MIN, LAT_MIN + 8, lat) * smoothstep(LAT_MAX, LAT_MAX - 8, lat);
    const liveWeight = wLon * wLat;

    // 時間軸補間インデックス
    const tFloat = clamp(t - this.#startOffsetHours, 0, this.#numHours - 1);
    const h0 = Math.floor(tFloat);
    const h1 = Math.min(this.#numHours - 1, h0 + 1);
    const ht = tFloat - h0;

    // 空間バイリニア補間インデックス
    const rFloat = clamp((lat - LAT_MIN) / LAT_STEP, 0, NUM_LATS - 1);
    const r0 = Math.floor(rFloat);
    const r1 = Math.min(NUM_LATS - 1, r0 + 1);
    const rt = rFloat - r0;

    const cFloat = clamp((lon - LON_MIN) / LON_STEP, 0, NUM_LONS - 1);
    const c0 = Math.floor(cFloat);
    const c1 = Math.min(NUM_LONS - 1, c0 + 1);
    const ct = cFloat - c0;

    this.#sampleGridPoint(h0, h1, ht, r0, r1, rt, c0, c1, ct, target);

    let lu = target.u;
    let lv = target.v;
    let lMslp = target.mslp;
    let lTemp = target.temp;
    let lPrecip = target.precip;
    let lCloud = target.cloudCover;

    // 上空高度（850/500/250 hPa）では、実測海面気圧勾配からの地衡風＋偏西風シアー＋時計回り転向を適用
    if (level !== "surface") {
      // 格子点上の気圧傾度 (hPa/deg) を中心差分で近似
      const cPrev = Math.max(0, c0);
      const cNext = Math.min(NUM_LONS - 1, c0 + 1);
      const rPrev = Math.max(0, r0);
      const rNext = Math.min(NUM_LATS - 1, r0 + 1);
      const off0 = h0 * NUM_POINTS;
      const off1 = h1 * NUM_POINTS;
      const wt0 = 1 - ht;
      const wt1 = ht;

      const pLeft =
        this.#mslpGrid[off0 + r0 * NUM_LONS + cPrev] * wt0 +
        this.#mslpGrid[off1 + r0 * NUM_LONS + cPrev] * wt1;
      const pRight =
        this.#mslpGrid[off0 + r0 * NUM_LONS + cNext] * wt0 +
        this.#mslpGrid[off1 + r0 * NUM_LONS + cNext] * wt1;
      const pBot =
        this.#mslpGrid[off0 + rPrev * NUM_LONS + c0] * wt0 +
        this.#mslpGrid[off1 + rPrev * NUM_LONS + c0] * wt1;
      const pTop =
        this.#mslpGrid[off0 + rNext * NUM_LONS + c0] * wt0 +
        this.#mslpGrid[off1 + rNext * NUM_LONS + c0] * wt1;

      const cosLat = Math.max(0.35, Math.cos(lat * DEG2RAD));
      const dpDx = cNext > cPrev ? (pRight - pLeft) / ((cNext - cPrev) * LON_STEP * cosLat) : 0;
      const dpDy = rNext > rPrev ? (pTop - pBot) / ((rNext - rPrev) * LAT_STEP) : 0;

      const kGeo = 8.2 / Math.max(0.38, Math.sin(lat * DEG2RAD));
      const ug = -dpDy * kGeo;
      const vg = dpDx * kGeo;

      // 中緯度偏西風ジェットバンド (32°N..42°N 付近)
      const jetBand = Math.exp(-((lat - 36.5) * (lat - 36.5)) / 145);

      if (level === "850hPa") {
        // 地上風を時計回りに約15°転向させつつ1.3倍＆地衡風ブレンド
        const cos15 = 0.966;
        const sin15 = 0.259;
        const rotU = lu * cos15 + lv * sin15;
        const rotV = -lu * sin15 + lv * cos15;
        lu = rotU * 0.72 + ug * 0.55 + 5.5 * jetBand;
        lv = rotV * 0.72 + vg * 0.55;
        lTemp -= 8.8;
      } else if (level === "500hPa") {
        lu = lu * 0.25 + ug * 1.15 + 21.0 * jetBand;
        lv = lv * 0.25 + vg * 1.15;
        lTemp -= 28.0;
      } else if (level === "250hPa") {
        lu = ug * 1.25 + 44.0 * jetBand + 8.0 * smoothstep(20, 40, lat);
        lv = vg * 1.25;
        lTemp -= 51.5;
      }
    }

    if (liveWeight < 0.9999) {
      const fb = this.#fallbackModel.sampleFast(lonDeg, latDeg, t, level, this.#fbSample);
      const w0 = 1 - liveWeight;
      target.u = lu * liveWeight + fb.u * w0;
      target.v = lv * liveWeight + fb.v * w0;
      target.mslp = lMslp * liveWeight + fb.mslp * w0;
      target.temp = lTemp * liveWeight + fb.temp * w0;
      target.precip = lPrecip * liveWeight + fb.precip * w0;
      target.cloudCover = clamp(lCloud * liveWeight + fb.cloudCover * w0, 0, 100);
    } else {
      target.u = lu;
      target.v = lv;
      target.mslp = lMslp;
      target.temp = lTemp;
      target.precip = lPrecip;
      target.cloudCover = clamp(lCloud, 0, 100);
    }

    target.speed = Math.hypot(target.u, target.v);
    return target;
  }

  sampleField(lonDeg, latDeg, offsetHours, level = "surface") {
    const res = this.sampleFast(lonDeg, latDeg, offsetHours, level, this.#tmpSample);
    const dirDeg = res.speed > 0.05 ? ((Math.atan2(-res.u, -res.v) * RAD2DEG + 360) % 360) : 0;
    return {
      u: res.u,
      v: res.v,
      speed: res.speed,
      dirDeg,
      mslp: res.mslp,
      temp: res.temp,
      precip: res.precip,
      cloudCover: res.cloudCover,
    };
  }

  #fillMslpSlice(offsetHours, sliceOut) {
    const tFloat = clamp(offsetHours - this.#startOffsetHours, 0, this.#numHours - 1);
    const h0 = Math.floor(tFloat);
    const h1 = Math.min(this.#numHours - 1, h0 + 1);
    const ht = tFloat - h0;
    const wt0 = 1 - ht;
    const off0 = h0 * NUM_POINTS;
    const off1 = h1 * NUM_POINTS;
    for (let p = 0; p < NUM_POINTS; p++) {
      sliceOut[p] = this.#mslpGrid[off0 + p] * wt0 + this.#mslpGrid[off1 + p] * ht;
    }
  }

  #findCentersInSlice(slice) {
    const centers = [];
    for (let r = 0; r < NUM_LATS; r++) {
      for (let c = 0; c < NUM_LONS; c++) {
        const val = slice[r * NUM_LONS + c];
        const isBorder = r === 0 || r === NUM_LATS - 1 || c === 0 || c === NUM_LONS - 1;
        let isMin = true;
        let isMax = true;
        let minNb = Infinity;
        let maxNb = -Infinity;

        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (nr < 0 || nr >= NUM_LATS || nc < 0 || nc >= NUM_LONS) continue;
            const nb = slice[nr * NUM_LONS + nc];
            if (nb <= val) isMin = false;
            if (nb >= val) isMax = false;
            if (nb < minNb) minNb = nb;
            if (nb > maxNb) maxNb = nb;
          }
        }

        // 境界点は明確な極値のみ採用し、内点は周囲との差が 1.0 hPa 以上ある極値を抽出
        const minProminence = isBorder ? 2.5 : 1.0;
        if (isMin && maxNb - val >= minProminence && val < 1014) {
          let lon = GRID_LONS[c];
          let lat = GRID_LATS[r];
          if (!isBorder) {
            const pL = slice[r * NUM_LONS + (c - 1)];
            const pR = slice[r * NUM_LONS + (c + 1)];
            const pD = slice[(r - 1) * NUM_LONS + c];
            const pU = slice[(r + 1) * NUM_LONS + c];
            const denomX = 2 * (pL - 2 * val + pR);
            const denomY = 2 * (pD - 2 * val + pU);
            if (denomX > 0.2) lon += clamp((pL - pR) / denomX, -0.45, 0.45) * LON_STEP;
            if (denomY > 0.2) lat += clamp((pD - pU) / denomY, -0.45, 0.45) * LAT_STEP;
          }
          const isTyphoon = lat < 33 && val < 982;
          centers.push({
            type: isTyphoon ? "T" : "L",
            labelJa: isTyphoon ? "台" : "低",
            lon,
            lat,
            mslp: Math.round(val),
          });
        } else if (isMax && val - minNb >= minProminence && val > 1016) {
          let lon = GRID_LONS[c];
          let lat = GRID_LATS[r];
          if (!isBorder) {
            const pL = slice[r * NUM_LONS + (c - 1)];
            const pR = slice[r * NUM_LONS + (c + 1)];
            const pD = slice[(r - 1) * NUM_LONS + c];
            const pU = slice[(r + 1) * NUM_LONS + c];
            const denomX = 2 * (pL - 2 * val + pR);
            const denomY = 2 * (pD - 2 * val + pU);
            if (denomX < -0.2) lon += clamp((pL - pR) / denomX, -0.45, 0.45) * LON_STEP;
            if (denomY < -0.2) lat += clamp((pD - pU) / denomY, -0.45, 0.45) * LAT_STEP;
          }
          centers.push({
            type: "H",
            labelJa: "高",
            lon,
            lat,
            mslp: Math.round(val),
          });
        }
      }
    }
    return centers;
  }

  /**
   * 実測・予想格子から高・低気圧中心を自動抽出し、日本語の総観解説を生成する。
   */
  getSynopticFeatures(offsetHours) {
    const t = clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);
    this.#fillMslpSlice(t, this.#mslpSlice);
    const centers = this.#findCentersInSlice(this.#mslpSlice);

    // 日本付近（123..150°E, 25..46°N）の概況を解析して自然な日本語サマリーを生成
    const tFloat = clamp(t - this.#startOffsetHours, 0, this.#numHours - 1);
    const hIdx = Math.round(tFloat);
    const off = hIdx * NUM_POINTS;

    let maxPrecipJapan = 0;
    let maxWindJapan = 0;
    let westP = 0;
    let eastP = 0;
    let wCount = 0;
    let eCount = 0;

    for (let r = 1; r <= 5; r++) {
      for (let c = 1; c <= 6; c++) {
        const idx = off + r * NUM_LONS + c;
        const p = this.#mslpGrid[idx];
        const precip = this.#precipGrid[idx];
        const ws = Math.hypot(this.#uGrid[idx], this.#vGrid[idx]);
        if (r >= 2 && r <= 4 && c >= 2 && c <= 5) {
          if (precip > maxPrecipJapan) maxPrecipJapan = precip;
          if (ws > maxWindJapan) maxWindJapan = ws;
        }
        if (c <= 2) {
          westP += p;
          wCount++;
        } else if (c >= 5) {
          eastP += p;
          eCount++;
        }
      }
    }

    const westEastDiff = wCount && eCount ? westP / wCount - eastP / eCount : 0;
    const lowNearJapan = centers.find(
      (c) => (c.type === "L" || c.type === "T") && c.lon >= 120 && c.lon <= 152 && c.lat >= 22 && c.lat <= 48
    );
    const highNearJapan = centers.find(
      (c) => c.type === "H" && c.lon >= 122 && c.lon <= 152 && c.lat >= 24 && c.lat <= 44
    );

    let patternTagJa = "ライブ実測＋72h予想";
    let summaryJa = "";

    if (westEastDiff >= 9.0) {
      patternTagJa = "西高東低・ライブ実況";
      summaryJa = `大陸側が高圧、北東海上側が低圧の西高東低の気圧配置（東西差 ${Math.round(
        westEastDiff
      )}hPa）。日本海側を中心に季節風が吹きやすい状況です。`;
    } else if (lowNearJapan && maxPrecipJapan >= 1.8) {
      patternTagJa = lowNearJapan.type === "T" ? "台風・熱帯擾乱接近" : "低気圧接近・雨模様";
      summaryJa = `日本付近に低気圧（${lowNearJapan.mslp}hPa）が解析され、周辺で最大 ${maxPrecipJapan.toFixed(
        1
      )}mm/h の降水域と強風（${maxWindJapan.toFixed(1)}m/s）を観測・予想しています。`;
    } else if (highNearJapan && maxPrecipJapan < 0.8) {
      patternTagJa = "高気圧圏内・安定";
      summaryJa = `日本付近は高気圧（${highNearJapan.mslp}hPa）の圏内にあり、広い範囲で風は穏やかで落ち着いた気圧配置です。`;
    } else {
      summaryJa = `Open-Meteo 東アジア格子（63地点）の実測・予想データ。日本周辺で最大風速 ${maxWindJapan.toFixed(
        1
      )}m/s、最大降水 ${maxPrecipJapan.toFixed(1)}mm/h を解析しています。`;
    }

    return {
      centers,
      fronts: [],
      summaryJa,
      patternTagJa,
      events: this.#events,
    };
  }

  #detectTimelineEvents() {
    const events = [];
    let deepestP = Infinity;
    let deepestH = 0;
    let peakWind = 0;
    let peakWindH = 0;
    let peakRain = 0;
    let peakRainH = 0;

    for (let h = MIN_OFFSET_HOURS; h <= MAX_OFFSET_HOURS; h += 6) {
      const tFloat = clamp(h - this.#startOffsetHours, 0, this.#numHours - 1);
      const hi = Math.round(tFloat);
      const off = hi * NUM_POINTS;
      for (let r = 2; r <= 4; r++) {
        for (let c = 2; c <= 5; c++) {
          const idx = off + r * NUM_LONS + c;
          const p = this.#mslpGrid[idx];
          const ws = Math.hypot(this.#uGrid[idx], this.#vGrid[idx]);
          const pr = this.#precipGrid[idx];
          if (p < deepestP) {
            deepestP = p;
            deepestH = h;
          }
          if (ws > peakWind) {
            peakWind = ws;
            peakWindH = h;
          }
          if (pr > peakRain) {
            peakRain = pr;
            peakRainH = h;
          }
        }
      }
    }

    if (Number.isFinite(deepestP) && deepestP < 1012) {
      events.push({
        offsetHours: deepestH,
        label: `最深低気圧 (${Math.round(deepestP)}hPa)`,
        severity: deepestP < 992 ? "alert" : "warn",
      });
    }
    if (peakWind > 10 && Math.abs(peakWindH - deepestH) >= 12) {
      events.push({
        offsetHours: peakWindH,
        label: `強風ピーク (${peakWind.toFixed(0)}m/s)`,
        severity: peakWind >= 18 ? "alert" : "warn",
      });
    }
    if (peakRain >= 2.0 && Math.abs(peakRainH - deepestH) >= 12 && Math.abs(peakRainH - peakWindH) >= 12) {
      events.push({
        offsetHours: peakRainH,
        label: `降水ピーク (${peakRain.toFixed(1)}mm/h)`,
        severity: peakRain >= 8 ? "warn" : "info",
      });
    }
    events.push({
      offsetHours: 0,
      label: "現在時刻（実況境界）",
      severity: "info",
    });

    events.sort((a, b) => a.offsetHours - b.offsetHours);
    return events;
  }

  samplePointSeries(lonDeg, latDeg, level = "surface", stepHours = 2) {
    return buildPointSeries(this, this.#seriesSample, lonDeg, latDeg, level, stepHours);
  }
}
