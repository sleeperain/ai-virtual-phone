// test/long-term-memory-prompt.test.ts
// 长期记忆默认提示词更新 + 「暂无新增长期记忆」不入库。
//
// 只覆盖长期记忆这一侧（核心记忆未改动）。

import { describe, expect, it } from "vitest";
import {
    DEFAULT_SUMMARIZATION_PROMPT,
    LEGACY_DEFAULT_SUMMARIZATION_PROMPT,
    LEGACY_SUMMARIZATION_PROMPTS,
} from "@/lib/memory-types";
import { isNoNewLongTermOutput } from "@/lib/memory-summarizer";

describe("长期记忆默认提示词", () => {
    it("是「长期记忆整理助手」那版，并约定无内容时输出固定提示", () => {
        expect(DEFAULT_SUMMARIZATION_PROMPT).toContain("你是长期记忆整理助手");
        expect(DEFAULT_SUMMARIZATION_PROMPT).toContain("暂无新增长期记忆");
    });

    it("占位符仍是现有三个（{{char}} / {{charProfile}} / {{events}}）", () => {
        expect(DEFAULT_SUMMARIZATION_PROMPT).toContain("{{char}}");
        expect(DEFAULT_SUMMARIZATION_PROMPT).toContain("{{charProfile}}");
        expect(DEFAULT_SUMMARIZATION_PROMPT).toContain("{{events}}");
        // 新版不需要 {{earliest}} / {{latest}}（正文里不写日期）
        expect(DEFAULT_SUMMARIZATION_PROMPT).not.toContain("{{earliest}}");
    });

    it("旧默认文本全部冻结进升级清单，且与新版彼此不同", () => {
        expect(LEGACY_SUMMARIZATION_PROMPTS).toContain(LEGACY_DEFAULT_SUMMARIZATION_PROMPT);
        expect(LEGACY_SUMMARIZATION_PROMPTS.length).toBeGreaterThanOrEqual(2);
        for (const legacy of LEGACY_SUMMARIZATION_PROMPTS) {
            expect(legacy.trim()).not.toBe(DEFAULT_SUMMARIZATION_PROMPT.trim());
        }
    });
});

describe("「暂无新增长期记忆」不入库", () => {
    it("认出主提示词约定的那句话及其常见变体", () => {
        expect(isNoNewLongTermOutput("暂无新增长期记忆")).toBe(true);
        expect(isNoNewLongTermOutput("暂无新增长期记忆。")).toBe(true);
        expect(isNoNewLongTermOutput("本轮无值得保存的信息")).toBe(true);
        expect(isNoNewLongTermOutput("没有新增长期记忆")).toBe(true);
    });

    it("正常记忆正文不会被误判", () => {
        expect(isNoNewLongTermOutput("两人约好周末一起去看展，他说会提前订票。")).toBe(false);
        expect(isNoNewLongTermOutput("暂无新增长期记忆，但他提到母亲下个月要来住一段时间，他有点紧张。")).toBe(false);
        expect(isNoNewLongTermOutput("")).toBe(false);
    });
});
