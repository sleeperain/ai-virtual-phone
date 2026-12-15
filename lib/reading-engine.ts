// lib/reading-engine.ts — LLM integration for Reading feature.
// All prompts go through the preset system via assemblePromptPayload. No extra message push.

import type { Book, BookChapter, ReadingAnnotation, ReadingMark, ReadingMarkStyle } from "./reading-types";
import { isCommentAnnotation, isNoteAnnotation } from "./reading-types";
import type { ChatSession } from "./chat-storage";
import { loadChatMessages, pushChatMessage } from "./chat-storage";
import { loadCharacters } from "./character-storage";
import { loadReadingInteractionConfig } from "./reading-storage";
import {
    DEFAULT_READING_ANNOTATION_GUIDANCE,
    DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE,
    DEFAULT_READING_SUMMARY_PROMPT,
} from "./reading-prompt-defaults";
import {
    resolveBinding,
    loadBindingConfig,
    loadApiConfigs,
    loadPresets,
    loadWorldBooks,
    loadRegexes,
    resolveUserIdentity,
    resolveAuxiliaryApiConfig,
} from "./settings-storage";
import {
    applyOutputRegex,
    assemblePromptPayload,
    ensureTrailingUserTurn,
    type AssemblerInput,
    type LLMMessage,
} from "./llm-prompt-assembler";
import { MacroEngine } from "./macro-engine";
import type { ApiConfig, PresetConfig, RegexConfig } from "./settings-types";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { previewMessagesForApi, sendLLMRequest } from "./chat-engine";
import { DEFAULT_READING_BILINGUAL_PROMPT, resolveBilingualPrompt } from "./bilingual-prompt-defaults";
import { simpleLLMCall } from "./api-helpers";

export type ReadingDiscussAction =
    | { type: "add_annotation"; paragraphIndex: number; content: string }
    | { type: "delete_annotation"; annotationId: string }
    | { type: "update_annotation"; annotationId: string; content: string };

export type AnnotationTarget = {
    chapterIndex: number;
    paragraphIndex: number;
    text: string;
};

export type ReadingDiscussContext = {
    chapterTitle: string;
    chapterContent: string;
    annotations: ReadingAnnotation[];
};

function buildReadingBilingualInstruction(enabled: boolean, customPrompt?: string): string {
    return resolveBilingualPrompt(enabled, customPrompt, DEFAULT_READING_BILINGUAL_PROMPT);
}

// ── Resolve assembler input for reading context ──

async function resolveReadingInput(
    characterId: string,
    appTags: string[],
    options: {
        bookTitle: string;
        chapterTitle: string;
        chapterContent: string;
        annotationHistory: string;
        history?: ReturnType<typeof loadChatMessages>;
    },
): Promise<{ input: AssemblerInput; apiConfig: ApiConfig | null; preset: PresetConfig | null } | null> {
    const chars = loadCharacters();
    const character = chars.find(c => c.id === characterId);
    if (!character) return null;

    const bindings = loadBindingConfig();
    const slot = resolveBinding(bindings, characterId, "reading");

    const apiConfigId = slot.apiConfigId;
    const presetId = slot.presetId;
    const worldBookIds = slot.worldBookIds || [];
    const regexIds = slot.regexIds || [];
    const userIdentityId = slot.userIdentityId;

    let apiConfig: ApiConfig | null = null;
    if (apiConfigId) {
        apiConfig = loadApiConfigs().find(c => c.id === apiConfigId) ?? null;
    }
    if (!apiConfig) return null;

    const presets = loadPresets();
    let preset: PresetConfig | null = presetId
        ? presets.find(p => p.id === presetId) ?? null
        : null;
    if (!preset) preset = presets.find(p => p.builtIn) ?? presets[0] ?? null;

    const worldBooks = loadWorldBooks().filter(wb => worldBookIds.includes(wb.id));
    const regexes = loadRegexes().filter(r => regexIds.includes(r.id));

    const identities = (await import("./settings-storage")).loadUserIdentities();
    const userIdentity = userIdentityId
        ? identities.find(i => i.id === userIdentityId) || identities[0]
        : identities[0] || null;

    // Memory
    const memConfig = loadMemoryConfig();
    const coreMemories = await retrieveCoreMemoriesForPrompt(characterId, memConfig);
    const longTermMemories = await retrieveMemoriesForPrompt(characterId, options.bookTitle, memConfig);

    // Short-term context
    // 装配方式沿用 chat（把私聊历史当真正的对话历史），但截断量按「阅读」单独算。
    const { recentBlocks, truncatedHistory, unifiedRecentItems } = prepareShortTermContext(characterId, "chat", {
        history: options.history,
        userName: userIdentity?.name ?? "用户",
        budgetAppId: "reading",
    });
    const readingConfig = loadReadingInteractionConfig();

    const input: AssemblerInput = {
        character,
        history: truncatedHistory,
        preset,
        worldBooks,
        regexes,
        userIdentity,
        appId: "reading",
        appTags,
        coreMemories: formatCoreMemories(coreMemories),
        longTermMemories: formatLongTermMemories(longTermMemories),
        recentBlocks,
        unifiedRecentItems,
        bookTitle: options.bookTitle,
        chapterTitle: options.chapterTitle,
        chapterContent: options.chapterContent,
        annotationHistory: options.annotationHistory,
        chatBilingualInstruction: buildReadingBilingualInstruction(
            readingConfig.bilingualTranslationEnabled === true,
            readingConfig.bilingualTranslationPrompt,
        ),
    };

    return { input, apiConfig, preset };
}

