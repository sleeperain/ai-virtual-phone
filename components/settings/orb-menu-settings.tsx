"use client";

// components/settings/orb-menu-settings.tsx
// 「设置悬浮球」：开关九宫格悬浮球、编排宫格里的功能位与 APP 位。
//
// 3×3 一共 9 格。功能位（提示词 / 快捷操作 / 主桌面 / API 设置 / 记忆库 /
// 数据导出 / 悬浮球设置）和 APP 位都由用户自己增删、调序——早期版本把六个
// 功能位锁成「不可删」，现在放开了。删掉「主桌面」之后宫格里就没有一键回
// 桌面的格子了，所以列表底下留了一句提示。

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, Brain, ChevronDown, CloudUpload, Download, FileText, Home, KeyRound, LayoutGrid, Plus, Settings, SlidersHorizontal, Trash2, Wrench } from "lucide-react";

import { IconGlyph } from "@/components/icon-glyph";
import { Toggle } from "@/components/ui/form";
import { ICONS, type IconId } from "@/lib/desktop-config";
import {
    ORB_FUNCTION_ITEMS,
    ORB_MAX_TOTAL,
    ORB_PICKABLE_APPS,
    addOrbApp,
    addOrbFunction,
    getOrbMenuConfig,
    getOrbMenuServerConfig,
    moveOrbItem,
    orbItemLabel,
    removeOrbItem,
    setOrbMenuEnabled,
    subscribeOrbMenu,
    type OrbFixedKind,
    type OrbMenuItem,
} from "@/lib/orb-menu-store";

type OrbMenuSettingsProps = {
    onNotice?: (message: string) => void;
};

