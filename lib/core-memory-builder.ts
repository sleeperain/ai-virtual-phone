// lib/core-memory-builder.ts
// 核心记忆（核心认知档案）生成与维护。
//
// 覆盖式核心记忆：每个 characterId 逻辑上只有**一份当前生效档案**（CoreProfile），
// 内部由若干条带稳定 ID 的「认知条目」组成。更新方式是**增量编辑**：
// 模型只输出 add / update / delete 三种操作，程序校验后应用，未涉及的条目原样保留。
//
// 与长期记忆的分工不变：长期记忆是追加式事件档案，本文件不改它的存储、检索与生成频率。
//
// 生命周期：
//   runCoreMemoryPipeline   —— 普通更新：用「待处理的长期记忆」增量维护当前档案
//   runCoreMemoryRebuild    —— 完整重建：分批从头重建一份临时档案，全部成功才切换为当前档案
//   migrateLegacyCoreMemory —— 旧版追加式核心记忆的迁移（保留旧数据、建新档案、旧版不再注入）
//
// 失败语义（本文件最重要的一条约定）：
//   API 失败 / 空响应 / 截断 / JSON 解析失败 / 校验不通过 / 保存失败 / 版本冲突
//   → 原有当前档案与处理进度都**原样保留**，不建错误版本，可以稍后重试。

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { DEFAULT_CORE_MEMORY_PROMPT } from "./memory-types";
import {
    loadMemoryConfig,
    loadMemoryEntriesByType,
    saveMemoryEntry,
    getCoreMemoryCounter,
    resetCoreMemoryCounter,
} from "./memory-storage";
import {
    resolveSummarizationApiConfig,
    stripMemoryStructuredSections,
    buildCharacterSummaryProfile,
} from "./memory-summarizer";
import { simpleLLMCall } from "./api-helpers";
import { filterRecallableEntries } from "./memory-entry-state";
import { isEntryTrashed } from "./memory-trash";
import { resolveMemoryProvenance, type ProvenanceEntry } from "./memory-provenance";
import {
    DEFAULT_REVISION_WEIGHT,
    isEntrySuperseded,
    REVISION_META_KEYS,
} from "./memory-revision";
import {
    type CoreCategory,
    type CoreLongTermItem,
    type CoreDeltaOps,
    type CoreMemoryProgress,
    type CoreProfile,
    type CoreProfileVersion,
    type CoreProfileVersionReason,
    CORE_MEMORY_OUTPUT_PROTOCOL,
    DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    applyCoreDelta,
    assembleCoreUpdatePrompt,
    buildVersionSnapshot,
    cloneCoreEntries,
    commitCoreProfile,
    commitCoreProgress,
    createEmptyProfile,
    describeCoreUpdateStatus,
    emptyCoreDelta,
    formatExistingCoreForPrompt,
    formatPendingLongTermForPrompt,
    getCoreVersion,
    selectPendingLongTerm,
    takeBatchItems,
    mergeCoreProgressProcessed,
    restoreCoreVersionProfile,
    isStaleCoreDeltaBase,
    isCoreCategory,
    isChangeLogEmpty,
    loadCoreProfile,
    loadCoreProgress,
    loadCoreRebuildSession,
    saveCoreRebuildSession,
    clearCoreRebuildSession,
    type CoreRebuildSession,
    loadLegacyCoreMigrationState,
    parseCoreDeltaOutput,
    saveLegacyCoreMigrationState,
    validateCoreDelta,
    buildCoreCapacityReport,
    countCoreProfileChars,
} from "./core-memory-profile";

/** 同一角色的生成互斥（同进程内的第一道闸；跨标签页/多实例靠版本号乐观锁） */
const coreBuildingSet = new Set<string>();

type CoreTimelineItem = CoreLongTermItem & {
    sourceApp: MemoryEntry["sourceApp"];
    sourceSessionIds: string[];
};

export type CorePipelineResult = {
    success: boolean;
    error?: string;
    /** 兼容旧调用方：成功应用了 1 份增量（>=1 条变化）时为 1，无变化为 0 */
    rebuiltCount?: number;
    skippedNoChange?: boolean;
    /** 本次实际处理的长期记忆条数 */
    processedCount?: number;
    added?: number;
    updated?: number;
    deleted?: number;
    version?: number;
    statusKind?: "success" | "success_no_change" | "skipped_no_pending" | "failed";
    /** 容量提醒（只提示，不截断） */
    capacityWarning?: string;
};

/** 判断是否为旧版自动/手动提炼的「核心记忆总结」（排除用户手动置顶的纯设定条目与已废弃旧条目） */
export function isAutoCoreSummaryEntry(entry: MemoryEntry): boolean {
    if (entry.type !== "core") return false;
    const origin = String(entry.metadata?.origin ?? "");
    if (origin === "character_reflection" || origin === "user_manual") return false;
    return origin === "core_summary" || typeof entry.metadata?.summarizedLongTermEntries === "number";
}

function resolveEventDay(entry: MemoryEntry): string {
    const raw = typeof entry.metadata?.eventDate === "string" ? entry.metadata.eventDate.trim() : "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    return entry.createdAt.slice(0, 10);
}

function entryTimestamp(entry: MemoryEntry): string {
    return entry.updatedAt && entry.updatedAt > entry.createdAt ? entry.updatedAt : entry.createdAt;
}

function cleanEntryBody(entry: MemoryEntry): string {
    return (stripMemoryStructuredSections(entry.content) || entry.content).replace(/\s*\n+\s*/g, " ").trim();
}

/** 可参与核心记忆判断的长期记忆（排除回收站里的条目） */
async function loadCandidateLongTerm(characterId: string): Promise<MemoryEntry[]> {
    const all = await loadMemoryEntriesByType(characterId, "long_term");
    return filterRecallableEntries(all).filter(e => !isEntryTrashed(e));
}

