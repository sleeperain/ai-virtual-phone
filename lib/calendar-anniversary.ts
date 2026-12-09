"use client";

// 日历的「纪念日」：和日程、备忘录都不是一类东西——
// 日程有起止时间、要占时间轴、会进角色提示词；纪念日只有「一个名字 + 一个日子 + 倒数还是正数」。
// 所以单独一个存储键：清日程、按日期清除、删备忘录都不会连带删掉纪念日。
// 目前只在日历的弹窗页里展示，不进时间轴、不进提示词；以后要做桌面组件或让角色读到，
// 直接复用这里的 loadAnniversaries / describeAnniversary 就行。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const ANNIVERSARY_KEY = "ai_phone_calendar_anniversaries_v1";
registerKvMigration(ANNIVERSARY_KEY);

/** countdown = 倒数（离目标日还有多少天）；countup = 正数（从起始日已经过去多少天） */
export type AnniversaryMode = "countdown" | "countup";
/** yearly = 每年重复（生日、纪念日这类）；none = 只算这一次 */
export type AnniversaryRepeat = "yearly" | "none";

export type CalendarAnniversary = {
    id: string;
    name: string;
    mode: AnniversaryMode;
    /** YYYY-MM-DD。倒数时是目标日，正数时是起始日 */
    date: string;
    /** 相关角色 id；空串 = 不关任何角色 */
    characterId: string;
    repeat: AnniversaryRepeat;
    note: string;
    /** 置顶到桌面组件：全局只允许一条，新的置顶会自动取消旧的 */
    pinned: boolean;
    createdAt: string;
    updatedAt: string;
};

export const ANNIVERSARY_MODES: Array<[AnniversaryMode, string]> = [
    ["countdown", "倒数"],
    ["countup", "正数"],
];

export const ANNIVERSARY_REPEATS: Array<[AnniversaryRepeat, string]> = [
    ["yearly", "每年重复"],
    ["none", "不重复"],
];

const DAY_MS = 86400000;

/** YYYY-MM-DD → 当天 0 点的本地 Date。别直接 new Date("2025-01-01")，那按 UTC 解析会差一天 */
export function parseAnniversaryDate(value: unknown): Date | null {
    if (typeof value !== "string") return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isNaN(date.getTime()) ? null : date;
}

export function toStartOfDay(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function toIsoDay(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

/** 每年重复时把日期落到「离今天最近的那一次」：倒数取还没到的这次，正数取刚过的那次 */
function resolveOccurrence(base: Date, today: Date, repeat: AnniversaryRepeat, mode: AnniversaryMode): Date {
    if (repeat !== "yearly") return base;
    const thisYear = new Date(today.getFullYear(), base.getMonth(), base.getDate());
    if (mode === "countdown") {
        // 今年这次已经过了就等的明年（2 月 29 日在平年会落到 3 月 1 日，和 Date 的行为一致）
        return thisYear.getTime() >= today.getTime()
            ? thisYear
            : new Date(today.getFullYear() + 1, base.getMonth(), base.getDate());
    }
    return thisYear.getTime() <= today.getTime()
        ? thisYear
        : new Date(today.getFullYear() - 1, base.getMonth(), base.getDate());
}

export type AnniversarySummary = {
    /** 非负天数 */
    days: number;
    /** true = 日子还在前面，false = 已经过去了（只用来判断方向，措辞看 mode） */
    ahead: boolean;
    /** 名称后面接的那个词：「还有」/「已经」，按模式定，见下面注释 */
    word: string;
    /** 实际生效的那一天（每年重复时会挪到今年或明年） */
    occurrence: Date;
};

/**
 * 一条纪念日的天数与「还有 / 已经」。
 *
 * 措辞跟「模式」绑死，不跟日期方向绑：
 *   正数（已经过去多少天）→「已经」，倒数（离目标还有多少天）→「还有」。
 * 天数是绝对值；要调措辞只改 word 这一行。
 */
export function describeAnniversary(
    item: Pick<CalendarAnniversary, "date" | "mode" | "repeat">,
    today: Date,
): AnniversarySummary | null {
    const base = parseAnniversaryDate(item.date);
    if (!base) return null;
    const occurrence = resolveOccurrence(base, toStartOfDay(today), item.repeat, item.mode);
    const diff = Math.round((occurrence.getTime() - toStartOfDay(today).getTime()) / DAY_MS);
    return {
        days: Math.abs(diff),
        ahead: diff >= 0,
        word: item.mode === "countup" ? "已经" : "还有",
        occurrence,
    };
}

/** 列表顺序：日子近的在前（同一天按名称），日期坏掉的垫到最后 */
export function sortAnniversaries(items: CalendarAnniversary[], today: Date): CalendarAnniversary[] {
    return [...items].sort((a, b) => {
        // 置顶的那条永远排最前（全局只有一条，不会打架）
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const sa = describeAnniversary(a, today);
        const sb = describeAnniversary(b, today);
        if (!sa && !sb) return a.name.localeCompare(b.name, "zh-CN");
        if (!sa) return 1;
        if (!sb) return -1;
        if (sa.occurrence.getTime() !== sb.occurrence.getTime()) {
            return sa.occurrence.getTime() - sb.occurrence.getTime();
        }
        return a.name.localeCompare(b.name, "zh-CN");
    });
}

function normalizeMode(value: unknown): AnniversaryMode {
    return value === "countup" ? "countup" : "countdown";
}

function normalizeRepeat(value: unknown): AnniversaryRepeat {
    return value === "none" ? "none" : "yearly";
}

function normalizeItem(raw: unknown): CalendarAnniversary | null {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!id) return null;
    const now = new Date().toISOString();
    return {
        id,
        name: typeof o.name === "string" ? o.name : "",
        mode: normalizeMode(o.mode),
        date: typeof o.date === "string" ? o.date : "",
        characterId: typeof o.characterId === "string" ? o.characterId : "",
        repeat: normalizeRepeat(o.repeat),
        note: typeof o.note === "string" ? o.note : "",
        // 老数据没有这个字段：一律按「没置顶」处理
        pinned: o.pinned === true,
        createdAt: typeof o.createdAt === "string" ? o.createdAt : now,
        updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : now,
    };
}

export function loadAnniversaries(): CalendarAnniversary[] {
    try {
        const raw = kvGet(ANNIVERSARY_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.map(normalizeItem).filter((item): item is CalendarAnniversary => item !== null);
    } catch {
        return [];
    }
}

/** 纪念日数据变更广播：桌面上的纪念日组件靠它重新读一遍（弹窗和组件不在同一棵渲染树里） */
export const ANNIVERSARY_UPDATED_EVENT = "calendar-anniversaries-updated";

function notifyAnniversariesUpdated(): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(ANNIVERSARY_UPDATED_EVENT));
}

