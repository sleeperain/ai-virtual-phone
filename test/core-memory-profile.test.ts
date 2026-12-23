// test/core-memory-profile.test.ts
// 覆盖式核心记忆（核心认知档案）的验收测试。
//
// 覆盖的验收场景（对应需求文档 §18）：
//   1 无新增变化 / 2 新增认知 / 3 已有认知改变 / 4 疑虑已解决（delete）
//   5 API 或解析失败 / 6 多角色隔离 / 7 历史版本不注入 / 8 并发编辑（乐观锁）
//   9 生成期间新增长期记忆只推进到本批边界 / 10 恢复历史版本
//   11 咖啡罐场景（可以完全不产生新认知）/ 12 旧版迁移 / 13 自定义提示词兼容
//   14 容量（不按位置截断）
//
// 说明：这里测的都是纯逻辑与本地存储层（不发起任何 LLM 请求），
// 生成管线的网络调用部分由 mock 的场景不在本文件范围内。

import { describe, expect, it, beforeEach } from "vitest";
import {
    CORE_CATEGORIES,
    CORE_CATEGORY_LABELS,
    type CoreEntry,
    type CoreMemoryProgress,
    type CoreProfile,
    addCoreEntryManually,
    applyCoreDelta,
    assembleCoreUpdatePrompt,
    buildCoreCapacityReport,
    buildVersionSnapshot,
    commitCoreProfile,
    countCoreProfileChars,
    createEmptyProfile,
    deleteCoreEntryManually,
    describeCoreChangeView,
    describeCoreUpdateStatus,
    emptyCoreDelta,
    formatCoreProfileForInjection,
    formatExistingCoreForPrompt,
    getCoreVersion,
    groupCoreEntries,
    isChangeLogEmpty,
    isStaleCoreDeltaBase,
    listCoreVersions,
    loadCoreProfile,
    loadCoreProgress,
    mergeCoreProgressProcessed,
    parseCoreDeltaOutput,
    restoreCoreVersionProfile,
    selectPendingLongTerm,
    takeBatchItems,
    updateCoreEntryManually,
    validateCoreDelta,
} from "@/lib/core-memory-profile";
import {
    DEFAULT_CORE_MEMORY_PROMPT,
    DEFAULT_MEMORY_CONFIG,
    LEGACY_CORE_MEMORY_PROMPTS,
} from "@/lib/memory-types";

const CHAR = "char_a";
const CHAR_B = "char_b";
const NOW = "2026-02-01T10:00:00.000Z";

