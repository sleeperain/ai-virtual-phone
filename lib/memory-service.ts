// lib/memory-service.ts
// High-level memory orchestration: retrieve long-term memories for prompt injection.

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntriesByType, incrementMemoryAccessCounts } from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { generateEmbedding, resolveEmbeddingModel, computeHybridMemoryScore } from "./memory-embedding";
import { estimateTokens } from "./token-counter";
import { extractMemoryStructuredMeta } from "./memory-summarizer";
import { sortMemoriesByDateThenImportance } from "./memory-injector";
import { effectiveImportance, isEntrySuperseded } from "./memory-revision";
import { filterRecallableEntries } from "./memory-entry-state";
import {
    CORE_MEMORY_INJECTION_INTRO,
    formatCoreProfileForInjection,
    loadCoreProfile,
    resolveCoreMemoryMode,
} from "./core-memory-profile";

/**
 * Retrieve relevant long-term memories for prompt injection.
 * Strategy:
 *   1. When vectorRecallEnabled is true and (totalTokens > budget OR entries.length > topK):
 *      compute hybrid relevance score (vector cosine + keyword match + importance + recency + access count),
 *      filter by vectorMinScore (milestone memories with importance >= 0.9 are exempted),
 *      take up to topK and fill until longTermTokenBudget.
 *   2. Fallback when vector recall is disabled or unavailable:
 *      if over budget, prioritize by importance & date until budget.
 *   3. Final output ordering: ordered by eventDate first (newest date at the top),
 *      then by importance descending within the same day.
 */
export async function retrieveMemoriesForPrompt(
    characterId: string,
    currentContext: string,
    config: MemoryConfig
): Promise<MemoryEntry[]> {
    // 召回只排除「最近删除」里的条目。事件盒已移除，当年归档进盒子的旧记忆与那时的盒总结
    // 都还原成普通长期记忆，照常参与打分，不再被「由盒总结代表」的规则挡在 Prompt 外面。
    const longTermEntries = filterRecallableEntries(await loadMemoryEntriesByType(characterId, "long_term"));
    if (longTermEntries.length === 0 || !currentContext.trim()) return [];

    const budget = config.longTermTokenBudget;
    const topK = Math.max(3, Math.min(100, config.vectorRecallTopK ?? 15));
    const minScore = Math.max(0.05, Math.min(0.85, config.vectorMinScore ?? 0.38));

    // Calculate total tokens for all entries
    let totalTokens = 0;
    for (const entry of longTermEntries) {
        totalTokens += estimateTokens(entry.content) + 4;
    }

    let selected: MemoryEntry[] = [];
    const shouldRunVectorFilter = config.vectorRecallEnabled && (totalTokens > budget || longTermEntries.length > topK);

    if (!shouldRunVectorFilter && totalTokens <= budget) {
        selected = longTermEntries;
    } else {
        const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
        const canUseEmbedding = Boolean(embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig));

        if (config.vectorRecallEnabled) {
            const queryEmbedding = canUseEmbedding && embeddingApiConfig
                ? await generateEmbedding(currentContext, embeddingApiConfig, { isQuery: true })
                : null;

            const scored = longTermEntries.map(entry => {
                const kws = Array.isArray(entry.metadata?.keywords) && (entry.metadata.keywords as unknown[]).length > 0
                    ? (entry.metadata.keywords as unknown[]).map(String)
                    : extractMemoryStructuredMeta(entry.content).keywords;
                const score = computeHybridMemoryScore(entry, currentContext, queryEmbedding, kws);
                return { entry, score };
            });

            scored.sort((a, b) => b.score - a.score);

            // Filter by minimum hybrid score (milestone memories with importance >= 0.9 are always kept)
            const qualified = scored.filter(item => {
                // 里程碑豁免也按「修订后的有效重要性」算：
                // 否则一条已被改写的旧记忆能靠原始高分绕过阈值，重新冒到新版本前面。
                const imp = effectiveImportance(item.entry, 0.8);
                return item.score >= minScore || imp >= 0.9;
            });

            // Ensure at least top 3 highest-scoring entries are kept even if all scored low
            const baseCandidates = (qualified.length >= 3 ? qualified : scored.slice(0, Math.min(5, scored.length)))
                .slice(0, topK)
                .map(s => s.entry);

            // 事件盒脉络串联已移除：召回只按相关度/预算独立挑选，不再为了「同一件事前后呼应」
            // 把同盒的其它条目强行绑进上下文——那会让不相干的内容被一起塞进 Prompt。
            selected = fillByBudget(baseCandidates, budget);
        }

        if (selected.length === 0) {
            const sorted = sortMemoriesByDateThenImportance(longTermEntries, 0.8);
            selected = fillByBudget(sorted, budget);
        }
    }

    if (selected.length > 0) {
        void incrementMemoryAccessCounts(selected.map(e => e.id));
    }

    // Order injected memories by eventDate first, then importance descending within the same day
    return sortMemoriesByDateThenImportance(selected, 0.8);
}

