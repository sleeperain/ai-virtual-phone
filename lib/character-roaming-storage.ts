// lib/character-roaming-storage.ts
// 角色后台自主活动（不打扰私聊）：网页挂在后台或闲置时，角色按设定间隔去群聊发话、
// 发/刷小红书、写手记（日记）、自主调用工具。
// 不含「发朋友圈」——朋友圈有独立的定时服务与设置，见 moments-engine。

import { kvGet, kvSet, registerDynamicPrefix, registerKvMigration } from "./kv-db";

export const CHARACTER_ROAMING_RULES_KEY = "ai_phone_character_roaming_rules_v1";
export const CHARACTER_ROAMING_EVENTS_PREFIX = "ai_phone_character_roaming_events_";
export const CHARACTER_ROAMING_UPDATED_EVENT = "character-roaming-rules-updated";

registerKvMigration(CHARACTER_ROAMING_RULES_KEY);
registerDynamicPrefix(CHARACTER_ROAMING_EVENTS_PREFIX);

// 注意：这里刻意不含 "moments"。朋友圈有自己的定时服务（moments-engine + 设置页里
// 的自动发帖角色/发帖间隔/评论概率），后台活动再挂一份会出现两套调度互相抢着发。
export type RoamingActivityKind =
    | "group_chat"
    | "xiaohongshu"
    | "diary"
    | "reading"
    | "tools";

export const ALL_ROAMING_ACTIVITIES: RoamingActivityKind[] = [
    "group_chat",
    "xiaohongshu",
    "diary",
    "reading",
    "tools",
];

/** 默认不勾「自主调用工具」：它会真的执行动作、单次消耗最高，而且必须显式选中允许调用的工具。 */
export const DEFAULT_ROAMING_ACTIVITIES: RoamingActivityKind[] = [
    "group_chat",
    "xiaohongshu",
    "diary",
    "reading",
];

export const ROAMING_ACTIVITY_LABELS: Record<RoamingActivityKind, string> = {
    group_chat: "群聊主动发话",
    xiaohongshu: "小红书动态",
    diary: "写日记",
    reading: "自主阅读",
    tools: "自主调用工具",
};

export const ROAMING_DEFAULT_MAX_CONSECUTIVE = 2;
export const ROAMING_MIN_INTERVAL_MINUTES = 10;
export const ROAMING_DEFAULT_DAILY_CAP = 8;
/** 单次挂机连发上限的硬顶（表单里「单次挂机上限」那一项）。 */
export const ROAMING_HARD_MAX_CONSECUTIVE = 50;
/** 全局每日预算：所有「启用中」的角色加起来当天最多触发多少次（跨角色共用一份，
 *  防止「多角色 × 各自上限」叠乘烧额度）。 */
export const ROAMING_GLOBAL_DAILY_CAP = 50;
/** 单角色每日上限的硬顶。
 *  必须 ≤ ROAMING_GLOBAL_DAILY_CAP：否则用户能把单角色设成比全局还大，
 *  那个上限永远触不到，纯属摆设。 */
export const ROAMING_HARD_DAILY_CAP = 50;

export type CharacterRoamingRule = {
    id: string;
    characterId: string;
    enabled: boolean;
    /** 活动间隔（分钟），10 分钟 ~ 72 小时 */
    intervalMinutes: number;
    /** 允许的活动类型池 */
    activities: RoamingActivityKind[];
    /** 挂机期间最多连续触发次数（仅当页面再次从前台切入后台时才重新计数） */
    maxConsecutive: number;
    /** 当前已连续触发次数 */
    consecutiveCount: number;
    /** 每日硬上限（防止全天烧光额度） */
    dailyCap: number;
    /** 今日已触发次数 */
    dailyCount: number;
    /** 今日计数所属日期（YYYY-MM-DD） */
    dailyDate?: string;
    /** 「自主调用工具」允许调用的工具名白名单（对应工具箱里显示的名字）。
     *  未设置或空数组 = 一个都不许调——不勾就不给，避免它自己挑贵的动作刷额度。 */
    allowedToolNames?: string[];
    /** 上次触发时间戳（毫秒） */
    lastFiredAt?: number;
    /** 上次执行的活动描述 */
    lastSummary?: string;
    createdAt: number;
};

export type RoamingTimelineEntry = {
    id: string;
    characterId: string;
    timestamp: string;
    content: string;
};

