/**
 * SoraFlow Earth — 東アジア・全球 総観気象モデル（10日間: -168h 〜 +72h）
 *
 * 地衡風・傾度風・エクマン摩擦流入・プラネタリー偏西風/ジェット気流・貿易風、
 * および移動する高気圧/低気圧/台風/前線帯を物理整合的に計算する。
 * `sampleFast` は描画ループ内で毎フレーム数万回呼ばれるため完全ゼロアロケーション設計。
 */

import { normalizeLon } from "../geo/projection.js";

export const MIN_OFFSET_HOURS = -168;
export const MAX_OFFSET_HOURS = 72;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const HOUR_MS = 3600 * 1000;
const JST_OFFSET_MS = 9 * HOUR_MS;
const THREE_HOURS_MS = 3 * HOUR_MS;

export const ALTITUDE_LEVELS = Object.freeze([
  Object.freeze({ id: "surface", label: "地上 10m", shortLabel: "地上", hpaLabel: "Sfc" }),
  Object.freeze({ id: "850hPa", label: "850 hPa (~1.5km)", shortLabel: "850hPa", hpaLabel: "850" }),
  Object.freeze({ id: "500hPa", label: "500 hPa (~5.5km)", shortLabel: "500hPa", hpaLabel: "500" }),
  Object.freeze({ id: "250hPa", label: "250 hPa ジェット気流", shortLabel: "250hPa", hpaLabel: "250" }),
]);

export const OVERLAY_MODES = Object.freeze([
  Object.freeze({ id: "cloud_precip", label: "雲・降水", unit: "mm/h" }),
  Object.freeze({ id: "temp", label: "気温", unit: "°C" }),
  Object.freeze({ id: "wind", label: "風速", unit: "m/s" }),
  Object.freeze({ id: "mslp", label: "海面気圧", unit: "hPa" }),
  Object.freeze({ id: "none", label: "昼夜のみ", unit: "" }),
]);

/** 既定のマップ前景オーバーレイ */
export const DEFAULT_OVERLAY_MODE = "cloud_precip";

const COMPASS_16_JA = Object.freeze([
  "北", "北北東", "北東", "東北東",
  "東", "東南東", "南東", "南南東",
  "南", "南南西", "南西", "西南西",
  "西", "西北西", "北西", "北北西",
]);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * 雲のもこもことした有機的テクスチャ用の多周波ビローノイズ（戻り値 [-1, 1]）。
 * 経度方向は整数波数のみを使うため ±180° で連続。ドメインワープで円形の塗りつぶしを避ける。
 * 偏西風に乗ってゆっくり東へ流れるよう時間 t (h) で位相が移動する。完全ゼロアロケーション。
 * @param {number} lonDeg
 * @param {number} latDeg
 * @param {number} [t=0] offsetHours
 * @returns {number}
 */
export function cloudBillowNoise(lonDeg, latDeg, t = 0) {
  const tt = Number.isFinite(t) ? t : 0;
  const x = lonDeg * DEG2RAD - tt * 0.0035;
  const y = latDeg * DEG2RAD;
  const n1 = Math.sin(7 * x + 9 * y + 0.6) * Math.cos(5 * x - 11 * y + 1.3);
  const n2 = Math.sin(17 * x - 21 * y + 1.8 * n1 + tt * 0.05 + 2.1) * Math.cos(13 * x + 19 * y - 0.7);
  const n3 = Math.sin(37 * x + 41 * y + 1.2 * n2 - tt * 0.08) * Math.sin(29 * x - 47 * y + 1.9);
  const n4 = Math.sin(73 * x - 83 * y + 2.0 * n3 + tt * 0.11);
  const n = 1.7 * (0.5 * n1 + 0.3 * n2 + 0.15 * n3) + 0.12 * n4;
  return n < -1 ? -1 : n > 1 ? 1 : n;
}

/**
 * 最新の 3時間ごと JST 総観時刻 (00/03/06/09/12/15/18/21 JST) の UTC エポック ms を返す。
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
export function getBaseSynopticTimeMs(nowMs = Date.now()) {
  const jstMs = nowMs + JST_OFFSET_MS;
  const flooredJst = Math.floor(jstMs / THREE_HOURS_MS) * THREE_HOURS_MS;
  return flooredJst - JST_OFFSET_MS;
}

/**
 * baseTimeMs + offsetHours を JST 表示用オブジェクトへ整形する。
 * OS タイムゾーンに依存せず常に日本標準時 (UTC+9) を返す。
 * @param {number} baseTimeMs
 * @param {number} offsetHours
 */
export function formatJstTimestamp(baseTimeMs, offsetHours) {
  const safeHours = Number.isFinite(offsetHours) ? offsetHours : 0;
  const roundedOffset = Math.round(safeHours);
  const snappedMinutes = Math.round(safeHours * 6) * 10;
  const targetJstMs = baseTimeMs + snappedMinutes * 60000 + JST_OFFSET_MS;
  const d = new Date(targetJstMs);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");

  let offsetTagJa;
  if (Math.abs(safeHours) < 0.5 || roundedOffset === 0) {
    offsetTagJa = "実況(現在)";
  } else if (roundedOffset === -168) {
    offsetTagJa = "7日前";
  } else if (roundedOffset < 0) {
    offsetTagJa = `${roundedOffset}h`;
  } else {
    offsetTagJa = `+${roundedOffset}h予想`;
  }

  return {
    dateTimeJa: `${mm}/${dd} ${hh}:${mi} JST`,
    shortDateJa: `${mm}/${dd}`,
    timeOnlyJa: `${hh}:${mi}`,
    offsetTagJa,
  };
}

/**
 * 気象風向 (0°=北, 90°=東, 180°=南, 270°=西) を日本語16方位へ変換する。
 * @param {number} deg
 * @returns {string}
 */
export function windDirToJa(deg) {
  if (!Number.isFinite(deg)) return "静穏";
  const norm = ((deg % 360) + 360) % 360;
  const idx = Math.round(norm / 22.5) % 16;
  return COMPASS_16_JA[idx];
}

/**
 * 風速 m/s をノット (kt) へ変換する。
 * @param {number} ms
 * @returns {number}
 */
export function msToKnots(ms) {
  return Number.isFinite(ms) ? ms * 1.943844 : 0;
}

/**
 * 点 (px, py) から線分 (ax, ay)-(bx, by) への最小2乗距離を返す（ゼロアロケーション）。
 */
function distSqToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * abx;
  const cy = ay + t * aby;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

/**
 * キーフレーム配列 `[{ t, lon, lat, dP, rx, ry }]` を時刻 t で滑らかに線形補間する。
 */
function evalTrack(keys, t, out) {
  const n = keys.length;
  if (t <= keys[0].t) {
    const k = keys[0];
    out.lon = k.lon;
    out.lat = k.lat;
    out.dP = k.dP;
    out.rx = k.rx;
    out.ry = k.ry;
    out.active = k.active !== false;
    return;
  }
  if (t >= keys[n - 1].t) {
    const k = keys[n - 1];
    out.lon = k.lon;
    out.lat = k.lat;
    out.dP = k.dP;
    out.rx = k.rx;
    out.ry = k.ry;
    out.active = k.active !== false;
    return;
  }
  for (let i = 0; i < n - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const u = span > 0 ? (t - a.t) / span : 0;
      const dl = normalizeLon(b.lon - a.lon);
      out.lon = normalizeLon(a.lon + dl * u);
      out.lat = lerp(a.lat, b.lat, u);
      out.dP = lerp(a.dP, b.dP, u);
      out.rx = lerp(a.rx, b.rx, u);
      out.ry = lerp(a.ry, b.ry, u);
      out.active = !(a.active === false && b.active === false);
      return;
    }
  }
}