function toTimelineItem(entry: MemoryEntry): CoreTimelineItem {
    return {
        id: entry.id,
        timestamp: entryTimestamp(entry),
        eventDay: resolveEventDay(entry),
        content: cleanEntryBody(entry),
        superseeded: isEntrySuperseded(entry),
        sourceApp: entry.sourceApp,
        sourceSessionIds: Array.isArray(entry.metadata?.sourceSessionIds)
            ? entry.metadata.sourceSessionIds.map(String)
            : [],
    };
}

/**
 * 取「本周期尚未处理的长期记忆」。
 * 进度判定同时用两样东西：时间水位（lastProcessedAt）+ 已处理 ID 索引（processedIds）。
 * 只用时间戳会漏掉「补录的旧日期记忆」「时间戳精度不足」「编辑过的旧记忆」，
 * 所以 ID 索引是主判据，水位只是老数据兜底。
 */
function pickPendingLongTerm(
    entries: MemoryEntry[],
    progress: CoreMemoryProgress,
    options?: { ignoreProgress?: boolean; from?: string; to?: string },
): CoreTimelineItem[] {
    return selectPendingLongTerm(entries.map(toTimelineItem), progress, options);
}

/** 一次生成开始时固定本轮的长期记忆范围（之后新增的不进本轮） */
function takeBatch(items: CoreTimelineItem[], batchSize: number): CoreTimelineItem[] {
    return takeBatchItems(items, batchSize);
}

function rangeOf(items: CoreTimelineItem[]): { earliest: string; latest: string } {
    if (items.length === 0) return { earliest: "—", latest: "—" };
    const days = items.map(i => i.eventDay).sort();
    return { earliest: days[0], latest: days[days.length - 1] };
}

function formatPendingForPrompt(items: CoreTimelineItem[]): string {
    return formatPendingLongTermForPrompt(
        items.map(item => ({
            id: item.id,
            eventDay: item.eventDay,
            content: item.superseeded ? `${item.content}（其中部分说法已被后续记忆更正）` : item.content,
            timestamp: item.timestamp,
        })),
    );
}

/** 用户提示词模板 + 程序固定协议 */
function buildCorePrompt(
    config: MemoryConfig,
    characterId: string,
    characterName: string,
    profile: CoreProfile,
    items: CoreTimelineItem[],
): string {
    const template = (config.coreMemoryPrompt || "").trim() || DEFAULT_CORE_MEMORY_PROMPT;
    const { earliest, latest } = rangeOf(items);
    const charProfile = buildCharacterSummaryProfile(characterId, characterName) || "";
    const previous = formatExistingCoreForPrompt(profile.entries);
    const events = formatPendingForPrompt(items);
    const capacity = buildCoreCapacityReport(profile.entries, config.coreMemoryMaxChars ?? 12000);
    const capacityNote = capacity.nearLimit
        ? `【容量提醒】当前档案约 ${capacity.chars} 字，已接近目标上限（${capacity.maxChars} 字）：`
        + "请优先合并重复条目、删除已失效的判断，不要为了腾出空间随意删掉仍然重要的认知。"
        : "";
    return assembleCoreUpdatePrompt(
        template,
        {
            charName: characterName || "角色",
            charProfile,
            previous,
            events,
            earliest,
            latest,
        },
        capacityNote || undefined,
    );
}

type DeltaCallOutcome =
    | { ok: true; ops: CoreDeltaOps; raw: string }
    | { ok: false; error: string };

/**
 * 调一次模型并解析增量操作。
 * 解析/校验失败时按配置做有限次数的「格式修复重试」——只是把上一次的错误和原文回喂，
 * 让模型重新输出合法 JSON，绝不做正则容错解析。
 */
async function requestCoreDelta(
    apiConfig: NonNullable<ReturnType<typeof resolveSummarizationApiConfig>>,
    prompt: string,
    characterName: string,
    characterId: string,
    profile: CoreProfile,
    allowedEvidence: Set<string>,
    config: MemoryConfig,
    label: string,
): Promise<DeltaCallOutcome> {
    const retries = Math.max(0, Math.min(3, Math.floor(config.coreMemoryDeltaRetries ?? 1)));
    let lastError = "未知错误";
    let currentPrompt = prompt;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const result = await simpleLLMCall(
            apiConfig,
            [{ role: "user", content: currentPrompt }],
            { temperature: 0.2, label: `${label}·${characterName || characterId}` },
        );
        if (!result.content || !result.content.trim()) {
            lastError = result.error || "模型返回为空";
            // 空响应/网络错误不做「格式修复」重试（那是调用失败，不是格式问题）
            if (!result.error) break;
            currentPrompt = prompt;
            continue;
        }
        if (result.wasTruncated) {
            lastError = "模型输出被截断，已取消入库，请稍后重试";
            currentPrompt = `${prompt}\n\n【上一次输出被截断，请重新输出一个完整、更短的 JSON 对象】`;
            continue;
        }

        const parsed = parseCoreDeltaOutput(result.content);
        if (!parsed.ok) {
            lastError = parsed.error;
            currentPrompt = `你上一次的输出不是合法的增量 JSON 操作。
错误：${parsed.error}
上一次输出（截取前 600 字）：
${result.content.slice(0, 600)}

${prompt}`;
            continue;
        }
        const validation = validateCoreDelta(parsed.ops, profile, {
            allowedEvidenceIds: allowedEvidence,
            guardMinEntries: config.coreMemoryGuardMinEntries ?? 6,
        });
        if (!validation.ok) {
            lastError = validation.requiresConfirmation
                ? `检测到异常规模的修改（${validation.reason}），已暂停应用并保留原档案`
                : `增量操作校验未通过：${validation.errors.slice(0, 5).join("；")}`;
            if (validation.requiresConfirmation) {
                // 大规模修改不做自动重试，直接拦下，等人工确认
                return { ok: false, error: lastError };
            }
            currentPrompt = `你上一次的输出未通过校验，请修正后重新输出完整 JSON。
校验错误：${validation.errors.slice(0, 8).join("；")}

${prompt}`;
            continue;
        }
        return { ok: true, ops: parsed.ops, raw: result.content };
    }
    return { ok: false, error: lastError || "核心记忆更新失败" };
}

