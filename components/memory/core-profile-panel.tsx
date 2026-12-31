"use client";

// components/memory/core-profile-panel.tsx
// 核心记忆（覆盖式核心认知档案）面板 —— 嵌在记忆库「核心记忆」页签里，
// 不新增任何独立入口：默认展示的就是「当前生效档案」，下方原有列表退为只读历史数据。

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { AlertCircle, Check, ChevronDown, Edit3, History, Lock, MoreHorizontal, RotateCcw, Trash2, Unlock, X } from "lucide-react";
// 搜索栏与长期记忆页共用同一个组件（不再自己画那个仿地址栏的装饰框）
import { MemorySearchBar } from "./memory-search-bar";
import { ConfirmDialog } from "@/components/ui/modal";
import { loadMemoryConfig, loadMemoryEntriesByType, saveMemoryEntry } from "@/lib/memory-storage";
import type { MemoryEntry } from "@/lib/memory-types";
import { stripMemoryStructuredSections } from "@/lib/memory-summarizer";
import { TRASH_META_KEYS, isEntryTrashed } from "@/lib/memory-trash";
import {
    CORE_CATEGORIES,
    CORE_CATEGORY_LABELS,
    DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    type CoreCategory,
    type CoreMemoryProgress,
    type CoreProfile,
    type CoreProfileVersion,
    addCoreEntryManually,
    buildCoreChangeView,
    buildCoreCapacityReport,
    commitCoreProfile,
    deleteCoreEntryManually,
    deleteCoreVersion,
    describeCoreChangeView,
    describeCoreUpdateStatus,
    formatCoreProfileForInjection,
    groupCoreEntries,
    listCoreVersions,
    loadCoreProfile,
    loadCoreProgress,
    loadLegacyCoreMigrationState,
    updateCoreEntryManually,
} from "@/lib/core-memory-profile";
import {
    getCoreRebuildResumeInfo,
    migrateLegacyCoreMemory,
    restoreCoreProfileVersion,
    runCoreMemoryRebuild,
} from "@/lib/core-memory-builder";
import {
    getCoreOpServerState,
    getCoreOpState,
    runCoreRebuildOp,
    runCoreUpdateOp,
    subscribeCoreOp,
} from "@/lib/core-memory-ops";

/**
 * 面板对外暴露的操作：记忆库底部羽毛按钮的菜单里直接调用这几个方法，
 * 面板内部不再摆按钮（4 个入口统一收进那个菜单）。
 */
export type CoreProfileActions = {
    /** 用尚未处理的长期记忆更新当前核心档案 */
    update: () => void;
    /** 完整重建（先弹确认，展示条数与预计调用次数） */
    rebuild: () => void;
    /** 打开/收起「新增一条认知」表单 */
    toggleAdd: () => void;
    /** 正在执行更新/重建（菜单项据此置灰） */
    busy: boolean;
    /** 更新/重建进行中的文字提示（如「第 2/5 批」） */
    busyLabel: string;
    /** 上次「完整重建」中途断了：菜单项文字改为「从头开始重建」（继续重建的入口在提示里） */
    rebuildResumable: boolean;
};

/** 页签 key：纯图标的「档案信息」页签 ＋ 五个认知分类 */
type CoreTab = "info" | CoreCategory;

type Props = {
    characterId: string;
    characterName: string;
    /** 数据变更后通知外层刷新（记忆列表/统计等） */
    onChanged?: () => void;
    showNotice?: (message: string) => void;
    /** 把面板的操作暴露给外层（羽毛菜单）调用 */
    actionsRef?: { current: CoreProfileActions | null };
};

const REASON_LABELS: Record<string, string> = {
    auto_update: "自动更新",
    manual_edit: "手动修改",
    manual_entry: "手动新增",
    manual_delete: "手动删除",
    restore: "恢复历史版本",
    migration: "迁移",
    rebuild: "完整重建",
};

/** 英文月份缩写 + 星期全名：核心记忆条目卡片左下角显示「Saturday, Nov 7」这种日期 */
const EN_MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const EN_WEEKDAY_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/** 把 ISO 时间格式化成「Saturday, Nov 7」；解析不了就返回空串（不显示） */
function formatCoreUpdatedDate(iso?: string): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return `${EN_WEEKDAY_FULL[d.getDay()]}, ${EN_MONTH_ABBR[d.getMonth()]} ${d.getDate()}`;
}

