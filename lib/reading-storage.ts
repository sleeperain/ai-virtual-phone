// lib/reading-storage.ts — Dexie IndexedDB persistence for Reading feature.

import Dexie from "dexie";
import type { Book, BookChapter, ReadingAnnotation, ReadingBookmark, ReadingProgress } from "./reading-types";
import { isNoteAnnotation, normalizeReadingAnnotation, resolveReadingAnnotationKind } from "./reading-types";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { DEFAULT_READING_BILINGUAL_PROMPT } from "./bilingual-prompt-defaults";
import {
    DEFAULT_READING_ANNOTATION_GUIDANCE,
    DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE,
    DEFAULT_READING_SUMMARY_PROMPT,
} from "./reading-prompt-defaults";
import { deleteReadingAnnotationMemosByBook, migrateReadingMemoKinds } from "./reading-memory";
import { deleteReadingMarksByBook } from "./reading-marks";
import { createResilientDexieHandle } from "./dexie-resilient";

// ── Database ──

/** 代码声明的库版本（最高 schema 版本）；以后新增 schema 时同步 +1。 */
const READING_DB_VERSION = 4;

class ReadingDB extends Dexie {
    books!: Dexie.Table<Book, string>;
    chapters!: Dexie.Table<BookChapter, string>;
    progress!: Dexie.Table<ReadingProgress, string>;
    annotations!: Dexie.Table<ReadingAnnotation, string>;
    rawFiles!: Dexie.Table<{ bookId: string; data: Blob }, string>;
    bookmarks!: Dexie.Table<ReadingBookmark, string>;

    // 声明版本从构造参数传进来（见 lib/dexie-resilient.ts 的说明）：
    // 恢复/导入备份会把 reading-db 抬到 4 以上，固定版本号的实例一 open 就是
    // VersionError，书架与批注整个读不出来。
    constructor(declared: number = READING_DB_VERSION) {
        super("reading-db");
        this.version(1).stores({
            books: "id",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
        });
        this.version(2).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
        });
        this.version(3).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
            rawFiles: "bookId",
        });
        this.version(4).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
            rawFiles: "bookId",
            bookmarks: "id, bookId",
        });
        // 库里版本比声明版本更高（恢复/导入备份时 ensureStores 会「当前版本 + 1」
        // 建表）时，必须把声明补齐到那个版本，否则 Dexie 只会以声明版本去 open →
        // VersionError，书架与全部批注都读不出来。
        if (declared > READING_DB_VERSION) {
            this.version(declared).stores({
                books: "id, createdAt",
                chapters: "id, bookId, [bookId+index]",
                progress: "bookId",
                annotations: "id, [bookId+chapterIndex]",
                rawFiles: "bookId",
                bookmarks: "id, bookId",
            });
        }
    }
}

const readingDbHandle = createResilientDexieHandle<ReadingDB>({
    name: "reading-db",
    declaredVersion: READING_DB_VERSION,
    create: (version) => new ReadingDB(version),
    // 换代后同步给 db：本文件所有读写都走 db，换代即自动用上新实例
    onSwap: (next) => { db = next; },
});
let db = readingDbHandle.current;

// ── 连接坏了就重连 ──
// iOS 把 App 放后台久了，IndexedDB 的连接可能悄悄坏掉：之后的读写要么报错，要么一直不回来，
// 只有杀掉 App 重进才好（打开书卡在「正在打开书页」就是这样）。打开书之前先用一次很小的读探一下，
// 挂了就关掉重连；读章节、进度、书签报错时也重连再读一次。

const DB_PROBE_TIMEOUT_MS = 4000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("IndexedDB 没有回应")), ms);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

async function reconnect(reason: unknown): Promise<void> {
    console.warn("[Reading] IndexedDB 连接坏了，重连：", reason);
    db.close();
    // 先按库里真实版本对齐实例：连接坏掉有可能正是因为「库被别的标签页升级过」，
    // 直接拿旧实例 open 会一直 VersionError。
    await readingDbHandle.ensure();
    await db.open();
}