function failedResult(error: string): CorePipelineResult {
    return { success: false, error, statusKind: "failed" };
}

// ─────────────────────────────────────────────────────────────
// 普通更新：用「待处理的长期记忆」增量维护当前核心档案
// ─────────────────────────────────────────────────────────────

export async function runCoreMemoryPipeline(
    characterId: string,
    characterName: string,
    options?: { force?: boolean; batchSize?: number },
): Promise<CorePipelineResult> {
    const config = loadMemoryConfig();
    const apiConfig = resolveSummarizationApiConfig(characterId);
    if (!apiConfig) {
        return failedResult("未配置记忆总结 API（请在绑定配置 → 辅助API绑定中设置）");
    }

    if (coreBuildingSet.has(characterId)) {
        return failedResult("该角色的核心记忆正在更新中，请稍候再试");
    }
    coreBuildingSet.add(characterId);

    try {
        const allLongTerm = await loadCandidateLongTerm(characterId);
        const profile = loadCoreProfile(characterId) ?? createEmptyProfile(characterId);
        const progress = loadCoreProgress(characterId);

        const pending = pickPendingLongTerm(allLongTerm, progress, { ignoreProgress: options?.force });
        if (pending.length === 0) {
            return {
                success: true,
                rebuiltCount: 0,
                processedCount: 0,
                statusKind: "skipped_no_pending",
                version: profile.version,
            };
        }

        // 本轮开始前固定处理范围：只处理前 batchSize 条，范围外（含生成期间新增的）留给下一轮
        const batch = takeBatch(pending, options?.batchSize ?? config.coreMemoryBatchSize ?? 40);
        const batchIds = new Set(batch.map(item => item.id));
        const baseVersion = profile.version;

        const prompt = buildCorePrompt(config, characterId, characterName, profile, batch);
        const outcome = await requestCoreDelta(
            apiConfig, prompt, characterName, characterId, profile, batchIds, config, "核心记忆更新",
        );
        if (!outcome.ok) {
            // 失败：原档案原样保留、进度不推进，只记一次失败日志（便于界面显示状态）
            commitCoreProgress(characterId, {
                ...progress,
                lastAttemptAt: new Date().toISOString(),
                lastStatus: "failed",
                lastError: outcome.error,
            });
            return failedResult(outcome.error);
        }

        // 乐观锁：模型调用期间如果档案被别处改过（手动编辑 / 另一次生成），不许旧结果覆盖新版本
        const latestProfile = loadCoreProfile(characterId) ?? profile;
        if (isStaleCoreDeltaBase(latestProfile.version, baseVersion)) {
            const message = "核心记忆在本次生成期间已被修改，本次结果未应用（请重新生成）";
            commitCoreProgress(characterId, {
                ...progress,
                lastAttemptAt: new Date().toISOString(),
                lastStatus: "failed",
                lastError: message,
            });
            return failedResult(message);
        }

        const now = new Date().toISOString();
        const nextVersion = baseVersion + 1;
        const applied = applyCoreDelta(latestProfile, outcome.ops, { version: nextVersion, now });
        const { earliest, latest } = rangeOf(batch);
        const timeSpan = `${earliest} ~ ${latest}`;

        // 无论有没有内容变化，本批长期记忆都已经被「判断过」了 → 都要推进处理进度。
        // 只记本批次实际处理过的 id（生成期间新增的 L151+ 不会被顺带标记，下一轮照常处理）。
        const nextProgress: CoreMemoryProgress = mergeCoreProgressProcessed(
            progress,
            batch.map(item => ({ id: item.id, timestamp: item.timestamp })),
            now,
            isChangeLogEmpty(applied.changeLog) ? "success_no_change" : "success",
        );

        if (!applied.changed) {
            // 空操作 / 无实质变化：档案不写、不建新版本、不产生占位条目，只推进处理进度
            commitCoreProgress(characterId, nextProgress);
            return {
                success: true,
                rebuiltCount: 0,
                skippedNoChange: true,
                processedCount: batch.length,
                version: baseVersion,
                statusKind: "success_no_change",
            };
        }

        const nextProfile: CoreProfile = {
            ...applied.profile,
            version: nextVersion,
            updatedAt: now,
            updatedBy: "auto",
        };
        const snapshot: CoreProfileVersion = buildVersionSnapshot(
            nextProfile,
            "auto_update",
            applied.changeLog,
            config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
            { timeSpan, processedMemoryIds: batch.map(i => i.id) },
        );
        const committed = commitCoreProfile(
            characterId,
            nextProfile,
            snapshot,
            config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
        );
        if (!committed.ok) {
            // 保存失败：不推进进度、不留下错误版本
            commitCoreProgress(characterId, {
                ...progress,
                lastAttemptAt: now,
                lastStatus: "failed",
                lastError: committed.error,
            });
            return failedResult(committed.error || "核心记忆保存失败");
        }
        // 内容确认落盘之后，才推进长期记忆处理进度
        commitCoreProgress(characterId, nextProgress);

        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("core-memory-updated", { detail: { characterId } }));
        }

        const capacity = buildCoreCapacityReport(nextProfile.entries, config.coreMemoryMaxChars ?? 12000);
        return {
            success: true,
            rebuiltCount: 1,
            processedCount: batch.length,
            added: applied.changeLog.added.length,
            updated: applied.changeLog.updated.length,
            deleted: applied.changeLog.deleted.length,
            version: nextProfile.version,
            statusKind: "success",
            capacityWarning: capacity.overLimit
                ? `核心记忆约 ${capacity.chars} 字，已超过目标上限 ${capacity.maxChars} 字，建议整理（不会自动截断）`
                : undefined,
        };
    } catch (err) {
        return failedResult(`核心记忆更新异常：${(err as Error)?.message || String(err)}`);
    } finally {
        coreBuildingSet.delete(characterId);
    }
}

