import Dexie from "dexie";
import { findCohabForCharacter, resolveDwellingOwnerKey } from "./dwelling-cohab";
import { createResilientDexieHandle } from "./dexie-resilient";

// ── Types ──────────────────────────────────────

export type DwellingPosition =
    | "top-left" | "top-center" | "top-right"
    | "center-left" | "center" | "center-right"
    | "bottom-left" | "bottom-center" | "bottom-right";

export type DwellingFurnitureItem = {
    id: string;
    name: string;
    preview: string;
};

export type DwellingMarker = { x: number; y: number };

export type DwellingFurniture = {
    id: string;
    icon: string;
    label: string;
    /** 英文名（大写，标注幽灵字），旧数据可能没有 */
    en?: string;
    position: DwellingPosition;
    /** 归一化标注点坐标 0~1，旧数据没有时按 position 兜底 */
    marker?: DwellingMarker;
    items: DwellingFurnitureItem[];
};

export type DwellingRoom = {
    id: string;
    name: string;
    /** 英文名（大写，页签副标），旧数据可能没有 */
    en?: string;
    description: string;
    /** 生图构图描述（与家具布局同源） */
    imagePrompt?: string;
    /** 已生成房间图的媒体引用 */
    imageAssetId?: string;
    furniture: DwellingFurniture[];
};

export type DwellingLayout = {
    rooms: DwellingRoom[];
};

// ── IndexedDB (Dexie) ─────────────────────────

type DwellingLayoutRow = {
    characterId: string;
    data: DwellingLayout;
    updatedAt: string;
};

type DwellingItemHtmlRow = {
    id: string;           // `${characterId}_${roomId}_${itemId}`
    characterId: string;
    html: string;
};

/** 代码声明的库版本；以后新增 schema 时同步 +1。 */
const DWELLING_DB_VERSION = 3;

class DwellingDatabase extends Dexie {
    layouts!: Dexie.Table<DwellingLayoutRow, string>;
    itemHtml!: Dexie.Table<DwellingItemHtmlRow, string>;

    // 版本从构造参数传进来：Dexie 的 version() 只能在 open 之前调用，open 过再
    // 补版会抛 SchemaError；实例一旦因版本对不上 open 失败，之后每个读写都是
    // DatabaseClosedError。所以「恢复备份把库版本抬到 3 以上」时必须按库里真实
    // 版本重新构造实例（见 lib/dexie-resilient.ts）。
    constructor(version: number = DWELLING_DB_VERSION) {
        super("AiPhoneDwellingDB");
        this.version(version).stores({
            layouts: "characterId",
            itemHtml: "id, characterId",
        });
    }
}

const dbHandle = createResilientDexieHandle<DwellingDatabase>({
    name: "AiPhoneDwellingDB",
    declaredVersion: DWELLING_DB_VERSION,
    create: (version) => new DwellingDatabase(version),
    // 换代后同步给 db：本文件所有读写都走 db，换代即自动用上新实例
    onSwap: (next) => { db = next; },
});
let db = dbHandle.current;

// ── In-memory cache ───────────────────────────

type CachedLayout = { layout: DwellingLayout; updatedAt: string };
const _layoutCache: Map<string, CachedLayout> = new Map();
const _itemHtmlCache: Map<string, string> = new Map(); // key: `${charId}_${roomId}_${itemId}`

// ── Hydrate on app start ──────────────────────

let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;

/**
 * 把布局与物品正文从 IndexedDB 读进内存缓存。
 *
 * 这里以前是「先把 _hydrated 置 true 再读、读失败只 warn 一句」，后果很严重：
 * 物品正文只有这一个同步的缓存读取入口（没有 DB 兜底），一次读失败（数据库被
 * 其它标签页的升级挡住、临时读不出来）就让本会话里所有探索过的物品永远显示成
 * 「没探索过」，看起来就是内容凭空没了，而且还要再花一次模型调用才能补回来。
 * 现在改成只在真正成功后才置位，失败时清掉在途 promise，下次调用自动重试。
 */