/** 打开书之前调：连接还活着就什么都不做，挂了就重连 */
export async function ensureReadingDbAlive(): Promise<void> {
    try {
        await withTimeout(db.progress.limit(1).toArray(), DB_PROBE_TIMEOUT_MS);
    } catch (error) {
        await reconnect(error);
    }
}

async function readRetryingOnce<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (error) {
        await reconnect(error);
        return await read();
    }
}

// ── In-memory cache ──

let _booksCache: Book[] | null = null;
let _chaptersCache: Map<string, BookChapter[]> = new Map();
let _progressCache: Map<string, ReadingProgress> = new Map();
let _annotationsCache: Map<string, ReadingAnnotation[]> = new Map(); // key: bookId:chapterIndex

const READING_INTERACTION_CONFIG_KEY = "ai_phone_reading_interaction_config_v1";
registerKvMigration(READING_INTERACTION_CONFIG_KEY);
const RAW_FILE_DB_NAME = "reading-raw-files";
const RAW_FILE_STORE_NAME = "files";

/** TXT 导入时的段落划分方式：auto=智能探测（默认）/ blank=空行 / indent=段首缩进 / line=每行一段 */
export type ReadingParagraphMode = "auto" | "blank" | "indent" | "line";

/** 阅读模式：page=翻页 / scroll=连续滚动 */
export type ReadingViewMode = "page" | "scroll";

export type ReadingInteractionConfig = {
    bilingualTranslationEnabled: boolean;
    collapseBilingualTranslation: boolean;
    bilingualTranslationPrompt: string;
    /** 导入 TXT 时如何划分段落（默认自动探测书格式） */
    paragraphMode: ReadingParagraphMode;
    /** TXT 编码解析：auto=自动探测（默认）/ utf-8 / gb18030 / gbk / big5 / utf-16le / utf-16be */
    txtEncoding: "auto" | "utf-8" | "gb18030" | "gbk" | "big5" | "utf-16le" | "utf-16be";
    /** 阅读模式：翻页 / 连续滚动 */
    readingMode: ReadingViewMode;
    /** 翻页模式的翻页动画；关掉就是直接切到下一页 */
    pageFlipAnimation: boolean;
    /** 批注要求：写什么、怎么写。格式要求不在这里，改坏了也不会把批注格式弄坏。 */
    annotationGuidancePrompt: string;
    /** 段评要求：段评 / 回复写什么、怎么写。段评与回复的协议由引擎拼，不在这里。 */
    paragraphCommentGuidancePrompt: string;
    /** 区间总结的要求 */
    summaryPrompt: string;
    /** 自动批注失败时的静默重试次数（0=不重试） */
    annotationRetryCount: number;
    /** 批注密度：大约每多少段写 1 条批注。0 = 不限（模型自己决定，等同加此设置之前的行为） */
    annotationInterval: number;
    /** TXT 预批注：读到上一批批注阈值时提前生成下一批（TXT 按段落分批）；默认关闭，由用户手动开启 */
    autoAnnotatePrefetch: boolean;
    /** PDF 预批注：同上，但针对 PDF（按页分批）；默认关闭，由用户手动开启 */
    autoAnnotatePrefetchPdf: boolean;
    /** 批注预生成触发时机：读到上一批批注的多少比例时提前生成下一批（0-1，默认 2/3） */
    annotationPrefetchThreshold: number;
    /** 共读讨论悬浮窗展开时是否自动滚动到最新消息（默认开启；用户可随后自由滑动打断） */
    chatAutoScrollOnOpen: boolean;
    /** PDF 渲染：页面缩放率（1=按容器宽度原样，>1 放大；配合「一屏一页」使用） */
    pdfZoom: number;
    /** PDF 渲染：当前页前后各预渲染几页（懒加载粒度；过小会导致滚动到未渲染页反复渲染闪烁） */
    pdfPreloadRadius: number;
    /** PDF 预加载：开启后阅读时提前渲染后续页，滚动更平滑 */
    pdfPreloadEnabled: boolean;
};

