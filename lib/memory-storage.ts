// lib/memory-storage.ts
// IndexedDB persistence for long-term memory entries + short-term events + localStorage config.

import type { MemoryEntry, MemoryConfig } from "./memory-types";
import {
    DEFAULT_MEMORY_CONFIG,
    DEFAULT_SUMMARIZATION_PROMPT,
    DEFAULT_CORE_MEMORY_PROMPT,
    LEGACY_SUMMARIZATION_PROMPTS,
    LEGACY_CORE_MEMORY_PROMPTS,
} from "./memory-types";
import { kvGet, kvSet, registerKvMigration, registerDynamicPrefix } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";

// ── Long-term memory DB (unchanged from v1) ──

const DB_NAME = "ai_phone_memory_db_v1";
const DB_VERSION = 3;
const STORE_NAME = "memories";

const CONFIG_KEY = "ai_phone_memory_config_v1";

function hasBrowserApi(): boolean {
    return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function ensureMemoryIndexes(store: IDBObjectStore): void {
    if (!store.indexNames.contains("by_character")) {
        store.createIndex("by_character", "characterId", { unique: false });
    }
    if (!store.indexNames.contains("by_character_type")) {
        store.createIndex("by_character_type", ["characterId", "type"], { unique: false });
    }
    if (!store.indexNames.contains("by_character_created")) {
        store.createIndex("by_character_created", ["characterId", "createdAt"], { unique: false });
    }
}

async function openDb(): Promise<IDBDatabase | null> {
    if (!hasBrowserApi()) return null;
    // Open at >= DB_VERSION: a backup restore may have bumped the stored version
    // higher, and opening at a fixed lower version would throw a VersionError.
    return openIndexedDbAtLeast(DB_NAME, DB_VERSION, (db, _oldVersion, tx) => {
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
            store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        } else {
            store = tx!.objectStore(STORE_NAME);
        }
        ensureMemoryIndexes(store);
    }).catch(() => null);
}

function runRequest<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// ── Long-term Entry CRUD ──

export async function saveMemoryEntry(entry: MemoryEntry): Promise<void> {
    const db = await openDb();
    if (!db) return;
    try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(entry);
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    } finally {
        db.close();
    }
}

export async function loadMemoryEntries(characterId: string): Promise<MemoryEntry[]> {
    const db = await openDb();
    if (!db) return [];
    try {
        let entries: MemoryEntry[];
        try {
            const tx = db.transaction(STORE_NAME, "readonly");
            const store = tx.objectStore(STORE_NAME);
            const idx = store.index("by_character");
            entries = await runRequest(idx.getAll(characterId));
        } catch {
            const tx = db.transaction(STORE_NAME, "readonly");
            const allEntries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
            entries = allEntries.filter(entry => entry.characterId === characterId);
        }
        entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return entries;
    } finally {
        db.close();
    }
}

export async function loadMemoryEntriesByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<MemoryEntry[]> {
    const entries = await loadMemoryEntries(characterId);
    const filtered = entries.filter(entry => entry.type === type);
    const defaultImp = type === "core" ? 0.95 : 0.8;
    // 先按事件日期从最近到最远排序，同一天内按重要性从高到低排序
    filtered.sort((a, b) => {
        const dateA = String(a.metadata?.eventDate ?? a.createdAt.slice(0, 10)).trim();
        const dateB = String(b.metadata?.eventDate ?? b.createdAt.slice(0, 10)).trim();
        if (dateA && dateB && dateA !== dateB) {
            return dateB.localeCompare(dateA);
        }
        const impA = Number.isFinite(a.importance) ? a.importance : defaultImp;
        const impB = Number.isFinite(b.importance) ? b.importance : defaultImp;
        if (Math.abs(impB - impA) > 0.001) return impB - impA;
        return b.createdAt.localeCompare(a.createdAt);
    });
    return filtered;
}

/**
 * Increment accessCount for memories retrieved and injected into AI prompt.
 */
