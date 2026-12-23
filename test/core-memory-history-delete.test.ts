// test/core-memory-history-delete.test.ts
// 历史版本：默认保留数量降到 10；支持手动删除单个版本 / 清空全部。

import { describe, expect, it, beforeEach } from "vitest";
import {
    clearCoreVersions,
    commitCoreProfile,
    createEmptyProfile,
    deleteCoreVersion,
    listCoreVersions,
    loadCoreProfile,
    type CoreCategory,
    type CoreEntry,
    type CoreProfile,
    type CoreProfileVersion,
} from "@/lib/core-memory-profile";
import { DEFAULT_MEMORY_CONFIG } from "@/lib/memory-types";

const CHAR = "char_hist";
const NOW = "2026-02-01T10:00:00.000Z";

function entry(id: string, category: CoreCategory, content: string): CoreEntry {
    return {
        id,
        category,
        content,
        evidenceIds: [],
        createdAt: NOW,
        updatedAt: NOW,
        createdVersion: 1,
        updatedVersion: 1,
        source: "auto",
    };
}

function snapshot(version: number, content: string): CoreProfileVersion {
    return {
        version,
        characterId: CHAR,
        createdAt: NOW,
        reason: "auto_update",
        entries: [entry("C001", "self", content)],
    };
}

function profileWith(version: number, content: string): CoreProfile {
    return {
        ...createEmptyProfile(CHAR),
        version,
        nextEntrySeq: 2,
        entries: [entry("C001", "self", content)],
    };
}

beforeEach(() => {
    clearCoreVersions(CHAR);
    commitCoreProfile(CHAR, { ...createEmptyProfile(CHAR), version: 0, entries: [] }, null, 10);
});

describe("历史版本保留数量", () => {
    it("默认保留数量从 30 降到 10", () => {
        expect(DEFAULT_MEMORY_CONFIG.coreMemoryHistoryLimit).toBe(10);
    });

    it("超过上限时只丢最旧的版本", () => {
        for (let v = 1; v <= 12; v += 1) {
            commitCoreProfile(CHAR, profileWith(v, `第 ${v} 版`), snapshot(v, `第 ${v} 版`), 10);
        }
        const versions = listCoreVersions(CHAR);
        expect(versions).toHaveLength(10);
        // 最新的 12 .. 3 保留，最旧的 1、2 被丢掉
        expect(versions[0].version).toBe(12);
        expect(versions[versions.length - 1].version).toBe(3);
    });
});

describe("手动删除历史版本", () => {
    it("删掉指定版本：其余版本与当前档案都不动", () => {
        for (let v = 1; v <= 4; v += 1) {
            commitCoreProfile(CHAR, profileWith(v, `第 ${v} 版`), snapshot(v, `第 ${v} 版`), 10);
        }
        const res = deleteCoreVersion(CHAR, 2);
        expect(res.ok).toBe(true);
        expect(listCoreVersions(CHAR).map(v => v.version)).toEqual([4, 3, 1]);
        // 当前档案没被删
        expect(loadCoreProfile(CHAR)!.version).toBe(4);
        expect(loadCoreProfile(CHAR)!.entries[0].content).toBe("第 4 版");
    });

    it("删不存在的版本返回失败，不动数据", () => {
        commitCoreProfile(CHAR, profileWith(1, "第一版"), snapshot(1, "第一版"), 10);
        const res = deleteCoreVersion(CHAR, 99);
        expect(res.ok).toBe(false);
        expect(listCoreVersions(CHAR).map(v => v.version)).toEqual([1]);
    });

    it("清空全部历史版本：当前档案不受影响", () => {
        for (let v = 1; v <= 3; v += 1) {
            commitCoreProfile(CHAR, profileWith(v, `第 ${v} 版`), snapshot(v, `第 ${v} 版`), 10);
        }
        const res = clearCoreVersions(CHAR);
        expect(res.ok).toBe(true);
        expect(listCoreVersions(CHAR)).toEqual([]);
        expect(loadCoreProfile(CHAR)!.version).toBe(3);
    });
});