/**
 * 3つの10日間総観シナリオ定義
 */
const SCENARIO_DEFS = {
  winter_cyclone: {
    id: "winter_cyclone",
    title: "冬型移行と日本海低気圧発達",
    shortTitle: "冬型・低気圧発達",
    subtitle: "移動性高気圧 → 日本海急発達低気圧 → 強い西高東低の冬型気圧配置",
    tempBaseOffset: -6.5,
    subtropicalBias: -1.5,
    westerliesBoost: 1.25,
    events: [
      { offsetHours: -144, label: "移動性高気圧・晴天", severity: "clear" },
      { offsetHours: -72, label: "日本海で低気圧発生", severity: "info" },
      { offsetHours: -18, label: "寒冷前線通過・急発達 (982hPa)", severity: "warn" },
      { offsetHours: 24, label: "強い西高東低の冬型へ移行", severity: "alert" },
      { offsetHours: 60, label: "北西季節風ピーク・日本海大雪", severity: "warn" },
    ],
    systems: [
      // 1. 移動性高気圧（序盤に日本を通過して東海上へ抜ける）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 124.0, lat: 33.5, dP: 16, rx: 13, ry: 9.5 },
          { t: -132, lon: 137.0, lat: 35.0, dP: 18, rx: 14, ry: 10 },
          { t: -96, lon: 151.0, lat: 35.5, dP: 15, rx: 14, ry: 10 },
          { t: -48, lon: 166.0, lat: 33.0, dP: 12, rx: 15, ry: 10 },
          { t: 24, lon: 174.0, lat: 30.0, dP: 10, rx: 15, ry: 10 },
          { t: 72, lon: 178.0, lat: 29.0, dP: 9, rx: 15, ry: 10 },
        ],
      },
      // 2. シベリア高気圧（-96h以降に大陸北部で勢力を強め、+24..+72hで1042 hPa級に張り出す）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 100.0, lat: 48.0, dP: 16, rx: 17, ry: 12 },
          { t: -96, lon: 103.0, lat: 47.0, dP: 21, rx: 18, ry: 12.5 },
          { t: -36, lon: 107.0, lat: 46.5, dP: 24, rx: 19, ry: 13 },
          { t: 0, lon: 112.0, lat: 45.0, dP: 28, rx: 19, ry: 13 },
          { t: 36, lon: 115.5, lat: 44.0, dP: 31, rx: 20, ry: 13.5 },
          { t: 72, lon: 117.0, lat: 43.0, dP: 30, rx: 20, ry: 13.5 },
        ],
      },
      // 3. 日本海急発達低気圧（-84hに黄海で発生 -> -18hに秋田沖〜北海道西岸で982hPa -> +24hオホーツク海へ）
      {
        type: "L",
        labelJa: "低",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 108.0, lat: 36.0, dP: -2, rx: 8, ry: 6.5 },
          { t: -108, lon: 119.0, lat: 36.5, dP: -8, rx: 8.5, ry: 6.5 },
          { t: -72, lon: 128.5, lat: 37.5, dP: -15, rx: 9.0, ry: 7.0 },
          { t: -36, lon: 135.5, lat: 39.5, dP: -25, rx: 9.5, ry: 7.5 },
          { t: -18, lon: 139.5, lat: 42.0, dP: -31, rx: 10.5, ry: 8.0 },
          { t: 0, lon: 144.0, lat: 45.2, dP: -33, rx: 11.5, ry: 8.5 },
          { t: 24, lon: 152.0, lat: 49.0, dP: -35, rx: 13.0, ry: 9.5 },
          { t: 48, lon: 161.0, lat: 52.0, dP: -37, rx: 14.5, ry: 10.5 },
          { t: 72, lon: 168.0, lat: 53.5, dP: -35, rx: 15.0, ry: 11.0 },
        ],
      },
      // 4. 先行する千島・アリューシャン低気圧（背景の冬型東側トラフ）
      {
        type: "L",
        labelJa: "低",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 158.0, lat: 49.0, dP: -24, rx: 14, ry: 10 },
          { t: -96, lon: 168.0, lat: 51.0, dP: -22, rx: 15, ry: 10 },
          { t: -24, lon: 177.0, lat: 52.5, dP: -20, rx: 15, ry: 10 },
          { t: 36, lon: -175.0, lat: 53.0, dP: -22, rx: 15, ry: 10 },
          { t: 72, lon: -170.0, lat: 52.0, dP: -21, rx: 15, ry: 10 },
        ],
      },
      // 5. 南岸サブ低気圧（+18h〜+72hの日本海側収束強化・JPCZトリガー）
      {
        type: "L",
        labelJa: "低",
        showInMap: false,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 145.0, lat: 40.0, dP: 0, rx: 7, ry: 5 },
          { t: 0, lon: 138.0, lat: 39.5, dP: -4, rx: 6.5, ry: 4.5 },
          { t: 36, lon: 138.5, lat: 38.2, dP: -8, rx: 6.5, ry: 4.5 },
          { t: 72, lon: 141.0, lat: 39.0, dP: -7, rx: 7.0, ry: 5.0 },
        ],
      },
    ],
  },

  typhoon_recurve: {
    id: "typhoon_recurve",
    title: "台風北上と偏西風帯転向",
    shortTitle: "台風北上・転向",
    subtitle: "フィリピン東海上の猛烈な台風が沖縄接近後、本州南岸を通り温帯低気圧化",
    tempBaseOffset: 5.2,
    subtropicalBias: 3.5,
    westerliesBoost: 0.92,
    events: [
      { offsetHours: -144, label: "フィリピン東海上で台風発生 (996hPa)", severity: "info" },
      { offsetHours: -48, label: "猛烈な台風・沖縄接近 (942hPa)", severity: "alert" },
      { offsetHours: -6, label: "本州南岸接近・暴風雨警戒 (956hPa)", severity: "alert" },
      { offsetHours: 12, label: "関東沖を通過・偏西風で加速", severity: "warn" },
      { offsetHours: 48, label: "温帯低気圧化し北東海上へ", severity: "info" },
    ],
    systems: [
      // 1. 台風本体（外縁循環：広い低圧域）
      {
        type: "T",
        labelJa: "台",
        showInMap: true,
        isTyphoon: true,
        keys: [
          { t: -168, lon: 136.5, lat: 15.5, dP: -16, rx: 5.8, ry: 5.6 },
          { t: -120, lon: 131.5, lat: 18.8, dP: -26, rx: 6.0, ry: 5.8 },
          { t: -72, lon: 127.8, lat: 22.0, dP: -36, rx: 6.2, ry: 6.0 },
          { t: -48, lon: 127.2, lat: 24.4, dP: -40, rx: 6.5, ry: 6.2 },
          { t: -24, lon: 130.6, lat: 28.5, dP: -37, rx: 6.8, ry: 6.5 },
          { t: 0, lon: 136.2, lat: 32.8, dP: -33, rx: 7.5, ry: 7.0 },
          { t: 18, lon: 141.8, lat: 35.8, dP: -29, rx: 8.5, ry: 7.5 },
          { t: 42, lon: 150.5, lat: 40.5, dP: -25, rx: 10.5, ry: 8.5 },
          { t: 72, lon: 162.5, lat: 46.0, dP: -22, rx: 12.0, ry: 9.5 },
        ],
      },
      // 2. 台風アイウォール・タイトコア（-96h〜+18hの間だけ鋭い目と40m/s超暴風を形成）
      {
        type: "T",
        labelJa: "台",
        showInMap: false,
        isTyphoon: true,
        keys: [
          { t: -168, lon: 136.5, lat: 15.5, dP: -4, rx: 2.2, ry: 2.2 },
          { t: -120, lon: 131.5, lat: 18.8, dP: -18, rx: 2.1, ry: 2.1 },
          { t: -72, lon: 127.8, lat: 22.0, dP: -32, rx: 2.0, ry: 2.0 },
          { t: -48, lon: 127.2, lat: 24.4, dP: -34, rx: 2.0, ry: 2.0 },
          { t: -24, lon: 130.6, lat: 28.5, dP: -28, rx: 2.2, ry: 2.2 },
          { t: 0, lon: 136.2, lat: 32.8, dP: -20, rx: 2.5, ry: 2.5 },
          { t: 18, lon: 141.8, lat: 35.8, dP: -10, rx: 3.0, ry: 2.8 },
          { t: 42, lon: 150.5, lat: 40.5, dP: -3, rx: 4.5, ry: 4.0 },
          { t: 72, lon: 162.5, lat: 46.0, dP: 0, rx: 5.0, ry: 4.5 },
        ],
      },
      // 3. 太平洋高気圧（台風を西から北へ転向させる壁）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 153.0, lat: 31.0, dP: 13, rx: 17, ry: 11 },
          { t: -72, lon: 154.0, lat: 30.0, dP: 14, rx: 17, ry: 11 },
          { t: 0, lon: 157.0, lat: 29.0, dP: 13, rx: 16, ry: 11 },
          { t: 48, lon: 160.0, lat: 28.5, dP: 12, rx: 16, ry: 11 },
          { t: 72, lon: 156.0, lat: 29.5, dP: 12, rx: 16, ry: 11 },
        ],
      },
      // 4. 大陸高気圧（台風通過後に西から張り出す秋雨・移動性高気圧）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 108.0, lat: 40.0, dP: 8, rx: 14, ry: 10 },
          { t: -48, lon: 112.0, lat: 39.0, dP: 10, rx: 14, ry: 10 },
          { t: 0, lon: 118.0, lat: 37.5, dP: 12, rx: 14, ry: 10 },
          { t: 36, lon: 127.0, lat: 36.0, dP: 14, rx: 13, ry: 9.5 },
          { t: 72, lon: 136.0, lat: 35.5, dP: 15, rx: 13, ry: 9.5 },
        ],
      },
    ],
  },

  frontal_wave: {
    id: "frontal_wave",
    title: "停滞前線と南岸低気圧の連続通過",
    shortTitle: "停滞前線・南岸低気圧",
    subtitle: "日本列島沿いの前線シアライン上で3つの低気圧波動が次々東進する10日間",
    tempBaseOffset: 1.5,
    subtropicalBias: 1.2,
    westerliesBoost: 1.05,
    events: [
      { offsetHours: -132, label: "停滞前線形成・西日本から雨", severity: "info" },
      { offsetHours: -84, label: "第1波動・東海・関東を通過", severity: "warn" },
      { offsetHours: -12, label: "第2波動・南岸低気圧発達 (992hPa)", severity: "alert" },
      { offsetHours: 18, label: "前線一時南下・束の間の晴れ間", severity: "clear" },
      { offsetHours: 54, label: "第3波動が東シナ海から東進", severity: "warn" },
    ],
    systems: [
      // 1. オホーツク海高気圧（北から冷涼な北東風を送り前線を停滞させる）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 149.0, lat: 49.0, dP: 15, rx: 15, ry: 10 },
          { t: -72, lon: 150.0, lat: 50.0, dP: 17, rx: 16, ry: 10.5 },
          { t: 0, lon: 148.0, lat: 49.5, dP: 18, rx: 16, ry: 10.5 },
          { t: 72, lon: 151.0, lat: 50.5, dP: 16, rx: 16, ry: 10.5 },
        ],
      },
      // 2. 南海上・太平洋高気圧（南から暖湿な南西風を送る）
      {
        type: "H",
        labelJa: "高",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 148.0, lat: 23.0, dP: 12, rx: 18, ry: 10 },
          { t: -48, lon: 145.0, lat: 22.5, dP: 13, rx: 18, ry: 10 },
          { t: 24, lon: 149.0, lat: 23.0, dP: 12, rx: 18, ry: 10 },
          { t: 72, lon: 147.0, lat: 23.5, dP: 13, rx: 18, ry: 10 },
        ],
      },
      // 3. 前線帯トラフ（日本南岸に沿った東西細長の低圧帯 -> 明確な南風×北東風シアを形成）
      {
        type: "L",
        labelJa: "低",
        showInMap: false,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 132.0, lat: 31.8, dP: -8, rx: 22, ry: 4.0 },
          { t: 0, lon: 135.0, lat: 32.2, dP: -8, rx: 22, ry: 4.0 },
          { t: 72, lon: 134.0, lat: 32.0, dP: -8, rx: 22, ry: 4.0 },
        ],
      },
      // 4. 波動低気圧1（-144h〜-48h）
      {
        type: "L",
        labelJa: "低",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 118.0, lat: 29.0, dP: -10, rx: 7.5, ry: 6.0 },
          { t: -120, lon: 128.0, lat: 31.2, dP: -14, rx: 8.0, ry: 6.2 },
          { t: -84, lon: 138.0, lat: 33.8, dP: -17, rx: 8.5, ry: 6.5 },
          { t: -48, lon: 151.0, lat: 36.8, dP: -14, rx: 9.5, ry: 7.0 },
          { t: 0, lon: 168.0, lat: 41.0, dP: -10, rx: 11.0, ry: 8.0 },
          { t: 72, lon: 179.0, lat: 44.0, dP: -6, rx: 12.0, ry: 8.5 },
        ],
      },
      // 5. 波動低気圧2（-48h〜+36h、最も強い南岸低気圧 992 hPa）
      {
        type: "L",
        labelJa: "低",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 108.0, lat: 28.0, dP: -2, rx: 7.0, ry: 5.5 },
          { t: -60, lon: 118.0, lat: 28.8, dP: -9, rx: 7.5, ry: 5.8 },
          { t: -24, lon: 129.5, lat: 31.5, dP: -18, rx: 8.0, ry: 6.0 },
          { t: -6, lon: 137.0, lat: 33.6, dP: -22, rx: 8.5, ry: 6.5 },
          { t: 12, lon: 145.5, lat: 36.0, dP: -20, rx: 9.5, ry: 7.0 },
          { t: 48, lon: 162.0, lat: 40.5, dP: -15, rx: 11.0, ry: 8.0 },
          { t: 72, lon: 172.0, lat: 43.0, dP: -12, rx: 12.0, ry: 8.5 },
        ],
      },
      // 6. 波動低気圧3（+18h〜+72h）
      {
        type: "L",
        labelJa: "低",
        showInMap: true,
        isTyphoon: false,
        keys: [
          { t: -168, lon: 105.0, lat: 28.0, dP: 0, rx: 7.0, ry: 5.5 },
          { t: 12, lon: 116.0, lat: 28.5, dP: -9, rx: 7.5, ry: 5.8 },
          { t: 42, lon: 127.0, lat: 31.0, dP: -16, rx: 8.0, ry: 6.0 },
          { t: 72, lon: 138.5, lat: 34.0, dP: -19, rx: 8.5, ry: 6.5 },
        ],
      },
    ],
  },
};