export async function maybeRunCoreMemoryPipeline(
    characterId: string,
    characterName: string,
): Promise<void> {
    const config = loadMemoryConfig();
    if (!config.autoBuildCoreEnabled) return;

    const counter = getCoreMemoryCounter(characterId);
    if (counter < config.coreSummarizationInterval) return;

    if (coreBuildingSet.has(characterId)) return;
    const result = await runCoreMemoryPipeline(characterId, characterName);
    // 只有成功（含合法的空操作）才清计数：失败时保留计数，下一轮还能自动重试
    if (result.success) {
        resetCoreMemoryCounter(characterId);
    } else {
        console.warn("[CoreMemory] Auto update failed:", result.error);
    }
}

// ─────────────────────────────────────────────────────────────
// 历史版本恢复（不动处理进度）
// ─────────────────────────────────────────────────────────────

export async function restoreCoreProfileVersion(
    characterId: string,
    version: number,
): Promise<{ success: boolean; error?: string; newVersion?: number }> {
    const config = loadMemoryConfig();
    const profile = loadCoreProfile(characterId);
    if (!profile) return { success: false, error: "该角色还没有核心记忆档案" };
    const target = getCoreVersion(characterId, version);
    if (!target) return { success: false, error: `找不到版本 v${version}` };

    const restored = restoreCoreVersionProfile(
        profile,
        target,
        config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    );
    if (!restored.ok) return { success: false, error: restored.error };
    const nextVersion = restored.profile.version;
    const committed = commitCoreProfile(
        characterId,
        restored.profile,
        restored.version,
        config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    );
    if (!committed.ok) return { success: false, error: committed.error };

    // 恢复只改当前档案：**不回退长期记忆处理进度**，否则下一轮会立刻重跑那些旧总结
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("core-memory-updated", { detail: { characterId } }));
    }
    return { success: true, newVersion: nextVersion };
}

// ─────────────────────────────────────────────────────────────
// 完整重建：分批从头重建一份临时档案，全部成功才切换为当前档案
// ─────────────────────────────────────────────────────────────

export type CoreRebuildProgress = {
    totalBatches: number;
    doneBatches: number;
    processedCount: number;
};

export type CoreRebuildPlan = {
    totalPending: number;
    batches: number;
    earliest: string;
    latest: string;
    /** 上次中断留下的续跑进度：resumable=true 时按钮显示「继续重建」 */
    resumable?: boolean;
    /** 已处理条数 / 总条数（仅在 resumable 时有意义） */
    doneCount?: number;
    totalCount?: number;
    /** 上次中断的原因 */
    lastError?: string;
};

export type CoreRebuildResult = CorePipelineResult & {
    batches?: number;
    rebuiltEntries?: number;
    planOnly?: boolean;
    plan?: CoreRebuildPlan;
    /** 本次是从上次中断处续跑的 */
    resumed?: boolean;
};

/** 读取某角色是否还有中断未续完的「完整重建」 */
export function getCoreRebuildResumeInfo(characterId: string): {
    resumable: boolean;
    doneCount: number;
    totalCount: number;
    lastError?: string;
    updatedAt?: string;
} {
    const session = loadCoreRebuildSession(characterId);
    if (!session) return { resumable: false, doneCount: 0, totalCount: 0 };
    const total = session.memoryIds.length;
    const done = Math.min(session.doneCount, total);
    return {
        resumable: done < total,
        doneCount: done,
        totalCount: total,
        lastError: session.lastError,
        updatedAt: session.updatedAt,
    };
}

/**
 * 完整重建核心认知档案。
 * 与普通更新的区别：不看处理进度，按长期记忆时间顺序分批**从头**重建一份临时档案；
 * 重建过程中当前生效档案一直可用（不提前清空），任一批失败就整体放弃、原档案不受影响。
 *
 * 续跑：每成功处理完一批就把「临时档案 + 边界」落盘（CoreRebuildSession）。
 * 中途失败 / 页面关掉 / 网络断了，下次调用会从那一批接着跑，
 * 不必把已经花过 token 的批次重跑一遍（除非显式传 restart: true 放弃进度重来）。
 */
