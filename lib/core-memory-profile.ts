// lib/core-memory-profile.ts
// 覆盖式核心记忆（核心认知档案）。
//
// 与长期记忆的分工：
//   长期记忆 = 追加式的事件/事实档案（负责「记得发生过什么」）；
//   核心记忆 = 逻辑上只有一份「当前有效」的认知档案（负责「现在怎么想、怎么判断」）。
//
// 本模块只做数据层：档案模型、条目 ID 生成、增量操作应用、历史版本、处理进度、
// 提示词素材格式化。不发起任何 LLM 请求（见 core-memory-builder.ts）。
//
// 存储：走 kv-db（键按 characterId 隔离，与现有记忆共享的隔离范围保持一致：
// 现有记忆表以 characterId 为唯一归属键，不区分会话/存档，所以核心档案也按 characterId 隔离）。

import { kvGet, kvRemove, kvSet, registerDynamicPrefix } from "./kv-db";

// ── 分类 ──

export const CORE_CATEGORIES = ["others", "relationship", "self", "principles", "unresolved"] as const;
export type CoreCategory = (typeof CORE_CATEGORIES)[number];

export const CORE_CATEGORY_LABELS: Record<CoreCategory, string> = {
    others: "对他人的认识",
    relationship: "关系与感情",
    self: "对自己的认识",
    principles: "个人意愿与处事原则",
    unresolved: "尚未解决的重要问题",
};

export function isCoreCategory(value: unknown): value is CoreCategory {
    return typeof value === "string" && (CORE_CATEGORIES as readonly string[]).includes(value);
}

// ── 数据模型 ──

export type CoreEntrySource = "auto" | "manual";

export type CoreEntry = {
    /** 程序生成的稳定唯一 ID（如 C001），模型不可自行决定 */
    id: string;
    category: CoreCategory;
    content: string;
    /** 来源长期记忆 ID（追溯用，不参与注入） */
    evidenceIds: string[];
    createdAt: string;
    updatedAt: string;
    createdVersion: number;
    updatedVersion: number;
    source: CoreEntrySource;
    /** 用户锁定：仍然提供给模型理解，但自动更新不得修改/删除 */
    locked?: boolean;
};

export type CoreProfileUpdateKind = "auto" | "manual" | "restore" | "migration";

export type CoreProfile = {
    characterId: string;
    /** 当前生效版本号（从 1 起递增） */
    version: number;
    entries: CoreEntry[];
    createdAt: string;
    updatedAt: string;
    updatedBy: CoreProfileUpdateKind;
    /** 下一个认知条目序号（生成 C001 / C002 ...） */
    nextEntrySeq: number;
};

export type CoreProfileVersionReason =
    | "auto_update"
    | "manual_edit"
    | "manual_entry"
    | "manual_delete"
    | "restore"
    | "migration"
    | "rebuild";

export type CoreProfileChangeLog = {
    added: { id: string; category: CoreCategory; content: string }[];
    updated: { id: string; category: CoreCategory; before: string; after: string }[];
    deleted: { id: string; category: CoreCategory; content: string; reason?: string }[];
};

export type CoreProfileVersion = {
    version: number;
    characterId: string;
    createdAt: string;
    reason: CoreProfileVersionReason;
    /** 完整快照：恢复与对比都只用这一份，不依赖重放 */
    entries: CoreEntry[];
    note?: string;
    /** 本次实际参与判断的长期记忆范围（仅自动更新/重建有） */
    timeSpan?: string;
    processedMemoryIds?: string[];
    changeCounts?: { added: number; updated: number; deleted: number };
    changeLog?: CoreProfileChangeLog;
};

/** 长期记忆处理进度：与核心记忆内容更新相互独立 */
export type CoreMemoryProgress = {
    /** 已处理长期记忆的时间水位（取 createdAt/updatedAt 的较大值） */
    lastProcessedAt: string | null;
    /** 最近已处理过的长期记忆 ID（防止时间戳重复/精度不足导致的重复处理） */
    processedIds: string[];
    lastProcessedSequence: number;
    lastSuccessfulGenerationAt: string | null;
    lastAttemptAt?: string | null;
    lastStatus?: "success" | "success_no_change" | "failed" | "skipped_no_pending";
    lastError?: string;
};

export type CoreMemoryState = {
    profile: CoreProfile | null;
    progress: CoreMemoryProgress;
};

// ── 存储键（按 characterId 隔离，注册进 kv 迁移白名单） ──

const PROFILE_PREFIX = "ai_phone_core_profile_v1_";
const VERSIONS_PREFIX = "ai_phone_core_versions_v1_";
const PROGRESS_PREFIX = "ai_phone_core_progress_v1_";
const LEGACY_MIGRATION_PREFIX = "ai_phone_core_migration_v1_";
/** 「完整重建」中断后留下的续跑状态（逐批保存，成功后清除） */
const REBUILD_SESSION_PREFIX = "ai_phone_core_rebuild_v1_";

registerDynamicPrefix(PROFILE_PREFIX);
registerDynamicPrefix(VERSIONS_PREFIX);
registerDynamicPrefix(PROGRESS_PREFIX);
registerDynamicPrefix(LEGACY_MIGRATION_PREFIX);
registerDynamicPrefix(REBUILD_SESSION_PREFIX);

/** 历史版本默认保留数量（超出后按最旧丢弃；不会动当前档案，也不会动长期记忆） */
export const DEFAULT_CORE_VERSION_HISTORY_LIMIT = 30;
/** 进度里保留的已处理长期记忆 ID 数量上限 */
const PROCESSED_ID_INDEX_LIMIT = 3000;

function profileKey(characterId: string): string {
    return PROFILE_PREFIX + characterId;
}
function versionsKey(characterId: string): string {
    return VERSIONS_PREFIX + characterId;
}
function progressKey(characterId: string): string {
    return PROGRESS_PREFIX + characterId;
}

function emptyProgress(): CoreMemoryProgress {
    return {
        lastProcessedAt: null,
        processedIds: [],
        lastProcessedSequence: 0,
        lastSuccessfulGenerationAt: null,
        lastAttemptAt: null,
        lastStatus: undefined,
        lastError: undefined,
    };
}

function safeParse<T>(raw: string | undefined | null): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

// ── 读取 ──

export function loadCoreProfile(characterId: string): CoreProfile | null {
    if (!characterId) return null;
    const parsed = safeParse<CoreProfile>(kvGet(profileKey(characterId)));
    if (!parsed || typeof parsed !== "object") return null;
    return normalizeProfile(parsed, characterId);
}

