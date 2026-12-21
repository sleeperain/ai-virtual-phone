"use client";

// lib/reading-roaming-activity.ts
// 角色后台自主活动的「阅读」项：随机挑书架里的一本书读一段，
// 随机在段落下面留一条段评，或给某句话写一条批注（顺便划个重点）。
//
// 进度规则（用户明确要求）：
// 1. 可以从头读用户上传的书；
// 2. 也可以接着「用户上次共读的位置」那一章继续；
// 3. 只要这个角色在后台活动里读过这本书，下次再读到它必须从自己上次停下的段落往后接着看，
//    否则随机挑段落会把同一段反复写满段评。

import type { Character } from "./character-types";
import {
    hydrateReadingStorage,
    loadAnnotations,
    loadBooks,
    loadChapters,
    loadProgress,
    saveAnnotation,
    saveAnnotations,
} from "./reading-storage";
import { appendReadingAnnotationMemos } from "./reading-memory";
import { saveReadingMark } from "./reading-marks";
import { generateAnnotationBatch, generateParagraphCommentReply } from "./reading-engine";
import { isCommentAnnotation, type Book, type BookChapter, type ReadingAnnotation, type ReadingProgress } from "./reading-types";
import { resolveUserIdentity } from "./settings-storage";
import { loadRoamingReadingProgress, saveRoamingReadingProgress } from "./reading-roaming-storage";

/** 太短的段落（对话碎句、分隔符）不值得批注，直接跳过 */
const MIN_PARAGRAPH_CHARS = 8;
/** 段评概率：剩下的是批注 */
const COMMENT_PROBABILITY = 0.55;
/** 写段评时，如果这一段已经有别人的评论，按这个概率去「回复某一条」，否则自己发一条新段评 */
const COMMENT_REPLY_PROBABILITY = 0.5;

function chapterLabel(chapter: BookChapter): string {
    return chapter.title?.trim() || `第${chapter.index + 1}章`;
}

function makeId(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

/** 后台阅读现在能不能跑：书架里得有书。书存在 IndexedDB 里，
 *  没 hydrate 之前 loadBooks() 一律读成空数组，所以这里顺手确保已 hydrate，
 *  免得调度器在还没打开过阅读 app 的会话里把「自主阅读」误判成不可用。 */
export async function hasRoamingReadingBooks(): Promise<boolean> {
    await hydrateReadingStorage().catch(() => undefined);
    return loadBooks().some(book => Boolean(book && book.id));
}

function clampChapterPos(chapters: BookChapter[], chapterIndex: number): number {
    if (chapters.length === 0) return 0;
    const pos = chapters.findIndex(chapter => chapter.index === chapterIndex);
    if (pos >= 0) return pos;
    return Math.min(Math.max(0, chapterIndex), chapters.length - 1);
}

/** 从 `from` 开始往后找还能批注的段落：跳过太短的、跳过这个角色已经发过段评的 */
function findParagraphCandidates(
    chapter: BookChapter,
    from: number,
    takenParagraphs: Set<number>,
): number[] {
    const out: number[] = [];
    for (let i = Math.max(0, from); i < chapter.paragraphs.length; i += 1) {
        if (takenParagraphs.has(i)) continue;
        const text = (chapter.paragraphs[i] || "").trim();
        if (text.length < MIN_PARAGRAPH_CHARS) continue;
        out.push(i);
    }
    return out;
}

type ReadingTarget = {
    chapter: BookChapter;
    chapterPos: number;
    paragraphIndex: number;
    existing: ReadingAnnotation[];
};

type ReadingPosition = { chapterPos: number; fromParagraph: number };

function clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
}

/** a 是否读得比 b 更靠后（先比章节，同章再比段） */
function isReadingPositionAhead(a: ReadingPosition, b: ReadingPosition): boolean {
    if (a.chapterPos !== b.chapterPos) return a.chapterPos > b.chapterPos;
    return a.fromParagraph > b.fromParagraph;
}

/** 把用户在阅读 app 里存的进度换算成「第几章（数组下标）+ 第几段」。
 *  阅读进度描述章节内位置的字段有几种（章节内页码、滚动比例、整本书百分比），
 *  按 progressScope 分情况取，取不到就退回这一章的开头。 */
