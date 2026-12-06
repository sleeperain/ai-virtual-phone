"use client";

// components/settings/orb-menu-settings.tsx
// 「设置悬浮球」：开关九宫格悬浮球、编排九宫格里的功能位与 APP 位。
//
// 四个固定功能位（提示词 / 快捷操作 / 主桌面 / API 设置）只展示不给删——删了就
// 没有回桌面的入口了。剩下五格才是用户自由编排的。

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, Brain, ChevronDown, Download, FileText, Home, KeyRound, LayoutGrid, Plus, SlidersHorizontal, Trash2 } from "lucide-react";

import { IconGlyph } from "@/components/icon-glyph";
import { Toggle } from "@/components/ui/form";
import { ICONS, type IconId } from "@/lib/desktop-config";
import {
    ORB_MAX_EXTRA_ITEMS,
    ORB_PICKABLE_APPS,
    addOrbApp,
    getOrbMenuConfig,
    getOrbMenuServerConfig,
    isOrbFixedItem,
    moveOrbItem,
    orbItemLabel,
    removeOrbItem,
    setOrbMenuEnabled,
    subscribeOrbMenu,
    type OrbMenuItem,
} from "@/lib/orb-menu-store";

type OrbMenuSettingsProps = {
    onNotice?: (message: string) => void;
};

export function OrbMenuSettings({ onNotice }: OrbMenuSettingsProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const [pickerOpen, setPickerOpen] = useState(false);

    const extraItems = config.items.filter(item => !isOrbFixedItem(item));
    const full = extraItems.length >= ORB_MAX_EXTRA_ITEMS;
    const addedIds = new Set(extraItems.map(item => item.appId).filter(Boolean) as IconId[]);

    const notify = useCallback((message: string) => {
        onNotice?.(message);
    }, [onNotice]);

    useEffect(() => {
        if (!pickerOpen) return;
        if (full) setPickerOpen(false);
    }, [full, pickerOpen]);

    // 从九宫格的「+」跳过来时，直接把「添加应用」展开
    useEffect(() => {
        const openPicker = () => setPickerOpen(true);
        window.addEventListener("orb-open-add-picker", openPicker);
        return () => window.removeEventListener("orb-open-add-picker", openPicker);
    }, []);

    const handleToggle = useCallback((next: boolean) => {
        setOrbMenuEnabled(next);
        notify(next ? "已开启九宫格悬浮球" : "已关闭九宫格悬浮球");
    }, [notify]);

    const handleAdd = useCallback((iconId: IconId) => {
        const ok = addOrbApp(iconId);
        if (!ok) {
            notify(full ? `最多放 ${ORB_MAX_EXTRA_ITEMS} 个，先删一个吧` : "这个已经在九宫格里了");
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

            <p className="card-section-label m-0 mx-2">九宫格内容</p>
            <div className="menu-group">
                {config.items.map((item, index) => {
                    const fixed = isOrbFixedItem(item);
                    return (
                        <div className="menu-item settings-tools-menu-item" key={item.id}>
                            <span className="card-icon card-icon-glass">
                                <OrbSettingsGlyph item={item} />
                            </span>
                            <span className="orb-settings-item-title">
                                <span className="menu-label appearance-menu-item-label">{orbItemLabel(item)}</span>
                                {fixed ? <span className="orb-settings-fixed-tag">固定</span> : null}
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
                                {fixed ? (
                                    // 固定功能位不能删（删了就没有回桌面的入口），位置留出来对齐
                                    <span className="orb-settings-move-spacer" aria-hidden />
                                ) : (
                                    <button type="button" aria-label="移除" onClick={() => handleRemove(item)}>
                                        <Trash2 size={14} />
                                    </button>
                                )}
                            </span>
                        </div>
                    );
                })}

                {/* 「添加应用」作为列表的最后一行，跟在已配置条目下面，
                    不再单独一张卡片浮在列表外 */}
                <button
                    type="button"
                    className="menu-item settings-tools-menu-item orb-add-app-row"
                    disabled={full}
                    data-full={full ? "" : undefined}
                    onClick={() => { if (!full) setPickerOpen(v => !v); }}
                >
                    <span className="card-icon card-icon-glass orb-add-app-icon">
                        <Plus size={20} strokeWidth={2} />
                    </span>
                    <span className="settings-tools-menu-copy">
                        <span className="menu-label appearance-menu-item-label">添加应用</span>
                        <span className="menu-desc settings-tools-menu-desc">
                            {full
                                ? `九宫格已放满 ${ORB_MAX_EXTRA_ITEMS} 个 APP，先移除一个再加`
                                : `还能加 ${ORB_MAX_EXTRA_ITEMS - extraItems.length} 个`}
                        </span>
                    </span>
                    {full ? null : (
                        <span className="menu-right">
                            <ChevronDown size={18} className="orb-add-app-chevron" data-open={pickerOpen ? "" : undefined} />
                        </span>
                    )}
                </button>

                {/* 挑选器紧跟在「添加应用」下面原地展开，操作和结果在同一处 */}
                {pickerOpen ? (
                    <div className="orb-app-picker">
                        {ORB_PICKABLE_APPS.map(iconId => {
                            const already = addedIds.has(iconId);
                            return (
                                <button
                                    key={iconId}
                                    type="button"
                                    disabled={already || full}
                                    onClick={() => handleAdd(iconId)}
                                >
                                    <IconGlyph id={iconId} />
                                    <span>{ICONS[iconId]?.label || iconId}</span>
                                </button>
                            );
                        })}
                    </div>
                ) : null}
            </div>

            <p className="orb-settings-hint">
                九宫格一共 9 格：提示词、快捷操作、主桌面、API 设置、记忆库、数据导出是固定功能位
                （可以挪位置，但不能删除），剩下 3 格由你挑选 APP，点一下直接跳到那个应用。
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
    return <FileText size={20} strokeWidth={2} aria-hidden />;
}
