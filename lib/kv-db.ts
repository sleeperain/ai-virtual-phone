// lib/kv-db.ts
// Generic IndexedDB-backed key-value store with synchronous in-memory cache.
// Replaces all localStorage usage to avoid the ~5-10MB quota limit.

import Dexie from "dexie";

/** 库名 + 代码声明的库版本；以后新增 schema 时 KV_DB_VERSION 要同步 +1。 */
const KV_DB_NAME = "AiPhoneKvDB";
const KV_DB_VERSION = 1;
const KV_DB_STORES = { entries: "key" };

/**
 * IndexedDB 版本号只接受 1 ~ 2^53-1 的整数。超出范围（NaN / Infinity / 负数 /
 * 过大）时 indexedDB.open 会直接抛
 * `TypeError: Failed to execute 'open' on 'IDBFactory': Value is outside the
 * 'unsigned long long' value range.`
 *
 * 这个值来自「探测库里真实版本」，而探测结果可能是 NaN（损坏的库、部分 WebView
 * 对异常库返回非数值）。NaN 极容易漏网：`probe.version ?? 默认值` 挡不住 NaN
 * （?? 只处理 null/undefined），`Math.max(1, NaN)` 还是 NaN，直接把 NaN 交给
 * Dexie，启动水合就抛上面那条 TypeError → 拦截页（用户实报）。
 * 所以任何要传给 indexedDB.open 的版本号，都必须先过这道闸。
 */
const MAX_DB_VERSION = 2 ** 53 - 1;

// 导出仅为存储加固测试矩阵（test/kv-db.test.ts）使用，业务代码不要直接调用。
export function sanitizeDbVersion(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
    return value;
}

/** 「版本号非法」的 TypeError，跟存储损坏是两回事（重开一次就能好）。 */
function isIllegalVersionError(err: unknown): boolean {
    if (!(err instanceof TypeError)) return false;
    const message = err.message || "";
    return message.includes("unsigned long long")
        || message.includes("IDBFactory")
        || message.includes("indexedDB.open");
}

class KvDatabase extends Dexie {
    entries!: Dexie.Table<{ key: string; value: string }, string>;
    // 版本必须从构造参数传进来。Dexie 的 version() 只允许在实例 open 之前调用：
    // 在已打开（或已在打开）的实例上再调版会抛
    // SchemaError: Cannot add version when database is open；而实例一旦因为版本
    // 对不上而 open 失败，Dexie 会把它标成 closed，之后每个写操作都变成
    // DatabaseClosedError。所以一律「先探出库里真实版本，再构造实例」。
    constructor(version: number) {
        super(KV_DB_NAME);
        // 最后一道闸：任何调用方漏了校验，也不会把 NaN / 超范围值交给
        // indexedDB.open（那会抛 "Value is outside the 'unsigned long long'
        // value range." 把整个启动打死）。
        this.version(sanitizeDbVersion(version) ?? KV_DB_VERSION).stores(KV_DB_STORES);
    }
}

/** 惰性创建的实例；open 之前不碰库，避免任何抢跑。 */
let _db: KvDatabase | null = null;
let _dbOpening: Promise<KvDatabase> | null = null;
/** 底层存储打不开（浏览器报 UnknownError / InvalidStateError 等）：这种情况写入
 *  同样落不了盘，因此降级运行不会覆盖掉读不出来的数据。 */
let _storageBroken = false;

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
        void putEntry(lsKey, raw).catch(() => { });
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

export type DbProbe = {
    /** 库里真实的版本号；读不到为 null。 */
    version: number | null;
    /** 底层给出的错误；null 表示没报错（可能只是超时）。 */
    error: unknown;
    /** true=被别的标签页的升级请求挡住，跟底层损坏是两回事。 */
    blocked: boolean;
    /** true=库原本不存在（探测时触发了建库请求，已中止）；须交给 Dexie 按声明版本建。 */
    missing?: boolean;
    /** 库里是否已有 entries 表；false 表示要升一版把它建出来。 */
    hasEntries?: boolean;
};

