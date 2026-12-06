"use client";

// components/orb-menu.tsx
// 九宫格悬浮球：一颗主球，点开 3×3 的功能宫格。
//
// 九宫格布局（固定顺序）：
//   [提示词] [快捷操作] [主桌面]
//   [APP 1] [APP 2]   [APP 3]
//   [APP 4] [APP 5]   [APP 6 / +]
//
// 前三个是固定功能位：
//   - 提示词 / 快捷操作 → 收起宫格、由 desktop-shell 去开对应面板（面板本身还是
//     原来的那两个组件，行为、定位、内容全不变）；
//   - 主桌面 → 收起宫格、跳回桌面。
// 后六格是 APP 跳转位，点了直接 openApp。

import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
    type CSSProperties,
    type PointerEvent as ReactPointerEvent,
} from "react";
import { Plus } from "lucide-react";

import { IconGlyph } from "@/components/icon-glyph";
import { ICONS, type IconId } from "@/lib/desktop-config";
import {
    ORB_BUTTON_SIZE,
    ORB_EDGE_MARGIN,
    ORB_MAX_EXTRA_ITEMS,
    ORB_OPEN_PROMPT_VIEWER_EVENT,
    ORB_OPEN_QUICK_ACTION_EVENT,
    clampOrbPosition,
    getOrbMenuConfig,
    getOrbMenuServerConfig,
    loadOrbPosition,
    orbDockSide,
    orbItemLabel,
    saveOrbPosition,
    subscribeOrbMenu,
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
    /** 打开「设置悬浮球」这个设置页；addPicker=true 时直接落到「添加应用」 */
    onOpenSettings: (options?: { addPicker?: boolean }) => void;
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
/** 拖动判定阈值：手指/鼠标轻微抖动不算拖拽 */
const DRAG_THRESHOLD = 5;
/** 宫格与主球之间的间距 */
const GRID_GAP = 10;

export function OrbMenu({
    activeApp,
    onOpenApp,
    onGoHome,
    onOpenSettings,
}: OrbMenuProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const [open, setOpen] = useState(false);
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
    const extraCount = items.filter(item => item.kind === "app").length;
    const canAdd = extraCount < ORB_MAX_EXTRA_ITEMS;

    // 宫格位置：球靠左就往右弹，球靠右就往左弹（永远朝屏幕中间展开）
    const layerWidth = viewport.width;
    const layerHeight = viewport.height;
    const side = orbDockSide(position, layerWidth || 1);
    const gridRows = Math.max(3, Math.ceil((items.length + (canAdd ? 1 : 0)) / 3));
    const gridHeight = gridRows * CELL_SIZE + (gridRows - 1) * CELL_GAP + GRID_PAD * 2;
    // 还没量到尺寸时不摆位，交给 CSS 的兜底角落，避免算出负坐标飞到屏幕外
    const gridStyle: CSSProperties = (position && layerWidth > 1)
        ? {
            left: side === "left"
                ? Math.min(position.left + ORB_BUTTON_SIZE + GRID_GAP, Math.max(8, layerWidth - GRID_WIDTH - 8))
                : Math.max(8, position.left - GRID_WIDTH - GRID_GAP),
            top: Math.min(
                Math.max(8, position.top + ORB_BUTTON_SIZE / 2 - gridHeight / 2),
                Math.max(8, layerHeight - gridHeight - 8),
            ),
        }
        : { right: ORB_EDGE_MARGIN, bottom: 120 };

    const buttonStyle: CSSProperties | undefined = position
        ? { left: position.left, top: position.top }
        : { right: ORB_EDGE_MARGIN, bottom: 120 };

    const skinStyle: CSSProperties | undefined = config.skinDataUrl
        ? { backgroundImage: `url("${config.skinDataUrl}")` }
        : undefined;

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
            case "app":
                if (!item.appId) return;
                setOpen(false);
                onOpenApp(item.appId);
                return;
            default:
                return;
        }
    }, [onGoHome, onOpenApp, position]);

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
                data-skin={config.skinDataUrl ? "1" : undefined}
                style={{ ...(buttonStyle ?? {}), ...(skinStyle ?? {}) }}
                onPointerDown={handlePointerDown}
                onClick={handleButtonClick}
            >
                {config.skinDataUrl ? null : <OrbDefaultGlyph />}
            </button>

            {open ? (
                <div className="orb-menu-grid" style={gridStyle} role="menu" aria-label="功能宫格">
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
                                // 直接落到「添加应用」那一步，不用再自己翻设置页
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
            ) : null}
        </div>
    );
}

/** 主球默认图标：四格宫格意象，和九宫格对应 */
const ORB_GLYPH_BLOCKS = ["M4 5h6v6H4z", "M14 5h6v6h-6z", "M4 13h6v6H4z", "M14 13h6v6h-6z"] as const;

function OrbDefaultGlyph() {
    return (
        <svg className="orb-menu-button-icon" viewBox="0 0 24 24" aria-hidden="true">
            {ORB_GLYPH_BLOCKS.map(d => (
                <path key={d} d={d} fill="currentColor" opacity={0.82} />
            ))}
        </svg>
    );
}

/** 宫格格子里的图标：固定位用 lucide，APP 位复用桌面的 mdi 字形 */
function OrbItemGlyph({ item }: { item: OrbMenuItem }) {
    if (item.kind === "app" && item.appId) {
        return <IconGlyph id={item.appId} />;
    }
    if (item.kind === "home") {
        return (
            <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                    d="M12 3 2.5 10.3l1.2 1.6L5 11v9h5.5v-5.5h3V20H19v-9l1.3 1 1.2-1.6L12 3z"
                    fill="currentColor"
                />
            </svg>
        );
    }
    if (item.kind === "quick-action") {
        return (
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round">
                <path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12M20 17h0" />
                <circle cx="16" cy="7" r="2" />
                <circle cx="10" cy="12" r="2" />
                <circle cx="18" cy="17" r="2" />
            </svg>
        );
    }
    // prompt-viewer
    return (
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 3h7l5 5v13H7z" />
            <path d="M14 3v5h5" />
            <path d="M10.5 12.5h5M10.5 16h3.5" />
        </svg>
    );
}

/** 给设置页复用：某个 APP 在九宫格里叫什么 */
export function orbAppLabelFor(iconId: IconId): string {
    return ICONS[iconId]?.label || iconId;
}
