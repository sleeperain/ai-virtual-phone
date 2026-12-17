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
  /** 数据所属的本地日期 YYYY-MM-DD，用来判断是否需要重新拉取 */
  dayKey: string;
};

/** 本地日期的 YYYY-MM-DD（零点切天用本地时区，不是 UTC）。 */
export function todayKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  return `${y}-${m < 10 ? "0" : ""}${m}-${d < 10 ? "0" : ""}${d}`;
}

/** 距离下一个本地零点还有多少毫秒（+300ms 缓冲，避免卡在整点上取到昨天的数据）。 */
export function msUntilNextMidnight(now: Date = new Date()): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  return Math.max(0, next.getTime() - now.getTime()) + 300;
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

type GeocodeResponse = {
  results?: Array<{
    name?: string;
    latitude?: number;
    longitude?: number;
  }>;
};

/** 地址文字 → 经纬度。查不到就抛错（错误信息是给用户看的人话）。 */
export async function geocodePlace(query: string): Promise<{ name: string; lat: number; lon: number }> {
  const q = query.trim();
  if (!q) throw new Error("先填一个地址");
  const url =
    "https://geocoding-api.open-meteo.com/v1/search" +
    `?name=${encodeURIComponent(q)}&count=1&language=zh&format=json`;
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("连不上地址解析服务，检查一下网络");
  }
  if (!res.ok) throw new Error(`地址解析服务返回 HTTP ${res.status}`);
  const data = (await res.json()) as GeocodeResponse;
  const hit = data.results?.[0];
  if (!hit || typeof hit.latitude !== "number" || typeof hit.longitude !== "number") {
    throw new Error(`没找到「${q}」这个地址`);
  }
  return { name: hit.name?.trim() || q, lat: hit.latitude, lon: hit.longitude };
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
  };
}