export const DEFAULT_READING_INTERACTION_CONFIG: ReadingInteractionConfig = {
    bilingualTranslationEnabled: true,
    collapseBilingualTranslation: true,
    bilingualTranslationPrompt: DEFAULT_READING_BILINGUAL_PROMPT,
    paragraphMode: "auto",
    txtEncoding: "auto",
    readingMode: "page",
    pageFlipAnimation: true,
    annotationGuidancePrompt: DEFAULT_READING_ANNOTATION_GUIDANCE,
    paragraphCommentGuidancePrompt: DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE,
    summaryPrompt: DEFAULT_READING_SUMMARY_PROMPT,
    annotationRetryCount: 3,
    annotationInterval: 0,
    autoAnnotatePrefetch: false,
    autoAnnotatePrefetchPdf: false,
    annotationPrefetchThreshold: 2 / 3,
    chatAutoScrollOnOpen: true,
    pdfZoom: 1,
    pdfPreloadRadius: 3,
    pdfPreloadEnabled: true,
};

/** 老批注的「批注 / 段评」类型固化，整个 App 只跑一次。
 *  加 annotationKind 之前写下的记录没有这个字段，以前是靠「有没有 quoteEnd」在显示时现猜的。
 *  现在把当年那个判断的结果写回库里：往后规则再怎么改、导出/外部读取拿到的都是确定的类型。
 *  迁移只补 kind，内容一个字不动；跑过之后记一个键，不会再跑第二遍。 */
const ANNOTATION_KIND_MIGRATED_KEY = "ai_phone_reading_annotation_kind_migrated_v1";
registerKvMigration(ANNOTATION_KIND_MIGRATED_KEY);

export async function migrateReadingAnnotationKinds(): Promise<number> {
    if (typeof window === "undefined") return 0;
    if (kvGet(ANNOTATION_KIND_MIGRATED_KEY) === "1") return 0;
    let changed = 0;
    try {
        // 先探一下连接（App 在后台放久了 IndexedDB 会坏），坏了就重连，别在坏连接上跑迁移
        await ensureReadingDbAlive();
        await db.annotations.toCollection().modify((annotation: ReadingAnnotation) => {
            const kind = resolveReadingAnnotationKind(annotation);
            if (annotation.annotationKind === kind) return;
            annotation.annotationKind = kind;
            changed += 1;
        });
        // 缓存里可能还是迁移前读出来的老对象，清掉让下次读库重新取
        _annotationsCache.clear();
        kvSet(ANNOTATION_KIND_MIGRATED_KEY, "1");
    } catch (error) {
        // 没写成功就不记键：下次启动再试，不会把半途而废的结果当成已完成
        console.warn("[Reading] 批注类型迁移失败，下次启动再试：", error);
        return 0;
    }
    return changed;
}