export function OrbMenuSettings({ onNotice }: OrbMenuSettingsProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const [pickerOpen, setPickerOpen] = useState(false);

    const usedCount = config.items.length;
    const full = usedCount >= ORB_MAX_TOTAL;
    // 已经加过的功能位 / APP 位：在挑选面板里置灰，避免重复添加
    const addedKinds = new Set(config.items.map(item => item.kind));
    const addedAppIds = new Set(config.items.map(item => item.appId).filter(Boolean) as IconId[]);

    const notify = useCallback((message: string) => {
        onNotice?.(message);
    }, [onNotice]);

    // 从九宫格的「+」跳过来时，直接把「添加功能」展开
    useEffect(() => {
        const openPicker = () => setPickerOpen(true);
        window.addEventListener("orb-open-add-picker", openPicker);
        return () => window.removeEventListener("orb-open-add-picker", openPicker);
    }, []);

    const handleToggle = useCallback((next: boolean) => {
        setOrbMenuEnabled(next);
        notify(next ? "已开启九宫格悬浮球" : "已关闭九宫格悬浮球");
    }, [notify]);

    const handleAddFunction = useCallback((kind: OrbFixedKind) => {
        const ok = addOrbFunction(kind);
        if (!ok) {
            notify(full ? `最多放 ${ORB_MAX_TOTAL} 格，先移除一个吧` : "这个功能已经在宫格里了");
            return;
        }
        const target = ORB_FUNCTION_ITEMS.find(item => item.kind === kind);
        notify(`已添加「${target ? orbItemLabel(target) : "功能"}」`);
    }, [full, notify]);

    const handleAddApp = useCallback((iconId: IconId) => {
        const ok = addOrbApp(iconId);
        if (!ok) {
            notify(full ? `最多放 ${ORB_MAX_TOTAL} 格，先移除一个吧` : "这个已经在宫格里了");
            return;
        }
        notify(`已添加「${ICONS[iconId]?.label || iconId}」`);
    }, [full, notify]);

    const handleRemove = useCallback((item: OrbMenuItem) => {
        removeOrbItem(item.id);
        notify(`已移除「${orbItemLabel(item)}」`);
    }, [notify]);

    return (
        <div className="flex flex-col gap-5 h-full">
            <div className="menu-group">
                <div className="menu-item settings-tools-menu-item">
                    <span className="card-icon card-icon-glass">
                        <LayoutGrid size={20} strokeWidth={2} />
                    </span>
                    <span className="settings-tools-menu-copy">
                        <span className="menu-label appearance-menu-item-label">九宫格悬浮球</span>
                        <span className="menu-desc settings-tools-menu-desc">一颗球点开 3×3 功能宫格</span>
                    </span>
                    <span className="menu-right settings-tools-menu-toggle">
                        <Toggle checked={config.enabled} onChange={handleToggle} className="settings-toggle-control" />
                    </span>
                </div>
            </div>

            <p className="card-section-label m-0 mx-2">
                九宫格内容（{usedCount}/{ORB_MAX_TOTAL}）
            </p>
            <div className="menu-group">
                {config.items.map((item, index) => (
                    <div className="menu-item settings-tools-menu-item" key={item.id}>
                        <span className="card-icon card-icon-glass">
                            <OrbSettingsGlyph item={item} />
                        </span>
                        <span className="orb-settings-item-title">
                            <span className="menu-label appearance-menu-item-label">{orbItemLabel(item)}</span>
                        </span>
                        <span className="orb-settings-move">
                            <button
                                type="button"
                                aria-label="上移"
                                disabled={index === 0}
                                onClick={() => moveOrbItem(item.id, -1)}
                            >
                                <ArrowUp size={14} />
                            </button>
                            <button
                                type="button"
                                aria-label="下移"
                                disabled={index === config.items.length - 1}
                                onClick={() => moveOrbItem(item.id, 1)}
                            >
                                <ArrowDown size={14} />
                            </button>
                            {/* 功能位和 APP 位现在都能删，按钮统一出现 */}
                            <button
                                type="button"
                                aria-label="移除"
                                onClick={() => handleRemove(item)}
                            >
                                <Trash2 size={14} />
                            </button>
                        </span>
                    </div>
                ))}

                {/* 「添加功能」作为列表的最后一行，跟在已配置条目下面，
                    点开在原地下方展开挑选项（功能 + 应用两组） */}
                <button
                    type="button"
                    className="menu-item settings-tools-menu-item orb-add-app-row"
                    aria-expanded={pickerOpen}
                    data-full={full ? "" : undefined}
                    onClick={() => setPickerOpen(v => !v)}
                >
                    <span className="card-icon card-icon-glass orb-add-app-icon">
                        <Plus size={20} strokeWidth={2} />
                    </span>
                    <span className="settings-tools-menu-copy">
                        <span className="menu-label appearance-menu-item-label">添加功能</span>
                        <span className="menu-desc settings-tools-menu-desc">
                            {full
                                ? `九宫格已放满 ${ORB_MAX_TOTAL} 格，先移除一个再加`
                                : `还能加 ${ORB_MAX_TOTAL - usedCount} 格 · 功能与 APP 都能加`}
                        </span>
                    </span>
                    <span className="menu-right">
                        <ChevronDown size={18} className="orb-add-app-chevron" data-open={pickerOpen ? "" : undefined} />
                    </span>
                </button>

                {pickerOpen ? (
                    <div className="orb-app-picker">
                        <p className="orb-picker-label">功能</p>
                        <div className="orb-picker-grid">
                            {ORB_FUNCTION_ITEMS.map(item => {
                                const already = addedKinds.has(item.kind);
                                return (
                                    <button
                                        key={item.id}
                                        type="button"
                                        disabled={already || full}
                                        onClick={() => handleAddFunction(item.kind as OrbFixedKind)}
                                    >
                                        <OrbSettingsGlyph item={item} />
                                        <span>{orbItemLabel(item)}</span>
                                    </button>
                                );
                            })}
                        </div>
                        <p className="orb-picker-label">应用</p>
                        <div className="orb-picker-grid">
                            {ORB_PICKABLE_APPS.map(iconId => {
                                const already = addedAppIds.has(iconId);
                                return (
                                    <button
                                        key={iconId}
                                        type="button"
                                        disabled={already || full}
                                        onClick={() => handleAddApp(iconId)}
                                    >
                                        <IconGlyph id={iconId} />
                                        <span>{ICONS[iconId]?.label || iconId}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                ) : null}
            </div>

            <p className="orb-settings-hint">
                九宫格一共 {ORB_MAX_TOTAL} 格，功能与 APP 都能加、都能删、都能上下调序。
                功能位有：提示词、快捷操作、主桌面、API 设置、记忆库、数据管理、云服务、工具箱、
                悬浮球设置，每种只能放一个；删掉「主桌面」之后宫格里就没有一键回桌面的格子了，留意留一个。
                宫格上方那一行「最近打开」会自动记最近 9 个打开过的 APP，横滑三页。
            </p>
        </div>
    );
}

/** 设置页里的小图标，与九宫格使用同一套 lucide 图标 */
function OrbSettingsGlyph({ item }: { item: OrbMenuItem }) {
    // 桌面图标字形默认是白色（配彩色图标底），设置页这里是浅底，包一层改色
    if (item.kind === "app" && item.appId) {
        return (
            <span className="orb-settings-glyph">
                <IconGlyph id={item.appId} />
            </span>
        );
    }
    if (item.kind === "home") {
        return <Home size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "quick-action") {
        return <SlidersHorizontal size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "api-settings") {
        return <KeyRound size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "memory") {
        return <Brain size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "data-export") {
        return <Download size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "cloud-services") {
        return <CloudUpload size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "toolbox") {
        return <Wrench size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "orb-settings") {
        return <Settings size={20} strokeWidth={2} aria-hidden />;
    }
    return <FileText size={20} strokeWidth={2} aria-hidden />;
}
