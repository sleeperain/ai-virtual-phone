/**
 * 桌面组件「天气卡片」的数据层：地址 → 经纬度 → 当日天气，外加按天缓存用的日期工具。
 *
 * 数据源用 Open-Meteo：
 * - 免费、不需要 API Key（自部署实例不必再给用户发 key 才能用天气组件）；
 * - 浏览器直连允许跨域，所以不走服务端代理；
 * - 只取「今天」这一天的天气，正好对上组件「每日零点更新」的用法。
 *
 * 以后要换成别的服务商（和风 / 和彩云 / 自建接口），只改这一个文件，
 * 组件那边只认 WeatherSnapshot 这个结构。
 */

import { loadWidgets } from "./widget-storage";

/** 一次成功取天气之后的完整结果，字段名与组件 config 里的键一一对应。 */
export type WeatherSnapshot = {
  /** 展示用的地名（优先地理编码回来的标准名） */
  place: string;
  lat: number;
  lon: number;
  /** 当前气温（摄氏度，已取整） */
  temp: number;
  /** 今日最高 / 最低（摄氏度，已取整） */
  tmax: number;
  tmin: number;
  /** 天气文字，例如「晴」「多云」「小雨」 */
  wx: string;
  /** 数据所属的本地日期 YYYY-MM-DD（最高/最低温是跟着日期走的，跨天就作废） */
  dayKey: string;
  /** 这次成功取数的时刻（epoch ms）：组件据此判断「多久没更新了」 */
  fetchedAt: number;
};

/** 自动刷新间隔：6 小时。
 *  原来只在零点刷一次——白天会一直挂着早上的数字（早上 7 点看 8 点还是它）。
 *  改成 6 小时一刷；跨天仍然会立刻刷（当日最高/最低温属于「今天」）。 */
export const WEATHER_REFRESH_MS = 6 * 60 * 60 * 1000;

/**
 * 是否该重新拉一次：从没取过 / 超过 6 小时 / 已经跨天。
 * 组件每次收到这个判定为 true 才会联网，所以平时（6 小时内）是不发请求的。
 */
export function weatherNeedsRefresh(
  fetchedAt: unknown,
  dayKey: unknown,
  now: number = Date.now(),
): boolean {
  const at = typeof fetchedAt === "number" && Number.isFinite(fetchedAt) ? fetchedAt : 0;
  if (at <= 0) return true; // 老存档没有 fetchedAt：当作没取过，补一次
  if (now - at >= WEATHER_REFRESH_MS) return true;
  if (typeof dayKey === "string" && dayKey !== todayKey(new Date(now))) return true;
  return false;
}

/** 本地日期的 YYYY-MM-DD（零点切天用本地时区，不是 UTC）。 */
export function todayKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  return `${y}-${m < 10 ? "0" : ""}${m}-${d < 10 ? "0" : ""}${d}`;
}

/* 原来这里是 msUntilNextMidnight()：组件卡一个定时器到零点整点去刷。
   改成「6 小时一刷 + 跨天刷」之后不再需要它——组件那边统一每 30 秒问一次
   weatherNeedsRefresh()，到点了才真的发请求。 */

/** 天气组件 config 里那个「天气感知」开关的键名（组件写、组装器读，两边都认这一个常量）。 */
export const WEATHER_AWARE_KEY = "weatherAware";

/** 用到天气数据的组件类型：2×2 卡片 + 1×4 横条。两者的 config 字段完全一样，共享一套取数/刷新逻辑。 */
export const WEATHER_WIDGET_TYPES = ["weatherCard", "weatherStrip"] as const;

/**
 * 拼出要注入提示词的「当前天气」文本（参照 timeContext 的写法）。
 *
 * 什么时候返回空串（= 不注入）：
 * - 没有任何天气组件打开「天气感知」开关；
 * - 打开了但还没设地址 / 还没取到数据；
 * - 数据已经是昨天的（dayKey ≠ 今天）——宁可不说，也别让角色描述昨天的天气。
 *
 * 组装器直接调用它（和背包、音乐实时状态一样属于「系统实时状态」注入，
 * 不绑定预设条目：预设里没写对应宏，角色也该知道此刻的天气）。
 */
