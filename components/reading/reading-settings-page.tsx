"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import {
    BookOpenText,
    Bookmark,
    ChevronLeft,
    ChevronRight,
    Download,
    FileType2,
    Languages,
    LocateFixed,
    MessageCircle,
    Minus,
    PenLine,
    Plus,
    Repeat2,
    Rocket,
    RotateCcw,
    ScrollText,
    Settings,
    Sparkles,
} from "lucide-react";
import { Toggle } from "@/components/ui/form";
import { ReadingPresetBar } from "./reading-preset-bar";
import {
    DEFAULT_READING_ANNOTATION_GUIDANCE,
    DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE,
    DEFAULT_READING_SUMMARY_PROMPT,
} from "@/lib/reading-prompt-defaults";
import {
    DEFAULT_READING_INTERACTION_CONFIG,
    loadReadingInteractionConfig,
    saveReadingInteractionConfig,
    type ReadingInteractionConfig,
    type ReadingParagraphMode,
    type ReadingViewMode,
} from "@/lib/reading-storage";

const PARAGRAPH_MODE_OPTIONS: { value: ReadingParagraphMode; label: string; desc: string }[] = [
    { value: "auto", label: "自动", desc: "自动识别书的段落格式（推荐）" },
    { value: "blank", label: "空行", desc: "段落之间有空行（标准导出格式）" },
    { value: "indent", label: "段首缩进", desc: "每段以全角空格缩进、无空行" },
    { value: "line", label: "每行一段", desc: "纯回车换行分段落（无空行无缩进）" },
];

const TXT_ENCODING_OPTIONS: { value: NonNullable<ReadingInteractionConfig["txtEncoding"]>; label: string; desc: string }[] = [
    { value: "auto", label: "自动", desc: "自动识别文件的编码（推荐）" },
    { value: "utf-8", label: "UTF-8", desc: "现代标准编码，多数文件默认" },
    { value: "gb18030", label: "GB18030", desc: "中文国标全集（含 GBK/GB2312）" },
    { value: "gbk", label: "GBK", desc: "简体中文常用编码" },
    { value: "big5", label: "Big5", desc: "繁体中文常用编码" },
    { value: "utf-16le", label: "UTF-16LE", desc: "Windows 记事本可存此编码" },
    { value: "utf-16be", label: "UTF-16BE", desc: "大端 UTF-16" },
];

const VIEW_MODE_OPTIONS: { value: ReadingViewMode; label: string; desc: string }[] = [
    { value: "page", label: "翻页", desc: "一屏一页，左右点击/滑动翻页" },
    { value: "scroll", label: "滚动", desc: "连续滚动阅读，上下滑动翻读" },
];

const RETRY_MIN = 0;
const RETRY_MAX = 5;

type SectionKey =
    | "reading-mode"
    | "chat-float"
    | "pdf"
    | "annotation-guidance"
    | "comment-guidance"
    | "summary-guidance"
    | "annotation-density"
    | "annotation-translation"
    | "prefetch"
    | "retry"
    | "paragraph-mode"
    | "txt-encoding";

const SECTION_TITLES: Record<SectionKey, string> = {
    "reading-mode": "阅读模式",
    "chat-float": "悬浮聊天窗",
    pdf: "PDF 渲染",
    "annotation-guidance": "批注要求",
    "comment-guidance": "段评要求",
    "summary-guidance": "总结要求",
    "annotation-density": "批注密度",
    "annotation-translation": "批注翻译",
    prefetch: "批注预生成",
    retry: "自动批注失败重试",
    "paragraph-mode": "导入段落划分",
    "txt-encoding": "导入 TXT 编码",
};

/** 阅读器里打开设置页时带的「当前这本书」操作 */
export type ReadingSettingsViewerActions = {
    autoAnnotate: boolean;
    annotateDisabled: boolean;
    summaryDisabled: boolean;
    bookmarkCount: number;
    exportNote: string;
    onAnnotateNow: () => void;
    onAutoAnnotate: () => void;
    onSummary: () => void;
    onBookmarks: () => void;
    onExport: () => void;
};

type Props = {
    onClose: () => void;
    viewer?: ReadingSettingsViewerActions;
};

type ListRowItem = {
    key: string;
    icon: ReactNode;
    label: string;
    value?: string;
    onClick: () => void;
    disabled?: boolean;
};

