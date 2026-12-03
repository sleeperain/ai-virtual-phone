"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Check, ChevronDown, ChevronLeft, Compass, Home, RefreshCw, Trash2, Wand2, X } from "lucide-react";
import type { Character } from "@/lib/character-types";
import { loadCharacters } from "@/lib/character-storage";
import type { DwellingLayout, DwellingRoom, DwellingFurniture, DwellingFurnitureItem } from "@/lib/dwelling-storage";
import {
    loadDwellingLayout,
    saveDwellingLayout,
    clearDwellingData,
    clearDwellingItemHtml,
    saveItemHtml,
    loadAllItemHtmlForCharAsync,
    loadDwellingImageEnabled,
    saveDwellingImageEnabled,
    collectRoomImageRefs,
} from "@/lib/dwelling-storage";
import { generateDwellingLayout, generateItemHtml, type DwellingRefreshMode } from "@/lib/dwelling-engine";
import { getDwellingImageAvailability, generateDwellingRoomImage, cancelDwellingRoomImage } from "@/lib/dwelling-image";
import { deleteMediaRef, loadMediaObjectUrl } from "@/lib/media-cache-storage";
import { RoomView, type DwellingRoomImageStatus } from "./room-view";
import { CohabPage } from "./cohab-page";
import { findCohabForCharacter, getCohabEntry } from "@/lib/dwelling-cohab";
import { StoryHtmlRenderer } from "@/components/ui/story-html-renderer";

type DwellingAppProps = {
    onClose: () => void;
    visible?: boolean;
    onIdle?: () => void;
};

type CharState = {
    layout: DwellingLayout | null;
    isGenerating: boolean;
    error: string | null;
    loaded: boolean;
    itemHtmlCache: Record<string, string>;
    loadingItemKeys: Set<string>;
    lastItemError: string | null;
    /** roomId → 生图失败原因（存在时不再自动重试，需手动重试） */
    imageErrors: Record<string, string>;
    /** 正在生图的 roomId 集合 */
    generatingImageRooms: Set<string>;
    /** 一键探索：是否进行中 / 总数 / 已处理 / 当前物品名 / 用户已点停止 */
    batchExploring: boolean;
    batchTotal: number;
    batchDone: number;
    batchCurrent: string | null;
    batchCancelled: boolean;
};

type ItemDetail = {
    roomId: string;
    roomName: string;
    furnitureId: string;
    furnitureLabel: string;
    furnitureIcon: string;
    itemId: string;
    itemName: string;
    itemPreview: string;
    html: string;
};

const charStates = new Map<string, CharState>();

function getCharState(charId: string): CharState {
    let s = charStates.get(charId);
    if (!s) { s = { layout: null, isGenerating: false, error: null, loaded: false, itemHtmlCache: {}, loadingItemKeys: new Set(), lastItemError: null, imageErrors: {}, generatingImageRooms: new Set(), batchExploring: false, batchTotal: 0, batchDone: 0, batchCurrent: null, batchCancelled: false }; charStates.set(charId, s); }
    return s;
}

function itemKey(roomId: string, itemId: string) { return `${roomId}_${itemId}`; }

/**
 * 共同居所：一份布局被几个成员共享，谁刷新了都要把同一居所的其他人同步过来，
 * 否则切换角色会看到旧的房间。
 */
async function syncCohabSiblings(charId: string, layout: DwellingLayout | null) {
    const entry = findCohabForCharacter(charId);
    if (!entry) return;
    for (const id of entry.memberIds) {
        if (id === charId) continue;
        const s = getCharState(id);
        s.layout = layout;
        s.loaded = true;
        s.error = null;
        s.itemHtmlCache = layout ? await loadAllItemHtmlForCharAsync(id) : {};
        if (!layout) {
            s.imageErrors = {};
            s.generatingImageRooms.clear();
        }
    }
}

/** mediaRef → object URL（会话级缓存，图不多，不主动 revoke） */
const roomImageUrls = new Map<string, string>();

