"use client";

/**
 * 天气卡片（桌面组件）的图标：用 Phosphor Icons 这套标准图标库，不再自己画路径。
 *
 * 之前是照着最初 DIY 里的坐标手画的，有两个毛病：笔画粗细和圆角都是估的；
 * 一放大雨滴/闪电就被 48 格画框裁掉半截。换成标准图标库后这两个问题一起消失。
 *
 * 「几套画风」= Phosphor 的 weight（同一套图标家族，只换笔画重量和填充方式）：
 * 形状天然一致，不会出现「换套件之后云的比例变了」。
 *
 * 两层映射，保证图标永远跟着天气文字走：
 *   天气文字（「雷阵雨」「多云」「小雪」…）→ WeatherKind（7 种）
 *   WeatherKind → 标准图标库里的那枚图标
 *   WeatherKind + 选中套件 → weight
 *
 * 颜色一律 currentColor：外层文字色一变（深/浅底色自动切换），图标跟着变。
 */

import {
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Sun,
} from "@phosphor-icons/react";

export type WeatherKind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "thunder";

/**
 * 天气文字 → 图标品类。
 *
 * 判定顺序有讲究：先「雷」「雪」，再「雨」——否则「雷阵雨」会被「雨」先吃掉、
 * 「雨夹雪」也会被「雨」先吃掉；「阴」要排在「多云」前面（「阴转多云」算阴）。
 * 认不出来的文字兜底成「晴」。
 */
export function weatherKindFromText(text: string): WeatherKind {
  const v = (text || "").trim().toLowerCase();
  if (/雷|thunder|storm/.test(v)) return "thunder";
  if (/雪|snow|sleet|冰雹|hail/.test(v)) return "snow";
  if (/雨|rain|drizzle|shower/.test(v)) return "rain";
  if (/雾|霾|沙尘|扬沙|fog|mist|haze/.test(v)) return "fog";
  if (/阴|overcast/.test(v)) return "cloudy";
  if (/多云|少云|云|partly|cloud/.test(v)) return "partly";
  return "clear";
}

type PhIcon = typeof Sun;

/** 品类 → 标准图标。全是 Phosphor 同一套天气图标，视觉重量天然一致。 */
const KIND_ICON: Record<WeatherKind, PhIcon> = {
  clear: Sun,
  partly: CloudSun,
  cloudy: Cloud,
  fog: CloudFog,
  rain: CloudRain,
  snow: CloudSnow,
  thunder: CloudLightning,
};

/**
 * Phosphor 的笔画重量。四个可选套件只是在这六个值里挑，
 * 形状完全一致、只有粗细/填充的区别——所以轮换画风时图标不会「变个样」。
 */
type WxWeight = "thin" | "light" | "regular" | "bold" | "fill" | "duotone";

export type WeatherIconSetId = "solid" | "line" | "duotone" | "minimal";

/**
 * 套件清单。id 沿用第一版（solid/line/duotone/minimal），
 * 已经存过 iconSet 的组件配置不需要迁移。
 */
export const WEATHER_ICON_SETS: ReadonlyArray<{
  id: WeatherIconSetId;
  name: string;
  weight: WxWeight;
}> = [
  { id: "solid", name: "实心", weight: "fill" },
  { id: "line", name: "线稿", weight: "regular" },
  { id: "duotone", name: "双色", weight: "duotone" },
  { id: "minimal", name: "细线", weight: "thin" },
];

export const DEFAULT_WEATHER_ICON_SET: WeatherIconSetId = "solid";

/** 存档里的 iconSet 认不出来（老数据、手改坏了）就回退到默认套件。 */
export function resolveWeatherIconSet(id: unknown): WeatherIconSetId {
  return WEATHER_ICON_SETS.some((s) => s.id === id) ? (id as WeatherIconSetId) : DEFAULT_WEATHER_ICON_SET;
}

export function weatherIconWeight(id: unknown): WxWeight {
  const set = WEATHER_ICON_SETS.find((s) => s.id === resolveWeatherIconSet(id));
  return set?.weight ?? "fill";
}

/**
 * 渲染图标。尺寸交给外层 CSS（.wg-wx-ico 按 --app-text-scale 缩放），
 * 这里的 size 只是给个合理的默认值，CSS 的 width/height 会盖掉它。
 */
export function WeatherIcon({
  kind,
  setId,
  className,
  size = 48,
}: {
  kind: WeatherKind;
  setId?: string;
  className?: string;
  size?: number;
}) {
  const Icon = KIND_ICON[kind] ?? Sun;
  return (
    <Icon
      className={className}
      weight={weatherIconWeight(setId)}
      size={size}
      color="currentColor"
      aria-hidden="true"
      focusable="false"
    />
  );
}
