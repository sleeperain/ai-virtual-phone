"use client";

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

/** 「和某个角色一起读了多久」的累计时长。
 *  按角色统计、跨书累加（看的是哪本都算在一起），存 kv 里一份 JSON：
 *  { [characterId]: 秒 }。阅读器打开期间每 15 秒落一次账。 */
const READING_COMPANION_SECONDS_KEY = "reading-companion-seconds";
registerKvMigration(READING_COMPANION_SECONDS_KEY);

type SecondsMap = Record<string, number>;

function loadMap(): SecondsMap {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(READING_COMPANION_SECONDS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") return {};
        const result: SecondsMap = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === "number" && Number.isFinite(value) && value > 0) {
                result[key] = Math.floor(value);
            }
        }
        return result;
    } catch {
        return {};
    }
}

function saveMap(map: SecondsMap): void {
    if (typeof window === "undefined") return;
    try {
        kvSet(READING_COMPANION_SECONDS_KEY, JSON.stringify(map));
    } catch {
        // 写不进去就只在本次会话生效，不打断阅读
    }
}

/** 某个角色的累计共读秒数（含所有书） */
export function loadReadingCompanionSeconds(characterId: string): number {
    if (!characterId) return 0;
    return loadMap()[characterId] || 0;
}

/** 给某个角色加一段共读时长（秒）。返回累计后的总秒数 */
export function addReadingCompanionSeconds(characterId: string, seconds: number): number {
    if (!characterId || !Number.isFinite(seconds) || seconds <= 0) {
        return loadReadingCompanionSeconds(characterId);
    }
    const map = loadMap();
    const next = (map[characterId] || 0) + Math.floor(seconds);
    map[characterId] = next;
    saveMap(map);
    return next;
}

/** 共读时长的显示格式：不满 1 小时写「xx分钟」，满 1 小时写「xx小时xx分钟」 */
export function formatReadingCompanionDuration(totalSeconds: number): string {
    const seconds = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
    if (seconds < 3600) {
        const minutes = Math.floor(seconds / 60);
        return `${minutes}分钟`;
    }
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return `${hours}小时${minutes}分钟`;
}

/** 累计秒数 → 胶囊按钮上的那行字：与{角色名}共读 {时长} */
export function readingCompanionLabel(name: string, totalSeconds: number): string {
    const who = (name || "TA").trim() || "TA";
    return `与${who}共读 ${formatReadingCompanionDuration(totalSeconds)}`;
}