/**
 * 读库里真实的版本号：不带版本号打开，不触发升级，也不改 schema。
 *
 * 返回 error 的用途：UnknownError（Internal error opening backing store）这类
 * 底层故障下，再让 Dexie open 一次只会多一条同样的错，并且把实例标成 closed，
 * 之后每个 kvSet 都变成 DatabaseClosedError 刷屏。拿到 error 就直接降级。
 */
// 导出仅为存储加固测试矩阵（test/kv-db.test.ts）使用，业务代码不要直接调用。
export function probeStoredDbVersion(): Promise<DbProbe> {
    return new Promise((resolve) => {
        if (typeof window === "undefined" || typeof indexedDB === "undefined") {
            resolve({ version: null, error: null, blocked: false });
            return;
        }
        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.open(KV_DB_NAME);
        } catch (error) {
            resolve({ version: null, error, blocked: false });
            return;
        }
        let settled = false;
        const finish = (result: DbProbe) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };
        // 被别的标签页的升级请求占住时 onsuccess 不会来，兜底放行，别把启动拖死。
        // 超时按 blocked 收尾，绝不报成「干净状态」：报干净会让 openDb 拿声明版本
        // 直接去 open，而那个 open 只会一直挂起——用户看到的是无限白屏，连拦截页
        // 都等不到（拦截页的前提是 open 抛错）。标成 blocked，恢复交给重试按钮。
        const timer = setTimeout(() => finish({ version: null, error: null, blocked: true }), 1500);
        // 库不存在时 onupgradeneeded 会触发：必须立刻中止，绝不能留下一个空库。
        // 这里曾经留空不处理，后果是「探测」把库建成了 v1 且没有任何 object store，
        // 随后 Dexie 按同一版本号打开，认为无需升级，.stores() 根本不执行 →
        // entries 表永远建不出来 → db.entries 是 undefined → 启动水合直接抛错 →
        // 拦截页，整个网页打不开（只发生在库原本不存在的 origin 上）。
        let missing = false;
        request.onupgradeneeded = () => {
            missing = true;
            try {
                request.transaction?.abort();
            } catch {
                // 中止失败也无妨：下面的 onerror 会兜住，按「库不存在」处理
            }
        };
        request.onsuccess = () => {
            clearTimeout(timer);
            const db = request.result;
            if (settled) {
                // 已经超时放弃了：这次连接没人要，关掉防泄漏
                db.close();
                return;
            }
            // 版本号必须过闸：拿到 NaN / 超范围值就当「没探测到」，交给声明版本，
            // 绝不能原样传给 Dexie（见 sanitizeDbVersion 的注释）。
            const version = sanitizeDbVersion(db.version);
            const hasEntries = db.objectStoreNames.contains("entries");
            db.close();
            finish({ version, error: null, blocked: false, hasEntries });
        };
        request.onerror = () => {
            clearTimeout(timer);
            // 这次 error 是我们自己中止建库造成的 AbortError：库原本不存在，
            // 属于正常情况，交给 Dexie 按声明版本创建，不能当成存储故障。
            if (missing) {
                finish({ version: null, error: null, blocked: false, missing: true });
                return;
            }
            const error = request.error;
            finish({ version: null, error: error ?? new Error("打开数据库失败"), blocked: false });
        };
        request.onblocked = () => {
            clearTimeout(timer);
            finish({ version: null, error: null, blocked: true });
        };
    });
}

/** Dexie open 的超时上限：被其他标签页的升级请求占住时 open 会一直不回调。 */
const OPEN_TIMEOUT_MS = 5000;

/**
 * 带超时守卫的 open。
 *
 * 防的故障：别的标签页正在升级这个库（或正持有一个卡住的连接）时，
 * `db.open()` 既不 resolve 也不 reject，启动水合就永久挂在这一行——
 * 既没有错误可以显示，拦截页的重试按钮也永远不会出现。
 * 超时后 reject，交给 openDb 的 catch 处理（那边会 close + 判定是否存储故障）。
 */