export async function incrementMemoryAccessCounts(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await openDb();
    if (!db) return;
    try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const id of ids) {
            const getReq = store.get(id);
            getReq.onsuccess = () => {
                const entry = getReq.result as MemoryEntry | undefined;
                if (!entry) return;
                const currentCount = typeof entry.accessCount === "number"
                    ? entry.accessCount
                    : (typeof entry.metadata?.accessCount === "number" ? Number(entry.metadata.accessCount) : 0);
                const nextCount = currentCount + 1;
                store.put({
                    ...entry,
                    accessCount: nextCount,
                    metadata: {
                        ...(entry.metadata ?? {}),
                        accessCount: nextCount,
                        lastAccessedAt: new Date().toISOString(),
                    },
                });
            };
        }
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    } catch {
        // Ignore non-critical access count persistence error
    } finally {
        db.close();
    }
}

export async function deleteMemoryEntry(id: string): Promise<void> {
    const db = await openDb();
    if (!db) return;
    try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(id);
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    } finally {
        db.close();
    }
}

export async function deleteMemoryEntries(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await openDb();
    if (!db) return;
    try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const id of ids) {
            store.delete(id);
        }
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    } finally {
        db.close();
    }
}

export async function deleteCharacterMemories(characterId: string): Promise<void> {
    const entries = await loadMemoryEntries(characterId);
    await deleteMemoryEntries(entries.map(e => e.id));
}

export async function deleteCharacterMemoriesByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<void> {
    const entries = await loadMemoryEntriesByType(characterId, type);
    await deleteMemoryEntries(entries.map(e => e.id));
}

export async function getAllCharacterIdsWithMemories(): Promise<string[]> {
    const db = await openDb();
    if (!db) return [];
    try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const entries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
        const ids = new Set<string>();
        for (const e of entries) ids.add(e.characterId);
        return Array.from(ids);
    } finally {
        db.close();
    }
}

export async function getMemoryCount(characterId: string): Promise<number> {
    const entries = await loadMemoryEntries(characterId);
    return entries.filter(e => typeof e.metadata?.trashedAt !== "string" && e.metadata?.origin !== "character_reflection").length;
}

export async function getMemoryCountByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<number> {
    const entries = await loadMemoryEntriesByType(characterId, type);
    return entries.filter(e => typeof e.metadata?.trashedAt !== "string" && e.metadata?.origin !== "character_reflection").length;
}

// ── Config (localStorage for fast sync access) ──

/** 核心认知档案的历史默认容量（旧版口径）：存的就是 1200 说明用户从没改过，升级到 12000 */
const LEGACY_CORE_MEMORY_MAX_CHARS = 1200;

/**
 * 老配置里的提示词如果是「当年存的默认文本」（说明用户从没自己改过），
 * 自动换成新版默认提示词；用户自己改过的一律原样保留。
 * 同时把旧版的默认容量 1200 迁移到新默认值 12000。
 */
function migrateStoredPrompts(config: MemoryConfig): MemoryConfig {
    const next = { ...config };
    // 旧版默认容量 1200 会跟着老配置一直留在 localStorage 里（loadMemoryConfig 是
    // DEFAULT + 存储值合并，存储值优先），档案信息页就会一直显示 /1200。
    // 存的就是旧默认值 → 当成「从没改过」升到 12000；其它值（用户自己配过的）不动。
    if (next.coreMemoryMaxChars === LEGACY_CORE_MEMORY_MAX_CHARS) {
        next.coreMemoryMaxChars = DEFAULT_MEMORY_CONFIG.coreMemoryMaxChars;
    }
    const storedSummarizationPrompt = (next.summarizationPrompt ?? "").trim();
    if (storedSummarizationPrompt === "" || LEGACY_SUMMARIZATION_PROMPTS.some(p => p.trim() === storedSummarizationPrompt)) {
        // 空 = 从没配过；与任一版旧默认文本完全一致 = 用户从没改过 → 自动升级到新版默认提示词。
        // 用户自己改过的（对不上任何一版默认文本）一律原样保留，一个字符都不动。
        next.summarizationPrompt = DEFAULT_SUMMARIZATION_PROMPT;
    }
    const storedCorePrompt = (next.coreMemoryPrompt ?? "").trim();
    if (LEGACY_CORE_MEMORY_PROMPTS.some(legacy => legacy.trim() === storedCorePrompt)) {
        // 存的就是当年默认文本 → 用户没改过，直接升级到新版（覆盖式档案 + JSON 增量）默认提示词
        next.coreMemoryPrompt = DEFAULT_CORE_MEMORY_PROMPT;
    } else if (storedCorePrompt.length > 0 && next.coreMemoryPromptProtocol !== "json_delta_v1") {
        // 用户自定义的核心记忆提示词：**一个字符都不改**。
        // 只打一个协议升级标记 —— 生成时会在这段文本末尾追加程序固定的 JSON 输出协议，
        // 让旧式「输出一整段纯文本」的模板也能产出可校验的增量操作，用户随时可以自己改回。
        next.coreMemoryPromptProtocol = "json_delta_v1";
    } else if (storedCorePrompt.length === 0) {
        next.coreMemoryPrompt = DEFAULT_CORE_MEMORY_PROMPT;
    }
    return next;
}