function normalizeProfile(profile: CoreProfile, characterId: string): CoreProfile {
    const entries: CoreEntry[] = Array.isArray(profile.entries) ? profile.entries
        .filter(e => e && typeof e.id === "string" && isCoreCategory(e.category) && typeof e.content === "string")
        .map(e => ({
            ...e,
            evidenceIds: Array.isArray(e.evidenceIds) ? e.evidenceIds.map(String) : [],
            createdAt: e.createdAt || new Date(0).toISOString(),
            updatedAt: e.updatedAt || e.createdAt || new Date(0).toISOString(),
            createdVersion: Number.isFinite(e.createdVersion) ? e.createdVersion : 1,
            updatedVersion: Number.isFinite(e.updatedVersion) ? e.updatedVersion : 1,
            source: e.source === "manual" ? "manual" : "auto",
        }))
        : [];
    const version = Number.isFinite(profile.version) ? profile.version : 0;
    const maxSeq = entries.reduce((max, entry) => {
        const n = Number(/^C(\d+)$/.exec(entry.id)?.[1] ?? 0);
        return n > max ? n : max;
    }, 0);
    return {
        characterId: profile.characterId || characterId,
        version,
        entries,
        createdAt: profile.createdAt || new Date().toISOString(),
        updatedAt: profile.updatedAt || new Date().toISOString(),
        updatedBy: profile.updatedBy || "auto",
        nextEntrySeq: Math.max(maxSeq + 1, Number(profile.nextEntrySeq) || 1),
    };
}

export function listCoreVersions(characterId: string): CoreProfileVersion[] {
    if (!characterId) return [];
    const parsed = safeParse<CoreProfileVersion[]>(kvGet(versionsKey(characterId)));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(v => v && typeof v.version === "number" && Array.isArray(v.entries))
        .sort((a, b) => b.version - a.version);
}

export function getCoreVersion(characterId: string, version: number): CoreProfileVersion | null {
    return listCoreVersions(characterId).find(v => v.version === version) ?? null;
}

/**
 * 手动删掉一条历史版本（只删这一个历史快照）。
 * 当前生效档案不动、长期记忆不动；别的历史版本也不动。
 */
export function deleteCoreVersion(characterId: string, version: number): { ok: boolean; error?: string } {
    if (!characterId) return { ok: false, error: "缺少角色" };
    const versions = listCoreVersions(characterId);
    const rest = versions.filter(v => v.version !== version);
    if (rest.length === versions.length) return { ok: false, error: `找不到版本 v${version}` };
    try {
        persistVersions(characterId, rest);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: `删除历史版本失败：${(err as Error)?.message || String(err)}` };
    }
}

/** 清空该角色的全部历史版本（当前生效档案不受影响） */
export function clearCoreVersions(characterId: string): { ok: boolean; error?: string } {
    if (!characterId) return { ok: false, error: "缺少角色" };
    try {
        persistVersions(characterId, []);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: `清空历史版本失败：${(err as Error)?.message || String(err)}` };
    }
}

export function loadCoreProgress(characterId: string): CoreMemoryProgress {
    if (!characterId) return emptyProgress();
    const parsed = safeParse<CoreMemoryProgress>(kvGet(progressKey(characterId)));
    if (!parsed || typeof parsed !== "object") return emptyProgress();
    return {
        ...emptyProgress(),
        ...parsed,
        processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds.map(String) : [],
    };
}

export function loadCoreMemoryState(characterId: string): CoreMemoryState {
    return { profile: loadCoreProfile(characterId), progress: loadCoreProgress(characterId) };
}

// ── 完整重建的续跑状态（中断后可接着跑，不必从头再来） ──

export type CoreRebuildSession = {
    characterId: string;
    /** 本次重建要处理的所有长期记忆 id（按时间顺序固定下来，续跑沿用同一份范围） */
    memoryIds: string[];
    /** 已成功处理掉的前 N 条（= 已处理批次的边界） */
    doneCount: number;
    /** 已应用过的增量结果（临时档案，续跑时从这里继续） */
    tempProfile: CoreProfile;
    /** 已处理计数（与 doneCount 对应，供进度提示用） */
    processedCount: number;
    totalBatches: number;
    earliest: string;
    latest: string;
    startedAt: string;
    updatedAt: string;
    /** 上一次失败的原因（给界面显示「上次中断：…」） */
    lastError?: string;
};

export function loadCoreRebuildSession(characterId: string): CoreRebuildSession | null {
    if (!characterId) return null;
    const parsed = safeParse<CoreRebuildSession>(kvGet(REBUILD_SESSION_PREFIX + characterId));
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.memoryIds) || !parsed.tempProfile) return null;
    const temp = normalizeProfile(parsed.tempProfile as CoreProfile, characterId);
    return {
        ...parsed,
        memoryIds: parsed.memoryIds.map(String),
        doneCount: Number.isFinite(parsed.doneCount) ? Math.max(0, Number(parsed.doneCount)) : 0,
        processedCount: Number.isFinite(parsed.processedCount) ? Math.max(0, Number(parsed.processedCount)) : 0,
        totalBatches: Number.isFinite(parsed.totalBatches) ? Number(parsed.totalBatches) : 1,
        tempProfile: temp,
    };
}

export function saveCoreRebuildSession(session: CoreRebuildSession): void {
    kvSet(REBUILD_SESSION_PREFIX + session.characterId, JSON.stringify(session));
}

/** 清除续跑状态（重建成功 / 用户放弃 / 从头重建时调用） */
export function clearCoreRebuildSession(characterId: string): void {
    if (!characterId) return;
    kvRemove(REBUILD_SESSION_PREFIX + characterId);
}

// ── 写入 ──

function persistProfile(profile: CoreProfile): void {
    kvSet(profileKey(profile.characterId), JSON.stringify(profile));
}

function persistVersions(characterId: string, versions: CoreProfileVersion[]): void {
    kvSet(versionsKey(characterId), JSON.stringify(versions));
}

export function saveCoreProgress(characterId: string, progress: CoreMemoryProgress): void {
    const trimmed: CoreMemoryProgress = {
        ...progress,
        processedIds: progress.processedIds.slice(-PROCESSED_ID_INDEX_LIMIT),
    };
    kvSet(progressKey(characterId), JSON.stringify(trimmed));
}

/** 创建一份空档案（version=0，尚未发布任何版本） */
export function createEmptyProfile(characterId: string): CoreProfile {
    const now = new Date().toISOString();
    return {
        characterId,
        version: 0,
        entries: [],
        createdAt: now,
        updatedAt: now,
        updatedBy: "auto",
        nextEntrySeq: 1,
    };
}