export function buildWeatherContextForPrompt(now: number = Date.now(), userName: string = ""): string {
  try {
    const widgets = loadWidgets();
    // 两种天气组件（2×2 卡片 / 1×4 横条）都认这个开关
    const widget = widgets.find(
      (w) => WEATHER_WIDGET_TYPES.includes(w.type)
        && (w.config as Record<string, unknown> | undefined)?.[WEATHER_AWARE_KEY] === true,
    );
    if (!widget) return "";
    const cfg = (widget.config ?? {}) as Record<string, unknown>;
    const place = typeof cfg.place === "string" ? cfg.place.trim() : "";
    const wx = typeof cfg.wx === "string" ? cfg.wx.trim() : "";
    const temp = typeof cfg.temp === "number" ? cfg.temp : null;
    if (!place || temp === null || !wx) return "";
    const dayKey = typeof cfg.dayKey === "string" ? cfg.dayKey : "";
    if (dayKey && dayKey !== todayKey(new Date(now))) return "";

    const tmax = typeof cfg.tmax === "number" ? cfg.tmax : null;
    const tmin = typeof cfg.tmin === "number" ? cfg.tmin : null;
    const who = userName.trim() || "用户";
    const parts = [`${who}位于${place}`, `天气${wx}`];
    if (tmax !== null) parts.push(`今日最高温${tmax}℃`);
    if (tmin !== null) parts.push(`最低温${tmin}℃`);
    parts.push(`当前气温为${temp}℃`);
    return [
      "<weather>",
      `${parts.join("，")}。可以据此自然带出那边的天气，不必刻意提起。`,
      "</weather>",
    ].join("\n");
  } catch {
    return "";
  }
}

/* ── WMO 天气代码 → 中文天气文字 ──
   Open-Meteo 返回的是 WMO 4677 代码。组件的取图规则按「雷 / 雪 / 雾 / 雨 / 多云 / 晴 / 阴」
   几个关键词来分类，所以这里给出的文字必须落在这几类里。 */
const WMO_TEXT: Record<number, string> = {
  0: "晴",
  1: "晴间多云",
  2: "多云",
  3: "阴",
  45: "雾",
  48: "雾凇",
  51: "毛毛雨",
  53: "毛毛雨",
  55: "毛毛雨",
  56: "冻雨",
  57: "冻雨",
  61: "小雨",
  63: "中雨",
  65: "大雨",
  66: "冻雨",
  67: "冻雨",
  71: "小雪",
  73: "中雪",
  75: "大雪",
  77: "米雪",
  80: "阵雨",
  81: "阵雨",
  82: "暴雨",
  85: "阵雪",
  86: "阵雪",
  95: "雷阵雨",
  96: "雷阵雨",
  99: "雷阵雨",
};

export function weatherTextFromCode(code: number): string {
  return WMO_TEXT[code] ?? "晴";
}

/** 一条地址候选：用户从列表里点一条，等于自己确认「就是这儿」。 */
export type PlaceCandidate = {
  /** 同一条候选的稳定 key（地理编码自带的 id，缺了就用经纬度拼） */
  id: string;
  /** 短名，组件卡片上显示的就是它 */
  name: string;
  /** 行政区划 / 国家，用来在列表里区分重名（「朝阳」有好几个） */
  admin1?: string;
  admin2?: string;
  country?: string;
  lat: number;
  lon: number;
};

/** 候选的副标题：省/区 + 国家，重名时靠它分辨。 */
export function placeSubtitle(p: {
  admin1?: string;
  admin2?: string;
  country?: string;
}): string {
  const parts: string[] = [];
  for (const piece of [p.admin2, p.admin1, p.country]) {
    const v = (piece || "").trim();
    if (v && !parts.includes(v)) parts.push(v);
  }
  return parts.join(" · ");
}

