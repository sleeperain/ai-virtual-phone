"use client";

/**
 * 手记里的「天气」字段（写日记时手填的那行文字，如「晴」「小雨」）的图标展示。
 *
 * 完全本地：只读日记数据里已有的文字，不请求任何接口、不拿 IP、不联网。
 * 所以不存在行踪泄露的问题 —— 显示什么完全取决于写日记时填了什么。
 */

export type WeatherIconKind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "thunder";

/**
 * 把天气文字归类到几种图标。
 *
 * 匹配顺序很重要：先判「雷」和「雪」，再判「雨」——
 * 否则「雷阵雨」会被「雨」先吃掉、「雨夹雪」会被「雨」先吃掉。
 * 认不出来的文字返回 null，调用方就不画图标（改成直接显示原文，至少不丢信息）。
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
 * 天气图标：统一 24 格、描边式，和 lucide 那枚时钟同一路视觉重量。
 * 尺寸由调用方给 —— 传时间戳用的同一个常量，两者就一样大。
 */
export function WeatherIcon({ kind, size, label }: { kind: WeatherIconKind; size: number; label?: string }) {
    const common = {
        // 复用时间戳那枚时钟图标的类：尺寸和颜色因此和它完全一致
        className: "diary-flat-clock-svg",
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.8,
        strokeLinecap: "round" as const,
        strokeLinejoin: "round" as const,
        // 天气只画图标不写文字，所以原文挂在 aria-label 上，读屏仍能听到「小雨」
        ...(label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const }),
        focusable: "false" as const,
    };

    if (kind === "clear") {
        return (
            <svg {...common}>
                <circle cx="12" cy="12" r="4" />
                <path d="M12 3v1.8M12 19.2V21M3 12h1.8M19.2 12H21M5.6 5.6l1.3 1.3M17.1 17.1l1.3 1.3M18.4 5.6l-1.3 1.3M6.9 17.1l-1.3 1.3" />
            </svg>
        );
    }

    if (kind === "partly") {
        return (
            <svg {...common}>
                {/* 左上角半颗太阳，右下压一朵云 */}
                <circle cx="8" cy="7.4" r="2.8" />
                <path d="M8 2.8v1.3M3.4 7.4h1.3M4.9 4.3l.9.9" />
                <path d="M10.6 18.6h7a3 3 0 0 0 .3-5.99A4.3 4.3 0 0 0 10 12.4a2.9 2.9 0 0 0 .6 6.2z" />
            </svg>
        );
    }

    if (kind === "fog") {
        return (
            <svg {...common}>
                <path d="M6 8.4h12M4 12.4h16M6.6 16.4h10.8" />
            </svg>
        );
    }

    if (kind === "rain") {
        return (
            <svg {...common}>
                <path d="M7 14.6h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.9 3.1 3.1 0 0 0 7 14.6z" />
                <path d="M8.4 17.2v2.2M12 17.2v2.6M15.6 17.2v2.2" />
            </svg>
        );
    }

    if (kind === "snow") {
        return (
            <svg {...common}>
                <path d="M7 14.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.5 3.1 3.1 0 0 0 7 14.2z" />
                <path d="M8.4 17.4v2M7.5 18.4h1.8M12 18.4v2.4M11 19.6h2M15.6 17.4v2M14.7 18.4h1.8" />
            </svg>
        );
    }

    if (kind === "thunder") {
        return (
            <svg {...common}>
                <path d="M7 14.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.5 3.1 3.1 0 0 0 7 14.2z" />
                <path d="M13 15.4l-2.4 3.6h2.8l-1.6 2.6" />
            </svg>
        );
    }

    // cloudy：单朵云，兜底形状
    return (
        <svg {...common}>
            <path d="M7 17.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 11.5 3.1 3.1 0 0 0 7 17.2z" />
        </svg>
    );
}

/**
 * 手记页时间戳上方那一行：`图标 文字`，两段文字各由作者身份决定。
 *
 * - **我写的日记**：天气图标 + `entry.weather`，后面接「用户设置 → 资料 → 所在地」。
 *   所在地是用户自己在个人主页填的文本，不是设备 IP —— 填什么显示什么。
 * - **角色写的日记**：角色没有所在地这个概念，改为显示 `entry.mood`（心情）。
 *
 * 三种数据全部来自本地档案与日记本身，不联网、不取 IP、不读定位。
 *
 * 要不要显示是「整行」级别的判断，三个条件缺一个就整行不出现：
 * 1. 天气字段为空；
 * 2. 心情 / 所在地为空；
 * 3. 天气文字认不出对应图标（例如手填了「闷」）。
 *
 * 不做「缺一段就显示另一段」的半截展示 —— 一行只有一段文字、
 * 或者有文字却没有图标，反而更容易被看成是渲染出错了。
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

    // 三段缺任意一段就整行不显示：天气没写、或者地区/心情没写，都不出这一行
    if (!weatherText || !tailText) return null;

    // 天气文字必须能认成一种图标，否则整行不显示。
    // 认不出来的（比如手填了「闷」「还行」）宁可不画这一行，
    // 也不要出现「有文字没图标」的残缺样子。
    const kind = weatherIconKindFromText(weatherText);
    if (!kind) return null;

    return (
        // 容器直接套用时间戳那一行的类（.diary-flat-card-footer）：
        // 字号、字体、颜色、左缩进全部由它决定，所以和时间戳必然对齐、同大小。
        // 之前只复用了里面的 time-group，容器是自己写的，于是字号退回正文、
        // 左边缘也少了一层缩进 —— 那正是「没对齐、字还变大了」的原因。
        <div className="diary-flat-card-footer diary-weather-line">
            {/* 天气只出图标：既然已经转成图形，再跟一段「晴」是重复信息。
                原文仍挂在 aria-label 上，读屏能听到具体是什么天气 */}
            <WeatherIcon kind={kind} size={size} label={weatherText} />
            {/* 第二段：我的日记显示所在地，角色的日记显示心情（都是纯文字，不配图标） */}
            <span className="diary-flat-card-time-group">
                <span className="diary-flat-card-time">{tailText}</span>
            </span>
        </div>
    );
}