/** 生成下一个认知条目 ID（程序生成，模型不可见地依赖它做校验） */
export function allocateCoreEntryId(profile: CoreProfile): { id: string; nextSeq: number } {
    let seq = Math.max(1, profile.nextEntrySeq || 1);
    const existing = new Set(profile.entries.map(e => e.id));
    let id = `C${String(seq).padStart(3, "0")}`;
    while (existing.has(id)) {
        seq += 1;
        id = `C${String(seq).padStart(3, "0")}`;
    }
    return { id, nextSeq: seq + 1 };
}

/**
 * 落盘一次核心档案更新：
 * 内容（profile）、版本快照（versions）与处理进度（progress）三者一起写。
 * 由于 kv-db 是单体键值存储、没有跨键事务，这里用「固定写入顺序 + 写入后回读校验」保证
 * 任一步失败都不会留下「进度已推进但内容没保存」的半成品：
 *   1) 先写历史版本快照（出错不影响当前档案）；
 *   2) 再写当前档案；
 *   3) 回读确认当前档案版本号正确后，才调用方允许推进处理进度（见 commitCoreProgress）。
 */
export function commitCoreProfile(
    characterId: string,
    nextProfile: CoreProfile,
    versionSnapshot: CoreProfileVersion | null,
    historyLimit: number = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): { ok: boolean; error?: string } {
    try {
        if (versionSnapshot) {
            const versions = listCoreVersions(characterId);
            if (!versions.some(v => v.version === versionSnapshot.version)) {
                versions.unshift(versionSnapshot);
            } else {
                const idx = versions.findIndex(v => v.version === versionSnapshot.version);
                versions[idx] = versionSnapshot;
            }
            const limit = Math.max(1, Math.floor(historyLimit) || DEFAULT_CORE_VERSION_HISTORY_LIMIT);
            persistVersions(characterId, versions.slice(0, limit));
        }
        persistProfile(nextProfile);
        const check = loadCoreProfile(characterId);
        if (!check || check.version !== nextProfile.version) {
            return { ok: false, error: "核心记忆保存校验失败（写入后版本号不一致）" };
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: `核心记忆保存失败：${(err as Error)?.message || String(err)}` };
    }
}

/** 只有在核心档案确认落盘后，才允许推进长期记忆处理进度 */
export function commitCoreProgress(characterId: string, progress: CoreMemoryProgress): void {
    saveCoreProgress(characterId, progress);
}

// ── 内容比较 / 统计 ──

/** 档案内容指纹：用于判断是否真的发生了变化（无变化不建新版本） */
export function coreProfileFingerprint(entries: CoreEntry[]): string {
    return entries
        .map(e => `${e.id}|${e.category}|${e.content}|${e.locked ? "L" : ""}`)
        .sort()
        .join("\n");
}

export function countCoreProfileChars(entries: CoreEntry[]): number {
    return entries.reduce((sum, e) => sum + Array.from(e.content.trim()).length, 0);
}

/** 归档快照：深拷贝条目，避免后续修改污染历史版本 */
export function cloneCoreEntries(entries: CoreEntry[]): CoreEntry[] {
    return entries.map(e => ({ ...e, evidenceIds: [...(e.evidenceIds ?? [])] }));
}

// ── 提示词素材：已有认知条目 ──

/**
 * 给模型看的「当前完整核心记忆」：带条目 ID、分类与正文，一条一行。
 * 空档案返回空串（由调用方决定占位文案，不放「无」之类的假条目）。
 */
export function formatExistingCoreForPrompt(entries: CoreEntry[]): string {
    if (entries.length === 0) return "";
    const lines: string[] = [];
    for (const category of CORE_CATEGORIES) {
        const group = entries.filter(e => e.category === category);
        if (group.length === 0) continue;
        lines.push(`【${CORE_CATEGORY_LABELS[category]} / ${category}】`);
        for (const entry of group) {
            const lock = entry.locked ? "（锁定）" : "";
            lines.push(`[${entry.id}][${entry.category}]${lock} ${entry.content}`);
        }
        lines.push("");
    }
    return lines.join("\n").trim();
}

// ── 提示词素材：本周期长期记忆 ──

export type CoreLongTermItem = {
    id: string;
    eventDay: string;
    content: string;
    timestamp: string;
    superseeded?: boolean;
};

/** 本周期待处理的长期记忆：带真实长期记忆 ID，一条一行 */
export function formatPendingLongTermForPrompt(items: CoreLongTermItem[]): string {
    if (items.length === 0) return "";
    return items
        .map(item => `[${item.id}][${item.eventDay}] ${item.content}`)
        .join("\n");
}

// ── 增量操作协议（结构化输出） ──

export type CoreDeltaAdd = {
    category: CoreCategory;
    content: string;
    evidence_ids: string[];
};
export type CoreDeltaUpdate = {
    id: string;
    category?: CoreCategory;
    content: string;
    evidence_ids?: string[];
};
export type CoreDeltaDelete = {
    id: string;
    reason?: string;
    evidence_ids?: string[];
};
export type CoreDeltaOps = {
    add: CoreDeltaAdd[];
    update: CoreDeltaUpdate[];
    delete: CoreDeltaDelete[];
};

export type CoreDeltaParseResult =
    | { ok: true; ops: CoreDeltaOps }
    | { ok: false; error: string };

/** 空操作：合法的「本周期无核心认知变化」 */
export function emptyCoreDelta(): CoreDeltaOps {
    return { add: [], update: [], delete: [] };
}

/**
 * 解析模型输出。只接受 JSON 对象（允许 ```json 代码块围栏与前后空白），
 * 不做自然语言正则解析——纯文本/解释性文字一律判失败。
 */
