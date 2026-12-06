"use client";

// components/orb-menu.tsx
// 九宫格悬浮球：一颗主球，点开 3×3 的功能宫格。
//
// 九宫格布局（顺序由用户在「设置 → 设置悬浮球」里自己排）：
//   [提示词] [快捷操作] [主桌面]
//   [API 设置] [记忆库] [数据管理]
//   [云服务] [工具箱] [悬浮球设置]
//
// 功能位：
//   - 提示词 / 快捷操作 → 收起宫格、由 desktop-shell 去开对应面板（面板本身还是
//     原来的那两个组件，行为、定位、内容全不变）；
//   - 主桌面 → 收起宫格、跳回桌面；
//   - API 设置 / 数据管理 / 云服务 / 工具箱 / 悬浮球设置 → 落到对应设置子页，
//     记忆库 → 资源 App 的 memory 子页；
// APP 位点了直接 openApp。功能位和 APP 位都能在设置里增删，合计最多 9 格。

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
import { Brain, CloudUpload, Download, FileText, Home, KeyRound, LayoutGrid, Plus, Settings, SlidersHorizontal, Wrench } from "lucide-react";

import { IconGlyph } from "@/components/icon-glyph";
import { ICONS, type IconId } from "@/lib/desktop-config";
import {
    ORB_BUTTON_SIZE,
    ORB_EDGE_MARGIN,
    ORB_MAX_TOTAL,
    ORB_OPEN_PROMPT_VIEWER_EVENT,
    ORB_OPEN_QUICK_ACTION_EVENT,
    ORB_RECENT_PER_PAGE,
    clampOrbPosition,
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
} from "@/lib/orb-menu-store";

