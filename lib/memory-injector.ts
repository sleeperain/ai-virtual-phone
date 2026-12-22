// lib/memory-injector.ts
// Formats long-term memory entries into injectable prompt text.

import type { MemoryEntry } from "./memory-types";
import { stripMemoryStructuredSections } from "./memory-summarizer";
import { effectiveImportance, isEntrySuperseded } from "./memory-revision";
import { filterRecallableEntries } from "./memory-entry-state";

function formatLocalDay(isoOrDateStr: string): string {
    if (!isoOrDateStr) return "未知日期";
    if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDateStr.trim())) {
        return isoOrDateStr.trim();
    }
    const d = new Date(isoOrDateStr);
    if (isNaN(d.getTime())) return isoOrDateStr.slice(0, 10);
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function resolveEntryDateKey(entry: MemoryEntry): string {
    if (typeof entry.metadata?.eventDate === "string" && entry.metadata.eventDate.trim()) {
        return formatLocalDay(entry.metadata.eventDate);
    }
    return formatLocalDay(entry.createdAt);
}

/**
 * 统一的记忆注入排序规则：
 * 1. 先按事件日期（eventDate / createdAt 本地日期）从近到远排序（最新日期在前，时间脉络清晰）
 * 2. 同一天内的多条记忆，按重要性（importance）从高到低排序
 * 3. 若日期与重要性均相同，按 createdAt 降序排列
 */
export function sortMemoriesByDateThenImportance(
    memories: MemoryEntry[],
    defaultImportance = 0.8
): MemoryEntry[] {
    return [...memories].sort((a, b) => {
        const dateA = resolveEntryDateKey(a);
        const dateB = resolveEntryDateKey(b);
        if (dateA !== dateB) {
            return dateB.localeCompare(dateA);
        }
        // 同一天内按「修订后的有效重要性」排：被改写的旧版本沉到新版本后面
        const impA = effectiveImportance(a, defaultImportance);
        const impB = effectiveImportance(b, defaultImportance);
        if (Math.abs(impB - impA) > 0.001) return impB - impA;
        return b.createdAt.localeCompare(a.createdAt);
    });
}

/**
 * Format long-term memories for prompt injection.
 * Orders memories by event date first (newest date at the top), then by importance descending
 * within the same day, and only prefixes the date the event happened.
 */
export function formatLongTermMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return "";
    const recallable = filterRecallableEntries(memories);
    if (recallable.length === 0) return "";

    const sorted = sortMemoriesByDateThenImportance(recallable, 0.8);

    // 事件盒已移除：不再按事件盒把同盒条目串联成「事件脉络」，每条长期记忆独立列一行。
    const lines: string[] = [];

    for (const entry of sorted) {
        const eventDate = resolveEntryDateKey(entry);
        // 旧版事件盒总结条目带 timeSpan（覆盖一段日期），没有就退回单日日期
        const timeSpan = typeof entry.metadata?.timeSpan === "string" && entry.metadata.timeSpan.trim()
            ? entry.metadata.timeSpan.trim()
            : eventDate;
        const cleanBody = (stripMemoryStructuredSections(entry.content) || entry.content).replace(/\s*\n+\s*/g, " ").trim();
        const staleMark = isEntrySuperseded(entry) ? "（其中部分说法已被后来的记忆更正）" : "";
        lines.push(`- [${timeSpan}]${staleMark} ${cleanBody}`);
    }
    return lines.join("\n");
}

export function formatCoreMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return "";

    // 覆盖式核心记忆：当前生效档案已按分类整理成自然文本（含语义说明），
    // 原样注入 —— 不加日期前缀、不加项目符号、不附任何 ID/版本号/修改日志。
    const profileEntry = memories.find(entry => entry.metadata?.origin === "core_profile");
    if (profileEntry) {
        return String(profileEntry.content ?? "").trim();
    }

    // 与长期记忆保持一致：被弃用（进了回收站）的核心记忆不再注入。
    // 这里原先直接排序输出，没走 filterRecallableEntries，导致核心记忆被弃用后仍会进 Prompt。
    const recallable = filterRecallableEntries(memories);
    if (recallable.length === 0) return "";

    const sorted = sortMemoriesByDateThenImportance(recallable, 0.95);

    const lines: string[] = [];
    for (const entry of sorted) {
        const eventDate = resolveEntryDateKey(entry);
        const cleanBody = (stripMemoryStructuredSections(entry.content) || entry.content).replace(/\s*\n+\s*/g, " ").trim();
        const origin = entry.metadata?.origin;
        if (origin === "character_reflection") continue;
        const prefix = origin === "core_summary"
            ? `[${eventDate}｜近期认知与成长沉淀]`
            : `[${eventDate}]`;
        lines.push(`- ${prefix} ${cleanBody}`);
    }
    return lines.join("\n");
}
