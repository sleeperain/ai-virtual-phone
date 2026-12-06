// lib/orb-menu-store.ts
// 「九宫格悬浮球」的配置存储。
//
// 设计要点：
//   - 前三格是固定功能位（提示词查看器 / 快捷操作 / 主桌面），不可删、不可换位，
//     保证用户永远找得到回桌面的入口；
//   - 后六格是 APP 跳转位，可以从桌面图标里挑，最多 6 个，凑满 3×3；
//   - 主球皮肤是一张用户上传的 PNG（存 IndexedDB，不塞 localStorage——图片太大会把
//     localStorage 的 5MB 配额顶满，连累其它设置写不进去）。
//
// 配置走 kv（IndexedDB），位置同样走 kv；两者都做了 SSR / 读失败兜底。

import { hydrateKvDb, isKvHydrated, kvGet, kvSet, registerKvMigration } from "@/lib/kv-db";
import { ICONS, type IconId } from "@/lib/desktop-config";

/** 配置变化时派发的窗口事件（设置页改完，悬浮球即时跟着变） */
export const ORB_MENU_UPDATED_EVENT = "orb-menu-updated";

/**
 * 九宫格要打开「提示词查看器」「快捷操作」这两个面板。
 * 这两个面板是老组件、自带小球和拖拽状态机，这里不重写它们，只发事件让它们
 * 自己把面板展开——这样面板的内容、定位、行为全都保持原样。
 */
export const ORB_OPEN_PROMPT_VIEWER_EVENT = "orb-open-prompt-viewer";
export const ORB_OPEN_QUICK_ACTION_EVENT = "orb-open-quick-action";

const ORB_CONFIG_KEY = "orb_menu_config_v1";
const ORB_POSITION_KEY = "orb_menu_position_v1";

// kv 的内容来自 IndexedDB，水合前 kvGet 一律返回 null。把这两个 key 登记进去，
// 水合时会把早期版本留在 localStorage 里的同号数据一并迁过来。
registerKvMigration(ORB_CONFIG_KEY);
registerKvMigration(ORB_POSITION_KEY);

/** 九宫格里可自由添加的 APP 格数：3×3 共 9 格，减去 3 个固定功能位 */
export const ORB_MAX_EXTRA_ITEMS = 6;

/** 主球直径（px）。拖拽边界、贴边吸附都从这里取，别再散落魔数 */
export const ORB_BUTTON_SIZE = 56;

/** 贴边后的留白 */
export const ORB_EDGE_MARGIN = 18;

export type OrbFixedKind = "prompt-viewer" | "quick-action" | "home";
export type OrbItemKind = OrbFixedKind | "app";

export type OrbMenuItem = {
    /** 稳定 id：固定项用 orb-fixed-*，APP 项用 orb-app-<iconId> */
    id: string;
    kind: OrbItemKind;
    /** kind === "app" 时对应桌面图标 id */
    appId?: IconId;
};

export type OrbMenuConfig = {
    /** true = 启用九宫格悬浮球；false = 退回原来的贴边双球 */
    enabled: boolean;
    /** 主球皮肤（data URL）。null = 用默认样式 */
    skinDataUrl: string | null;
    /** 固定三项在前，APP 项在后 */
    items: OrbMenuItem[];
};

export type OrbPosition = { left: number; top: number };

/** 三个固定功能位，顺序即九宫格里的排布顺序 */
export const ORB_FIXED_ITEMS: readonly OrbMenuItem[] = [
    { id: "orb-fixed-prompt", kind: "prompt-viewer" },
    { id: "orb-fixed-quick", kind: "quick-action" },
    { id: "orb-fixed-home", kind: "home" },
];

/** 首次启用时的默认 APP 格 */
const DEFAULT_EXTRA_ITEMS: readonly OrbMenuItem[] = [
    { id: "orb-app-settings", kind: "app", appId: "settings" },
    { id: "orb-app-chat", kind: "app", appId: "chat" },
    { id: "orb-app-music", kind: "app", appId: "music" },
];

