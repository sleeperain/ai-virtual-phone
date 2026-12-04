"use client";

/**
 * 手记页「时间戳上方那一行」：天气图标 + 所在地 / 心情。
 *
 * 全部离线：只读日记数据里已有的 `weather` / `mood` 字段，
 * 以及本地资料里用户自己填的所在地。不联网、不取 IP、不读定位。
 *
 * ## 为什么这一行的时间戳样式是"白拿"的
 *
 * 组件根节点直接复用时间戳那一行的类 `.diary-flat-card-footer`，
 * 内容全部装进**一个** `.diary-flat-card-time-group`。于是下面这些
 * 全部由 styles/diary.css 里既有的规则提供，本文件一个数值都不用写：
 *
 * | 属性 | 来源 |
 * |---|---|
 * | 字号 12px | `.diary-flat-card-footer { font-size }` |
 * | 颜色 #bcbcbc | `.diary-flat-card-footer { color }` |
 * | 行高 1（不是正文 1.7） | `.diary-flat-card-footer { line-height }` |
 * | 图标与文字 4px | `.diary-flat-card-time-group { gap }` |
 * | 左缩进 43px（对齐作者名） | `.diary-hub-entries .diary-flat-card-footer .diary-flat-card-time-group` |
 * | 图标消除基线缝隙、不被压缩 | `.diary-flat-card-footer svg` |
 * | 图标颜色跟随文字 | `.diary-flat-clock-svg { color: inherit }` |
 *
 * 例外只有一处：本文件给根节点多挂一个 `.diary-weather-meta`，
 * 那一行的文字补半档字号（同字号下汉字比数字显小，理由见 styles/diary.css）。
 */

import {
    Cloud,
    CloudFog,
    CloudLightning,
    CloudRain,
    CloudSnow,
    CloudSun,
    Sun,
    type LucideIcon,
} from "lucide-react";

export type WeatherIconKind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "thunder";

/**
 * 把天气文字归类到几种图标。
 *
 * 匹配顺序很重要：先判「雷」和「雪」，再判「雨」——
 * 否则「雷阵雨」会被「雨」先吃掉、「雨夹雪」也会被「雨」先吃掉。
 * 认不出来的文字返回 null，调用方据此整行不显示。
 */
export function weatherIconKindFromText(text: string): WeatherIconKind | null {
    const value = (text || "").trim().toLowerCase();
    if (!value) return null;

    if (/雷|thunder|storm/.test(value)) return "thunder";
    if (/雪|snow|sleet|冰雹|hail/.test(value)) return "snow";
    if (/雾|霾|沙尘|扬沙|fog|mist|haze|smoke/.test(value)) return "fog";
    if (/雨|rain|drizzle|shower/.test(value)) return "rain";
    if (/阴|cloudy|overcast/.test(value)) return "cloudy";
    // 「多云」「少云」「晴转多云」都归到「多云」这枚「太阳带云」
    if (/多云|少云|云|partly|cloud/.test(value)) return "partly";
    if (/晴|sun|clear|hot/.test(value)) return "clear";
    return null;
}

/**
 * 天气图标：直接用 lucide 的天气图标集。
 *
 * 之前这里是自己手绘的路径，有两个毛病：
 * 1. **不够标准**——图形比例、圆角半径都是估着画的，和 lucide 那套对不上；
 * 2. **一放大就缺角**——云 / 雨 / 雪当初是按小尺寸画的，只占 24 格画框的 9~12 格，
 *    为了让它们看起来和时钟一样大，只能给每枚配一个 scale + 位移把笔画撑开，
 *    撑到边上的雨滴、闪电就被 viewBox 裁掉了半截。
 *
 * 换成 lucide 之后这两个问题一起消失：时间戳那枚时钟本来就是 lucide 的 Clock3，
 * 天气图标和它同属一套图标家族——同样 24 格、同样描边、同样光学校正，
 * 不用缩放也不用位移，笔画自然一样重、一样大，更不会越界。
 */
const WEATHER_ICONS: Record<WeatherIconKind, LucideIcon> = {
    clear: Sun,
    partly: CloudSun,
    cloudy: Cloud,
    fog: CloudFog,
    rain: CloudRain,
    snow: CloudSnow,
    thunder: CloudLightning,
};

/**
 * 天气图标。尺寸由调用方给（传时间戳用的同一个常量），
 * 描边宽度也和时间戳那枚 Clock3 一致，两枚放在同一行才是同一视觉重量。
 */
export function WeatherIcon({ kind, size, label }: { kind: WeatherIconKind; size: number; label?: string }) {
    const Icon = WEATHER_ICONS[kind] ?? Cloud;
    return (
        <Icon
            size={size}
            // 和 .diary-flat-clock-svg 那条规则配合：颜色跟随这一行的文字色
            className="diary-flat-clock-svg"
            strokeWidth={1.8}
            focusable="false"
            // 天气只画图标不写文字，所以原文挂在 aria-label 上，读屏仍能听到「小雨」
            {...(label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const })}
        />
    );
}

/**
 * 时间戳上方那一行。
 *
 * - **我写的日记**：天气图标 +「用户设置 → 资料 → 所在地」；
 * - **角色写的日记**：天气图标 + 该篇的 `mood`（角色没有所在地这个概念）。
 *
 * 三个条件缺一个就整行不出现：
 * 1. 天气字段为空；
 * 2. 所在地 / 心情为空；
 * 3. 天气文字认不出对应图标（例如手填了「闷」）。
 *
 * 不做「缺一段就显示另一段」的半截展示，也不做「有文字没图标」的残缺样子。
 */
export function DiaryWeatherIcon({
    weather,
    mood,
    location,
    isMine,
    size,
}: {
    weather: string;
    /** 仅角色日记使用：心情文字 */
    mood?: string;
    /** 仅我的日记使用：个人主页填的所在地 */
    location?: string;
    isMine: boolean;
    size: number;
}) {
    const weatherText = (weather || "").trim();
    // 我 → 所在地；角色 → 心情
    const tailText = isMine ? (location || "").trim() : (mood || "").trim();

    if (!weatherText || !tailText) return null;

    const kind = weatherIconKindFromText(weatherText);
    if (!kind) return null;

    return (
        // 容器就是时间戳那一行的类，内部只有一个 time-group：
        // 43px 缩进、12px 字号、#bcbcbc、行高 1、图标 4px 间距全部由
        // styles/diary.css 里既有的规则给出，本组件不设任何样式。
        // 额外那个 .diary-weather-meta 只用来给这一行的字补半档字号。
        <div className="diary-flat-card-footer diary-weather-meta">
            <span className="diary-flat-card-time-group">
                <WeatherIcon kind={kind} size={size} label={weatherText} />
                <span className="diary-flat-card-time">{tailText}</span>
            </span>
        </div>
    );
}