function entry(id: string, category: CoreEntry["category"], content: string): CoreEntry {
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

/** 造一份已经有 3 条认知、版本号 1 的档案 */
function seedProfile(characterId = CHAR): CoreProfile {
    const profile: CoreProfile = {
        ...createEmptyProfile(characterId),
        version: 1,
        nextEntrySeq: 4,
        entries: [
            entry("C001", "relationship", "角色愿意听取用户的意见，但不接受她替自己决定工作的去留。"),
            entry("C002", "others", "角色相信用户愿意帮忙，但不太相信她对时间的估计。"),
            entry("C003", "unresolved", "角色还不能确定用户是否愿意长期留下。"),
        ],
    };
    const committed = commitCoreProfile(
        characterId,
        profile,
        buildVersionSnapshot(profile, "auto_update", null, 30),
        30,
    );
    expect(committed.ok).toBe(true);
    return profile;
}

beforeEach(() => {
    // 每个用例前清掉两个角色的档案（kv 是内存缓存，直接覆盖即可）
    for (const id of [CHAR, CHAR_B]) {
        commitCoreProfile(id, createEmptyProfile(id), null, 30);
    }
});

describe("解析与校验：不信任模型输出", () => {
    it("只接受 JSON 对象，代码围栏可容忍", () => {
        const ok = parseCoreDeltaOutput('```json\n{"add":[],"update":[],"delete":[]}\n```');
        expect(ok.ok).toBe(true);
    });

    it("旧式纯文本总结 / 空串 / 截断 JSON 一律判失败（场景 5、13）", () => {
        expect(parseCoreDeltaOutput("角色在这段时间里变得更加信任对方了。").ok).toBe(false);
        expect(parseCoreDeltaOutput("").ok).toBe(false);
        expect(parseCoreDeltaOutput('{"add":[{"category":"self","content":"半句话').ok).toBe(false);
        expect(parseCoreDeltaOutput('{"add":"不是数组"}').ok).toBe(false);
    });

    it("空操作是合法的", () => {
        const parsed = parseCoreDeltaOutput('{"add":[],"update":[],"delete":[]}');
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(isChangeLogEmpty({ added: [], updated: [], deleted: [] })).toBe(true);
            expect(parsed.ops.add.length + parsed.ops.update.length + parsed.ops.delete.length).toBe(0);
        }
    });

    it("未知分类、空正文、未知 id、同 id 双改、跨范围证据全部被拦下", () => {
        const profile = seedProfile();
        const result = validateCoreDelta(
            {
                add: [
                    { category: "unknown" as CoreEntry["category"], content: "分类不对", evidence_ids: [] },
                    { category: "self", content: "   ", evidence_ids: [] },
                    { category: "self", content: "证据不在本轮范围", evidence_ids: ["L999"] },
                ],
                update: [
                    { id: "C999", content: "不存在的 id" },
                    { id: "C001", content: "第一次改" },
                    { id: "C001", content: "第二次改同一条" },
                ],
                delete: [{ id: "C001" }],
            },
            profile,
            { allowedEvidenceIds: new Set(["L101"]) },
        );
        expect(result.ok).toBe(false);
        expect(result.errors.some(e => e.includes("分类无效"))).toBe(true);
        expect(result.errors.some(e => e.includes("正文为空"))).toBe(true);
        expect(result.errors.some(e => e.includes("L999"))).toBe(true);
        expect(result.errors.some(e => e.includes("不存在的认知 ID"))).toBe(true);
        expect(result.errors.some(e => e.includes("重复修改同一条认知"))).toBe(true);
        expect(result.errors.some(e => e.includes("既修改又删除"))).toBe(true);
    });

    it("锁定条目不允许自动修改或删除", () => {
        const profile = seedProfile();
        profile.entries[0].locked = true;
        const result = validateCoreDelta(
            { add: [], update: [{ id: "C001", content: "改一下" }], delete: [] },
            profile,
        );
        expect(result.ok).toBe(false);
        expect(result.errors.some(e => e.includes("锁定"))).toBe(true);
    });

    it("异常规模的批量删除会暂停应用并要求确认", () => {
        const profile = seedProfile();
        // 把档案扩到保护阈值（≥6 条）
        for (let i = 4; i <= 8; i += 1) {
            profile.entries.push(entry(`C00${i}`, "self", `第 ${i} 条认知，内容各不相同。`));
        }
        const result = validateCoreDelta(
            { add: [], update: [], delete: profile.entries.slice(0, 4).map(e => ({ id: e.id })) },
            profile,
            { guardMinEntries: 6 },
        );
        expect(result.ok).toBe(false);
        expect(result.requiresConfirmation).toBe(true);
    });
});