function openWithGuard(db: KvDatabase): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("数据库打开超时（可能被其他标签页占用）")), OPEN_TIMEOUT_MS);
        db.open()
            .then(() => { clearTimeout(timer); resolve(); })
            .catch((err) => { clearTimeout(timer); reject(err); });
    });
}

/** 判断一个错误是不是「底层存储本身打不开」（而不是版本/占用/业务逻辑问题）。 */
function isStorageLayerError(err: unknown): boolean {
    let current: unknown = err;
    for (let depth = 0; depth < 4 && current; depth += 1) {
        const maybe = current as { name?: string; inner?: unknown; cause?: unknown };
        if (maybe.name === "UnknownError" || maybe.name === "InvalidStateError" || maybe.name === "DatabaseClosedError") {
            return true;
        }
        if (maybe.name === "QuotaExceededError") return true;
        current = maybe.inner ?? maybe.cause;
    }
    return false;
}

/**
 * 拿到可用的 Dexie 实例（单飞，永不重复 open）。
 *
 * 为什么版本要在构造时确定：数据恢复（lib/data-management/idb.ts 的 ensureStores）
 * 建缺失的 object store 时用的是「当前库版本 + 1」，任何一次恢复/导入备份都可能
 * 把 AiPhoneKvDB 抬到 1 以上。这些多出来的版本并没有真的改过 schema（store 和
 * 索引都是 v1 那次建的），按库里的版本号构造即可，Dexie 算出的 diff 为空，不动数据。
 *
 * 为什么不能事后补 `version()`：实例一旦处于 open/opening 状态，Dexie 会抛
 * SchemaError（Cannot add version when database is open）——那正是把启动打成
 * 「网页打不开」的原因。
 */
