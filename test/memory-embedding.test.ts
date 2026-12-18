// test/memory-embedding.test.ts
// 缩写 / 代号 / 专名的字面召回加分（memory-embedding）。
//
// 背景：用户只发一个两三个字母的缩写（XY）时，向量余弦近乎随机，
// 那条「上次解释过 XY 是什么意思」的记忆会被 minScore 挡在 Prompt 外面。
// 它在旧记忆里是逐字写着 XY 的，所以逐字命中必须能把分拉上来。

import { describe, expect, it } from "vitest";
import {
    computeHybridMemoryScore,
    extractQueryLiteralTerms,
    keywordSearch,
} from "@/lib/memory-embedding";
import type { MemoryEntry } from "@/lib/memory-types";

function makeEntry(overrides: Partial<MemoryEntry> & { content: string }): MemoryEntry {
    const now = "2026-01-10T10:00:00.000Z";
    return {
        id: "m1",
        characterId: "char1",
        sourceApp: "chat",
        type: "long_term",
        importance: 0.8,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    } as MemoryEntry;
}

describe("extractQueryLiteralTerms", () => {
    it("挑出拉丁缩写与代号", () => {
        expect(extractQueryLiteralTerms("XY是什么意思")).toContain("xy");
        expect(extractQueryLiteralTerms("k8s 那个")).toContain("k8s");
    });

    it("挑出书名号 / 引号里的中文专名", () => {
        const terms = extractQueryLiteralTerms("就是《四谎》啊");
        expect(terms).toContain("四谎");
    });

    it("跳过口语填充词与纯数字日期", () => {
        const terms = extractQueryLiteralTerms("ok 那就 2025-10-23 见");
        expect(terms).not.toContain("ok");
        expect(terms.some(t => /^[0-9._-]+$/.test(t))).toBe(false);
    });

    it("太短的 1 字词不算术语", () => {
        expect(extractQueryLiteralTerms("a")).toEqual([]);
    });
});

describe("computeHybridMemoryScore：字面命中加分", () => {
    // 两个维度相同、方向几乎不相关 / 略相关的向量：模拟「语料里语义弱」的缩写
    const queryEmbedding = [1, 0, 0, 0];
    const weakEmbedding = [0.1, 0.99, 0, 0];

    it("逐字写着缩写的那条，得分要越过召回阈值", () => {
        const hit = makeEntry({ content: "用户提到 XY 这个说法，角色解释过它指的是某某梗" });
        const miss = makeEntry({ id: "m2", content: "用户昨天去超市买了两盒草莓和一瓶牛奶" });

        const hitScore = computeHybridMemoryScore({ ...hit, embedding: weakEmbedding }, "XY是什么意思", queryEmbedding);
        const missScore = computeHybridMemoryScore({ ...miss, embedding: weakEmbedding }, "XY是什么意思", queryEmbedding);

        expect(hitScore).toBeGreaterThan(missScore);
        // 默认 minScore 是 0.38，命中那条要能过线
        expect(hitScore).toBeGreaterThanOrEqual(0.38);
    });

    it("缩写在别的单词里嵌着不算命中（词边界）", () => {
        const embedded = makeEntry({ content: "他说的是 proxy 和 xyzzy 这两个词" });
        const standalone = makeEntry({ id: "m2", content: "角色解释过 XY 是某个梗的缩写" });

        const embeddedScore = computeHybridMemoryScore({ ...embedded, embedding: weakEmbedding }, "XY", queryEmbedding);
        const standaloneScore = computeHybridMemoryScore({ ...standalone, embedding: weakEmbedding }, "XY", queryEmbedding);

        expect(standaloneScore).toBeGreaterThan(embeddedScore);
    });

    it("命中检索关键词也算命中", () => {
        const viaKeyword = makeEntry({
            content: "角色解释过一个网络说法的含义",
            metadata: { keywords: ["XY", "梗"] },
        });
        const baseline = makeEntry({ id: "m2", content: "角色解释过一个网络说法的含义" });

        const kwScore = computeHybridMemoryScore({ ...viaKeyword, embedding: weakEmbedding }, "XY", queryEmbedding);
        const baseScore = computeHybridMemoryScore({ ...baseline, embedding: weakEmbedding }, "XY", queryEmbedding);

        expect(kwScore).toBeGreaterThan(baseScore);
    });

    it("没有术语的普通提问不会被加分带偏", () => {
        const entry = makeEntry({ content: "用户提到 XY 这个说法" });
        const score = computeHybridMemoryScore({ ...entry, embedding: weakEmbedding }, "今天天气怎么样", queryEmbedding);
        // 只有 base(0.1) + importance(0.8*0.12=0.096) 这一档，不该出现 0.2+ 的字面加分
        expect(score).toBeLessThan(0.3);
    });
});

describe("keywordSearch：无向量路径也认缩写", () => {
    it("逐字命中缩写的记忆排在前面", () => {
        const entries = [
            makeEntry({ id: "a", content: "用户昨天去超市买了两盒草莓和一瓶牛奶，还聊到周末的安排" }),
            makeEntry({ id: "b", content: "用户提到 XY，角色解释过这是某个梗的缩写" }),
        ];
        const results = keywordSearch("XY是什么意思", entries, 5);
        expect(results.length).toBeGreaterThan(0);
        expect(results[0].entry.id).toBe("b");
    });
});