function resolveUserReadingPosition(progress: ReadingProgress, chapters: BookChapter[]): ReadingPosition | null {
    if (chapters.length === 0) return null;
    const chapterPos = clampChapterPos(chapters, progress.chapterIndex);
    const rawFraction = progress.progressFraction;
    const fraction = typeof rawFraction === "number" && Number.isFinite(rawFraction) ? rawFraction : null;

    // 整本书的百分比：按全书段落数折算成「第几章第几段」，比只看 chapterIndex 更贴近用户真实位置
    if (progress.progressScope === "book" && fraction !== null) {
        const total = chapters.reduce((sum, chapter) => sum + chapter.paragraphs.length, 0);
        if (total > 0) {
            const globalIndex = Math.min(total - 1, Math.floor(clamp01(fraction) * total));
            let acc = 0;
            for (let i = 0; i < chapters.length; i += 1) {
                const len = chapters[i].paragraphs.length;
                if (globalIndex < acc + len) {
                    return { chapterPos: i, fromParagraph: Math.max(0, globalIndex - acc) };
                }
                acc += len;
            }
        }
    }

    const chapter = chapters[chapterPos];
    const paragraphCount = chapter?.paragraphs.length ?? 0;
    let ratio: number | null = null;
    if (progress.progressScope === "chapter") {
        if (typeof progress.progressCurrent === "number"
            && typeof progress.progressTotal === "number" && progress.progressTotal > 0) {
            ratio = progress.progressCurrent / progress.progressTotal;
        } else if (fraction !== null) {
            ratio = fraction;
        }
    }
    if (ratio === null && progress.readingMode === "scroll"
        && typeof progress.scrollPosition === "number"
        && progress.scrollPosition >= 0 && progress.scrollPosition <= 1) {
        ratio = progress.scrollPosition;
    }
    if (ratio === null && typeof progress.progressCurrent === "number"
        && typeof progress.progressTotal === "number" && progress.progressTotal > 0) {
        ratio = progress.progressCurrent / progress.progressTotal;
    }
    const fromParagraph = ratio === null || paragraphCount === 0
        ? 0
        : Math.min(paragraphCount - 1, Math.max(0, Math.floor(clamp01(ratio) * paragraphCount)));
    return { chapterPos, fromParagraph };
}

/** 决定这次从哪一章开始读（谁在前面以谁为准）：
 *  - 角色自己在后台活动里读到的位置（永远参考）；
 *  - 用户在阅读 app 里存的进度（**只有陪读角色才参考**：这本书没绑陪读，或绑的正是这个角色）；
 *  两边都有时取更靠后的那个，两边都没有就从第一章开头读。
 *  非陪读角色不看用户进度——它和这本书没关系，从自己上次停下的地方（没有就从头）读起。 */
async function resolveStartPoint(
    characterId: string,
    book: Book,
    chapters: BookChapter[],
): Promise<ReadingPosition> {
    const saved = loadRoamingReadingProgress(characterId, book.id);
    const own: ReadingPosition | null = saved
        ? {
            chapterPos: clampChapterPos(chapters, saved.chapterIndex),
            fromParagraph: Math.max(0, saved.nextParagraphIndex),
        }
        : null;

    const userProgress = await loadProgress(book.id).catch(() => null);
    const isCompanion = Boolean(
        userProgress
        && (!userProgress.companionCharacterId || userProgress.companionCharacterId === characterId),
    );
    const user = isCompanion && userProgress
        ? resolveUserReadingPosition(userProgress, chapters)
        : null;

    if (own && user) return isReadingPositionAhead(user, own) ? user : own;
    return own ?? user ?? { chapterPos: 0, fromParagraph: 0 };
}

async function pickTarget(
    character: Character,
    book: Book,
    chapters: BookChapter[],
    start: { chapterPos: number; fromParagraph: number },
): Promise<ReadingTarget | null> {
    // 先顺着往后找，找不到再从书开头绕回来（整本读过一轮就允许重新读）
    const order: number[] = [];
    for (let i = start.chapterPos; i < chapters.length; i += 1) order.push(i);
    for (let i = 0; i < start.chapterPos; i += 1) order.push(i);

    for (const chapterPos of order) {
        const chapter = chapters[chapterPos];
        if (!chapter || chapter.paragraphs.length === 0) continue;
        const existing = await loadAnnotations(book.id, chapter.index).catch(() => [] as ReadingAnnotation[]);
        const taken = new Set(
            existing
                .filter(item => isCommentAnnotation(item) && item.characterId === character.id)
                .map(item => item.paragraphIndex),
        );
        const from = chapterPos === start.chapterPos ? start.fromParagraph : 0;
        const candidates = findParagraphCandidates(chapter, from, taken);
        if (candidates.length === 0) continue;
        const paragraphIndex = candidates[Math.floor(Math.random() * candidates.length)];
        return { chapter, chapterPos, paragraphIndex, existing };
    }
    return null;
}