export async function hydrateReadingStorage(): Promise<void> {
    // 打开书架之前先把类型固化下来，书架上的「批注 N 条」才是按新口径算的
    await migrateReadingAnnotationKinds().catch(() => 0);
    await migrateReadingMemoKinds().catch(() => 0);
    _booksCache = await db.books.toArray();
    _booksCache.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

// ── Books ──

export function loadBooks(): Book[] {
    return _booksCache || [];
}

export async function addBook(book: Book): Promise<void> {
    await db.books.put(book);
    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
}

export async function updateBook(book: Book): Promise<void> {
    await db.books.put(book);
    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
}

export async function deleteBook(bookId: string): Promise<void> {
    const existingBook = _booksCache?.find((b) => b.id === bookId) ?? await db.books.get(bookId).catch(() => undefined);
    // 收集该书的所有批注与段评（用复合索引范围 + filter 兜底，确保无一遗漏）
    const bookAnnotations = await db.annotations
        .where("[bookId+chapterIndex]")
        .between([bookId, Dexie.minKey], [bookId, Dexie.maxKey])
        .toArray()
        .catch(() => [] as ReadingAnnotation[]);
    const extraAnnotations = await db.annotations
        .filter((a) => a.bookId === bookId)
        .toArray()
        .catch(() => [] as ReadingAnnotation[]);
    const annotationIds = Array.from(new Set([...bookAnnotations.map((a) => a.id), ...extraAnnotations.map((a) => a.id)]));

    await db.books.delete(bookId);
    await db.chapters.where("bookId").equals(bookId).delete();
    await db.progress.delete(bookId);
    if (annotationIds.length > 0) {
        await db.annotations.bulkDelete(annotationIds);
    }
    await db.annotations.where("[bookId+chapterIndex]").between([bookId, Dexie.minKey], [bookId, Dexie.maxKey]).delete().catch(() => {});
    await db.bookmarks.where("bookId").equals(bookId).delete().catch(() => {});
    await deleteRawFile(bookId).catch(() => {});

    // 同步清理记忆区里的批注/段评/区间总结日志，以及荧光笔/划线标记
    deleteReadingAnnotationMemosByBook(bookId, existingBook?.title, annotationIds);
    deleteReadingMarksByBook(bookId);

    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
    _chaptersCache.delete(bookId);
    _progressCache.delete(bookId);
    // Clear annotation cache for this book
    for (const key of _annotationsCache.keys()) {
        if (key.startsWith(bookId + ":")) _annotationsCache.delete(key);
    }
}

// ── Chapters ──

export async function saveChapters(bookId: string, chapters: BookChapter[]): Promise<void> {
    await db.chapters.bulkPut(chapters);
    const existing = _chaptersCache.get(bookId) ?? await db.chapters.where("bookId").equals(bookId).toArray();
    const merged = new Map(existing.map((chapter) => [chapter.id, chapter]));
    for (const chapter of chapters) {
        merged.set(chapter.id, chapter);
    }
    const next = [...merged.values()].sort((a, b) => a.index - b.index);
    _chaptersCache.set(bookId, next);
}

export async function loadChapters(bookId: string): Promise<BookChapter[]> {
    if (_chaptersCache.has(bookId)) return _chaptersCache.get(bookId)!;
    const chapters = await readRetryingOnce(() => db.chapters.where("bookId").equals(bookId).sortBy("index"));
    _chaptersCache.set(bookId, chapters);
    return chapters;
}

// ── Progress ──

export async function loadProgress(bookId: string): Promise<ReadingProgress | null> {
    if (_progressCache.has(bookId)) return _progressCache.get(bookId)!;
    const p = await readRetryingOnce(() => db.progress.get(bookId));
    if (p) _progressCache.set(bookId, p);
    return p || null;
}

export async function saveProgress(progress: ReadingProgress): Promise<void> {
    await db.progress.put(progress);
    _progressCache.set(progress.bookId, progress);
}

// ── Annotations ──

function annotationKey(bookId: string, chapterIndex: number): string {
    return `${bookId}:${chapterIndex}`;
}

export async function loadAnnotations(bookId: string, chapterIndex: number): Promise<ReadingAnnotation[]> {
    const key = annotationKey(bookId, chapterIndex);
    if (_annotationsCache.has(key)) return _annotationsCache.get(key)!;
    // 读出来就把「批注 / 段评」补齐：老数据没有 annotationKind，各调用方再自己推断
    // 就会出现「同一个列表里一处按批注算、一处按段评算」的错乱
    const annots = (await db.annotations.where("[bookId+chapterIndex]").equals([bookId, chapterIndex]).toArray())
        .map(normalizeReadingAnnotation);
    _annotationsCache.set(key, annots);
    return annots;
}

export async function saveAnnotation(annotation: ReadingAnnotation): Promise<void> {
    await db.annotations.put(annotation);
    const key = annotationKey(annotation.bookId, annotation.chapterIndex);
    const cached = _annotationsCache.get(key) || [];
    // 缓存里一律放补齐 kind 的版本，和 loadAnnotations 保持一致
    const normalized = normalizeReadingAnnotation(annotation);
    const existingIndex = cached.findIndex((item) => item.id === annotation.id);
    if (existingIndex >= 0) cached[existingIndex] = normalized;
    else cached.push(normalized);
    _annotationsCache.set(key, cached);
}

export async function saveAnnotations(annotations: ReadingAnnotation[]): Promise<void> {
    if (annotations.length === 0) return;
    await db.annotations.bulkPut(annotations);
    // Refresh cache for affected chapters
    const affected = new Set(annotations.map(a => annotationKey(a.bookId, a.chapterIndex)));
    for (const key of affected) {
        const [bookId, chapterIdx] = key.split(":");
        _annotationsCache.set(
            key,
            (await db.annotations.where("[bookId+chapterIndex]").equals([bookId, Number(chapterIdx)]).toArray())
                .map(normalizeReadingAnnotation),
        );
    }
}

/** 判断一条记录是否属于「批注」（note），与「段评」（comment）严格区分。
 *  判据统一在 lib/reading-types.ts，这里只是保留老名字给书架等调用方用。 */
export function isReadingNoteAnnotation(
    annotation: Pick<ReadingAnnotation, "annotationKind" | "quoteEnd" | "parentId">,
): boolean {
    return isNoteAnnotation(annotation);
}

/** 每本书的批注条数与段评条数分别统计（用户 + 角色一起算）。
 *  书架上只显示批注条数，不把段评混入批注数量。 */
export async function countAnnotationsByBook(): Promise<Record<string, number>> {
    const { noteCounts } = await countAnnotationsAndCommentsByBook();
    return noteCounts;
}

export async function countAnnotationsAndCommentsByBook(): Promise<{
    noteCounts: Record<string, number>;
    commentCounts: Record<string, number>;
}> {
    const noteCounts: Record<string, number> = {};
    const commentCounts: Record<string, number> = {};
    await db.annotations.each((annotation) => {
        if (isReadingNoteAnnotation(annotation)) {
            noteCounts[annotation.bookId] = (noteCounts[annotation.bookId] || 0) + 1;
        } else {
            commentCounts[annotation.bookId] = (commentCounts[annotation.bookId] || 0) + 1;
        }
    });
    return { noteCounts, commentCounts };
}

export async function deleteAnnotation(annotationId: string): Promise<void> {
    const existing = await db.annotations.get(annotationId);
    if (!existing) return;

    await db.annotations.delete(annotationId);
    const key = annotationKey(existing.bookId, existing.chapterIndex);
    const cached = _annotationsCache.get(key);
    if (cached) {
        _annotationsCache.set(key, cached.filter((annotation) => annotation.id !== annotationId));
    }
}

// ── Reading Interaction Config ──

export function loadReadingInteractionConfig(): ReadingInteractionConfig {
    if (typeof window === "undefined") return DEFAULT_READING_INTERACTION_CONFIG;
    try {
        const raw = kvGet(READING_INTERACTION_CONFIG_KEY);
        if (!raw) return DEFAULT_READING_INTERACTION_CONFIG;
        return {
            ...DEFAULT_READING_INTERACTION_CONFIG,
            ...JSON.parse(raw),
        };
    } catch {
        return DEFAULT_READING_INTERACTION_CONFIG;
    }
}

export function saveReadingInteractionConfig(config: ReadingInteractionConfig): void {
    if (typeof window === "undefined") return;
    kvSet(READING_INTERACTION_CONFIG_KEY, JSON.stringify(config));
}

// ── Raw Files (for PDF native rendering) ──

function openRawFileDatabaseAt(version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        let request: IDBOpenDBRequest;
        try {
            request = version ? indexedDB.open(RAW_FILE_DB_NAME, version) : indexedDB.open(RAW_FILE_DB_NAME);
        } catch (err) {
            reject(err);
            return;
        }

        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(RAW_FILE_STORE_NAME)) {
                request.result.createObjectStore(RAW_FILE_STORE_NAME);
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(request.error);
    });
}

