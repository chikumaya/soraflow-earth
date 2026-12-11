/**
 * SoraFlow Earth — 球面正射投影 / 正距円筒図法およびカメラ制御モジュール
 *
 * earth.nullschool.net 互換の日本中心カメラと高速ゼロアロケーション投影を提供する。
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MIN_LAT = -82;
const MAX_LAT = 82;
const MIN_SCALE = 0.42;
const MAX_SCALE = 3.8;
const REF_RADIUS_PX = 513;

export const DEFAULT_CAMERA = Object.freeze({
  lon: 139.20,
  lat: 34.88,
  scaleFactor: 1.0,
  mode: "orthographic",
});

export const CAMERA_PRESETS = Object.freeze([
  Object.freeze({ id: "japan", label: "日本周辺", lon: 139.20, lat: 34.88, scaleFactor: 1.0 }),
  Object.freeze({ id: "east_asia", label: "東アジア", lon: 128.0, lat: 34.0, scaleFactor: 0.72 }),
  Object.freeze({ id: "pacific", label: "北西太平洋", lon: 152.0, lat: 28.0, scaleFactor: 0.65 }),
  Object.freeze({ id: "globe", label: "地球全体", lon: 139.20, lat: 30.0, scaleFactor: 0.44 }),
]);

/**
 * 経度を [-180, 180) の範囲へ正規化する。
 * @param {number} lon
 * @returns {number}
 */
export function normalizeLon(lon) {
  if (!Number.isFinite(lon)) return 0;
  let r = (((lon + 180) % 360) + 360) % 360 - 180;
  if (r >= 180) r -= 360;
  if (Object.is(r, -0)) r = 0;
  return r;
}

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const MAX_DECLINATION_DEG = 23.44;
const TROPICAL_YEAR_DAYS = 365.2422;

/**
 * 指定 UTC 時刻における太陽直下点（サブソーラーポイント）を近似計算する。
 * - 赤緯: 通日 (day-of-year) からの近似 δ ≈ -23.44° · cos(2π/365.24 · (N + 10))
 * - 経度: 180 - UTC時 × 15（[-180, 180) へ正規化）
 * 描画ループ外（1 フレーム 1 回）での呼び出しを想定。`out` を渡すとゼロアロケーション。
 *
 * @param {number} [utcMs=Date.now()]
 * @param {{ latDeg: number, lonDeg: number, sinDec: number, cosDec: number, lonRad: number }} [out]
 * @returns {{ latDeg: number, lonDeg: number, sinDec: number, cosDec: number, lonRad: number }}
 */
