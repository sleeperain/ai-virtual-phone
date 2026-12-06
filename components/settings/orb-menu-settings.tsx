"use client";

// components/settings/orb-menu-settings.tsx
// 「设置悬浮球」：开关九宫格悬浮球、换主球皮肤、编排九宫格里的 APP 位。
//
// 前三格（提示词 / 快捷操作 / 主桌面）是固定功能位，这里只展示不给改——删了就
// 没有回桌面的入口了。后六格才是用户自由编排的。

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, Image as ImageIcon, Plus, RotateCcw, Trash2 } from "lucide-react";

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
    setOrbMenuSkin,
    subscribeOrbMenu,
    type OrbMenuItem,
} from "@/lib/orb-menu-store";

/** 主球皮肤的边长：128 已经够 56px 球显示在 3x 屏上，再大只是白白吃存储 */
const SKIN_SIZE = 128;
/** 单张皮肤的上限，超过就说明用户传了张几 MB 的原图，压一下 */
const SKIN_MAX_DATA_URL_LENGTH = 220_000;

/** 把用户选的图片压成 128×128、居中裁切的 PNG data URL */
async function buildSkinDataUrl(file: File): Promise<string> {
    const bitmap = await createImageBitmap(file);
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = (bitmap.width - side) / 2;
    const sy = (bitmap.height - side) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = SKIN_SIZE;
    canvas.height = SKIN_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
        bitmap.close?.();
        throw new Error("无法处理这张图片");
    }
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, SKIN_SIZE, SKIN_SIZE);
    bitmap.close?.();
    return canvas.toDataURL("image/png");
}

type OrbMenuSettingsProps = {
    onNotice?: (message: string) => void;
};