async function openDb(): Promise<KvDatabase> {
    if (_db) return _db;
    if (_dbOpening) return _dbOpening;
    if (_storageBroken) throw new Error("本机数据库底层存储不可用（本次会话已降级）");

    const opening = (async () => {
        const probe = await probeStoredDbVersion();
        if (probe.blocked) {
            // 探测期就被别的标签页升级/占用挡住：现在去 open 只会无限挂起，
            // 抛出可重试错误，恢复交给拦截页的重试按钮。
            throw new Error("本地数据库正被本站其他标签页升级或占用，请关掉其他标签页后重试");
        }
        if (probe.error && !probe.blocked) {
            // 版本号非法的 TypeError 不算存储故障：下面按声明版本让 Dexie 再开一次
            // 就能正常起来，不该判成「底层存储不可用」而放行到空桌面（那会误导用户）。
            if (!isIllegalVersionError(probe.error)) {
                _storageBroken = true;
                throw probe.error;
            }
            console.warn("[KvDB] 探测时报版本号非法，改用声明版本打开:", probe.error);
        }

        // 版本号在构造实例时就定下来，open 之后绝不再补 version()。
        // 三种情况：
        // 1) 库不存在（首次部署/新 origin）：按声明版本建，Dexie 会执行 .stores()；
        // 2) 库存在但缺 entries 表（被旧版的探测逻辑建成空库）：升一版把表建出来，
        //    这条同时能就地修好已经被搞坏的空库；
        // 3) 库版本被恢复备份抬高：按库里版本打开，Dexie 算出的 diff 为空，不动数据。
        // 探测值一律先过闸：NaN 用 ?? 挡不住（?? 只处理 null/undefined），
        // Math.max(1, NaN) 仍然是 NaN，再交给 indexedDB.open 就是那条范围 TypeError。
        const probedVersion = sanitizeDbVersion(probe.version);
        let version = probedVersion ?? KV_DB_VERSION;
        if (!probe.missing && probe.hasEntries === false && probedVersion !== null) {
            // +1 也不能越过上限：到了 2^53-1 就退回声明版本，宁可不动 schema
            version = probedVersion >= MAX_DB_VERSION ? KV_DB_VERSION : probedVersion + 1;
        }
        if (probe.missing) version = KV_DB_VERSION;
        version = sanitizeDbVersion(version) ?? KV_DB_VERSION;
        let candidate = new KvDatabase(version);
        try {
            await openWithGuard(candidate);
            // 兜底自检：确认 entries 表真的存在于库里。Dexie 打开「版本号相同但没有
            // 这张表」的库时不会报错，只会在第一次读写时抛 NotFoundError——那会让
            // 启动水合失败、页面被拦，而且用户完全看不出原因。这里发现就升一版重开，
            // 顺便就地修好「被探测逻辑建成空库」的库。
            const backend = (candidate as unknown as { backendDB?: () => IDBDatabase }).backendDB?.();
            if (backend && !backend.objectStoreNames.contains("entries")) {
                // verno 理论上总是数字，但这里同样过闸：升版算错等于把启动再次打死
                const bumped = sanitizeDbVersion(candidate.verno + 1) ?? KV_DB_VERSION;
                candidate.close();
                candidate = new KvDatabase(bumped);
                await openWithGuard(candidate);
                console.warn("[KvDB] 库里缺少 entries 表，已升版重建（原有数据不受影响）");
            }
        } catch (err) {
            try {
                candidate.close();
            } catch {
                // 关不掉也不影响判断
            }
            // 兜底：只要浏览器还是拒收版本号，就退回声明版本重开一次。
            // 这类错跟数据损坏无关，重开能正常起来，不该把用户锁在拦截页。
            if (isIllegalVersionError(err) && version !== KV_DB_VERSION) {
                console.warn(`[KvDB] 版本号 ${version} 被浏览器拒绝，退回声明版本 ${KV_DB_VERSION} 重开`);
                candidate = new KvDatabase(KV_DB_VERSION);
                try {
                    await openWithGuard(candidate);
                } catch (retryErr) {
                    try {
                        candidate.close();
                    } catch {
                        // 同上
                    }
                    if (isStorageLayerError(retryErr)) _storageBroken = true;
                    throw retryErr;
                }
            } else if (err instanceof DOMException && err.name === "VersionError") {
                // 探测超时/竞态导致按声明版本打开失败：重探一次，按库里真实版本开。
                // 走到这里说明库确实被抬高了版本（多为恢复备份），直接用声明版本
                // 重试只会一直是同一个 VersionError。
                const reprobe = await probeStoredDbVersion();
                const v = sanitizeDbVersion(reprobe.version) ?? KV_DB_VERSION;
                candidate = new KvDatabase(v);
                try {
                    await openWithGuard(candidate);
                } catch (retryErr) {
                    try {
                        candidate.close();
                    } catch {
                        // 同上
                    }
                    if (isStorageLayerError(retryErr)) _storageBroken = true;
                    throw retryErr;
                }
            } else {
                if (isStorageLayerError(err)) _storageBroken = true;
                throw err;
            }
        }

        _db = candidate;
        if (probedVersion !== null && probedVersion > KV_DB_VERSION) {
            console.warn(`[KvDB] 库版本(${probedVersion}) 高于声明版本(${KV_DB_VERSION})，已按库版本打开（多为恢复备份导致）`);
        }
        return candidate;
    })().finally(() => {
        _dbOpening = null;
    });

    _dbOpening = opening;
    return opening;
}

/**
 * kv 水合完成的窗口事件。
 *
 * 用途：模块作用域的 store（如 lib/orb-menu-store.ts）在 kv 水合前读到的是
 * 默认值并缓存住，必须在「真的读出来了」之后作废缓存重读一次。以前它们各自
 * 在模块作用域调 hydrateKvDb()，等于模块一被 import 就开始和启动流程抢水合，
 * 且拿不到「水合失败」的分支（.catch 里什么都不做，缓存永远停在默认值）。
 * 现在统一由入口（components/main-app.tsx）在水合成功后派发本事件，各 store
 * 订阅后刷新自己；水合失败时事件不派发，行为与改造前一致。
 */
export const KV_HYDRATED_EVENT = "aiphone-kv-hydrated";