/** 九宫格里给用户挑的 APP 列表（做了取舍：只放主页面能跳转的一级入口） */
export const ORB_PICKABLE_APPS: readonly IconId[] = [
    "chat",
    "diary",
    "music",
    "reading",
    "calendar",
    "checkphone",
    "shopping",
    "cocreate",
    "story",
    "game",
    "appmarket",
    "xiaohongshu",
    "dwelling",
    "vnmode",
    "mapmode",
    "worldbuilder",
    "qa",
    "resource_hub",
    "realitybridge",
    "mixology",
    "interview_magazine",
    "characters",
    "settings",
    "theme",
    "resources",
] as const;

export function orbAppItemId(iconId: IconId): string {
    return `orb-app-${iconId}`;
}

export function isOrbFixedItem(item: OrbMenuItem): boolean {
    return item.kind !== "app";
}

/** 九宫格格子里显示的文字：固定位按产品文案，APP 位取桌面图标名 */
export function orbItemLabel(item: OrbMenuItem): string {
    switch (item.kind) {
        case "prompt-viewer":
            return "提示词";
        case "quick-action":
            return "快捷操作";
        case "home":
            return "主桌面";
        case "app":
            return item.appId ? ICONS[item.appId]?.label || "应用" : "应用";
        default:
            return "";
    }
}

function safeGet(key: string): string | null {
    if (typeof window === "undefined") return null;
    try {
        return kvGet(key);
    } catch {
        return null;
    }
}

function safeSet(key: string, value: string): void {
    if (typeof window === "undefined") return;
    try {
        kvSet(key, value);
    } catch {
        // kv 写失败不该让设置页崩掉，用户看得见的反馈由调用方给
    }
}

/**
 * 把任意来源的 items 规整成「固定三项 + 最多 6 个合法 APP 项」。
 * 读盘的数据可能被手改过、也可能是旧版本留下的脏数据，这里一次性兜住：
 * 固定项永远从 ORB_FIXED_ITEMS 重新生成，APP 项去重、校验、截断。
 */
export function normalizeOrbItems(raw: unknown): OrbMenuItem[] {
    const extra: OrbMenuItem[] = [];
    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (!entry || typeof entry !== "object") continue;
            const candidate = entry as Partial<OrbMenuItem>;
            if (candidate.kind !== "app") continue;
            const appId = candidate.appId;
            if (!appId || !(appId in ICONS)) continue;
            // 同一个 APP 只允许出现一次，否则九宫格里会出现两个一样的格子
            if (extra.some(item => item.appId === appId)) continue;
            extra.push({ id: orbAppItemId(appId), kind: "app", appId });
            if (extra.length >= ORB_MAX_EXTRA_ITEMS) break;
        }
    }
    return [...ORB_FIXED_ITEMS.map(item => ({ ...item })), ...extra];
}

export function defaultOrbMenuConfig(): OrbMenuConfig {
    return {
        enabled: false,
        skinDataUrl: null,
        items: normalizeOrbItems(DEFAULT_EXTRA_ITEMS),
    };
}

export function loadOrbMenuConfig(): OrbMenuConfig {
    const raw = safeGet(ORB_CONFIG_KEY);
    if (!raw) return defaultOrbMenuConfig();
    try {
        const parsed = JSON.parse(raw) as Partial<OrbMenuConfig>;
        return {
            enabled: parsed.enabled === true,
            skinDataUrl: typeof parsed.skinDataUrl === "string" && parsed.skinDataUrl ? parsed.skinDataUrl : null,
            items: normalizeOrbItems(parsed.items),
        };
    } catch {
        return defaultOrbMenuConfig();
    }
}

// ── 轻量全局 store：设置页改完，悬浮球立刻同步，不用刷新页面 ──
let _config: OrbMenuConfig | null = null;
const _listeners = new Set<() => void>();

export function getOrbMenuConfig(): OrbMenuConfig {
    if (!_config) _config = loadOrbMenuConfig();
    return _config;
}

export function getOrbMenuServerConfig(): OrbMenuConfig {
    return defaultOrbMenuConfig();
}

export function subscribeOrbMenu(fn: () => void): () => void {
    _listeners.add(fn);
    return () => {
        _listeners.delete(fn);
    };
}

// kv 的底子从 IndexedDB 来，水合完成前 kvGet 一律是空的。首次渲染若正好落在
// 水合之前，会读到「未启用」的默认值并缓存住——用户明明开着九宫格，刷新后球却
// 不出现。这里等水合完把缓存作废、重新读一次，通知订阅者重画。
if (typeof window !== "undefined" && !isKvHydrated()) {
    void hydrateKvDb().then(() => {
        _config = null;
        _listeners.forEach(fn => fn());
    }).catch(() => undefined);
}

