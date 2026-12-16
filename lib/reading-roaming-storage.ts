"use client";

// lib/reading-roaming-storage.ts
// 角色后台自主「阅读」活动的专属进度。
// 注意这里刻意不复用阅读 app 的 ReadingProgress：那份是「用户读到哪了」，
// 角色在后台读书绝不能把用户的共读进度顶掉。
// 每个角色、每本书各记一份：下次后台活动再读到这本书时必须从上次停下的段落往后接着看，
// 否则随机挑段落会反复给同一段写段评。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const PROGRESS_KEY = "ai_phone_roaming_reading_progress_v1";
registerKvMigration(PROGRESS_KEY);

/** 最多记多少条（角色 × 书），超出丢最老的，防止 kv 无限长 */
const PROGRESS_LIMIT = 200;

export type RoamingReadingProgress = {
    bookId: string;
    /** 下次该从哪一章继续（存的是 chapter.index） */
    chapterIndex: number;
    /** 下次该从这一章的第几段往后找（已处理到它前面那段） */
    nextParagraphIndex: number;
    updatedAt: string;
};

type ProgressStore = Record<string, RoamingReadingProgress>;

function storeKey(characterId: string, bookId: string): string {
    return `${characterId}::${bookId}`;
}

function loadAll(): ProgressStore {
    if (typeof window === "undefined") return {};
    try {
        const parsed = JSON.parse(kvGet(PROGRESS_KEY) || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        return parsed as ProgressStore;
    } catch {
        return {};
    }
}

function isProgress(value: unknown): value is RoamingReadingProgress {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<RoamingReadingProgress>;
    return typeof item.bookId === "string"
        && typeof item.chapterIndex === "number" && Number.isFinite(item.chapterIndex)
        && typeof item.nextParagraphIndex === "number" && Number.isFinite(item.nextParagraphIndex)
        && typeof item.updatedAt === "string";
}

export function loadRoamingReadingProgress(characterId: string, bookId: string): RoamingReadingProgress | null {
    if (!characterId || !bookId) return null;
    const item = loadAll()[storeKey(characterId, bookId)];
    return isProgress(item) ? item : null;
}

export function saveRoamingReadingProgress(characterId: string, progress: RoamingReadingProgress): void {
    if (typeof window === "undefined" || !characterId || !progress.bookId) return;
    const all = loadAll();
    all[storeKey(characterId, progress.bookId)] = {
        bookId: progress.bookId,
        chapterIndex: Math.max(0, Math.round(progress.chapterIndex)),
        nextParagraphIndex: Math.max(0, Math.round(progress.nextParagraphIndex)),
        updatedAt: progress.updatedAt || new Date().toISOString(),
    };
    const entries = Object.entries(all);
    if (entries.length > PROGRESS_LIMIT) {
        entries.sort((a, b) => (a[1].updatedAt || "").localeCompare(b[1].updatedAt || ""));
        const kept = entries.slice(entries.length - PROGRESS_LIMIT);
        kvSet(PROGRESS_KEY, JSON.stringify(Object.fromEntries(kept)));
        return;
    }
    kvSet(PROGRESS_KEY, JSON.stringify(all));
}