export async function runCoreMemoryRebuild(
    characterId: string,
    characterName: string,
    options?: {
        from?: string;
        to?: string;
        /** 只看计划（条数/批数/预计调用次数），不发起任何模型调用 */
        planOnly?: boolean;
        /** 放弃上次中断的进度，从头重建 */
        restart?: boolean;
        onProgress?: (progress: CoreRebuildProgress) => void;
    },
): Promise<CoreRebuildResult> {
    const config = loadMemoryConfig();
    const batchSize = Math.max(1, config.coreMemoryBatchSize ?? 40);
    const allLongTerm = await loadCandidateLongTerm(characterId);
    const byId = new Map(allLongTerm.map(entry => [entry.id, entry] as const));

    // 上次中断留下的续跑状态（指定了日期范围或要求从头重建时不续跑）
    const existingSession = !options?.restart && !options?.from && !options?.to
        ? loadCoreRebuildSession(characterId)
        : null;
    const resumed = Boolean(existingSession && existingSession.doneCount < existingSession.memoryIds.length);

    let pending: CoreTimelineItem[];
    let batches: CoreTimelineItem[][];
    /** 每个待处理条目在「本次重建的固定 id 列表」里的下标（决定批边界推到哪） */
    let batchIndices: number[][];
    let earliest: string;
    let latest: string;
    let doneBoundary = 0;
    let processedCount = 0;
    let totalCount = 0;
    let temp: CoreProfile;

    if (resumed && existingSession) {
        // 续跑：沿用上次固定下来的 id 列表与边界，只跑还没跑的那一段
        const sourceIds = existingSession.memoryIds;
        const pairs: { idx: number; item: CoreTimelineItem }[] = [];
        for (let idx = existingSession.doneCount; idx < sourceIds.length; idx += 1) {
            const entry = byId.get(sourceIds[idx]);
            if (entry) pairs.push({ idx, item: toTimelineItem(entry) });
        }
        pending = pairs.map(p => p.item);
        batches = [];
        batchIndices = [];
        for (let i = 0; i < pairs.length; i += batchSize) {
            const slice = pairs.slice(i, i + batchSize);
            batches.push(slice.map(p => p.item));
            batchIndices.push(slice.map(p => p.idx));
        }
        earliest = existingSession.earliest || rangeOf(pending).earliest;
        latest = existingSession.latest || rangeOf(pending).latest;
        doneBoundary = existingSession.doneCount;
        processedCount = existingSession.processedCount;
        totalCount = existingSession.memoryIds.length;
        temp = existingSession.tempProfile;
    } else {
        const allPending = pickPendingLongTerm(allLongTerm, loadCoreProgress(characterId), {
            ignoreProgress: true,
            from: options?.from,
            to: options?.to,
        });
        pending = allPending;
        batches = [];
        batchIndices = [];
        for (let i = 0; i < pending.length; i += batchSize) {
            batches.push(pending.slice(i, i + batchSize));
            batchIndices.push(pending.slice(i, i + batchSize).map((_, offset) => i + offset));
        }
        const range = rangeOf(pending);
        earliest = range.earliest;
        latest = range.latest;
        totalCount = pending.length;
        const baseProfile = loadCoreProfile(characterId) ?? createEmptyProfile(characterId);
        temp = {
            ...baseProfile,
            version: 0,
            entries: [],
            // 接着旧档案的序号往后发新 ID，避免与历史版本里的 C001… 撞号
            nextEntrySeq: Math.max(1, baseProfile.nextEntrySeq || 1),
        };
    }

    if (options?.planOnly) {
        return {
            success: true,
            planOnly: true,
            plan: {
                totalPending: totalCount,
                batches: batches.length,
                earliest,
                latest,
                resumable: resumed,
                doneCount: doneBoundary,
                totalCount,
                lastError: existingSession?.lastError,
            },
            statusKind: "skipped_no_pending",
        };
    }
    if (pending.length === 0) {
        if (resumed && totalCount > 0) {
            // 续跑时剩余的记忆都已被删除：把上次进度落成正式档案（或用现有临时档案收尾）
            const committedNow = await finalizeRebuild(
                characterId, temp, totalCount, earliest, latest, config,
                existingSession?.memoryIds ?? [], null, true,
            );
            if (committedNow.ok) clearCoreRebuildSession(characterId);
            return committedNow.result;
        }
        return { success: false, error: "没有可用于重建核心记忆的长期记忆", statusKind: "failed" };
    }
    const apiConfig = resolveSummarizationApiConfig(characterId);
    if (!apiConfig) {
        return failedResult("未配置记忆总结 API（请在绑定配置 → 辅助API绑定中设置）");
    }
    if (coreBuildingSet.has(characterId)) {
        return failedResult("该角色的核心记忆正在更新中，请稍候再试");
    }
    coreBuildingSet.add(characterId);

    // 本次重建固定的记忆 id 顺序：续跑时沿用上次那份，保证边界对得上
    const orderedIds = resumed && existingSession
        ? [...existingSession.memoryIds]
        : pending.map(i => i.id);
    const allProcessedIds = resumed && existingSession ? existingSession.memoryIds : orderedIds;
    const totalBatchesAll = Math.max(1, Math.ceil(allProcessedIds.length / batchSize));

    const persistSession = (lastError?: string) => {
        const session: CoreRebuildSession = {
            characterId,
            memoryIds: allProcessedIds,
            doneCount: doneBoundary,
            tempProfile: temp,
            processedCount,
            totalBatches: totalBatchesAll,
            earliest,
            latest,
            startedAt: existingSession?.startedAt ?? new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastError,
        };
        saveCoreRebuildSession(session);
    };

    try {
        let lastChangeLog = null as ReturnType<typeof applyCoreDelta>["changeLog"] | null;
        let doneBatches = Math.ceil(doneBoundary / batchSize);

        for (let batchIdx = 0; batchIdx < batches.length; batchIdx += 1) {
            const batch = batches[batchIdx];
            const batchIds = new Set(batch.map(i => i.id));
            const prompt = buildCorePrompt(config, characterId, characterName, temp, batch);
            const outcome = await requestCoreDelta(
                apiConfig, prompt, characterName, characterId, temp, batchIds, config, "核心记忆重建",
            );
            if (!outcome.ok) {
                // 失败：把当前已完成进度存下来（下次「继续重建」从这一批接着跑），
                // 当前生效档案完全没动过
                const errText = `第 ${doneBatches + 1}/${totalBatchesAll} 批重建失败：${outcome.error}（原核心记忆未受影响）`;
                persistSession(outcome.error);
                return failedResult(errText);
            }
            const applied = applyCoreDelta(temp, outcome.ops, { version: temp.version + 1 });
            temp = { ...applied.profile, version: temp.version + 1 };
            lastChangeLog = applied.changeLog;
            processedCount += batch.length;
            doneBatches += 1;
            // 每成功一批就落盘进度：页面关掉 / 刷新 / 断网后还能续上。
            // 边界取「本批最后一个条目在固定 id 列表里的下标 + 1」，这样即使中间
            // 有记忆被删掉（对不上号），边界也不会算歪。
            const lastIdx = Math.max(...batchIndices[batchIdx]);
            doneBoundary = Math.min(allProcessedIds.length, lastIdx + 1);
            persistSession();
            options?.onProgress?.({
                totalBatches: totalBatchesAll,
                doneBatches,
                processedCount,
            });
        }

        if (temp.entries.length === 0) {
            clearCoreRebuildSession(characterId);
            return {
                success: false,
                error: "重建没有产出任何核心认知，已保留原有档案",
                statusKind: "failed",
            };
        }

        const finalized = await finalizeRebuild(
            characterId, temp, allProcessedIds.length, earliest, latest, config, allProcessedIds,
            lastChangeLog, resumed,
        );
        if (!finalized.ok) {
            persistSession(finalized.result.error);
            return finalized.result;
        }
        clearCoreRebuildSession(characterId);
        return finalized.result;
    } catch (err) {
        persistSession((err as Error)?.message || String(err));
        return failedResult(`核心记忆重建异常：${(err as Error)?.message || String(err)}`);
    } finally {
        coreBuildingSet.delete(characterId);
    }
}