function commit(next: OrbMenuConfig): void {
    _config = next;
    safeSet(ORB_CONFIG_KEY, JSON.stringify(next));
    _listeners.forEach(fn => fn());
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(ORB_MENU_UPDATED_EVENT));
    }
}

export function saveOrbMenuConfig(next: OrbMenuConfig): void {
    commit({
        enabled: next.enabled === true,
        skinDataUrl: next.skinDataUrl || null,
        items: normalizeOrbItems(next.items),
    });
}

export function setOrbMenuEnabled(enabled: boolean): void {
    commit({ ...getOrbMenuConfig(), enabled });
}

export function setOrbMenuSkin(skinDataUrl: string | null): void {
    commit({ ...getOrbMenuConfig(), skinDataUrl: skinDataUrl || null });
}

export function addOrbApp(iconId: IconId): boolean {
    const current = getOrbMenuConfig();
    const extras = current.items.filter(item => !isOrbFixedItem(item));
    if (extras.length >= ORB_MAX_EXTRA_ITEMS) return false;
    if (extras.some(item => item.appId === iconId)) return false;
    commit({
        ...current,
        items: normalizeOrbItems([
            ...current.items,
            { id: orbAppItemId(iconId), kind: "app", appId: iconId },
        ]),
    });
    return true;
}

export function removeOrbItem(itemId: string): void {
    const current = getOrbMenuConfig();
    const target = current.items.find(item => item.id === itemId);
    // 固定功能位不给删，删了就没有回桌面的入口了
    if (!target || isOrbFixedItem(target)) return;
    commit({ ...current, items: current.items.filter(item => item.id !== itemId) });
}

/** 在 APP 位之间上下挪动（固定三项始终钉在最前） */
export function moveOrbItem(itemId: string, direction: -1 | 1): void {
    const current = getOrbMenuConfig();
    const fixed = current.items.filter(isOrbFixedItem);
    const extras = current.items.filter(item => !isOrbFixedItem(item));
    const index = extras.findIndex(item => item.id === itemId);
    if (index < 0) return;
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= extras.length) return;
    const reordered = [...extras];
    [reordered[index], reordered[nextIndex]] = [reordered[nextIndex], reordered[index]];
    commit({ ...current, items: [...fixed, ...reordered] });
}

// ── 主球位置 ──

export function loadOrbPosition(): OrbPosition | null {
    const raw = safeGet(ORB_POSITION_KEY);
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<OrbPosition>;
        if (typeof parsed.left === "number" && typeof parsed.top === "number") {
            return { left: parsed.left, top: parsed.top };
        }
    } catch {
        // 脏数据当没存过
    }
    return null;
}

export function saveOrbPosition(position: OrbPosition | null): void {
    safeSet(ORB_POSITION_KEY, JSON.stringify(position));
}

/**
 * 把位置夹回当前视口并吸附到最近一侧。
 * 换设备 / 转屏后旧坐标可能落在屏幕外，球就再也摸不到了。
 */
export function clampOrbPosition(
    position: OrbPosition | null,
    parentWidth: number,
    parentHeight: number,
): OrbPosition {
    const size = ORB_BUTTON_SIZE;
    const edge = ORB_EDGE_MARGIN;
    const margin = 12;
    const maxLeft = Math.max(edge, parentWidth - size - edge);
    const maxTop = Math.max(margin, parentHeight - size - margin);
    if (!position) {
        // 默认落右下，和原来的快捷操作球位置接近，用户不至于找不着
        return { left: maxLeft, top: Math.max(margin, parentHeight * 0.72) };
    }
    const isLeft = position.left + size / 2 < parentWidth / 2;
    return {
        left: isLeft ? edge : maxLeft,
        top: Math.min(Math.max(position.top, margin), maxTop),
    };
}

export function orbDockSide(position: OrbPosition | null, parentWidth: number): "left" | "right" {
    if (!position) return "right";
    return position.left + ORB_BUTTON_SIZE / 2 < parentWidth / 2 ? "left" : "right";
}