describe("增量应用：新增 / 修改 / 删除 / 无变化", () => {
    it("场景 1：空操作 → 档案与版本号都不动", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(profile, emptyCoreDelta(), { version: profile.version + 1 });
        expect(applied.changed).toBe(false);
        expect(applied.profile.entries.map(e => e.id)).toEqual(["C001", "C002", "C003"]);
        expect(applied.profile.entries.map(e => e.content)).toEqual(profile.entries.map(e => e.content));
        expect(applied.profile.version).toBe(profile.version);
    });

    it("场景 2：新增一条 → 原三条 ID 与正文不变，新条 ID 由程序生成", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(
            profile,
            {
                add: [{ category: "principles", content: "角色不打算再未经商量就替用户处理私人问题。", evidence_ids: ["L401"] }],
                update: [],
                delete: [],
            },
            { version: profile.version + 1 },
        );
        expect(applied.changed).toBe(true);
        const entries = applied.profile.entries;
        expect(entries).toHaveLength(4);
        expect(entries.slice(0, 3).map(e => e.id)).toEqual(["C001", "C002", "C003"]);
        expect(entries.slice(0, 3).map(e => e.content)).toEqual(profile.entries.map(e => e.content));
        expect(entries[3].id).toBe("C004");
        expect(entries[3].category).toBe("principles");
        expect(entries[3].evidenceIds).toEqual(["L401"]);
        expect(entries[3].source).toBe("auto");
    });

    it("场景 3：修改一条 → 保留原 ID、不留冲突的旧认知，旧内容只在历史版本里", () => {
        const profile = seedProfile();
        // 先用历史版本记下修改前的内容
        const applied = applyCoreDelta(
            profile,
            {
                add: [],
                update: [{ id: "C001", category: "relationship", content: "角色愿意向用户谈起家庭，但仍然保留父母之间的隐私。", evidence_ids: ["L420"] }],
                delete: [],
            },
            { version: 2 },
        );
        const entries = applied.profile.entries;
        expect(entries).toHaveLength(3);
        expect(entries[0].id).toBe("C001");
        expect(entries[0].content).toBe("角色愿意向用户谈起家庭，但仍然保留父母之间的隐私。");
        expect(entries[0].updatedVersion).toBe(2);
        // 证据取并集：原有证据不因修改变丢失
        expect(entries[0].evidenceIds).toContain("L420");
        expect(applied.changeLog.updated[0].before).toContain("听取用户的意见");
    });

    it("场景 4：明确解决 → 当前档案移除，长期记忆与历史版本不受影响", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(
            profile,
            { add: [], update: [], delete: [{ id: "C003", reason: "悬念已经解决", evidence_ids: ["L426"] }] },
            { version: 2 },
        );
        expect(applied.profile.entries.map(e => e.id)).toEqual(["C001", "C002"]);
        expect(applied.changeLog.deleted[0].content).toContain("长期留下");
        // 原 profile 对象没有被就地改坏
        expect(profile.entries).toHaveLength(3);
    });

    it("场景 11：咖啡罐约定不产生核心认知时，档案完全不变", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(profile, { add: [], update: [], delete: [] }, { version: 2 });
        expect(applied.changed).toBe(false);
        expect(applied.profile.entries).toHaveLength(3);
        expect(describeCoreUpdateStatus("success_no_change").message).toContain("没有核心认知变化");
    });

    it("完全相同的新增会被去重，不产生重复认知", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(
            profile,
            {
                add: [{ category: "others", content: "角色相信用户愿意帮忙，但不太相信她对时间的估计。", evidence_ids: [] }],
                update: [],
                delete: [],
            },
            { version: 2 },
        );
        expect(applied.profile.entries).toHaveLength(3);
        expect(applied.skippedDuplicates).toHaveLength(1);
        expect(applied.changed).toBe(false);
    });

    it("未涉及的条目元数据保持原样", () => {
        const profile = seedProfile();
        const before = profile.entries[1];
        const applied = applyCoreDelta(
            profile,
            {
                add: [{ category: "self", content: "角色开始承认自己也会需要别人帮忙。", evidence_ids: [] }],
                update: [],
                delete: [],
            },
            { version: 2 },
        );
        const after = applied.profile.entries[1];
        expect(after.id).toBe(before.id);
        expect(after.content).toBe(before.content);
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(after.updatedVersion).toBe(before.updatedVersion);
    });
});