async function callReadingLLM(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LLMMessage[],
    characterName: string,
    regexes?: RegexConfig[],
    appTags?: string[],
    userName?: string,
    options?: { skipOutputRegex?: boolean },
): Promise<string> {
    return sendLLMRequest(
        config,
        preset,
        messages,
        regexes ?? [],
        { characterName, userName },
        { appId: "reading", appTags, skipOutputRegex: options?.skipOutputRegex },
    );
}

// ── Format helpers ──

function formatChapterContent(paragraphs: string[]): string {
    return paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
}

/** 只留批注，剔掉段评。段评是评论区的东西，喂进批注提示词会让模型以为
 *  「这一段已经有人评论过」，然后顺着评论区聊天，写出来的就不是批注了。
 *  判据见 lib/reading-types.ts，这里不再自己写一份。 */
function onlyNoteAnnotations(annotations: ReadingAnnotation[]): ReadingAnnotation[] {
    return annotations.filter(annotation => isNoteAnnotation(annotation));
}

function formatAnnotationHistory(annotations: ReadingAnnotation[]): string {
    const notes = onlyNoteAnnotations(annotations);
    if (notes.length === 0) return "（暂无批注）";
    return notes.map(a => `[批注:${a.paragraphIndex + 1}] ${a.content}`).join("\n");
}

function formatBatchChapterContent(targets: AnnotationTarget[]): string {
    return targets.map((target, index) => `[${index + 1}] ${target.text}`).join("\n\n");
}

/** 角色批注锚定片段的长度下限/上限。下限挡住「的」这种没有指向性的锚点，
 *  上限比提示词里写的宽松一些：模型多抄几个字仍然应该认，只是别整段照抄。 */
const ANCHOR_MIN_LENGTH = 2;
const ANCHOR_PROMPT_MAX_LENGTH = 30;
const ANCHOR_PARSE_MAX_LENGTH = 60;

/** 在段落里定位模型给的片段。原样找不到时按去空白的形式再找一次，
 *  还是找不到就返回 null，这条批注退回整段批注。 */
function locateAnchor(paragraph: string, rawQuote: string): { quote: string; start: number; end: number } | null {
    const quote = rawQuote.trim();
    if (quote.length < ANCHOR_MIN_LENGTH || quote.length > ANCHOR_PARSE_MAX_LENGTH) return null;
    const direct = paragraph.indexOf(quote);
    if (direct >= 0) return { quote, start: direct, end: direct + quote.length };

    const compact = quote.replace(/\s+/g, "");
    if (compact.length < ANCHOR_MIN_LENGTH) return null;
    // 段落里逐字扫描，跳过空白后逐字比对，命中即得到原文中的真实区间
    for (let start = 0; start < paragraph.length; start += 1) {
        let cursor = start;
        let matched = 0;
        while (cursor < paragraph.length && matched < compact.length) {
            const ch = paragraph[cursor];
            if (/\s/.test(ch)) { cursor += 1; continue; }
            if (ch !== compact[matched]) break;
            cursor += 1;
            matched += 1;
        }
        if (matched === compact.length) return { quote: paragraph.slice(start, cursor), start, end: cursor };
    }
    return null;
}

/** 批注密度要求。拼在 chapterContent 末尾而不是写进预设条目：预设属于用户数据，
 *  克隆过预设的人拿不到预设侧的改动，引擎侧拼接才对所有预设都生效。
 *  interval <= 0 时返回空串，提示词与加此设置之前逐字一致。 */
function formatAnnotationDensityHint(paragraphCount: number, interval: number): string {
    if (!Number.isFinite(interval) || interval <= 0 || paragraphCount <= 0) return "";
    const target = Math.max(1, Math.round(paragraphCount / interval));
    return [
        "",
        "",
        "<annotation_density>",
        `本批共 ${paragraphCount} 段。请控制批注密度：大约每 ${interval} 段写 1 条，`
        + `本批总共写 ${target} 条左右（可以上下浮动一两条）。`,
        "宁可少写也不要为了凑数而评论平淡的段落；挑最值得说的那几段。",
        "</annotation_density>",
    ].join("\n");
}

/** 批注锚点要求。和密度要求一样拼在 chapterContent 末尾，不写进预设：
 *  克隆过预设的人拿不到预设侧的改动，引擎侧拼接才对所有预设都生效。 */
