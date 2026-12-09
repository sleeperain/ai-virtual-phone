// lib/settings-db.ts
// IndexedDB persistence for presets, world books, and regex configs.
// Same pattern as chat-db.ts: in-memory cache + async fire-and-forget writes.
//
// 加固（防「静默丢档」）：本模块以前是模块级 `new SettingsDatabase()` + 写死
// version(1)。数据恢复/导入备份时 lib/data-management/idb.ts 的 ensureStores 会
// 把库版本抬到 1 以上，之后这里每次 open 都抛 VersionError；hydrateSettingsDb 的
// catch 又把缓存置空并照常 _hydrated = true —— 用户看到的是空预设/空世界书，
// 下一次任何保存都拿这份空数据整包覆盖 IndexedDB 里的真数据。
// 现在改为：按库里真实版本打开（lib/dexie-resilient.ts），失败时 _hydrated 保持
// false、缓存一个都不动，失败原因通过 getSettingsHydrationError() 暴露给入口。

import Dexie from "dexie";
import { openDexieAtStoredVersion } from "./dexie-resilient";
import type { PresetConfig, WorldBookConfig, RegexConfig } from "./settings-types";

// ── Database Schema ──────────────────────────────

const SETTINGS_DB_NAME = "AiPhoneSettingsDB";
/** 代码声明的库版本；以后新增 schema 时同步 +1。 */
const SETTINGS_DB_VERSION = 1;

class SettingsDatabase extends Dexie {
    presets!: Dexie.Table<PresetConfig, string>;
    worldBooks!: Dexie.Table<WorldBookConfig, string>;
    regexes!: Dexie.Table<RegexConfig, string>;

    // 版本必须从构造参数传进来：Dexie 的 version() 只允许在 open 之前调用，
    // 已打开（或已在打开）的实例再调版会抛 SchemaError；实例一旦因版本对不上而
    // open 失败，Dexie 会把它标成 closed，之后每个写操作都是 DatabaseClosedError。
    // 所以一律「先探出库里真实版本，再构造实例」（见 dexie-resilient.ts）。
    constructor(version: number = SETTINGS_DB_VERSION) {
        super(SETTINGS_DB_NAME);
        this.version(version).stores({
            presets: "id",
            worldBooks: "id",
            regexes: "id",
        });
    }
}

// 惰性创建 + 单飞：open 之前不碰库，避免模块一被 import 就抢跑打开。
let _db: SettingsDatabase | null = null;
let _dbOpening: Promise<SettingsDatabase> | null = null;

/** 拿到可用的 Dexie 实例；版本被抬高过也能按库里真实版本打开。 */
function getSettingsDb(): Promise<SettingsDatabase> {
    if (_db) return Promise.resolve(_db);
    if (_dbOpening) return _dbOpening;
    const opening = openDexieAtStoredVersion<SettingsDatabase>({
        name: SETTINGS_DB_NAME,
        declaredVersion: SETTINGS_DB_VERSION,
        create: (version) => new SettingsDatabase(version),
    }).then((db) => {
        _db = db;
        return db;
    }).finally(() => {
        _dbOpening = null;
    });
    _dbOpening = opening;
    return opening;
}

// ── localStorage keys (for migration) ──

const LS_PRESETS_KEY = "ai_phone_presets_v1";
const LS_WORLDBOOKS_KEY = "ai_phone_worldbooks_v1";
const LS_REGEXES_KEY = "ai_phone_regexes_v1";
const LS_MIGRATED_FLAG = "ai_phone_settings_idb_migrated_v1";

// ── In-memory caches ──

let _presets: PresetConfig[] | null = null;
let _worldBooks: WorldBookConfig[] | null = null;
let _regexes: RegexConfig[] | null = null;
let _hydrated = false;
/** 在途水合（并发去重）：设置页和别的入口会同时调 hydrateSettingsDb。 */
let _hydrating: Promise<void> | null = null;
/** 最近一次水合失败的原因（成功后清空）。 */
let _hydrateError: unknown = null;
let _presetsWriteQueue: Promise<void> = Promise.resolve();

