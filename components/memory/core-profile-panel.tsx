"use client";

// components/memory/core-profile-panel.tsx
// 核心记忆（覆盖式核心认知档案）面板 —— 嵌在记忆库「核心记忆」页签里，
// 不新增任何独立入口：默认展示的就是「当前生效档案」，下方原有列表退为只读历史数据。

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Edit3, History, Lock, Plus, RotateCcw, Trash2, Unlock, X, Zap } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/modal";
import { loadMemoryConfig, loadMemoryEntriesByType } from "@/lib/memory-storage";
import { isEntryTrashed } from "@/lib/memory-trash";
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
    migrateLegacyCoreMemory,
    restoreCoreProfileVersion,
    runCoreMemoryPipeline,
    runCoreMemoryRebuild,
} from "@/lib/core-memory-builder";

type Props = {
    characterId: string;
    characterName: string;
    /** 数据变更后通知外层刷新（记忆列表/统计等） */
    onChanged?: () => void;
    showNotice?: (message: string) => void;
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

function formatTime(iso?: string): string {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso.slice(0, 16);
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function CoreProfilePanel({ characterId, characterName, onChanged, showNotice }: Props) {
    const [profile, setProfile] = useState<CoreProfile | null>(null);
    const [progress, setProgress] = useState<CoreMemoryProgress | null>(null);
    const [versions, setVersions] = useState<CoreProfileVersion[]>([]);
    const [legacyCount, setLegacyCount] = useState(0);
    const [migrated, setMigrated] = useState(false);
    const [busy, setBusy] = useState<"" | "update" | "rebuild" | "migrate" | "restore" | "save">("");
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
    const [rebuildPlan, setRebuildPlan] = useState<{ totalPending: number; batches: number; earliest: string; latest: string } | null>(null);
    const [rebuildProgress, setRebuildProgress] = useState("");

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
    const capacity = useMemo(() => {
        const cfg = loadMemoryConfig();
        return buildCoreCapacityReport(entries, cfg.coreMemoryMaxChars ?? 1200);
    }, [entries]);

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

    const handleUpdate = async () => {
        if (busy) return;
        setBusy("update");
        try {
            const res = await runCoreMemoryPipeline(characterId, characterName);
            if (!res.success) {
                notify(res.error || "更新失败，原有核心记忆未受影响");
            } else if (res.statusKind === "skipped_no_pending") {
                notify(describeCoreUpdateStatus("skipped_no_pending").message);
            } else if (res.skippedNoChange) {
                notify(describeCoreUpdateStatus("success_no_change").message);
            } else {
                notify(describeCoreUpdateStatus("success", { added: res.added, updated: res.updated, deleted: res.deleted }).message
                    + (res.capacityWarning ? `（${res.capacityWarning}）` : ""));
            }
        } finally {
            setBusy("");
            void refresh();
            onChanged?.();
        }
    };

    const handleRebuildPlan = async () => {
        if (busy) return;
        setBusy("rebuild");
        try {
            const res = await runCoreMemoryRebuild(characterId, characterName, { planOnly: true });
            if (!res.success || !res.plan) {
                notify(res.error || "无法生成重建计划");
                return;
            }
            setRebuildPlan(res.plan);
        } finally {
            setBusy("");
        }
    };

    const handleRebuildConfirm = async () => {
        if (busy) return;
        setRebuildPlan(null);
        setBusy("rebuild");
        setRebuildProgress("");
        try {
            const res = await runCoreMemoryRebuild(characterId, characterName, {
                onProgress: p => setRebuildProgress(`第 ${p.doneBatches}/${p.totalBatches} 批（${p.processedCount} 条长期记忆）`),
            });
            notify(res.success
                ? `完整重建完成：共 ${res.rebuiltEntries} 条认知（${res.batches} 批）`
                : (res.error || "重建失败，原有核心记忆未受影响"));
        } finally {
            setBusy("");
            setRebuildProgress("");
            void refresh();
            onChanged?.();
        }
    };

    const handleMigrate = async () => {
        if (busy) return;
        setBusy("migrate");
        try {
            const res = await migrateLegacyCoreMemory(characterId);
            notify(res.success ? (res.message || "迁移完成") : (res.error || "迁移失败"));
        } finally {
            setBusy("");
            void refresh();
            onChanged?.();
        }
    };

    const handleRestoreConfirm = async () => {
        const target = restoreTarget;
        setRestoreTarget(null);
        if (!target) return;
        setBusy("restore");
        try {
            const res = await restoreCoreProfileVersion(characterId, target.version);
            notify(res.success
                ? `已把 v${target.version} 的内容恢复为当前核心记忆（新版本 v${res.newVersion}，历史版本全部保留）`
                : (res.error || "恢复失败"));
        } finally {
            setBusy("");
            void refresh();
            onChanged?.();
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

    const confirmDelete = () => {
        const target = deleteTarget;
        setDeleteTarget(null);
        if (!target || !profile) return;
        const result = deleteCoreEntryManually(profile, target.id, historyLimit);
        commitManual(result, "已删除该条认知（历史版本里仍可查看）");
    };

    const toggleLock = (id: string, locked: boolean) => {
        if (!profile) return;
        const result = updateCoreEntryManually(profile, id, { locked }, historyLimit);
        commitManual(result, locked ? "已锁定：自动更新不会再修改或删除这条认知" : "已解锁");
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
        <div className="g-card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            {/* 顶部：当前档案概况 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div className="menu-label-group">
                    <span className="menu-label" style={{ fontWeight: 700 }}>
                        当前核心记忆{profile && profile.version > 0 ? ` · v${profile.version}` : ""}
                    </span>
                    <span className="ts-11 text-secondary">
                        {entries.length} 条认知 · 约 {capacity.chars}/{capacity.maxChars} 字
                        {progress?.lastSuccessfulGenerationAt ? ` · 上次更新 ${formatTime(progress.lastSuccessfulGenerationAt)}` : ""}
                    </span>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => void handleUpdate()} disabled={!!busy}>
                        <Zap size={12} className="mr-1" />
                        {busy === "update" ? "更新中..." : "用新长期记忆更新"}
                    </button>
                    <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => void handleRebuildPlan()} disabled={!!busy}>
                        <History size={12} className="mr-1" />
                        {busy === "rebuild" ? (rebuildProgress || "重建中...") : "完整重建"}
                    </button>
                </div>
            </div>

            {/* 状态 / 容量提醒 */}
            <div className="ts-11 text-secondary">{statusLine()}</div>
            {capacity.overLimit && (
                <div className="ts-11" style={{ color: "var(--color-warning, #b45309)" }}>
                    档案已超过目标容量（约 {capacity.chars} 字 / 上限 {capacity.maxChars} 字）：系统不会自动截断，
                    建议删掉已失效的条目或合并重复条目。
                </div>
            )}

            {/* 未迁移的旧版记录提示（保留旧数据，绝不静默删） */}
            {legacyCount > 0 && !migrated && (
                <div className="ts-11 text-secondary" style={{ padding: 8, border: "1px dashed rgba(128,128,128,.35)", borderRadius: 8 }}>
                    还有 {legacyCount} 条旧版「按周期追加」的核心记忆正在参与角色注入。
                    <button className="ui-chip" style={{ marginLeft: 8, padding: "3px 8px", fontSize: 11 }} onClick={() => void handleMigrate()} disabled={!!busy}>
                        {busy === "migrate" ? "迁移中..." : "迁移为只读历史"}
                    </button>
                    <div style={{ marginTop: 4 }}>
                        迁移只建立新档案并把旧记录转为只读历史，不会删除旧数据；需要重建认知可以用上面的「完整重建」。
                    </div>
                </div>
            )}
            {legacyCount > 0 && migrated && (
                <div className="ts-11 text-secondary">
                    已迁移：{legacyCount} 条旧版核心记忆已转为只读历史（列表在下方），不再参与角色扮演注入。
                </div>
            )}

            {message && <div className="ts-11 text-secondary">{message}</div>}

            {/* 当前档案正文：按分类展示 */}
            {entries.length === 0 ? (
                <div className="ts-12 text-secondary">
                    当前核心记忆为空。这不是错误 —— 核心记忆只记录真正有持续影响的认识。
                </div>
            ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {groups.map(group => (
                        <div key={group.category}>
                            <div className="ts-11 text-secondary" style={{ fontWeight: 600, marginBottom: 4 }}>
                                【{group.label}】
                            </div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                {group.entries.map(entry => (
                                    <div key={entry.id} style={{ padding: 8, border: "1px solid rgba(128,128,128,.22)", borderRadius: 8 }}>
                                        {editingId === entry.id ? (
                                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                                <select
                                                    className="ui-input ui-input-inline ts-12"
                                                    value={editingCategory}
                                                    onChange={e => setEditingCategory(e.target.value as CoreCategory)}
                                                >
                                                    {CORE_CATEGORIES.map(c => (
                                                        <option key={c} value={c}>{CORE_CATEGORY_LABELS[c]}</option>
                                                    ))}
                                                </select>
                                                <textarea
                                                    className="ui-input ts-12"
                                                    rows={3}
                                                    value={editingContent}
                                                    onChange={e => setEditingContent(e.target.value)}
                                                />
                                                <div style={{ display: "flex", gap: 6 }}>
                                                    <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={saveEdit}>
                                                        <Check size={12} className="mr-1" />保存
                                                    </button>
                                                    <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setEditingId(null)}>
                                                        <X size={12} className="mr-1" />取消
                                                    </button>
                                                </div>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="ts-12" style={{ whiteSpace: "pre-wrap" }}>
                                                    {entry.content}
                                                    {entry.locked ? <Lock size={11} style={{ marginLeft: 6, opacity: 0.6 }} /> : null}
                                                </div>
                                                <div className="ts-11 text-secondary" style={{ marginTop: 4 }}>
                                                    {entry.source === "manual" ? "手动" : "自动"} · 建于 v{entry.createdVersion}
                                                    {entry.updatedVersion !== entry.createdVersion ? ` · 改于 v${entry.updatedVersion}` : ""}
                                                    {entry.evidenceIds.length > 0 ? ` · 依据 ${entry.evidenceIds.length} 条长期记忆` : ""}
                                                </div>
                                                <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                                                    <button
                                                        className="ui-btn ui-btn-outline py-1 px-2 ts-12"
                                                        onClick={() => startEdit(entry.id, entry.content, entry.category)}
                                                    >
                                                        <Edit3 size={12} className="mr-1" />编辑
                                                    </button>
                                                    <button
                                                        className="ui-btn ui-btn-outline py-1 px-2 ts-12"
                                                        onClick={() => toggleLock(entry.id, !entry.locked)}
                                                    >
                                                        {entry.locked
                                                            ? <><Unlock size={12} className="mr-1" />解锁</>
                                                            : <><Lock size={12} className="mr-1" />锁定</>}
                                                    </button>
                                                    <button
                                                        className="ui-btn ui-btn-outline py-1 px-2 ts-12"
                                                        onClick={() => setDeleteTarget({ id: entry.id, content: entry.content })}
                                                    >
                                                        <Trash2 size={12} className="mr-1" />删除
                                                    </button>
                                                </div>
                                            </>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* 单条新增 */}
            <div>
                {adding ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <select
                            className="ui-input ui-input-inline ts-12"
                            value={newCategory}
                            onChange={e => setNewCategory(e.target.value as CoreCategory)}
                        >
                            {CORE_CATEGORIES.map(c => (
                                <option key={c} value={c}>{CORE_CATEGORY_LABELS[c]}</option>
                            ))}
                        </select>
                        <textarea
                            className="ui-input ts-12"
                            rows={2}
                            placeholder={`例如：${characterName}不打算再替别人决定自己的事。`}
                            value={newContent}
                            onChange={e => setNewContent(e.target.value)}
                        />
                        <div style={{ display: "flex", gap: 6 }}>
                            <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={submitAdd}>
                                <Check size={12} className="mr-1" />保存
                            </button>
                            <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => { setAdding(false); setNewContent(""); }}>
                                <X size={12} className="mr-1" />取消
                            </button>
                        </div>
                    </div>
                ) : (
                    <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setAdding(true)}>
                        <Plus size={12} className="mr-1" />新增一条认知
                    </button>
                )}
            </div>

            {/* 历史版本 */}
            <div>
                <button className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setHistoryOpen(o => !o)}>
                    <History size={12} className="mr-1" />
                    历史版本（{versions.length}）
                </button>
                {historyOpen && (
                    <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                        {versions.length === 0
                            ? <div className="ts-11 text-secondary">还没有历史版本。</div>
                            : versions.map(v => {
                                const view = buildCoreChangeView(v);
                                const expanded = expandedVersion === v.version;
                                return (
                                    <div key={v.version} style={{ padding: 8, border: "1px solid rgba(128,128,128,.22)", borderRadius: 8 }}>
                                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                                            <span className="ts-12">
                                                v{v.version} · {REASON_LABELS[v.reason] ?? v.reason} · {formatTime(v.createdAt)}
                                                {v.changeCounts
                                                    ? ` · 增${v.changeCounts.added} 改${v.changeCounts.updated} 删${v.changeCounts.deleted}`
                                                    : ""}
                                            </span>
                                            <span style={{ display: "flex", gap: 6 }}>
                                                <button
                                                    className="ui-btn ui-btn-outline py-1 px-2 ts-12"
                                                    onClick={() => setExpandedVersion(expanded ? null : v.version)}
                                                >
                                                    {expanded ? "收起" : "详情"}
                                                </button>
                                                {profile && v.version !== profile.version && (
                                                    <button
                                                        className="ui-btn ui-btn-outline py-1 px-2 ts-12"
                                                        onClick={() => setRestoreTarget(v)}
                                                        disabled={!!busy}
                                                    >
                                                        <RotateCcw size={12} className="mr-1" />恢复此版本
                                                    </button>
                                                )}
                                            </span>
                                        </div>
                                        {v.note && <div className="ts-11 text-secondary">{v.note}</div>}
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
            {rebuildPlan && (
                <ConfirmDialog
                    title="完整重建核心记忆？"
                    message={`将按时间顺序分批重建：共 ${rebuildPlan.totalPending} 条长期记忆，约需 ${rebuildPlan.batches} 次模型调用（${rebuildPlan.earliest} ~ ${rebuildPlan.latest}）。\n\n重建期间当前核心记忆仍可正常使用，任何一批失败都会整体放弃、原档案不受影响。`}
                    onConfirm={() => void handleRebuildConfirm()}
                    onCancel={() => setRebuildPlan(null)}
                />
            )}
        </div>
    );
}