export const SYNOPTIC_SCENARIOS = Object.freeze([
  Object.freeze({
    id: SCENARIO_DEFS.winter_cyclone.id,
    title: SCENARIO_DEFS.winter_cyclone.title,
    shortTitle: SCENARIO_DEFS.winter_cyclone.shortTitle,
    subtitle: SCENARIO_DEFS.winter_cyclone.subtitle,
    events: SCENARIO_DEFS.winter_cyclone.events,
  }),
  Object.freeze({
    id: SCENARIO_DEFS.typhoon_recurve.id,
    title: SCENARIO_DEFS.typhoon_recurve.title,
    shortTitle: SCENARIO_DEFS.typhoon_recurve.shortTitle,
    subtitle: SCENARIO_DEFS.typhoon_recurve.subtitle,
    events: SCENARIO_DEFS.typhoon_recurve.events,
  }),
  Object.freeze({
    id: SCENARIO_DEFS.frontal_wave.id,
    title: SCENARIO_DEFS.frontal_wave.title,
    shortTitle: SCENARIO_DEFS.frontal_wave.shortTitle,
    subtitle: SCENARIO_DEFS.frontal_wave.subtitle,
    events: SCENARIO_DEFS.frontal_wave.events,
  }),
]);

// 前線描画・降水帯計算用の固定配列容量
const MAX_FRONT_SEGMENTS = 24;
const MAX_EVAL_CENTERS = 8;