/**
 * 重建收尾：把临时档案发布成新的当前版本，并把本次范围标记为已处理。
 * 只有全部批次都跑完才会走到这里。
 */
async function finalizeRebuild(
    characterId: string,
    temp: CoreProfile,
    totalCount: number,
    earliest: string,
    latest: string,
    config: MemoryConfig,
    memoryIds: string[],
    changeLog: ReturnType<typeof applyCoreDelta>["changeLog"] | null,
    resumed?: boolean,
): Promise<{ ok: boolean; result: CoreRebuildResult }> {
    if (temp.entries.length === 0) {
        return {
            ok: false,
            result: {
                success: false,
                error: "重建没有产出任何核心认知，已保留原有档案",
                statusKind: "failed",
            },
        };
    }
    const baseProfile = loadCoreProfile(characterId) ?? createEmptyProfile(characterId);
    const now = new Date().toISOString();
    const nextVersion = baseProfile.version + 1;
    const finalProfile: CoreProfile = {
        ...temp,
        version: nextVersion,
        updatedAt: now,
        updatedBy: "auto",
        entries: temp.entries.map(e => ({ ...e, createdVersion: nextVersion, updatedVersion: nextVersion })),
    };
    const snapshot = buildVersionSnapshot(
        finalProfile,
        "rebuild",
        changeLog,
        config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
        {
            timeSpan: `${earliest} ~ ${latest}`,
            processedMemoryIds: memoryIds,
            note: `完整重建（${totalCount} 条长期记忆${resumed ? "，含断点续跑" : ""}）`,
        },
    );
    const committed = commitCoreProfile(
        characterId,
        finalProfile,
        snapshot,
        config.coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    );
    if (!committed.ok) {
        return { ok: false, result: failedResult(committed.error || "核心记忆重建保存失败") };
    }

    // 重建成功：把已纳入重建范围的长期记忆一次性标记为已处理，
    // 这样下一轮普通更新不会把这些旧记忆再判断一遍
    // 已处理以 processedIds（ID 索引）为主判据；时间水位这里不推（重建/续跑时不一定拿得到原时间戳），
    // 只要 ID 索引里有记录，下一次普通更新就不会把这些记忆重跑一遍。
    const progress = loadCoreProgress(characterId);
    commitCoreProgress(
        characterId,
        mergeCoreProgressProcessed(
            progress,
            memoryIds.map(id => ({ id, timestamp: "" })),
            now,
            "success",
        ),
    );

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("core-memory-updated", { detail: { characterId } }));
    }
    return {
        ok: true,
        result: {
            success: true,
            rebuiltCount: 1,
            processedCount: memoryIds.length,
            batches: Math.ceil(memoryIds.length / Math.max(1, config.coreMemoryBatchSize ?? 40)) || 1,
            rebuiltEntries: finalProfile.entries.length,
            version: nextVersion,
            statusKind: "success",
            resumed,
        },
    };
}



// ─────────────────────────────────────────────────────────────
// 旧版追加式核心记忆迁移
// ─────────────────────────────────────────────────────────────

export type LegacyMigrateResult = {
    success: boolean;
    error?: string;
    legacyCount?: number;
    profileVersion?: number;
    message?: string;
};

/**
 * 旧版追加式核心记忆的迁移。
 *
 * 只做三件事，**不动旧数据**：
 *   1) 保留全部旧版追加条目（只读历史，仍可在「历史数据」里查看）；
 *   2) 建立新版的覆盖式档案（空档案 v1），从此旧版追加记录不再注入角色上下文；
 *   3) 记录迁移范围与标记，避免重复迁移。
 * 是否用长期记忆重建核心认知，由用户另行发起「完整重建」（runCoreMemoryRebuild）。
 */