/** 阅读设置（整页）。
 *  第一层是分组列表，点某一行进入该组的单独页面，返回键逐层退回。
 *  改动即时保存（不用点保存），关闭整页时通知阅读器重新读取配置。 */
export function ReadingSettingsPage({ onClose, viewer }: Props) {
    const [config, setConfig] = useState<ReadingInteractionConfig>(() => loadReadingInteractionConfig());
    const configRef = useRef(config);
    configRef.current = config;
    const [section, setSection] = useState<SectionKey | null>(null);

    /** 改一项就立刻落库；阅读器那边等整页关闭时再统一刷新（避免每敲一个字就重渲染整本书） */
    const update = useCallback((patch: Partial<ReadingInteractionConfig>) => {
        const next = { ...configRef.current, ...patch };
        configRef.current = next;
        setConfig(next);
        saveReadingInteractionConfig(next);
    }, []);

    const closePage = useCallback(() => {
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("reading-interaction-config-changed"));
        }
        onClose();
    }, [onClose]);

    const handleBack = () => {
        if (section) {
            setSection(null);
            return;
        }
        closePage();
    };

    const setRetry = (delta: number) => {
        update({
            annotationRetryCount: Math.max(RETRY_MIN, Math.min(RETRY_MAX, config.annotationRetryCount + delta)),
        });
    };

    const openSection = (key: SectionKey) => setSection(key);

    const groups: Array<{ label: string; items: ListRowItem[] }> = [];

    if (viewer) {
        groups.push({
            label: "当前这本书",
            items: [
                {
                    key: "annotate-now",
                    icon: <PenLine size={17} strokeWidth={1.8} />,
                    label: "现在批注",
                    onClick: viewer.onAnnotateNow,
                    disabled: viewer.annotateDisabled,
                },
                {
                    key: "auto-annotate",
                    icon: <Sparkles size={17} strokeWidth={1.8} />,
                    label: "自动批注",
                    value: viewer.autoAnnotate ? "已开启" : "已关闭",
                    onClick: viewer.onAutoAnnotate,
                },
                {
                    key: "summary",
                    icon: <ScrollText size={17} strokeWidth={1.8} />,
                    label: "总结内容",
                    onClick: viewer.onSummary,
                    disabled: viewer.summaryDisabled,
                },
                {
                    key: "bookmarks",
                    icon: <Bookmark size={17} strokeWidth={1.8} />,
                    label: "书签",
                    value: viewer.bookmarkCount > 0 ? `${viewer.bookmarkCount} 个` : "暂无",
                    onClick: viewer.onBookmarks,
                },
                {
                    key: "export",
                    icon: <Download size={17} strokeWidth={1.8} />,
                    label: "导出全书批注（Markdown）",
                    value: viewer.exportNote || undefined,
                    onClick: viewer.onExport,
                },
            ],
        });
    }

    const viewModeLabel = (config.readingMode === "scroll" ? "滚动" : "翻页");
    const paragraphModeLabel = PARAGRAPH_MODE_OPTIONS.find((o) => o.value === config.paragraphMode)?.label || "自动";
    const encodingLabel = TXT_ENCODING_OPTIONS.find((o) => o.value === config.txtEncoding)?.label || "自动";
    const prefetchOn = config.autoAnnotatePrefetch === true || config.autoAnnotatePrefetchPdf === true;

    groups.push({
        label: "阅读",
        items: [
            {
                key: "reading-mode",
                icon: <BookOpenText size={17} strokeWidth={1.8} />,
                label: "阅读模式",
                value: viewModeLabel,
                onClick: () => openSection("reading-mode"),
            },
            {
                key: "chat-float",
                icon: <LocateFixed size={17} strokeWidth={1.8} />,
                label: "悬浮聊天窗",
                value: config.chatAutoScrollOnOpen !== false ? "自动滚到最新" : "不自动滚动",
                onClick: () => openSection("chat-float"),
            },
            {
                key: "pdf",
                icon: <Settings size={17} strokeWidth={1.8} />,
                label: "PDF 渲染",
                value: `${Math.round((config.pdfZoom ?? 1) * 100)}% · 前后 ${config.pdfPreloadRadius ?? 3} 页`,
                onClick: () => openSection("pdf"),
            },
        ],
    });

    groups.push({
        label: "批注",
        items: [
            {
                key: "annotation-guidance",
                icon: <PenLine size={17} strokeWidth={1.8} />,
                label: "批注要求",
                value: "提示词",
                onClick: () => openSection("annotation-guidance"),
            },
            {
                key: "comment-guidance",
                icon: <MessageCircle size={17} strokeWidth={1.8} />,
                label: "段评要求",
                value: "提示词",
                onClick: () => openSection("comment-guidance"),
            },
            {
                key: "summary-guidance",
                icon: <ScrollText size={17} strokeWidth={1.8} />,
                label: "总结要求",
                value: "提示词",
                onClick: () => openSection("summary-guidance"),
            },
            {
                key: "annotation-density",
                icon: <Settings size={17} strokeWidth={1.8} />,
                label: "批注密度",
                value: config.annotationInterval > 0 ? `每 ${config.annotationInterval} 段 1 条` : "不限",
                onClick: () => openSection("annotation-density"),
            },
            {
                key: "annotation-translation",
                icon: <Languages size={17} strokeWidth={1.8} />,
                label: "批注翻译",
                value: config.bilingualTranslationEnabled === true ? "已开启" : "已关闭",
                onClick: () => openSection("annotation-translation"),
            },
            {
                key: "prefetch",
                icon: <Rocket size={17} strokeWidth={1.8} />,
                label: "批注预生成",
                value: prefetchOn ? "已开启" : "已关闭",
                onClick: () => openSection("prefetch"),
            },
            {
                key: "retry",
                icon: <Repeat2 size={17} strokeWidth={1.8} />,
                label: "自动批注失败重试",
                value: `${config.annotationRetryCount} 次`,
                onClick: () => openSection("retry"),
            },
        ],
    });

    groups.push({
        label: "导入",
        items: [
            {
                key: "paragraph-mode",
                icon: <FileType2 size={17} strokeWidth={1.8} />,
                label: "导入段落划分",
                value: paragraphModeLabel,
                onClick: () => openSection("paragraph-mode"),
            },
            {
                key: "txt-encoding",
                icon: <FileType2 size={17} strokeWidth={1.8} />,
                label: "导入 TXT 编码",
                value: encodingLabel,
                onClick: () => openSection("txt-encoding"),
            },
        ],
    });

    const renderSectionBody = (key: SectionKey) => {
        switch (key) {
            case "reading-mode":
                return (
                    <>
                        <p className="reading-settings-inline-note"><span>切换后重新打开书籍生效。</span></p>
                        <div className="reading-option-grid reading-option-grid--two">
                            {VIEW_MODE_OPTIONS.map((opt) => (
                                <button
                                    key={opt.value}
                                    type="button"
                                    className={`reading-option-card ${config.readingMode === opt.value ? "is-active" : ""}`}
                                    onClick={() => update({ readingMode: opt.value })}
                                >
                                    <span className="reading-option-card-label">{opt.label}</span>
                                    <span className="reading-option-card-desc">{opt.desc}</span>
                                </button>
                            ))}
                        </div>
                        <div className="reading-settings-card-row">
                            <span>翻页动画</span>
                            <Toggle
                                checked={config.pageFlipAnimation !== false}
                                onChange={(checked) => update({ pageFlipAnimation: checked })}
                            />
                        </div>
                        <p className="reading-settings-inline-note">
                            <span>关掉就直接切到下一页，没有翻页动效。只影响翻页模式。</span>
                        </p>
                    </>
                );

            case "chat-float":
                return (
                    <>
                        <div className="reading-settings-card-row">
                            <span>展开时自动滚动到最新消息</span>
                            <Toggle
                                checked={config.chatAutoScrollOnOpen !== false}
                                onChange={(next) => update({ chatAutoScrollOnOpen: next })}
                            />
                        </div>
                        <p className="reading-settings-inline-note">
                            <span>打开讨论窗口时自动滚到最新消息；打开后你可自由上下滑动打断，不会被拉回。</span>
                        </p>
                        <p className="reading-settings-inline-note">
                            <span>悬浮球/悬浮条被拖到屏幕外、无法交互时，点此恢复到默认位置。</span>
                        </p>
                        <button
                            type="button"
                            className="reading-reset-float-btn"
                            onClick={() => {
                                if (typeof window !== "undefined") {
                                    window.dispatchEvent(new CustomEvent("reading-chat-float-reset"));
                                }
                            }}
                        >
                            <RotateCcw size={15} strokeWidth={2} />
                            重置悬浮球位置
                        </button>
                    </>
                );

            case "pdf":
                return (
                    <>
                        <div className="reading-settings-card-row">
                            <span>预加载后续页</span>
                            <Toggle
                                checked={config.pdfPreloadEnabled !== false}
                                onChange={(next) => update({ pdfPreloadEnabled: next })}
                            />
                        </div>
                        <p className="reading-settings-inline-note">
                            <span>开启后阅读 PDF 时会提前渲染当前页之后的页面，滚动更平滑；关闭则只渲染屏幕内的页。</span>
                        </p>
                        <div className="reading-settings-inline-note">
                            <span>页面缩放率</span>
                            <span>{Math.round((config.pdfZoom ?? 1) * 100)}%</span>
                        </div>
                        <input
                            type="range"
                            className="w-full my-1"
                            min={0.5}
                            max={2}
                            step={0.05}
                            value={config.pdfZoom ?? 1}
                            onChange={(e) => update({ pdfZoom: Number(e.target.value) })}
                        />
                        <div className="reading-settings-inline-note">
                            <span>一次渲染页数（当前页前后各几页）</span>
                            <span>{config.pdfPreloadRadius ?? 3} 页</span>
                        </div>
                        <input
                            type="range"
                            className="w-full my-1"
                            min={1}
                            max={8}
                            step={1}
                            value={config.pdfPreloadRadius ?? 3}
                            onChange={(e) => update({ pdfPreloadRadius: Number(e.target.value) })}
                        />
                        <p className="reading-settings-inline-note">
                            <span>提示：一次渲染页数过少时，滑动到未渲染的页会反复渲染，造成闪烁卡顿；调大并开启预加载可缓解。缩放率调大后一页更接近一屏。</span>
                        </p>
                    </>
                );

            case "annotation-guidance":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>这段会接在提示词最后，离模型的输出最近；和预设里原有的批注条目冲突时以这里为准。
                            批注的格式要求（[批注:段落序号|原文片段]、[高亮]、[划线]）不在这里，改坏了也不会把批注格式弄坏。</span>
                        </p>
                        <div className="reading-settings-prompt">
                            <div className="reading-settings-prompt-head">
                                <span>批注提示词</span>
                                <button
                                    type="button"
                                    onClick={() => update({ annotationGuidancePrompt: DEFAULT_READING_ANNOTATION_GUIDANCE })}
                                >恢复默认</button>
                            </div>
                            <textarea
                                className="ui-input"
                                rows={9}
                                value={config.annotationGuidancePrompt}
                                onChange={(event) => update({ annotationGuidancePrompt: event.target.value })}
                            />
                        </div>
                        <ReadingPresetBar<string>
                            kind="annotationPrompt"
                            current={() => config.annotationGuidancePrompt}
                            onLoad={(text) => update({ annotationGuidancePrompt: text })}
                        />
                    </>
                );

            case "comment-guidance":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>段评（段落下面 💬 里那一串评论与回复）的要求：写什么、怎么写。
                            段评和回复的规则（[回复:#序号] 挂在对应评论下、不要输出 [批注:...] 标签）不在这里，改坏了也不会把段评挂错地方。</span>
                        </p>
                        <div className="reading-settings-prompt">
                            <div className="reading-settings-prompt-head">
                                <span>段评提示词</span>
                                <button
                                    type="button"
                                    onClick={() => update({ paragraphCommentGuidancePrompt: DEFAULT_READING_PARAGRAPH_COMMENT_GUIDANCE })}
                                >恢复默认</button>
                            </div>
                            <textarea
                                className="ui-input"
                                rows={7}
                                value={config.paragraphCommentGuidancePrompt}
                                onChange={(event) => update({ paragraphCommentGuidancePrompt: event.target.value })}
                            />
                        </div>
                        <ReadingPresetBar<string>
                            kind="paragraphCommentPrompt"
                            current={() => config.paragraphCommentGuidancePrompt}
                            onLoad={(text) => update({ paragraphCommentGuidancePrompt: text })}
                        />
                    </>
                );

            case "summary-guidance":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>「总结内容」用的提示词。正文前面会自动带上一句「以下是《书名》某某章的正文」，这里只写要求。</span>
                        </p>
                        <div className="reading-settings-prompt">
                            <div className="reading-settings-prompt-head">
                                <span>总结提示词</span>
                                <button
                                    type="button"
                                    onClick={() => update({ summaryPrompt: DEFAULT_READING_SUMMARY_PROMPT })}
                                >恢复默认</button>
                            </div>
                            <textarea
                                className="ui-input"
                                rows={5}
                                value={config.summaryPrompt}
                                onChange={(event) => update({ summaryPrompt: event.target.value })}
                            />
                        </div>
                        <ReadingPresetBar<string>
                            kind="summaryPrompt"
                            current={() => config.summaryPrompt}
                            onLoad={(text) => update({ summaryPrompt: text })}
                        />
                    </>
                );

            case "annotation-density":
                return (
                    <>
                        <div className="reading-settings-inline-note">
                            <span>批注密度</span>
                            <span className="reading-interval-row">
                                每
                                <input
                                    className="reading-interval-input"
                                    type="number"
                                    min={0}
                                    max={999}
                                    step={1}
                                    inputMode="numeric"
                                    value={config.annotationInterval}
                                    onChange={(e) => {
                                        const parsed = Math.floor(Number(e.target.value));
                                        update({
                                            annotationInterval: Number.isFinite(parsed) ? Math.min(999, Math.max(0, parsed)) : 0,
                                        });
                                    }}
                                />
                                段 1 条
                            </span>
                        </div>
                        <p className="reading-settings-inline-note">
                            <span>批注密度填 0 表示不限，由角色自己决定写多少。</span>
                        </p>
                    </>
                );

            case "annotation-translation":
                return (
                    <>
                        <div className="reading-settings-card-row">
                            <span>启用阅读双语翻译</span>
                            <Toggle
                                checked={config.bilingualTranslationEnabled === true}
                                onChange={(checked) => update({ bilingualTranslationEnabled: checked })}
                            />
                        </div>
                        <div className="reading-settings-card-row">
                            <span>折叠中文译文</span>
                            <Toggle
                                checked={config.collapseBilingualTranslation === true}
                                onChange={(checked) => update({ collapseBilingualTranslation: checked })}
                            />
                        </div>
                        <p className="reading-settings-inline-note">
                            <span>只翻译 AI 讨论消息和 AI 批注，不翻书正文。</span>
                        </p>
                        {config.bilingualTranslationEnabled === true && (
                            <div className="reading-settings-prompt">
                                <div className="reading-settings-prompt-head">
                                    <span>双语提示词</span>
                                    <button
                                        type="button"
                                        onClick={() => update({
                                            bilingualTranslationPrompt: DEFAULT_READING_INTERACTION_CONFIG.bilingualTranslationPrompt,
                                        })}
                                    >
                                        恢复默认
                                    </button>
                                </div>
                                <textarea
                                    className="ui-input"
                                    rows={7}
                                    value={config.bilingualTranslationPrompt}
                                    onChange={(event) => update({ bilingualTranslationPrompt: event.target.value })}
                                />
                            </div>
                        )}
                    </>
                );

            case "prefetch":
                return (
                    <>
                        <div className="reading-settings-card-row">
                            <span>TXT 预批注</span>
                            <Toggle
                                checked={config.autoAnnotatePrefetch === true}
                                onChange={(next) => update({ autoAnnotatePrefetch: next })}
                            />
                        </div>
                        <div className="reading-settings-card-row">
                            <span>PDF 预批注</span>
                            <Toggle
                                checked={config.autoAnnotatePrefetchPdf === true}
                                onChange={(next) => update({ autoAnnotatePrefetchPdf: next })}
                            />
                        </div>
                        {prefetchOn && (
                            <>
                                <div className="reading-settings-inline-note">
                                    <span>读到当前批的多少时预生成下一批</span>
                                    <span>{Math.round((config.annotationPrefetchThreshold ?? 2 / 3) * 100)}%</span>
                                </div>
                                <input
                                    type="range"
                                    className="w-full my-1"
                                    min={0.05}
                                    max={0.95}
                                    step={0.05}
                                    value={config.annotationPrefetchThreshold ?? 2 / 3}
                                    onChange={(e) => update({ annotationPrefetchThreshold: Number(e.target.value) })}
                                />
                                <p className="reading-settings-inline-note">
                                    <span>百分比越低，越早开始预生成下一批——设得很低（如 5%）时，刚开始读当前批，下一批批注就已经在生成/已生成，阅读不等待。默认 2/3。</span>
                                </p>
                            </>
                        )}
                        <p className="reading-settings-inline-note">
                            <span>TXT 预批注按段落分批，PDF 预批注按页分批，批次大小与自动批注一致（可在批注对话框里调整）。利用读上一批批注的时间生成下一批，不会重复批注。</span>
                        </p>
                    </>
                );

            case "retry":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>生成失败时静默重试的次数，全部失败后才提示错误。</span>
                        </p>
                        <div className="reading-retry-row">
                            <button
                                type="button"
                                className="reading-retry-btn"
                                onClick={() => setRetry(-1)}
                                disabled={config.annotationRetryCount <= RETRY_MIN}
                                aria-label="减少重试次数"
                            >
                                <Minus size={15} strokeWidth={2} />
                            </button>
                            <span className="reading-retry-value">
                                {config.annotationRetryCount}
                                <em>次</em>
                            </span>
                            <button
                                type="button"
                                className="reading-retry-btn"
                                onClick={() => setRetry(1)}
                                disabled={config.annotationRetryCount >= RETRY_MAX}
                                aria-label="增加重试次数"
                            >
                                <Plus size={15} strokeWidth={2} />
                            </button>
                        </div>
                    </>
                );

            case "paragraph-mode":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>导入 TXT 小说时如何划分段落。选错可在导入后重新导入生效。</span>
                        </p>
                        <div className="reading-option-grid">
                            {PARAGRAPH_MODE_OPTIONS.map((opt) => (
                                <button
                                    key={opt.value}
                                    type="button"
                                    className={`reading-option-card ${config.paragraphMode === opt.value ? "is-active" : ""}`}
                                    onClick={() => update({ paragraphMode: opt.value })}
                                >
                                    <span className="reading-option-card-label">{opt.label}</span>
                                    <span className="reading-option-card-desc">{opt.desc}</span>
                                </button>
                            ))}
                        </div>
                    </>
                );

            case "txt-encoding":
                return (
                    <>
                        <p className="reading-settings-inline-note">
                            <span>导入 TXT 小说时按哪种编码解析。自动识别一般够用；个别 TXT 自动识别出错导致乱码时，可手动指定其真实编码后重新导入。</span>
                        </p>
                        <div className="reading-option-grid">
                            {TXT_ENCODING_OPTIONS.map((opt) => (
                                <button
                                    key={opt.value}
                                    type="button"
                                    className={`reading-option-card ${config.txtEncoding === opt.value ? "is-active" : ""}`}
                                    onClick={() => update({ txtEncoding: opt.value })}
                                >
                                    <span className="reading-option-card-label">{opt.label}</span>
                                    <span className="reading-option-card-desc">{opt.desc}</span>
                                </button>
                            ))}
                        </div>
                    </>
                );
        }
    };

    return (
        <div className="reading-app-surface reading-settings-page" data-no-nav="true">
            <header className="reading-settings-page-header">
                <button
                    type="button"
                    className="page-back-btn reading-settings-page-back"
                    onClick={handleBack}
                    aria-label={section ? "返回上一级" : "返回"}
                >
                    <ChevronLeft size={20} strokeWidth={2} />
                </button>
                <span className="reading-settings-page-title">
                    {section ? SECTION_TITLES[section] : "阅读设置"}
                </span>
                <span className="reading-settings-page-spacer" aria-hidden="true" />
            </header>

            <div className="reading-settings-page-body">
                {section === null ? (
                    <div className="reading-settings-page-groups">
                        {groups.map((group) => (
                            <section key={group.label} className="reading-settings-page-group">
                                <div className="reading-settings-page-group-label">{group.label}</div>
                                <div className="reading-settings-page-card">
                                    {group.items.map((item) => (
                                        <button
                                            key={item.key}
                                            type="button"
                                            className="reading-settings-page-row"
                                            onClick={item.onClick}
                                            disabled={item.disabled}
                                        >
                                            <span className="reading-settings-page-row-icon">{item.icon}</span>
                                            <span className="reading-settings-page-row-label">{item.label}</span>
                                            {item.value && (
                                                <span className="reading-settings-page-row-value">{item.value}</span>
                                            )}
                                            <ChevronRight size={16} strokeWidth={1.9} className="reading-settings-page-row-chevron" aria-hidden="true" />
                                        </button>
                                    ))}
                                </div>
                            </section>
                        ))}
                    </div>
                ) : (
                    <div className="reading-settings-page-panel">
                        {renderSectionBody(section)}
                    </div>
                )}
            </div>
        </div>
    );
}