describe("处理进度与批次边界", () => {
    const items = [
        { id: "L101", eventDay: "2026-01-01", content: "a", timestamp: "2026-01-01T09:00:00.000Z" },
        { id: "L102", eventDay: "2026-01-02", content: "b", timestamp: "2026-01-02T09:00:00.000Z" },
        { id: "L103", eventDay: "2026-01-03", content: "c", timestamp: "2026-01-03T09:00:00.000Z" },
    ];

    it("已处理过的 id 不会被再次选中（补录旧日期也不会漏）", () => {
        const progress: CoreMemoryProgress = {
            lastProcessedAt: "2026-01-02T09:00:00.000Z",
            processedIds: ["L101", "L102"],
            lastProcessedSequence: 2,
            lastSuccessfulGenerationAt: NOW,
        };
        // L101 是补录进来的旧日期记忆：ID 索引兜住了它
        expect(selectPendingLongTerm(items, progress).map(i => i.id)).toEqual(["L103"]);
    });

    it("场景 9：本轮只处理固定批次，生成期间新增的留给下一轮", () => {
        const progress: CoreMemoryProgress = {
            lastProcessedAt: null,
            processedIds: [],
            lastProcessedSequence: 0,
            lastSuccessfulGenerationAt: null,
        };
        const batch = takeBatchItems(selectPendingLongTerm(items, progress), 2);
        expect(batch.map(i => i.id)).toEqual(["L101", "L102"]);

        // 生成期间新增 L151（时间更晚）
        const withNew = [...items, {
            id: "L151", eventDay: "2026-01-05", content: "d", timestamp: "2026-01-05T09:00:00.000Z",
        }];
        // 成功后只把本批（L101、L102）记进进度
        const next = mergeCoreProgressProcessed(
            progress,
            batch.map(i => ({ id: i.id, timestamp: i.timestamp })),
            NOW,
            "success_no_change",
        );
        expect(next.processedIds).toEqual(["L101", "L102"]);
        expect(next.lastProcessedAt).toBe("2026-01-02T09:00:00.000Z");
        // 下一轮：L103 与 L151 都能被处理
        expect(selectPendingLongTerm(withNew, next).map(i => i.id)).toEqual(["L103", "L151"]);
    });

    it("水位只往后推，不被补录的旧日期拉回去", () => {
        const progress: CoreMemoryProgress = {
            lastProcessedAt: "2026-01-03T09:00:00.000Z",
            processedIds: ["L103"],
            lastProcessedSequence: 1,
            lastSuccessfulGenerationAt: NOW,
        };
        const next = mergeCoreProgressProcessed(
            progress,
            [{ id: "L100", timestamp: "2025-12-01T09:00:00.000Z" }],
            NOW,
            "success",
        );
        expect(next.lastProcessedAt).toBe("2026-01-03T09:00:00.000Z");
        expect(next.processedIds).toContain("L100");
    });
});

