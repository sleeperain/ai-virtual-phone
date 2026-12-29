/**
 * 角色档案里填的位置 → 当地天气，以及提示词里「角色所在地天气」那一块。
 *
 * - 虚拟地址优先：填了就用它当角色所在地（geocode 拿坐标，显示也用它原文）；
 * - 没填虚拟地址，才拿 IP 地址反解位置；
 * - 天气复用桌面天气组件那套（lib/weather-widget.ts，Open-Meteo，免 key、浏览器直连），
 *   IP 定位用 ipwho.is。真实 IP 本身不进提示词，写进去的只有地名。
 */

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { fetchWeather, geocodePlace, todayKey, type WeatherSnapshot } from "./weather-widget";

export type IpWeatherResult = WeatherSnapshot & {
  /** 展示用的地名：虚拟地址原文，或 IP 反解出的归属地 */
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

/** 同一位置的当日天气缓存（内存一份，省得重挂再联网） */
const weatherCache = new Map<string, IpWeatherResult>();

/**
 * 持久缓存（缓存键 → 当日天气）。
 * 提示词装配是同步的，读不到异步拉来的结果，所以查过一次就落盘；
 * 装配时按位置同步取这一份，跨天或没有记录就不注入。
 */
const WEATHER_CACHE_KEY = "ai_phone_ip_weather_cache_v1";
registerKvMigration(WEATHER_CACHE_KEY);

type WeatherCacheEntry = {
  key: string;
  place: string;
  temp: number;
  tmax: number;
  tmin: number;
  wx: string;
  dayKey: string;
  fetchedAt: number;
};

function loadPersistedWeather(): Record<string, WeatherCacheEntry> {
  try {
    const raw = kvGet(WEATHER_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, WeatherCacheEntry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistWeather(key: string, entry: WeatherCacheEntry): void {
  try {
    const cache = loadPersistedWeather();
    cache[key] = entry;
    kvSet(WEATHER_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* 存不进去也不影响这次查到的结果 */
  }
}

/** 读某个位置最近一次查到的天气（不判断是不是当天，调用方按 dayKey 判断） */
export function readCachedWeather(key: string): WeatherCacheEntry | null {
  if (!key) return null;
  return loadPersistedWeather()[key] ?? null;
}

/** 位置对应的缓存键：有虚拟地址用虚拟地址，没有才用 IP；两者都没有返回空串 */
export function weatherKeyFor(location: CharacterLocation | null | undefined): string {
  const virtualAddress = (location?.virtualAddress ?? "").trim();
  if (virtualAddress) return `v:${virtualAddress}`;
  const ip = (location?.ipAddress ?? "").trim();
  return isIpLiteral(ip) ? `ip:${ip}` : "";
}

/** 位置 → 当日天气：虚拟地址优先（拿它当地名去 geocode），失败或没填才用 IP 反解 */
export async function fetchLocationWeather(location: CharacterLocation | null | undefined): Promise<IpWeatherResult> {
  const key = weatherKeyFor(location);
  if (!key) throw new Error("没填虚拟地址，也没有可用的 IP 地址");
  const memo = weatherCache.get(key);
  if (memo && memo.dayKey === todayKey()) return memo;

  const virtualAddress = (location?.virtualAddress ?? "").trim();
  let place = "";
  let lat: number | null = null;
  let lon: number | null = null;
  if (virtualAddress) {
    try {
      const hit = await geocodePlace(virtualAddress);
      place = virtualAddress;
      lat = hit.lat;
      lon = hit.lon;
    } catch {
      /* 虚拟地址解析不出来，退回用 IP 定位 */
    }
  }
  if (lat === null || lon === null) {
    const ip = (location?.ipAddress ?? "").trim();
    if (!isIpLiteral(ip)) throw new Error("这个虚拟地址查不到位置");
    const resolved = await lookupIpLocation(ip);
    place = resolved.place;
    lat = resolved.lat;
    lon = resolved.lon;
  }

  const snapshot = await fetchWeather(lat, lon, place);
  const result: IpWeatherResult = { ...snapshot, region: place };
  weatherCache.set(key, result);
  persistWeather(key, {
    key,
    place: snapshot.place,
    temp: snapshot.temp,
    tmax: snapshot.tmax,
    tmin: snapshot.tmin,
    wx: snapshot.wx,
    dayKey: snapshot.dayKey,
    fetchedAt: snapshot.fetchedAt,
  });
  return result;
}

/** 后台刷新节流：同一个位置 10 分钟内只自动重试一次，避免每轮对话都去打接口 */
const WEATHER_REFRESH_THROTTLE_MS = 10 * 60 * 1000;
const lastRefreshAttempt = new Map<string, number>();

function scheduleWeatherRefresh(key: string, location: CharacterLocation): void {
  const now = Date.now();
  if (now - (lastRefreshAttempt.get(key) ?? 0) < WEATHER_REFRESH_THROTTLE_MS) return;
  lastRefreshAttempt.set(key, now);
  void fetchLocationWeather(location).catch(() => {
    /* 拉不到就算了，下一轮或下次开档案页再试 */
  });
}

/**
 * 角色自己所在地的天气块。
 * 地名用虚拟地址（填了的话），否则用 IP 反解出的归属地；IP 本身不写进提示词。
 * 没填位置、当天还没查到过 → 返回空串，不注入（顺手在后台补拉一次，下一轮就有了）。
 */
export function buildCharacterWeatherContextForPrompt(
  character: CharacterLocation | null | undefined,
  now: number = Date.now(),
): string {
  const key = weatherKeyFor(character);
  if (!key) return "";
  const entry = readCachedWeather(key);
  if (!entry || entry.dayKey !== todayKey(new Date(now))) {
    scheduleWeatherRefresh(key, character ?? {});
    return "";
  }
  const parts = [`你当前位于${entry.place}`, `天气${entry.wx}`];
  if (typeof entry.tmax === "number") parts.push(`今日最高温${entry.tmax}℃`);
  if (typeof entry.tmin === "number") parts.push(`最低温${entry.tmin}℃`);
  parts.push(`当前气温为${entry.temp}℃`);
  return `<character_weather>\n${parts.join("，")}\n</character_weather>`;
}