export function OrbMenuSettings({ onNotice }: OrbMenuSettingsProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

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

    const handleToggle = useCallback((next: boolean) => {
        setOrbMenuEnabled(next);
        notify(next ? "已开启九宫格悬浮球" : "已关闭九宫格悬浮球");
    }, [notify]);

    const handlePickFile = useCallback(async (file: File | null | undefined) => {
        if (!file) return;
        if (!file.type.startsWith("image/")) {
            setError("请选一张图片文件（PNG / JPG 都行）。");
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const dataUrl = await buildSkinDataUrl(file);
            if (dataUrl.length > SKIN_MAX_DATA_URL_LENGTH) {
                setError("这张图片压缩后还是太大，换一张简单点的试试。");
                return;
            }
            setOrbMenuSkin(dataUrl);
            notify("悬浮球皮肤已更新");
        } catch (e) {
            setError(e instanceof Error ? e.message : "图片处理失败，换一张试试。");
        } finally {
            setBusy(false);
            if (fileInputRef.current) fileInputRef.current.value = "";
        }
    }, [notify]);

    const handleResetSkin = useCallback(() => {
        setOrbMenuSkin(null);
        notify("已恢复默认悬浮球样式");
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
                        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M4 5h6v6H4zM14 5h6v6h-6zM4 13h6v6H4zM14 13h6v6h-6z" fill="currentColor" opacity="0.85" />
                        </svg>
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

            <p className="card-section-label m-0 mx-2">主球外观</p>
            <div className="g-card">
                <div className="flex items-center gap-3">
                    <span
                        className="orb-skin-preview"
                        style={config.skinDataUrl ? { backgroundImage: `url("${config.skinDataUrl}")` } : undefined}
                        aria-hidden
                    >
                        {config.skinDataUrl ? null : (
                            <svg viewBox="0 0 24 24">
                                <path d="M4 5h6v6H4zM14 5h6v6h-6zM4 13h6v6H4zM14 13h6v6h-6z" fill="currentColor" opacity="0.85" />
                            </svg>
                        )}
                    </span>
                    <div className="flex flex-col gap-1 min-w-0">
                        <span className="menu-label">主球皮肤</span>
                        <span className="menu-desc !mt-0 ts-13">
                            {config.skinDataUrl ? "已使用自定义图片，会自动压成正方形" : "未设置，使用默认宫格图标"}
                        </span>
                    </div>
                </div>

                <div className="orb-settings-actions">
                    <button
                        type="button"
                        className="orb-settings-btn"
                        disabled={busy}
                        onClick={() => fileInputRef.current?.click()}
                    >
                        <ImageIcon size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                        {busy ? "处理中…" : config.skinDataUrl ? "更换图片" : "上传 PNG"}
                    </button>
                    {config.skinDataUrl ? (
                        <button type="button" className="orb-settings-btn" onClick={handleResetSkin}>
                            <RotateCcw size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                            恢复默认
                        </button>
                    ) : null}
                </div>

                <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    style={{ display: "none" }}
                    onChange={event => { void handlePickFile(event.target.files?.[0]); }}
                />

                {error ? <p className="orb-settings-hint" style={{ color: "#e5484d", opacity: 1 }}>{error}</p> : null}
                <p className="orb-settings-hint">
                    图片会居中裁成正方形并缩到 128×128 后存在本机，不会上传到任何服务器。
                </p>
            </div>

            <p className="card-section-label m-0 mx-2">九宫格内容</p>
            <div className="menu-group">
                {config.items.filter(isOrbFixedItem).map(item => (
                    <div className="menu-item settings-tools-menu-item" key={item.id}>
                        <span className="card-icon card-icon-glass">
                            <OrbSettingsGlyph item={item} />
                        </span>
                        <span className="settings-tools-menu-copy">
                            <span className="menu-label appearance-menu-item-label">{orbItemLabel(item)}</span>
                            <span className="menu-desc settings-tools-menu-desc">
                                {item.kind === "home"
                                    ? "固定功能位，点一下回到桌面"
                                    : item.kind === "quick-action"
                                        ? "固定功能位，快速切换 API 与世界书"
                                        : "固定功能位，查看当前提示词"}
                            </span>
                        </span>
                        <span className="menu-right menu-desc !mt-0">固定</span>
                    </div>
                ))}

                {extraItems.length === 0 ? (
                    <div className="menu-item settings-tools-menu-item">
                        <span className="settings-tools-menu-copy">
                            <span className="menu-desc !mt-0">还没有添加 APP，点下面的「添加应用」挑几个。</span>
                        </span>
                    </div>
                ) : null}

                {extraItems.map((item, index) => (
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
                                disabled={index === extraItems.length - 1}
                                onClick={() => moveOrbItem(item.id, 1)}
                            >
                                <ArrowDown size={14} />
                            </button>
                            <button type="button" aria-label="移除" onClick={() => handleRemove(item)}>
                                <Trash2 size={14} />
                            </button>
                        </span>
                    </div>
                ))}
            </div>

            <div className="flex flex-col gap-2">
                <button
                    type="button"
                    className="g-card flex-row items-center"
                    disabled={full}
                    style={{ opacity: full ? 0.5 : 1, cursor: full ? "default" : "pointer" }}
                    onClick={() => { if (!full) setPickerOpen(v => !v); }}
                >
                    <Plus size={20} className="shrink-0" />
                    <span className="menu-label flex-1">添加应用</span>
                    <span className="menu-desc !mt-0">
                        {full ? `已放满 ${ORB_MAX_EXTRA_ITEMS} 个` : `还能加 ${ORB_MAX_EXTRA_ITEMS - extraItems.length} 个`}
                    </span>
                </button>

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

                <p className="orb-settings-hint">
                    九宫格一共 9 格：前三格是固定的功能位，后六格由你挑选 APP，点一下直接跳到那个应用。
                </p>
            </div>
        </div>
    );
}

/** 设置页里的小图标，和九宫格保持一致的口径 */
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
        return (
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                <path d="M12 3 2.5 10.3l1.2 1.6L5 11v9h5.5v-5.5h3V20H19v-9l1.3 1 1.2-1.6L12 3z" fill="currentColor" />
            </svg>
        );
    }
    if (item.kind === "quick-action") {
        return (
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round">
                <path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12" />
                <circle cx="16" cy="7" r="2" />
                <circle cx="10" cy="12" r="2" />
                <circle cx="18" cy="17" r="2" />
            </svg>
        );
    }
    return (
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 3h7l5 5v13H7z" />
            <path d="M14 3v5h5" />
            <path d="M10.5 12.5h5M10.5 16h3.5" />
        </svg>
    );
}