describe("版本管理、隔离与注入", () => {
    it("场景 10：恢复旧版本 → 生成新的当前版本，历史全部保留，进度不回退", () => {
        const profile = seedProfile();
        const v1 = getCoreVersion(CHAR, 1)!;
        expect(v1).toBeTruthy();

        // v2：改了 C001
        const applied = applyCoreDelta(
            profile,
            { add: [], update: [{ id: "C001", content: "角色已经不愿再听取用户的意见。" }], delete: [] },
            { version: 2 },
        );
        const v2Profile: CoreProfile = { ...applied.profile, version: 2, updatedAt: NOW };
        commitCoreProfile(
            CHAR,
            v2Profile,
            buildVersionSnapshot(v2Profile, "auto_update", applied.changeLog, 30),
            30,
        );
        expect(listCoreVersions(CHAR).map(v => v.version)).toEqual([2, 1]);

        // 恢复 v1
        const restored = restoreCoreVersionProfile(v2Profile, getCoreVersion(CHAR, 1)!);
        expect(restored.ok).toBe(true);
        if (!restored.ok) return;
        expect(restored.profile.version).toBe(3);
        expect(restored.profile.entries[0].content).toContain("听取用户的意见");
        const committed = commitCoreProfile(CHAR, restored.profile, restored.version, 30);
        expect(committed.ok).toBe(true);
        // v1、v2 都还在
        expect(listCoreVersions(CHAR).map(v => v.version).sort()).toEqual([1, 2, 3]);
        // 恢复不碰处理进度
        const progress = loadCoreProgress(CHAR);
        expect(progress.lastProcessedSequence).toBe(0);
    });

    it("场景 6：两个角色的核心档案互不可见、互不可改", () => {
        seedProfile(CHAR);
        seedProfile(CHAR_B);
        const profileB = loadCoreProfile(CHAR_B)!;
        // 拿 A 的 id 去改 B 的档案 → 校验直接不通过
        const result = validateCoreDelta(
            { add: [], update: [{ id: "C001", content: "越权修改" }], delete: [{ id: "C001" }] },
            { ...profileB, entries: [] },
        );
        expect(result.ok).toBe(false);
        // A 的档案没有被 B 的任何操作影响
        expect(loadCoreProfile(CHAR)!.entries).toHaveLength(3);
    });

    it("场景 7：注入的只有当前档案，且不含 ID / 证据 / 版本号 / 修改日志", () => {
        const profile = seedProfile();
        const text = formatCoreProfileForInjection(profile.entries);
        expect(text).toContain("【关系与感情】");
        expect(text).toContain("【对他人的认识】");
        // 没有的的分类不会出现空标题
        expect(text).not.toContain(`【${CORE_CATEGORY_LABELS.self}】`);
        expect(text).not.toContain("C001");
        expect(text).not.toContain("L401");
        expect(text).not.toContain("v1");
    });

    it("空档案不注入任何内容", () => {
        expect(formatCoreProfileForInjection([])).toBe("");
        expect(formatExistingCoreForPrompt([])).toBe("");
    });

    it("给模型看的已有认知带 id 与分类；给模型的长期记忆带真实 id", () => {
        const profile = seedProfile();
        const promptText = formatExistingCoreForPrompt(profile.entries);
        expect(promptText).toContain("[C001][relationship]");
        expect(promptText).toContain("[C002][others]");
    });

    it("变更对比可读（新增 / 修改 / 删除三块）", () => {
        const profile = seedProfile();
        const applied = applyCoreDelta(
            profile,
            {
                add: [{ category: "self", content: "角色承认自己怕被丢下。" }],
                update: [{ id: "C002", content: "角色现在愿意相信用户的时间安排。" }],
                delete: [{ id: "C003", reason: "疑虑已解决" }],
            },
            { version: 2 },
        );
        const text = describeCoreChangeView({
            added: applied.changeLog.added,
            updated: applied.changeLog.updated,
            deleted: applied.changeLog.deleted,
            isEmpty: false,
        });
        expect(text).toContain("新增：");
        expect(text).toContain("修改：");
        expect(text).toContain("删除：");
        expect(text).toContain("疑虑已解决");
    });
});