export async function migrateLegacyCoreMemory(characterId: string): Promise<LegacyMigrateResult> {
    const state = loadLegacyCoreMigrationState(characterId);
    const existing = loadCoreProfile(characterId);
    if (state.migrated && existing && existing.version > 0) {
        return { success: true, message: "已经迁移过，无需重复迁移", legacyCount: state.legacyEntryCount };
    }

    const legacyEntries = (await loadMemoryEntriesByType(characterId, "core"))
        .filter(e => isAutoCoreSummaryEntry(e) && !isEntryTrashed(e));
    if (legacyEntries.length === 0 && !existing) {
        return { success: false, error: "没有需要迁移的旧版核心记忆" };
    }

    const now = new Date().toISOString();
    const baseProfile = existing ?? createEmptyProfile(characterId);
    const nextVersion = baseProfile.version + 1;
    const nextProfile: CoreProfile = {
        ...baseProfile,
        version: nextVersion,
        entries: cloneCoreEntries(baseProfile.entries),
        updatedAt: now,
        updatedBy: "migration",
    };
    const snapshot = buildVersionSnapshot(
        nextProfile,
        "migration",
        null,
        loadMemoryConfig().coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
        {
            note: `旧版追加式核心记忆迁移：保留 ${legacyEntries.length} 条旧记录作为只读历史，`
                + "当前档案从空档开始（可用「完整重建」根据长期记忆重建）",
        },
    );
    const committed = commitCoreProfile(
        characterId,
        nextProfile,
        snapshot,
        loadMemoryConfig().coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    );
    if (!committed.ok) return { success: false, error: committed.error };

    saveLegacyCoreMigrationState(characterId, {
        migrated: true,
        migratedAt: now,
        legacyEntryCount: legacyEntries.length,
        note: "旧版追加式核心记忆已转为只读历史，不再参与角色代入注入",
    });

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("core-memory-updated", { detail: { characterId } }));
    }
    return {
        success: true,
        legacyCount: legacyEntries.length,
        profileVersion: nextVersion,
        message: `迁移完成：${legacyEntries.length} 条旧版核心记忆已转为只读历史，当前核心记忆档案从空档开始`,
    };
}

// ── 旧版接口兼容（旧版追加式核心记忆的溯源与「重新总结」） ──

/**
 * 追溯一条旧版核心记忆的「原文」：当时提供素材的长期记忆 + 这些记忆对应的原始记录。
 * 两层都拿不到时返回 null，上层必须拒绝重新总结，绝不对着旧结论二次编造。
 */
export async function resolveCoreMemorySource(
    characterId: string,
    coreEntry: MemoryEntry,
): Promise<{
    longTermEntries: MemoryEntry[];
    rawEntries: ProvenanceEntry[];
    earliest: string;
    latest: string;
    totalLongTerm: number;
} | null> {
    if (!characterId || !coreEntry) return null;

    const allLongTerm = (await loadMemoryEntriesByType(characterId, "long_term"))
        .filter(e => !isEntryTrashed(e));
    if (allLongTerm.length === 0) return null;

    const coreTs = Date.parse(coreEntry.createdAt);
    const prevId = typeof coreEntry.metadata?.previousCoreSummaryId === "string"
        ? coreEntry.metadata.previousCoreSummaryId
        : "";
    let lowerMs = Number.NEGATIVE_INFINITY;
    if (prevId) {
        const allCore = await loadMemoryEntriesByType(characterId, "core");
        const prev = allCore.find(e => e.id === prevId);
        const prevTs = prev ? Date.parse(prev.createdAt) : NaN;
        if (Number.isFinite(prevTs)) lowerMs = prevTs;
    }

    const pickByWindow = (useLowerBound: boolean) => allLongTerm.filter(entry => {
        const ts = Date.parse(entryTimestamp(entry));
        if (!Number.isFinite(ts) || !Number.isFinite(coreTs)) return true;
        if (ts > coreTs) return false;
        return useLowerBound ? ts > lowerMs : true;
    });

    let picked = pickByWindow(true);
    if (picked.length === 0) picked = pickByWindow(false);
    if (picked.length === 0) return null;

    const sorted = [...picked].sort((a, b) => resolveEventDay(a).localeCompare(resolveEventDay(b)));

    const rawEntries: ProvenanceEntry[] = [];
    const seen = new Set<string>();
    for (const lt of sorted.slice(-40)) {
        const prov = resolveMemoryProvenance(characterId, lt);
        if (!prov) continue;
        for (const item of prov.entries) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            rawEntries.push(item);
        }
    }
    rawEntries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    return {
        longTermEntries: sorted,
        rawEntries: rawEntries.slice(-120),
        earliest: resolveEventDay(sorted[0]),
        latest: resolveEventDay(sorted[sorted.length - 1]),
        totalLongTerm: sorted.length,
    };
}

/**
 * 旧版接口：重新总结一条**旧版追加式**核心记忆（保留给历史数据用）。
 * 新版覆盖式核心记忆不用这个入口 —— 它走单条编辑 / 完整重建。
 */