/** 是否已经成功把库读进内存（界面据此区分「没探索过」和「还没读出来」） */
export function isDwellingStorageHydrated(): boolean {
    return _hydrated;
}

export function hydrateDwellingStorage(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = (async () => {
        // 先按库里真实版本对齐实例：恢复备份把 AiPhoneDwellingDB 抬到 3 以上时，
        // 直接用声明版本的实例读只会抛 VersionError，整个住所以为「什么都没探索过」。
        const ready = await dbHandle.ensure();
        if (!ready.ok) throw ready.error ?? new Error("住所数据库打不开");
        const [allLayouts, allHtml] = await Promise.all([
            db.layouts.toArray(),
            db.itemHtml.toArray(),
        ]);
        for (const row of allLayouts) {
            // 写入是先改缓存再落盘，缓存可能比库里新，不要反向覆盖
            if (!_layoutCache.has(row.characterId)) {
                _layoutCache.set(row.characterId, { layout: row.data, updatedAt: row.updatedAt });
            }
        }
        for (const row of allHtml) {
            if (!_itemHtmlCache.has(row.id)) _itemHtmlCache.set(row.id, row.html);
        }
    })().then(() => {
        _hydrated = true;
        _hydratePromise = null;
    }).catch((e) => {
        console.warn("[DwellingStorage] hydrate error:", e);
        _hydratePromise = null;
    });
    return _hydratePromise;
}

// ── Sync cache read (for prompt injection) ────

export function readDwellingLayoutCache(characterId: string): CachedLayout | null {
    // 共同居所：成员角色读到的是整个居所共用的那份布局
    return _layoutCache.get(resolveDwellingOwnerKey(characterId)) ?? null;
}

// ── Layout CRUD ───────────────────────────────

export async function loadDwellingLayout(characterId: string): Promise<CachedLayout | null> {
    const key = resolveDwellingOwnerKey(characterId);
    const cached = _layoutCache.get(key);
    if (cached) return cached;

    try {
        const row = await db.layouts.get(key);
        if (row) {
            const entry = { layout: row.data, updatedAt: row.updatedAt };
            _layoutCache.set(key, entry);
            return entry;
        }
    } catch (e) {
        console.warn("[DwellingStorage] loadLayout error:", e);
    }
    return null;
}

/** List every character's dwelling layout (for storage-space scanning/cleanup). */
export async function listDwellingLayouts(): Promise<Array<{ characterId: string; layout: DwellingLayout }>> {
    try {
        const rows = await db.layouts.toArray();
        return rows.map((row) => ({ characterId: row.characterId, layout: row.data }));
    } catch (e) {
        console.warn("[DwellingStorage] listLayouts error:", e);
        return [];
    }
}

/** @returns 是否真的落盘成功（失败的布局只活在内存里，上层要提示） */
export async function saveDwellingLayout(characterId: string, layout: DwellingLayout): Promise<boolean> {
    const updatedAt = new Date().toISOString();
    const key = resolveDwellingOwnerKey(characterId);
    _layoutCache.set(key, { layout, updatedAt });
    try {
        await db.layouts.put({
            characterId: key,
            data: layout,
            updatedAt,
        });
        return true;
    } catch (e) {
        console.warn("[DwellingStorage] saveLayout error:", e);
        return false;
    }
}

// ── Clear data for a character ────────────────

/** 与角色/居所相关、可能存过物品正文的全部 characterId 取值（含旧版本以角色 id 写的行） */
function itemHtmlOwnerIds(characterId: string): string[] {
    const ownerKey = resolveDwellingOwnerKey(characterId);
    const ids = new Set<string>([ownerKey, characterId]);
    const entry = findCohabForCharacter(characterId);
    if (entry) for (const id of entry.memberIds) ids.add(id);
    return [...ids];
}

/**
 * 只清「探索过的物品正文」，布局本身保留。
 * 重建/刷新房间要在新内容已经生成成功之后调它——先把库清空再生成，
 * 一旦模型调用失败（API 报错、余额不足、没吐出合法 JSON），整个家就没了。
 */