export function parseCoreDeltaOutput(raw: string): CoreDeltaParseResult {
    const text = (raw ?? "").trim();
    if (!text) return { ok: false, error: "模型返回为空" };

    let candidate = text;
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    if (fence) candidate = fence[1].trim();
    else {
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        if (start !== -1 && end > start) candidate = text.slice(start, end + 1);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(candidate);
    } catch {
        return { ok: false, error: "模型输出不是合法 JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "模型输出不是 JSON 对象" };
    }
    const obj = parsed as Record<string, unknown>;
    const keys = ["add", "update", "delete"];
    if (!keys.some(k => k in obj)) {
        return { ok: false, error: "输出缺少 add / update / delete 字段（疑似旧式纯文本总结）" };
    }
    for (const key of keys) {
        if (key in obj && obj[key] !== undefined && !Array.isArray(obj[key])) {
            return { ok: false, error: `字段 ${key} 不是数组` };
        }
    }
    const readArray = (key: string): unknown[] => (Array.isArray(obj[key]) ? (obj[key] as unknown[]) : []);

    const ops: CoreDeltaOps = { add: [], update: [], delete: [] };
    for (const item of readArray("add")) {
        if (!item || typeof item !== "object") return { ok: false, error: "add 中存在非对象条目" };
        const a = item as Record<string, unknown>;
        ops.add.push({
            category: a.category as CoreCategory,
            content: typeof a.content === "string" ? a.content : "",
            evidence_ids: toIdArray(a.evidence_ids),
        });
    }
    for (const item of readArray("update")) {
        if (!item || typeof item !== "object") return { ok: false, error: "update 中存在非对象条目" };
        const u = item as Record<string, unknown>;
        ops.update.push({
            id: typeof u.id === "string" ? u.id.trim() : "",
            category: u.category === undefined ? undefined : (u.category as CoreCategory),
            content: typeof u.content === "string" ? u.content : "",
            evidence_ids: u.evidence_ids === undefined ? undefined : toIdArray(u.evidence_ids),
        });
    }
    for (const item of readArray("delete")) {
        if (!item || typeof item !== "object") return { ok: false, error: "delete 中存在非对象条目" };
        const d = item as Record<string, unknown>;
        ops.delete.push({
            id: typeof d.id === "string" ? d.id.trim() : "",
            reason: typeof d.reason === "string" ? d.reason : undefined,
            evidence_ids: d.evidence_ids === undefined ? undefined : toIdArray(d.evidence_ids),
        });
    }
    return { ok: true, ops };
}

function toIdArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map(v => String(v ?? "").trim()).filter(Boolean);
}

export type CoreDeltaValidationOptions = {
    /** 本次允许引用的长期记忆 ID 白名单（本轮纳入处理的那些） */
    allowedEvidenceIds?: Set<string>;
    /** 当前档案规模小于该值时不做「大规模修改」保护（避免少量条目误触发） */
    guardMinEntries?: number;
    /** 单次最多删除占当前档案的比例（默认 0.5） */
    maxDeleteRatio?: number;
    /** 单次最多修改/删除占当前档案的比例（默认 1，即不额外限制数量但要求确认） */
    maxTouchRatio?: number;
    /** 单次 add 上限 */
    maxAdd?: number;
    /** 允许的最大正文长度（字符） */
    maxEntryChars?: number;
};

export type CoreDeltaValidationResult = {
    ok: boolean;
    errors: string[];
    /** 需要通过额外确认才能应用的大规模修改（默认一律拦下） */
    requiresConfirmation: boolean;
    reason?: string;
};

const DEFAULT_MAX_ENTRY_CHARS = 400;

/** 严格校验模型的增量操作；校验失败一律不写库 */
export function validateCoreDelta(
    ops: CoreDeltaOps,
    profile: CoreProfile,
    options: CoreDeltaValidationOptions = {},
): CoreDeltaValidationResult {
    const errors: string[] = [];
    const entriesById = new Map(profile.entries.map(e => [e.id, e]));
    const allowedEvidence = options.allowedEvidenceIds;
    const maxEntryChars = options.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS;

    const checkEvidence = (ids: string[], where: string) => {
        if (!allowedEvidence) return;
        for (const id of ids) {
            if (!allowedEvidence.has(id)) errors.push(`${where} 引用了不在本周期范围内的长期记忆 ID：${id}`);
        }
    };
    const checkContent = (content: string, where: string) => {
        const trimmed = (content ?? "").trim();
        if (!trimmed) errors.push(`${where} 正文为空`);
        else if (Array.from(trimmed).length > maxEntryChars) {
            errors.push(`${where} 正文过长（${Array.from(trimmed).length} 字，上限 ${maxEntryChars}）`);
        }
    };

    if (!Array.isArray(ops.add) || !Array.isArray(ops.update) || !Array.isArray(ops.delete)) {
        return { ok: false, errors: ["add / update / delete 必须都是数组"], requiresConfirmation: false };
    }

    const touchedIds = new Set<string>();
    const updatedIds = new Set<string>();
    const deletedIds = new Set<string>();

    ops.add.forEach((item, i) => {
        const where = `add[${i}]`;
        if (!isCoreCategory(item.category)) errors.push(`${where} 分类无效：${String(item.category)}`);
        checkContent(item.content, where);
        checkEvidence(item.evidence_ids ?? [], where);
    });

    ops.update.forEach((item, i) => {
        const where = `update[${i}]`;
        const id = (item.id ?? "").trim();
        if (!id) return errors.push(`${where} 缺少 id`);
        if (updatedIds.has(id)) errors.push(`${where} 重复修改同一条认知：${id}`);
        if (deletedIds.has(id)) errors.push(`${where} 同一条认知不能既修改又删除：${id}`);
        updatedIds.add(id);
        touchedIds.add(id);
        const target = entriesById.get(id);
        if (!target) return errors.push(`${where} 引用了当前档案中不存在的认知 ID：${id}`);
        if (target.locked) errors.push(`${where} 目标认知已锁定，不允许自动修改：${id}`);
        if (item.category !== undefined && !isCoreCategory(item.category)) {
            errors.push(`${where} 分类无效：${String(item.category)}`);
        }
        checkContent(item.content, where);
        if (item.evidence_ids) checkEvidence(item.evidence_ids, where);
    });

    ops.delete.forEach((item, i) => {
        const where = `delete[${i}]`;
        const id = (item.id ?? "").trim();
        if (!id) return errors.push(`${where} 缺少 id`);
        if (deletedIds.has(id)) errors.push(`${where} 重复删除同一条认知：${id}`);
        if (updatedIds.has(id)) errors.push(`${where} 同一条认知不能既修改又删除：${id}`);
        deletedIds.add(id);
        const target = entriesById.get(id);
        if (!target) return errors.push(`${where} 引用了当前档案中不存在的认知 ID：${id}`);
        if (target.locked) errors.push(`${where} 目标认知已锁定，不允许自动删除：${id}`);
        if (item.evidence_ids) checkEvidence(item.evidence_ids, where);
    });

    const maxAdd = options.maxAdd ?? 8;
    if (ops.add.length > maxAdd) errors.push(`单次新增条目过多（${ops.add.length}，上限 ${maxAdd}）`);

    // 大规模修改保护：档案本身很少时不触发
    const guardMin = options.guardMinEntries ?? 6;
    const maxDeleteRatio = options.maxDeleteRatio ?? 0.5;
    const currentCount = profile.entries.length;
    let requiresConfirmation = false;
    let reason: string | undefined;
    if (currentCount >= guardMin && deletedIds.size > Math.max(2, Math.floor(currentCount * maxDeleteRatio))) {
        requiresConfirmation = true;
        reason = `本次拟删除 ${deletedIds.size} / ${currentCount} 条认知，超过保护阈值`;
    } else if (currentCount >= guardMin && touchedIds.size === currentCount && currentCount > 0) {
        requiresConfirmation = true;
        reason = "本次拟修改当前档案的全部认知，需要人工确认";
    }

    const ok = errors.length === 0 && !requiresConfirmation;
    return { ok, errors, requiresConfirmation, reason };
}

