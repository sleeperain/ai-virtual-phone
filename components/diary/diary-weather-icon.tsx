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
 * 例外只有两处，都是为了"看起来一样大"：
 * 1. 本文件给根节点多挂一个 `.diary-weather-meta`，那一行的文字补半档字号；
 * 2. 天气图标的笔画按形状各自放大（见下面的 place / strokeFor 注释）。
 */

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
 * 视觉尺寸为什么需要单独调：
 *
 * 这枚图标和时间戳那枚 lucide 时钟拿走的是同一个 `size`（列表 15、详情 16），
 * 画框也都是 24 格。但 lucide 的 Clock3 外圈半径 10，墨迹几乎铺满 20 格；
 * 而这套手画的小天气图，云只有 9~12 格宽、雾是三条横线——
 * 同一个 15px 外框，肉眼看到的墨迹差出一倍，所以天气图标显得比时钟小一圈。
 *
 * 解法不是改调用方传进来的 size（那会让外框也变大、行高被撑开），
 * 而是把 `viewBox` 里的笔画本身放大、重新摆到画框中央。
 *
 * ## 两个注意点
 *
 * 1. **描边会跟着 scale 一起放大**。放大 k 倍而不补偿，线就从 1.8 变成 1.8k，
 *    明显比时钟粗。所以每组都带 `strokeWidth={strokeFor(k)}`，把屏幕上的
 *    线宽拉回 1.8 画框单位——跟时钟一模一样。
 * 2. **雨 / 雪 / 雷的纵向太长**（云下面还挂着水滴、雪花、闪电），
 *    整体放大到云够宽时下沿会被画框裁掉。所以这类拆成两组：
 *    云一组放大并上移，降水一组缩小并下移，各占画框上下半区。
 */

/** 线条视觉粗细：屏幕上恒为 1.8 画框单位（与时钟那枚同一重量），组内按 k 反算 */
const strokeFor = (k: number) => Number((1.8 / k).toFixed(2));

/** 把形状放大 k 倍：以原本的视觉中心 (fromX, fromY) 为准，搬到 (toX, toY) */
const place = (k: number, fromX: number, fromY: number, toX: number, toY: number) =>
    `translate(${toX} ${toY}) scale(${k}) translate(${-fromX} ${-fromY})`;

/**
 * 天气图标：统一 24 格、描边式，和 lucide 那枚时钟同一路视觉重量。
 * 外框尺寸由调用方给（传时间戳用的同一个常量），墨迹大小由各组 transform 决定。
 *
 * 下面每个 place 里的中心点都是按该形状原始路径算出来的包围盒中心，
 * 目标点则保证放大后的墨迹（含描边）落在 0~24 画框内、且上下留白均匀。
 */