async function openRawFileDatabase(): Promise<IDBDatabase> {
    let idb: IDBDatabase;
    try {
        idb = await openRawFileDatabaseAt(1);
    } catch (err) {
        if (err instanceof DOMException && err.name === "VersionError") {
            idb = await openRawFileDatabaseAt(undefined);
        } else {
            throw err;
        }
    }

    if (!idb.objectStoreNames.contains(RAW_FILE_STORE_NAME)) {
        const nextVersion = idb.version + 1;
        idb.close();
        idb = await openRawFileDatabaseAt(nextVersion);
    }

    return idb;
}

export async function saveRawFile(bookId: string, data: ArrayBuffer | Blob): Promise<void> {
    const idb = await openRawFileDatabase();
    await new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(RAW_FILE_STORE_NAME, "readwrite");
        tx.objectStore(RAW_FILE_STORE_NAME).put(data instanceof Blob ? data : new Blob([data]), bookId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    idb.close();
}

export async function deleteRawFile(bookId: string): Promise<void> {
    const idb = await openRawFileDatabase();
    await new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(RAW_FILE_STORE_NAME, "readwrite");
        tx.objectStore(RAW_FILE_STORE_NAME).delete(bookId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    idb.close();
}

/** 逐条列出原始文件的 bookId 与大小（blob.size 只读元数据，不载入内容）。 */
export async function listRawFileSummaries(): Promise<Array<{ bookId: string; bytes: number }>> {
    try {
        const idb = await openRawFileDatabase();
        const out: Array<{ bookId: string; bytes: number }> = [];
        await new Promise<void>((resolve, reject) => {
            const tx = idb.transaction(RAW_FILE_STORE_NAME, "readonly");
            const req = tx.objectStore(RAW_FILE_STORE_NAME).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return resolve();
                const blob = cursor.value as Blob | undefined;
                out.push({ bookId: String(cursor.primaryKey), bytes: blob?.size ?? 0 });
                cursor.continue();
            };
            req.onerror = () => reject(req.error);
        });
        idb.close();
        return out;
    } catch {
        return [];
    }
}

export async function loadRawFile(bookId: string): Promise<ArrayBuffer | null> {
    const blob = await loadRawFileBlob(bookId);
    if (!blob) return null;
    return blob.arrayBuffer();
}

export async function loadRawFileBlob(bookId: string): Promise<Blob | null> {
    try {
        const idb = await openRawFileDatabase();
        const blob = await new Promise<Blob | null>((resolve, reject) => {
            const tx = idb.transaction(RAW_FILE_STORE_NAME, "readonly");
            const req = tx.objectStore(RAW_FILE_STORE_NAME).get(bookId);
            req.onsuccess = () => resolve(req.result as Blob || null);
            req.onerror = () => reject(req.error);
        });
        idb.close();
        return blob;
    } catch {
        return null;
    }
}

// ── 书签 ──────────────────────────────────────────────

export async function loadBookmarks(bookId: string): Promise<ReadingBookmark[]> {
    const list = await readRetryingOnce(() => db.bookmarks.where("bookId").equals(bookId).toArray());
    // 按书里的先后排，不是按加的时间：列表要跟着书走才找得到
    return list.sort((a, b) => a.chapterIndex - b.chapterIndex || a.fraction - b.fraction);
}

export async function saveBookmark(bookmark: ReadingBookmark): Promise<void> {
    await db.bookmarks.put(bookmark);
}

export async function deleteBookmark(bookmarkId: string): Promise<void> {
    await db.bookmarks.delete(bookmarkId);
}

export async function deleteBookmarksByBook(bookId: string): Promise<void> {
    await db.bookmarks.where("bookId").equals(bookId).delete();
}