// ── Hydration (call once at app startup) ──
// 语义与 chat-storage 对齐：成功才置 _hydrated，失败清掉在途 promise 允许下次重试。
// 此前失败也置 _hydrated=true：IndexedDB 一次临时读不出来，缓存就是空的，kvGet
// 全部返回 null，「读取失败」和「本来就没有」无法区分——下一次任何整包
// 读改写（如线下记录追加）都会拿空数据把 IndexedDB 里的真实历史覆盖掉。
export function hydrateKvDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = (async () => {
        // openDb 内部先探真实版本再构造实例：恢复备份可能把库版本抬到 1 以上，
        // 不按真实版本打开会以 VersionError 失败（见 openDb 的注释）。
        const db = await openDb();

        // Load existing IDB data into cache
        const all = await db.entries.toArray();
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

            if (batch.length > 0) await db.entries.bulkPut(batch);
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

/**
 * 底层存储是否已经判定不可用（UnknownError / InvalidStateError 等，即
 * 「Internal error opening backing store」这类）。
 *
 * 用途：入口据此把拦截页文案换成存储故障的说法，别让用户误以为清一下数据就能好。
 * 注意这类故障下写入同样落不了盘，所以即使降级运行也不会覆盖掉读不出来的数据。
 */
export function isKvStorageUnavailable(): boolean {
    return _storageBroken;
}

/**
 * 清掉「底层存储不可用」的判定，让下一次 hydrate 重新探一次库。
 *
 * 用途：用户在拦截页/降级状态点「重试」时使用。判定是一次性的会话状态，
 * 不该让一次失败把整个会话永久锁在降级模式里（关掉占用中的标签页之后，
 * 往往就恢复了）。只在已判失败时生效：正常运行时 _db 是活连接，不能清。
 */
export function resetKvStorageState(): void {
    if (!_storageBroken) return;
    _storageBroken = false;
}

/**
 * 拦截页「重试」专用：作废卡死的在途水合，让 hydrateKvDb 下一次调用真正重跑。
 *
 * 防的故障：上一次水合如果卡在 open 上（被别的标签页占用，最后超时），
 * _hydratePromise 会一直是那个 pending 的 promise。用户点「重试」时
 * hydrateKvDb() 直接把它返回，什么都不重做——界面停在拦截页，看起来像
 * 「重试按钮没反应」。这里把在途 promise 和上次的错误一起清掉。
 *
 * 只在未水合时生效：已水合时 _hydratePromise 本来就是 null，且不能把
 * 成功状态退回失败态。
 */
export function resetKvHydrationForRetry(): void {
    if (_hydrated) return;
    _hydratePromise = null;
    _hydrateError = null;
}

export function kvGet(key: string): string | null {
    const cached = _cache.get(key);
    if (cached !== undefined) return cached;
    return null;
}

// ── Write: update cache + fire-and-forget to IDB ──
/** 落盘一次。openDb 失败时抛错，调用方退回 localStorage 镜像，不丢这一笔。 */
async function putEntry(key: string, value: string): Promise<void> {
    const db = await openDb();
    await db.entries.put({ key, value });
}

async function deleteEntry(key: string): Promise<void> {
    const db = await openDb();
    await db.entries.delete(key);
}

export function kvSet(key: string, value: string): void {
    _cache.set(key, value);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    void putEntry(key, value).then(() => {
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    }).catch(err => {
        writeFallbackLocalStorage(key, value);
        // 底层已判定不可用时不再逐笔刷 ———— 一笔也落不了盘，刷屏只会盖住真正原因。
        if (!isAbortLikeError(err) && !_storageBroken) {
            console.warn("[KvDB] put failed:", key, err);
        }
    });
}

export async function kvSetAsync(key: string, value: string): Promise<void> {
    _cache.set(key, value);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    try {
        await putEntry(key, value);
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    } catch (err) {
        writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err) && !_storageBroken) {
            console.warn("[KvDB] put failed:", key, err);
        }
        throw err;
    }
}

// ── Delete ──
export function kvRemove(key: string): void {
    _cache.delete(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
    void deleteEntry(key).catch(err => {
        if (!_storageBroken) console.warn("[KvDB] delete failed:", key, err);
    });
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