export function WeatherIcon({ kind, size, label }: { kind: WeatherIconKind; size: number; label?: string }) {
    const common = {
        // 时间戳那枚时钟图标的类：颜色跟随这一行的文字色
        className: "diary-flat-clock-svg",
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        // clear 不缩放的兜底值；其余分支在 <g> 上按 strokeFor 覆盖
        strokeWidth: 1.8,
        strokeLinecap: "round" as const,
        strokeLinejoin: "round" as const,
        // 天气只画图标不写文字，所以原文挂在 aria-label 上，读屏仍能听到「小雨」
        ...(label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const }),
        focusable: "false" as const,
    };

    if (kind === "clear") {
        // 晴：太阳 + 八向光芒，原始路径本来就铺到 3~21 格，和时钟几乎等大，保持 1:1
        return (
            <svg {...common}>
                <circle cx="12" cy="12" r="4" />
                <path d="M12 3v1.8M12 19.2V21M3 12h1.8M19.2 12H21M5.6 5.6l1.3 1.3M17.1 17.1l1.3 1.3M18.4 5.6l-1.3 1.3M6.9 17.1l-1.3 1.3" />
            </svg>
        );
    }

    if (kind === "partly") {
        // 晴转多云：太阳（左上）+ 云（右下）整体放大 1.12，原始中心 (10.65, 10.7)
        return (
            <svg {...common}>
                <g transform={place(1.12, 10.65, 10.7, 12, 12)} strokeWidth={strokeFor(1.12)}>
                    {/* 左上角半颗太阳，右下压一朵云 */}
                    <circle cx="8" cy="7.4" r="2.8" />
                    <path d="M8 2.8v1.3M3.4 7.4h1.3M4.9 4.3l.9.9" />
                    <path d="M10.6 18.6h7a3 3 0 0 0 .3-5.99A4.3 4.3 0 0 0 10 12.4a2.9 2.9 0 0 0 .6 6.2z" />
                </g>
            </svg>
        );
    }

    if (kind === "fog") {
        // 雾：三条横线，宽度已近满框，只放大到 1.1 并补一点线宽，否则比其余几枚发虚
        return (
            <svg {...common}>
                <g transform={place(1.1, 12, 12.4, 12, 12)} strokeWidth={strokeFor(1.1)}>
                    <path d="M6 8.4h12M4 12.4h16M6.6 16.4h10.8" />
                </g>
            </svg>
        );
    }

    if (kind === "rain") {
        // 雨：云放大 1.4（原来只有 9.6 格宽），雨滴单独缩小 1.15 挂到下半区
        return (
            <svg {...common}>
                <g transform={place(1.4, 11.5, 10.05, 12, 9.7)} strokeWidth={strokeFor(1.4)}>
                    <path d="M7 14.6h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.9 3.1 3.1 0 0 0 7 14.6z" />
                </g>
                <g transform={place(1.15, 12, 18.5, 12, 19.1)} strokeWidth={strokeFor(1.15)}>
                    <path d="M8.4 17.2v2.2M12 17.2v2.6M15.6 17.2v2.2" />
                </g>
            </svg>
        );
    }

    if (kind === "snow") {
        // 雪：云同上半区放大 1.4，雪花缩小 1.1 挂到下半区
        return (
            <svg {...common}>
                <g transform={place(1.4, 11.5, 9.64, 12, 9.5)} strokeWidth={strokeFor(1.4)}>
                    <path d="M7 14.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.5 3.1 3.1 0 0 0 7 14.2z" />
                </g>
                <g transform={place(1.1, 12, 19.1, 12, 19.7)} strokeWidth={strokeFor(1.1)}>
                    <path d="M8.4 17.4v2M7.5 18.4h1.8M12 18.4v2.4M11 19.6h2M15.6 17.4v2M14.7 18.4h1.8" />
                </g>
            </svg>
        );
    }

    if (kind === "thunder") {
        // 雷：云放大 1.4，闪电单独挂到下半区（原闪电纵向到 21.6，跟着云一起放大会被裁掉）
        return (
            <svg {...common}>
                <g transform={place(1.4, 11.5, 9.64, 12, 9.5)} strokeWidth={strokeFor(1.4)}>
                    <path d="M7 14.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 8.5 3.1 3.1 0 0 0 7 14.2z" />
                </g>
                <g transform={place(1.1, 12, 18.5, 12, 19.2)} strokeWidth={strokeFor(1.1)}>
                    <path d="M13 15.4l-2.4 3.6h2.8l-1.6 2.6" />
                </g>
            </svg>
        );
    }

    // cloudy（阴）：单朵云，没有降水可让位，可以直接放大到 1.65 铺满画框
    return (
        <svg {...common}>
            <g transform={place(1.65, 11.5, 12.65, 12, 12)} strokeWidth={strokeFor(1.65)}>
                <path d="M7 17.2h9.4a3.4 3.4 0 0 0 .3-6.79A4.8 4.8 0 0 0 7.9 11.5 3.1 3.1 0 0 0 7 17.2z" />
            </g>
        </svg>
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