export async function clearDwellingItemHtml(characterId: string): Promise<void> {
    const prefixes = htmlPrefixesFor(characterId);
    for (const key of _itemHtmlCache.keys()) {
        if (prefixes.some(prefix => key.startsWith(prefix))) _itemHtmlCache.delete(key);
    }
    try {
        await db.itemHtml.where("characterId").anyOf(itemHtmlOwnerIds(characterId)).delete();
    } catch (e) {
        console.warn("[DwellingStorage] clearItemHtml error:", e);
    }
}

export async function clearDwellingData(characterId: string): Promise<void> {
    // 共同居所的成员清数据 = 清整个居所那份共享布局（调用方在 UI 上会说明影响范围）
    const ownerKey = resolveDwellingOwnerKey(characterId);
    const prefixes = htmlPrefixesFor(characterId);
    _layoutCache.delete(ownerKey);
    // Clear item HTML cache for this character（连同加入居所前的旧键一起清）
    for (const key of _itemHtmlCache.keys()) {
        if (prefixes.some(prefix => key.startsWith(prefix))) _itemHtmlCache.delete(key);
    }
    try {
        await Promise.all([
            db.layouts.delete(ownerKey),
            // 行里存过居所键，也可能存过成员自己的角色 id：两边都要删，否则删不干净
            db.itemHtml.where("characterId").anyOf(itemHtmlOwnerIds(characterId)).delete(),
        ]);
    } catch (e) {
        console.warn("[DwellingStorage] clearData error:", e);
    }
}

// ── Item HTML CRUD ────────────────────────────

function htmlKey(characterId: string, roomId: string, itemId: string) {
    // 共同居所：物品探索结果跟着居所走，谁探索过大家都能看到
    return `${resolveDwellingOwnerKey(characterId)}_${roomId}_${itemId}`;
}

/**
 * 一个角色可能用过的全部物品正文前缀，按优先级排列。
 *
 * 共同居所的布局键是 `cohab:<id>`，但角色在加入居所之前探索过的物品是以
 * `<角色 id>_<房间>_<物品>` 存的。旧实现只认当前居所键，于是「把这些角色组成
 * 一个共同居所」这个动作一做完，之前探索过的物品就全部查不到、显示成没探索过
 * ——数据还在库里，只是再也读不出来。所以读取时把「居所键 + 角色自己的旧键 +
 * 同住成员的键」一起并进来，谁探索过都能看到，也不会因为加入/退出居所而丢内容。
 */
function htmlPrefixesFor(characterId: string): string[] {
    const owner = resolveDwellingOwnerKey(characterId);
    const prefixes = [owner + "_"];
    if (owner !== characterId) prefixes.push(characterId + "_");
    const entry = findCohabForCharacter(characterId);
    if (entry) {
        for (const id of entry.memberIds) {
            const prefix = id + "_";
            if (!prefixes.includes(prefix)) prefixes.push(prefix);
        }
    }
    return prefixes;
}

export function readItemHtmlCache(characterId: string, roomId: string, itemId: string): string | null {
    const suffix = `${roomId}_${itemId}`;
    for (const prefix of htmlPrefixesFor(characterId)) {
        const html = _itemHtmlCache.get(prefix + suffix);
        if (html) return html;
    }
    return null;
}

/** @returns 是否真的落盘成功（失败时上层要提示，不能假装已保存） */
export async function saveItemHtml(characterId: string, roomId: string, itemId: string, html: string): Promise<boolean> {
    const key = htmlKey(characterId, roomId, itemId);
    _itemHtmlCache.set(key, html);
    try {
        // characterId 字段统一存解析后的居所键：这样清理时按同一个键就能删干净
        await db.itemHtml.put({ id: key, characterId: resolveDwellingOwnerKey(characterId), html });
        return true;
    } catch (e) {
        console.warn("[DwellingStorage] saveItemHtml error:", e);
        return false;
    }
}