function formatAnnotationAnchorHint(): string {
    return [
        "",
        "",
        "<annotation_anchor>",
        `每条批注请锚定到原文里的一个片段，写成：[批注:段落序号|原文片段]批注内容[/批注]`,
        `「原文片段」必须逐字抄自该段原文，${ANCHOR_MIN_LENGTH} 到 ${ANCHOR_PROMPT_MAX_LENGTH} 字，不要跨段。`,
        "挑你真正想说的那一句，而不是整段。抄不准原文时可以退回旧写法 [批注:段落序号]，仍然有效。",
        "</annotation_anchor>",
    ].join("\n");
}

/** 划线/高亮的用法。和上面两段一样拼在 chapterContent 末尾，对所有预设生效。 */
function formatAnnotationMarkHint(): string {
    return [
        "",
        "",
        "<annotation_marks>",
        "除了写批注，你也可以直接在原文上划重点，让{{user}}看见你读到哪儿会停下来：",
        "[高亮:段落序号|原文片段]  给这句话加高亮",
        "[划线:段落序号|原文片段]  给这句话画下划线",
        `片段同样逐字抄自该段原文，${ANCHOR_MIN_LENGTH} 到 ${ANCHOR_PROMPT_MAX_LENGTH} 字，不要跨段。`,
        "这两个标记不需要闭合，单独一行给出就行。",
        "可以只划不写（默默划一道），也可以划完再写批注（两个标记都给出，指向同一句）；",
        "当然也可以只写批注不划线。看你读到这句时是什么反应。",
        "</annotation_marks>",
    ].join("\n");
}

function formatBatchAnnotationHistory(annotations: ReadingAnnotation[], targets: AnnotationTarget[]): string {
    if (annotations.length === 0) return "（暂无批注）";

    const targetIndexMap = new Map<string, number>();
    targets.forEach((target, index) => {
        targetIndexMap.set(`${target.chapterIndex}:${target.paragraphIndex}`, index + 1);
    });

    // 段评不进批注历史：混进来会被当成「已有批注」，模型要么照抄一遍，
    // 要么顺着评论区聊天，两种都不是要的批注
    const lines = onlyNoteAnnotations(annotations).flatMap((annotation) => {
        const relativeIndex = targetIndexMap.get(`${annotation.chapterIndex}:${annotation.paragraphIndex}`);
        if (!relativeIndex) return [];
        return [`[批注:${relativeIndex}][角色:${annotation.characterName}] ${annotation.content}`];
    });

    return lines.length > 0 ? lines.join("\n") : "（暂无批注）";
}

function formatAnnotationActionContext(annotations: ReadingAnnotation[]): string {
    if (annotations.length === 0) return "（当前范围暂无批注）";
    // 批注和段评分成两块列。混成一张表时，模型会把段落下面那串段评也当成
    // 「自己写过、可以就地改的批注」，接着写出来的东西既不像批注也不像段评。
    const line = (annotation: ReadingAnnotation) =>
        `- ID=${annotation.id} | 段落=${annotation.paragraphIndex + 1} | 角色=${annotation.characterName} | 内容=${annotation.content}`;
    const notes = annotations.filter(isNoteAnnotation);
    const comments = annotations.filter(isCommentAnnotation);
    return [
        "【批注】写在某句话旁边，可以用上面的 ID 修改或删除",
        notes.length > 0 ? notes.map(line).join("\n") : "（当前范围没有批注）",
        "",
        "【段评】挂在段落下面的一串评论与互相回复，属于评论区，不是批注",
        comments.length > 0 ? comments.map(line).join("\n") : "（当前范围没有段评）",
    ].join("\n");
}

function isDiscussActionLine(line: string): boolean {
    return /^【(?:新增批注\s+段落\s*=\s*\d+|删除批注\s+ID\s*=\s*[^\s】]+|修改批注\s+ID\s*=\s*[^\s】]+)】/.test(line);
}

export function parseReadingDiscussResponse(raw: string): {
    reply: string;
    actions: ReadingDiscussAction[];
} {
    const normalized = raw.replace(/\r\n/g, "\n").trimEnd();
    if (!normalized) return { reply: "", actions: [] };

    const lines = normalized.split("\n");
    const actionLines: string[] = [];
    let actionStart = lines.length;
    let foundActionTail = false;

    for (let i = lines.length - 1; i >= 0; i -= 1) {
        const trimmed = lines[i].trim();
        if (!foundActionTail) {
            if (!trimmed) continue;
            if (!isDiscussActionLine(trimmed)) break;
            foundActionTail = true;
            actionStart = i;
            actionLines.unshift(trimmed);
            continue;
        }

        if (!trimmed) {
            actionStart = i;
            continue;
        }
        if (!isDiscussActionLine(trimmed)) break;
        actionStart = i;
        actionLines.unshift(trimmed);
    }

    if (!foundActionTail) return { reply: normalized.trim(), actions: [] };

    const actions: ReadingDiscussAction[] = [];
    for (const line of actionLines) {
        let match = line.match(/^【新增批注\s+段落\s*=\s*(\d+)】([\s\S]+)$/);
        if (match) {
            const paragraphIndex = Number(match[1]) - 1;
            const content = match[2].trim();
            if (Number.isInteger(paragraphIndex) && paragraphIndex >= 0 && content) {
                actions.push({ type: "add_annotation", paragraphIndex, content });
            }
            continue;
        }

        match = line.match(/^【删除批注\s+ID\s*=\s*([^\s】]+)】$/);
        if (match) {
            actions.push({ type: "delete_annotation", annotationId: match[1] });
            continue;
        }

        match = line.match(/^【修改批注\s+ID\s*=\s*([^\s】]+)】([\s\S]+)$/);
        if (match) {
            const content = match[2].trim();
            if (content) {
                actions.push({ type: "update_annotation", annotationId: match[1], content });
            }
        }
    }

    const reply = lines.slice(0, actionStart).join("\n").trim();
    return { reply, actions };
}

