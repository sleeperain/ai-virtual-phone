// test/core-memory-rebuild-resume.test.ts
// 「完整重建」中断后能接着跑：续跑状态（CoreRebuildSession）的存取与边界判定。

import { describe, expect, it, beforeEach } from "vitest";
import {
    clearCoreRebuildSession,
    createEmptyProfile,
    loadCoreRebuildSession,
    saveCoreRebuildSession,
} from "@/lib/core-memory-profile";
import { getCoreRebuildResumeInfo } from "@/lib/core-memory-builder";

const CHAR = "char_resume";

beforeEach(() => {
    clearCoreRebuildSession(CHAR);
});

describe("重建续跑状态", () => {
    it("没跑过 / 已清除时没有续跑信息", () => {
        expect(loadCoreRebuildSession(CHAR)).toBeNull();
        expect(getCoreRebuildResumeInfo(CHAR).resumable).toBe(false);
    });

    it("跑到一半中断：进度被保留，doneCount < 总数 → 可继续", () => {
        const temp = { ...createEmptyProfile(CHAR), nextEntrySeq: 3 };
        saveCoreRebuildSession({
            characterId: CHAR,
            memoryIds: ["L1", "L2", "L3", "L4"],
            doneCount: 2,
            tempProfile: temp,
            processedCount: 2,
            totalBatches: 2,
            earliest: "2026-01-01",
            latest: "2026-01-04",
            startedAt: "2026-02-01T10:00:00.000Z",
            updatedAt: "2026-02-01T10:00:05.000Z",
            lastError: "网络中断",
        });
        const info = getCoreRebuildResumeInfo(CHAR);
        expect(info.resumable).toBe(true);
        expect(info.doneCount).toBe(2);
        expect(info.totalCount).toBe(4);
        expect(info.lastError).toBe("网络中断");

        const session = loadCoreRebuildSession(CHAR)!;
        expect(session.memoryIds).toEqual(["L1", "L2", "L3", "L4"]);
        expect(session.doneCount).toBe(2);
        expect(session.tempProfile.nextEntrySeq).toBe(3);
    });

    it("全部跑完后不再算可继续", () => {
        saveCoreRebuildSession({
            characterId: CHAR,
            memoryIds: ["L1", "L2"],
            doneCount: 2,
            tempProfile: createEmptyProfile(CHAR),
            processedCount: 2,
            totalBatches: 1,
            earliest: "2026-01-01",
            latest: "2026-01-02",
            startedAt: "2026-02-01T10:00:00.000Z",
            updatedAt: "2026-02-01T10:00:05.000Z",
        });
        expect(getCoreRebuildResumeInfo(CHAR).resumable).toBe(false);
    });

    it("清除后回到未开始状态（成功 / 放弃进度重来）", () => {
        saveCoreRebuildSession({
            characterId: CHAR,
            memoryIds: ["L1"],
            doneCount: 0,
            tempProfile: createEmptyProfile(CHAR),
            processedCount: 0,
            totalBatches: 1,
            earliest: "2026-01-01",
            latest: "2026-01-01",
            startedAt: "2026-02-01T10:00:00.000Z",
            updatedAt: "2026-02-01T10:00:00.000Z",
        });
        expect(getCoreRebuildResumeInfo(CHAR).resumable).toBe(true);
        clearCoreRebuildSession(CHAR);
        expect(loadCoreRebuildSession(CHAR)).toBeNull();
        expect(getCoreRebuildResumeInfo(CHAR).resumable).toBe(false);
    });
});
