"use client";

// components/settings/orb-menu-settings.tsx
// 「设置悬浮球」：开关九宫格悬浮球、编排宫格里的功能位。
//
// 3×3 一共 9 格，只放功能位。默认排布是 8 个（提示词 / 快捷操作 / 小卷助手 /
// 云服务 / 主桌面 / API 设置 / 用户身份 / 数据管理）+ 第 9 格自动长出来的「添加」，
// 见 lib/orb-menu-store.ts 的 DEFAULT_FUNCTION_KINDS。功能位都由用户自己增删、调序——
// 早期版本把它们锁成「不可删」，现在放开了。删掉「主桌面」之后宫格里就没有
// 一键回桌面的格子了，所以列表底下留了一句提示。
//
// 宫格里不再有 APP 位：打开 APP 的入口是宫格上方那一行「最近打开」。

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Archive, ArrowDown, ArrowUp, AudioLines, Bot, Braces, ChevronDown, CloudUpload, Code2, Download, FileDown, FileText, Fingerprint, Globe, History, Home, Info, KeyRound, LayoutGrid, Link2, MessageCircle, Plus, Puzzle, Search, Settings, SlidersHorizontal, Trash2, UserCircle, Wrench } from "lucide-react";

import { IconGlyph } from "@/components/icon-glyph";
import { Toggle } from "@/components/ui/form";
import { ContentDialog } from "@/components/ui/modal";
import {
    ORB_FUNCTION_ITEMS,
    ORB_MAX_TOTAL,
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
import { APP_PAGE_GROUPS, getAppPageEntry } from "@/lib/app-page-entries";

type OrbMenuSettingsProps = {
    onNotice?: (message: string) => void;
};

export function OrbMenuSettings({ onNotice }: OrbMenuSettingsProps) {
    const config = useSyncExternalStore(subscribeOrbMenu, getOrbMenuConfig, getOrbMenuServerConfig);
    const [pickerOpen, setPickerOpen] = useState(false);
    // 页面底部那一大段说明改成「i」弹层：平时不占版面，需要时点开看
    const [hintOpen, setHintOpen] = useState(false);

    const usedCount = config.items.length;
    const full = usedCount >= ORB_MAX_TOTAL;
    // 已经加过的功能位：在挑选面板里置灰，避免重复添加
    const addedKinds = new Set(config.items.map(item => item.kind));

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

    const handleRemove = useCallback((item: OrbMenuItem) => {
        removeOrbItem(item.id);
        notify(`已移除「${orbItemLabel(item)}」`);
    }, [notify]);

    return (
        <div className="orb-settings-page flex flex-col gap-[18px] h-full">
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

            {/* 分组标题 + 右侧「i」：和设置主页 Tools 那一行同样的形式。
                用 .nv-group 包住「标题 + 列表」，标题到列表的 8px 由它统一给，
                不再靠标题自带边距 —— 各页间距才会完全一致。 */}
            <section className="nv-group">
                <div className="nv-group-head">
                    <h3 className="nv-group-label">九宫格内容（{usedCount}/{ORB_MAX_TOTAL}）</h3>
                    <button
                        type="button"
                        className="nv-group-action"
                        onClick={() => setHintOpen(true)}
                        aria-label="悬浮球使用说明"
                        title="悬浮球使用说明"
                    >
                        <Info size={14} strokeWidth={2} aria-hidden />
                    </button>
                </div>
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
                            {/* 功能位也允许删（早期版本是锁死的），删完可以用「添加功能」加回来 */}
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
                    点开在原地下方展开挑选项（只有功能，APP 走上方「最近打开」） */}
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
                                : `还能加 ${ORB_MAX_TOTAL - usedCount} 个功能`}
                        </span>
                    </span>
                    <span className="menu-right">
                        <ChevronDown size={18} className="orb-add-app-chevron" data-open={pickerOpen ? "" : undefined} />
                    </span>
                </button>

                {pickerOpen ? (
                    <div className="orb-app-picker">
                        {/* 按「功能原本住在哪」分组：设置里的归「设置」，聊天里的归「聊天」……
                            每组先一行灰色小字（左对齐），下面跟 4 个一行的按钮网格。
                            分组表与入口表都来自 lib/app-page-entries.ts，两边不会各说各话。 */}
                        {APP_PAGE_GROUPS.map(group => {
                            const entries = ORB_FUNCTION_ITEMS.filter(item => getAppPageEntry(item.kind)?.group === group.id);
                            if (entries.length === 0) return null;
                            return (
                                <div className="orb-picker-group" key={group.id}>
                                    <p className="orb-picker-label">{group.label}</p>
                                    <div className="orb-picker-grid">
                                        {entries.map(item => {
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
                                </div>
                            );
                        })}
                    </div>
                ) : null}
            </div>
            </section>

            {hintOpen && (
                <ContentDialog
                    title="悬浮球使用说明"
                    confirmLabel=""
                    cancelLabel="知道了"
                    onConfirm={() => setHintOpen(false)}
                    onCancel={() => setHintOpen(false)}
                >
                    <div className="orb-hint-body">
                        <p>
                            九宫格一共 {ORB_MAX_TOTAL} 格，只放功能，都能加、都能删、都能上下调序，
                            每种只能放一个（入口比格子多，先挑常用的放）。
                        </p>
                        <p>
                            「添加功能」里按功能原本所在的位置分了组：
                            「常用」有提示词、快捷操作、小卷助手、主桌面；
                            「设置」有 API 设置、预设、世界书、配置绑定、正则规则、用户身份、数据管理、
                            本地导出、云服务、工具箱、悬浮球设置；
                            「聊天」有扩展插件、后台记录、最近交流；「资源」有记忆库；
                            「音乐」有搜索音乐、桌面歌词；「主题」有全局 CSS。
                        </p>
                        <p>
                            「小卷助手」点一下直接把桌面上的 AI 助手小卷叫出来（只现身、不弹面板，
                            再点小卷本身才展开对话），桌面上没放「AI助手」组件时也能用。
                        </p>
                        <p>
                            删掉「主桌面」之后宫格里就没有一键回桌面的格子了，留意留一个。
                        </p>
                        <p>
                            「本地导出」点一下就直接跑一次完整备份（等同「设置 → 数据管理」里的「导出备份」），
                            导出时图标外面绕一圈顺时针进度环，成功后那一格的字变成绿色的「导出成功」（字号不变）；
                            手机上文件生成后还要再点一下这一格才算存下来（iOS 走系统分享，Android 走下载）。
                        </p>
                        <p>
                            「最近交流」会跳到你自己最近发过消息的聊天室（群聊也算），
                            宫格里那行灰字就是它现在指向的人。
                        </p>
                        <p>
                            记忆库那一格会自动提示状态：总结失败时文字会变成红色的「出错了」，
                            点进去看过一次就恢复成「记忆库」。
                        </p>
                        <p>
                            APP 不占宫格——宫格上方那一行「最近打开」会自动记最近 9 个打开过的应用，
                            横滑三页；内置应用和自定义应用都会记上，自定义应用显示它自己的图标，
                            卸载后记录自动清掉。
                        </p>
                    </div>
                </ContentDialog>
            )}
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
    if (item.kind === "presets") {
        return <Fingerprint size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "worldbook") {
        return <Globe size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "binding") {
        return <Link2 size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "regex") {
        return <Braces size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "identity") {
        return <UserCircle size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "chat-plugins") {
        return <Puzzle size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "chat-api-log") {
        return <History size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "memory") {
        // 「记忆库」原来用 Brain，和「记忆总结 API」那类图标撞脸，换成档案柜式的 Archive
        return <Archive size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "data-export") {
        return <Download size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "local-export") {
        return <FileDown size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "cloud-services") {
        return <CloudUpload size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "toolbox") {
        return <Wrench size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "theme-css") {
        return <Code2 size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "music-search") {
        return <Search size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "desktop-lyrics") {
        return <AudioLines size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "mascot-assistant") {
        return <Bot size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "recent-chat") {
        return <MessageCircle size={20} strokeWidth={2} aria-hidden />;
    }
    if (item.kind === "orb-settings") {
        return <Settings size={20} strokeWidth={2} aria-hidden />;
    }
    return <FileText size={20} strokeWidth={2} aria-hidden />;
}
