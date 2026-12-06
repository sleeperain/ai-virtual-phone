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

/**
 * 九宫格里的「+」→ 直接跳到悬浮球设置页的「添加应用」。
 * 设置 App 可能还没挂载，所以同时留一份 sessionStorage 标记，
 * 设置页挂载时读一次；已经挂载的情况走事件。
 */
export const ORB_ADD_PICKER_EVENT = "orb-add-picker";
export const ORB_ADD_PICKER_STORAGE_KEY = "orb-menu-pending-add-picker";

/**
 * 九宫格「API 设置」→ 直接落到「设置 → API 设置」那一页。
 * 和上面同样的双通道：设置 App 懒挂载时靠 sessionStorage 兜底。
 */
export const ORB_SETTINGS_NAVIGATE_EVENT = "orb-settings-navigate";
export const ORB_SETTINGS_PAGE_STORAGE_KEY = "orb-menu-pending-settings-page";

const ORB_CONFIG_KEY = "orb_menu_config_v1";
const ORB_POSITION_KEY = "orb_menu_position_v1";

// kv 的内容来自 IndexedDB，水合前 kvGet 一律返回 null。把这两个 key 登记进去，
// 水合时会把早期版本留在 localStorage 里的同号数据一并迁过来。
registerKvMigration(ORB_CONFIG_KEY);
registerKvMigration(ORB_POSITION_KEY);

/**
 * 九宫格里可自由添加的 APP 格数。
 * 3×3 共 9 格，减去 6 个固定功能位
 *（提示词 / 快捷操作 / 主桌面 / API 设置 / 记忆库 / 数据导出）= 3。
 *
 * 这个数刻意保持小：宫格上方那一行「最近打开」才是日常跳 APP 的主入口，
 * 宫格里的 APP 位只是常驻的少数几个。删掉一个 APP 位后会空出一格，
 * 此时「+」重新出现，正好填满第 9 格。
 */
export const ORB_MAX_EXTRA_ITEMS = 3;

/** 主球直径（px）。拖拽边界、贴边吸附都从这里取，别再散落魔数 */
export const ORB_BUTTON_SIZE = 44;

/**
 * 贴边留白。
 * 必须为 0：收起态是小球，球要真的顶在屏幕边缘上。留了空隙的话，
 * 小球会浮在离边几像素的地方，点开时又要挪到边上，观感就是"先缩再弹到边"。
 */
export const ORB_EDGE_MARGIN = 0;

export type OrbFixedKind =
    | "prompt-viewer"
    | "quick-action"
    | "home"
    | "api-settings"
    | "memory"
    | "data-export";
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
    /** 固定功能位在前，APP 项在后 */
    items: OrbMenuItem[];
};

export type OrbPosition = { left: number; top: number };

/** 六个固定功能位，顺序即九宫格里的默认排布顺序 */
export const ORB_FIXED_ITEMS: readonly OrbMenuItem[] = [
    { id: "orb-fixed-prompt", kind: "prompt-viewer" },
    { id: "orb-fixed-quick", kind: "quick-action" },
    { id: "orb-fixed-home", kind: "home" },
    { id: "orb-fixed-api", kind: "api-settings" },
    { id: "orb-fixed-memory", kind: "memory" },
    { id: "orb-fixed-export", kind: "data-export" },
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
        case "api-settings":
            return "API 设置";
        case "memory":
            return "记忆库";
        case "data-export":
            return "数据导出";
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
 * 规整 items 列表。规则：
 *   - 保留用户排出来的顺序（固定项也参与排版，可以被挪到任意格）；
 *   - 四种固定功能项各只能出现一次，缺了就补在末尾——少了就没有回桌面的入口；
 *   - APP 项校验 iconId、去重，最多 ORB_MAX_EXTRA_ITEMS（5）个；
 *   - 总格数不超过 9（3×3）。
 */
export function normalizeOrbItems(raw: unknown): OrbMenuItem[] {
    const result: OrbMenuItem[] = [];
    const seenFixedKinds = new Set<OrbFixedKind>();
    let appCount = 0;

    const push = (item: OrbMenuItem) => {
        if (result.length >= ORB_MAX_EXTRA_ITEMS + ORB_FIXED_ITEMS.length) return;
        result.push(item);
    };

    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (!entry || typeof entry !== "object") continue;
            const candidate = entry as Partial<OrbMenuItem>;
            if (candidate.kind === "app") {
                const appId = candidate.appId;
                if (!appId || !(appId in ICONS)) continue;
                if (result.some(item => item.appId === appId)) continue;
                if (appCount >= ORB_MAX_EXTRA_ITEMS) continue;
                appCount += 1;
                push({ id: orbAppItemId(appId), kind: "app", appId });
                continue;
            }
            const fixed = ORB_FIXED_ITEMS.find(item => item.kind === candidate.kind);
            if (!fixed || seenFixedKinds.has(fixed.kind as OrbFixedKind)) continue;
            seenFixedKinds.add(fixed.kind as OrbFixedKind);
            push({ ...fixed });
        }
    }

    // 缺哪个固定项就补哪个，保证功能位永远齐
    for (const fixed of ORB_FIXED_ITEMS) {
        if (seenFixedKinds.has(fixed.kind as OrbFixedKind)) continue;
        seenFixedKinds.add(fixed.kind as OrbFixedKind);
        push({ ...fixed });
    }

    return result;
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
        // 旧版本存过 skinDataUrl，这里直接忽略（皮肤上传功能已移除）
        return {
            enabled: parsed.enabled === true,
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
        items: normalizeOrbItems(next.items),
    });
}

