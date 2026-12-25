"use client";

// components/orb-menu.tsx
// 九宫格悬浮球：一颗主球，两段点击展开 3×3 的功能宫格。
//
// 三种状态（交互按顺序走）：
//   1. 默认态：贴在屏幕左边或右边、半透明，球有 1/4 藏在屏幕外，只露 3/4；
//   2. 点一下 → 弹出到离屏幕边缘 8px，此时可以拖动（拖动全程跟手）；
//   3. 再点一下 → 展开宫格（宫格展开时主球隐藏）。
//   宫格收起 / 点空白处 / 拖完松手 / 切到别的 APP，都会回到状态 1。
//
// 九宫格布局（顺序由用户在「设置 → 悬浮球设置」里自己排）。
// 默认排布是 8 个功能位 + 第 9 格的「添加」（见 lib/orb-menu-store.ts 的 DEFAULT_FUNCTION_KINDS）：
//   [提示词] [快捷操作] [小卷助手]
//   [云服务] [主桌面]   [API 设置]
//   [用户身份] [数据管理] [添加]
//
// 功能位跳转到哪儿不写在这个文件里：入口表在 lib/app-page-entries.ts，
// 这里只负责查表、把 target 交给 onNavigate（由 desktop-shell 兑现）。
// 唯一例外是「提示词 / 快捷操作」——它俩要贴着主球坐标弹浮层，只有这里知道坐标，
// 所以仍在本地派事件。
// 宫格里只放功能位（合计最多 9 格，都能在设置里增删调序）。
// APP 不占宫格：宫格上方那一行「最近打开」才是 APP 入口，横滑三页共 9 个。
// 内置 APP 和自定义 APP 都会进「最近打开」：自定义 APP 用包里的图标图
// （和九宫格图标同尺寸的 22px 圆角方图），没配图标就按名字生成一个 mdi 字形；
// 卸载后连同记录一起清掉。

import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type CSSProperties,
    type PointerEvent as ReactPointerEvent,
} from "react";
import { Archive, AudioLines, Bot, Braces, CloudUpload, Code2, Download, FileDown, FileText, Fingerprint, Globe, History, Home, KeyRound, LayoutGrid, Link2, MessageCircle, Plus, Puzzle, Search, Settings, SlidersHorizontal, UserCircle, Wrench } from "lucide-react";

import { CustomAppGlyph, IconGlyph } from "@/components/icon-glyph";
import { ICONS, type DesktopIconId, type IconId } from "@/lib/desktop-config";
import { isCustomAppIconId, type InstalledCustomApp } from "@/lib/custom-app-types";
import { CUSTOM_APPS_UPDATED_EVENT, loadInstalledCustomApps } from "@/lib/custom-app-storage";
import { hydrateKvDb, isKvHydrated } from "@/lib/kv-db";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { useMusicControlsOptional } from "@/lib/music-context";
import { getAppPageEntry, type AppPageTarget } from "@/lib/app-page-entries";
import { getLatestUserChat } from "@/lib/recent-chat";
import {
    getQaGeneratingServerSnapshot,
    getQaGeneratingSnapshot,
    subscribeQaGenerating,
} from "@/lib/qa-busy-store";
// 「本地导出」那一格的状态（进度 / 结果）：导出是长任务，状态放模块级，
// 宫格收起再打开、甚至面板卸载重挂都还读得到，见 lib/local-export-store.ts
import {
    getLocalExportServerSnapshot,
    getLocalExportSnapshot,
    startLocalExport,
    subscribeLocalExport,
} from "@/lib/local-export-store";
import {
    getStoryBusyServerSnapshot,
    getStoryBusySnapshot,
    subscribeStoryBusy,
} from "@/lib/story-busy-store";
import {
    ackMemorySummarizeError,
    getMemoryBusyServerSnapshot,
    getMemoryBusySnapshot,
    subscribeMemoryBusy,
} from "@/lib/memory-busy-store";
import {
    ORB_BUTTON_SIZE,
    ORB_EDGE_MARGIN,
    ORB_MAX_TOTAL,
    ORB_OPEN_MASCOT_EVENT,
    ORB_OPEN_PROMPT_VIEWER_EVENT,
    ORB_OPEN_QUICK_ACTION_EVENT,
    ORB_TOGGLE_DESKTOP_LYRICS_EVENT,
    ORB_RECENT_PER_PAGE,
    clampOrbPosition,
    forgetRecentApps,
    getOrbMenuConfig,
    getOrbMenuServerConfig,
    getRecentApps,
    getRecentAppsServerSnapshot,
    loadOrbPosition,
    orbDockSide,
    orbDockedSide,
    orbItemLabel,
    saveOrbPosition,
    subscribeOrbMenu,
    subscribeRecentApps,
    type OrbMenuItem,
    type OrbPosition,
    type OrbRecentId,
} from "@/lib/orb-menu-store";

type OrbMenuProps = {
    /** 当前打开的 APP，用于九宫格里高亮；null = 在桌面上 */
    activeApp: string | null;
    /** 跳到某个 APP（内置 IconId 或自定义 APP 的 custom_app:<id>） */
    onOpenApp: (appId: DesktopIconId) => void;
    /**
     * 跳到一个「App 的某一页」。
     * 宫格里所有功能位统一走这一个回调，具体怎么跳由 desktop-shell 的
     * onNavigate 分发（见 lib/app-page-entries.ts）。
     * 谁也别在这里加第二套跳转参数——加新入口只需要往入口表里加一条。
     */
    onNavigate: (target: AppPageTarget) => void;
};

type DragState = {
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originLeft: number;
    originTop: number;
    /** 拖拽过程中的实时坐标：松手吸附用它，避免读到渲染闭包里的旧值 */
    liveLeft: number;
    liveTop: number;
    moved: boolean;
};

