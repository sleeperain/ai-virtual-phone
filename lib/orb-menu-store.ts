// lib/orb-menu-store.ts
// 「九宫格悬浮球」的配置存储。
//
// 设计要点：
//   - 3×3 共 9 格，只放功能位（提示词 / 快捷操作 / 主桌面 / API 设置 / 记忆库 /
//     数据管理 / 云服务 / 工具箱 / 全局 CSS / 搜索音乐 / 悬浮球设置），每种最多一个。
//     功能位一共 11 个、格子只有 9 个，所以默认只挑九个，其余进「添加功能」里选。
//     APP 不再占宫格——
//     宫格上方那一行「最近打开」就是给 APP 的入口，横滑三页共 9 个；
//   - 两种位置都可以自由增删、上下调序。早期版本把六个功能位锁成「不可删」，
//     现在放开了——删掉「主桌面」之后宫格里就没有回桌面的入口了，设置页会给提示；
//   - 宫格上方那一行「最近打开」独立保存最近 9 个打开过的 APP，横滑三页。
//
// 配置走 kv（IndexedDB），位置同样走 kv；两者都做了 SSR / 读失败兜底。

import { hydrateKvDb, isKvHydrated, kvGet, kvSet, registerKvMigration } from "@/lib/kv-db";
import { ICONS, type IconId } from "@/lib/desktop-config";
import { isCustomAppIconId } from "@/lib/custom-app-types";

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
 * 九宫格能放几格 = 3×3。
 * 功能位和 APP 位共用这 9 个格子（早期版本是「6 个功能位固定 + 3 个 APP 位」，
 * 现在统一成一个可增删的清单，上限仍是 9）。
 */
export const ORB_MAX_TOTAL = 9;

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
    | "data-export"
    | "orb-settings"
    | "cloud-services"
    | "toolbox"
    | "theme-css"
    | "music-search";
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
    /** 顺序即宫格里的排布顺序（功能位与 APP 位混排） */
    items: OrbMenuItem[];
};

export type OrbPosition = { left: number; top: number };

/**
 * 可以加进九宫格的功能位，顺序即「添加功能」面板里列出的顺序。
 * 每种功能位在宫格里最多一个；它们和 APP 位一样可以删、可以挪。
 */
export const ORB_FUNCTION_ITEMS: readonly OrbMenuItem[] = [
    { id: "orb-fixed-prompt", kind: "prompt-viewer" },
    { id: "orb-fixed-quick", kind: "quick-action" },
    { id: "orb-fixed-home", kind: "home" },
    { id: "orb-fixed-api", kind: "api-settings" },
    { id: "orb-fixed-memory", kind: "memory" },
    { id: "orb-fixed-export", kind: "data-export" },
    { id: "orb-fixed-cloud", kind: "cloud-services" },
    { id: "orb-fixed-toolbox", kind: "toolbox" },
    { id: "orb-fixed-orb-settings", kind: "orb-settings" },
    // 全局 CSS / 搜索音乐是次要入口，默认不放（宫格只有 9 格），见 DEFAULT_FUNCTION_KINDS
    { id: "orb-fixed-theme-css", kind: "theme-css" },
    { id: "orb-fixed-music-search", kind: "music-search" },
];

/**
 * 首次启用时的排布：正好 9 个功能位铺满 3×3。
 * 功能位现在一共 11 个（>9 格），默认挑最常用的九个；工具箱、全局 CSS 需要时
 * 在「添加功能」里一勾就有。
 */
const DEFAULT_FUNCTION_KINDS: readonly OrbFixedKind[] = [
    "prompt-viewer",
    "quick-action",
    "home",
    "api-settings",
    "memory",
    "data-export",
    "cloud-services",
    "music-search",
    "orb-settings",
];

const DEFAULT_ITEMS: readonly OrbMenuItem[] = DEFAULT_FUNCTION_KINDS
    .map(kind => ORB_FUNCTION_ITEMS.find(item => item.kind === kind))
    .filter((item): item is OrbMenuItem => Boolean(item));

/** 是不是功能位（提示词 / 悬浮球设置…）。只用于区分文案与分组，不再决定能否删除 */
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
            // 落到「设置 → 数据管理」，那一页本来就是导入导出的合一入口
            return "数据管理";
        case "cloud-services":
            return "云服务";
        case "toolbox":
            return "工具箱";
        case "theme-css":
            return "全局 CSS";
        case "music-search":
            return "搜索音乐";
        case "orb-settings":
            return "悬浮球设置";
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
 *   - 保留用户排出来的顺序；
 *   - 功能位每种只能出现一次（删掉再加回来，也只会有一个）；
 *   - 总格数不超过 ORB_MAX_TOTAL（9 格）；
 *   - 丢弃 kind === "app" 的旧条目：宫格不再放 APP，老配置里的 APP 位在
 *     读取时直接清掉，APP 统一走上方「最近打开」那一行。
 *
 * 注意：不给缺失的功能位做「自动补齐」。功能位允许被删掉，
 * 补齐会把用户刚删掉的那一格又塞回来。
 */