function isValidActivity(value: unknown): value is RoamingActivityKind {
    return typeof value === "string" && (ALL_ROAMING_ACTIVITIES as string[]).includes(value);
}

export function getLocalDateKey(nowMs = Date.now()): string {
    const d = new Date(nowMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function normalizeRule(value: unknown): CharacterRoamingRule | null {
    if (!value || typeof value !== "object") return null;
    const raw = value as Partial<CharacterRoamingRule>;
    if (typeof raw.id !== "string" || !raw.id.trim()) return null;
    if (typeof raw.characterId !== "string" || !raw.characterId.trim()) return null;
    const intervalMinutes = Number(raw.intervalMinutes);
    if (!Number.isFinite(intervalMinutes) || intervalMinutes < 1) return null;

    const activities = Array.isArray(raw.activities)
        ? Array.from(new Set(raw.activities.filter(isValidActivity)))
        : [];
    if (activities.length === 0) return null;

    const maxConsecutiveRaw = Number(raw.maxConsecutive);
    const maxConsecutive = Number.isFinite(maxConsecutiveRaw) && maxConsecutiveRaw >= 1
        ? Math.min(ROAMING_HARD_MAX_CONSECUTIVE, Math.round(maxConsecutiveRaw))
        : ROAMING_DEFAULT_MAX_CONSECUTIVE;

    const consecutiveRaw = Number(raw.consecutiveCount);
    const consecutiveCount = Number.isFinite(consecutiveRaw) && consecutiveRaw >= 0
        ? Math.min(maxConsecutive, Math.round(consecutiveRaw))
        : 0;

    const dailyCapRaw = Number(raw.dailyCap);
    const dailyCap = Number.isFinite(dailyCapRaw) && dailyCapRaw >= 1
        ? Math.min(ROAMING_HARD_DAILY_CAP, Math.round(dailyCapRaw))
        : ROAMING_DEFAULT_DAILY_CAP;

    const todayKey = getLocalDateKey();
    const sameDay = raw.dailyDate === todayKey;
    const dailyRaw = Number(raw.dailyCount);
    const dailyCount = sameDay && Number.isFinite(dailyRaw) && dailyRaw >= 0
        ? Math.min(dailyCap, Math.round(dailyRaw))
        : 0;

    // 白名单：去空、去重、截断长度；没配置就留空数组（= 不允许调用任何工具）
    const allowedToolNames = Array.isArray(raw.allowedToolNames)
        ? Array.from(new Set(
            raw.allowedToolNames
                .filter((name): name is string => typeof name === "string")
                .map(name => name.trim())
                .filter(Boolean),
        )).slice(0, 100)
        : [];

    return {
        id: raw.id.trim(),
        characterId: raw.characterId.trim(),
        // 规则没有开关了：配置好就默认开启（老数据里存过 enabled:false 的一并拉起来）
        enabled: true,
        intervalMinutes: Math.min(72 * 60, Math.max(ROAMING_MIN_INTERVAL_MINUTES, Math.round(intervalMinutes))),
        activities,
        maxConsecutive,
        consecutiveCount,
        dailyCap,
        dailyCount,
        dailyDate: todayKey,
        allowedToolNames,
        lastFiredAt: typeof raw.lastFiredAt === "number" && Number.isFinite(raw.lastFiredAt) ? raw.lastFiredAt : undefined,
        lastSummary: typeof raw.lastSummary === "string" && raw.lastSummary.trim() ? raw.lastSummary.trim().slice(0, 160) : undefined,
        createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    };
}

function emitRulesUpdated(): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(CHARACTER_ROAMING_UPDATED_EVENT));
}

export function loadCharacterRoamingRules(): CharacterRoamingRule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(CHARACTER_ROAMING_RULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.map(normalizeRule).filter((item): item is CharacterRoamingRule => Boolean(item));
    } catch {
        return [];
    }
}

export function saveCharacterRoamingRules(rules: CharacterRoamingRule[]): void {
    if (typeof window === "undefined") return;
    kvSet(CHARACTER_ROAMING_RULES_KEY, JSON.stringify(rules.slice(0, 100)));
    emitRulesUpdated();
}

/** 当天所有「启用中」的角色加起来一共触发过多少次（全局预算的已用量）。
 *  只算 enabled：禁用的角色不该继续占着别人的预算——否则关掉一个反而腾不出额度。 */