// ── Public API ──

/** Generate annotations for a chapter. */
export async function generateAnnotations(
    book: Book,
    chapter: BookChapter,
    existingAnnotations: ReadingAnnotation[],
    characterId: string,
): Promise<AnnotationBatchResult> {
    return generateAnnotationBatch(
        book,
        chapter.title,
        chapter.paragraphs.map((text, paragraphIndex) => ({
            chapterIndex: chapter.index,
            paragraphIndex,
            text,
        })),
        existingAnnotations,
        characterId,
    );
}

/** 区间总结一次最多送多少字的正文。请求里只有正文和一句指令，没有人设/世界书/记忆，
 *  所以上限可以给得比走预设时宽松；再多就该分几次总结了。 */
const SUMMARY_MAX_CHARS = 30000;

export type ReadingRangeSummaryResult = {
    /** 大约 50 字的总结正文 */
    summary: string;
    /** 人读的范围描述，直接进记忆区那一行 */
    rangeLabel: string;
    /** 正文是否因为超长被截断 */
    truncated: boolean;
};

function buildRangeText(chapters: BookChapter[]): { text: string; truncated: boolean } {
    const pieces: string[] = [];
    let used = 0;
    let truncated = false;
    for (const chapter of chapters) {
        const body = chapter.paragraphs.join("\n");
        const head = `【${chapter.title || `第${chapter.index + 1}章`}】\n`;
        // 拼接时章节之间还会插一个 "\n\n"，这两个字符也要算进预算，否则会超出上限
        const separator = pieces.length > 0 ? 2 : 0;
        const remaining = SUMMARY_MAX_CHARS - used - head.length - separator;
        if (remaining <= 0) { truncated = true; break; }
        const slice = body.length > remaining ? body.slice(0, remaining) : body;
        if (slice.length < body.length) truncated = true;
        pieces.push(head + slice);
        used += separator + head.length + slice.length;
    }
    return { text: pieces.join("\n\n"), truncated };
}

/** 手动触发的区间总结。
 *  走「辅助 API 绑定 → 记忆总结 API」，不走阅读绑定的预设：
 *  总结要的是客观清楚，代入角色语气反而会走形；不带人设/世界书/记忆也省掉大把 token。 */
export async function summarizeReadingRange(
    book: Book,
    chapters: BookChapter[],
): Promise<ReadingRangeSummaryResult> {
    if (chapters.length === 0) throw new Error("没有可总结的章节");

    const apiConfig = resolveAuxiliaryApiConfig("memorySummaryApiConfigId");
    if (!apiConfig) throw new Error("未配置记忆总结 API（设置 → 绑定管理 → 辅助 API 绑定）");

    const first = chapters[0];
    const last = chapters[chapters.length - 1];
    const nameOf = (chapter: BookChapter) => chapter.title?.trim() || `第${chapter.index + 1}章`;
    const rangeLabel = chapters.length === 1 ? nameOf(first) : `${nameOf(first)}—${nameOf(last)}`;

    const { text, truncated } = buildRangeText(chapters);
    const configuredSummaryPrompt = loadReadingInteractionConfig().summaryPrompt?.trim();
    const instruction = [
        `以下是《${book.title}》${rangeLabel}的正文。`,
        configuredSummaryPrompt || DEFAULT_READING_SUMMARY_PROMPT,
    ].join("\n");

    const result = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: `${instruction}\n\n${text}` }],
        { temperature: 0.3, label: `阅读区间总结·${book.title}` },
    );
    const summary = result.content?.trim();
    if (!summary) throw new Error(result.error || "API 返回空内容");
    return { summary, rangeLabel, truncated };
}

/** 模型回复里的一条批注标记。index 是「本批第几段」，已经换成 0 起。 */
export type ParsedAnnotationMarker = { index: number; quote?: string; content: string };

/** 拆 [批注:N|原文片段]批注内容[/批注]。片段可省略，老格式 [批注:N] 照样认。
 *  方括号、冒号、竖线都放宽到全角——有些模型会把整段标点全角化，内容其实是对的，
 *  为这个把整批批注丢掉太亏。 */
