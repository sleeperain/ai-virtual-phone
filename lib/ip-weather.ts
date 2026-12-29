/**
 * 角色档案里填的 IP 地址 → 该地址所在位置 → 当日天气。
 *
 * 天气本身复用桌面天气组件那套（lib/weather-widget.ts，Open-Meteo，免 key、浏览器直连）；
 * IP 定位用 ipwho.is（免费、免 key、允许浏览器跨域），只把 IP 字面量发出去。
 */

import { fetchWeather, todayKey, type WeatherSnapshot } from "./weather-widget";

export type IpWeatherResult = WeatherSnapshot & {
  /** IP 归属地文字（城市 · 省份 · 国家） */
  region: string;
};

type IpWhoisResponse = {
  success?: boolean;
  message?: string;
  city?: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
};

/** 粗筛 IP 字面量（IPv4 / IPv6）：不是 IP 就不发请求，免得把随手写的文字传给外部接口 */
export function isIpLiteral(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(v)) return true;
  return v.includes(":") && /^[0-9a-fA-F:]{2,45}$/.test(v);
}

/** IP → 经纬度 + 归属地文字 */
export async function lookupIpLocation(ip: string): Promise<{ place: string; lat: number; lon: number }> {
  const v = ip.trim();
  if (!isIpLiteral(v)) throw new Error("IP 地址格式不对");
  let res: Response;
  try {
    res = await fetch(`https://ipwho.is/${encodeURIComponent(v)}`);
  } catch {
    throw new Error("连不上 IP 定位服务，检查一下网络");
  }
  if (!res.ok) throw new Error(`IP 定位服务返回 HTTP ${res.status}`);
  const data = (await res.json()) as IpWhoisResponse;
  if (data.success === false) throw new Error(data.message || "这个 IP 查不到归属地");
  if (typeof data.latitude !== "number" || typeof data.longitude !== "number") {
    throw new Error("这个 IP 查不到归属地");
  }
  const place = [data.city, data.region, data.country]
    .map(part => (part || "").trim())
    .filter(Boolean)
    .join(" · ") || v;
  return { place, lat: data.latitude, lon: data.longitude };
}

/** 同一 IP 的当日天气缓存：页面重开 / 组件重挂不用再联网 */
const ipWeatherCache = new Map<string, IpWeatherResult>();

/** IP → 当日天气（命中当日缓存就直接返回） */
export async function fetchWeatherForIp(ip: string): Promise<IpWeatherResult> {
  const key = ip.trim();
  const cached = ipWeatherCache.get(key);
  if (cached && cached.dayKey === todayKey()) return cached;
  const loc = await lookupIpLocation(key);
  const snapshot = await fetchWeather(loc.lat, loc.lon, loc.place);
  const result: IpWeatherResult = { ...snapshot, region: loc.place };
  ipWeatherCache.set(key, result);
  return result;
}