export function saveAnniversaries(items: CalendarAnniversary[]): void {
    kvSet(ANNIVERSARY_KEY, JSON.stringify(items));
    notifyAnniversariesUpdated();
}

/** 新增或更新一条；返回存下来的那条 */
export function upsertAnniversary(draft: {
    id?: string;
    name: string;
    mode: AnniversaryMode;
    date: string;
    characterId: string;
    repeat: AnniversaryRepeat;
    note: string;
    /** 不传就保持原状（编辑页没有这个开关，置顶走列表上的图钉） */
    pinned?: boolean;
}): CalendarAnniversary {
    const now = new Date().toISOString();
    const items = loadAnniversaries();
    const index = draft.id ? items.findIndex(item => item.id === draft.id) : -1;
    const saved: CalendarAnniversary = {
        id: draft.id || `calendar_anniv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        name: draft.name,
        mode: draft.mode,
        date: draft.date,
        characterId: draft.characterId,
        repeat: draft.repeat,
        note: draft.note,
        pinned: draft.pinned ?? (index >= 0 ? items[index].pinned : false),
        createdAt: index >= 0 ? items[index].createdAt : now,
        updatedAt: now,
    };
    if (index >= 0) items[index] = saved;
    else items.push(saved);
    saveAnniversaries(items);
    return saved;
}

export function deleteAnniversary(id: string): void {
    saveAnniversaries(loadAnniversaries().filter(item => item.id !== id));
}

/** 桌面纪念日组件展示的那条：只看置顶，没置顶就返回 null */
export function getPinnedAnniversary(): CalendarAnniversary | null {
    return loadAnniversaries().find(item => item.pinned) ?? null;
}

/**
 * 置顶 / 取消置顶。
 * 置顶是互斥单选：置顶某条时其它条自动取消——桌面那个组件只显示一条，
 * 留多个「已置顶」会让人不知道该看哪个。传 null = 全部取消。
 */
export function setPinnedAnniversary(id: string | null): void {
    const items = loadAnniversaries();
    let changed = false;
    const next = items.map(item => {
        const pinned = id !== null && item.id === id;
        if (item.pinned !== pinned) changed = true;
        return item.pinned === pinned
            ? item
            : { ...item, pinned, updatedAt: new Date().toISOString() };
    });
    if (changed) saveAnniversaries(next);
}

/** 点一下图钉：在「置顶」和「取消置顶」之间切换，返回切换后的状态 */
export function toggleAnniversaryPin(id: string): boolean {
    const target = loadAnniversaries().find(item => item.id === id);
    const nextPinned = !(target?.pinned ?? false);
    setPinnedAnniversary(nextPinned ? id : null);
    return nextPinned;
}
