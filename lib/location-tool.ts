// lib/location-tool.ts
// 「{{user}}在哪个城市」——角色工具的数据层。
//
// ## 精度边界（这是整个模块最重要的约定）
//
// manifest 里**只声明了 ACCESS_COARSE_LOCATION，没有 ACCESS_FINE_LOCATION**。
// 安卓的规则是：系统怎么问用户取决于声明了什么——只声明 COARSE 时系统直接给模糊
// 定位，不会弹「是否允许精确位置」。所以这个工具从系统层面就拿不到门牌号。
//
// 更进一层：原生侧（CoarseLocation.kt）拿到模糊坐标后只做一次反向地理编码，
// 交出来的是**城市名 + 城市中心坐标**，不是用户所在坐标。用户站的那条街
// 不会出现在返回值、聊天记录、或任何 MCP 请求里。
//
// ## 为什么不做"先拿精确再自己截断"
//
// 那样系统层面已经给了完整精度，用户看到的权限提示是"精确位置"，而实际用途
// 只要城市——说了谎，也留下了不该留的数据。

import { getAndroidShell } from "./shell-bridge";

export type LocationSnapshot =
  | {
      ok: true;
      /** 城市名，如「杭州市」 */
      city: string;
      /** 省份，可能为空 */
      province: string;
      /** **城市中心**坐标；Geocoder 没给中心点时为空 */
      lat: number | null;
      lon: number | null;
      /** 原始模糊定位的精度（米）。只用于判断结果可信度，不对外暴露位置 */
      accuracyM: number | null;
    }
  | {
      ok: false;
      error: string;
      /** 是否因为没授权 */
      needsPermission: boolean;
    };

type RawLocation = {
  ok?: boolean;
  city?: string;
  province?: string;
  lat?: number;
  lon?: number;
  accuracyM?: number;
  ageMs?: number;
  error?: string;
};

/** 壳是否具备这个能力（老版本 APK 没有 queryLocationCity）。 */
export function isLocationAvailable(): boolean {
  const bridge = getAndroidShell();
  return typeof bridge?.queryLocationCity === "function";
}

/** 是否已获得定位权限。非壳环境恒为 false。 */
export function hasLocationPermission(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.hasLocationPermission !== "function") return false;
  try {
    return bridge.hasLocationPermission() === true;
  } catch {
    return false;
  }
}

/**
 * 申请定位权限。返回 true 只表示"弹窗拉起来了"，不代表用户点了允许——
 * 系统弹窗是异步的，调用方回到前台后要再用 hasLocationPermission() 查一次。
 */
export function requestLocationPermission(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.requestLocationPermission !== "function") return false;
  try {
    return bridge.requestLocationPermission() === true;
  } catch {
    return false;
  }
}

/**
 * 读当前城市。永远返回一个对象，不抛错。
 *
 * 失败时明确区分「没授权」和「定位不到」——前者要引导用户去授权，
 * 后者是天气/室内/刚开机等客观原因，引导授权没有意义。
 */
export function readLocationCity(): LocationSnapshot {
  const bridge = getAndroidShell();
  if (typeof bridge?.queryLocationCity !== "function") {
    return { ok: false, error: "当前环境不支持定位（需要 floatOS 安卓客户端）", needsPermission: false };
  }

  let raw: string;
  try {
    raw = bridge.queryLocationCity();
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "定位失败",
      needsPermission: false,
    };
  }

  let parsed: RawLocation;
  try {
    parsed = JSON.parse(raw) as RawLocation;
  } catch {
    return { ok: false, error: "定位结果无法解析", needsPermission: false };
  }

  if (parsed?.ok !== true) {
    const message = typeof parsed?.error === "string" && parsed.error
      ? parsed.error
      : "定位失败";
    // 原生侧在没权限时的固定文案里带「定位权限」，据此区分要不要引导授权。
    // 不用 hasLocationPermission() 现查：那是又一次跨桥调用，而且可能与刚才那次不一致。
    return { ok: false, error: message, needsPermission: message.includes("权限") };
  }

  const city = (parsed.city ?? "").trim();
  if (!city) {
    return { ok: false, error: "没查到城市名", needsPermission: false };
  }

  // 坐标可能是空（极少数 ROM 的 Geocoder 不填中心点）。
  // 注意 Number.isFinite 对 NaN 返回 false，而原生侧用 NaN 表示"没有中心点"。
  const lat = typeof parsed.lat === "number" && Number.isFinite(parsed.lat) ? parsed.lat : null;
  const lon = typeof parsed.lon === "number" && Number.isFinite(parsed.lon) ? parsed.lon : null;

  return {
    ok: true,
    city,
    province: (parsed.province ?? "").trim(),
    lat,
    lon,
    accuracyM: typeof parsed.accuracyM === "number" && Number.isFinite(parsed.accuracyM)
      ? Math.round(parsed.accuracyM)
      : null,
  };
}

/** 把结果压成一句人话，直接进提示词。 */
export function formatLocationForTool(snapshot: LocationSnapshot): string {
  if (!snapshot.ok) {
    if (snapshot.needsPermission) {
      return `查不到位置：${snapshot.error}。可以提醒对方在「设置 → Android 权限设置」里给定位授权（只需要模糊定位，系统不会给精确位置）。`;
    }
    return `查不到位置：${snapshot.error}。不要猜对方在哪，也不要编一个城市出来。`;
  }

  const parts: string[] = [];
  const fullCity = snapshot.province && !snapshot.city.startsWith(snapshot.province)
    ? `${snapshot.province} ${snapshot.city}`
    : snapshot.city;
  parts.push(`所在城市：${fullCity}`);
  if (snapshot.lat !== null && snapshot.lon !== null) {
    // 明确写清这是城市中心，免得模型把它当成用户脚下的点、
    // 再结合别的信息推出"你在某某商圈"。
    parts.push(`城市中心坐标：${snapshot.lat.toFixed(4)}, ${snapshot.lon.toFixed(4)}（这是城市中心，不是对方的具体位置）`);
  }
  return `${parts.join("；")}。精度只到城市级，对方的街道、小区、公司都拿不到。`;
}