export function parseAnnotationMarkers(responseText: string): ParsedAnnotationMarker[] {
    const pattern = /[[［]批注[:：]\s*(\d+)\s*(?:[|｜]\s*([^\]］]*?)\s*)?[\]］]([\s\S]*?)[[［]\s*\/\s*批注\s*[\]］]/g;
    const markers: ParsedAnnotationMarker[] = [];
    let match;
    while ((match = pattern.exec(responseText)) !== null) {
        const index = parseInt(match[1], 10) - 1;
        if (!Number.isFinite(index) || index < 0) continue;
        const content = match[3].trim();
        if (!content) continue;
        markers.push({ index, ...(match[2] ? { quote: match[2] } : {}), content });
    }
    return markers;
}

/** 模型给的一道划线/高亮 */
export type ParsedAnnotationMark = { index: number; quote: string; style: ReadingMarkStyle };

/** 拆 [高亮:N|原文片段] / [划线:N|原文片段]。不需要闭合标签，单独一行就算数。
 *  方括号和冒号照例放宽到全角。 */
export function parseAnnotationMarkTags(responseText: string): ParsedAnnotationMark[] {
    const pattern = /[[［](高亮|划线)[:：]\s*(\d+)\s*[|｜]\s*([^\]］]+?)\s*[\]］]/g;
    const marks: ParsedAnnotationMark[] = [];
    let match;
    while ((match = pattern.exec(responseText)) !== null) {
        const index = parseInt(match[2], 10) - 1;
        const quote = match[3].trim();
        if (!Number.isFinite(index) || index < 0 || !quote) continue;
        marks.push({ index, quote, style: match[1] === "高亮" ? "highlight" : "underline" });
    }
    return marks;
}

/** 模型明确表示「这批没什么可写的」 */
export function hasNoAnnotationMarker(responseText: string): boolean {
    return /[[［]\s*无批注\s*[\]］]/.test(responseText);
}

export type AnnotationBatchResult = {
    annotations: ReadingAnnotation[];
    /** 角色顺手在原文上划的重点。模型没划就是空数组。 */
    marks: ReadingMark[];
};

export async function generateAnnotationBatch(
    book: Book,
    batchTitle: string,
    targets: AnnotationTarget[],
    existingAnnotations: ReadingAnnotation[],
    characterId: string,
): Promise<AnnotationBatchResult> {
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) throw new Error("角色不存在");
    if (targets.length === 0) return { annotations: [], marks: [] };

    const resolved = await resolveReadingInput(characterId, ["reading", "annotate"], {
        bookTitle: book.title,
        chapterTitle: batchTitle,
        chapterContent: formatBatchChapterContent(targets)
            + formatAnnotationDensityHint(targets.length, loadReadingInteractionConfig().annotationInterval)
            + formatAnnotationAnchorHint()
            + formatAnnotationMarkHint(),
        annotationHistory: formatBatchAnnotationHistory(existingAnnotations, targets),
    });
    if (!resolved) throw new Error("未找到 API 配置，请在设置中绑定 API");

    const { input, apiConfig, preset } = resolved;
    const llmMessages = appendAnnotationGuidance(
        assemblePromptPayload(input),
        loadReadingInteractionConfig().annotationGuidancePrompt,
    );
    assertAnnotationPromptCarriesChapter(llmMessages);

    // 批注走的是「标记协议」而不是给人看的正文，所以先拿未经输出正则处理的原文来解析：
    // 用户的正则里常有清理方括号/行动描写的规则，套在这里会把 [批注:N] 标记本身吃掉，
    // 于是无论换什么模型、什么中转站都解析不出批注。正则改为只作用在每条批注的内容上。
    const responseText = await callReadingLLM(
        apiConfig!,
        preset,
        llmMessages,
        character.name,
        input.regexes,
        input.appTags,
        input.userIdentity?.name,
        { skipOutputRegex: true },
    );
    if (!responseText) throw new Error("API 返回空内容");

    const macroEngine = new MacroEngine(character.name, input.userIdentity?.name ?? "用户");
    const cleanContent = (text: string) => applyOutputRegex(
        text,
        input.regexes ?? [],
        { macroEngine, activeTags: input.appTags ?? ["reading", "annotate"] },
    ).trim();

    const results: ReadingAnnotation[] = [];
    for (const parsed of parseAnnotationMarkers(responseText)) {
        const target = targets[parsed.index];
        const content = cleanContent(parsed.content);
        if (!content || !target) continue;
        const anchor = parsed.quote ? locateAnchor(target.text, parsed.quote) : null;
        results.push({
            id: `ra_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            bookId: book.id,
            chapterIndex: target.chapterIndex,
            paragraphIndex: target.paragraphIndex,
            characterId,
            characterName: character.name,
            content,
            createdAt: new Date().toISOString(),
            // 这条永远是「批注」。锚不到原文的批注没有 quoteEnd，不显式写 kind 的话，
            // 界面会按「没有 quoteEnd 就是段评」把它塞进段末 💬 里，批注和段评就混了。
            annotationKind: "note",
            ...(anchor ? { quote: anchor.quote, quoteStart: anchor.start, quoteEnd: anchor.end } : {}),
        });
    }

    // 角色划的重点。锚不到原文的直接丢掉——没有位置就画不上去。
    const marks: ReadingMark[] = [];
    const seenMarks = new Set<string>();
    for (const parsed of parseAnnotationMarkTags(responseText)) {
        const target = targets[parsed.index];
        if (!target) continue;
        const anchor = locateAnchor(target.text, parsed.quote);
        if (!anchor) continue;
        const key = `${target.chapterIndex}:${target.paragraphIndex}:${anchor.start}:${anchor.end}:${parsed.style}`;
        if (seenMarks.has(key)) continue;
        seenMarks.add(key);
        marks.push({
            id: `mk_ai_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            bookId: book.id,
            chapterIndex: target.chapterIndex,
            paragraphIndex: target.paragraphIndex,
            start: anchor.start,
            end: anchor.end,
            text: anchor.quote,
            style: parsed.style,
            createdAt: new Date().toISOString(),
            authorType: "character",
            characterId,
            characterName: character.name,
        });
    }

    // 一条都没解析出来才认 [无批注]：模型有时会一边写批注一边解释「否则我会输出[无批注]」，
    // 先判断会把写出来的批注全扔掉。角色只划了线没写批注也算正常一批，不该报错。
    if (results.length === 0) {
        if (marks.length > 0) return { annotations: [], marks };
        if (hasNoAnnotationMarker(responseText)) return { annotations: [], marks: [] };
        // 走到这里说明模型答了，但没按格式答。抛出去让重试接手，并把它到底说了什么带上，
        // 否则用户只能看到「没有返回批注」，无从判断是模型、预设还是正则的问题。
        throw new Error(
            `模型没有按 [批注:段落序号]…[/批注] 的格式回复，这一批解析不出批注。`
            + `它的开头是：「${responseText.trim().slice(0, 60)}」`,
        );
    }
    return { annotations: results, marks };
}

