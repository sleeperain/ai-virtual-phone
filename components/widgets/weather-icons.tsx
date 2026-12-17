"use client";

/**
 * 天气卡片（桌面组件）的图标库：多套画风 + 按天气文字自动选形。
 *
 * 两层映射：
 *   天气文字（「雷阵雨」「多云」「小雪」…）→ WeatherKind（7 种）
 *   WeatherKind + 当前选中的套件 → 具体 SVG
 * 所以不管用哪一套画风，图标都跟着天气文字走，不会出现「文字写小雪、图标画太阳」。
 *
 * 所有图形都只用 currentColor 上色，颜色由外层文字色决定 ——
 * 组件那边一换深/浅底色，图标跟着一起变，这里不需要第二处配色。
 *
 * 画框统一 48×48（和最初 DIY 里的尺寸一致），要加新套件只需在 WEATHER_ICON_SETS
 * 里追加一条 { id, name, render }，组件和设置弹窗会自动出现在选项里。
 */

import type { ReactNode } from "react";

export type WeatherKind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "thunder";

/**
 * 天气文字 → 图标品类。
 *
 * 判定顺序有讲究：先「雷」「雪」，再「雨」——否则「雷阵雨」会被「雨」先吃掉、
 * 「雨夹雪」也会被「雨」先吃掉。「阴」要排在「多云」前面（「阴转多云」算阴）。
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

/* ── 共用路径 ── */
const P_CLOUD = "M14 30a7 7 0 0 1 .6-14 10 10 0 0 1 18.8 2.4A6.4 6.4 0 0 1 32.5 30z";
const P_CLOUD_PARTLY = "M9 36a7 7 0 0 1 .6-13.9 9.8 9.8 0 0 1 18.4 2.3A6.4 6.4 0 0 1 27.5 36z";
const P_RAYS = "M24 4.6V9M24 39v4.4M4.6 24H9M39 24h4.4M10.3 10.3l3.1 3.1M34.6 34.6l3.1 3.1M37.7 10.3l-3.1 3.1M13.4 34.6l-3.1 3.1";
const P_DROPS = "M18 35.5l-1.5 5M25 35.5l-1.5 5M32 35.5l-1.5 5";
const P_BOLT = "M26 30l-6 9h4.4l-1.4 6 6.6-10h-4.6z";

/* ── 套件 1：实心（最早那版，粗笔画、实心块） ── */
function renderSolid(kind: WeatherKind): ReactNode {
  switch (kind) {
    case "clear":
      return (
        <>
          <circle cx="24" cy="24" r="8.5" fill="currentColor" />
          <g className="wg-wx-spin" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
            <path d={P_RAYS} />
          </g>
        </>
      );
    case "partly":
      return (
        <>
          <circle cx="32" cy="17" r="6.4" fill="currentColor" />
          <path d={P_CLOUD_PARTLY} fill="currentColor" />
        </>
      );
    case "cloudy":
      return <path d={P_CLOUD} fill="currentColor" />;
    case "fog":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" />
          <g stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
            <path d="M14 34.5H26M22 40H34" />
          </g>
        </>
      );
    case "rain":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" />
          <g stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
            <path d={P_DROPS} />
          </g>
        </>
      );
    case "snow":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" />
          <g fill="currentColor">
            <circle cx="18" cy="37" r="2" />
            <circle cx="25" cy="39.5" r="2" />
            <circle cx="32" cy="37" r="2" />
          </g>
        </>
      );
    case "thunder":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" />
          <path d={P_BOLT} fill="currentColor" />
        </>
      );
  }
}

/* ── 套件 2：线稿（只描边、圆头线，最像系统图标） ── */
const LINE_PROPS = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 3,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function renderLine(kind: WeatherKind): ReactNode {
  switch (kind) {
    case "clear":
      return (
        <>
          <circle cx="24" cy="24" r="8.5" {...LINE_PROPS} />
          <g className="wg-wx-spin" {...LINE_PROPS}>
            <path d={P_RAYS} />
          </g>
        </>
      );
    case "partly":
      // 太阳挪到右上角、画小一圈：和云轮廓不重叠，描边才不打架
      return (
        <>
          <circle cx="37" cy="11" r="4" {...LINE_PROPS} />
          <path d={P_CLOUD_PARTLY} {...LINE_PROPS} />
        </>
      );
    case "cloudy":
      return <path d={P_CLOUD} {...LINE_PROPS} />;
    case "fog":
      return (
        <>
          <path d={P_CLOUD} {...LINE_PROPS} />
          <g {...LINE_PROPS} strokeWidth={2.6}>
            <path d="M14 34.5H26M22 40H34" />
          </g>
        </>
      );
    case "rain":
      return (
        <>
          <path d={P_CLOUD} {...LINE_PROPS} />
          <g {...LINE_PROPS} strokeWidth={2.6}>
            <path d={P_DROPS} />
          </g>
        </>
      );
    case "snow":
      return (
        <>
          <path d={P_CLOUD} {...LINE_PROPS} />
          <g {...LINE_PROPS} strokeWidth={2.2}>
            <circle cx="18" cy="37" r="1.9" />
            <circle cx="25" cy="39.5" r="1.9" />
            <circle cx="32" cy="37" r="1.9" />
          </g>
        </>
      );
    case "thunder":
      return (
        <>
          <path d={P_CLOUD} {...LINE_PROPS} />
          <path d={P_BOLT} {...LINE_PROPS} strokeWidth={2.4} />
        </>
      );
  }
}