export function getSolarSubpoint(utcMs = Date.now(), out) {
  const target = out || { latDeg: 0, lonDeg: 0, sinDec: 0, cosDec: 1, lonRad: 0 };
  const ms = Number.isFinite(utcMs) ? utcMs : Date.now();

  // UTC 年初からの経過日数（小数）
  const d = new Date(ms);
  const yearStartMs = Date.UTC(d.getUTCFullYear(), 0, 1);
  const dayOfYear = (ms - yearStartMs) / DAY_MS; // 0 = 1月1日 00:00 UTC

  const decDeg = -MAX_DECLINATION_DEG * Math.cos(((2 * Math.PI) / TROPICAL_YEAR_DAYS) * (dayOfYear + 10));
  const decRad = decDeg * DEG2RAD;

  const utcHours = (((ms % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS;
  const lonDeg = normalizeLon(180 - utcHours * 15);

  target.latDeg = decDeg;
  target.lonDeg = lonDeg;
  target.sinDec = Math.sin(decRad);
  target.cosDec = Math.cos(decRad);
  target.lonRad = lonDeg * DEG2RAD;
  return target;
}

/**
 * 地点 (lonDeg, latDeg) における太陽高度角の正弦 sin(h) を返す（[-1, 1]）。
 *   sin(h) = sin(φ)·sin(δ) + cos(φ)·cos(δ)·cos(λ - λsun)
 * 目安: > 0.08 昼 / -0.14〜+0.08 薄明（明暗境界）/ < -0.14 夜。
 * 完全ゼロアロケーション。
 *
 * @param {number} lonDeg
 * @param {number} latDeg
 * @param {{ sinDec: number, cosDec: number, lonRad: number }} sun - getSolarSubpoint() の戻り値
 * @returns {number}
 */
export function getSolarElevationSin(lonDeg, latDeg, sun) {
  if (!sun) return 0;
  const phi = latDeg * DEG2RAD;
  const v = Math.sin(phi) * sun.sinDec + Math.cos(phi) * sun.cosDec * Math.cos(lonDeg * DEG2RAD - sun.lonRad);
  return v > 1 ? 1 : v < -1 ? -1 : v;
}

/**
 * URL ハッシュで受理するオーバーレイ ID 一覧（"cloud_precip" が既定）。
 */
export const HASH_OVERLAYS = Object.freeze(["cloud_precip", "wind", "mslp", "temp", "precip", "none"]);
export const DEFAULT_HASH_OVERLAY = "cloud_precip";

const HASH_OVERLAY_SET = new Set(HASH_OVERLAYS);
const HASH_OVERLAY_ALIASES = Object.freeze({
  "cloud-precip": "cloud_precip",
  cloudprecip: "cloud_precip",
  cloud: "cloud_precip",
  clouds: "cloud_precip",
  cloud_cover: "cloud_precip",
  speed: "wind",
  pressure: "mslp",
  temperature: "temp",
  precipitation: "precip",
  rain: "precip",
  off: "none",
  daynight: "none",
});

/**
 * オーバーレイ ID を正規化する（未知の値は null）。
 * @param {string} value
 * @returns {string|null}
 */
export function normalizeOverlayId(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  if (!key) return null;
  if (HASH_OVERLAY_SET.has(key)) return key;
  const alias = HASH_OVERLAY_ALIASES[key];
  return alias || null;
}

function clampLat(lat) {
  if (!Number.isFinite(lat)) return DEFAULT_CAMERA.lat;
  return Math.max(MIN_LAT, Math.min(MAX_LAT, lat));
}

function clampScale(scale) {
  if (!Number.isFinite(scale) || scale <= 0) return DEFAULT_CAMERA.scaleFactor;
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale));
}

/**
 * earth.nullschool.net 風 URL ハッシュを解析する。
 * 例: "#current/cloud_precip/surface/level/orthographic=-220.80,34.88,513"
 * overlay は "cloud_precip" | "wind" | "mslp" | "temp" | "precip" | "none" に正規化される
 * （未知の値は既定の "cloud_precip"）。
 * @param {string} hash
 * @returns {{ offsetHours: number, overlay: string, level: string, camera: { lon: number, lat: number, scaleFactor: number, mode: string } } | null}
 */
export function parseHash(hash) {
  if (typeof hash !== "string" || hash.length < 2) return null;
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const parts = raw.split("/");
  if (parts.length < 5) return null;

  const [timeSeg, overlaySeg, levelSeg, , projSeg] = parts;
  let offsetHours = 0;
  if (timeSeg && timeSeg !== "current") {
    const match = /^([+-]?\d+(?:\.\d+)?)h$/i.exec(timeSeg.trim());
    if (!match) return null;
    offsetHours = Number(match[1]);
    if (!Number.isFinite(offsetHours)) return null;
    offsetHours = Math.max(-168, Math.min(72, offsetHours));
  }

  const projMatch = /^(orthographic|equirectangular)=([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/i.exec(
    projSeg?.trim() || ""
  );
  if (!projMatch) return null;

  const mode = projMatch[1].toLowerCase();
  const lon = normalizeLon(Number(projMatch[2]));
  const lat = clampLat(Number(projMatch[3]));
  const scaleRaw = Number(projMatch[4]);
  const scaleFactor = clampScale(scaleRaw / REF_RADIUS_PX);

  return {
    offsetHours,
    overlay: normalizeOverlayId(overlaySeg) || DEFAULT_HASH_OVERLAY,
    level: levelSeg || "surface",
    camera: { lon, lat, scaleFactor, mode },
  };
}

/**
 * 球面正射図法・正距円筒図法を管理する投影クラス。
 * 描画ループ内でのオブジェクト生成を抑えるため `out` 引数の再利用に対応する。
 */
export class GeoProjection {
  #width = 1280;
  #height = 800;
  #lon = DEFAULT_CAMERA.lon;
  #lat = DEFAULT_CAMERA.lat;
  #scaleFactor = DEFAULT_CAMERA.scaleFactor;
  #mode = DEFAULT_CAMERA.mode;

  // 事前計算済みのカメラ幾何パラメータ
  #cx = 640;
  #cy = 400;
  #radius = 512;
  #eqScale = 512;
  #eqPxPerDeg = 512 * DEG2RAD;
  #lambda0 = DEFAULT_CAMERA.lon * DEG2RAD;
  #phi0 = DEFAULT_CAMERA.lat * DEG2RAD;
  #sinPhi0 = Math.sin(DEFAULT_CAMERA.lat * DEG2RAD);
  #cosPhi0 = Math.cos(DEFAULT_CAMERA.lat * DEG2RAD);

  /**
   * @param {number} width
   * @param {number} height
   * @param {Partial<typeof DEFAULT_CAMERA>} [camera]
   */
  constructor(width, height, camera = DEFAULT_CAMERA) {
    this.setViewport(width, height);
    if (camera) {
      this.setCamera(camera);
    }
  }

  #recompute() {
    this.#cx = this.#width * 0.5;
    this.#cy = this.#height * 0.5;
    const minDim = Math.min(this.#width, this.#height);
    this.#radius = Math.max(1, minDim * 0.64 * this.#scaleFactor);
    // 正距円筒図法では scaleFactor=0.44 の地球全体表示時に横幅へ360°が収まるよう基準スケールを合わせる
    const eqBase = Math.min(this.#width / (2 * Math.PI * 0.44), minDim * 0.64);
    this.#eqScale = Math.max(1, eqBase * this.#scaleFactor);
    this.#eqPxPerDeg = this.#eqScale * DEG2RAD;

    this.#lambda0 = this.#lon * DEG2RAD;
    this.#phi0 = this.#lat * DEG2RAD;
    this.#sinPhi0 = Math.sin(this.#phi0);
    this.#cosPhi0 = Math.cos(this.#phi0);
  }

  /**
   * 描画領域サイズ（CSS px）を更新する。
   * @param {number} width
   * @param {number} height
   */
  setViewport(width, height) {
    const w = Number.isFinite(width) && width > 0 ? width : 1280;
    const h = Number.isFinite(height) && height > 0 ? height : 800;
    this.#width = w;
    this.#height = h;
    this.#recompute();
  }

  /**
   * カメラ状態（部分指定可）を更新する。
   * @param {Partial<{ lon: number, lat: number, scaleFactor: number, mode: "orthographic"|"equirectangular" }>} partial
   */
  setCamera(partial) {
    if (!partial || typeof partial !== "object") return;
    if (partial.lon !== undefined) {
      this.#lon = normalizeLon(partial.lon);
    }
    if (partial.lat !== undefined) {
      this.#lat = clampLat(partial.lat);
    }
    if (partial.scaleFactor !== undefined) {
      this.#scaleFactor = clampScale(partial.scaleFactor);
    }
    if (partial.mode === "orthographic" || partial.mode === "equirectangular") {
      this.#mode = partial.mode;
    }
    this.#recompute();
  }

  /**
   * 現在のカメラ・投影ジオメトリのスナップショットを返す。
   */
  getCamera() {
    return {
      lon: this.#lon,
      lat: this.#lat,
      scaleFactor: this.#scaleFactor,
      mode: this.#mode,
      radius: this.#radius,
      cx: this.#cx,
      cy: this.#cy,
      width: this.#width,
      height: this.#height,
    };
  }

  /**
   * 経緯度 (lonDeg, latDeg) を画面 CSS 座標 { x, y, visible } へ投影する。
   * @param {number} lonDeg
   * @param {number} latDeg
   * @param {{ x: number, y: number, visible: boolean }} [out]
   * @returns {{ x: number, y: number, visible: boolean }}
   */
  project(lonDeg, latDeg, out) {
    const target = out || { x: 0, y: 0, visible: false };

    if (this.#mode === "equirectangular") {
      const dLon = normalizeLon(lonDeg - this.#lon);
      target.x = this.#cx + dLon * this.#eqPxPerDeg;
      target.y = this.#cy - (latDeg - this.#lat) * this.#eqPxPerDeg;
      target.visible = latDeg >= -90 && latDeg <= 90;
      return target;
    }

    const lambda = lonDeg * DEG2RAD;
    const phi = latDeg * DEG2RAD;
    const dLambda = lambda - this.#lambda0;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const sinDL = Math.sin(dLambda);
    const cosDL = Math.cos(dLambda);

    const cosC = this.#sinPhi0 * sinPhi + this.#cosPhi0 * cosPhi * cosDL;
    const r = this.#radius;

    target.x = this.#cx + r * cosPhi * sinDL;
    target.y = this.#cy - r * (this.#cosPhi0 * sinPhi - this.#sinPhi0 * cosPhi * cosDL);
    target.visible = cosC >= -1e-7;
    return target;
  }

  /**
   * 画面 CSS 座標 (x, y) を経緯度 { lon, lat, visible } へ逆投影する。
   * @param {number} x
   * @param {number} y
   * @param {{ lon: number, lat: number, visible: boolean }} [out]
   * @returns {{ lon: number, lat: number, visible: boolean }}
   */
  invert(x, y, out) {
    const target = out || { lon: 0, lat: 0, visible: false };

    if (this.#mode === "equirectangular") {
      const dLonDeg = (x - this.#cx) / this.#eqPxPerDeg;
      const lat = this.#lat + (this.#cy - y) / this.#eqPxPerDeg;
      if (lat < -90 || lat > 90 || Math.abs(dLonDeg) > 180) {
        target.lon = 0;
        target.lat = 0;
        target.visible = false;
        return target;
      }
      target.lon = normalizeLon(this.#lon + dLonDeg);
      target.lat = lat;
      target.visible = true;
      return target;
    }

    const r = this.#radius;
    const dx = (x - this.#cx) / r;
    const dy = (this.#cy - y) / r;
    const rhoSq = dx * dx + dy * dy;

    if (rhoSq > 1.0) {
      target.lon = 0;
      target.lat = 0;
      target.visible = false;
      return target;
    }

    if (rhoSq < 1e-18) {
      target.lon = this.#lon;
      target.lat = this.#lat;
      target.visible = true;
      return target;
    }

    const cosC = Math.sqrt(Math.max(0, 1.0 - rhoSq));
    // sin(c) / rho === 1 となるため中心付近のゼロ除算が発生しない
    const sinPhi = Math.max(-1, Math.min(1, cosC * this.#sinPhi0 + dy * this.#cosPhi0));
    const phi = Math.asin(sinPhi);
    const lambda = this.#lambda0 + Math.atan2(dx, cosC * this.#cosPhi0 - dy * this.#sinPhi0);

    target.lon = normalizeLon(lambda * RAD2DEG);
    target.lat = phi * RAD2DEG;
    target.visible = true;
    return target;
  }

  /**
   * 物理風速ベクトル (u: 東向き m/s, v: 北向き m/s) を、球面曲率・極域を考慮して
   * スクリーン座標系速度 { vx, vy } (CSS px/s スケール基準) へ写像する。
   * 基準投影 (radius ≈ 512px) の中心付近で |v_screen| ≈ hypot(u, v) となるよう正規化。
   *
   * @param {number} lonDeg
   * @param {number} latDeg
   * @param {number} u
   * @param {number} v
   * @param {{ vx: number, vy: number }} [out]
   * @returns {{ vx: number, vy: number }}
   */
  projectWindVelocity(lonDeg, latDeg, u, v, out) {
    const target = out || { vx: 0, vy: 0 };
    if (!Number.isFinite(u) || !Number.isFinite(v)) {
      target.vx = 0;
      target.vy = 0;
      return target;
    }

    // 極点直上での座標特異性を避けつつ滑らかに接続する
    const safeLat = Math.max(-89.95, Math.min(89.95, latDeg));
    const phi = safeLat * DEG2RAD;

    if (this.#mode === "equirectangular") {
      const cosPhi = Math.max(0.08, Math.cos(phi));
      const scale = this.#eqScale / 512;
      target.vx = (u / cosPhi) * scale;
      target.vy = -v * scale;
      return target;
    }

    const dLambda = lonDeg * DEG2RAD - this.#lambda0;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const sinDL = Math.sin(dLambda);
    const cosDL = Math.cos(dLambda);

    // 球面上の東向き単位接線ベクトルと北向き単位接線ベクトルの正射投影ヤコビアン極限
    const eastX = cosDL;
    const eastY = -this.#sinPhi0 * sinDL;
    const northX = -sinPhi * sinDL;
    const northY = -(this.#sinPhi0 * sinPhi * cosDL + this.#cosPhi0 * cosPhi);

    const scale = this.#radius / 512;
    target.vx = (u * eastX + v * northX) * scale;
    target.vy = (u * eastY + v * northY) * scale;
    return target;
  }

  /**
   * 画面ドラッグ量 (dx, dy) に応じて地球儀を滑らかに回転・移動させる。
   * @param {number} dx
   * @param {number} dy
   */
  dragBy(dx, dy) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (this.#mode === "equirectangular") {
      this.#lon = normalizeLon(this.#lon - dx / this.#eqPxPerDeg);
      this.#lat = clampLat(this.#lat + dy / this.#eqPxPerDeg);
      this.#recompute();
      return;
    }

    const effR = Math.max(80, this.#radius);
    const cosLat = Math.max(0.35, this.#cosPhi0);
    const dLon = (dx / effR) * RAD2DEG / cosLat;
    const dLat = (dy / effR) * RAD2DEG;
    this.#lon = normalizeLon(this.#lon - dLon);
    this.#lat = clampLat(this.#lat + dLat);
    this.#recompute();
  }

  /**
   * 拡大率へ係数 factor を掛ける（[0.42, 3.8] へクランプ）。
   * @param {number} factor
   */
  zoomBy(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.#scaleFactor = clampScale(this.#scaleFactor * factor);
    this.#recompute();
  }

  /**
   * earth.nullschool.net 形式の URL ハッシュ文字列を生成する。
   * @param {number} offsetHours
   * @param {string} [overlay="cloud_precip"]
   * @param {string} [level="surface"]
   * @returns {string}
   */
  formatHash(offsetHours = 0, overlay = DEFAULT_HASH_OVERLAY, level = "surface") {
    const overlayId = normalizeOverlayId(overlay) || DEFAULT_HASH_OVERLAY;
    let timePart = "current";
    if (Number.isFinite(offsetHours) && Math.abs(offsetHours) >= 0.5) {
      const rounded = Math.round(offsetHours);
      timePart = rounded > 0 ? `+${rounded}h` : `${rounded}h`;
    }
    const hashLon = this.#lon > 0 ? this.#lon - 360 : this.#lon;
    const hashScale = Math.round(REF_RADIUS_PX * this.#scaleFactor);
    return `#${timePart}/${overlayId}/${level || "surface"}/level/${this.#mode}=${hashLon.toFixed(
      2
    )},${this.#lat.toFixed(2)},${hashScale}`;
  }
}
