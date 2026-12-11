/**
 * SoraFlow Earth — 気象庁 (JMA) 公式天気図メタデータ取得 & スロット選択モジュール
 *
 * `https://www.jma.go.jp/bosai/weather_map/data/list.json` から
 * 実況 (now) / 24h / 48h / 72h 予想天気図 PNG を解決する。
 * ネットワーク制限・CORS エラー時も例外を投げず安全にフォールバック結果を返す。
 */

export const JMA_PORTAL_URL = "https://www.jma.go.jp/bosai/weather_map/";
const JMA_LIST_URL = "https://www.jma.go.jp/bosai/weather_map/data/list.json";
const JMA_PNG_BASE = "https://www.jma.go.jp/bosai/weather_map/data/png/";
const JST_OFFSET_MS = 9 * 3600 * 1000;

const SLOT_SPECS = Object.freeze([
  { slot: "now", offsetHours: 0, labelJa: "実況天気図" },
  { slot: "ft24", offsetHours: 24, labelJa: "24時間予想" },
  { slot: "ft48", offsetHours: 48, labelJa: "48時間予想" },
  { slot: "ft72", offsetHours: 72, labelJa: "72時間予想" },
]);

/**
 * 配列または文字列から最新のファイル名を取り出す。
 */
function pickLatestFilename(entry) {
  if (typeof entry === "string" && entry.trim().endsWith(".png")) {
    return entry.trim();
  }
  if (Array.isArray(entry) && entry.length > 0) {
    const candidates = entry.filter((v) => typeof v === "string" && v.trim().endsWith(".png"));
    if (candidates.length === 0) return null;
    candidates.sort();
    return candidates[candidates.length - 1].trim();
  }
  return null;
}

/**
 * 気象庁 PNG ファイル名先頭の日時 (YYYYMMDDHHMM, UTC) を JST 表記へ変換する。
 */
function parseFilenameTimestampJa(filename) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(filename || "");
  if (!match) return "最新発表";
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(match[4]);
  const mm = Number(match[5]);
  const utcMs = Date.UTC(y, m - 1, d, hh, mm, 0);
  if (!Number.isFinite(utcMs)) return "最新発表";
  const jst = new Date(utcMs + JST_OFFSET_MS);
  const mo = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const da = String(jst.getUTCDate()).padStart(2, "0");
  const hr = String(jst.getUTCHours()).padStart(2, "0");
  return `${mo}/${da} ${hr}:00 JST`;
}

/**
 * 気象庁天気図データ一覧を取得する（6秒タイムアウト・常に非例外）。
 * @returns {Promise<{ available: boolean, charts: Array<object>, fetchedAt: number, reasonJa?: string }>}
 */
export async function fetchJmaWeatherMaps() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  const fetchedAt = Date.now();

  try {
    const response = await fetch(JMA_LIST_URL, {
      signal: controller.signal,
      cache: "no-store",
    });
    clearTimeout(timer);

    if (!response.ok) {
      return {
        available: false,
        reasonJa: `気象庁天気図サーバーから HTTP ${response.status} が返されました。`,
        charts: [],
        fetchedAt,
      };
    }

    const data = await response.json();
    if (!data || typeof data !== "object") {
      return {
        available: false,
        reasonJa: "気象庁天気図リストの形式を解析できませんでした。",
        charts: [],
        fetchedAt,
      };
    }

    const near = data.near && typeof data.near === "object" ? data.near : {};
    const asia = data.asia && typeof data.asia === "object" ? data.asia : {};
    const future = data.future && typeof data.future === "object" ? data.future : {};

    const charts = [];
    for (const spec of SLOT_SPECS) {
      const rawEntry =
        near[spec.slot] ??
        future[spec.slot] ??
        asia[spec.slot] ??
        data[spec.slot];
      const filename = pickLatestFilename(rawEntry);
      if (!filename) continue;

      const cleanFile = filename.replace(/^\/+/, "");
      charts.push({
        slot: spec.slot,
        offsetHours: spec.offsetHours,
        labelJa: spec.labelJa,
        imageUrl: `${JMA_PNG_BASE}${cleanFile}`,
        filename: cleanFile,
        timestampJa: parseFilenameTimestampJa(cleanFile),
      });
    }

    if (charts.length === 0) {
      return {
        available: false,
        reasonJa: "公開中の気象庁天気図画像エントリが見つかりませんでした。",
        charts: [],
        fetchedAt,
      };
    }

    return {
      available: true,
      charts,
      fetchedAt,
    };
  } catch (err) {
    clearTimeout(timer);
    const reasonJa =
      err && err.name === "AbortError"
        ? "気象庁天気図リストの取得がタイムアウトしました（6秒）。"
        : "気象庁公式サイトへの直接アクセスが制限またはオフラインのため、モデル連動天気図サマリーを表示しています。";
    return {
      available: false,
      reasonJa,
      charts: [],
      fetchedAt,
    };
  }
}

/**
 * 現在のタイムラインオフセット (offsetHours) に最も適した気象庁天気図エントリを選択する。
 * @param {Array<object>} charts
 * @param {number} offsetHours
 */
export function selectChartForOffset(charts, offsetHours) {
  if (!Array.isArray(charts) || charts.length === 0) return null;

  const h = Number.isFinite(offsetHours) ? offsetHours : 0;
  let targetSlot = "now";
  if (h > 60) {
    targetSlot = "ft72";
  } else if (h > 36) {
    targetSlot = "ft48";
  } else if (h > 12) {
    targetSlot = "ft24";
  }

  const exact = charts.find((c) => c.slot === targetSlot);
  if (exact) return exact;

  // 該当スロットが無い場合（例: ft72 未配信時は ft48 にフォールバック）は最も近い予想時刻を選ぶ
  const clampedTargetH = Math.max(0, Math.min(72, h));
  let best = charts[0];
  let bestDist = Math.abs(best.offsetHours - clampedTargetH);
  for (let i = 1; i < charts.length; i++) {
    const dist = Math.abs(charts[i].offsetHours - clampedTargetH);
    if (dist < bestDist) {
      bestDist = dist;
      best = charts[i];
    }
  }
  return best;
}