/** 宫格几何（与 styles/orb-menu.css 里的 .orb-menu-grid 保持一致） */
const CELL_SIZE = 60;
const CELL_GAP = 6;
const GRID_PAD = 10;
/** 宫格宽度：3 列 × 60 + 2 个 6px 间隙 + 左右各 10px 内边距 */
const GRID_WIDTH = CELL_SIZE * 3 + CELL_GAP * 2 + GRID_PAD * 2;
/** 最近打开卡片的单格高度与上下内边距（与 .orb-recent-cell / .orb-recent-card 保持一致） */
const RECENT_CELL = 60;
const RECENT_PAD = 8;
/** 拖动判定阈值：手指/鼠标轻微抖动不算拖拽 */
const DRAG_THRESHOLD = 5;
/** 展开时面板与屏幕边缘的间距（主球此时隐藏，不需要再为它让位） */
const PANEL_EDGE_MARGIN = 8;

/**
 * 贴边收起态：球有 1/4 缩到屏幕外，只露 3/4 在屏内。
 * 藏多少是相对球径算的，改球尺寸不用跟着调这个数。
 */
const ORB_TUCK_RATIO = 0.25;
/**
 * 弹出态（点一下之后）：球完整露出，与屏幕边缘留 8px。
 * 与 PANEL_EDGE_MARGIN 取同一个数，球和宫格面板贴的是同一条"安全线"。
 */
const ORB_POP_MARGIN = 8;