/**
 * 10日間（-168h〜+72h）総観気象場モデル。
 */
export class SynopticField {
  #scenarioId = "winter_cyclone";
  #def = SCENARIO_DEFS.winter_cyclone;
  #baseTimeMs;

  // 現在キャッシュされている時刻と評価済みシステム群（ゼロアロケーション用フラット配列）
  #cachedOffset = NaN;
  #centerCount = 0;
  #cLon = new Float64Array(MAX_EVAL_CENTERS);
  #cLat = new Float64Array(MAX_EVAL_CENTERS);
  #cDP = new Float64Array(MAX_EVAL_CENTERS);
  #cRx = new Float64Array(MAX_EVAL_CENTERS);
  #cRy = new Float64Array(MAX_EVAL_CENTERS);
  #cTyphoon = new Uint8Array(MAX_EVAL_CENTERS);
  #cRainBoost = new Float64Array(MAX_EVAL_CENTERS);
  #cHemi = new Float64Array(MAX_EVAL_CENTERS);

  // キャッシュ済み前線セグメント（降水・気温コントラスト計算用）
  #frontSegCount = 0;
  #fAx = new Float64Array(MAX_FRONT_SEGMENTS);
  #fAy = new Float64Array(MAX_FRONT_SEGMENTS);
  #fBx = new Float64Array(MAX_FRONT_SEGMENTS);
  #fBy = new Float64Array(MAX_FRONT_SEGMENTS);
  #fIntensity = new Float64Array(MAX_FRONT_SEGMENTS);
  #fColdSideShift = new Float64Array(MAX_FRONT_SEGMENTS);

  #tmpEval = { lon: 0, lat: 0, dP: 0, rx: 1, ry: 1, active: true };
  #tmpEval2 = { lon: 0, lat: 0, dP: 0, rx: 1, ry: 1, active: true };
  #tmpSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };
  #seriesSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0, cloudCover: 0 };

  /**
   * @param {string} [scenarioId="winter_cyclone"]
   * @param {number} [baseTimeMs]
   */
  constructor(scenarioId = "winter_cyclone", baseTimeMs = getBaseSynopticTimeMs()) {
    this.#baseTimeMs = baseTimeMs;
    this.setScenario(scenarioId);
  }

  get baseTimeMs() {
    return this.#baseTimeMs;
  }

  /**
   * アクティブシナリオを切り替える。
   * @param {string} scenarioId
   */
  setScenario(scenarioId) {
    const def = SCENARIO_DEFS[scenarioId] || SCENARIO_DEFS.winter_cyclone;
    this.#scenarioId = def.id;
    this.#def = def;
    this.#cachedOffset = NaN;
  }

  /**
   * 現在のシナリオ情報を返す。
   */
  getScenario() {
    return {
      id: this.#def.id,
      title: this.#def.title,
      shortTitle: this.#def.shortTitle,
      subtitle: this.#def.subtitle,
      events: this.#def.events,
    };
  }

  #pushFrontPolyline(pts, intensity, tempContrast) {
    for (let i = 0; i < pts.length - 1; i++) {
      if (this.#frontSegCount >= MAX_FRONT_SEGMENTS) break;
      const idx = this.#frontSegCount++;
      this.#fAx[idx] = pts[i][0];
      this.#fAy[idx] = pts[i][1];
      this.#fBx[idx] = pts[i + 1][0];
      this.#fBy[idx] = pts[i + 1][1];
      this.#fIntensity[idx] = intensity;
      this.#fColdSideShift[idx] = tempContrast;
    }
  }