/** 归一化正文，用于「完全相同 / 明显重复」去重 */
function normalizeCoreText(text: string): string {
    return (text ?? "")
        .replace(/[\s\u3000]+/g, "")
        .replace(/[，。、；：！？,.;:!?"'“”‘’（）()《》【】\[\]-]/g, "")
        .toLowerCase();
}

export type ApplyCoreDeltaResult = {
    profile: CoreProfile;
    changeLog: CoreProfileChangeLog;
    skippedDuplicates: CoreDeltaAdd[];
    changed: boolean;
};

/**
 * 把校验通过的增量操作应用到档案上（纯函数）。
 * 未被操作涉及的条目原样保留（ID、正文、时间、元数据一律不动）。
 * 新增条目 ID 由程序分配；更新保留原 ID，并保留原有证据追溯关系。
 */
export function applyCoreDelta(
    profile: CoreProfile,
    ops: CoreDeltaOps,
    meta: { version: number; now?: string },
): ApplyCoreDeltaResult {
    const now = meta.now ?? new Date().toISOString();
    const version = meta.version;

    const working: CoreProfile = {
        ...profile,
        version,
        entries: cloneCoreEntries(profile.entries),
        nextEntrySeq: profile.nextEntrySeq,
    };
    const changeLog: CoreProfileChangeLog = { added: [], updated: [], deleted: [] };
    const skippedDuplicates: CoreDeltaAdd[] = [];

    const existingKeys = new Set(
        working.entries.map(e => `${e.category}::${normalizeCoreText(e.content)}`),
    );

    // delete：只移除当前档案里的条目，长期记忆与历史版本不受影响
    for (const item of ops.delete) {
        const idx = working.entries.findIndex(e => e.id === item.id);
        if (idx === -1) continue;
        const [removed] = working.entries.splice(idx, 1);
        changeLog.deleted.push({
            id: removed.id,
            category: removed.category,
            content: removed.content,
            reason: item.reason,
        });
        existingKeys.delete(`${removed.category}::${normalizeCoreText(removed.content)}`);
    }

    // update：保留原 ID；证据取并集（不无故丢历史依据）
    for (const item of ops.update) {
        const target = working.entries.find(e => e.id === item.id);
        if (!target) continue;
        const nextCategory = item.category ?? target.category;
        const nextContent = item.content.trim();
        const mergedEvidence = Array.from(new Set([...(target.evidenceIds ?? []), ...(item.evidence_ids ?? [])]));
        if (target.content === nextContent && target.category === nextCategory
            && mergedEvidence.length === (target.evidenceIds ?? []).length) {
            // 内容没有任何实质变化：不记修改、不产生新版本
            continue;
        }
        const before = target.content;
        target.category = nextCategory;
        target.content = nextContent;
        target.evidenceIds = mergedEvidence;
        target.updatedAt = now;
        target.updatedVersion = version;
        changeLog.updated.push({ id: target.id, category: nextCategory, before, after: nextContent });
    }

    // add：统一由程序生成 ID；与现有条目完全相同的新增直接跳过（不产生重复认知）
    for (const item of ops.add) {
        const content = (item.content ?? "").trim();
        if (!content || !isCoreCategory(item.category)) continue;
        const key = `${item.category}::${normalizeCoreText(content)}`;
        if (existingKeys.has(key)) {
            skippedDuplicates.push(item);
            continue;
        }
        const { id, nextSeq } = allocateCoreEntryId(working);
        working.nextEntrySeq = nextSeq;
        working.entries.push({
            id,
            category: item.category,
            content,
            evidenceIds: Array.from(new Set(item.evidence_ids ?? [])),
            createdAt: now,
            updatedAt: now,
            createdVersion: version,
            updatedVersion: version,
            source: "auto",
        });
        existingKeys.add(key);
        changeLog.added.push({ id, category: item.category, content });
    }

    const changed = changeLog.added.length + changeLog.updated.length + changeLog.deleted.length > 0
        || coreProfileFingerprint(working.entries) !== coreProfileFingerprint(profile.entries);
    working.updatedBy = "auto";
    working.updatedAt = now;

    return { profile: working, changeLog, skippedDuplicates, changed };
}

export function isChangeLogEmpty(log: CoreProfileChangeLog): boolean {
    return log.added.length === 0 && log.updated.length === 0 && log.deleted.length === 0;
}

// ── 手动编辑（单条增改删） ──

export type CoreManualOpResult =
    | { ok: true; profile: CoreProfile; version: CoreProfileVersion }
    | { ok: false; error: string };

function bumpProfile(profile: CoreProfile, entries: CoreEntry[], now: string): CoreProfile {
    return {
        ...profile,
        version: profile.version + 1,
        entries,
        updatedAt: now,
        updatedBy: "manual",
    };
}

export function addCoreEntryManually(
    profile: CoreProfile,
    input: { category: CoreCategory; content: string; evidenceIds?: string[] },
    historyLimit = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): CoreManualOpResult {
    const content = (input.content ?? "").trim();
    if (!content) return { ok: false, error: "认知正文不能为空" };
    if (!isCoreCategory(input.category)) return { ok: false, error: "分类无效" };
    const now = new Date().toISOString();
    const nextVersion = profile.version + 1;
    const workingEntries = cloneCoreEntries(profile.entries);
    const { id, nextSeq } = allocateCoreEntryId({ ...profile, entries: workingEntries });
    workingEntries.push({
        id,
        category: input.category,
        content,
        evidenceIds: input.evidenceIds ?? [],
        createdAt: now,
        updatedAt: now,
        createdVersion: nextVersion,
        updatedVersion: nextVersion,
        source: "manual",
    });
    const next: CoreProfile = {
        ...bumpProfile(profile, workingEntries, now),
        nextEntrySeq: nextSeq,
    };
    const changeLog: CoreProfileChangeLog = {
        added: [{ id, category: input.category, content }],
        updated: [],
        deleted: [],
    };
    return {
        ok: true,
        profile: next,
        version: buildVersionSnapshot(next, "manual_entry", changeLog, historyLimit),
    };
}

export function updateCoreEntryManually(
    profile: CoreProfile,
    entryId: string,
    patch: { category?: CoreCategory; content?: string; locked?: boolean; evidenceIds?: string[] },
    historyLimit = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): CoreManualOpResult {
    const target = profile.entries.find(e => e.id === entryId);
    if (!target) return { ok: false, error: "找不到这条认知" };
    const nextContent = patch.content === undefined ? target.content : patch.content.trim();
    if (!nextContent) return { ok: false, error: "认知正文不能为空" };
    const nextCategory = patch.category ?? target.category;
    if (!isCoreCategory(nextCategory)) return { ok: false, error: "分类无效" };
    const now = new Date().toISOString();
    const nextVersion = profile.version + 1;
    const workingEntries = cloneCoreEntries(profile.entries);
    const mutable = workingEntries.find(e => e.id === entryId)!;
    const before = mutable.content;
    mutable.content = nextContent;
    mutable.category = nextCategory;
    mutable.updatedAt = now;
    mutable.updatedVersion = nextVersion;
    if (patch.locked !== undefined) mutable.locked = patch.locked;
    if (patch.evidenceIds) {
        mutable.evidenceIds = Array.from(new Set([...(mutable.evidenceIds ?? []), ...patch.evidenceIds]));
    }
    const next = bumpProfile(profile, workingEntries, now);
    const changeLog: CoreProfileChangeLog = {
        added: [],
        updated: [{ id: entryId, category: nextCategory, before, after: nextContent }],
        deleted: [],
    };
    return { ok: true, profile: next, version: buildVersionSnapshot(next, "manual_edit", changeLog, historyLimit) };
}

export function deleteCoreEntryManually(
    profile: CoreProfile,
    entryId: string,
    historyLimit = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): CoreManualOpResult {
    const target = profile.entries.find(e => e.id === entryId);
    if (!target) return { ok: false, error: "找不到这条认知" };
    const now = new Date().toISOString();
    const workingEntries = cloneCoreEntries(profile.entries).filter(e => e.id !== entryId);
    const next = bumpProfile(profile, workingEntries, now);
    const changeLog: CoreProfileChangeLog = {
        added: [],
        updated: [],
        deleted: [{ id: entryId, category: target.category, content: target.content, reason: "用户手动删除" }],
    };
    return { ok: true, profile: next, version: buildVersionSnapshot(next, "manual_delete", changeLog, historyLimit) };
}

export function setCoreEntryLocked(
    profile: CoreProfile,
    entryId: string,
    locked: boolean,
    historyLimit = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): CoreManualOpResult {
    return updateCoreEntryManually(profile, entryId, { locked }, historyLimit);
}

// ── 版本快照 ──

export function buildVersionSnapshot(
    profile: CoreProfile,
    reason: CoreProfileVersionReason,
    changeLog: CoreProfileChangeLog | null,
    _historyLimit: number = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    extra?: { timeSpan?: string; processedMemoryIds?: string[]; note?: string },
): CoreProfileVersion {
    return {
        version: profile.version,
        characterId: profile.characterId,
        createdAt: profile.updatedAt,
        reason,
        entries: cloneCoreEntries(profile.entries),
        note: extra?.note,
        timeSpan: extra?.timeSpan,
        processedMemoryIds: extra?.processedMemoryIds,
        changeCounts: changeLog
            ? {
                added: changeLog.added.length,
                updated: changeLog.updated.length,
                deleted: changeLog.deleted.length,
            }
            : undefined,
        changeLog: changeLog ?? undefined,
    };
}

/** 传入一个「版本条目的完整拷贝」即可得到一份指向它的档案（不改版本号，由调用方决定） */
export function profileFromVersionEntries(profile: CoreProfile, entries: CoreEntry[], version: number, now: string): CoreProfile {
    const maxSeq = entries.reduce((max, entry) => {
        const n = Number(/^C(\d+)$/.exec(entry.id)?.[1] ?? 0);
        return n > max ? n : max;
    }, 0);
    return {
        ...profile,
        version,
        entries: cloneCoreEntries(entries),
        updatedAt: now,
        updatedBy: "restore",
        nextEntrySeq: Math.max(maxSeq + 1, profile.nextEntrySeq || 1),
    };
}

export type RestoreCoreVersionResult =
    | { ok: true; profile: CoreProfile; version: CoreProfileVersion }
    | { ok: false; error: string };

/**
 * 恢复历史版本：把指定版本的内容复制成一个**新的当前版本**，历史版本全部保留（不删不改）。
 * 绝不回退长期记忆处理进度（进度由 core-memory-builder 控制，本函数不碰 progress）。
 */
export function restoreCoreVersionProfile(
    profile: CoreProfile,
    targetVersion: CoreProfileVersion,
    historyLimit = DEFAULT_CORE_VERSION_HISTORY_LIMIT,
): RestoreCoreVersionResult {
    if (!targetVersion || !Array.isArray(targetVersion.entries)) return { ok: false, error: "历史版本不存在" };
    const now = new Date().toISOString();
    const nextVersion = profile.version + 1;
    const restoredEntries = cloneCoreEntries(targetVersion.entries).map(e => ({
        ...e,
        updatedVersion: nextVersion,
    }));
    const next: CoreProfile = {
        ...profile,
        version: nextVersion,
        entries: restoredEntries,
        updatedAt: now,
        updatedBy: "restore",
        nextEntrySeq: Math.max(
            profile.nextEntrySeq || 1,
            restoredEntries.reduce((max, entry) => {
                const n = Number(/^C(\d+)$/.exec(entry.id)?.[1] ?? 0);
                return n > max ? n : max;
            }, 0) + 1,
        ),
    };
    const snapshot = buildVersionSnapshot(next, "restore", null, historyLimit, {
        note: `恢复自版本 v${targetVersion.version}`,
    });
    return { ok: true, profile: next, version: snapshot };
}

// ── 输出协议（程序固定维护，用户改写提示词不会破坏解析） ──

export const CORE_MEMORY_OUTPUT_PROTOCOL = `═══ 输出协议（程序硬性要求，必须严格遵守，不得改写）═══
只输出一个 JSON 对象，禁止输出任何解释、思考过程、Markdown 标题或代码围栏以外的文字。
JSON 结构固定为三个数组：
{"add":[],"update":[],"delete":[]}

- add：新增一条独立认知。字段：category、content、evidence_ids（数组）。
- update：修改当前核心记忆中已有的某条认知。字段：id、category、content、evidence_ids（数组）。
- delete：删除已经失效、被推翻或需要合并的认知。字段：id、reason、evidence_ids（数组）。
- 没有对应操作时，数组保持为空数组。本周期没有值得修改的认知时输出
  {"add":[],"update":[],"delete":[]}，这是完全正常的结果。
- content 用第三人称、朴素直白的中文，单条 20~80 字，不超过 200 字；不复述事件经过，不写剧情摘要。
- category 只能是以下五个值之一：others（对他人的认识）、relationship（关系与感情）、
  self（对自己的认识）、principles（个人意愿与处事原则）、unresolved（尚未解决的重要问题）。
- update / delete 只能使用【已有核心记忆】中真实出现过的条目 id；不得编造 id，不得使用其他角色的 id。
- 同一条认知不能在同一次输出中既 update 又 delete；同一条也不能被重复 update。
- evidence_ids 只能引用【新增长期记忆】中真实出现过的长期记忆 id。
- 已被标注为「锁定」的认知，不得出现在 update 或 delete 中。
- 不得输出 JSON 之外的任何内容；不得输出空字符串或纯文本总结。`;

// ── 提示词组装 ──

export type CorePromptVars = {
    charName: string;
    charProfile: string;
    previous: string;
    events: string;
    earliest: string;
    latest: string;
};

/**
 * 用用户模板（可自定义）+ 程序固定协议组装核心记忆更新提示词。
 * 用户模板里负责「认知提炼规则」与语言风格；协议段由本函数强制追加，用户改不掉。
 */
export function assembleCoreUpdatePrompt(template: string, vars: CorePromptVars, extraNote?: string): string {
    const previousBlock = vars.previous || "（当前核心记忆为空，尚无任何认知条目）";
    let prompt = (template || "")
        .replace(/\{\{charName\}\}/gi, vars.charName)
        .replace(/\{\{char\}\}/gi, vars.charName)
        .replace(/\{\{charProfile\}\}/gi, vars.charProfile)
        .replace(/\{\{previous\}\}/gi, previousBlock)
        .replace(/\{\{events\}\}/gi, vars.events)
        .replace(/\{\{longTermMemories\}\}/gi, vars.events)
        .replace(/\{\{earliest\}\}/gi, vars.earliest)
        .replace(/\{\{latest\}\}/gi, vars.latest);
    if (extraNote) prompt = `${prompt}\n\n${extraNote}`;
    // 协议段固定追加在末尾，避免用户在自定义模板里删掉/写坏解析要求
    if (!prompt.includes("═══ 输出协议（程序硬性要求")) {
        prompt = `${prompt}\n\n${CORE_MEMORY_OUTPUT_PROTOCOL}`;
    }
    return prompt;
}

// ── 旧版追加式核心记忆的迁移状态 ──

export type LegacyCoreMigrationState = {
    /** 是否已经完成旧版迁移（完成后旧版追加记录不再注入角色上下文） */
    migrated: boolean;
    migratedAt?: string;
    /** 旧版条目里被跳过/保留的数量，便于展示「原记录仍可查看」 */
    legacyEntryCount?: number;
    note?: string;
};

export function loadLegacyCoreMigrationState(characterId: string): LegacyCoreMigrationState {
    if (!characterId) return { migrated: false };
    const parsed = safeParse<LegacyCoreMigrationState>(kvGet(LEGACY_MIGRATION_PREFIX + characterId));
    if (!parsed || typeof parsed !== "object") return { migrated: false };
    return { migrated: Boolean(parsed.migrated), ...parsed };
}

export function saveLegacyCoreMigrationState(characterId: string, state: LegacyCoreMigrationState): void {
    kvSet(LEGACY_MIGRATION_PREFIX + characterId, JSON.stringify(state));
}

/**
 * 兼容状态判定：
 * - 已经有覆盖式档案（version > 0）→ 使用新档案，旧版追加记录一律不注入；
 * - 还没有档案、也没做过迁移 → 暂时沿用旧版注入（避免老用户核心记忆突然消失），
 *   但前端会明确提示可迁移；两者永远不会同时注入。
 */
export function resolveCoreMemoryMode(characterId: string): "profile" | "legacy" {
    const profile = loadCoreProfile(characterId);
    if (profile && profile.version > 0) return "profile";
    return "legacy";
}

// ── 容量统计 ──

export type CoreCapacityReport = {
    chars: number;
    entryCount: number;
    maxChars: number;
    softLimit: number;
    overLimit: boolean;
    nearLimit: boolean;
};

export function buildCoreCapacityReport(entries: CoreEntry[], maxChars: number): CoreCapacityReport {
    const chars = countCoreProfileChars(entries);
    const softLimit = maxChars * 0.85;
    return {
        chars,
        entryCount: entries.length,
        maxChars,
        softLimit,
        overLimit: chars > maxChars,
        nearLimit: chars > softLimit,
    };
}

// ── 角色扮演上下文注入格式 ──

/** 注入块开头的一段语义说明：核心记忆是「自身经历形成的认识」，不是行为指令 */
export const CORE_MEMORY_INJECTION_INTRO = [
    "以下内容是你在过去经历中逐渐形成、目前仍然有效的认识、感情、态度和处事原则。",
    "这些内容是你自身经历的一部分，不是要求你在每次回复中刻意表现的行为指令；",
    "在相关情境中自然延续这些认识，不必主动提及、解释或反复强调。",
    "",
    "当这些内容明确记录了你经过实际经历形成的态度变化时，在对应范围内以当前有效态度为准；",
    "没有发生变化的身份、性格和基础设定仍然有效。",
].join("\n");

/**
 * 把「当前生效的核心认知档案」格式化成可注入角色上下文的文本。
 * 不注入：条目 ID、来源证据 ID、版本号、修改日志、JSON 操作。
 * 空分类不显示标题；档案为空时返回空串（不注入空标题、不注入占位）。
 */
export function formatCoreProfileForInjection(entries: CoreEntry[]): string {
    if (!entries || entries.length === 0) return "";
    const blocks: string[] = [];
    for (const category of CORE_CATEGORIES) {
        const group = entries.filter(e => e.category === category && e.content.trim());
        if (group.length === 0) continue;
        blocks.push(`【${CORE_CATEGORY_LABELS[category]}】\n${group.map(e => `- ${e.content.trim()}`).join("\n")}`);
    }
    if (blocks.length === 0) return "";
    return blocks.join("\n\n");
}

export function hasCoreProfileContent(entries: CoreEntry[]): boolean {
    return (entries ?? []).some(e => isCoreCategory(e.category) && e.content.trim().length > 0);
}

// ── 变化对比（给界面展示用） ──

export type CoreChangeView = {
    added: { id: string; category: CoreCategory; content: string }[];
    updated: { id: string; category: CoreCategory; before: string; after: string }[];
    deleted: { id: string; category: CoreCategory; content: string; reason?: string }[];
    isEmpty: boolean;
};

export function buildCoreChangeView(version: CoreProfileVersion | null | undefined): CoreChangeView {
    const log = version?.changeLog;
    const view: CoreChangeView = {
        added: log?.added ?? [],
        updated: log?.updated ?? [],
        deleted: log?.deleted ?? [],
        isEmpty: true,
    };
    view.isEmpty = view.added.length === 0 && view.updated.length === 0 && view.deleted.length === 0;
    return view;
}

/** 变化对比的自然语言文本（供界面「本次变化」区显示） */
export function describeCoreChangeView(view: CoreChangeView): string {
    if (view.isEmpty) return "本次更新没有核心认知变化。";
    const lines: string[] = [];
    if (view.added.length > 0) {
        lines.push("新增：");
        for (const item of view.added) {
            lines.push(`+ 【${CORE_CATEGORY_LABELS[item.category]}】${item.content}`);
        }
    }
    if (view.updated.length > 0) {
        lines.push("修改：");
        for (const item of view.updated) {
            lines.push(`- ${item.before}`);
            lines.push(`+ ${item.after}`);
        }
    }
    if (view.deleted.length > 0) {
        lines.push("删除：");
        for (const item of view.deleted) {
            lines.push(`- ${item.content}${item.reason ? `（原因：${item.reason}）` : ""}`);
        }
    }
    return lines.join("\n");
}

// ── 生成状态 ──

export type CoreUpdateStatusKind =
    | "success"
    | "success_no_change"
    | "skipped_no_pending"
    | "failed";

export type CoreUpdateStatus = {
    kind: CoreUpdateStatusKind;
    message: string;
    added?: number;
    updated?: number;
    deleted?: number;
    version?: number;
    at?: string;
};

export function describeCoreUpdateStatus(kind: CoreUpdateStatusKind, detail?: { added?: number; updated?: number; deleted?: number }): CoreUpdateStatus {
    if (kind === "success") {
        const a = detail?.added ?? 0;
        const u = detail?.updated ?? 0;
        const d = detail?.deleted ?? 0;
        const parts: string[] = [];
        if (a) parts.push(`新增 ${a} 条`);
        if (u) parts.push(`修改 ${u} 条`);
        if (d) parts.push(`删除 ${d} 条`);
        return { kind, message: `更新成功，${parts.join("、") || "已更新核心认知"}。`, ...detail };
    }
    if (kind === "success_no_change") {
        return { kind, message: "更新成功，本周期没有核心认知变化（原档案保持不动）。" };
    }
    if (kind === "skipped_no_pending") {
        return { kind, message: "暂无待处理的长期记忆。" };
    }
    return { kind, message: "更新失败，原有核心记忆未受影响。" };
}

// ── 展示用辅助 ──

/** 把认知档案按分类分组，供界面渲染 */
export function groupCoreEntries(entries: CoreEntry[]): { category: CoreCategory; label: string; entries: CoreEntry[] }[] {
    return CORE_CATEGORIES
        .map(category => ({
            category,
            label: CORE_CATEGORY_LABELS[category],
            entries: entries.filter(e => e.category === category),
        }))
        .filter(group => group.entries.length > 0);
}

// ── 待处理长期记忆的选择与进度推进（纯函数，供 builder 与测试共用） ──

export type PendingSelectOptions = {
    /** 忽略已有进度（「完整重建」用） */
    ignoreProgress?: boolean;
    /** 只取事件日期在这个闭区间内的条目 */
    from?: string;
    to?: string;
};

/**
 * 选出「尚未被核心记忆处理过」的长期记忆。
 * 两条判据同时生效：
 *   1) processedIds 里有这个 id → 已处理（主判据：补录旧日期、编辑旧记忆都不会漏）；
 *   2) 没有 id 索引的老数据：时间水位 lastProcessedAt 兜底（时间戳 ≤ 水位即视为已处理）。
 */
export function selectPendingLongTerm<T extends CoreLongTermItem>(
    items: T[],
    progress: CoreMemoryProgress,
    options: PendingSelectOptions = {},
): T[] {
    const processed = new Set(progress.processedIds ?? []);
    const hasIdIndex = processed.size > 0;
    const watermark = progress.lastProcessedAt;
    const picked = items.filter(item => {
        if (options.from && item.eventDay < options.from) return false;
        if (options.to && item.eventDay > options.to) return false;
        if (options.ignoreProgress) return true;
        if (processed.has(item.id)) return false;
        if (!hasIdIndex && watermark && item.timestamp <= watermark) return false;
        return true;
    });
    return [...picked].sort((a, b) =>
        a.eventDay.localeCompare(b.eventDay)
        || a.timestamp.localeCompare(b.timestamp)
        || a.id.localeCompare(b.id));
}

/** 截出本轮要处理的一批（生成期间新增的留给下一轮） */
export function takeBatchItems<T>(items: T[], batchSize: number): T[] {
    const size = Math.max(1, Math.floor(batchSize) || 1);
    return items.slice(0, size);
}

/**
 * 推进处理进度：只把「本批次实际处理过的」id 记进已处理索引，
 * 并且水位只在水位之后的条目上取最大值（不会因为补录的旧日期把水位往回拉）。
 */
export function mergeCoreProgressProcessed(
    progress: CoreMemoryProgress,
    processedItems: { id: string; timestamp: string }[],
    now: string,
    status: CoreMemoryProgress["lastStatus"],
): CoreMemoryProgress {
    const maxTs = processedItems.reduce((max, item) => (item.timestamp > max ? item.timestamp : max), "");
    const prevWatermark = progress.lastProcessedAt ?? "";
    return {
        ...progress,
        lastProcessedAt: maxTs > prevWatermark ? maxTs : (progress.lastProcessedAt ?? null),
        processedIds: Array.from(new Set([...(progress.processedIds ?? []), ...processedItems.map(i => i.id)])),
        lastProcessedSequence: (progress.lastProcessedSequence ?? 0) + processedItems.length,
        lastSuccessfulGenerationAt: now,
        lastAttemptAt: now,
        lastStatus: status,
        lastError: undefined,
    };
}

/** 乐观锁判定：模型返回时，档案版本号是否已经和「生成前的基础版本」不一致 */
export function isStaleCoreDeltaBase(currentVersion: number, baseVersion: number): boolean {
    return currentVersion !== baseVersion;
}