function buildSurroundingText(chapter: BookChapter, paragraphIndex: number): string {
    const previous = (chapter.paragraphs[paragraphIndex - 1] || "").trim();
    const next = (chapter.paragraphs[paragraphIndex + 1] || "").trim();
    return [
        previous ? `上一段：${previous.slice(0, 300)}` : "",
        next ? `下一段：${next.slice(0, 300)}` : "",
    ].filter(Boolean).join("\n");
}

function nextPointer(chapters: BookChapter[], target: ReadingTarget): { chapterIndex: number; nextParagraphIndex: number } {
    const chapterParagraphCount = target.chapter.paragraphs.length;
    if (target.paragraphIndex + 1 < chapterParagraphCount) {
        return {
            chapterIndex: target.chapter.index,
            nextParagraphIndex: target.paragraphIndex + 1,
        };
    }
    const nextChapter = chapters[(target.chapterPos + 1) % chapters.length];
    return {
        chapterIndex: nextChapter.index,
        nextParagraphIndex: 0,
    };
}

async function leaveParagraphComment(
    character: Character,
    book: Book,
    target: ReadingTarget,
): Promise<{ summary: string } | null> {
    const { chapter, paragraphIndex, existing } = target;
    const paragraphText = (chapter.paragraphs[paragraphIndex] || "").trim();
    if (!paragraphText) return null;

    // 用户名要和提示词里那句「你正在和 XX 一起阅读」对得上（引擎取的是身份里的名字），
    // 这里写死「用户」的话模型看到的段评作者名和任务描述会是两个称呼。
    const userName = resolveUserIdentity()?.name?.trim() || "用户";
    const existingComments = existing
        .filter(item => isCommentAnnotation(item) && item.paragraphIndex === paragraphIndex)
        .slice()
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(item => ({
            id: item.id,
            authorName: item.authorType === "user" ? userName : item.characterName,
            isUser: item.authorType === "user",
            authorId: item.characterId,
            content: item.content,
            replyToName: item.replyToName,
        }));

    // 随机决定这次是「回复别人的某条段评」还是「自己发一条新段评」：
    // 不去碰自己写过的评论（跟自己对话没意义），可回复的对象 = 用户和其它角色的评论。
    const replyCandidates = existingComments.filter(item => (
        item.isUser || item.authorId !== character.id
    ));
    const replyTarget = replyCandidates.length > 0 && Math.random() < COMMENT_REPLY_PROBABILITY
        ? replyCandidates[Math.floor(Math.random() * replyCandidates.length)]
        : undefined;

    // 决定了发新段评时，故意不把已有段评交给引擎：
    // 引擎一看到已有评论就会允许模型输出 [回复:#N]，那「随机发新段评」这一路就走不稳了。
    const result = await generateParagraphCommentReply({
        book,
        chapterTitle: chapterLabel(chapter),
        paragraphIndex,
        paragraphText,
        surroundingText: buildSurroundingText(chapter, paragraphIndex),
        existingComments: replyTarget ? existingComments : [],
        characterId: character.id,
        ...(replyTarget
            ? { replyTarget: { id: replyTarget.id, authorName: replyTarget.authorName, content: replyTarget.content } }
            : {}),
    });

    const now = new Date().toISOString();
    // 回复模式下目标是我们自己挑的那条；新段评模式下不许挂到别人底下（引擎理论上也不会给 index）
    const targetComment = replyTarget
        ?? (typeof result.replyToCommentIndex === "number"
            ? existingComments[result.replyToCommentIndex]
            : undefined);
    const annotation: ReadingAnnotation = {
        id: makeId("ra_roam"),
        bookId: book.id,
        chapterIndex: chapter.index,
        paragraphIndex,
        characterId: character.id,
        characterName: character.name,
        content: result.content,
        createdAt: now,
        authorType: "character",
        annotationKind: "comment",
        ...(targetComment?.id ? { parentId: targetComment.id, replyToName: targetComment.authorName } : {}),
    };

    await saveAnnotation(annotation);
    appendReadingAnnotationMemos([{
        id: annotation.id,
        characterId: character.id,
        bookId: book.id,
        bookTitle: book.title,
        chapterIndex: chapter.index,
        chapterTitle: chapterLabel(chapter),
        authorType: "character",
        content: annotation.content,
        createdAt: now,
        annotationKind: "comment",
        paragraphIndex,
    }]);

    const head = targetComment
        ? `在《${book.title}》${chapterLabel(chapter)}第${paragraphIndex + 1}段回复了${targetComment.authorName}的段评`
        : `在《${book.title}》${chapterLabel(chapter)}第${paragraphIndex + 1}段留下一条段评`;
    return { summary: head };
}