  #ensureTimeEvaluated(offsetHours) {
    const t = clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);
    if (t === this.#cachedOffset) return;
    this.#cachedOffset = t;

    const systems = this.#def.systems;
    const count = Math.min(systems.length, MAX_EVAL_CENTERS);
    this.#centerCount = count;

    for (let i = 0; i < count; i++) {
      const sys = systems[i];
      evalTrack(sys.keys, t, this.#tmpEval);
      this.#cLon[i] = this.#tmpEval.lon;
      this.#cLat[i] = this.#tmpEval.lat;
      this.#cDP[i] = this.#tmpEval.dP;
      this.#cRx[i] = this.#tmpEval.rx;
      this.#cRy[i] = this.#tmpEval.ry;
      this.#cTyphoon[i] = sys.isTyphoon ? 1 : 0;
      this.#cRainBoost[i] = sys.type === "L" || sys.type === "T" ? Math.max(0, -this.#tmpEval.dP) : 0;
      this.#cHemi[i] = this.#tmpEval.lat >= 0 ? 1 : -1;
    }

    // シナリオと時刻に応じた前線帯セグメントも同時更新（sampleFast の降水・気温計算で共有）
    this.#frontSegCount = 0;
    if (this.#scenarioId === "winter_cyclone") {
      // 日本海低気圧 (index 2) からの寒冷・温暖・閉塞前線
      const lowLon = this.#cLon[2];
      const lowLat = this.#cLat[2];
      const lowDP = this.#cDP[2];
      if (t >= -84 && t <= 20 && lowDP < -12) {
        const occl = smoothstep(-24, 10, t);
        const branchLon = lowLon + 2.5 * occl;
        const branchLat = lowLat - 2.0 * occl;
        if (occl > 0.08) {
          this.#pushFrontPolyline(
            [[lowLon, lowLat], [branchLon, branchLat]],
            7.5,
            2.5
          );
        }
        // 寒冷前線（南西方向へ湾曲）
        this.#pushFrontPolyline(
          [
            [branchLon, branchLat],
            [branchLon - 3.0, branchLat - 4.2],
            [branchLon - 7.5, branchLat - 8.5],
            [branchLon - 13.0, branchLat - 12.0],
          ],
          11.0,
          5.5
        );
        // 温暖前線（東南東方向へ）
        this.#pushFrontPolyline(
          [
            [branchLon, branchLat],
            [branchLon + 4.5, branchLat - 0.8],
            [branchLon + 9.5, branchLat - 2.6],
          ],
          7.0,
          3.0
        );
      }
    } else if (this.#scenarioId === "typhoon_recurve") {
      // 温帯低気圧化フェーズ (+24h〜+72h) に台風から前線が発生
      const tLon = this.#cLon[0];
      const tLat = this.#cLat[0];
      if (t >= 20) {
        this.#pushFrontPolyline(
          [
            [tLon, tLat],
            [tLon - 3.5, tLat - 4.5],
            [tLon - 8.5, tLat - 9.0],
            [tLon - 14.0, tLat - 12.2],
          ],
          9.5,
          4.2
        );
        this.#pushFrontPolyline(
          [
            [tLon, tLat],
            [tLon + 5.0, tLat - 1.2],
            [tLon + 10.5, tLat - 3.0],
          ],
          6.5,
          2.5
        );
      }
    } else if (this.#scenarioId === "frontal_wave") {
      // 停滞前線＋通過中の波動低気圧の前線構造
      const waveShift = Math.sin((t + 40) * 0.04) * 1.4;
      this.#pushFrontPolyline(
        [
          [110.0, 26.8],
          [119.0, 28.6 + waveShift * 0.4],
          [128.0, 31.2 + waveShift * 0.7],
          [137.5, 33.8 + waveShift * 0.8],
          [147.0, 35.5 + waveShift * 0.5],
          [158.0, 36.8],
        ],
        10.5,
        4.8
      );
    }
  }

  /**
   * 高速ゼロアロケーション気象場サンプリング。
   * `cloudCover` は全雲量 (0..100 %)。
   * @param {number} lonDeg
   * @param {number} latDeg
   * @param {number} offsetHours
   * @param {string} [level="surface"]
   * @param {{ u: number, v: number, speed: number, mslp: number, temp: number, precip: number, cloudCover: number }} [out]
   * @returns {{ u: number, v: number, speed: number, mslp: number, temp: number, precip: number, cloudCover: number }}
   */
  sampleFast(lonDeg, latDeg, offsetHours, level = "surface", out) {
    const target = out || this.#tmpSample;
    const t = clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);
    this.#ensureTimeEvaluated(t);

    const lon = normalizeLon(lonDeg);
    const lat = clamp(latDeg, -89.9, 89.9);
    const latRad = lat * DEG2RAD;
    const lonRad = lon * DEG2RAD;
    const cosLat = Math.max(0.22, Math.cos(latRad));
    const sinLat = Math.sin(latRad);

    // 雲の有機的テクスチャ（雲域の輪郭を乱して円形の塗りつぶしを防ぐ）
    const billow = cloudBillowNoise(lon, lat, t);
    const cloudWarp = 1.0 + 0.42 * billow;

    // 1. 全球プラネタリー背景気圧・ロスビー波（地球のどこへ回転しても連続かつ物理的）
    const pZonal =
      1013.0 -
      4.5 * Math.cos(latRad) +
      6.0 * Math.exp(-((Math.abs(lat) - 30) * (Math.abs(lat) - 30)) / 140) -
      10.5 * Math.exp(-((Math.abs(lat) - 60) * (Math.abs(lat) - 60)) / 170) -
      (lat < -45 ? 11.0 * smoothstep(-45, -63, lat) : 0);

    // 南北勾配 dP_zonal / dLat (hPa/deg)
    const dPdLatZonal =
      (4.5 * sinLat * DEG2RAD) +
      (-2 * (Math.abs(lat) - 30) / 140) * (lat >= 0 ? 1 : -1) *
        6.0 * Math.exp(-((Math.abs(lat) - 30) * (Math.abs(lat) - 30)) / 140) -
      (-2 * (Math.abs(lat) - 60) / 170) * (lat >= 0 ? 1 : -1) *
        10.5 * Math.exp(-((Math.abs(lat) - 60) * (Math.abs(lat) - 60)) / 170) -
      (lat < -45 && lat > -63 ? 11.0 * 0.06 : 0);

    // プラネタリーロスビー波
    const waveEnv = 7.2 * Math.exp(-((Math.abs(lat) - 52) * (Math.abs(lat) - 52)) / 260);
    const phase1 = 0.024 * t + (this.#scenarioId === "winter_cyclone" ? 0.4 : 1.1);
    const phase2 = -0.018 * t + 0.8;
    const wCos = Math.cos(3 * lonRad - phase1);
    const wSin = Math.sin(3 * lonRad - phase1);
    const w2Sin = Math.sin(5 * lonRad + phase2);
    const w2Cos = Math.cos(5 * lonRad + phase2);

    let mslp = pZonal + waveEnv * (wCos + 0.45 * w2Sin) + this.#def.subtropicalBias * Math.exp(-((lat - 26) * (lat - 26)) / 180);
    let dpDx = (waveEnv * (-3 * wSin + 2.25 * w2Cos) * DEG2RAD) / cosLat;
    let dpDy = dPdLatZonal + ((-2 * (Math.abs(lat) - 52) / 260) * (lat >= 0 ? 1 : -1) * waveEnv) * (wCos + 0.45 * w2Sin);

    // 2. 追跡中の総観高・低・台風のガウス気圧偏差と傾度寄与
    let typhoonCoreIntensity = 0;
    let lowRainFactor = 0;
    let lowCloud = 0;
    let highClear = 0;
    let eyeClear = 0;
    const count = this.#centerCount;
    for (let i = 0; i < count; i++) {
      let dLon = lon - this.#cLon[i];
      if (dLon > 180) dLon -= 360;
      else if (dLon < -180) dLon += 360;
      const dLat = lat - this.#cLat[i];

      const rx = this.#cRx[i];
      const ry = this.#cRy[i];
      const nx = dLon / rx;
      const ny = dLat / ry;
      const r2 = nx * nx + ny * ny;
      if (r2 > 14.0) continue;

      const gauss = Math.exp(-r2);
      const dP = this.#cDP[i];
      mslp += dP * gauss;
      dpDx += (-2.0 * dP * gauss * (nx / rx)) / cosLat;
      dpDy += -2.0 * dP * gauss * (ny / ry);

      if (this.#cTyphoon[i] && dP < -10) {
        const ring = Math.exp(-((Math.sqrt(r2) - 0.85) * (Math.sqrt(r2) - 0.85)) / 0.45);
        typhoonCoreIntensity += (-dP * 0.65) * ring + (-dP * 0.28) * gauss;
      } else if (this.#cRainBoost[i] > 5) {
        lowRainFactor += (this.#cRainBoost[i] - 5) * 0.35 * Math.exp(-r2 * 1.6);
      }

      // 雲量: 低気圧は極側・東側へずれたコンベアベルト雲シールド、高気圧は晴天域
      if (dP < -0.8) {
        const sx = nx - 0.35;
        const sy = ny - 0.3 * this.#cHemi[i];
        const strength = smoothstep(-0.8, -3.0, dP);
        const shield = Math.exp(-(sx * sx + sy * sy) * 0.75 * cloudWarp);
        const core = Math.exp(-r2 * 0.95 * cloudWarp);
        const c = strength * (shield > core ? shield : core);
        if (c > lowCloud) lowCloud = c;
        if (this.#cTyphoon[i] && dP < -18) {
          const eye = Math.exp(-r2 * 30);
          if (eye > eyeClear) eyeClear = eye;
        }
      } else if (dP > 1.5) {
        const h = clamp(dP / 12, 0, 1) * Math.exp(-r2 * 0.9 * cloudWarp);
        if (h > highClear) highClear = h;
      }
    }

    // 3. 地衡風＋傾度風飽和＋高度別エクマン摩擦
    // 赤道付近 (|lat| < 10°) でコリオリが滑らかに0を通過し南半球で符号反転する係数
    const coriolisDenom = Math.sqrt(sinLat * sinLat + 0.045);
    const fSign = sinLat >= 0 ? 1 : -1;
    const eqDamp = Math.abs(sinLat) / coriolisDenom; // 赤道で0, 中高緯度で~1
    const kGeoBase = 7.4 / Math.max(0.38, coriolisDenom);

    const gradMag = Math.hypot(dpDx, dpDy);
    // 傾度風効果（台風眼壁などの極端な気圧勾配でも現実的風速へ飽和させる）
    const kGeo = kGeoBase / (1.0 + 0.012 * kGeoBase * gradMag);

    // 高度別パラメータ
    let crossRatio = 0.36;
    let synopticMul = 0.74;
    let jetGain = 0.0;
    let tempLapse = 0.0;

    if (level === "850hPa") {
      crossRatio = 0.11;
      synopticMul = 1.06;
      jetGain = 0.35;
      tempLapse = -8.8;
    } else if (level === "500hPa") {
      crossRatio = 0.0;
      synopticMul = 1.32;
      jetGain = 1.15;
      tempLapse = -28.0;
    } else if (level === "250hPa") {
      crossRatio = 0.0;
      synopticMul = 1.48;
      jetGain = 2.25;
      tempLapse = -51.5;
    }

    // 地衡風成分: u_g ∝ -fSign * (∂P/∂y), v_g ∝ +fSign * (∂P/∂x)
    const ug = -fSign * dpDy * kGeo * eqDamp;
    const vg = fSign * dpDx * kGeo * eqDamp;

    // 低圧側へ流入する摩擦成分 (-∇P 方向)
    const uCross = -dpDx * kGeo * crossRatio;
    const vCross = -dpDy * kGeo * crossRatio;

    let u = (ug + uCross) * synopticMul;
    let v = (vg + vCross) * synopticMul;

    // 4. プラネタリー貿易風・中緯度偏西風ジェット（高度が上がるほどジェット気流が卓越し蛇行する）
    const tradeEnv = Math.exp(-((lat - 2) * (lat - 2)) / 290);
    const tradeWeight = level === "250hPa" ? 0.25 : level === "500hPa" ? 0.55 : 1.0;
    u += -8.2 * tradeEnv * tradeWeight;
    // 赤道収束帯への弱い南北収束
    v += -1.8 * Math.sin(latRad * 3.0) * tradeEnv * (level === "surface" ? 1.0 : 0.3);

    // 北半球・南半球の中緯度ジェット気流
    const jetCenterN = 36.5 + 4.5 * Math.sin(3 * lonRad - phase1 * 0.8);
    const jetCenterS = -46.0 + 3.5 * Math.cos(3 * lonRad + phase2);
    const jetBandN = Math.exp(-((lat - jetCenterN) * (lat - jetCenterN)) / 135);
    const jetBandS = Math.exp(-((lat - jetCenterS) * (lat - jetCenterS)) / 160);
    const jetStrength = (4.5 + 19.5 * jetGain) * this.#def.westerliesBoost;
    u += jetStrength * (jetBandN + 0.92 * jetBandS);
    // 上空ジェットの蛇行に伴う南北成分
    v += 4.2 * jetGain * Math.cos(3 * lonRad - phase1 * 0.8) * (jetBandN - jetBandS);

    // 5. 前線帯の収束・気温・降水量
    let frontDistSq = 9999;
    let frontRain = 0;
    let frontTempShift = 0;
    const fCount = this.#frontSegCount;
    for (let i = 0; i < fCount; i++) {
      let adjLon = lon;
      const midLon = 0.5 * (this.#fAx[i] + this.#fBx[i]);
      if (adjLon - midLon > 180) adjLon -= 360;
      else if (adjLon - midLon < -180) adjLon += 360;

      const d2 = distSqToSegment(adjLon, lat, this.#fAx[i], this.#fAy[i], this.#fBx[i], this.#fBy[i]);
      if (d2 < frontDistSq) frontDistSq = d2;
      if (d2 < 12.0) {
        frontRain += this.#fIntensity[i] * Math.exp(-d2 / 2.2);
        // 前線の北側(寒気側)か南側(暖気側)か
        const abx = this.#fBx[i] - this.#fAx[i];
        const aby = this.#fBy[i] - this.#fAy[i];
        const cross = abx * (lat - this.#fAy[i]) - aby * (adjLon - this.#fAx[i]);
        const sideSign = abx >= 0 ? (cross >= 0 ? -1 : 1) : (cross >= 0 ? 1 : -1);
        frontTempShift += sideSign * this.#fColdSideShift[i] * Math.exp(-d2 / 14.0);
      }
    }

    // 6. 気温 (°C): 緯度傾度 + 季節オフセット + 暖気/寒気移流 + 前線コントラスト + 高度減率
    const baseSurfaceTemp =
      27.5 * Math.cos(latRad * 1.15) -
      3.5 +
      this.#def.tempBaseOffset * smoothstep(12, 48, Math.abs(lat));
    const advectionTemp = clamp(v * 0.28, -5.5, 5.5);
    const temp = baseSurfaceTemp + advectionTemp + frontTempShift + tempLapse;

    // 7. 降水量 (mm/h): 前線 + 低気圧中心 + 台風壁雲 + 冬型日本海側雪雲帯
    let precip = frontRain + lowRainFactor + typhoonCoreIntensity;
    let monsoonCloud = 0;
    let monsoonLee = 0;
    if (this.#scenarioId === "winter_cyclone" && t >= 6) {
      // 冬型の北西季節風による日本海側 (35.5°N..44°N, 133°E..141.5°E) の降雪・降水帯
      const jSeaLon = Math.exp(-((lon - 137.2) * (lon - 137.2)) / 16.0);
      const jSeaLat = Math.exp(-((lat - 38.8) * (lat - 38.8)) / 14.0);
      const nwFlow = clamp((u - v) * 0.14, 0, 1.8);
      precip += 5.2 * jSeaLon * jSeaLat * nwFlow * smoothstep(6, 36, t);
    }
    if (this.#scenarioId === "winter_cyclone" && t >= -6) {
      // 日本海・東シナ海の筋状雲（北西→南東方向のストリート）と関東〜東海の風下晴天域
      const ramp = smoothstep(-6, 30, t);
      const nwFlowC = clamp((u - v) * 0.12, 0, 1);
      const jSea = Math.exp(-((lon - 136.5) * (lon - 136.5)) / 40.0 - ((lat - 39.0) * (lat - 39.0)) / 22.0);
      const ecSea = Math.exp(-((lon - 126.5) * (lon - 126.5)) / 18.0 - ((lat - 32.0) * (lat - 32.0)) / 10.0);
      const streets = 0.62 + 0.38 * Math.sin((lon + lat) * 2.6 + 0.9 * billow);
      monsoonCloud = clamp(ramp * nwFlowC * (jSea + 0.75 * ecSea) * streets * 1.25, 0, 1);
      monsoonLee = ramp * nwFlowC * Math.exp(-((lon - 139.6) * (lon - 139.6)) / 7.0 - ((lat - 34.9) * (lat - 34.9)) / 2.2);
    }
    // 中高緯度ストームトラックの弱い散発降水
    if (mslp < 1002 && precip < 2.0) {
      precip += (1002 - mslp) * 0.16;
    }
    // 高気圧圏内の下降気流により高気圧中心付近の尾引き降水を抑える
    if (highClear > 0.05) {
      precip *= clamp(1 - highClear, 0, 1);
    }

    // 風速を安全域へ整理
    const speed = Math.hypot(u, v);
    const finalPrecip = precip < 0.08 ? 0 : Math.min(48, precip);

    // 8. 全雲量 (0..100 %): 熱帯収束帯・ストームトラック背景 + 総観雲シールド/前線/季節風雲 + 高気圧晴天域
    const absLat = lat < 0 ? -lat : lat;
    const itcz = Math.exp(-((lat - 6) * (lat - 6)) / 40);
    const subtropDry = Math.exp(-((absLat - 24) * (absLat - 24)) / 90);
    const stormTrack = Math.exp(-((absLat - 55) * (absLat - 55)) / 150);
    let cloud = 0.4 + 0.28 * itcz + 0.26 * stormTrack - 0.22 * subtropDry + 0.22 * billow;
    if (mslp < 1004) cloud += (1004 - mslp) * 0.02;

    const frontCloud = frontDistSq < 9000 ? 0.96 * Math.exp(-(frontDistSq * cloudWarp) / 8.5) : 0;
    let forcing = lowCloud;
    if (frontCloud > forcing) forcing = frontCloud;
    if (monsoonCloud > forcing) forcing = monsoonCloud;
    forcing = clamp(forcing * (1.0 + 0.28 * billow), 0, 1);
    const forcingShaped = forcing * forcing * (3 - 2 * forcing);
    cloud += (0.97 - cloud) * forcingShaped;

    // 高気圧圏内は 5..25% の晴天域（総観雲強制が強い領域では抑える）
    const clearTarget = 0.15 + 0.1 * billow;
    cloud += (clearTarget - cloud) * highClear * clamp(1 - 1.25 * forcingShaped, 0, 1);
    if (monsoonLee > 0.01) {
      cloud += (clearTarget - cloud) * clamp(monsoonLee, 0, 0.85);
    }

    // 降水域 (precip > 0.1 mm/h) は必ず厚い雲量 (76..98 %) を保証
    if (finalPrecip > 0.1) {
      const floor = 0.76 + 0.22 * smoothstep(0.1, 4.0, finalPrecip);
      if (cloud < floor) cloud = floor;
    }
    if (eyeClear > 0.01) {
      cloud *= 1 - 0.55 * eyeClear;
    }

    target.u = u;
    target.v = v;
    target.speed = speed;
    target.mslp = mslp;
    target.temp = temp;
    target.precip = finalPrecip;
    target.cloudCover = cloud <= 0.02 ? 2 : cloud >= 1 ? 100 : cloud * 100;
    return target;
  }

  /**
   * 気象場サンプリング（`dirDeg` 付きの新しいオブジェクトを返す）。
   * @param {number} lonDeg
   * @param {number} latDeg
   * @param {number} offsetHours
   * @param {string} [level="surface"]
   */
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

  /**
   * 天気図描画用の高・低・台風中心、前線ポリライン、日本語解説を返す。
   * @param {number} offsetHours
   */
  getSynopticFeatures(offsetHours) {
    const t = clamp(offsetHours, MIN_OFFSET_HOURS, MAX_OFFSET_HOURS);
    this.#ensureTimeEvaluated(t);

    const centers = [];
    const systems = this.#def.systems;
    const dtStep = 2.0;

    for (let i = 0; i < systems.length; i++) {
      const sys = systems[i];
      if (!sys.showInMap) continue;
      evalTrack(sys.keys, t, this.#tmpEval);
      if (Math.abs(this.#tmpEval.dP) < 3) continue;

      const lon = this.#tmpEval.lon;
      const lat = this.#tmpEval.lat;
      // 中心気圧を実サンプリング値から取得
      const sample = this.sampleFast(lon, lat, t, "surface", this.#tmpSample);
      const mslp = Math.round(sample.mslp);

      // 移動方向・移動速度(kt)を数値微分で算出
      const tA = Math.max(MIN_OFFSET_HOURS, t - dtStep);
      const tB = Math.min(MAX_OFFSET_HOURS, t + dtStep);
      evalTrack(sys.keys, tA, this.#tmpEval);
      const lonA = this.#tmpEval.lon;
      const latA = this.#tmpEval.lat;
      evalTrack(sys.keys, tB, this.#tmpEval2);
      const lonB = this.#tmpEval2.lon;
      const latB = this.#tmpEval2.lat;

      const dLon = normalizeLon(lonB - lonA) * Math.cos(lat * DEG2RAD);
      const dLat = latB - latA;
      const spanH = Math.max(0.5, tB - tA);
      const distKm = Math.hypot(dLon, dLat) * 111.195;
      const moveSpeedKt = Math.round((distKm / spanH) * 0.539957);
      const moveDirDeg = distKm > 1 ? ((Math.atan2(dLon, dLat) * RAD2DEG + 360) % 360) : undefined;

      centers.push({
        type: sys.type,
        labelJa: sys.labelJa,
        lon,
        lat,
        mslp,
        moveDirDeg,
        moveSpeedKt: moveSpeedKt > 2 ? moveSpeedKt : undefined,
      });
    }

    // 前線ポリライン構築
    const fronts = [];
    let patternTagJa = this.#def.shortTitle;
    let summaryJa = "";

    if (this.#scenarioId === "winter_cyclone") {
      const lowLon = this.#cLon[2];
      const lowLat = this.#cLat[2];
      const lowDP = this.#cDP[2];
      if (t >= -84 && t <= 20 && lowDP < -12) {
        const occl = smoothstep(-24, 10, t);
        const branchLon = lowLon + 2.5 * occl;
        const branchLat = lowLat - 2.0 * occl;
        if (occl > 0.08) {
          fronts.push({
            type: "occluded",
            points: [
              [lowLon, lowLat],
              [branchLon, branchLat],
            ],
          });
        }
        fronts.push({
          type: "cold",
          points: [
            [branchLon, branchLat],
            [branchLon - 3.0, branchLat - 4.2],
            [branchLon - 7.5, branchLat - 8.5],
            [branchLon - 13.0, branchLat - 12.0],
          ],
        });
        fronts.push({
          type: "warm",
          points: [
            [branchLon, branchLat],
            [branchLon + 4.5, branchLat - 0.8],
            [branchLon + 9.5, branchLat - 2.6],
          ],
        });
      }

      if (t < -84) {
        patternTagJa = "移動性高気圧・晴天";
        summaryJa = "移動性高気圧が日本付近を通過し、各地で穏やかな晴天と弱風の時間帯です。";
      } else if (t < -24) {
        patternTagJa = "日本海低気圧・接近";
        summaryJa = "日本海へ進んだ低気圧が発達しながら東進。南から暖湿な風が入り天気は下り坂です。";
      } else if (t <= 12) {
        patternTagJa = "低気圧急発達・寒冷前線";
        summaryJa = "日本海から北日本付近で低気圧が急発達し、寒冷前線の通過に伴い荒れた天気と強風に警戒が必要です。";
      } else {
        patternTagJa = "強い西高東低・冬型";
        summaryJa = "大陸のシベリア高気圧と北東の低気圧による強い西高東低の冬型気圧配置。日本海側を中心に北西季節風と雪が強まります。";
      }
    } else if (this.#scenarioId === "typhoon_recurve") {
      const tLon = this.#cLon[0];
      const tLat = this.#cLat[0];
      if (t >= 20) {
        fronts.push({
          type: "cold",
          points: [
            [tLon, tLat],
            [tLon - 3.5, tLat - 4.5],
            [tLon - 8.5, tLat - 9.0],
            [tLon - 14.0, tLat - 12.2],
          ],
        });
        fronts.push({
          type: "warm",
          points: [
            [tLon, tLat],
            [tLon + 5.0, tLat - 1.2],
            [tLon + 10.5, tLat - 3.0],
          ],
        });
      }

      if (t < -96) {
        patternTagJa = "台風発生・北西進";
        summaryJa = "フィリピン東海上で発生した台風が太平洋高気圧の縁辺に沿って北西へ進んでいます。";
      } else if (t < -24) {
        patternTagJa = "猛烈な台風・沖縄接近";
        summaryJa = "猛烈な勢力へ発達した台風が南西諸島へ接近。中心付近では40m/sを超える暴風と激しい雨を伴います。";
      } else if (t <= 18) {
        patternTagJa = "台風転向・本州南岸";
        summaryJa = "太平洋高気圧の北側で偏西風に乗り北東へ転向。九州〜関東の南岸を強い勢力で通過中です。";
      } else {
        patternTagJa = "温帯低気圧化・東海上";
        summaryJa = "台風は偏西風帯で前線を伴う温帯低気圧へ変わり、北東海上へ離れながら日本付近は高気圧に覆われます。";
      }
    } else if (this.#scenarioId === "frontal_wave") {
      const waveShift = Math.sin((t + 40) * 0.04) * 1.4;
      fronts.push({
        type: "stationary",
        points: [
          [110.0, 26.8],
          [119.0, 28.6 + waveShift * 0.4],
          [128.0, 31.2 + waveShift * 0.7],
          [137.5, 33.8 + waveShift * 0.8],
          [147.0, 35.5 + waveShift * 0.5],
          [158.0, 36.8],
        ],
      });

      if (t < -60) {
        patternTagJa = "停滞前線・第1波動";
        summaryJa = "オホーツク海高気圧と太平洋高気圧の間に停滞前線が形成され、第1の低気圧波動が通過します。";
      } else if (t <= 14) {
        patternTagJa = "南岸低気圧・強雨注意";
        summaryJa = "停滞前線上の第2波動（南岸低気圧）が本州南岸で発達。暖湿な南風と冷たい北東風の収束で雨が強まります。";
      } else if (t < 34) {
        patternTagJa = "前線一時南下・小康";
        summaryJa = "波動の東進に伴い前線が一時的に南下し、本州付近の雨は小康状態となります。";
      } else {
        patternTagJa = "停滞前線・第3波動接近";
        summaryJa = "東シナ海から新たな第3の低気圧波動が前線に沿って東進し、西日本から再び雨域が広がります。";
      }
    }

    return {
      centers,
      fronts,
      summaryJa,
      patternTagJa,
      events: this.#def.events,
    };
  }

  /**
   * 指定地点・高度における 10日間（-168h〜+72h）の時系列データを返す。
   * stepHours=2 で 121 点、stepHours=3 で 81 点。再利用バッファ経由で高速評価する。
   * @param {number} lonDeg
   * @param {number} latDeg
   * @param {string} [level="surface"]
   * @param {number} [stepHours=2]
   * @returns {Array<{ offsetHours: number, speed: number, dirDeg: number, mslp: number, temp: number, precip: number, cloudCover: number }>}
   */
  samplePointSeries(lonDeg, latDeg, level = "surface", stepHours = 2) {
    return buildPointSeries(this, this.#seriesSample, lonDeg, latDeg, level, stepHours);
  }
}

/**
 * samplePointSeries 共通実装（SynopticField / LiveWeatherField で共有）。
 * 点ごとの結果オブジェクト以外はアロケートしない。
 * @param {{ sampleFast: Function }} field
 * @param {object} scratch
 * @param {number} lonDeg
 * @param {number} latDeg
 * @param {string} level
 * @param {number} stepHours
 */
export function buildPointSeries(field, scratch, lonDeg, latDeg, level = "surface", stepHours = 2) {
  const step = Number.isFinite(stepHours) && stepHours > 0 ? Math.max(1, stepHours) : 2;
  const span = MAX_OFFSET_HOURS - MIN_OFFSET_HOURS;
  const n = Math.floor(span / step + 1e-9) + 1;
  const series = new Array(n);
  for (let i = 0; i < n; i++) {
    const h = MIN_OFFSET_HOURS + i * step;
    const s = field.sampleFast(lonDeg, latDeg, h, level, scratch);
    const dirDeg = s.speed > 0.05 ? ((Math.atan2(-s.u, -s.v) * RAD2DEG + 360) % 360) : 0;
    series[i] = {
      offsetHours: h,
      speed: s.speed,
      dirDeg,
      mslp: s.mslp,
      temp: s.temp,
      precip: s.precip,
      cloudCover: Number.isFinite(s.cloudCover) ? s.cloudCover : 0,
    };
  }
  return series;
}