function formatTime(iso?: string): string {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso.slice(0, 16);
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 面板内的小号按钮：沿用 .ui-btn 的配色，但压到 chip 尺寸（每条认知不再占一整行大按钮） */
const miniBtnStyle: CSSProperties = {
    padding: "4px 10px",
    fontSize: 11,
    minHeight: 0,
    height: "auto",
    lineHeight: 1.5,
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
};

function MiniBtn({ onClick, disabled, outline, danger, children }: {
    onClick: () => void;
    disabled?: boolean;
    /** false = 主按钮样式（用于「保存」这类主操作） */
    outline?: boolean;
    /** true = 危险操作：文字与图标标红（「删除」） */
    danger?: boolean;
    children: ReactNode;
}) {
    return (
        <button
            type="button"
            className={`ui-btn ${outline === false ? "ui-btn-primary" : "ui-btn-outline"}`}
            style={danger ? { ...miniBtnStyle, color: "var(--c-danger, #e5484d)" } : miniBtnStyle}
            onClick={onClick}
            disabled={disabled}
        >
            {children}
        </button>
    );
}

/** 每条认知的「⋯」菜单：编辑 / 锁定 / 删除。按钮下方空间不够时自动朝上弹 */
function CoreEntryMenu({ locked, onEdit, onToggleLock, onDelete }: {
    locked: boolean;
    onEdit: () => void;
    onToggleLock: () => void;
    onDelete: () => void;
}) {
    const [open, setOpen] = useState(false);
    const [placement, setPlacement] = useState<"down" | "up">("down");
    const close = () => setOpen(false);

    return (
        <div className="core-entry-menu-wrap">
            <button
                type="button"
                className="core-entry-menu-btn"
                aria-label="编辑 / 锁定 / 删除"
                aria-expanded={open}
                onClick={event => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    // 菜单项 3 个 + 内边距 ≈ 140px：下方放不下就改朝上
                    setPlacement(window.innerHeight - rect.bottom < 150 ? "up" : "down");
                    setOpen(prev => !prev);
                }}
            >
                <MoreHorizontal size={16} strokeWidth={1.9} />
            </button>
            {open && (
                <>
                    <button type="button" className="core-entry-menu-backdrop" aria-label="关闭菜单" onClick={close} />
                    <div
                        className="core-entry-menu"
                        data-placement={placement}
                        onClick={event => event.stopPropagation()}
                    >
                        <button type="button" className="core-entry-menu-item" onClick={() => { close(); onEdit(); }}>
                            <Edit3 size={13} />
                            <span>编辑</span>
                        </button>
                        <button type="button" className="core-entry-menu-item" onClick={() => { close(); onToggleLock(); }}>
                            {locked ? <Unlock size={13} /> : <Lock size={13} />}
                            <span>{locked ? "解锁" : "锁定"}</span>
                        </button>
                        <button type="button" className="core-entry-menu-item is-danger" onClick={() => { close(); onDelete(); }}>
                            <Trash2 size={13} />
                            <span>删除</span>
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}

/**
 * 纯文字按钮（蓝色带下划线）：「点击查看」「展开 / 收起」这类。
 * 字号**不写死在样式里**——由所在行/自身 className 的 ts-* 决定；
 * 之前用 `font: inherit` 时父容器没有字号类，按钮会继承 body 默认字号（约 14px），
 * 比旁边的 ts-12 标题大一截，看起来没有层级。
 */
const textLinkStyle: CSSProperties = {
    background: "none",
    border: "none",
    padding: 0,
    margin: 0,
    fontFamily: "inherit",
    color: "#3b82f6",
    textDecoration: "underline",
    cursor: "pointer",
};

/**
 * 字号层级（全部用 app 的 ts-* 刻度，跟随「文字缩放」设置）：
 *   区标题  ts-14 + 粗体      —— 分类标题、历史版本
 *   正文    ts-13            —— 认知正文、版本号
 *   说明    ts-11 text-secondary —— 依据 N 条长期记忆、来源、日期
 *   按钮    ts-11（MiniBtn）  —— 编辑 / 锁定 / 删除 / 查看详情
 *   链接按钮 ts-12 / ts-11    —— 与所在行保持同级
 */

export function CoreProfilePanel({ characterId, characterName, onChanged, showNotice, actionsRef }: Props) {
    const [profile, setProfile] = useState<CoreProfile | null>(null);
    const [progress, setProgress] = useState<CoreMemoryProgress | null>(null);
    const [versions, setVersions] = useState<CoreProfileVersion[]>([]);
    const [legacyCount, setLegacyCount] = useState(0);
    const [migrated, setMigrated] = useState(false);
    // 更新 / 重建的运行状态放在模块级 store：切走页签（面板卸载）也不会丢，
    // 切回来还能看到「正在更新…」和结果提示（见 lib/core-memory-ops.ts）
    const opState = useSyncExternalStore(
        subscribeCoreOp,
        useCallback(() => getCoreOpState(characterId), [characterId]),
        getCoreOpServerState,
    );
    const opBusy = opState.kind !== "";
    /** 面板内的其它短操作（生成重建计划 / 迁移 / 恢复 / 保存） */
    const [localBusy, setLocalBusy] = useState<"" | "plan" | "migrate" | "restore" | "save">("");
    const busy = opBusy || Boolean(localBusy);
    const [message, setMessage] = useState("");
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingContent, setEditingContent] = useState("");
    const [editingCategory, setEditingCategory] = useState<CoreCategory>("others");
    const [adding, setAdding] = useState(false);
    const [newContent, setNewContent] = useState("");
    const [newCategory, setNewCategory] = useState<CoreCategory>("others");
    const [deleteTarget, setDeleteTarget] = useState<{ id: string; content: string } | null>(null);
    const [restoreTarget, setRestoreTarget] = useState<CoreProfileVersion | null>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [expandedVersion, setExpandedVersion] = useState<number | null>(null);
    /** 待确认删除的历史版本（单个） */
    const [deleteVersionTarget, setDeleteVersionTarget] = useState<CoreProfileVersion | null>(null);
    const [rebuildPlan, setRebuildPlan] = useState<{
        totalPending: number;
        batches: number;
        earliest: string;
        latest: string;
        resumable?: boolean;
        doneCount?: number;
        totalCount?: number;
        lastError?: string;
        /** true = 这次是「从头开始重建」（丢弃断点进度） */
        restart?: boolean;
    } | null>(null);
    /** 上次「完整重建」中断留下的续跑进度（决定菜单项显示「完整重建」还是「继续重建」） */
    const [resumeInfo, setResumeInfo] = useState(() => getCoreRebuildResumeInfo(characterId));
    /** 「依据X条长期记忆，点击查看」：当前展开依据的认知 id 与它的长期记忆正文 */
    const [evidenceOpenId, setEvidenceOpenId] = useState<string | null>(null);
    const [evidencePool, setEvidencePool] = useState<MemoryEntry[] | null>(null);
    const [evidenceLoading, setEvidenceLoading] = useState(false);

    const historyLimit = useMemo(() => {
        const cfg = loadMemoryConfig();
        return cfg.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT;
    }, [characterId]);

    const refresh = useCallback(async () => {
        if (!characterId) return;
        setProfile(loadCoreProfile(characterId));
        setProgress(loadCoreProgress(characterId));
        setVersions(listCoreVersions(characterId));
        const legacyState = loadLegacyCoreMigrationState(characterId);
        setMigrated(legacyState.migrated);
        const legacyEntries = (await loadMemoryEntriesByType(characterId, "core"))
            .filter(e => !isEntryTrashed(e) && e.metadata?.origin === "core_summary");
        setLegacyCount(legacyEntries.length);
        setResumeInfo(getCoreRebuildResumeInfo(characterId));
    }, [characterId]);

    useEffect(() => { void refresh(); }, [refresh]);

    useEffect(() => {
        const onUpdated = (ev: Event) => {
            const detail = (ev as CustomEvent).detail as { characterId?: string } | undefined;
            if (!detail?.characterId || detail.characterId === characterId) void refresh();
        };
        window.addEventListener("core-memory-updated", onUpdated);
        return () => window.removeEventListener("core-memory-updated", onUpdated);
    }, [characterId, refresh]);

    const entries = profile?.entries ?? [];
    const groups = useMemo(() => groupCoreEntries(entries), [entries]);
    /**
     * 页签当前选中项：null = 默认选第一个分类（「对他人的认识」）。
     * 除了五个分类，还有一个纯图标页签：info（档案信息）。
     */
    const [activeTabRaw, setActiveTabRaw] = useState<CoreTab | null>(null);
    const capacity = useMemo(() => {
        const cfg = loadMemoryConfig();
        return buildCoreCapacityReport(entries, cfg.coreMemoryMaxChars ?? 12000);
    }, [entries]);
    // 选中的分类可能因为删条目 / 改分类而消失 → 退回第一个有内容的分类（没有就退回信息页签）
    const resolvedTab: CoreTab = activeTabRaw === "info"
        ? "info"
        : (activeTabRaw && groups.some(g => g.category === activeTabRaw)
            ? activeTabRaw
            : (groups[0]?.category ?? "info"));
    const currentCategory: CoreCategory | null =
        resolvedTab === "info" ? null : resolvedTab;
    const currentGroup = currentCategory
        ? (groups.find(g => g.category === currentCategory) ?? null)
        : null;
    /** 分类页签里的搜索词（长期记忆页那种搜索栏）：只筛当前分类下的认知正文 */
    const [coreSearch, setCoreSearch] = useState("");
    const coreSearchQuery = coreSearch.trim().toLowerCase();
    /**
     * 当前分类下要显示的认知：有搜索词就先筛，然后一律按「最近更新」排在前面。
     * 只影响这一页的展示顺序 —— 存储层、注入顺序与历史版本的条目顺序都没动。
     * updatedAt 相同（同一批自动更新一起写进来的）再按 createdAt 倒序、id 兜底。
     */
    const currentGroupEntries = (() => {
        const list = currentGroup
            ? (coreSearchQuery
                ? currentGroup.entries.filter(entry => entry.content.toLowerCase().includes(coreSearchQuery))
                : currentGroup.entries)
            : [];
        return [...list].sort((a, b) =>
            (b.updatedAt || "").localeCompare(a.updatedAt || "")
            || (b.createdAt || "").localeCompare(a.createdAt || "")
            || a.id.localeCompare(b.id));
    })();

    const notify = (text: string) => {
        setMessage(text);
        showNotice?.(text);
    };

    const commitManual = (result: ReturnType<typeof updateCoreEntryManually>, okText: string) => {
        if (!result.ok) {
            notify(result.error);
            return;
        }
        const committed = commitCoreProfile(characterId, result.profile, result.version, historyLimit);
        if (!committed.ok) {
            notify(committed.error || "保存失败");
            return;
        }
        notify(okText);
        void refresh();
        onChanged?.();
    };

    // 更新 / 重建：真正的运行状态在模块级 store（lib/core-memory-ops.ts），
    // 切走页签、面板卸载也照常跑完；回来能接着看到进度与结论。
    const handleUpdate = async () => {
        if (busy) return;
        const res = await runCoreUpdateOp(characterId, characterName);
        showNotice?.(res.message);
        setMessage("");
        void refresh();
        onChanged?.();
    };

    /**
     * 生成重建计划（不发起模型调用）。
     * restart=true → 丢弃上次中断的进度，彻底从头重建（羽毛菜单的「从头开始重建」）；
     * restart=false → 有中断进度就去续跑，没有就是从头（提示里的「继续重建核心记忆」）。
     */
    const handleRebuildPlan = async (restart = false) => {
        if (busy) return;
        setLocalBusy("plan");
        try {
            const res = await runCoreMemoryRebuild(characterId, characterName, { planOnly: true, restart });
            if (!res.success || !res.plan) {
                notify(res.error || "无法生成重建计划");
                return;
            }
            setRebuildPlan({ ...res.plan, restart });
        } finally {
            setLocalBusy("");
        }
    };

    const handleRebuildConfirm = async () => {
        if (busy) return;
        const restart = Boolean(rebuildPlan?.restart);
        setRebuildPlan(null);
        const res = await runCoreRebuildOp(characterId, characterName, { restart });
        showNotice?.(res.message);
        setMessage("");
        void refresh();
        onChanged?.();
    };

    const handleMigrate = async () => {
        if (busy) return;
        setLocalBusy("migrate");
        try {
            const res = await migrateLegacyCoreMemory(characterId);
            notify(res.success ? (res.message || "迁移完成") : (res.error || "迁移失败"));
        } finally {
            setLocalBusy("");
            void refresh();
            onChanged?.();
        }
    };

    const handleRestoreConfirm = async () => {
        const target = restoreTarget;
        setRestoreTarget(null);
        if (!target) return;
        setLocalBusy("restore");
        try {
            const res = await restoreCoreProfileVersion(characterId, target.version);
            notify(res.success
                ? `已把 v${target.version} 的内容恢复为当前核心记忆（新版本 v${res.newVersion}，历史版本全部保留）`
                : (res.error || "恢复失败"));
        } finally {
            setLocalBusy("");
            void refresh();
            onChanged?.();
        }
    };

    // 把操作交给外层（底部羽毛按钮菜单）调用：面板里不再摆这 4 个按钮
    useEffect(() => {
        if (!actionsRef) return;
        actionsRef.current = {
            update: () => { void handleUpdate(); },
            // 菜单里的这一项永远是「从头开始重建」：有断点进度也丢掉，从头再来
            rebuild: () => { void handleRebuildPlan(true); },
            toggleAdd: () => setAdding(open => !open),
            busy: Boolean(busy),
            busyLabel: opState.kind === "rebuild"
                ? (opState.label || "重建中...")
                : (opState.kind === "update" ? (opState.label || "更新中...") : ""),
            rebuildResumable: resumeInfo.resumable,
        };
        return () => { actionsRef.current = null; };
    });

    /** 展开/收起某条认知「依据的长期记忆」 */
    const toggleEvidence = async (entryId: string) => {
        if (evidenceOpenId === entryId) {
            setEvidenceOpenId(null);
            return;
        }
        setEvidenceOpenId(entryId);
        if (evidencePool !== null) return;
        setEvidenceLoading(true);
        try {
            const all = await loadMemoryEntriesByType(characterId, "long_term");
            setEvidencePool(all.filter(e => !isEntryTrashed(e)));
        } finally {
            setEvidenceLoading(false);
        }
    };

    const startEdit = (id: string, content: string, category: CoreCategory) => {
        setEditingId(id);
        setEditingContent(content);
        setEditingCategory(category);
    };

    const saveEdit = () => {
        if (!profile || !editingId) return;
        const content = editingContent.trim();
        if (!content) {
            notify("认知正文不能为空");
            return;
        }
        const result = updateCoreEntryManually(profile, editingId, { content, category: editingCategory }, historyLimit);
        setEditingId(null);
        commitManual(result, "已保存修改（生成新版本，可随时恢复旧版本）");
    };

    const submitAdd = () => {
        if (!profile) {
            notify("请先迁移或更新一次核心记忆，建立档案后再新增");
            return;
        }
        const content = newContent.trim();
        if (!content) {
            notify("认知正文不能为空");
            return;
        }
        const result = addCoreEntryManually(profile, { category: newCategory, content }, historyLimit);
        setNewContent("");
        setAdding(false);
        commitManual(result, "已新增一条认知");
    };

    const confirmDelete = async () => {
        const target = deleteTarget;
        setDeleteTarget(null);
        if (!target || !profile) return;
        const removed = profile.entries.find(e => e.id === target.id);
        const result = deleteCoreEntryManually(profile, target.id, historyLimit);
        if (!result.ok) {
            notify(result.error || "删除失败");
            return;
        }
        // 同时往「最近删除」里落一份软删除副本：核心档案的条目原先只是从档案里移除，
        // 从不进回收站，删掉就再也找不回来。现在写一条已删除的 core 记忆
        // （origin 标成 core_profile_entry），「最近删除」页就能看到它，
        // 并且能「恢复」——恢复时把它加回当前核心档案、删掉这条副本。
        if (removed) {
            const now = new Date().toISOString();
            const trashedEntry: MemoryEntry = {
                id: `core_profile_deleted_${removed.id}_${Date.now()}`,
                characterId,
                sourceApp: "chat",
                type: "core",
                content: removed.content,
                importance: 0.95,
                createdAt: removed.createdAt || now,
                updatedAt: now,
                metadata: {
                    origin: "core_profile_entry",
                    coreEntryId: removed.id,
                    coreCategory: removed.category,
                    evidenceIds: [...(removed.evidenceIds ?? [])],
                    [TRASH_META_KEYS.at]: now,
                    [TRASH_META_KEYS.by]: "user",
                    [TRASH_META_KEYS.reason]: "从核心记忆中删除",
                },
            };
            try {
                await saveMemoryEntry(trashedEntry);
            } catch {
                // 回收站副本写失败不该挡住删除本身
            }
        }
        commitManual(result, "已删除该条认知（可在「最近删除」里找回）");
    };

    const toggleLock = (id: string, locked: boolean) => {
        if (!profile) return;
        const result = updateCoreEntryManually(profile, id, { locked }, historyLimit);
        commitManual(result, locked ? "已锁定：自动更新不会再修改或删除这条认知" : "已解锁");
    };

    /** 手动删掉一个历史版本（当前档案与其余历史版本不动） */
    const confirmDeleteVersion = () => {
        const target = deleteVersionTarget;
        setDeleteVersionTarget(null);
        if (!target) return;
        const res = deleteCoreVersion(characterId, target.version);
        if (!res.ok) {
            notify(res.error || "删除历史版本失败");
            return;
        }
        if (expandedVersion === target.version) setExpandedVersion(null);
        notify(`已删除历史版本 v${target.version}（当前核心记忆与长期记忆不受影响）`);
        void refresh();
    };

    const statusLine = () => {
        if (!profile || profile.version === 0) {
            return legacyCount > 0 && !migrated
                ? `当前仍在使用旧版追加式核心记忆（${legacyCount} 条），建议先迁移。`
                : "还没有核心记忆档案：先更新一次，或从长期记忆完整重建。";
        }
        if (progress?.lastStatus === "failed") {
            return `${describeCoreUpdateStatus("failed").message}${progress.lastError ? `（${progress.lastError}）` : ""}`;
        }
        if (progress?.lastStatus === "success_no_change") return describeCoreUpdateStatus("success_no_change").message;
        if (progress?.lastStatus === "success") return describeCoreUpdateStatus("success").message;
        return "尚未更新过。";
    };

    return (
        // 最外层不再套一个 g-card：每个页签一张卡片，内容直接排在「核心」页签的滚动区里
        <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
            {/* 「新增一条认知」不再在列表上方摊一块内联表单：和编辑一样走底部弹窗
                （见文件末尾，壳与长期记忆的手动编辑弹窗是同一套） */}

            {/* 分类页签：纯文字按钮，选中项只用「文字加粗加深 + 底部一根短杠」标记，
                不再是浏览器标签页那套（没有 × 装饰、没有和卡片接在一起的圆角）。
                第一个页签是「档案信息」（版本 / 字数 / 状态 / 各种提示），后面是五个认知分类。
                历史版本仍然是下方单独的卡片。默认选中的是第一个分类「对他人的认识」。 */}
            <div className="core-cat-block">
                <div className="core-cat-tabs" role="tablist" aria-label="核心记忆">
                    {/* 档案信息 */}
                    <button
                        type="button"
                        role="tab"
                        className="core-cat-tab"
                        aria-selected={resolvedTab === "info"}
                        data-active={resolvedTab === "info" ? "" : undefined}
                        onClick={() => setActiveTabRaw("info")}
                    >
                        档案信息
                    </button>
                    {groups.map(group => (
                        <button
                            key={group.category}
                            type="button"
                            role="tab"
                            className="core-cat-tab"
                            aria-selected={resolvedTab === group.category}
                            data-active={resolvedTab === group.category ? "" : undefined}
                            onClick={() => setActiveTabRaw(group.category)}
                        >
                            {group.label}
                        </button>
                    ))}
                </div>

                {/* 档案信息页签：版本 / 字数 / 上次更新 / 状态 / 各种提示 */}
                {resolvedTab === "info" && (
                    <div className="g-card core-cat-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="ts-13">
                            <span className="text-secondary">当前版本：</span>
                            {profile && profile.version > 0 ? `v${profile.version}` : "—"}
                        </div>
                        <div className="ts-13">
                            <span className="text-secondary">字数统计：</span>
                            {capacity.chars}/{capacity.maxChars}
                        </div>
                        <div className="ts-13">
                            <span className="text-secondary">认知总计：</span>
                            {entries.length}
                        </div>
                        <div className="ts-13">
                            <span className="text-secondary">上次更新：</span>
                            {progress?.lastSuccessfulGenerationAt ? formatTime(progress.lastSuccessfulGenerationAt) : "—"}
                        </div>
                        {opBusy && (
                            <div className="ts-11 text-secondary">
                                {opState.kind === "rebuild"
                                    ? (opState.label || "正在完整重建...")
                                    : (opState.label || "正在更新核心记忆...")}
                            </div>
                        )}
                        <div className="ts-11 text-secondary">{statusLine()}</div>
                        {entries.length === 0 && (
                            <div className="ts-12 text-secondary">
                                当前核心记忆为空。这不是错误 —— 核心记忆只记录真正有持续影响的认识。
                            </div>
                        )}
                        {capacity.overLimit && (
                            <div className="ts-11" style={{ color: "var(--color-warning, #b45309)" }}>
                                档案已超过目标容量（约 {capacity.chars} 字 / 上限 {capacity.maxChars} 字）：系统不会自动截断，
                                建议删掉已失效的条目或合并重复条目。
                            </div>
                        )}
                        {resumeInfo.resumable && !opBusy && (
                            <div className="ts-11 text-secondary" style={{ padding: 8, border: "1px dashed rgba(128,128,128,.35)", borderRadius: 8 }}>
                                上次「完整重建」中断在 {resumeInfo.doneCount}/{resumeInfo.totalCount} 条。
                                {resumeInfo.lastError ? `（${resumeInfo.lastError}）` : ""}
                                <div style={{ marginTop: 4 }}>
                                    已跑完的批次不会重复消耗：
                                    <button
                                        type="button"
                                        className="ts-11"
                                        style={{ ...textLinkStyle, marginLeft: 4 }}
                                        onClick={() => void handleRebuildPlan(false)}
                                    >
                                        继续重建核心记忆
                                    </button>
                                    <span>（羽毛菜单里的「从头开始重建」会丢弃进度重新来过）</span>
                                </div>
                            </div>
                        )}
                        {legacyCount > 0 && !migrated && (
                            <div className="ts-11 text-secondary" style={{ padding: 8, border: "1px dashed rgba(128,128,128,.35)", borderRadius: 8 }}>
                                还有 {legacyCount} 条旧版「按周期追加」的核心记忆正在参与角色注入。
                                <button className="ui-chip" style={{ marginLeft: 8, padding: "3px 8px", fontSize: 11 }} onClick={() => void handleMigrate()} disabled={busy}>
                                    {localBusy === "migrate" ? "迁移中..." : "迁移为只读历史"}
                                </button>
                                <div style={{ marginTop: 4 }}>
                                    迁移只建立新档案并把旧记录转为只读历史，不会删除旧数据；需要重建认知可以用右上角羽毛按钮里的「完整重建」。
                                </div>
                            </div>
                        )}
                        {legacyCount > 0 && migrated && (
                            <div className="ts-11 text-secondary">
                                已迁移：{legacyCount} 条旧版核心记忆已转为只读历史，不再参与角色扮演注入。
                            </div>
                        )}
                        {(opState.message || message) && (
                            <div className="ts-11 text-secondary">{opState.message || message}</div>
                        )}
                    </div>
                )}

                {currentGroup && (
                        // 选中的分类：上方是与长期记忆共用的搜索栏（MemorySearchBar），
                        // 下面每条认知各自一张卡片（不再挤在同一张卡片里用分割线分）
                        <>
                            <MemorySearchBar
                                value={coreSearch}
                                onChange={setCoreSearch}
                                placeholder="搜索这个分类下的认知..."
                            />
                            <div className="core-entry-list">
                                {currentGroupEntries.map(entry => {
                                    const evidenceEntries = evidenceOpenId === entry.id
                                        ? (evidencePool ?? []).filter(e => entry.evidenceIds.includes(e.id))
                                        : [];
                                    return (
                                        <div key={entry.id} className="g-card core-entry-card">
                                            {/* 编辑走底部弹窗（见文件末尾），卡片里始终只显示正文 */}
                                                    {/* 认知正文本身就是展开依据的开关：点条目展开/收起它依据的长期记忆 */}
                                                    <div
                                                        className="ts-13 core-entry-body"
                                                        role="button"
                                                        tabIndex={0}
                                                        aria-expanded={evidenceOpenId === entry.id}
                                                        onClick={() => void toggleEvidence(entry.id)}
                                                        onKeyDown={e => {
                                                            if (e.key === "Enter" || e.key === " ") {
                                                                e.preventDefault();
                                                                void toggleEvidence(entry.id);
                                                            }
                                                        }}
                                                    >
                                                        {entry.content}
                                                        {entry.locked ? <Lock size={11} style={{ marginLeft: 6, opacity: 0.6 }} /> : null}
                                                    </div>
                                                    {/* 依据长期记忆折叠区：紧跟在条目正文下方展开（不是日期行下方）。
                                                        第一行显示条数，下面每条之间用细分割线隔开 */}
                                                    {evidenceOpenId === entry.id && (
                                                        <div className="core-evidence">
                                                            <div className="core-evidence-count ts-11 text-secondary">
                                                                依据 {entry.evidenceIds.length} 条长期记忆
                                                            </div>
                                                            {evidenceLoading ? (
                                                                <div className="core-evidence-item ts-11 text-secondary">加载中...</div>
                                                            ) : evidenceEntries.length === 0 ? (
                                                                <div className="core-evidence-item ts-11 text-secondary">
                                                                    {entry.evidenceIds.length === 0 ? "这条认知暂无依据的长期记忆。" : "找不到对应的长期记忆（可能已被删除）。"}
                                                                </div>
                                                            ) : evidenceEntries.map(ev => (
                                                                <div key={ev.id} className="core-evidence-item ts-11 text-secondary">
                                                                    {stripMemoryStructuredSections(ev.content) || ev.content}
                                                                </div>
                                                            ))}
                                                        </div>
                                                    )}
                                                    {/* 底部一行：左边是这条认知最近更新的日期（Saturday, Nov 7），
                                                        右边是「⋯」菜单（编辑 / 锁定 / 删除都收在菜单里）。
                                                        这一行上面有一条与卡片等宽的细分割线（CSS 用负外边距拉满） */}
                                                    <div className="core-entry-actions">
                                                        <span className="core-entry-updated ts-11 text-secondary">
                                                            {formatCoreUpdatedDate(entry.updatedAt)}
                                                        </span>
                                                        <CoreEntryMenu
                                                            locked={Boolean(entry.locked)}
                                                            onEdit={() => startEdit(entry.id, entry.content, entry.category)}
                                                            onToggleLock={() => toggleLock(entry.id, !entry.locked)}
                                                            onDelete={() => setDeleteTarget({ id: entry.id, content: entry.content })}
                                                        />
                                                    </div>
                                        </div>
                                    );
                                })}
                            </div>
                            {currentGroupEntries.length === 0 && (
                                <div className="g-card core-entry-card ts-12 text-secondary">
                                    {coreSearchQuery
                                        ? `没有匹配「${coreSearch.trim()}」的认知条目。`
                                        : "这个分类下还没有认知条目。"}
                                </div>
                            )}
                        </>
                )}

            </div>

            {/* 历史版本：单独一张卡片，只在「档案信息」页签显示；卡片内各版本用细分割线隔开 */}
            {resolvedTab === "info" && (
            <div className="g-card" style={{ padding: 12, display: "flex", flexDirection: "column" }}>
                {/* 原来标题右侧的「清空」「展开」两个纯文字按钮删掉了（太容易误触）：
                    改成点整行「历史版本」就展开 / 收起，右侧只留一个方向箭头做提示 */}
                <button
                    type="button"
                    className="core-history-head"
                    aria-expanded={historyOpen}
                    onClick={() => setHistoryOpen(open => !open)}
                >
                    <span className="ts-14 core-history-title">
                        <History size={14} strokeWidth={1.9} />
                        历史版本
                    </span>
                    <ChevronDown
                        size={16}
                        strokeWidth={1.8}
                        className="core-history-chevron"
                        data-open={historyOpen ? "" : undefined}
                        aria-hidden="true"
                    />
                </button>
                {historyOpen && (
                <div style={{ display: "flex", flexDirection: "column", marginTop: 6 }}>
                    {versions.length === 0
                        ? <div className="ts-12 text-secondary">还没有历史版本。</div>
                        : versions.map((v, idx) => {
                            const view = buildCoreChangeView(v);
                            const expanded = expandedVersion === v.version;
                            return (
                                <div
                                    key={v.version}
                                    style={{
                                        padding: "8px 0",
                                        borderTop: idx === 0 ? "none" : "1px solid rgba(128,128,128,.18)",
                                    }}
                                >
                                    <div className="ts-13">
                                        <span className="text-secondary">版本号：</span>v{v.version}
                                    </div>
                                    <div className="ts-11 text-secondary">来源：{REASON_LABELS[v.reason] ?? v.reason}</div>
                                    <div className="ts-11 text-secondary">更新/重建日期：{formatTime(v.createdAt)}</div>
                                    <div className="ts-11 text-secondary">
                                        变动情况：增 {v.changeCounts?.added ?? 0} / 改 {v.changeCounts?.updated ?? 0} / 删 {v.changeCounts?.deleted ?? 0}
                                    </div>
                                    {v.note && <div className="ts-11 text-secondary">{v.note}</div>}
                                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                                        <MiniBtn onClick={() => setExpandedVersion(expanded ? null : v.version)}>
                                            {expanded ? "收起详情" : "查看详情"}
                                        </MiniBtn>
                                        {profile && v.version !== profile.version && (
                                            <MiniBtn onClick={() => setRestoreTarget(v)} disabled={!!busy}>
                                                <RotateCcw size={12} />恢复此版本
                                            </MiniBtn>
                                        )}
                                        <MiniBtn danger onClick={() => setDeleteVersionTarget(v)} disabled={!!busy}>
                                            <Trash2 size={12} />删除
                                        </MiniBtn>
                                    </div>
                                    {expanded && (
                                        <div style={{ marginTop: 6 }}>
                                            <div className="ts-11 text-secondary">
                                                本次涉及长期记忆：{v.timeSpan || "—"}
                                                {v.processedMemoryIds?.length ? `（${v.processedMemoryIds.length} 条）` : ""}
                                            </div>
                                            {!view.isEmpty && (
                                                <pre className="ts-11" style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>
                                                    {describeCoreChangeView(view)}
                                                </pre>
                                            )}
                                            <div className="ts-11 text-secondary" style={{ marginTop: 6 }}>该版本完整快照：</div>
                                            <pre className="ts-11" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>
                                                {formatCoreProfileForInjection(v.entries) || "（空）"}
                                            </pre>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                </div>
                )}
            </div>
            )}

            {/* ── 编辑 / 新增核心认知的弹窗 ──
                外壳与长期记忆的「手动编辑记忆」弹窗是同一套（.modal-overlay-bottom +
                .modal-sheet.mem-edit-sheet + 同一个 header / body / 底部主按钮），
                交互一致：左上角 × 取消、右上角 ✓ 或底部按钮保存、点遮罩收起。
                字段只留核心认知真正有的两个：分类、认知正文 —— 事件日期 / 重要性 /
                检索关键词 / 记忆清洗 是长期记忆（MemoryEntry）才有的东西，这里不带。
                保存仍然走 updateCoreEntryManually / addCoreEntryManually + commitCoreProfile。 */}
            {(editingId || adding) && (() => {
                const isEdit = Boolean(editingId);
                const content = isEdit ? editingContent : newContent;
                const category = isEdit ? editingCategory : newCategory;
                const canSave = content.trim().length > 0;
                const setContent = (value: string) => (isEdit ? setEditingContent(value) : setNewContent(value));
                const setCategory = (value: CoreCategory) => (isEdit ? setEditingCategory(value) : setNewCategory(value));
                const closeSheet = () => {
                    if (isEdit) {
                        setEditingId(null);
                        return;
                    }
                    setAdding(false);
                    setNewContent("");
                };
                const submitSheet = () => {
                    if (!canSave) return;
                    if (isEdit) saveEdit();
                    else submitAdd();
                };
                return (
                    <div
                        className="modal-overlay modal-overlay-bottom"
                        data-ui="modal"
                        onClick={closeSheet}
                    >
                        <div
                            className="modal-sheet mem-edit-sheet"
                            data-ui="modal-sheet"
                            onClick={event => event.stopPropagation()}
                        >
                            <div className="modal-header" data-ui="modal-header">
                                <button
                                    type="button"
                                    className="modal-header-btn modal-header-btn-muted"
                                    onClick={closeSheet}
                                >
                                    <X size={18} />
                                </button>
                                <h3 className="modal-title">{isEdit ? "编辑核心认知" : "新增核心认知"}</h3>
                                <button
                                    type="button"
                                    className="modal-header-btn modal-header-btn-action"
                                    onClick={submitSheet}
                                    disabled={!canSave}
                                >
                                    <Check size={18} />
                                </button>
                            </div>
                            <div className="modal-body mem-edit-body" data-ui="modal-body">
                                <div className="core-edit-sheet-field">
                                    <span className="ts-11 text-secondary">分类</span>
                                    <select
                                        className="ui-select ts-12"
                                        value={category}
                                        onChange={event => setCategory(event.target.value as CoreCategory)}
                                    >
                                        {CORE_CATEGORIES.map(c => (
                                            <option key={c} value={c}>{CORE_CATEGORY_LABELS[c]}</option>
                                        ))}
                                    </select>
                                </div>
                                <textarea
                                    className="ui-textarea mem-edit-textarea"
                                    value={content}
                                    placeholder={`例如：${characterName}不打算再替别人决定自己的事。`}
                                    onChange={event => setContent(event.target.value)}
                                />
                                <div className="mem-edit-footer">
                                    <span>{content.trim().length} 字</span>
                                </div>
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-primary mem-edit-save-btn"
                                    onClick={submitSheet}
                                    disabled={!canSave}
                                >
                                    {isEdit ? "保存修改" : "保存认知"}
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* 确认框 */}
            {deleteTarget && (
                <ConfirmDialog
                    title="删除这条认知？"
                    message={`将从当前核心记忆中移除：\n${deleteTarget.content}\n\n历史版本仍然保留，可随时恢复；长期记忆不受影响。`}
                    onConfirm={confirmDelete}
                    onCancel={() => setDeleteTarget(null)}
                />
            )}
            {restoreTarget && (
                <ConfirmDialog
                    title={`恢复 v${restoreTarget.version}？`}
                    message="所选版本的内容会复制成一个新的当前版本，之后的历史版本全部保留；长期记忆的处理进度不会回退（不会重新跑一遍旧总结）。"
                    onConfirm={() => void handleRestoreConfirm()}
                    onCancel={() => setRestoreTarget(null)}
                />
            )}
            {deleteVersionTarget && (
                <ConfirmDialog
                    title={`删除历史版本 v${deleteVersionTarget.version}？`}
                    message={`将只删掉这一个历史快照（${REASON_LABELS[deleteVersionTarget.reason] ?? deleteVersionTarget.reason} · ${formatTime(deleteVersionTarget.createdAt)}）。\n\n当前生效的核心记忆、其他历史版本与长期记忆都不受影响；删除后无法恢复。`}
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="删除"
                    onConfirm={confirmDeleteVersion}
                    onCancel={() => setDeleteVersionTarget(null)}
                />
            )}
            {rebuildPlan && (
                rebuildPlan.resumable ? (
                    <ConfirmDialog
                        title="继续重建核心记忆？"
                        message={`上次已经处理了 ${rebuildPlan.doneCount ?? 0}/${rebuildPlan.totalCount ?? 0} 条长期记忆，这次只跑剩下的 ${rebuildPlan.totalPending} 条（约 ${rebuildPlan.batches} 次模型调用）。\n\n已处理过的批次不会重复消耗；原核心记忆在重建完成前始终保持可用。`}
                        onConfirm={() => void handleRebuildConfirm()}
                        onCancel={() => setRebuildPlan(null)}
                    />
                ) : (
                    <ConfirmDialog
                        title={rebuildPlan.restart && resumeInfo.resumable ? "从头开始重建核心记忆？" : "完整重建核心记忆？"}
                        message={`将按时间顺序分批重建：共 ${rebuildPlan.totalPending} 条长期记忆，约需 ${rebuildPlan.batches} 次模型调用（${rebuildPlan.earliest} ~ ${rebuildPlan.latest}）。`
                            + (rebuildPlan.restart && resumeInfo.resumable
                                ? `\n\n注意：上次中断的进度（已处理 ${resumeInfo.doneCount}/${resumeInfo.totalCount} 条）会被丢弃，已跑过的批次需要重新消耗。`
                                : "")
                            + "\n\n重建期间当前核心记忆仍可正常使用；中途失败会保留已完成进度，可点「继续重建核心记忆」接着跑，原档案不受影响。"}
                        onConfirm={() => void handleRebuildConfirm()}
                        onCancel={() => setRebuildPlan(null)}
                    />
                )
            )}
        </div>
    );
}