export function normalizeOrbItems(raw: unknown): OrbMenuItem[] {
    const result: OrbMenuItem[] = [];
    const seenKinds = new Set<OrbFixedKind>();

    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (result.length >= ORB_MAX_TOTAL) break;
            if (!entry || typeof entry !== "object") continue;
            const candidate = entry as Partial<OrbMenuItem>;
            // 旧版本存过 APP 位，这里不再接受
            if (candidate.kind === "app") continue;
            const fn = ORB_FUNCTION_ITEMS.find(item => item.kind === candidate.kind);
            if (!fn || seenKinds.has(fn.kind as OrbFixedKind)) continue;
            seenKinds.add(fn.kind as OrbFixedKind);
            result.push({ ...fn });
        }
    }

    return result;
}

export function defaultOrbMenuConfig(): OrbMenuConfig {
    return {
        enabled: false,
        skinDataUrl: null,
        items: normalizeOrbItems(DEFAULT_ITEMS),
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

/** 加一个功能位（含「悬浮球设置」）。同一功能位已经在宫格里时不重复加 */
export function addOrbFunction(kind: OrbFixedKind): boolean {
    const current = getOrbMenuConfig();
    if (current.items.length >= ORB_MAX_TOTAL) return false;
    if (current.items.some(item => item.kind === kind)) return false;
    const fn = ORB_FUNCTION_ITEMS.find(item => item.kind === kind);
    if (!fn) return false;
    commit({ ...current, items: normalizeOrbItems([...current.items, { ...fn }]) });
    return true;
}

/** 某个功能位现在是否在宫格里 */
export function hasOrbFunction(kind: OrbFixedKind): boolean {
    return getOrbMenuConfig().items.some(item => item.kind === kind);
}

export function removeOrbItem(itemId: string): void {
    const current = getOrbMenuConfig();
    // 功能位和 APP 位都能删（早期版本固定位不给删，现在放开了）
    if (!current.items.some(item => item.id === itemId)) return;
    commit({ ...current, items: current.items.filter(item => item.id !== itemId) });
}

/**
 * 上下挪动一格。
 * 功能位和 APP 位混在同一个列表里，整表做相邻交换——「主桌面」可以被挪到
 * 中间，「悬浮球设置」也能排到第一格，完全按用户的意思走。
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
// 九宫格上方那条独立横滑卡片读的是这里的数据。内置 APP（IconId）和自定义 APP
// （custom_app:<id>）都记：自定义 APP 的图标、名字由组件那边按 id 去查，
// 这里只存 id 字符串——卸载了 APP 之后卡片会自动跳过这条，不用清存储。
//
// 内置 APP 的记录入口在 desktop-shell（监听 activeApp 变化，桌面图标 / 悬浮球 /
// 外部跳转全覆盖）；自定义 APP 在 OrbMenu 里补记一条。

const RECENT_APPS_KEY = "orb_recent_apps_v1";
registerKvMigration(RECENT_APPS_KEY);

/** 最多保存几个最近打开：3 页 × 每页 3 个 */
export const ORB_RECENT_MAX = 9;
/** 横滑一行显示几个（9 个正好分三页） */
export const ORB_RECENT_PER_PAGE = 3;

/** 最近打开里的一条：内置 IconId 或 custom_app:<id> */
export type OrbRecentId = string;

let _recent: OrbRecentId[] | null = null;
const _recentListeners = new Set<() => void>();

/** 只收认得的 id：内置的要在 ICONS 里，自定义的要看前缀（是否还装着由组件判断） */
function isKnownRecentId(value: string): boolean {
    return value in ICONS || isCustomAppIconId(value);
}

function loadRecentApps(): OrbRecentId[] {
    const raw = safeGet(RECENT_APPS_KEY);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const result: OrbRecentId[] = [];
        for (const entry of parsed) {
            if (typeof entry !== "string") continue;
            if (!isKnownRecentId(entry)) continue;
            if (result.includes(entry)) continue;
            result.push(entry);
            if (result.length >= ORB_RECENT_MAX) break;
        }
        return result;
    } catch {
        return [];
    }
}

/** 服务端渲染时的稳定空数组：useSyncExternalStore 要求快照引用不变 */
const EMPTY_RECENT: OrbRecentId[] = [];

export function getRecentApps(): OrbRecentId[] {
    if (!_recent) _recent = loadRecentApps();
    return _recent;
}

export function getRecentAppsServerSnapshot(): OrbRecentId[] {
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

/**
 * 从「最近打开」里清掉若干条记录。
 * 自定义 APP 卸载时调用：存储里的 id 还留着的话，卡片上会剩一个点不动的格子。
 * 返回是否真的改动过（没改动就不触发订阅者重渲染）。
 */
export function forgetRecentApps(appIds: readonly string[]): boolean {
    if (appIds.length === 0) return false;
    const drop = new Set(appIds);
    const current = getRecentApps();
    const next = current.filter(id => !drop.has(id));
    if (next.length === current.length) return false;
    _recent = next;
    safeSet(RECENT_APPS_KEY, JSON.stringify(next));
    _recentListeners.forEach(fn => fn());
    return true;
}

/** 记一笔「打开过某 APP」。已经在最前面就不重复写，避免无谓的重渲染 */
export function recordRecentApp(appId: OrbRecentId): void {
    if (!isKnownRecentId(appId)) return;
    const current = getRecentApps();
    if (current[0] === appId) return;
    const next = [appId, ...current.filter(id => id !== appId)].slice(0, ORB_RECENT_MAX);
    _recent = next;
    safeSet(RECENT_APPS_KEY, JSON.stringify(next));
    _recentListeners.forEach(fn => fn());
}