export function setOrbMenuEnabled(enabled: boolean): void {
    commit({ ...getOrbMenuConfig(), enabled });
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

/**
 * 上下挪动一格。
 * 固定三项也参与排版（用户可以把「主桌面」挪到第二格），只是不能删除——
 * 所以这里对整个列表做交换，不再把固定项钉死在前三格。
 */
export function moveOrbItem(itemId: string, direction: -1 | 1): void {
    const current = getOrbMenuConfig();
    const index = current.items.findIndex(item => item.id === itemId);
    if (index < 0) return;
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= current.items.length) return;
    const reordered = [...current.items];
    [reordered[index], reordered[nextIndex]] = [reordered[nextIndex], reordered[index]];
    commit({ ...current, items: normalizeOrbItems(reordered) });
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
        top: clampOrbTop(position.top, parentHeight),
    };
}

/** 纵向夹在可视范围内（上下各留 12px，避免顶到状态栏或 dock 栏） */
export function clampOrbTop(top: number, parentHeight: number): number {
    const margin = 12;
    return Math.min(Math.max(top, margin), Math.max(margin, parentHeight - ORB_BUTTON_SIZE - margin));
}

/**
 * 当前是否停在左/右边缘。
 * 0 = 没贴边，-1 = 贴左边，1 = 贴右边。
 * 用来驱动「收起态」：小球、半透明，和原版提示词球贴边时一致。
 */
export function orbDockedSide(position: OrbPosition | null, parentWidth: number): -1 | 0 | 1 {
    if (!position || parentWidth <= 0) return 0;
    if (position.left <= 1) return -1;
    if (position.left >= parentWidth - ORB_BUTTON_SIZE - 1) return 1;
    return 0;
}

export function orbDockSide(position: OrbPosition | null, parentWidth: number): "left" | "right" {
    if (!position) return "right";
    return position.left + ORB_BUTTON_SIZE / 2 < parentWidth / 2 ? "left" : "right";
}

// ── 最近打开 ──
//
// 九宫格上方那条独立横滑卡片读的是这里的数据。只记内置 APP（IconId），
// 自定义 APP 的图标 id 是另一套命名、也不一定还装着，跳过更安全。
// 记录入口在 desktop-shell：监听 activeApp 变化，桌面图标 / 悬浮球 / 外部跳转
// 全都覆盖到，不用去改 openApp。

const RECENT_APPS_KEY = "orb_recent_apps_v1";
registerKvMigration(RECENT_APPS_KEY);

/** 最多保存几个最近打开 */
export const ORB_RECENT_MAX = 6;
/** 横滑一行显示几个（6 个正好分两页） */
export const ORB_RECENT_PER_PAGE = 3;

let _recent: IconId[] | null = null;
const _recentListeners = new Set<() => void>();

function loadRecentApps(): IconId[] {
    const raw = safeGet(RECENT_APPS_KEY);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const result: IconId[] = [];
        for (const entry of parsed) {
            if (typeof entry !== "string") continue;
            if (!(entry in ICONS)) continue;
            if (result.includes(entry as IconId)) continue;
            result.push(entry as IconId);
            if (result.length >= ORB_RECENT_MAX) break;
        }
        return result;
    } catch {
        return [];
    }
}

/** 服务端渲染时的稳定空数组：useSyncExternalStore 要求快照引用不变 */
const EMPTY_RECENT: IconId[] = [];

export function getRecentApps(): IconId[] {
    if (!_recent) _recent = loadRecentApps();
    return _recent;
}

export function getRecentAppsServerSnapshot(): IconId[] {
    return EMPTY_RECENT;
}

export function subscribeRecentApps(fn: () => void): () => void {
    _recentListeners.add(fn);
    return () => {
        _recentListeners.delete(fn);
    };
}

if (typeof window !== "undefined" && !isKvHydrated()) {
    void hydrateKvDb().then(() => {
        _recent = null;
        _recentListeners.forEach(fn => fn());
    }).catch(() => undefined);
}

/** 记一笔「打开过某 APP」。已经在最前面就不重复写，避免无谓的重渲染 */
export function recordRecentApp(iconId: IconId): void {
    const current = getRecentApps();
    if (current[0] === iconId) return;
    const next = [iconId, ...current.filter(id => id !== iconId)].slice(0, ORB_RECENT_MAX);
    _recent = next;
    safeSet(RECENT_APPS_KEY, JSON.stringify(next));
    _recentListeners.forEach(fn => fn());
}
