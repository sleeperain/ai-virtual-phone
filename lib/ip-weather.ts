/**
 * 角色档案里填的 IP 地址 → 角色所在地 → 当地天气，以及提示词里「角色所在地天气」那一块。
 *
 * - 查天气只看 IP 地址（真实位置），用 ipwho.is 反解经纬度，再走 lib/weather-widget.ts 那套 Open-Meteo；
 * - 档案里填了「虚拟地址」时，只影响提示词里写出去的地名（不打真实归属地），天气数据仍按 IP 查；
 * - IP 本身不进提示词。
 */

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { fetchWeather, todayKey, type WeatherSnapshot } from "./weather-widget";

export type IpWeatherResult = WeatherSnapshot & {
  /** IP 反解出的归属地文字（城市 · 省份 · 国家） */
  region: string;
};

export type CharacterLocation = {
  ipAddress?: string;
  virtualAddress?: string;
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

/** 同一 IP 的当日天气缓存（内存一份，省得重挂再联网） */
const weatherCache = new Map<string, IpWeatherResult>();

/**
 * 持久缓存（IP → 当日天气）。
 * 提示词装配是同步的，读不到异步拉来的结果，所以档案页查到一次就落盘；
 * 装配时按角色的 IP 同步取这一份，跨天或没有记录就不注入。
 */
const IP_WEATHER_CACHE_KEY = "ai_phone_ip_weather_cache_v1";
registerKvMigration(IP_WEATHER_CACHE_KEY);

type IpWeatherCacheEntry = {
  ip: string;
  place: string;
  temp: number;
  tmax: number;
  tmin: number;
  wx: string;
  dayKey: string;
  fetchedAt: number;
};

function loadPersistedWeather(): Record<string, IpWeatherCacheEntry> {
  try {
    const raw = kvGet(IP_WEATHER_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, IpWeatherCacheEntry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistWeather(ip: string, entry: IpWeatherCacheEntry): void {
  try {
    const cache = loadPersistedWeather();
    cache[ip] = entry;
    kvSet(IP_WEATHER_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* 存不进去也不影响这次查到的结果 */
  }
}

/** 读某个 IP 最近一次查到的天气（不判断是不是当天，调用方按 dayKey 判断） */
export function readCachedIpWeather(ip: string): IpWeatherCacheEntry | null {
  const v = ip.trim();
  if (!v) return null;
  return loadPersistedWeather()[v] ?? null;
}

/** IP → 当日天气（命中当日缓存就直接返回） */
export async function fetchWeatherForIp(ip: string): Promise<IpWeatherResult> {
  const key = ip.trim();
  const cached = weatherCache.get(key);
  if (cached && cached.dayKey === todayKey()) return cached;
  const loc = await lookupIpLocation(key);
  const snapshot = await fetchWeather(loc.lat, loc.lon, loc.place);
  const result: IpWeatherResult = { ...snapshot, region: loc.place };
  weatherCache.set(key, result);
  persistWeather(key, {
    ip: key,
    place: loc.place,
    temp: snapshot.temp,
    tmax: snapshot.tmax,
    tmin: snapshot.tmin,
    wx: snapshot.wx,
    dayKey: snapshot.dayKey,
    fetchedAt: snapshot.fetchedAt,
  });
  return result;
}

/** 后台刷新节流：同一个 IP 10 分钟内只自动重试一次，避免每轮对话都去打接口 */
const IP_WEATHER_REFRESH_THROTTLE_MS = 10 * 60 * 1000;
const lastRefreshAttempt = new Map<string, number>();

function scheduleWeatherRefresh(ip: string): void {
  const now = Date.now();
  if (now - (lastRefreshAttempt.get(ip) ?? 0) < IP_WEATHER_REFRESH_THROTTLE_MS) return;
  lastRefreshAttempt.set(ip, now);
  void fetchWeatherForIp(ip).catch(() => {
    /* 拉不到就算了，下一轮或下次开档案页再试 */
  });
}

/**
 * 角色自己所在地的天气块。
 * 天气按档案里的 IP 地址查；地名优先写虚拟地址，没填虚拟地址才写 IP 反解出的归属地。
 * IP 本身不写进提示词。没填 IP、不是合法 IP、当天还没查到过 → 返回空串（顺手后台补拉一次）。
 */
export function buildCharacterWeatherContextForPrompt(
  character: CharacterLocation | null | undefined,
  now: number = Date.now(),
): string {
  const ip = (character?.ipAddress ?? "").trim();
  if (!ip || !isIpLiteral(ip)) return "";
  const entry = readCachedIpWeather(ip);
  if (!entry || entry.dayKey !== todayKey(new Date(now))) {
    scheduleWeatherRefresh(ip);
    return "";
  }
  const place = (character?.virtualAddress ?? "").trim() || entry.place;
  const parts = [`你当前位于${place}`, `天气${entry.wx}`];
  if (typeof entry.tmax === "number") parts.push(`今日最高温${entry.tmax}℃`);
  if (typeof entry.tmin === "number") parts.push(`最低温${entry.tmin}℃`);
  parts.push(`当前气温为${entry.temp}℃`);
  return `<character_weather>\n${parts.join("，")}\n</character_weather>`;
}