export async function resummarizeCoreMemory(
    characterId: string,
    characterName: string,
    entryId: string,
    extraInstruction?: string,
): Promise<{ success: boolean; error?: string; newEntryId?: string }> {
    const apiConfig = resolveSummarizationApiConfig(characterId);
    if (!apiConfig) {
        return { success: false, error: "未配置记忆总结 API（请在绑定配置 → 辅助API绑定中设置）" };
    }

    const coreEntries = await loadMemoryEntriesByType(characterId, "core");
    const target = coreEntries.find(e => e.id === entryId);
    if (!target) return { success: false, error: "找不到这条核心记忆，可能已被删除" };
    if (isEntryTrashed(target)) {
        return { success: false, error: "这条核心记忆已在「最近删除」里，请先恢复后再操作" };
    }
    if (target.metadata?.origin === "user_manual") {
        return { success: false, error: "这条是你手写的核心设定，重新总结会覆盖原文，请直接用「编辑」修改" };
    }

    const source = await resolveCoreMemorySource(characterId, target);
    if (!source || source.longTermEntries.length === 0) {
        return {
            success: false,
            error: "追溯不到这条核心记忆所依据的长期记忆与原始记录，已中止重新总结（防止无依据二次编造，如需调整请手动编辑）",
        };
    }

    const previousText = (stripMemoryStructuredSections(target.content) || target.content).trim();
    const charProfile = buildCharacterSummaryProfile(characterId, characterName);
    const template = (loadMemoryConfig().coreMemoryPrompt || "").trim() || DEFAULT_CORE_MEMORY_PROMPT;

    const longTermText = source.longTermEntries
        .map(entry => `- [${resolveEventDay(entry)}] ${cleanEntryBody(entry)}`)
        .join("\n");
    const rawText = source.rawEntries.length > 0
        ? source.rawEntries.map(item => `- [${item.sourceApp}] ${item.content}`).join("\n")
        : "（这批长期记忆已无对应的原始对话记录，只能依据上方的长期记忆正文）";

    const eventsBlock = [
        `【这条核心记忆当前依据的长期记忆（共 ${source.longTermEntries.length} 条）】`,
        longTermText,
        "",
        "【这些长期记忆对应的原始对话/事件记录（事实依据，与长期记忆冲突时以此为准）】",
        rawText,
    ].join("\n");
    const cleanedInstruction = (extraInstruction ?? "").trim().slice(0, 2000);
    const instructionBlock = cleanedInstruction
        ? [
            "",
            "═══ 用户本次的修正要求（最高优先级，必须逐条落实）═══",
            cleanedInstruction,
        ].join("\n")
        : "";

    const prompt = assembleCoreUpdatePrompt(
        template,
        {
            charName: characterName || "角色",
            charProfile,
            previous: previousText || "（无）",
            events: `${eventsBlock}${instructionBlock}`,
            earliest: source.earliest,
            latest: source.latest,
        },
    );

    const result = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: prompt }],
        { temperature: 0.2, label: `核心记忆重新总结·${characterName || characterId}` },
    );
    if (!result.content || !result.content.trim()) {
        return { success: false, error: result.error || "核心记忆重新总结失败：模型没有返回内容" };
    }
    if (result.wasTruncated) {
        return { success: false, error: "核心记忆重新总结结果疑似被截断，已取消入库，请稍后重试" };
    }
    // 旧版条目是「整段正文」形态，这里只把模型输出的纯文本当作新版本内容（不接受 JSON）；
    // 新版覆盖式档案不走这条路径。
    const summary = result.content.trim();
    if (!summary || summary.startsWith("{")) {
        return { success: false, error: "模型返回的不是可用的旧版总结正文，未生成新版本" };
    }

    const now = new Date().toISOString();
    const newEntryId = `mem_core_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const round = Math.max(1, Number(target.metadata?.coreSummaryRound ?? 1));
    const next: MemoryEntry = {
        id: newEntryId,
        characterId,
        sourceApp: target.sourceApp,
        type: "core",
        content: summary,
        importance: Number.isFinite(target.importance) ? target.importance : 0.95,
        accessCount: target.accessCount ?? 0,
        createdAt: now,
        updatedAt: now,
        metadata: {
            ...(target.metadata ?? {}),
            origin: "core_summary",
            active: true,
            coreSummaryRound: round,
            previousCoreSummaryId: target.id,
            summarizedLongTermEntries: source.totalLongTerm,
            timeSpan: `${source.earliest} ~ ${source.latest}`,
            resummarizedFrom: target.id,
            ...(cleanedInstruction ? { resummarizeInstruction: cleanedInstruction } : {}),
        },
    };
    await saveMemoryEntry(next);
    await saveMemoryEntry({
        ...target,
        updatedAt: now,
        metadata: {
            ...(target.metadata ?? {}),
            active: false,
            [REVISION_META_KEYS.by]: newEntryId,
            [REVISION_META_KEYS.at]: now,
            [REVISION_META_KEYS.weight]: DEFAULT_REVISION_WEIGHT,
        },
    });
    return { success: true, newEntryId };
}

/** 供界面显示：核心记忆当前状态摘要（含「还有多少条长期记忆待处理」） */
export async function describeCoreMemoryState(characterId: string): Promise<{
    hasProfile: boolean;
    version: number;
    entryCount: number;
    chars: number;
    statusMessage: string;
    pendingCount: number;
}> {
    const profile = loadCoreProfile(characterId);
    const progress = loadCoreProgress(characterId);
    const config = loadMemoryConfig();
    const entries = profile?.entries ?? [];
    const capacity = buildCoreCapacityReport(entries, config.coreMemoryMaxChars ?? 12000);
    const pending = pickPendingLongTerm(await loadCandidateLongTerm(characterId), progress);
    const status = progress.lastStatus === "failed"
        ? describeCoreUpdateStatus("failed").message
        : progress.lastStatus === "success_no_change"
            ? describeCoreUpdateStatus("success_no_change").message
            : progress.lastStatus === "success"
                ? describeCoreUpdateStatus("success").message
                : "尚未生成过核心记忆。";
    return {
        hasProfile: Boolean(profile && profile.version > 0),
        version: profile?.version ?? 0,
        entryCount: entries.length,
        chars: capacity.chars,
        statusMessage: status,
        pendingCount: pending.length,
    };
}

export { CORE_MEMORY_OUTPUT_PROTOCOL, emptyCoreDelta, isCoreCategory, countCoreProfileChars };
export type { CoreCategory, CoreProfile, CoreProfileVersion, CoreProfileVersionReason };