function safeParse<T>(raw: string | null): T[] {
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

// ── Hydration (must be called once at startup) ──

/**
 * 水合一。语义与 lib/kv-db.ts 的 hydrateKvDb 对齐：**成功才置 _hydrated**。
 *
 * 失败时（打不开库 / 读不出表）必须做到两件事：
 *   1) _hydrated 保持 false —— 写路径据此走「追加写」，绝不拿一份空缓存去
 *      clear() 整张表；
 *   2) 三个缓存一个都不置空 —— 置空等于把「读不出来」伪装成「本来就没有」，
 *      界面上是空的，用户随手一存就把库里的真数据覆盖了（本模块原本的丢档路径）。
 */
export function hydrateSettingsDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydrating) return _hydrating;

    const hydration = (async () => {
        // 版本被抬高时这里也能正常打开（见 getSettingsDb / dexie-resilient）。
        const opened = await getSettingsDb();

        const alreadyMigrated = window.localStorage.getItem(LS_MIGRATED_FLAG);

        if (!alreadyMigrated) {
            // Guard against a lost migration flag while IndexedDB still holds data.
            // The flag lives in volatile localStorage; the data lives in durable IDB and
            // can outlive the flag (e.g. clearing the "cache" data module). Re-migrating
            // from now-empty localStorage would shadow real data with empty caches and
            // the next write would wipe IDB — so reuse IDB data when it already exists.
            try {
                const existingCount =
                    (await opened.presets.count()) +
                    (await opened.worldBooks.count()) +
                    (await opened.regexes.count());
                if (existingCount > 0) {
                    window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
                    const [presets, worldBooks, regexes] = await Promise.all([
                        opened.presets.toArray(),
                        opened.worldBooks.toArray(),
                        opened.regexes.toArray(),
                    ]);
                    _presets = presets;
                    _worldBooks = worldBooks;
                    _regexes = regexes;
                    console.log(`[SettingsDB] Migration flag missing but IndexedDB has data; reusing it: ${presets.length} presets, ${worldBooks.length} worldBooks, ${regexes.length} regexes`);
                    return;
                }
            } catch (err) {
                // 计数读失败多半是库/表打不开：交给外层 catch 统一按「水合失败」处理，
                // 绝不能当成「库里没有数据」继续往下走（那会把 localStorage 的空值当真）。
                throw err;
            }

            // Migrate from localStorage → IndexedDB
            try {
                const lsPresets: PresetConfig[] = safeParse(window.localStorage.getItem(LS_PRESETS_KEY));
                const lsWorldBooks: WorldBookConfig[] = safeParse(window.localStorage.getItem(LS_WORLDBOOKS_KEY));
                const lsRegexes: RegexConfig[] = safeParse(window.localStorage.getItem(LS_REGEXES_KEY));

                if (lsPresets.length > 0) await opened.presets.bulkPut(lsPresets);
                if (lsWorldBooks.length > 0) await opened.worldBooks.bulkPut(lsWorldBooks);
                if (lsRegexes.length > 0) await opened.regexes.bulkPut(lsRegexes);

                window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
                window.localStorage.removeItem(LS_PRESETS_KEY);
                window.localStorage.removeItem(LS_WORLDBOOKS_KEY);
                window.localStorage.removeItem(LS_REGEXES_KEY);

                console.log(`[SettingsDB] Migrated: ${lsPresets.length} presets, ${lsWorldBooks.length} worldBooks, ${lsRegexes.length} regexes`);

                _presets = lsPresets;
                _worldBooks = lsWorldBooks;
                _regexes = lsRegexes;
            } catch (err) {
                // 迁移（写库）失败：仍然把 localStorage 里的内容放进缓存，界面至少有东西可看，
                // 但**不**标记已水合 —— 写路径保持追加语义，不会用这份可能过期的快照去清库。
                console.error("[SettingsDB] Migration failed, falling back to localStorage:", err);
                _presets = safeParse(window.localStorage.getItem(LS_PRESETS_KEY));
                _worldBooks = safeParse(window.localStorage.getItem(LS_WORLDBOOKS_KEY));
                _regexes = safeParse(window.localStorage.getItem(LS_REGEXES_KEY));
                throw err;
            }
            return;
        }

        // Already migrated: load from IndexedDB
        const [presets, worldBooks, regexes] = await Promise.all([
            opened.presets.toArray(),
            opened.worldBooks.toArray(),
            opened.regexes.toArray(),
        ]);
        _presets = presets;
        _worldBooks = worldBooks;
        _regexes = regexes;
        console.log(`[SettingsDB] Loaded: ${presets.length} presets, ${worldBooks.length} worldBooks, ${regexes.length} regexes`);
    })()
        .then(() => {
            _hydrated = true;
            _hydrateError = null;
            // 广播一次「设置库已就绪」：启动水合完成前就挂载的页面（提示词查看器、
            // 以及任何在挂载瞬间读过一次缓存的列表）据此刷新，否则它们会一直停在
            // 水合前读到的那份空数据上，直到用户手动切页面才恢复。
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("settings-db-hydrated"));
            }
        })
        .catch((err) => {
            // 不向上抛：既有调用方大多不接 catch。失败状态通过 isSettingsHydrated() /
            // getSettingsHydrationError() 暴露，由入口决定是否拦截。
            console.warn("[SettingsDB] hydration failed, will retry on next call:", err);
            _hydrateError = err;
        })
        .finally(() => {
            _hydrating = null;
        });

    _hydrating = hydration;
    return hydration;
}