type OrbMenuProps = {
    /** 当前打开的 APP，用于九宫格里高亮；null = 在桌面上 */
    activeApp: string | null;
    /** 跳到某个 APP */
    onOpenApp: (appId: IconId) => void;
    /** 回桌面 */
    onGoHome: () => void;
    /**
     * 打开设置页。
     * addPicker=true 时直接落到「添加应用」；page 指定则直接落到该设置子页（如 "api"）。
     */
    onOpenSettings: (options?: { addPicker?: boolean; page?: string }) => void;
    /** 打开资源 App 的指定子页（记忆库在 resources 的 memory 子页下） */
    onOpenResourcePage: (page: "memory" | "vn_assets") => void;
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

export function OrbMenu({
    activeApp,
    onOpenApp,
    onGoHome,
    onOpenSettings,
    onOpenResourcePage,
}: OrbMenuProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const recentApps = useSyncExternalStore(subscribeRecentApps, getRecentApps, getRecentAppsServerSnapshot);
    const [open, setOpen] = useState(false);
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

    const closeMenu = useCallback(() => setOpen(false), []);

    // 点宫格外面收起
    useEffect(() => {
        if (!open) return;
        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (layerRef.current?.contains(target)) return;
            closeMenu();
        };
        // 延后一帧挂载，避免触发本次打开的那一下点击立刻把宫格关掉
        const timer = window.setTimeout(() => {
            document.addEventListener("pointerdown", handlePointerDown);
        }, 0);
        return () => {
            window.clearTimeout(timer);
            document.removeEventListener("pointerdown", handlePointerDown);
        };
    }, [open, closeMenu]);

    // 切到别的 APP 时把宫格收起来：跳转完还留着一片浮层挡视线
    useEffect(() => {
        setOpen(false);
    }, [activeApp]);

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

    function handlePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
        event.stopPropagation();
        const bounds = measureBounds();
        const current = position ?? clampOrbPosition(null, bounds.width, bounds.height);
        dragRef.current = {
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            originLeft: current.left,
            originTop: current.top,
            liveLeft: current.left,
            liveTop: current.top,
            moved: false,
        };
    }

    function handleButtonClick() {
        if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
        }
        setOpen(prev => !prev);
    }

    const items = config.items;
    // 3×3 一共 9 格，功能位和 APP 位共用；没满就留一个「+」出来
    const canAdd = items.length < ORB_MAX_TOTAL;

    // 最近打开按页切分：一行显示 ORB_RECENT_PER_PAGE 个，横滑翻页
    const recentPages = useMemo(() => {
        const pages: IconId[][] = [];
        for (let i = 0; i < recentApps.length; i += ORB_RECENT_PER_PAGE) {
            pages.push(recentApps.slice(i, i + ORB_RECENT_PER_PAGE));
        }
        return pages;
    }, [recentApps]);

    // 最近打开变少后当前页可能越界，夹回去
    useEffect(() => {
        if (recentPage > 0 && recentPage >= recentPages.length) {
            setRecentPage(0);
            recentTrackRef.current?.scrollTo({ left: 0, behavior: "smooth" });
        }
    }, [recentPage, recentPages.length]);

    // 面板位置：最近打开卡片 + 指示点 + 九宫格整体作为一个面板定位。
    // 球靠左就往右弹，靠右就往左弹（永远朝屏幕中间展开）。
    const layerWidth = viewport.width;
    const layerHeight = viewport.height;
    const side = orbDockSide(position, layerWidth || 1);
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

    /**
     * 收起态：球停在左/右边缘、宫格没展开时，缩成小球贴在边上（原版提示词球也是这个观感）。
     * 缩小用 transform-origin 锚在贴边那一侧，所以球是"往屏幕内侧缩"，边始终贴着边；
     * 点开时以同一个原点放回原尺寸，位置不动，不会出现"先变小再挪到边上"的位移。
     */
    const dockSide = orbDockedSide(position, layerWidth);
    const docked = !open && !dragging ? dockSide : 0;

    // 主球复用了原版 .prompt-viewer-float-button，那个类自带 right/bottom 定位，
    // 这里必须显式写成 auto，否则和 left/top 同时生效会把球拉变形。
    const buttonStyle: CSSProperties = position
        ? { left: position.left, top: position.top, right: "auto", bottom: "auto" }
        : { right: ORB_EDGE_MARGIN, bottom: 120, left: "auto", top: "auto" };

    const handleItemClick = useCallback((item: OrbMenuItem) => {
        switch (item.kind) {
            case "prompt-viewer":
                setOpen(false);
                // 面板本体在 DebugPromptPanel 里，发事件让它自己展开；带上主球坐标，
                // 面板就能贴着这颗球弹出来，和原来贴着小球弹的手感一致
                window.dispatchEvent(new CustomEvent(ORB_OPEN_PROMPT_VIEWER_EVENT, {
                    detail: position ? { ...position } : undefined,
                }));
                return;
            case "quick-action":
                setOpen(false);
                window.dispatchEvent(new CustomEvent(ORB_OPEN_QUICK_ACTION_EVENT, {
                    detail: position ? { ...position } : undefined,
                }));
                return;
            case "home":
                setOpen(false);
                onGoHome();
                return;
            case "api-settings":
                setOpen(false);
                // 直接落到「设置 → API 设置」，不用自己从设置首页再翻一层
                onOpenSettings({ page: "api" });
                return;
            case "memory":
                setOpen(false);
                // 记忆库在资源 App 的 memory 子页下
                onOpenResourcePage("memory");
                return;
            case "data-export":
                setOpen(false);
                // 「数据管理」（导入导出）是「设置 → 数据管理」子页
                onOpenSettings({ page: "data" });
                return;
            case "cloud-services":
                setOpen(false);
                // 云服务部署：备份 / 微信 / 推送的配置都在这页
                onOpenSettings({ page: "cloud" });
                return;
            case "toolbox":
                setOpen(false);
                // 聊天工具箱：外部工具调用
                onOpenSettings({ page: "toolbox" });
                return;
            case "orb-settings":
                setOpen(false);
                // 落到「设置 → 设置悬浮球」，进去直接编排宫格内容
                onOpenSettings({ page: "orbMenu" });
                return;
            case "app":
                if (!item.appId) return;
                setOpen(false);
                onOpenApp(item.appId);
                return;
            default:
                return;
        }
    }, [onGoHome, onOpenApp, onOpenSettings, onOpenResourcePage, position]);

    if (!enabled) return null;

    const currentIconId = activeApp || null;

    return (
        <div className="orb-menu-layer" ref={layerRef}>
            <button
                ref={buttonRef}
                type="button"
                // 复用原版提示词/快捷操作悬浮球的 UI 基类（毛玻璃、圆球、过渡都现成），
                // 再用 orb-menu-button 覆盖尺寸与配色（见 styles/orb-menu.css 末尾的覆盖段）
                className="prompt-viewer-float-button orb-menu-button"
                aria-label={open ? "收起功能宫格" : "打开功能宫格"}
                aria-expanded={open}
                data-open={open ? "1" : undefined}
                data-dragging={dragging ? "1" : undefined}
                data-docked={docked !== 0 ? String(docked) : undefined}
                style={buttonStyle}
                onPointerDown={handlePointerDown}
                onClick={handleButtonClick}
            >
                <OrbDefaultGlyph />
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
                                        {page.map(iconId => (
                                            <button
                                                key={iconId}
                                                type="button"
                                                className="orb-recent-cell"
                                                onClick={() => {
                                                    setOpen(false);
                                                    onOpenApp(iconId);
                                                }}
                                            >
                                                <span className="orb-recent-cell-glyph">
                                                    <IconGlyph id={iconId} />
                                                </span>
                                                <span className="orb-recent-cell-label">
                                                    {ICONS[iconId]?.label || iconId}
                                                </span>
                                            </button>
                                        ))}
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
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="menuitem"
                                className="orb-menu-cell"
                                data-current={isCurrent ? "1" : undefined}
                                onClick={() => handleItemClick(item)}
                            >
                                <span className="orb-menu-cell-glyph">
                                    <OrbItemGlyph item={item} />
                                </span>
                                <span className="orb-menu-cell-label">{orbItemLabel(item)}</span>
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
                                onOpenSettings({ addPicker: true });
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
    if (item.kind === "memory") {
        return <Brain size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "data-export") {
        return <Download size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "cloud-services") {
        return <CloudUpload size={22} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "toolbox") {
        return <Wrench size={22} strokeWidth={2} aria-hidden />;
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