export function loadMemoryConfig(): MemoryConfig {
    if (typeof window === "undefined") return { ...DEFAULT_MEMORY_CONFIG };
    try {
        const raw = kvGet(CONFIG_KEY);
        if (!raw) return { ...DEFAULT_MEMORY_CONFIG };
        return migrateStoredPrompts({ ...DEFAULT_MEMORY_CONFIG, ...JSON.parse(raw) } as MemoryConfig);
    } catch {
        return { ...DEFAULT_MEMORY_CONFIG };
    }
}

export function saveMemoryConfig(config: MemoryConfig): void {
    if (typeof window === "undefined") return;
    kvSet(CONFIG_KEY, JSON.stringify(config));
}

// ── Per-character event counter (localStorage) ──

const EVENT_COUNTER_PREFIX = "ai_phone_mem_evt_count_";
const LAST_SUMMARY_TS_PREFIX = "ai_phone_mem_last_sum_";
const CORE_COUNTER_PREFIX = "ai_phone_mem_core_count_";
const LAST_CORE_SUMMARY_TS_PREFIX = "ai_phone_mem_last_core_sum_";
registerKvMigration(CONFIG_KEY);
registerDynamicPrefix(EVENT_COUNTER_PREFIX);
registerDynamicPrefix(LAST_SUMMARY_TS_PREFIX);
registerDynamicPrefix(CORE_COUNTER_PREFIX);
registerDynamicPrefix(LAST_CORE_SUMMARY_TS_PREFIX);

export function getEventCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(EVENT_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

export function incrementEventCounter(characterId: string): number {
    const next = getEventCounter(characterId) + 1;
    if (typeof window !== "undefined") {
        kvSet(EVENT_COUNTER_PREFIX + characterId, String(next));
    }
    return next;
}

export function resetEventCounter(characterId: string): void {
    if (typeof window === "undefined") return;
    kvSet(EVENT_COUNTER_PREFIX + characterId, "0");
}

export function getLastSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_SUMMARY_TS_PREFIX + characterId, ts);
}

export function getCoreMemoryCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(CORE_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

export function incrementCoreMemoryCounter(characterId: string): number {
    const next = getCoreMemoryCounter(characterId) + 1;
    if (typeof window !== "undefined") {
        kvSet(CORE_COUNTER_PREFIX + characterId, String(next));
    }
    return next;
}

export function resetCoreMemoryCounter(characterId: string): void {
    if (typeof window === "undefined") return;
    kvSet(CORE_COUNTER_PREFIX + characterId, "0");
}

export function getLastCoreSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_CORE_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastCoreSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_CORE_SUMMARY_TS_PREFIX + characterId, ts);
}

// ── 「上次打开」：上次查看的是谁的记忆库 ──
// 记忆库首页靠它自动预选一个人，省得每次都要重选。
const LAST_OPENED_CHAR_KEY = "ai_phone_mem_last_opened_char_v1";
registerKvMigration(LAST_OPENED_CHAR_KEY);

/** 上次查看过记忆库的角色 id；没记录过返回 null。 */
export function getLastOpenedMemoryChar(): string | null {
    if (typeof window === "undefined") return null;
    const raw = (kvGet(LAST_OPENED_CHAR_KEY) || "").trim();
    return raw || null;
}

/** 记下「刚刚查看了这个角色的记忆库」。 */
export function setLastOpenedMemoryChar(characterId: string): void {
    if (typeof window === "undefined") return;
    const id = (characterId || "").trim();
    if (!id) return;
    kvSet(LAST_OPENED_CHAR_KEY, id);
}