export function getRoamingGlobalDailyUsed(rules?: CharacterRoamingRule[], nowMs = Date.now()): number {
    const todayKey = getLocalDateKey(nowMs);
    const list = rules ?? loadCharacterRoamingRules();
    return list.reduce((sum, rule) => (
        sum + (rule.enabled && rule.dailyDate === todayKey ? Math.max(0, rule.dailyCount) : 0)
    ), 0);
}

/** 今天是否还有全局预算（没了就整天停手，不再按角色各跑各的） */
export function hasRoamingGlobalBudget(rules?: CharacterRoamingRule[], nowMs = Date.now()): boolean {
    return getRoamingGlobalDailyUsed(rules, nowMs) < ROAMING_GLOBAL_DAILY_CAP;
}

/** 每个角色一条规则：再次创建同角色规则时自动覆盖旧规则 */
export function upsertCharacterRoamingRule(rule: CharacterRoamingRule): void {
    const normalized = normalizeRule(rule);
    if (!normalized) return;
    const rest = loadCharacterRoamingRules().filter(item => item.characterId !== normalized.characterId && item.id !== normalized.id);
    saveCharacterRoamingRules([...rest, normalized]);
}

export function toggleCharacterRoamingRule(id: string, enabled: boolean): void {
    const rules = loadCharacterRoamingRules();
    const target = rules.find(item => item.id === id);
    if (!target) return;
    target.enabled = enabled;
    if (enabled) target.consecutiveCount = 0;
    saveCharacterRoamingRules(rules);
}

export function removeCharacterRoamingRule(id: string): void {
    saveCharacterRoamingRules(loadCharacterRoamingRules().filter(item => item.id !== id));
}

export function markCharacterRoamingFired(
    id: string,
    firedAtMs: number,
    summary?: string,
    options?: { manual?: boolean },
): void {
    const rules = loadCharacterRoamingRules();
    const target = rules.find(item => item.id === id);
    if (!target) return;
    const todayKey = getLocalDateKey(firedAtMs);
    if (target.dailyDate !== todayKey) {
        target.dailyDate = todayKey;
        target.dailyCount = 0;
    }
    target.lastFiredAt = firedAtMs;
    if (!options?.manual) {
        target.consecutiveCount = Math.min(target.maxConsecutive, target.consecutiveCount + 1);
        target.dailyCount = Math.min(target.dailyCap, target.dailyCount + 1);
    }
    if (summary) target.lastSummary = summary.slice(0, 160);
    saveCharacterRoamingRules(rules);
}

/** 用户操作页面后重置所有已达/累积的挂机连发计数 */
export function resetAllCharacterRoamingCounts(): void {
    const rules = loadCharacterRoamingRules();
    let changed = false;
    for (const rule of rules) {
        if (rule.consecutiveCount > 0) {
            rule.consecutiveCount = 0;
            changed = true;
        }
    }
    if (changed) saveCharacterRoamingRules(rules);
}

// ── 角色自主调用工具产生的短期事件记录（供后续聊天短期记忆感知） ──

function roamingEventsKey(characterId: string): string {
    return `${CHARACTER_ROAMING_EVENTS_PREFIX}${characterId}`;
}

export function loadRoamingTimelineEntries(
    characterId: string,
    options?: { afterTimestamp?: string },
): RoamingTimelineEntry[] {
    if (typeof window === "undefined" || !characterId) return [];
    try {
        const raw = kvGet(roamingEventsKey(characterId));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const items = parsed.filter((item): item is RoamingTimelineEntry => (
            Boolean(item)
            && typeof item.id === "string"
            && typeof item.characterId === "string"
            && typeof item.timestamp === "string"
            && typeof item.content === "string"
        ));
        const filtered = options?.afterTimestamp
            ? items.filter(item => item.timestamp > options.afterTimestamp!)
            : items;
        return filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    } catch {
        return [];
    }
}

export function appendRoamingTimelineEntry(characterId: string, content: string): void {
    if (typeof window === "undefined" || !characterId || !content.trim()) return;
    const existing = loadRoamingTimelineEntries(characterId);
    const entry: RoamingTimelineEntry = {
        id: `roam_ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        characterId,
        timestamp: new Date().toISOString(),
        content: content.trim().slice(0, 600),
    };
    const next = [...existing, entry].slice(-80);
    kvSet(roamingEventsKey(characterId), JSON.stringify(next));
}