async function leaveAnnotations(
    character: Character,
    book: Book,
    target: ReadingTarget,
): Promise<{ summary: string } | null> {
    const { chapter, paragraphIndex, existing } = target;
    const paragraphText = (chapter.paragraphs[paragraphIndex] || "").trim();
    if (!paragraphText) return null;

    const batch = await generateAnnotationBatch(
        book,
        chapterLabel(chapter),
        [{ chapterIndex: chapter.index, paragraphIndex, text: paragraphText }],
        existing,
        character.id,
    );

    if (batch.annotations.length > 0) {
        await saveAnnotations(batch.annotations);
        const now = new Date().toISOString();
        appendReadingAnnotationMemos(batch.annotations.map(annotation => ({
            id: annotation.id,
            characterId: character.id,
            bookId: book.id,
            bookTitle: book.title,
            chapterIndex: annotation.chapterIndex,
            chapterTitle: chapterLabel(chapter),
            authorType: "character",
            ...(annotation.quote ? { quote: annotation.quote } : {}),
            content: annotation.content,
            createdAt: annotation.createdAt || now,
            annotationKind: "note",
        })));
    }
    for (const mark of batch.marks) {
        saveReadingMark({
            ...mark,
            authorType: "character",
            characterId: character.id,
            characterName: character.name,
        });
    }

    if (batch.annotations.length === 0 && batch.marks.length === 0) return null;
    const pieces: string[] = [];
    if (batch.annotations.length > 0) pieces.push(`写下 ${batch.annotations.length} 条批注`);
    if (batch.marks.length > 0) pieces.push(`划了 ${batch.marks.length} 处重点`);
    return { summary: `读《${book.title}》${chapterLabel(chapter)}时${pieces.join("、")}` };
}

/**
 * 后台活动·阅读：随机挑一本书读一段，随机留下段评或批注。
 * 返回本次活动的一句话描述（给 toast / 规则摘要用）；没有可读内容时返回 null。
 */
export async function runReadingRoamingActivity(character: Character): Promise<string | null> {
    await hydrateReadingStorage().catch(() => undefined);
    const books = loadBooks().filter(book => book && book.id);
    if (books.length === 0) {
        throw new Error("书架里还没有书，请先到「阅读」上传一本");
    }

    const book = books[Math.floor(Math.random() * books.length)];
    const chapters = (await loadChapters(book.id).catch(() => [] as BookChapter[]));
    if (chapters.length === 0) return null;

    const start = await resolveStartPoint(character.id, book, chapters);
    const target = await pickTarget(character, book, chapters, start);
    if (!target) {
        throw new Error(`《${book.title}》暂时没有新的可批注段落`);
    }

    const wantComment = Math.random() < COMMENT_PROBABILITY;
    const outcome = wantComment
        ? await leaveParagraphComment(character, book, target)
        : await leaveAnnotations(character, book, target);

    // 不管这次有没有产出，这一段都算「看过了」，进度照样往后推：
    // 模型回了 [无批注] 时不推进的话，下次还会随机到同一段反复试探。
    const pointer = nextPointer(chapters, target);
    saveRoamingReadingProgress(character.id, {
        bookId: book.id,
        chapterIndex: pointer.chapterIndex,
        nextParagraphIndex: pointer.nextParagraphIndex,
        updatedAt: new Date().toISOString(),
    });

    return outcome ? outcome.summary : null;
}