/** 把「批注要求」接在提示词最后一条消息的末尾。
 *  接在最后而不是塞进预设条目：预设属于用户数据，克隆过预设的人拿不到预设侧的改动；
 *  而且放在最后离模型的输出最近，和预设里原有的批注条目冲突时以这段为准。 */
function appendAnnotationGuidance(messages: LLMMessage[], guidance: string | undefined): LLMMessage[] {
    const text = (guidance ?? DEFAULT_READING_ANNOTATION_GUIDANCE).trim();
    if (!text || messages.length === 0) return messages;
    const block = `\n\n<annotation_guidance>\n${text}\n</annotation_guidance>`;
    const last = messages[messages.length - 1];
    if (typeof last.content !== "string") return messages;
    return [...messages.slice(0, -1), { ...last, content: last.content + block }];
}

/** 批注提示词必须真的带上正文。带不上只有一个原因：绑定的预设里没有「▸ 阅读·批注」
 *  这一条（或被关掉了）——正文和格式要求都写在那条的 {{chapterContent}} 周围，
 *  条目不在，模型就只收到人设，然后回一段普通聊天，看起来像「批注生成不出来」。
 *  锚点要求是引擎侧拼在 chapterContent 末尾的，用它当探针最准。 */
function assertAnnotationPromptCarriesChapter(messages: LLMMessage[]): void {
    const hasChapter = messages.some((message) => (
        typeof message.content === "string" && message.content.includes("<annotation_anchor>")
    ));
    if (hasChapter) return;
    throw new Error(
        "当前「阅读」绑定的预设里没有启用「▸ 阅读·批注」条目，模型收不到正文和批注格式要求。"
        + "请到 设置 → 预设 里启用这一条（或把阅读改绑内置预设）后重试。",
    );
}

export async function previewReadingAnnotationPrompt(
    book: Book,
    chapter: BookChapter,
    existingAnnotations: ReadingAnnotation[],
    characterId: string,
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) throw new Error("角色不存在");

    const targets = chapter.paragraphs.map((text, paragraphIndex) => ({
        chapterIndex: chapter.index,
        paragraphIndex,
        text,
    }));
    // 预览必须和真正发出去的那份逐字一致，否则看了也白看
    const config = loadReadingInteractionConfig();
    const resolved = await resolveReadingInput(characterId, ["reading", "annotate"], {
        bookTitle: book.title,
        chapterTitle: chapter.title,
        chapterContent: formatBatchChapterContent(targets)
            + formatAnnotationDensityHint(targets.length, config.annotationInterval)
            + formatAnnotationAnchorHint()
            + formatAnnotationMarkHint(),
        annotationHistory: formatBatchAnnotationHistory(existingAnnotations, targets),
    });
    if (!resolved?.apiConfig) throw new Error("未找到 API 配置，请在设置中绑定 API");

    const llmMessages = appendAnnotationGuidance(
        assemblePromptPayload(resolved.input),
        config.annotationGuidancePrompt,
    );
    return {
        messages: previewMessagesForApi(resolved.apiConfig, resolved.preset, llmMessages),
        characterName: `阅读:${character.name}`,
        model: resolved.apiConfig.defaultModel,
        presetName: resolved.preset?.name ?? "默认预设",
    };
}