type GeocodeResponse = {
  results?: Array<{
    id?: number;
    name?: string;
    latitude?: number;
    longitude?: number;
    admin1?: string;
    admin2?: string;
    country?: string;
  }>;
};

/**
 * 地址文字 → 候选列表（最多 8 条）。
 *
 * 为什么要列表而不是「取第一条」：同名地名太多（朝阳、鼓楼、长安……），
 * 只取第一条会把用户扔到几百公里外。让他在列表里点一条，等于自己确认了是哪儿。
 */
export async function searchPlaces(query: string, limit = 8): Promise<PlaceCandidate[]> {
  const q = query.trim();
  if (!q) return [];
  const url =
    "https://geocoding-api.open-meteo.com/v1/search" +
    `?name=${encodeURIComponent(q)}&count=${limit}&language=zh&format=json`;
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("连不上地址解析服务，检查一下网络");
  }
  if (!res.ok) throw new Error(`地址解析服务返回 HTTP ${res.status}`);
  const data = (await res.json()) as GeocodeResponse;
  const list = (data.results ?? [])
    .filter((r) => typeof r.name === "string" && typeof r.latitude === "number" && typeof r.longitude === "number")
    .map((r) => ({
      id: r.id !== undefined ? String(r.id) : `${r.latitude},${r.longitude}`,
      name: (r.name as string).trim(),
      admin1: r.admin1,
      admin2: r.admin2,
      country: r.country,
      lat: r.latitude as number,
      lon: r.longitude as number,
    }));
  if (!list.length) throw new Error(`没找到「${q}」，换个说法试试（一般只写城市名就够）`);
  return list;
}

/**
 * 地址文字 → 经纬度（只取第一条命中）。
 * 组件现在走 searchPlaces 让用户挑，这个保留给「只要一个结果」的调用方。
 */
export async function geocodePlace(query: string): Promise<{ name: string; lat: number; lon: number }> {
  const hit = (await searchPlaces(query, 1))[0];
  return { name: hit.name, lat: hit.lat, lon: hit.lon };
}

type ForecastResponse = {
  current?: { temperature_2m?: number; weather_code?: number };
  daily?: {
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    weather_code?: number[];
  };
};

/** 经纬度 → 当日天气快照。 */
export async function fetchWeather(lat: number, lon: number, place: string): Promise<WeatherSnapshot> {
  const url =
    "https://api.open-meteo.com/v1/forecast" +
    `?latitude=${lat}&longitude=${lon}` +
    "&current=temperature_2m,weather_code" +
    "&daily=temperature_2m_max,temperature_2m_min,weather_code" +
    "&timezone=auto&forecast_days=1";
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("连不上天气服务，检查一下网络");
  }
  if (!res.ok) throw new Error(`天气服务返回 HTTP ${res.status}`);
  const data = (await res.json()) as ForecastResponse;

  const tmaxRaw = data.daily?.temperature_2m_max?.[0];
  const tminRaw = data.daily?.temperature_2m_min?.[0];
  if (typeof tmaxRaw !== "number" || typeof tminRaw !== "number") {
    throw new Error("天气服务没有返回今日数据");
  }
  const code =
    typeof data.current?.weather_code === "number"
      ? data.current.weather_code
      : data.daily?.weather_code?.[0] ?? 0;
  const tempRaw = typeof data.current?.temperature_2m === "number" ? data.current.temperature_2m : tmaxRaw;

  return {
    place,
    lat,
    lon,
    temp: Math.round(tempRaw),
    tmax: Math.round(tmaxRaw),
    tmin: Math.round(tminRaw),
    wx: weatherTextFromCode(code),
    dayKey: todayKey(),
    fetchedAt: Date.now(),
  };
}
