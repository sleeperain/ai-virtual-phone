// lib/kv-db.ts
// Generic IndexedDB-backed key-value store with synchronous in-memory cache.
// Replaces all localStorage usage to avoid the ~5-10MB quota limit.

import Dexie from "dexie";

class KvDatabase extends Dexie {
    entries!: Dexie.Table<{ key: string; value: string }, string>;
    constructor() {
        super("AiPhoneKvDB");
        this.version(1).stores({ entries: "key" });
    }
}

const kvDb = new KvDatabase();

/** 代码里声明（并据此建表）的库版本；以后新增 schema 要同步加在这里。 */
const KV_DB_VERSION = 1;

// ── In-memory cache ──
const _cache = new Map<string, string>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _hydrateError: unknown = null;

// ── Migration registry ──
const _fixedKeys: string[] = [];
const _dynamicPrefixes: string[] = [];

export function registerKvMigration(lsKey: string): void {
    _fixedKeys.push(lsKey);
    // If hydration already ran, this module was imported late (e.g. a lazily
    // loaded app). Migrate its key now so its localStorage data isn't stranded
    // forever — hydrateKvDb only migrates keys registered before it ran.
    if (_hydrated) migrateLegacyKey(lsKey);
}

export function registerDynamicPrefix(prefix: string): void {
    _dynamicPrefixes.push(prefix);
    if (_hydrated) migrateLegacyPrefix(prefix);
}

// Migrate a single legacy localStorage key into the cache + IDB, then drop it
// from localStorage. Used by both initial hydration and late registration.
function migrateLegacyKey(lsKey: string): void {
    if (typeof window === "undefined") return;
    // 本地存储可能被整个禁掉（无痕/隐私模式）。读失败就当「没有旧数据」处理，
    // 绝不能把 SecurityError 抛给调用方——很多调用方是在模块初始化时调这个。
    let raw: string | null;
    try {
        raw = localStorage.getItem(lsKey);
    } catch {
        return;
    }
    if (raw === null) return;
    if (_cache.get(lsKey) !== raw) {
        _cache.set(lsKey, raw);
        kvDb.entries.put({ key: lsKey, value: raw }).catch(() => {});
    }
    removeLegacyLocalStorageKey(lsKey);
}

function migrateLegacyPrefix(prefix: string): void {
    if (typeof window === "undefined") return;
    const matched: string[] = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(prefix)) matched.push(k);
        }
    } catch {
        return;
    }
    for (const k of matched) migrateLegacyKey(k);
}

function matchesDynamicPrefix(key: string): boolean {
    return _dynamicPrefixes.some(prefix => key.startsWith(prefix));
}

function isManagedLegacyKey(key: string): boolean {
    return _fixedKeys.includes(key) || matchesDynamicPrefix(key);
}