/** Load all item HTML for a character into a map keyed by `${roomId}_${itemId}` */
export function loadAllItemHtmlForChar(characterId: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const prefix of htmlPrefixesFor(characterId)) {
        for (const [key, html] of _itemHtmlCache.entries()) {
            if (!key.startsWith(prefix)) continue;
            // key is `${charId}_${roomId}_${itemId}`, strip charId prefix
            const shortKey = key.slice(prefix.length);
            // 前缀按优先级排列，先命中的（当前居所键）优先
            if (!(shortKey in result)) result[shortKey] = html;
        }
    }
    return result;
}

/**
 * 同 loadAllItemHtmlForChar，但会先把 IndexedDB 读进内存（没水合过/上次水合失败时用）。
 * 界面加载必须走这个，否则缓存是空的会把「没读出来」当成「没探索过」。
 */
export async function loadAllItemHtmlForCharAsync(characterId: string): Promise<Record<string, string>> {
    await hydrateDwellingStorage();
    return loadAllItemHtmlForChar(characterId);
}

/**
 * 把一份布局（连同它的物品正文）从一个键搬到另一个键。
 *
 * 用于共同居所「解散后重新组建」这类场景：居所 id 变了，但房间和探索记录
 * 还在 `cohab:<旧 id>` 底下。不搬的话数据就变成孤儿——库里明明有，任何角色
 * 都解析不到，用户看到的就是「家没了、探索过的内容也没了」。
 * 目标键已有布局时不动（新家已经生成了自己的房间）。
 * @returns 是否真的搬了
 */
export async function adoptDwellingData(fromKey: string, toKey: string): Promise<boolean> {
    if (!fromKey || !toKey || fromKey === toKey) return false;
    try {
        const existing = await db.layouts.get(toKey);
        if (existing) return false;
        const row = await db.layouts.get(fromKey);
        if (!row) return false;

        _layoutCache.set(toKey, { layout: row.data, updatedAt: row.updatedAt });
        _layoutCache.delete(fromKey);
        await db.layouts.put({ characterId: toKey, data: row.data, updatedAt: row.updatedAt });
        await db.layouts.delete(fromKey);

        // 旧版本写入的 characterId 可能是成员角色 id 而不是居所键，所以按主键前缀
        // 兜一遍，只按索引字段查会漏掉它们（漏掉就是「搬了家但内容还是不见了」）
        const byIndex = await db.itemHtml.where("characterId").equals(fromKey).toArray();
        const byPrefix = await db.itemHtml.filter(row => row.id.startsWith(fromKey + "_")).toArray();
        const htmlRows = [...byIndex, ...byPrefix.filter(row => !byIndex.some(r => r.id === row.id))];
        for (const htmlRow of htmlRows) {
            const shortId = htmlRow.id.startsWith(fromKey + "_") ? htmlRow.id.slice(fromKey.length + 1) : htmlRow.id;
            const nextId = `${toKey}_${shortId}`;
            _itemHtmlCache.delete(htmlRow.id);
            _itemHtmlCache.set(nextId, htmlRow.html);
            await db.itemHtml.put({ id: nextId, characterId: toKey, html: htmlRow.html });
            await db.itemHtml.delete(htmlRow.id);
        }
        return true;
    } catch (e) {
        console.warn("[DwellingStorage] adoptData error:", e);
        return false;
    }
}

// ── Dwelling image generation toggle ──────────

const DWELLING_IMAGE_TOGGLE_KEY = "dwelling_image_gen_enabled";

export function loadDwellingImageEnabled(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return localStorage.getItem(DWELLING_IMAGE_TOGGLE_KEY) !== "0";
    } catch {
        return true;
    }
}

export function saveDwellingImageEnabled(enabled: boolean): void {
    try {
        localStorage.setItem(DWELLING_IMAGE_TOGGLE_KEY, enabled ? "1" : "0");
    } catch { /* ignore */ }
}

/** Collect all room image media refs in a layout (for cleanup before delete/rebuild) */
export function collectRoomImageRefs(layout: DwellingLayout | null | undefined): string[] {
    if (!layout) return [];
    return layout.rooms.map(r => r.imageAssetId).filter((v): v is string => Boolean(v));
}