export function isSettingsHydrated(): boolean {
    return _hydrated;
}

/** 最近一次水合失败的原因（成功后清空）。配合 isSettingsHydrated() 判断失败态。 */
export function getSettingsHydrationError(): unknown {
    return _hydrateError;
}

/**
 * 作废卡死的在途水合，让下一次 hydrateSettingsDb 真正重跑。
 * 与 kv-db 的 resetKvHydrationForRetry 语义一致：拦截/降级界面的「重试」用。
 * 只在未水合时生效，已水合时不能把成功状态退回失败态。
 */
export function resetSettingsHydrationForRetry(): void {
    if (_hydrated) return;
    _hydrating = null;
    _hydrateError = null;
    // 连实例一起作废：上一轮 open 可能是被占用/超时失败的，留着同一个实例
    // 只会继续走 DatabaseClosedError。真实版本在重试时会重新探测。
    _db = null;
    _dbOpening = null;
}

// ── Sync reads from cache ──

export function readPresetsCache(): PresetConfig[] {
    return _presets ?? [];
}

export function readWorldBooksCache(): WorldBookConfig[] {
    return _worldBooks ?? [];
}

export function readRegexesCache(): RegexConfig[] {
    return _regexes ?? [];
}

// ── Writes: update cache + async persist ──

// clear + bulkPut are wrapped in a single transaction so a crash/close between
// them can never leave the store emptied. (Matches dbReplaceContacts in chat-db.)
async function persistPresetsSnapshot(presets: PresetConfig[]): Promise<void> {
    const db = await getSettingsDb();
    return db.transaction("rw", db.presets, async () => {
        await db.presets.clear();
        await db.presets.bulkPut(presets);
    });
}

function enqueuePresetsPersist(presets: PresetConfig[], warnInQueue: boolean): Promise<void> {
    const task = _presetsWriteQueue.then(() => persistPresetsSnapshot(presets));
    _presetsWriteQueue = task.catch(err => {
        if (warnInQueue) console.warn("[SettingsDB] save presets failed:", err);
    });
    return task;
}

export function writePresetsCache(presets: PresetConfig[]): void {
    _presets = presets;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writePresetsCache before hydration; using additive write to avoid replacing existing presets.");
        void getSettingsDb()
            .then(db => db.presets.bulkPut(presets))
            .catch(err => console.warn("[SettingsDB] additive save presets failed:", err));
        return;
    }
    void enqueuePresetsPersist(presets, true);
}

export async function writePresetsCacheAsync(presets: PresetConfig[]): Promise<void> {
    _presets = presets;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writePresetsCacheAsync before hydration; using additive write to avoid replacing existing presets.");
        const db = await getSettingsDb();
        await db.presets.bulkPut(presets);
        return;
    }
    try {
        await enqueuePresetsPersist(presets, false);
    } catch (err) {
        console.warn("[SettingsDB] save presets failed:", err);
        throw err;
    }
}

export function writeWorldBooksCache(books: WorldBookConfig[]): void {
    _worldBooks = books;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writeWorldBooksCache before hydration; using additive write to avoid replacing existing worldBooks.");
        void getSettingsDb()
            .then(db => db.worldBooks.bulkPut(books))
            .catch(err => console.warn("[SettingsDB] additive save worldBooks failed:", err));
        return;
    }
    void getSettingsDb().then(db => db.transaction("rw", db.worldBooks, async () => {
        await db.worldBooks.clear();
        await db.worldBooks.bulkPut(books);
    })).catch(err => console.warn("[SettingsDB] save worldBooks failed:", err));
}

export function writeRegexesCache(regexes: RegexConfig[]): void {
    _regexes = regexes;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writeRegexesCache before hydration; using additive write to avoid replacing existing regexes.");
        void getSettingsDb()
            .then(db => db.regexes.bulkPut(regexes))
            .catch(err => console.warn("[SettingsDB] additive save regexes failed:", err));
        return;
    }
    void getSettingsDb().then(db => db.transaction("rw", db.regexes, async () => {
        await db.regexes.clear();
        await db.regexes.bulkPut(regexes);
    })).catch(err => console.warn("[SettingsDB] save regexes failed:", err));
}