export async function previewReadingDiscussPrompt(
    session: ChatSession,
    book: Book,
    context: ReadingDiscussContext,
    characterId: string,
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) throw new Error("角色不存在");

    const history = loadChatMessages(session.id);
    const resolved = await resolveReadingInput(characterId, ["reading", "discuss"], {
        bookTitle: book.title,
        chapterTitle: context.chapterTitle,
        chapterContent: context.chapterContent,
        annotationHistory: formatAnnotationActionContext(context.annotations),
        history,
    });
    if (!resolved?.apiConfig) throw new Error("未找到 API 配置，请在设置中绑定 API");

    const llmMessages = assemblePromptPayload(resolved.input);
    return {
        messages: previewMessagesForApi(resolved.apiConfig, resolved.preset, llmMessages),
        characterName: `阅读对话:${character.name}`,
        model: resolved.apiConfig.defaultModel,
        presetName: resolved.preset?.name ?? "默认预设",
    };
}

export type ParagraphCommentReplyResult = {
    content: string;
    /** 若是回复已有评论，返回被回复评论的 index（0-based，对应 existingComments 里的下标） */
    replyToCommentIndex?: number;
};

/** 手动触发陪读角色对指定段落发送一条段评（或对段评下的某条评论进行回复） */
export async function generateParagraphCommentReply(params: {
    book: Book;
    chapterTitle: string;
    paragraphIndex: number;
    paragraphText: string;
    surroundingText?: string;
    existingComments: Array<{ id?: string; authorName: string; isUser: boolean; content: string; replyToName?: string }>;
    characterId: string;
    replyTarget?: { id: string; authorName: string; content: string };
}): Promise<ParagraphCommentReplyResult> {
    const {
        book,
        chapterTitle,
        paragraphIndex,
        paragraphText,
        surroundingText,
        existingComments,
        characterId,
        replyTarget,
    } = params;
    const character = loadCharacters().find((c) => c.id === characterId);
    if (!character) throw new Error("请先选择陪读角色");

    const commentLines = existingComments.length > 0
        ? existingComments.map((c, idx) => (
            `[#${idx + 1}] ${c.authorName}${c.replyToName ? ` 回复 ${c.replyToName}` : ""}：${c.content}`
        )).join("\n")
        : "（暂无段评）";

    const chapterContent = [
        surroundingText ? `【前后文参考】\n${surroundingText}\n` : "",
        `【当前段落（第 ${paragraphIndex + 1} 段）】\n${paragraphText}`,
        "",
        `【该段落已有段评】\n${commentLines}`,
    ].filter(Boolean).join("\n");

    const resolved = await resolveReadingInput(characterId, ["reading", "annotate"], {
        bookTitle: book.title,
        chapterTitle,
        chapterContent,
        // 这段历史位在预设里叫「批注历史」，可这里装的其实是段评。
        // 标注清楚，否则模型会把段落下面的评论当成自己写过的批注，
        // 接着写出来的东西既不像批注也不像段评。
        annotationHistory: `【段评历史：以下都是这一段下面的评论与回复，不是批注】\n${commentLines}`,
    });
    if (!resolved || !resolved.apiConfig) {
        throw new Error("未找到 API 配置，请在设置中绑定 API");
    }

    const { input, apiConfig, preset } = resolved;
    const userName = input.userIdentity?.name ?? "用户";
    // 段评要求（写什么、怎么写）可以在 阅读设置 → 段评要求 里改。
    // 这里只管「怎么回、挂到哪儿」的协议；用户把这段清空也不会把段评挂错地方。
    const commentGuidance = (loadReadingInteractionConfig().paragraphCommentGuidancePrompt
        ?? DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE).trim();
    const guidanceBlock = commentGuidance ? ["要求：", commentGuidance] : [];
    const taskPrompt = replyTarget
        ? [
            `<paragraph_comment_task>`,
            `你正在和${userName}一起阅读《${book.title}》的「${chapterTitle}」。`,
            `现在你们停在第 ${paragraphIndex + 1} 段（「${paragraphText}」）的段评区。`,
            `【重要区分】：「段评」是你读完这一段原文后的独立想法；「回复」是针对某条已有评论的对话回应，会直接挂在那条评论下方。`,
            `当前任务是「回复」：请以你（${character.name}）自己的性格和口吻，直接在该条评论下回复「${replyTarget.authorName}」说的「${replyTarget.content}」。`,
            // 协议：只输出回复正文本身，别带标签/前缀（与「写什么、怎么写」的要求分开）
            `- 只输出回复正文，不要加 [批注:...] 或 [回复:...] 标签、不要加角色名前缀或引号包裹。`,
            ...guidanceBlock,
            `</paragraph_comment_task>`,
        ].join("\n")
        : existingComments.length > 0
            ? [
                `<paragraph_comment_task>`,
                `你正在和${userName}一起阅读《${book.title}》的「${chapterTitle}」。`,
                `现在你们停在第 ${paragraphIndex + 1} 段（「${paragraphText}」）的段评区。`,
                `【严格区分「段评」与「回复」】：`,
                `1. 「段评」：是你（${character.name}）读完这段原文以后的独立想法、感慨或吐槽（针对原文内容本身，而不是对某人评论的回话）。若你要发独立段评，请直接输出段评正文，绝对不要在独立段评里隔空回复${userName}或其他人的评论！`,
                `2. 「回复」：如果你看到上面【该段落已有段评】里某条评论（比如 [#1]、[#2]）想针对它回话互动，必须作为该条评论下方的回复发出，绝不能单独开一条新段评去回复别人！此时请在开头加上标记 [回复:#序号]（例如 [回复:#1] 你的回复内容），系统会自动把它接在对应评论下方。`,
                // 下面这两条是协议（二选一怎么走、不能带什么标签），
                // 「写什么、怎么写」由用户在 段评要求 里改，接着拼进来
                `- 二选一：要么输出 [回复:#序号] 回复正文（接在已有评论下方），要么直接输出你读完这段原文的独立段评正文（只谈原文，不对已有评论搭话）；`,
                `- 不要加 [批注:...] 标签、不要加角色名前缀或引号包裹。`,
                ...guidanceBlock,
                `</paragraph_comment_task>`,
            ].join("\n")
            : [
                `<paragraph_comment_task>`,
                `你正在和${userName}一起阅读《${book.title}》的「${chapterTitle}」。`,
                `现在你们停在第 ${paragraphIndex + 1} 段（「${paragraphText}」）的段评区。`,
                `请针对这一段原文，以你（${character.name}）自己的性格和口吻发表一条你读完这段以后的想法（段评）。`,
                `- 只输出段评正文，不要加 [批注:...] 标签、不要加角色名前缀或引号包裹。`,
                ...guidanceBlock,
                `</paragraph_comment_task>`,
            ].join("\n");

    const assembled = assemblePromptPayload(input);
    const messages: LLMMessage[] = assembled.length > 0
        ? [
            ...assembled.slice(0, -1),
            {
                ...assembled[assembled.length - 1],
                content: typeof assembled[assembled.length - 1].content === "string"
                    ? `${assembled[assembled.length - 1].content}\n\n${taskPrompt}`
                    : taskPrompt,
            },
        ]
        : [{ role: "user", content: `${chapterContent}\n\n${taskPrompt}` }];
    ensureTrailingUserTurn(messages, `${chapterContent}\n\n${taskPrompt}`);

    const raw = await callReadingLLM(
        apiConfig,
        preset,
        messages,
        character.name,
        input.regexes,
        input.appTags,
        userName,
    );
    let cleaned = (raw || "")
        .replace(/[[［]批注[:：][^\]]*[\]］]/g, "")
        .replace(/[[［]\s*\/\s*批注\s*[\]］]/g, "")
        .trim();

    let replyToCommentIndex: number | undefined;
    const replyTagMatch = cleaned.match(/^[[［]回复[:：]\s*#?(\d+)\s*[\]］]\s*/);
    if (replyTagMatch) {
        const idx = parseInt(replyTagMatch[1], 10) - 1;
        if (Number.isFinite(idx) && idx >= 0 && idx < existingComments.length) {
            replyToCommentIndex = idx;
        }
        cleaned = cleaned.slice(replyTagMatch[0].length).trim();
    } else if (!replyTarget && existingComments.length > 0) {
        // 兜底：若模型未写 [回复:#N] 但写了「回复 XXX：」前缀，同样归入对应评论下
        const prefixMatch = cleaned.match(/^回复\s*@?([^：:，,\s]{1,20})\s*[：:]\s*/);
        if (prefixMatch) {
            const targetName = prefixMatch[1].trim();
            for (let i = existingComments.length - 1; i >= 0; i -= 1) {
                if (existingComments[i].authorName === targetName) {
                    replyToCommentIndex = i;
                    cleaned = cleaned.slice(prefixMatch[0].length).trim();
                    break;
                }
            }
        }
    }

    if (!cleaned) throw new Error("未生成有效段评内容");
    return { content: cleaned, replyToCommentIndex };
}

/** Generate a chat response in reading discuss mode. */
export async function generateReadingChat(
    session: ChatSession,
    book: Book,
    context: ReadingDiscussContext,
    characterId: string,
): Promise<string | null> {
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) return null;

    const history = loadChatMessages(session.id);

    const resolved = await resolveReadingInput(characterId, ["reading", "discuss"], {
        bookTitle: book.title,
        chapterTitle: context.chapterTitle,
        chapterContent: context.chapterContent,
        annotationHistory: formatAnnotationActionContext(context.annotations),
        history,
    });
    if (!resolved) return null;

    const { input, apiConfig, preset } = resolved;
    const llmMessages = assemblePromptPayload(input);
    const responseText = await callReadingLLM(
        apiConfig!,
        preset,
        llmMessages,
        character.name,
        input.regexes,
        input.appTags,
        input.userIdentity?.name,
    );
    if (!responseText) return null;

    // Return raw text — caller is responsible for parsing and saving (like chat-room's splitAndSaveAIMessages)
    return responseText;
}
