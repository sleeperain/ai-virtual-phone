// lib/dwelling-cohab.ts
// 共同居所（同居）：同一住所的多个角色共用同一份栖所布局。
//
// 设计要点：
// - 一份居所 = 一份布局。布局仍存在栖所原有的 IndexedDB 表里，只是键换成 `cohab:<id>`，
//   因此生图引用、物品 HTML 缓存、备份导出等既有逻辑全部原样复用。
// - 成员角色查询自己房间时，通过 resolveDwellingOwnerKey() 解析到居所键，
//   所以聊天/查手机里注入的「栖所」上下文也自动变成共同居所的布局，无需改提示词装配。
// - 成员关系存在 kv（IndexedDB）里并登记进数据管理层：它必须和布局一起被备份、
//   一起被清理。以前它是个裸 localStorage 键，只有「缓存与未分类数据」兜底收它，
//   于是清一次缓存就把成员关系清掉、布局还在库里没人解析得到 = 整个家消失；
//   备份只勾常用模块时也带不走它，换设备后房间全看不见。
// - 同步读取：kv 有内存缓存，水合完成后可以同步读。

import { isKvHydrated, kvGet, kvSet, registerKvMigration } from "./kv-db";

export type CohabEntry = {
    id: string;
    /** 居所名称，可随时改名 */
    name: string;
    /** 家庭地址（可选，可以为空）；填了会注入到生成提示词里 */
    address?: string;
    /** 共同居住的角色 id（一个角色只会属于一个居所） */
    memberIds: string[];
    /** 生成布局时使用谁的角色卡与 API/预设绑定（缺省用第一个成员） */
    generatorCharId?: string;
    createdAt: string;
    updatedAt: string;
};

const STORAGE_KEY = "dwelling_cohab_entries_v1";
// 旧版本把它写在 localStorage：登记迁移，启动水合时自动搬进 kv 并清掉旧键
registerKvMigration(STORAGE_KEY);

/** 居所布局在栖所存储里的键前缀（和角色 id 区分开） */
export const COHAB_KEY_PREFIX = "cohab:";

let _cache: CohabEntry[] | null = null;

function nowIso(): string {
    return new Date().toISOString();
}

function uniq(ids: string[]): string[] {
    const out: string[] = [];
    for (const id of ids) {
        if (typeof id === "string" && id && !out.includes(id)) out.push(id);
    }
    return out;
}

function sanitizeMemberIds(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return uniq(raw.filter((v): v is string => typeof v === "string"));
}

function sanitizeEntry(raw: unknown): CohabEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id) return null;
    const memberIds = sanitizeMemberIds(obj.memberIds);
    if (memberIds.length === 0) return null;
    const generator = typeof obj.generatorCharId === "string" ? obj.generatorCharId : undefined;
    const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : nowIso();
    const address = typeof obj.address === "string" ? obj.address.trim().slice(0, 80) : "";
    return {
        id,
        name: (typeof obj.name === "string" && obj.name.trim()) || "共同居所",
        address: address || undefined,
        memberIds,
        generatorCharId: generator && memberIds.includes(generator) ? generator : memberIds[0],
        createdAt,
        updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : createdAt,
    };
}

function readFromStorage(): CohabEntry[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const entries: CohabEntry[] = [];
        const seenIds = new Set<string>();
        const seenMembers = new Set<string>();
        for (const item of parsed) {
            const entry = sanitizeEntry(item);
            if (!entry || seenIds.has(entry.id)) continue;
            // 一个角色只属于一个居所：重复成员以先出现的条目为准
            const members = entry.memberIds.filter(id => !seenMembers.has(id));
            if (members.length === 0) continue;
            for (const id of members) seenMembers.add(id);
            seenIds.add(entry.id);
            entries.push({
                ...entry,
                memberIds: members,
                generatorCharId: entry.generatorCharId && members.includes(entry.generatorCharId) ? entry.generatorCharId : members[0],
            });
        }
        return entries;
    } catch (e) {
        console.warn("[DwellingCohab] read error:", e);
        return [];
    }
}

function persist(entries: CohabEntry[]): void {
    if (typeof window === "undefined") return;
    _cache = entries;
    // kv 还没水合完成时读不到旧数据，此刻落盘等于拿新数据整包覆盖真实内容
    // （和 kv-db 注释里说的同一个坑）。这时候只更新内存，等水合后再写。
    if (!isKvHydrated()) {
        console.warn("[DwellingCohab] kv 尚未水合完成，本次修改暂只保存在内存中");
        return;
    }
    try {
        kvSet(STORAGE_KEY, JSON.stringify(entries));
    } catch (e) {
        console.warn("[DwellingCohab] write error:", e);
    }
}

// ── Read ──────────────────────────────────────

export function loadCohabEntries(): CohabEntry[] {
    if (_cache) return _cache;
    // SSR 阶段 / kv 还没水合：读不到不等于没有，绝不能把这个空结果缓存下来，
    // 否则本会话里永远认为「一个居所都没有」，随后的写入还会把它落盘成真的空
    if (typeof window === "undefined" || !isKvHydrated()) return [];
    _cache = readFromStorage();
    return _cache;
}

export function getCohabEntry(id: string): CohabEntry | null {
    return loadCohabEntries().find(e => e.id === id) ?? null;
}