export function OrbMenu({
    activeApp,
    onOpenApp,
    onNavigate,
}: OrbMenuProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const recentApps = useSyncExternalStore(subscribeRecentApps, getRecentApps, getRecentAppsServerSnapshot);
    // 「本地导出」这一格的进度与结果（idle / running / done / error）
    const localExport = useSyncExternalStore(subscribeLocalExport, getLocalExportSnapshot, getLocalExportServerSnapshot);
    const [open, setOpen] = useState(false);
    /**
     * 是否已经从「贴边收起态」弹出来了。
     * 交互是两段式：贴边（半透明、只露 3/4）→ 点一下弹出到离边 8px → 再点展开宫格。
     * 宫格收起 / 拖完松手 / 点空白处都回到贴边态。
     */
    const [popped, setPopped] = useState(false);
    // 最近打开那一行横滑到第几页（点指示点用）
    const [recentPage, setRecentPage] = useState(0);
    const recentTrackRef = useRef<HTMLDivElement | null>(null);
    const [position, setPosition] = useState<OrbPosition | null>(null);
    const [viewport, setViewport] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
    const [dragging, setDragging] = useState(false);
    const layerRef = useRef<HTMLDivElement | null>(null);
    const buttonRef = useRef<HTMLButtonElement | null>(null);
    const dragRef = useRef<DragState | null>(null);
    const suppressClickRef = useRef(false);

    const enabled = config.enabled;

    /**
     * 已安装的自定义 APP：「最近打开」要拿它们的名字和图标图。
     * 走 store 的安装更新事件重读，装/卸/换图标之后卡片立刻跟着变。
     */
    const [customApps, setCustomApps] = useState<InstalledCustomApp[]>([]);
    /** 安装列表至少读过一次没有：没读过之前不能拿空列表去清记录，否则会误删 */
    const [customAppsReady, setCustomAppsReady] = useState(false);
    useEffect(() => {
        const refresh = () => {
            setCustomApps(loadInstalledCustomApps());
            setCustomAppsReady(true);
        };
        refresh();
        window.addEventListener(CUSTOM_APPS_UPDATED_EVENT, refresh);
        return () => window.removeEventListener(CUSTOM_APPS_UPDATED_EVENT, refresh);
    }, []);

    const customAppMap = useMemo(() => {
        const map = new Map<string, InstalledCustomApp>();
        for (const app of customApps) map.set(`custom_app:${app.id}`, app);
        return map;
    }, [customApps]);

    /**
     * kv 是否已经从 IndexedDB 水合完。
     * 没水合之前 loadInstalledCustomApps() 是个空数组，这时候去做清理会把
     * 所有自定义 APP 的记录都误删——必须等它落定。
     */
    const [kvReady, setKvReady] = useState(() => isKvHydrated());
    useEffect(() => {
        if (kvReady) return;
        let cancelled = false;
        void hydrateKvDb().then(() => {
            // hydrateKvDb 失败时不会 reject（内部吞掉，只把错误记在 getKvHydrationError），
            // 所以必须自己再看一眼 isKvHydrated()：以前失败也在这里置 true，下面那段
            // 卸载清理就会拿一份空的安装列表，把「最近打开」里所有自定义 APP 记录误删。
            if (!cancelled && isKvHydrated()) setKvReady(true);
        }).catch(() => undefined);
        return () => { cancelled = true; };
    }, [kvReady]);

    /**
     * 卸载清理：自定义 APP 被卸载后，它在「最近打开」里的记录一起删掉。
     * 只删"已经不装了"的那些，内置 APP 不碰；安装列表或 kv 还没就绪时整段跳过。
     */
    useEffect(() => {
        if (!customAppsReady || !kvReady) return;
        const stale = getRecentApps().filter(id => isCustomAppIconId(id) && !customAppMap.has(id));
        if (stale.length > 0) forgetRecentApps(stale);
    }, [customAppsReady, kvReady, customAppMap]);

    /**
     * 取可用范围的宽高。
     * 优先用悬浮层自己的矩形；如果这层还没量出尺寸（首帧 / 被隐藏），退到手机外壳，
     * 再退到视口——拿不到尺寸就没法算贴边位置，球会停在中间不动。
     * 必须定义在下面那些 effect 之前：effect 的依赖数组在渲染期就会读它。
     */
    const measureBounds = useCallback((): { width: number; height: number } => {
        const layerRect = layerRef.current?.getBoundingClientRect();
        if (layerRect && layerRect.width > 1 && layerRect.height > 1) {
            return { width: layerRect.width, height: layerRect.height };
        }
        const shell = layerRef.current?.parentElement;
        const shellRect = shell?.getBoundingClientRect();
        if (shellRect && shellRect.width > 1 && shellRect.height > 1) {
            return { width: shellRect.width, height: shellRect.height };
        }
        if (typeof window === "undefined") return { width: 0, height: 0 };
        return { width: window.innerWidth, height: window.innerHeight };
    }, []);

    // 首次挂载读回上次拖到的位置；坐标是按像素存的，先夹回视口再落地
    useLayoutEffect(() => {
        if (!enabled) return;
        const bounds = measureBounds();
        setViewport(bounds);
        setPosition(clampOrbPosition(loadOrbPosition(), bounds.width, bounds.height));
        // measureBounds 是稳定的 useCallback，不会反复触发
    }, [enabled, measureBounds]);

    // 转屏 / 改窗口尺寸：把球夹回屏内，否则可能正好落在屏幕外摸不到
    useEffect(() => {
        if (!enabled) return;
        const apply = () => {
            const bounds = measureBounds();
            setViewport(bounds);
            setPosition(prev => clampOrbPosition(prev, bounds.width, bounds.height));
        };
        window.addEventListener("resize", apply);
        window.addEventListener("orientationchange", apply);
        return () => {
            window.removeEventListener("resize", apply);
            window.removeEventListener("orientationchange", apply);
        };
    }, [enabled, measureBounds]);

    // 在根元素上挂个标记，样式表据此把原来那两颗常驻小球藏起来（见 styles/orb-menu.css）
    useEffect(() => {
        const root = document.documentElement;
        if (enabled) root.dataset.orbMode = "true";
        else delete root.dataset.orbMode;
        return () => { delete root.dataset.orbMode; };
    }, [enabled]);

    /** 收宫格 + 回贴边收起态：所有"结束操作"的路径都走这里，状态不会留在半截 */
    const closeMenu = useCallback(() => {
        setOpen(false);
        setPopped(false);
    }, []);

    // 点宫格外面收起（只弹出、还没展开宫格时，点空白处也收回去）
    //
    // 必须挂在 window 的「捕获阶段」上：以前挂的是 document 的冒泡阶段，
    // 只要中途任何一层 handler（桌面滑动、聊天区手势…）对 pointerdown 调了
    // stopPropagation，事件根本冒不到 document，宫格就收不起来，而且这种失效
    // 跟界面无关——哪个页面拦了就哪个页面失灵。
    // 捕获阶段是最先拿到事件的一环，谁也拦不住。
    // 判定「在不在自家 UI 里」用 .orb-menu-button / .orb-menu-panel 反查，
    // 不再拿 layerRef 当边界：.orb-menu-layer 是 inset:0 铺满整屏的透明层，
    // 用它 contains 当「点在自己人身上」的判据本身就是个隐患。
    useEffect(() => {
        if (!open && !popped) return;
        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest(".orb-menu-button, .orb-menu-panel")) return;
            closeMenu();
        };
        window.addEventListener("pointerdown", handlePointerDown, true);
        return () => window.removeEventListener("pointerdown", handlePointerDown, true);
    }, [open, popped, closeMenu]);

    // 切到别的 APP 时把宫格收起来：跳转完还留着一片浮层挡视线
    useEffect(() => {
        setOpen(false);
        setPopped(false);
    }, [activeApp]);

    /**
     * 宫格一收起就回到"贴边半透明"的默认态。
     * 收起有好几条路径（点了格子里某项、点空白、切了 APP），在这里统一收口，
     * 免得有的路径退出后球还停在弹出的位置。
     */
    useEffect(() => {
        if (open) return;
        setPopped(false);
    }, [open]);

    /**
     * 拖拽全程挂在 window 上，而不是依赖按钮的 pointer capture。
     * 部分 WebView / 内嵌浏览器对 setPointerCapture 支持不稳，手指移出按钮后
     * 收不到 pointermove，表现就是「拖动没反应、松手也不贴边」。
     */
    useEffect(() => {
        const handleMove = (event: PointerEvent) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            const deltaX = event.clientX - drag.startClientX;
            const deltaY = event.clientY - drag.startClientY;
            if (!drag.moved) {
                if (Math.abs(deltaX) > DRAG_THRESHOLD || Math.abs(deltaY) > DRAG_THRESHOLD) {
                    drag.moved = true;
                    setDragging(true);
                    setOpen(false);
                } else {
                    return;
                }
            }
            const bounds = measureBounds();
            const maxLeft = Math.max(0, bounds.width - ORB_BUTTON_SIZE);
            const maxTop = Math.max(0, bounds.height - ORB_BUTTON_SIZE);
            drag.liveLeft = Math.min(Math.max(0, drag.originLeft + deltaX), maxLeft);
            drag.liveTop = Math.min(Math.max(0, drag.originTop + deltaY), maxTop);
            setPosition({ left: drag.liveLeft, top: drag.liveTop });
        };

        const handleUp = (event: PointerEvent) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            dragRef.current = null;
            setDragging(false);
            if (!drag.moved) return;
            // 拖过了就别再触发 click，否则松手会顺手把宫格打开
            suppressClickRef.current = true;
            const bounds = measureBounds();
            const snapped = clampOrbPosition(
                { left: drag.liveLeft, top: drag.liveTop },
                bounds.width,
                bounds.height,
            );
            setPosition(snapped);
            saveOrbPosition(snapped);
            // 拖完松手回到默认态：半透明、贴边、只露 3/4
            setPopped(false);
        };

        window.addEventListener("pointermove", handleMove, { passive: true });
        window.addEventListener("pointerup", handleUp);
        window.addEventListener("pointercancel", handleUp);
        return () => {
            window.removeEventListener("pointermove", handleMove);
            window.removeEventListener("pointerup", handleUp);
            window.removeEventListener("pointercancel", handleUp);
        };
    }, [measureBounds]);

    // ── 主球几何 ──
    // position 只存"贴边锚点"（停在哪条边 + 纵向位置）；屏幕上实际画在哪由状态决定。
    // 藏一截 / 弹出都换算成 left 偏移，不叠 transform：拖动时跟手更准，
    // 也不会和缩放、过渡互相打架。
    const layerWidth = viewport.width;
    const layerHeight = viewport.height;
    const side = orbDockSide(position, layerWidth || 1);
    const dockedSide = orbDockedSide(position, layerWidth);
    /** 默认态：半透明、贴边、只露 3/4 */
    const tucked = !open && !popped && !dragging && dockedSide !== 0;
    /** 贴边时藏到屏幕外的那一截（球的 1/4） */
    const tuckShift = ORB_BUTTON_SIZE * ORB_TUCK_RATIO;
    /** 默认态 left：左边缘时为负、右边缘时超出可用宽度——多出来的部分由手机外壳裁掉 */
    const tuckedLeft = side === "left"
        ? -tuckShift
        : Math.max(0, layerWidth - ORB_BUTTON_SIZE + tuckShift);
    /** 弹出态 left：与屏幕边缘留 ORB_POP_MARGIN（和宫格面板同一条安全线） */
    const poppedLeft = side === "left"
        ? ORB_POP_MARGIN
        : Math.max(ORB_POP_MARGIN, layerWidth - ORB_BUTTON_SIZE - ORB_POP_MARGIN);
    const hasGeometry = Boolean(position) && layerWidth > 1;
    /**
     * 球这一刻实际画在哪：
     *   拖动中 → 跟手实时坐标；
     *   默认态 → 贴边藏一截；
     *   弹出 / 展开 → 离边 8px（展开时球隐藏，这一步只是为了收起瞬间不闪）。
     */
    const visualLeft: number | null = !hasGeometry || !position
        ? null
        : dragging
            ? position.left
            : tucked
                ? tuckedLeft
                // 只有贴着边（dockedSide !== 0）才谈得上"弹出"；停在中间时用原坐标
                : (popped || open) && dockedSide !== 0
                    ? poppedLeft
                    : position.left;

    function handlePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
        event.stopPropagation();
        const bounds = measureBounds();
        const current = position ?? clampOrbPosition(null, bounds.width, bounds.height);
        // 起点按"眼睛里看到的那个位置"算：默认态球有一截在屏幕外、弹出态球离边 8px，
        // 用存着的贴边锚点当起点的话，手指一按住球会先跳一下才开始跟手。
        const startLeft = visualLeft ?? current.left;
        dragRef.current = {
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            originLeft: startLeft,
            originTop: current.top,
            liveLeft: startLeft,
            liveTop: current.top,
            moved: false,
        };
    }

    /**
     * 两段式点击：贴边（半透明、只露 3/4）→ 弹出到离边 8px → 展开宫格。
     * 宫格已展开时再点球就收起（球在展开态是隐藏的，这条只是兜底）。
     */
    function handleButtonClick() {
        if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
        }
        if (open) {
            closeMenu();
            return;
        }
        if (!popped) {
            setPopped(true);
            return;
        }
        setOpen(true);
    }

    const items = config.items;
    // 3×3 一共 9 格，只放功能位；没满就留一个「+」出来
    const canAdd = items.length < ORB_MAX_TOTAL;

    /**
     * 主球要不要挂进度环。
     * 只有「本地导出」在跑的时候才有意义：宫格展开时球本身是隐藏的，
     * 这一圈是给「收起宫格、继续干别的」那段时间看的，所以不依赖 open。
     * 没配这一格时导出不会启动，这里也就恒为 false。
     */
    const orbExportRunning = localExport.status === "running" && items.some(item => item.kind === "local-export");

    /**
     * 「最近交流」是个动态目标，宫格里需要标出具体是谁（灰字副标题）。
     * 只在宫格开着、且真的配了这一格时才算——别为了它每次渲染都去扫聊天记录。
     * 每次展开重新算一遍：刚聊完切回来点一下，名字就是最新的。
     */
    /**
     * 工坊是不是正在输出。
     * 快照是布尔值，只有 true/false 翻转才会重渲染——不会跟着流式输出的每个字重画。
     */
    const qaGenerating = useSyncExternalStore(
        subscribeQaGenerating,
        getQaGeneratingSnapshot,
        getQaGeneratingServerSnapshot,
    );

    /**
     * 剧情在不在写：「正在书写 / 已完成 / 出错了」。
     * 快照只在开始、结束、报错这几个节点换对象，不会跟着流式输出重画。
     * 剧情页切走后生成继续在后台跑，所以这里读的是模块级 store
     * （lib/story-busy-store.ts），不是剧情页自己的 state。
     */
    const storyStatus = useSyncExternalStore(
        subscribeStoryBusy,
        getStoryBusySnapshot,
        getStoryBusyServerSnapshot,
    ).app;

    /**
     * 记忆库那一格的提示字：「出错了」/「正在总结」。
     * 自动总结在聊天引擎里后台跑，失败时用户可能正停在桌面上，
     * 记忆库页根本没挂载、也没人告诉他——所以把结果挂到这一格上：
     * 出错就换成红字「出错了」，正在总结时给一句灰字，点进去都能看明细。
     * 快照只在状态翻转时换对象，不跟着每个字重画。
     */
    const memoryStatus = useSyncExternalStore(
        subscribeMemoryBusy,
        getMemoryBusySnapshot,
        getMemoryBusyServerSnapshot,
    );

    /**
     * 音乐是不是正在放。
     * useMusicControlsOptional 给的是「除了 currentTime 之外」的那份 state，
     * 进度条每秒变一次也不会把悬浮球带着重画；只有换歌 / 播放暂停才重渲染。
     * 悬浮球如果在 MusicProvider 之外渲染，这里是 null，按"没在放"处理。
     */
    const musicControls = useMusicControlsOptional();
    const musicPlaying = Boolean(musicControls?.isPlaying && musicControls?.currentTrack);
    const musicCoverUrl = musicPlaying ? musicControls?.currentTrack?.coverUrl ?? null : null;

    const hasRecentChat = items.some(item => item.kind === "recent-chat");
    const [latestChatName, setLatestChatName] = useState<string | null>(null);
    useEffect(() => {
        if (!hasRecentChat || !open) return;
        let cancelled = false;
        const refresh = () => {
            if (cancelled) return;
            const name = getLatestUserChat()?.name;
            setLatestChatName(name && name.trim() ? name : null);
        };
        refresh();
        // 两处异步水合都要等，缺一个名字就算不出来：
        //   1) 聊天记录在 IndexedDB，水合前 loadChatSessions() 返回空数组 → 误判成「没聊过」；
        //   2) 角色库在 kv（IndexedDB）里，水合前 loadCharacters() 返回空数组 → 只剩「聊天」兜底。
        void hydrateChatStorage().then(refresh).catch(() => undefined);
        // 会话有新消息 / 微信桥接写库后都会派这两个事件，副标题跟着变
        window.addEventListener("chat-messages-updated", refresh);
        window.addEventListener("weixin-messages-updated", refresh);
        return () => {
            cancelled = true;
            window.removeEventListener("chat-messages-updated", refresh);
            window.removeEventListener("weixin-messages-updated", refresh);
        };
        // kvReady 由上面那段 hydrateKvDb 维护：它一变成 true，这里会重算一次，角色名就出来了
    }, [hasRecentChat, open, kvReady]);

    // 最近打开按页切分：一行显示 ORB_RECENT_PER_PAGE 个，横滑翻页。
    // 自定义 APP 卸载之后它的 id 还留在存储里，这里按「是否还装着」过滤掉，
    // 免得卡片上出现一个点不动的空格子。
    const recentPages = useMemo(() => {
        const visible: OrbRecentId[] = recentApps.filter(id =>
            isCustomAppIconId(id) ? customAppMap.has(id) : id in ICONS,
        );
        const pages: OrbRecentId[][] = [];
        for (let i = 0; i < visible.length; i += ORB_RECENT_PER_PAGE) {
            pages.push(visible.slice(i, i + ORB_RECENT_PER_PAGE));
        }
        return pages;
    }, [recentApps, customAppMap]);

    // 最近打开变少后当前页可能越界，夹回去
    useEffect(() => {
        if (recentPage > 0 && recentPage >= recentPages.length) {
            setRecentPage(0);
            recentTrackRef.current?.scrollTo({ left: 0, behavior: "smooth" });
        }
    }, [recentPage, recentPages.length]);

    // 宫格收起时把「最近打开」的页码归零。
    // 面板是 open ? 渲染 : null，收起就整个卸载，再打开时横滑轨道是全新 DOM，
    // scrollLeft 天然回到 0（第一页）；但 recentPage 这个 state 还留着上次翻到的
    // 页码——于是就出现「卡片停在第一页、底下指示点却亮在第二/第三页」。
    // 轨道反正每次都是从头开始，页码也跟着归零，两边才对得上。
    useEffect(() => {
        if (open) return;
        setRecentPage(0);
    }, [open]);

    // 面板位置：最近打开卡片 + 指示点 + 九宫格整体作为一个面板定位。
    // 球靠左就往右弹，靠右就往左弹（永远朝屏幕中间展开）。
    const gridRows = Math.max(3, Math.ceil((items.length + (canAdd ? 1 : 0)) / 3));
    const gridHeight = gridRows * CELL_SIZE + (gridRows - 1) * CELL_GAP + GRID_PAD * 2;
    // 最近打开卡片 = 单格高度 + 上下 padding(8*2)；指示点在卡片内部，多占 6px + 4px 间距。
    // 卡片与九宫格之间是面板的 8px gap。
    const hasRecent = recentPages.length > 0;
    const recentCardHeight = hasRecent
        ? RECENT_CELL + RECENT_PAD * 2 + (recentPages.length > 1 ? 6 + 4 : 0)
        : 0;
    const panelHeight = gridHeight + (hasRecent ? recentCardHeight + 8 : 0);
    // 还没量到尺寸时不摆位，交给 CSS 的兜底角落，避免算出负坐标飞到屏幕外。
    // 展开时主球是隐藏的，面板不需要再给它让出位置：直接贴到球所在的那一侧屏幕边，
    // 只留 PANEL_EDGE_MARGIN 的小边距。之前按「球左坐标 - 宫格宽 - 10px」算，
    // 面板右边缘会停在离屏幕边 50 多像素的地方，看着离边缘很远。
    const panelStyle: CSSProperties = (position && layerWidth > 1)
        ? {
            left: side === "left"
                ? PANEL_EDGE_MARGIN
                : Math.max(PANEL_EDGE_MARGIN, layerWidth - GRID_WIDTH - PANEL_EDGE_MARGIN),
            top: Math.min(
                Math.max(PANEL_EDGE_MARGIN, position.top + ORB_BUTTON_SIZE / 2 - panelHeight / 2),
                Math.max(PANEL_EDGE_MARGIN, layerHeight - panelHeight - PANEL_EDGE_MARGIN),
            ),
        }
        : { right: ORB_EDGE_MARGIN, bottom: 120 };

    // 主球复用了原版 .prompt-viewer-float-button，那个类自带 right/bottom 定位，
    // 这里必须显式写成 auto，否则和 left/top 同时生效会把球拉变形。
    const buttonStyle: CSSProperties = position
        ? {
            left: visualLeft ?? position.left,
            top: position.top,
            right: "auto",
            bottom: "auto",
        }
        : { right: ORB_EDGE_MARGIN, bottom: 120, left: "auto", top: "auto" };

    /**
     * 点宫格里的一格。
     * 跳转到哪儿不再写在这里——查入口表拿到 target，统一交给 onNavigate。
     * 只有「提示词 / 快捷操作 / 小卷助手 / 桌面歌词」例外：它们不是 App 跳转，
     * 而是浮层或开关，各自靠一个 window 事件认领（前两个还要用主球坐标贴边弹出）。
     */
    const handleItemClick = useCallback((item: OrbMenuItem) => {
        if (item.kind === "app") {
            if (!item.appId) return;
            setOpen(false);
            onOpenApp(item.appId);
            return;
        }
        // 点进记忆库 = 用户已经看到那格的红字了：把「出错了」收掉。
        // 不点进去就一直是红的，提醒一直挂着（这是刻意的，别改成自动超时消失）。
        if (item.kind === "memory") ackMemorySummarizeError();
        // 「本地导出」既不是跳转也不是浮层：就地跑一次完整备份（等同「设置 → 数据管理 →
        // 导出备份」的全选导出）。这里刻意不收起宫格——用户要看着图标外面那圈进度走完。
        // 移动端上一份还没存成文件时，这一下是「保存」，分辨逻辑在 store 里。
        if (item.kind === "local-export") {
            startLocalExport();
            return;
        }
        const entry = getAppPageEntry(item.kind);
        if (!entry) return;
        setOpen(false);
        const target = entry.target;
        if (target.type === "panel") {
            // 「桌面歌词」是开关而不是面板：发事件让歌词浮窗自己开/关。
            // 状态归 MusicProvider 管（floatDismissed），这里不碰音乐上下文。
            if (target.panel === "desktop-lyrics") {
                window.dispatchEvent(new CustomEvent(ORB_TOGGLE_DESKTOP_LYRICS_EVENT));
                return;
            }
            // 「小卷助手」也不吃坐标：小卷的位置由它自己的浮动逻辑决定。
            // 只叫它现身，不替它开面板——面板开不开留给用户点小卷自己决定。
            if (target.panel === "mascot") {
                window.dispatchEvent(new CustomEvent(ORB_OPEN_MASCOT_EVENT));
                return;
            }
            // 面板本体在 DebugPromptPanel / QuickActionFloat 里，发事件让它自己展开；
            // 带上主球坐标，面板就能贴着这颗球弹出来，和原来贴着小球弹的手感一致
            const eventName = target.panel === "prompt-viewer"
                ? ORB_OPEN_PROMPT_VIEWER_EVENT
                : ORB_OPEN_QUICK_ACTION_EVENT;
            window.dispatchEvent(new CustomEvent(eventName, {
                detail: position ? { ...position } : undefined,
            }));
            return;
        }
        onNavigate(target);
    }, [onNavigate, onOpenApp, position]);

    if (!enabled) return null;

    const currentIconId = activeApp || null;

    return (
        <div className="orb-menu-layer" ref={layerRef}>
            {/* 宫格展开时铺一层透明挡板：点空白处收起的落点。
                必须排在主球和面板前面（DOM 顺序即层级），这样面板和球在最上层，
                点它们不会被挡板截走；挡板自己接住其余一切空白处的 pointerdown。 */}
            {open ? (
                <div
                    className="orb-menu-backdrop"
                    aria-hidden
                    onPointerDown={(event) => {
                        event.stopPropagation();
                        closeMenu();
                    }}
                />
            ) : null}
            <button
                ref={buttonRef}
                type="button"
                // 复用原版提示词/快捷操作悬浮球的 UI 基类（毛玻璃、圆球、过渡都现成），
                // 再用 orb-menu-button 覆盖尺寸与配色（见 styles/orb-menu.css 末尾的覆盖段）
                className="prompt-viewer-float-button orb-menu-button"
                aria-label={open ? "收起功能宫格" : popped ? "打开功能宫格" : "贴边悬浮球"}
                aria-expanded={open}
                data-open={open ? "1" : undefined}
                data-dragging={dragging ? "1" : undefined}
                data-tucked={tucked ? "1" : undefined}
                style={buttonStyle}
                onPointerDown={handlePointerDown}
                onClick={handleButtonClick}
            >
                <OrbDefaultGlyph />
                {/* 「本地导出」进行中：球外面绕一圈进度环。
                    宫格展开时球是隐藏的（此时宫格里那格自己有环和百分比），
                    所以这一圈真正的作用是——收起宫格、该干嘛干嘛的时候，
                    球上还看得见备份跑到哪儿了。 */}
                {orbExportRunning ? <OrbProgressRing percent={localExport.percent} /> : null}
            </button>

            {open ? (
                <div className="orb-menu-panel" style={panelStyle}>
                    {/* 最近打开：独立一张横滑卡片，和下面的九宫格不同底。
                        页码指示点放在卡片内部底部，不另占一块面板空间。 */}
                    {recentPages.length > 0 ? (
                        <div className="orb-recent-card">
                            <div
                                className="orb-recent-track"
                                ref={recentTrackRef}
                                onScroll={event => {
                                    const el = event.currentTarget;
                                    const page = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
                                    if (page !== recentPage) setRecentPage(page);
                                }}
                            >
                                {recentPages.map((page, pageIndex) => (
                                    <div className="orb-recent-page" key={`recent-page-${pageIndex}`}>
                                        {page.map(appId => {
                                            const custom = customAppMap.get(appId);
                                            // 状态字顶替 APP 原名：
                                            //   工坊在输出 / 音乐在播 → 灰字；
                                            //   剧情 → 正在书写（灰）/ 已完成（绿）/ 出错了（红）。
                                            // tone 只影响文字颜色，见 styles/orb-menu.css 的 [data-tone]。
                                            const busy: { label: string; tone: "busy" | "writing" | "done" | "error" } | null =
                                                appId === "qa" && qaGenerating
                                                    ? { label: "正在工作中", tone: "busy" }
                                                    : appId === "music" && musicPlaying
                                                        ? { label: "正在播放", tone: "busy" }
                                                        : appId === "story" && storyStatus !== "idle"
                                                            ? {
                                                                label: storyStatus === "writing" ? "正在书写" : storyStatus === "done" ? "已完成" : "出错了",
                                                                tone: storyStatus,
                                                            }
                                                            : null;
                                            const busyLabel = busy?.label ?? null;
                                            const showCover = appId === "music" && musicPlaying && Boolean(musicCoverUrl);
                                            return (
                                                <button
                                                    key={appId}
                                                    type="button"
                                                    className="orb-recent-cell"
                                                    onClick={() => {
                                                        setOpen(false);
                                                        onOpenApp(appId as DesktopIconId);
                                                    }}
                                                >
                                                    {/* 槽位直接用九宫格那套 .orb-menu-cell-glyph：
                                                        尺寸、svg 大小、白色填充都由它统一给，
                                                        上面这一行和下面的宫格就不会一大一小 */}
                                                    <span className="orb-menu-cell-glyph orb-recent-cell-glyph">
                                                        {showCover ? (
                                                            // 播放中的圆形封面：和圆角方图同一个槽位尺寸，
                                                            // 只是圆角拉成 50%
                                                            <img
                                                                className="orb-recent-cell-img orb-recent-cell-cover"
                                                                src={musicCoverUrl ?? ""}
                                                                alt=""
                                                                draggable={false}
                                                            />
                                                        ) : custom ? (
                                                            // 自定义 APP：用包里的图标图；没有图标就退回按名字生成的字形
                                                            custom.iconDataUrl ? (
                                                                <img
                                                                    className="orb-recent-cell-img"
                                                                    src={custom.iconDataUrl}
                                                                    alt=""
                                                                    draggable={false}
                                                                />
                                                            ) : (
                                                                <CustomAppGlyph seed={custom.name} />
                                                            )
                                                        ) : (
                                                            <IconGlyph id={appId as IconId} />
                                                        )}
                                                    </span>
                                                    <span
                                                        className="orb-recent-cell-label"
                                                        data-busy={busyLabel ? "1" : undefined}
                                                        data-tone={busy?.tone}
                                                    >
                                                        {busyLabel ?? (custom ? custom.name : ICONS[appId as IconId]?.label || appId)}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                ))}
                            </div>
                            {recentPages.length > 1 ? (
                                <div className="orb-recent-dots" aria-hidden>
                                    {recentPages.map((_, pageIndex) => (
                                        <span
                                            key={`recent-dot-${pageIndex}`}
                                            className="orb-recent-dot"
                                            data-active={pageIndex === recentPage ? "1" : undefined}
                                        />
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                <div className="orb-menu-grid" role="menu" aria-label="功能宫格">
                    {items.map(item => {
                        const isCurrent = item.kind === "app" && item.appId && item.appId === currentIconId;
                        // 「最近交流」多一行灰字：标出这一格现在会跳到谁
                        const recentSub = item.kind === "recent-chat"
                            ? latestChatName ?? "暂无记录"
                            : null;
                        /**
                         * 记忆库这一格的状态字：
                         *   总结失败 → 「出错了」（红色，字本身也换成这个）；
                         *   正在总结 → 底下补一行灰字「正在总结」。
                         * 出错优先：失败会一直挂着，直到用户点进记忆库看过一次。
                         */
                        const memoryError = item.kind === "memory" && memoryStatus.state === "error";
                        const memoryRunning = item.kind === "memory" && memoryStatus.state === "running";
                        /**
                         * 「本地导出」这一格的三态：
                         *   running → 图标外面绕一圈顺时针进度环（只围图标，不围下面的文字）；
                         *   done    → 文字换成绿色的「导出成功」，字号不变；
                         *   pending（移动端文件已生成但还没存）→ 底下补一行「点一下保存」。
                         * 状态来自 lib/local-export-store.ts：导出是长任务，宫格收起再打开、
                         * 面板重挂都还读得到，不会白跑一遍也看不到进度。
                         */
                        const isLocalExport = item.kind === "local-export";
                        const exportRunning = isLocalExport && localExport.status === "running";
                        const exportDone = isLocalExport && localExport.status === "done";
                        const exportError = isLocalExport && localExport.status === "error";
                        const exportSub = exportError
                            ? "导出失败"
                            : isLocalExport && localExport.pending
                                ? "点击保存"
                                : null;
                        const subLabel = recentSub ?? exportSub ?? (memoryRunning ? "正在总结" : null);
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="menuitem"
                                className="orb-menu-cell"
                                data-current={isCurrent ? "1" : undefined}
                                data-has-sub={subLabel || memoryError ? "1" : undefined}
                                data-error={memoryError ? "1" : undefined}
                                title={
                                    memoryError
                                        ? (memoryStatus.error || "记忆总结失败，点进去看看")
                                        : isLocalExport && localExport.message
                                            ? localExport.message
                                            : undefined
                                }
                                onClick={() => handleItemClick(item)}
                            >
                                {/* 图标槽外面再包一层：进度环要以图标为圆心转，
                                    且不能把下面那行文字也圈进去（文字在 flex 流里，环是绝对定位） */}
                                <span className="orb-menu-cell-glyph-wrap">
                                    <span className="orb-menu-cell-glyph">
                                        {/* 导出中：SVG 图标让位给百分比数字。
                                            环围着图标转，中间空着反而更清楚——
                                            而且"环 + 数字"这一眼就看得出是进度，不用猜。 */}
                                        {exportRunning
                                            ? <span className="orb-menu-cell-export-percent">{localExport.percent}%</span>
                                            : <OrbItemGlyph item={item} />}
                                    </span>
                                    {exportRunning ? <LocalExportRing percent={localExport.percent} /> : null}
                                </span>
                                {/* 失败时这一格的主文字直接换成「出错了」（红字），
                                    否则还是「记忆库」三个字，用户根本不知道出事了；
                                    本地导出成功后同样换字，但用绿字（data-tone="done"），字号不变 */}
                                <span
                                    className="orb-menu-cell-label"
                                    data-tone={memoryError ? "error" : exportDone ? "done" : undefined}
                                >
                                    {memoryError ? "出错了" : exportDone ? "导出成功" : orbItemLabel(item)}
                                </span>
                                {subLabel ? <span className="orb-menu-cell-sub">{subLabel}</span> : null}
                            </button>
                        );
                    })}
                    {canAdd ? (
                        <button
                            type="button"
                            className="orb-menu-cell"
                            data-add="1"
                            aria-label="添加功能"
                            onClick={() => {
                                setOpen(false);
                                // 直接落到「添加功能」那一步，不用再自己翻设置页
                                onNavigate({ type: "settings", page: "orbMenu", addPicker: true });
                            }}
                        >
                            <span className="orb-menu-cell-glyph">
                                <Plus size={24} strokeWidth={1.9} />
                            </span>
                            <span className="orb-menu-cell-label">添加</span>
                        </button>
                    ) : null}
                </div>
                </div>
            ) : null}
        </div>
    );
}

/** 主球图标：用 lucide 的标准宫格图标，和系统里的图标口径一致 */
function OrbDefaultGlyph() {
    return <LayoutGrid className="orb-menu-button-icon" size={20} strokeWidth={2} aria-hidden />;
}

/**
 * 「本地导出」进行中：宫格那一格里，图标外面绕一圈顺时针进度环（中间显示百分比）。
 *
 * 尺寸口径：viewBox 40 里画半径 15 的圆，实际显示 34px——22px 的图标槽外面正好留出
 * 一条细环的位置，不会顶到相邻格子，也不会圈住下面那行文字（文字在 flex 流里，
 * 环是绝对定位在图标槽上的，见 styles/orb-menu.css 的 .orb-menu-cell-ring）。
 * 起点从 12 点方向开始（rotate(-90)），strokeDashoffset 随百分比递减 → 顺时针填满。
 */
function LocalExportRing({ percent }: { percent: number }) {
    return <ProgressRing percent={percent} className="orb-menu-cell-ring" viewBoxSize={40} radius={15} center={20} />;
}

/**
 * 主球外面的那一圈进度环（收起宫格后也看得见导出在跑）。
 * 球直径 44px（ORB_BUTTON_SIZE），环做 56px 见方、半径 26.5 ——
 * 中心线距球心 26.5px、球半径 22px，环和球边之间留出约 3px 空隙，
 * 是真的"套在球外面"的一圈。（48px 时环几乎压在球边上，看着像球的描边，已改掉。）
 * 球贴边收起时环跟着被裁掉一截，那是对的。
 */
function OrbProgressRing({ percent }: { percent: number }) {
    return <ProgressRing percent={percent} className="orb-menu-button-ring" viewBoxSize={56} radius={26.5} center={28} />;
}

/** 两个进度环共用一套画法，只有尺寸口径不同 */
function ProgressRing({
    percent,
    className,
    viewBoxSize,
    radius,
    center,
}: {
    percent: number;
    className: string;
    viewBoxSize: number;
    radius: number;
    center: number;
}) {
    const circumference = 2 * Math.PI * radius;
    const clamped = Math.max(0, Math.min(100, percent));
    return (
        <svg className={className} viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`} aria-hidden>
            <circle className={`${className}-track`} cx={center} cy={center} r={radius} />
            <circle
                className={`${className}-bar`}
                cx={center}
                cy={center}
                r={radius}
                strokeDasharray={`${circumference} ${circumference}`}
                strokeDashoffset={circumference * (1 - clamped / 100)}
                transform={`rotate(-90 ${center} ${center})`}
            />
        </svg>
    );
}

/** 宫格格子里的图标：固定位用 lucide 标准图标，APP 位复用桌面的 mdi 字形 */
function OrbItemGlyph({ item }: { item: OrbMenuItem }) {
    if (item.kind === "app" && item.appId) {
        return <IconGlyph id={item.appId} />;
    }
    if (item.kind === "home") {
        return <Home size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "quick-action") {
        return <SlidersHorizontal size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "api-settings") {
        return <KeyRound size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "presets") {
        return <Fingerprint size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "worldbook") {
        return <Globe size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "binding") {
        return <Link2 size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "regex") {
        // 正则规则：用「文本替换」那套语义的图标（Code2 同时被全局 CSS 用着，那边不动）
        return <Braces size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "identity") {
        return <UserCircle size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "chat-plugins") {
        return <Puzzle size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "chat-api-log") {
        return <History size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "memory") {
        // 「记忆库」用档案柜（Archive），与「记忆总结 API」那类脑形图标区分开。
        // 注意：设置页的 OrbSettingsGlyph 是另一份同样的 switch，改这里必须同步改那边，
        // 否则会出现「宫格里换了、设置页里没换」（本轮就踩过这个坑）。
        return <Archive size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "data-export") {
        return <Download size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "local-export") {
        // 「本地导出」：落成本地文件的语义，和上面「数据管理」那张卡片区分开
        return <FileDown size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "cloud-services") {
        return <CloudUpload size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "toolbox") {
        return <Wrench size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "theme-css") {
        return <Code2 size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "music-search") {
        return <Search size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "desktop-lyrics") {
        return <AudioLines size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "mascot-assistant") {
        return <Bot size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "recent-chat") {
        return <MessageCircle size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "orb-settings") {
        return <Settings size={22} strokeWidth={2} aria-hidden />;
    }
    // prompt-viewer
    return <FileText size={22} strokeWidth={2} aria-hidden />;
}

/** 给设置页复用：某个 APP 在九宫格里叫什么 */
export function orbAppLabelFor(iconId: IconId): string {
    return ICONS[iconId]?.label || iconId;
}