export function DwellingApp({ onClose, visible, onIdle }: DwellingAppProps) {
    const [characters, setCharacters] = useState<Character[]>([]);
    const [activeCharId, setActiveCharId] = useState<string | null>(null);
    const [activeRoomIdx, setActiveRoomIdx] = useState(0);
    const [, forceUpdate] = useState(0);
    const rerender = () => forceUpdate(n => n + 1);
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
    const [showRefreshConfirm, setShowRefreshConfirm] = useState(false);
    /** 一键探索确认：count 为本次会探索（= 调用模型）的物品数，0 表示都探索过了 */
    const [exploreAllConfirm, setExploreAllConfirm] = useState<{ charId: string; count: number } | null>(null);
    const [itemDetail, setItemDetail] = useState<ItemDetail | null>(null);
    const [imageEnabled, setImageEnabled] = useState(true);
    const [imageConfigured, setImageConfigured] = useState(false);
    /** 顶栏最右侧「同居」入口：进入共同居所页面 */
    const [showCohab, setShowCohab] = useState(false);
    /** 角色选择：点按钮展开名单菜单 */
    const [charMenuOpen, setCharMenuOpen] = useState(false);
    const activeCharIdRef = useRef<string | null>(null);
    const activeRoomIdxRef = useRef(0);
    // 一键探索可能跑好几分钟，结束时要读最新的可见状态和回调，不能用发起时的闭包
    const visibleRef = useRef(visible);
    visibleRef.current = visible;
    const onIdleRef = useRef(onIdle);
    onIdleRef.current = onIdle;

    useEffect(() => {
        setImageEnabled(loadDwellingImageEnabled());
        setImageConfigured(getDwellingImageAvailability().configured);
    }, []);

    useEffect(() => {
        // 用户可能中途去设置里配置了生图，回到栖所时重新判定
        if (visible) setImageConfigured(getDwellingImageAvailability().configured);
    }, [visible]);

    useEffect(() => {
        activeCharIdRef.current = activeCharId;
    }, [activeCharId]);

    useEffect(() => {
        activeRoomIdxRef.current = activeRoomIdx;
    }, [activeRoomIdx]);

    // 角色菜单：点菜单外面任意处收起
    useEffect(() => {
        if (!charMenuOpen) return;
        const onDown = (e: PointerEvent) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest(".dwelling-char-picker")) return;
            setCharMenuOpen(false);
        };
        document.addEventListener("pointerdown", onDown);
        return () => document.removeEventListener("pointerdown", onDown);
    }, [charMenuOpen]);

    useEffect(() => {
        if (visible) {
            if (activeCharId) getCharState(activeCharId).error = null;
            rerender();
        }
    }, [visible, activeCharId]);

    useEffect(() => {
        const chars = loadCharacters();
        setCharacters(chars);
        if (chars.length === 1) setActiveCharId(chars[0].id);
        // Pre-load all characters' cached layouts + item HTML so ✓ shows immediately
        (async () => {
            for (const c of chars) {
                const cs = getCharState(c.id);
                if (cs.loaded) continue;
                const cached = await loadDwellingLayout(c.id);
                // 物品正文必须走异步版：内存缓存还没水合时，同步读只会得到空表，
                // 界面就会把「读不出来」显示成「没探索过」，看着像内容丢了
                const items = await loadAllItemHtmlForCharAsync(c.id);
                cs.loaded = true;
                if (cached) cs.layout = cached.layout;
                cs.itemHtmlCache = items;
            }
            rerender();
        })();
    }, []);

    useEffect(() => {
        if (!activeCharId) return;
        const cs = getCharState(activeCharId);
        cs.error = null;
        if (cs.loaded) { rerender(); return; }
        let cancelled = false;
        (async () => {
            const cached = await loadDwellingLayout(activeCharId);
            const items = await loadAllItemHtmlForCharAsync(activeCharId);
            if (cancelled) return;
            cs.loaded = true;
            if (cached) cs.layout = cached.layout;
            cs.itemHtmlCache = items;
            rerender();
        })();
        return () => { cancelled = true; };
    }, [activeCharId]);

    const doGenerate = useCallback(async (charId: string, mode: DwellingRefreshMode = "full"): Promise<boolean> => {
        const cs = getCharState(charId);
        // 重建前先记住旧布局与旧房间图引用：只有新内容真的生成出来才去动库里的旧数据
        const previousLayout = cs.layout;
        const previousImageRefs = collectRoomImageRefs(previousLayout);
        cs.isGenerating = true;
        cs.error = null;
        if (mode === "full") {
            cs.layout = null;
            cs.itemHtmlCache = {};
        }
        rerender();

        const { layout: newLayout, error: genError } = await generateDwellingLayout(charId, mode);
        cs.isGenerating = false;
        if (!newLayout) {
            cs.error = genError || "生成失败";
            // 重建失败不等于家没了：把内存里的旧布局放回来（库里本来就没动过）
            if (mode === "full" && previousLayout) {
                cs.layout = previousLayout;
                cs.itemHtmlCache = await loadAllItemHtmlForCharAsync(charId);
            }
            rerender();
            if (!visible && onIdle) onIdle();
            return false;
        }
        cs.layout = newLayout;
        cs.loaded = true;
        // Items mode: clear HTML cache for items with new IDs (changed items)
        if (mode === "items") {
            const newKeys = new Set<string>();
            for (const room of newLayout.rooms) {
                for (const f of room.furniture) {
                    for (const item of f.items) {
                        newKeys.add(itemKey(room.id, item.id));
                    }
                }
            }
            // Remove HTML cache entries that no longer exist (removed/changed items)
            for (const key of Object.keys(cs.itemHtmlCache)) {
                if (!newKeys.has(key)) delete cs.itemHtmlCache[key];
            }
        } else {
            cs.itemHtmlCache = {};
        }
        const saved = await saveDwellingLayout(charId, newLayout);
        // 重新生成了房间：旧房间图与旧物品正文都没用了，但必须等新布局写成功
        // 才清——以前是先清库后生成，一次失败整个家就空了。
        if (mode === "full") {
            for (const ref of previousImageRefs) void deleteMediaRef(ref);
            if (saved) await clearDwellingItemHtml(charId);
        }
        if (!saved) {
            cs.error = "房间已生成，但写入本地数据库失败（存储可能已满或被其它页面占用），刷新后会丢失。建议先导出备份。";
        }
        await syncCohabSiblings(charId, newLayout);
        rerender();
        if (!visible && onIdle) onIdle();
        return true;
    }, [visible, onIdle]);

    async function handleRefresh(mode: DwellingRefreshMode) {
        if (!activeCharId) return;
        const cs = getCharState(activeCharId);
        if (cs.isGenerating) return;
        // 共同居所：布局由「同居」页面统一维护，角色页只允许刷新物品
        if (findCohabForCharacter(activeCharId)) mode = "items";
        setItemDetail(null);
        if (mode === "full") cs.imageErrors = {};
        // 不再预先清库：生成成功的那一刻 doGenerate 才覆盖旧布局、清旧图与旧物品正文
        await doGenerate(activeCharId, mode);
    }

    async function handleDelete() {
        if (!activeCharId) return;
        const cs = getCharState(activeCharId);
        if (cs.isGenerating) return;
        for (const ref of collectRoomImageRefs(cs.layout)) void deleteMediaRef(ref);
        await clearDwellingData(activeCharId);
        cs.layout = null;
        cs.itemHtmlCache = {};
        cs.error = null;
        cs.imageErrors = {};
        void syncCohabSiblings(activeCharId, null);
        setActiveRoomIdx(0);
        setItemDetail(null);
        rerender();
    }

    // ── 房间生图 ──
    const handleGenerateRoomImage = useCallback(async (charId: string, roomId: string) => {
        const cs = getCharState(charId);
        const layout = cs.layout;
        if (!layout) return;
        const room = layout.rooms.find(r => r.id === roomId);
        if (!room) return;
        if (cs.generatingImageRooms.has(roomId)) return;

        cs.generatingImageRooms.add(roomId);
        delete cs.imageErrors[roomId];
        rerender();

        const { assetId, error } = await generateDwellingRoomImage(charId, room);
        cs.generatingImageRooms.delete(roomId);

        // 生成期间布局被重建/删除：丢弃这张图
        if (cs.layout !== layout) {
            if (assetId) void deleteMediaRef(assetId);
            rerender();
            return;
        }

        if (assetId) {
            const old = room.imageAssetId;
            room.imageAssetId = assetId;
            if (old && old !== assetId) void deleteMediaRef(old);
            const url = await loadMediaObjectUrl(assetId);
            if (url) roomImageUrls.set(assetId, url);
            await saveDwellingLayout(charId, layout);
        } else {
            cs.imageErrors[roomId] = error || "生成失败";
        }
        rerender();
    }, []);

    // 进入房间：已有图则解析 URL；没有图且生图可用则自动生成
    const csForImage = activeCharId ? getCharState(activeCharId) : null;
    const roomForImage = csForImage?.layout?.rooms[activeRoomIdx] ?? null;
    useEffect(() => {
        if (visible === false) return;
        if (!activeCharId || !csForImage?.layout || !roomForImage) return;
        const cs = csForImage;
        const room = roomForImage;

        if (room.imageAssetId) {
            const ref = room.imageAssetId;
            if (roomImageUrls.has(ref)) return;
            let cancelled = false;
            (async () => {
                const url = await loadMediaObjectUrl(ref);
                if (cancelled) return;
                if (url) {
                    roomImageUrls.set(ref, url);
                } else if (cs.layout && cs.layout.rooms.includes(room)) {
                    // 媒体已丢失：清掉引用，回氛围底并允许重新生成
                    room.imageAssetId = undefined;
                    void saveDwellingLayout(activeCharId, cs.layout);
                }
                rerender();
            })();
            return () => { cancelled = true; };
        }

        if (imageEnabled && imageConfigured && !cs.generatingImageRooms.has(room.id) && !cs.imageErrors[room.id]) {
            void handleGenerateRoomImage(activeCharId, room.id);
        }
    }, [activeCharId, activeRoomIdx, imageEnabled, imageConfigured, visible, csForImage, roomForImage, handleGenerateRoomImage]);

    function openItemDetail(room: DwellingRoom, furniture: DwellingFurniture, item: DwellingFurnitureItem, html: string) {
        setItemDetail({
            roomId: room.id,
            roomName: room.name,
            furnitureId: furniture.id,
            furnitureLabel: furniture.label,
            furnitureIcon: furniture.icon,
            itemId: item.id,
            itemName: item.name,
            itemPreview: item.preview,
            html,
        });
    }

    // ── Explore single item (called from RoomView) ──
    async function handleExploreItem(charId: string, roomId: string, furniture: DwellingFurniture, item: DwellingFurnitureItem) {
        const cs = getCharState(charId);
        const room = cs.layout?.rooms.find(r => r.id === roomId);
        if (!room) return;

        const key = itemKey(roomId, item.id);
        if (cs.loadingItemKeys.has(key)) return; // already loading
        cs.loadingItemKeys.add(key);
        cs.lastItemError = null;
        rerender();

        const { html, error } = await generateItemHtml(charId, room.name, furniture.label, item.name, item.preview);

        cs.loadingItemKeys.delete(key);
        let saveFailed = false;
        if (html) {
            cs.itemHtmlCache[key] = html;
            // 落盘失败必须让用户知道：否则内容只在这次会话的内存里，
            // 刷新页面就真的没了，而界面还显示着「已探索」
            saveFailed = !(await saveItemHtml(charId, roomId, item.id, html));
            const currentRoom = activeCharIdRef.current === charId ? cs.layout?.rooms[activeRoomIdxRef.current] : null;
            if (currentRoom?.id === roomId) openItemDetail(room, furniture, item, html);
        }
        cs.lastItemError = error
            || (saveFailed ? "探索内容已生成，但写入本地数据库失败（存储可能已满或被其它页面占用），刷新后会丢失，建议先备份数据" : null);
        rerender();
    }

    // ── 一键探索全部物品 ──
    // 只处理还没探索过、也不在单独探索中的物品；和单件探索共用 loadingItemKeys，互相不会重复生成。
    function collectUnexploredItems(cs: CharState) {
        const entries: { room: DwellingRoom; furniture: DwellingFurniture; item: DwellingFurnitureItem }[] = [];
        for (const room of cs.layout?.rooms ?? []) {
            for (const furniture of room.furniture) {
                for (const item of furniture.items) {
                    const key = itemKey(room.id, item.id);
                    if (cs.itemHtmlCache[key] || cs.loadingItemKeys.has(key)) continue;
                    entries.push({ room, furniture, item });
                }
            }
        }
        return entries;
    }

    function requestExploreAll(charId: string) {
        const cs = getCharState(charId);
        if (cs.isGenerating || cs.batchExploring || !cs.layout) return;
        setExploreAllConfirm({ charId, count: collectUnexploredItems(cs).length });
    }

    async function handleExploreAll(charId: string) {
        const cs = getCharState(charId);
        const layout = cs.layout;
        if (cs.isGenerating || cs.batchExploring || !layout) return;
        const entries = collectUnexploredItems(cs);
        if (entries.length === 0) return;

        cs.batchExploring = true;
        cs.batchTotal = entries.length;
        cs.batchDone = 0;
        cs.batchCurrent = null;
        cs.batchCancelled = false;
        cs.lastItemError = null;
        rerender();

        try {
            for (const { room, furniture, item } of entries) {
                if (cs.batchCancelled || cs.layout !== layout) break;
                const key = itemKey(room.id, item.id);
                // 批量途中用户自己点开过的物品：已有结果或正在生成，直接跳过
                if (cs.itemHtmlCache[key] || cs.loadingItemKeys.has(key)) {
                    cs.batchDone += 1;
                    rerender();
                    continue;
                }
                cs.batchCurrent = item.name;
                cs.loadingItemKeys.add(key);
                rerender();
                const { html, error } = await generateItemHtml(charId, room.name, furniture.label, item.name, item.preview);
                cs.loadingItemKeys.delete(key);
                let saveFailed = false;
                if (html && cs.layout === layout) {
                    cs.itemHtmlCache[key] = html;
                    saveFailed = !(await saveItemHtml(charId, room.id, item.id, html));
                }
                cs.batchDone += 1;
                if (saveFailed) {
                    // 写不进库就继续跑下去毫无意义：内容会随刷新消失，还会白烧额度
                    cs.lastItemError = "边探索边写库失败（存储可能已满或被其它页面占用），已停下。建议先导出备份再重试";
                    break;
                }
                if (!html) {
                    // 失败多半是接口或额度问题，继续只会接着失败、白白消耗，直接停下
                    cs.lastItemError = error || "探索失败";
                    break;
                }
                rerender();
            }
        } finally {
            cs.batchExploring = false;
            cs.batchCurrent = null;
            cs.batchCancelled = false;
            rerender();
            const busy = [...charStates.values()].some(state => state.isGenerating || state.batchExploring || state.loadingItemKeys.size > 0);
            if (!visibleRef.current && !busy) onIdleRef.current?.();
        }
    }

    function handleStopExploreAll(charId: string) {
        getCharState(charId).batchCancelled = true;
        rerender();
    }

    // ── 共同居所 ──
    function enterCohabCharacter(charId: string) {
        setActiveCharId(charId);
        setActiveRoomIdx(0);
        setItemDetail(null);
        setShowCohab(false);
    }

    /** 居所页面生成/清空布局后，把同一居所所有成员的内存状态对齐 */
    async function handleCohabLayoutSaved(entryId: string, layout: DwellingLayout | null) {
        const entry = getCohabEntry(entryId);
        if (!entry) return;
        for (const id of entry.memberIds) {
            const s = getCharState(id);
            s.layout = layout;
            s.loaded = true;
            s.error = null;
            s.itemHtmlCache = layout ? await loadAllItemHtmlForCharAsync(id) : {};
            s.imageErrors = {};
            s.generatingImageRooms.clear();
        }
        setActiveRoomIdx(0);
        setItemDetail(null);
        rerender();
    }

    const cs = activeCharId ? getCharState(activeCharId) : null;
    const activeRoom = cs?.layout?.rooms[activeRoomIdx] ?? null;
    /** 当前角色所属的共同居所（有值 = 布局由居所统一维护） */
    const activeCohab = activeCharId ? findCohabForCharacter(activeCharId) : null;

    return (
        <div className="dwelling-app" data-haspicker={characters.length > 1 ? "true" : undefined}>
            {showCohab && (
                <CohabPage
                    onBack={() => setShowCohab(false)}
                    onEnterCharacter={enterCohabCharacter}
                    onLayoutSaved={handleCohabLayoutSaved}
                />
            )}
            <div className="dwelling-header">
                <button className="dw-back" onClick={onClose}><ChevronLeft size={18} /></button>
                <h1>栖 所<span className="dw-title-en">DWELLING</span></h1>
                <button className="dw-back dw-header-round" onClick={() => setShowCohab(true)} title="同居（共同居所）" aria-label="同居（共同居所）">
                    <Home size={16} />
                </button>
            </div>

            {characters.length > 1 && (
                <div className="dwelling-char-picker">
                    <button
                        className="dw-picker-toggle"
                        onClick={() => setCharMenuOpen(open => !open)}
                        data-open={charMenuOpen ? "true" : undefined}
                        aria-haspopup="listbox"
                        aria-expanded={charMenuOpen}
                    >
                        <span className="dw-picker-toggle-name">
                            {characters.find(c => c.id === activeCharId)?.name ?? "选择角色"}
                        </span>
                        <ChevronDown size={13} />
                    </button>
                    {charMenuOpen && (
                        <>
                            <div className="dw-picker-menu" role="listbox">
                                {characters.map(c => {
                                    const s = getCharState(c.id);
                                    const selected = activeCharId === c.id;
                                    return (
                                        <button
                                            key={c.id}
                                            className="dw-picker-item"
                                            role="option"
                                            aria-selected={selected}
                                            data-active={selected ? "true" : undefined}
                                            onClick={() => {
                                                setActiveCharId(c.id);
                                                setActiveRoomIdx(0);
                                                setItemDetail(null);
                                                setCharMenuOpen(false);
                                            }}
                                        >
                                            {/* 勾选位固定宽度，保证每个人名都对齐 */}
                                            <span className="dw-picker-check">{selected && <Check size={13} />}</span>
                                            <span className="dw-picker-item-name">{c.name}</span>
                                            {(s.isGenerating || s.layout) && (
                                                <span className="dw-picker-item-state">{s.isGenerating ? "生成中" : "可查看"}</span>
                                            )}
                                        </button>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </div>
            )}

            {!activeCharId && characters.length > 1 && (
                <div className="dwelling-empty"><span>选择一位角色，探索 ta 的栖所</span></div>
            )}
            {characters.length === 0 && (
                <div className="dwelling-empty"><span>还没有角色，去创建一个吧</span></div>
            )}
            {cs?.isGenerating && !cs.layout && (
                <div className="dwelling-loading"><div className="dwelling-spinner" /><span className="dwelling-loading-text">正在窥探房间…</span></div>
            )}
            {cs?.isGenerating && cs.layout && (
                <div className="dwelling-loading-bar"><span className="dwelling-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} /><span>刷新中…</span></div>
            )}
            {cs && (cs.error || cs.lastItemError) && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => { cs.error = null; cs.lastItemError = null; rerender(); }} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">{cs.error ? "生成失败" : "探索失败"}</div>
                        <div className="dw-confirm-msg dw-error-msg">{cs.error || cs.lastItemError}</div>
                        <div className="dw-confirm-actions">
                            <button className="dw-confirm-btn" onClick={() => { cs.error = null; cs.lastItemError = null; rerender(); }}>知道了</button>
                        </div>
                    </div>
                </div>
            )}
            {activeCharId && cs?.loaded && !cs.layout && !cs.isGenerating && (
                <div className="dwelling-empty">
                    <span>{activeCohab ? "还没生成这个家的房间" : "还未生成 ta 的房间"}</span>
                    <button className="dwelling-generate-btn" onClick={() => doGenerate(activeCharId)}>
                        <Wand2 size={16} />{activeCohab ? "生成共居住所" : "生成房间"}
                    </button>
                </div>
            )}

            {cs?.layout && (
                <div className="dwelling-room-tabs">
                    {cs.layout.rooms.map((room, idx) => (
                        <button key={room.id} className="dwelling-room-tab"
                            data-active={activeRoomIdx === idx ? "true" : undefined}
                            onClick={() => { setActiveRoomIdx(idx); setItemDetail(null); }}>
                            {room.name}
                            {room.en && <span className="dw-tab-en">{room.en}</span>}
                        </button>
                    ))}
                    <div className="dw-tabs-actions">
                        <button className="dw-tab-action" onClick={() => requestExploreAll(activeCharId!)} disabled={cs.isGenerating || cs.batchExploring} title="一键探索全部物品" aria-label="一键探索全部物品">
                            <Compass size={13} />
                        </button>
                        <button className="dw-tab-action" onClick={() => setShowRefreshConfirm(true)} disabled={cs.isGenerating || cs.batchExploring} title="重新生成">
                            <RefreshCw size={13} />
                        </button>
                        {/* 共同居所的房间属于所有成员，清理由「同居」页面统一做 */}
                        {!activeCohab && (
                            <button className="dw-tab-action dw-tab-action-danger" onClick={() => setShowDeleteConfirm(true)} disabled={cs.isGenerating || cs.batchExploring} title="删除布局">
                                <Trash2 size={13} />
                            </button>
                        )}
                    </div>
                </div>
            )}

            {cs?.batchExploring && (
                <div className="dw-batch-bar" role="status" aria-live="polite">
                    <span className="dwelling-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                    <span className="dw-batch-text">
                        {cs.batchCancelled ? "正在停止…" : `正在探索 ${cs.batchCurrent ?? "…"}`} · {cs.batchDone}/{cs.batchTotal}
                    </span>
                    <button className="dw-batch-cancel" onClick={() => handleStopExploreAll(activeCharId!)} disabled={cs.batchCancelled}>停止</button>
                </div>
            )}

            {activeRoom && cs && (() => {
                const assetUrl = activeRoom.imageAssetId ? roomImageUrls.get(activeRoom.imageAssetId) ?? null : null;
                let imageStatus: DwellingRoomImageStatus = "ambient";
                if (cs.generatingImageRooms.has(activeRoom.id)) imageStatus = "generating";
                else if (imageEnabled && assetUrl) imageStatus = "ready";
                else if (imageEnabled && imageConfigured && cs.imageErrors[activeRoom.id]) imageStatus = "failed";
                return (
                    <RoomView
                        room={activeRoom}
                        itemHtmlCache={cs.itemHtmlCache}
                        loadingItemKeys={cs.loadingItemKeys}
                        lastItemError={cs.lastItemError}
                        onExploreItem={(furniture, item) => handleExploreItem(activeCharId!, activeRoom.id, furniture, item)}
                        onOpenItem={(furniture, item, html) => openItemDetail(activeRoom, furniture, item, html)}
                        onMoveMarker={(furnitureId, marker) => {
                            if (!activeCharId || !cs.layout) return;
                            const roomIdx = cs.layout.rooms.indexOf(activeRoom);
                            if (roomIdx < 0) return;
                            // 不可变更新：房间对象换新引用，RoomView 才会立即重算标注布局
                            cs.layout.rooms[roomIdx] = {
                                ...activeRoom,
                                furniture: activeRoom.furniture.map(f => f.id === furnitureId ? { ...f, marker } : f),
                            };
                            void saveDwellingLayout(activeCharId, cs.layout);
                            rerender();
                        }}
                        imageUrl={imageEnabled ? assetUrl : null}
                        imageStatus={imageStatus}
                        imageError={cs.imageErrors[activeRoom.id] ?? null}
                        imageEnabled={imageEnabled}
                        imageConfigured={imageConfigured}
                        onToggleImage={() => {
                            const next = !imageEnabled;
                            setImageEnabled(next);
                            saveDwellingImageEnabled(next);
                            // 重新打开开关视为想再试一次：清掉失败记录，让自动生成重新触发
                            if (next) cs.imageErrors = {};
                        }}
                        onRetryImage={() => { if (activeCharId) void handleGenerateRoomImage(activeCharId, activeRoom.id); }}
                        onCancelImage={() => { if (activeCharId) cancelDwellingRoomImage(activeCharId, activeRoom.id); }}
                    />
                );
            })()}
            {itemDetail && (
                <div className="dwelling-detail-overlay" data-show="true">
                    <div className="dwelling-items-shade" onClick={() => setItemDetail(null)} />
                    <div className="dwelling-detail-card" role="dialog" aria-modal="true" aria-label={itemDetail.itemName}>
                        <div className="dwelling-items-header">
                            <div className="dwelling-detail-heading">
                                <div className="dwelling-detail-name">{itemDetail.itemName}</div>
                                <div className="dwelling-detail-location">{itemDetail.roomName} · {itemDetail.furnitureLabel}</div>
                            </div>
                            <button className="dwelling-items-close" onClick={() => setItemDetail(null)} aria-label="关闭">
                                <X size={13} />
                            </button>
                        </div>
                        <div className="dwelling-detail-preview">{itemDetail.itemPreview}</div>
                        <div className="dwelling-detail-html">
                            <StoryHtmlRenderer
                                content={itemDetail.html}
                                messageId={`dw-detail-${itemDetail.roomId}-${itemDetail.furnitureId}-${itemDetail.itemId}`}
                                htmlPageMode="contained"
                            />
                        </div>
                    </div>
                </div>
            )}
            {/* Refresh confirm dialog */}
            {showRefreshConfirm && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setShowRefreshConfirm(false)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">刷新房间</div>
                        <div className="dw-confirm-msg">选择刷新方式</div>
                        <div className="dw-confirm-actions-col">
                            <button className="dw-confirm-option" onClick={() => { setShowRefreshConfirm(false); handleRefresh("items"); }}>
                                <span className="dw-confirm-option-text">
                                    <strong>刷新物品</strong>
                                    <small>保留房间和家具，只更新物品</small>
                                </span>
                            </button>
                            {!activeCohab && (
                                <button className="dw-confirm-option" onClick={() => { setShowRefreshConfirm(false); handleRefresh("full"); }}>
                                    <span className="dw-confirm-option-text">
                                        <strong>完全重建</strong>
                                        <small>重新生成所有房间、家具和物品</small>
                                    </span>
                                </button>
                            )}
                            {activeCohab && (
                                <div className="dw-confirm-note">
                                    这是共同居所「{activeCohab.name}」<br />
                                    房间和家具由「同居」页面统一维护，这里只改动屋里的物品
                                </div>
                            )}
                            <button className="dw-confirm-btn dw-confirm-btn-cancel" style={{ marginTop: 4 }} onClick={() => setShowRefreshConfirm(false)}>取消</button>
                        </div>
                    </div>
                </div>
            )}

            {/* 一键探索确认：先说清楚会调用几次模型 */}
            {exploreAllConfirm && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setExploreAllConfirm(null)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">一键探索</div>
                        {exploreAllConfirm.count > 0 ? (
                            <>
                                <div className="dw-confirm-msg">
                                    还有 {exploreAllConfirm.count} 件物品没有探索过<br />
                                    全部探索会调用 {exploreAllConfirm.count} 次模型<br />
                                    过程中可以随时停止
                                </div>
                                <div className="dw-confirm-actions">
                                    <button className="dw-confirm-btn dw-confirm-btn-cancel" onClick={() => setExploreAllConfirm(null)}>再想想</button>
                                    <button className="dw-confirm-btn" onClick={() => { const { charId } = exploreAllConfirm; setExploreAllConfirm(null); void handleExploreAll(charId); }}>开始探索</button>
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="dw-confirm-msg">这里的物品都已经探索过了</div>
                                <div className="dw-confirm-actions">
                                    <button className="dw-confirm-btn" onClick={() => setExploreAllConfirm(null)}>知道了</button>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            )}

            {/* Delete confirm dialog */}
            {showDeleteConfirm && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setShowDeleteConfirm(false)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">要离开这里吗？</div>
                        <div className="dw-confirm-msg">房间里的一切都会消失不见哦<br />包括已经探索过的物品</div>
                        <div className="dw-confirm-actions">
                            <button className="dw-confirm-btn dw-confirm-btn-cancel" onClick={() => setShowDeleteConfirm(false)}>再想想</button>
                            <button className="dw-confirm-btn dw-confirm-btn-danger" onClick={() => { setShowDeleteConfirm(false); handleDelete(); }}>挥手告别</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