export async function retrieveCoreMemoriesForPrompt(
    characterId: string,
    config: MemoryConfig,
): Promise<MemoryEntry[]> {
    // ── 覆盖式核心记忆：只有「当前生效档案」进上下文 ──
    // 历史版本永不参与注入；即使某一版历史条目与当前对话语义更贴，也不召回。
    const mode = resolveCoreMemoryMode(characterId);
    if (mode === "profile") {
        const profile = loadCoreProfile(characterId);
        if (!profile || profile.entries.length === 0) return [];
        const body = formatCoreProfileForInjection(profile.entries);
        if (!body) return [];
        const content = `${CORE_MEMORY_INJECTION_INTRO}\n\n${body}`;
        const tokens = estimateTokens(content) + 4;
        if (tokens > config.coreMemoryTokenBudget) {
            // 核心记忆默认完整注入：这里只提醒，**绝不按条目截断**（截断会丢认知）
            console.warn(
                `[CoreMemory] 当前核心档案约占 ${tokens} tokens，超过核心记忆预算 ${config.coreMemoryTokenBudget}，仍完整注入，建议整理档案。`,
            );
        }
        // 包成一条「合成条目」交给现有的注入管线：所有上下文入口（聊天/重新生成/续写等）
        // 走的是同一条 retrieveCoreMemoriesForPrompt → formatCoreMemories 路径，行为天然一致。
        const synthetic: MemoryEntry = {
            id: `core_profile_${characterId}`,
            characterId,
            sourceApp: "chat",
            type: "core",
            content,
            importance: 1,
            createdAt: profile.updatedAt,
            updatedAt: profile.updatedAt,
            metadata: {
                origin: "core_profile",
                active: true,
                coreProfileVersion: profile.version,
                eventDate: profile.updatedAt.slice(0, 10),
            },
        };
        return [synthetic];
    }

    // ── 旧版追加式核心记忆（尚未迁移）：保持原样，绝不会与新版档案同时注入 ──
    const coreEntries = filterRecallableEntries(await loadMemoryEntriesByType(characterId, "core"));
    if (coreEntries.length === 0) return [];

    // 核心记忆不再演替：每轮提炼出来的核心记忆都保留参与注入，按时间排下来就是角色的成长脉络，
    // 不再「只有最新一轮进 Prompt」。这里只排除两类：已移除的角色反思旧条目，
    // 以及被用户在「重新总结」里明确接替掉的旧版本（那是手动操作留下的 supersededBy 标记）。
    const candidateEntries = coreEntries.filter(e => {
        if (e.metadata?.origin === "character_reflection") {
            return false;
        }
        return !isEntrySuperseded(e);
    });

    // Selection stage: active & effective importance first so budget never drops critical milestones
    const prioritySorted = [...candidateEntries].sort((a, b) => {
        const aActive = a.metadata?.active ? 1 : 0;
        const bActive = b.metadata?.active ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const impA = effectiveImportance(a, 0.95);
        const impB = effectiveImportance(b, 0.95);
        if (Math.abs(impB - impA) > 0.001) return impB - impA;
        const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
        const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
        return bDate.localeCompare(aDate);
    });

    const selected = fillByBudget(prioritySorted, config.coreMemoryTokenBudget);
    if (selected.length > 0) {
        void incrementMemoryAccessCounts(selected.map(e => e.id));
    }
    // Injection stage: order by date first, then importance descending
    return sortMemoriesByDateThenImportance(selected, 0.95);
}

/** Pick entries in order until token budget is exhausted (skips oversized single entry to fit smaller ones). */
function fillByBudget(entries: MemoryEntry[], budget: number): MemoryEntry[] {
    const result: MemoryEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = estimateTokens(entry.content) + 4;
        if (used + tokens > budget) continue;
        result.push(entry);
        used += tokens;
    }
    return result;
}