/* ── 套件 3：双色（主形实心 + 次要元素压到半透明，做出层次） ── */
function renderDuotone(kind: WeatherKind): ReactNode {
  switch (kind) {
    case "clear":
      return (
        <>
          <g className="wg-wx-spin" stroke="currentColor" strokeWidth="3" strokeLinecap="round" opacity="0.4">
            <path d={P_RAYS} />
          </g>
          <circle cx="24" cy="24" r="9" fill="currentColor" />
        </>
      );
    case "partly":
      return (
        <>
          <circle cx="32" cy="17" r="6.4" fill="currentColor" opacity="0.42" />
          <path d={P_CLOUD_PARTLY} fill="currentColor" />
        </>
      );
    case "cloudy":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" opacity="0.35" transform="translate(5 -6)" />
          <path d={P_CLOUD} fill="currentColor" />
        </>
      );
    case "fog":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" opacity="0.5" />
          <g stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
            <path d="M14 34.5H26M22 40H34" />
          </g>
        </>
      );
    case "rain":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" />
          <g stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" opacity="0.55">
            <path d={P_DROPS} />
          </g>
        </>
      );
    case "snow":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" opacity="0.85" />
          <g fill="currentColor" opacity="0.55">
            <circle cx="18" cy="37" r="2" />
            <circle cx="25" cy="39.5" r="2" />
            <circle cx="32" cy="37" r="2" />
          </g>
        </>
      );
    case "thunder":
      return (
        <>
          <path d={P_CLOUD} fill="currentColor" opacity="0.4" />
          <path d={P_BOLT} fill="currentColor" />
        </>
      );
  }
}

/* ── 套件 4：极简（细笔画、省掉细节，小尺寸下最清爽） ── */
const MINI_PROPS = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function renderMinimal(kind: WeatherKind): ReactNode {
  switch (kind) {
    case "clear":
      return (
        <>
          <circle cx="24" cy="24" r="9" {...MINI_PROPS} />
          <g {...MINI_PROPS} className="wg-wx-spin">
            <path d="M24 5.4V8M24 40v2.6M5.4 24H8M40 24h2.6" />
          </g>
        </>
      );
    case "partly":
      return (
        <>
          <circle cx="37.5" cy="10.5" r="3.4" {...MINI_PROPS} />
          <path d={P_CLOUD_PARTLY} {...MINI_PROPS} />
        </>
      );
    case "cloudy":
      return <path d={P_CLOUD} {...MINI_PROPS} />;
    case "fog":
      return (
        <>
          <path d={P_CLOUD} {...MINI_PROPS} />
          <path d="M15 34.5H27" {...MINI_PROPS} />
        </>
      );
    case "rain":
      return (
        <>
          <path d={P_CLOUD} {...MINI_PROPS} />
          <path d="M19 35.5l-1.4 5M29 35.5l-1.4 5" {...MINI_PROPS} />
        </>
      );
    case "snow":
      return (
        <>
          <path d={P_CLOUD} {...MINI_PROPS} />
          <g fill="currentColor">
            <circle cx="21" cy="37.5" r="1.6" />
            <circle cx="29" cy="37.5" r="1.6" />
          </g>
        </>
      );
    case "thunder":
      return (
        <>
          <path d={P_CLOUD} {...MINI_PROPS} />
          <path d={P_BOLT} {...MINI_PROPS} strokeWidth={2} />
        </>
      );
  }
}

export type WeatherIconSetId = "solid" | "line" | "duotone" | "minimal";

export const WEATHER_ICON_SETS: ReadonlyArray<{
  id: WeatherIconSetId;
  name: string;
  render: (kind: WeatherKind) => ReactNode;
}> = [
  { id: "solid", name: "实心", render: renderSolid },
  { id: "line", name: "线稿", render: renderLine },
  { id: "duotone", name: "双色", render: renderDuotone },
  { id: "minimal", name: "极简", render: renderMinimal },
];

export const DEFAULT_WEATHER_ICON_SET: WeatherIconSetId = "solid";

/** 存档里的 iconSet 认不出来（老数据、手改坏了）就回退到默认套件。 */
export function resolveWeatherIconSet(id: unknown): WeatherIconSetId {
  return WEATHER_ICON_SETS.some((s) => s.id === id) ? (id as WeatherIconSetId) : DEFAULT_WEATHER_ICON_SET;
}

/** 按品类 + 套件渲染图形（放在 48×48 的 <svg> 里用）。 */
export function WeatherIconGlyph({ kind, setId }: { kind: WeatherKind; setId?: string }) {
  const set =
    WEATHER_ICON_SETS.find((s) => s.id === resolveWeatherIconSet(setId)) ?? WEATHER_ICON_SETS[0];
  return <>{set.render(kind)}</>;
}