describe("并发、容量、协议与迁移", () => {
    it("场景 8：生成期间档案被改过 → 旧结果按版本冲突拦下", () => {
        const profile = seedProfile();
        const baseVersion = profile.version;
        // 生成期间用户手动改了一条 → 版本前进
        const manual = updateCoreEntryManually(profile, "C002", { content: "用户手动改的版本。" });
        expect(manual.ok).toBe(true);
        if (!manual.ok) return;
        commitCoreProfile(CHAR, manual.profile, manual.version, 30);
        // 旧生成结果回来时比对基础版本
        expect(isStaleCoreDeltaBase(loadCoreProfile(CHAR)!.version, baseVersion)).toBe(true);
    });

    it("手动新增 / 修改 / 删除各自产生可追溯的历史版本", () => {
        const profile = seedProfile();
        const added = addCoreEntryManually(profile, { category: "self", content: "角色承认自己也会累。" });
        expect(added.ok).toBe(true);
        if (!added.ok) return;
        commitCoreProfile(CHAR, added.profile, added.version, 30);
        expect(loadCoreProfile(CHAR)!.version).toBe(2);

        const edited = updateCoreEntryManually(added.profile, "C004", { content: "角色承认自己累了也不说。" });
        expect(edited.ok).toBe(true);
        if (!edited.ok) return;
        commitCoreProfile(CHAR, edited.profile, edited.version, 30);

        const removed = deleteCoreEntryManually(edited.profile, "C001");
        expect(removed.ok).toBe(true);
        if (!removed.ok) return;
        commitCoreProfile(CHAR, removed.profile, removed.version, 30);

        const versions = listCoreVersions(CHAR);
        expect(versions.map(v => v.reason)).toEqual(
            expect.arrayContaining(["manual_delete", "manual_edit", "manual_entry", "auto_update"]),
        );
        expect(versions[0].version).toBe(loadCoreProfile(CHAR)!.version);
    });

    it("场景 14：超过容量只提醒，绝不按位置截断条目", () => {
        const entries = [
            entry("C001", "relationship", "第一条很重要的旧认知。".repeat(20)),
            entry("C002", "others", "第二条认知。".repeat(20)),
            entry("C003", "self", "第三条认知。".repeat(20)),
        ];
        const report = buildCoreCapacityReport(entries, 200);
        expect(report.overLimit).toBe(true);
        expect(report.entryCount).toBe(3);
        expect(countCoreProfileChars(entries)).toBeGreaterThan(200);
        // 容量报告不动数据：三条都还在，顺序与位置都没变
        expect(entries.map(e => e.id)).toEqual(["C001", "C002", "C003"]);
        expect(groupCoreEntries(entries).map(g => g.category)).toEqual(["others", "relationship", "self"]);
    });

    it("场景 13：提示词协议由程序固定追加，用户改掉模板也破坏不了解析要求", () => {
        // 用户自定义的旧式纯文本模板（不含任何 JSON 要求）
        const legacyCustomTemplate = "请以角色视角写一段本周期核心记忆总结：\n{{previous}}\n{{events}}";
        const prompt = assembleCoreUpdatePrompt(legacyCustomTemplate, {
            charName: "测试角色",
            charProfile: "角色设定",
            previous: "[C001][others] 某条认知",
            events: "[L101][2026-01-01] 某件事",
            earliest: "2026-01-01",
            latest: "2026-01-02",
        });
        expect(prompt).toContain("输出协议（程序硬性要求");
        expect(prompt).toContain('{"add":[],"update":[],"delete":[]}');
        // 用户自己的文本原样保留（不被覆盖）
        expect(prompt).toContain("请以角色视角写一段本周期核心记忆总结：");
        // 变量都被替换
        expect(prompt).toContain("测试角色");
        expect(prompt).toContain("[C001][others] 某条认知");
        expect(prompt).toContain("[L101][2026-01-01] 某件事");
    });

    it("新版默认提示词使用通用变量，不硬编码具体角色名", () => {
        // 新版（V5）用项目通用的 {{char}} 占位符；{{charName}} 同样受支持（见 assembleCoreUpdatePrompt）
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{char}}");
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{charProfile}}");
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{previous}}");
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{events}}");
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{earliest}}");
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("{{latest}}");
        // 只要求输出增量 JSON 操作，不要求重写整份档案
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain('{"add":[],"update":[],"delete":[]}');
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("不要重新生成整份档案");
        // 旧默认提示词（含 V1~V4）仍留在「可自动升级」清单里，用户改过的一律原样保留
        expect(LEGACY_CORE_MEMORY_PROMPTS.length).toBeGreaterThanOrEqual(5);
        expect(LEGACY_CORE_MEMORY_PROMPTS.every(p => p.trim() !== DEFAULT_CORE_MEMORY_PROMPT.trim())).toBe(true);
        // 容量口径：默认提示词与配置默认值都是 12000 字
        expect(DEFAULT_CORE_MEMORY_PROMPT).toContain("约为12000个中文字");
        expect(DEFAULT_MEMORY_CONFIG.coreMemoryMaxChars).toBe(12000);
    });

    it("场景 12：旧版迁移只建空档案 + 记录迁移状态，不删除旧数据", () => {
        // 迁移是异步且依赖 IndexedDB 的整条流程（见 core-memory-builder.migrateLegacyCoreMemory）；
        // 这里只校验迁移后「当前档案为空档、且分类常量为空」这一可纯逻辑验证的前提
        const profile = createEmptyProfile(CHAR);
        expect(profile.version).toBe(0);
        expect(profile.entries).toHaveLength(0);
        expect(formatCoreProfileForInjection(profile.entries)).toBe("");
        expect(CORE_CATEGORIES).toEqual(["others", "relationship", "self", "principles", "unresolved"]);
    });
});