export function findCohabForCharacter(characterId: string): CohabEntry | null {
    if (!characterId || characterId.startsWith(COHAB_KEY_PREFIX)) return null;
    return loadCohabEntries().find(e => e.memberIds.includes(characterId)) ?? null;
}

/** 该角色是否和至少一个其他角色同住（单人居所不算同居） */
export function isCohabResident(characterId: string): boolean {
    const entry = findCohabForCharacter(characterId);
    return Boolean(entry && entry.memberIds.length > 1);
}

/** 居所布局在栖所存储里使用的键 */
export function cohabLayoutKey(entryId: string): string {
    return `${COHAB_KEY_PREFIX}${entryId}`;
}

/**
 * 把一个「角色 id」解析成实际存放栖所布局的键：
 * 有共同居所时解析到 `cohab:<id>`，否则就是角色自己。
 * 传进来的已经是居所键时原样返回（用于直接操作居所数据）。
 */
export function resolveDwellingOwnerKey(characterId: string): string {
    if (!characterId) return characterId;
    if (characterId.startsWith(COHAB_KEY_PREFIX)) return characterId;
    const entry = findCohabForCharacter(characterId);
    return entry ? cohabLayoutKey(entry.id) : characterId;
}

/** 生成布局时真正使用的角色 id（决定角色卡、API/预设绑定、{{char}}） */
export function resolveCohabGeneratorId(entry: CohabEntry | null, fallbackCharId: string): string {
    if (!entry) return fallbackCharId;
    const gen = entry.generatorCharId;
    if (gen && entry.memberIds.includes(gen)) return gen;
    return entry.memberIds[0] ?? fallbackCharId;
}

// ── Write ─────────────────────────────────────

/** 把 members 从其它居所里摘掉；被摘空的居所直接作废 */
function stripMembersFromOthers(entries: CohabEntry[], ownerId: string, memberIds: string[]): CohabEntry[] {
    const set = new Set(memberIds);
    const out: CohabEntry[] = [];
    for (const e of entries) {
        if (e.id === ownerId) continue;
        const kept = e.memberIds.filter(id => !set.has(id));
        if (kept.length === 0) continue;
        if (kept.length === e.memberIds.length) {
            out.push(e);
            continue;
        }
        out.push({
            ...e,
            memberIds: kept,
            generatorCharId: e.generatorCharId && kept.includes(e.generatorCharId) ? e.generatorCharId : kept[0],
            updatedAt: nowIso(),
        });
    }
    return out;
}

export function createCohabEntry(input: { name?: string; address?: string; memberIds: string[]; generatorCharId?: string }): CohabEntry {
    const memberIds = sanitizeMemberIds(input.memberIds);
    const entry: CohabEntry = {
        id: `cb_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        name: (input.name ?? "").trim() || "共同居所",
        address: (input.address ?? "").trim().slice(0, 80) || undefined,
        memberIds,
        generatorCharId: input.generatorCharId && memberIds.includes(input.generatorCharId) ? input.generatorCharId : memberIds[0],
        createdAt: nowIso(),
        updatedAt: nowIso(),
    };
    const others = stripMembersFromOthers(loadCohabEntries(), entry.id, memberIds);
    persist([...others, entry]);
    return entry;
}

export function updateCohabEntry(
    id: string,
    patch: { name?: string; address?: string; memberIds?: string[]; generatorCharId?: string },
): CohabEntry | null {
    const current = loadCohabEntries();
    const existing = current.find(e => e.id === id);
    if (!existing) return null;

    const memberIds = patch.memberIds ? sanitizeMemberIds(patch.memberIds) : existing.memberIds;
    if (memberIds.length === 0) return null;
    const wantGen = patch.generatorCharId ?? existing.generatorCharId;
    const updated: CohabEntry = {
        ...existing,
        name: patch.name !== undefined ? ((patch.name ?? "").trim() || existing.name) : existing.name,
        address: patch.address !== undefined
            ? ((patch.address ?? "").trim().slice(0, 80) || undefined)
            : existing.address,
        memberIds,
        generatorCharId: wantGen && memberIds.includes(wantGen) ? wantGen : memberIds[0],
        updatedAt: nowIso(),
    };
    const others = stripMembersFromOthers(current, id, memberIds);
    persist([...others, updated]);
    return updated;
}

export function deleteCohabEntry(id: string): CohabEntry | null {
    const current = loadCohabEntries();
    const entry = current.find(e => e.id === id) ?? null;
    persist(current.filter(e => e.id !== id));
    return entry;
}

/** 成员角色被删除后清理居所（避免留下幽灵成员） */
export function pruneMissingMembers(existingCharacterIds: string[]): CohabEntry[] {
    const alive = new Set(existingCharacterIds);
    const current = loadCohabEntries();
    let changed = false;
    const next: CohabEntry[] = [];
    for (const e of current) {
        const kept = e.memberIds.filter(id => alive.has(id));
        if (kept.length === e.memberIds.length) {
            next.push(e);
            continue;
        }
        changed = true;
        if (kept.length === 0) continue;
        next.push({
            ...e,
            memberIds: kept,
            generatorCharId: e.generatorCharId && kept.includes(e.generatorCharId) ? e.generatorCharId : kept[0],
            updatedAt: nowIso(),
        });
    }
    if (changed) persist(next);
    return next;
}