function removeLegacyLocalStorageKey(key: string): void {
    if (typeof window === "undefined") return;
    try {
        localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

function removeLegacyLocalStorageKeyIfValue(key: string, value: string): void {
    if (typeof window === "undefined") return;
    try {
        if (localStorage.getItem(key) === value) localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

// localStorage 配额只有 ~5MB,超过这个量级的 value(如自定义APP的整批
// 音频/封面 dataURL)镜像必失败,setItem 前还得整份拷贝一次内存——直接跳过。
const LOCAL_STORAGE_MIRROR_MAX_LENGTH = 400_000;

function writeFallbackLocalStorage(key: string, value: string): void {
    if (typeof window === "undefined" || !isManagedLegacyKey(key)) return;
    if (value.length > LOCAL_STORAGE_MIRROR_MAX_LENGTH) return;
    try {
        localStorage.setItem(key, value);
    } catch {
        // Ignore fallback persistence failures; in-memory cache is already updated.
    }
}

function isAbortLikeError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const maybe = err as { name?: string; message?: string; inner?: unknown };
    return (
        maybe.name === "AbortError"
        || maybe.message?.includes("transaction was aborted") === true
        || isAbortLikeError(maybe.inner)
    );
}

/**
 * 读库里真实的版本号：不带版本号打开，不会触发升级，也不改 schema。
 * 返回 null 表示读不到（浏览器不支持 / 被拦 / 超时），交给 Dexie 按声明版本自己试。
 */
function probeStoredDbVersion(): Promise<number | null> {
    return new Promise((resolve) => {
        if (typeof window === "undefined" || typeof indexedDB === "undefined") {
            resolve(null);
            return;
        }
        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.open("AiPhoneKvDB");
        } catch {
            resolve(null);
            return;
        }
        let settled = false;
        const finish = (value: number | null) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        // 被别的标签页的升级请求占住时 onsuccess 不会来，兜底放行，别把启动拖死
        const timer = setTimeout(() => finish(null), 1500);
        request.onupgradeneeded = () => {
            // 库还不存在时这里会顺手建一个空库，请求结束后关掉即可
        };
        request.onsuccess = () => {
            clearTimeout(timer);
            const db = request.result;
            const version = db.version;
            db.close();
            finish(version);
        };
        request.onerror = () => {
            clearTimeout(timer);
            finish(null);
        };
        request.onblocked = () => {
            clearTimeout(timer);
            finish(null);
        };
    });
}

let _storedVersionAdopted = false;

/**
 * 把 Dexie 声明的版本对齐到库里已有的版本。
 *
 * 为什么需要：数据恢复（lib/data-management/idb.ts 的 ensureStores）在创建缺失的
 * object store 时用的是「当前库版本 + 1」，所以任何一次恢复/导入备份都可能把
 * AiPhoneKvDB 的版本抬到 1 以上。而这里只声明了 version(1)，Dexie 打开时会抛
 * VersionError（lower version than existing），并且**每次启动都必然抛同一个错**：
 * 用户表现为永远卡在启动拦截页，清后台、重启浏览器、重试全都没用。
 *
 * 这些多出来的版本并没有真的改过 schema（store 和索引都是 version(1) 那次建的），
 * 所以补声明同一个 schema 即可，Dexie 算出来的 diff 为空，不动任何数据。
 */
async function adoptStoredDbVersion(): Promise<void> {
    if (_storedVersionAdopted) return;
    const stored = await probeStoredDbVersion();
    if (stored === null || stored <= KV_DB_VERSION) return;
    for (let version = KV_DB_VERSION + 1; version <= stored; version += 1) {
        kvDb.version(version).stores({ entries: "key" });
    }
    _storedVersionAdopted = true;
    console.warn(`[KvDB] 库版本(${stored}) 高于声明版本(${KV_DB_VERSION})，已按库版本打开（多为恢复备份导致）`);
}

// ── Hydration (call once at app startup) ──
// 语义与 chat-storage 对齐：成功才置 _hydrated，失败清掉在途 promise 允许下次重试。
// 此前失败也置 _hydrated=true：IndexedDB 一次临时读不出来，缓存就是空的，kvGet
// 全部返回 null，「读取失败」和「本来就没有」无法区分——下一次任何整包
// 读改写（如线下记录追加）都会拿空数据把 IndexedDB 里的真实历史覆盖掉。
export function hydrateKvDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = (async () => {
        // 打开前先把版本对齐：恢复备份可能把库版本抬到 1 以上，不对齐的话每次
        // 启动都会以 VersionError 失败（见 adoptStoredDbVersion 的注释）。
        await adoptStoredDbVersion();

        // Load existing IDB data into cache
        const all = await kvDb.entries.toArray();
        for (const { key, value } of all) {
            if (!_cache.has(key)) _cache.set(key, value);
        }

        // 从 localStorage 迁移旧数据。这一段必须容错：浏览器整个禁掉本地存储时
        // （无痕/隐私模式、「阻止所有 Cookie」、部分国产浏览器的省流壳），裸 read
        // 会抛 SecurityError 让整次水合失败 → 启动拦截页，而且每次启动都抛。
        // 迁移只是补充手段，读不到就跳过，一律以 IndexedDB 里的数据为准。
        try {
            const batch: { key: string; value: string }[] = [];
            const removeKeys = new Set<string>();

            // Fixed keys
            for (const lsKey of _fixedKeys) {
                const raw = localStorage.getItem(lsKey);
                if (raw === null) continue;
                if (_cache.get(lsKey) !== raw) {
                    batch.push({ key: lsKey, value: raw });
                    _cache.set(lsKey, raw);
                }
                removeKeys.add(lsKey);
            }

            // Dynamic prefix keys
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || !matchesDynamicPrefix(k)) continue;
                const raw = localStorage.getItem(k);
                if (raw !== null) {
                    if (_cache.get(k) !== raw) {
                        batch.push({ key: k, value: raw });
                        _cache.set(k, raw);
                    }
                    removeKeys.add(k);
                }
            }

            if (batch.length > 0) await kvDb.entries.bulkPut(batch);
            for (const k of removeKeys) localStorage.removeItem(k);
        } catch (err) {
            console.warn("[KvDB] localStorage 迁移已跳过（本地存储不可用）:", err);
        }
    })().then(() => {
        _hydrated = true;
        _hydrateError = null;
        _hydratePromise = null;
    }).catch(err => {
        // 不向上抛：既有调用方大多不接 catch。失败状态通过 isKvHydrated() /
        // getKvHydrationError() 暴露，入口（MainApp）负责拦住用户并提供重试。
        console.warn("[KvDB] hydration failed, will retry on next call:", err);
        _hydrateError = err;
        _hydratePromise = null;
    });
    return _hydratePromise;
}

/** 最近一次水合失败的错误（成功后清空）。配合 isKvHydrated() 判断失败态。 */
export function getKvHydrationError(): unknown {
    return _hydrateError;
}

// ── Synchronous read (IndexedDB-backed in-memory cache only) ──
/** kv 是否已从 IndexedDB 水合完成。孤儿素材清理等「以 kv 内容为安全依据」的
 *  流程必须先确认此状态：未水合时 kvEntries() 是空的，扫不到引用会导致误删。 */
export function isKvHydrated(): boolean {
    return _hydrated;
}

export function kvGet(key: string): string | null {
    const cached = _cache.get(key);
    if (cached !== undefined) return cached;
    return null;
}

// ── Write: update cache + fire-and-forget to IDB ──
export function kvSet(key: string, value: string): void {
    _cache.set(key, value);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    kvDb.entries.put({ key, value }).then(() => {
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    }).catch(err => {
        writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
    });
}

export async function kvSetAsync(key: string, value: string): Promise<void> {
    _cache.set(key, value);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    try {
        await kvDb.entries.put({ key, value });
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    } catch (err) {
        writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
        throw err;
    }
}

// ── Delete ──
export function kvRemove(key: string): void {
    _cache.delete(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
    kvDb.entries.delete(key).catch(err =>
        console.warn("[KvDB] delete failed:", key, err));
}

// ── Iterate keys with a prefix (for dynamic keys) ──
export function kvKeysWithPrefix(prefix: string): string[] {
    const result: string[] = [];
    for (const k of _cache.keys()) {
        if (k.startsWith(prefix)) result.push(k);
    }
    return result;
}

export function kvEntries(): Array<{ key: string; value: string }> {
    return Array.from(_cache.entries()).map(([key, value]) => ({ key, value }));
}
