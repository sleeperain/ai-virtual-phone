"use client";

import { Component, useState, useEffect, useCallback, useRef, type CSSProperties, type ReactNode } from "react";
import { pinyin } from "pinyin-pro";
import { Trash2, Zap, Clock, Users, Archive, AlertCircle, Search, Brain, FileText, MoreHorizontal, Plus, Feather, Edit3, X, Check, ChevronLeft, ChevronRight, ChevronDown, Filter, SlidersHorizontal, Sparkles, RotateCcw, RotateCw, History, ArrowLeft, ArrowRight, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/modal";
import { MemoryTimeline } from "./memory-timeline";
import { MemorySearchBar } from "./memory-search-bar";
// 覆盖式核心记忆（当前生效档案）面板：嵌在「核心记忆」页签内，不新增独立入口
import { CoreProfilePanel, type CoreProfileActions } from "./core-profile-panel";
import { Toggle } from "@/components/ui/form";
import { loadCharacters } from "@/lib/character-storage";
import { detectImageRegionTone } from "@/lib/bg-tone";
import type { Character } from "@/lib/character-types";
import type { MemoryEntry, MemoryConfig } from "@/lib/memory-types";
import {
    DEFAULT_CORE_MEMORY_PROMPT,
    DEFAULT_SUMMARIZATION_PROMPT,
    SHORT_TERM_BUDGET_APP_KEYS,
} from "@/lib/memory-types";
import { CONTENT_APP_LABELS, type ContentAppId } from "@/lib/settings-types";
import {
    loadMemoryConfig,
    saveMemoryConfig,
    loadMemoryEntriesByType,
    saveMemoryEntry,
    deleteMemoryEntry,
    deleteCharacterMemoriesByType,
    getAllCharacterIdsWithMemories,
    getMemoryCountByType,
    getLastSummarizedTimestamp,
    getLastCoreSummarizedTimestamp,
    getLastOpenedMemoryChar,
    setLastOpenedMemoryChar,
} from "@/lib/memory-storage";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { loadNativeTimeline, filterTimelineByAllowedSources, type NativeTimelineEntry } from "@/lib/short-term-assembler";
import {
    runSummarizationPipeline,
    extractMemoryStructuredMeta,
    extractDateFromRawText,
    stripMemoryStructuredSections,
    cleanAndSplitManualMemoryText,
    isLegacyUnorganizedMemory,
    cleanLegacyMemoryEntry,
    runBatchCleanLegacyMemories,
    resplitMergedMemory,
    isLegacyResplitFragment,
    trashAllLegacyResplitFragments,
    type CleanedManualMemoryDraft,
} from "@/lib/memory-summarizer";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import {
    resummarizeCoreMemory,
    resolveCoreMemorySource,
    runCoreMemoryPipeline,
} from "@/lib/core-memory-builder";
import {
    DEFAULT_CORE_VERSION_HISTORY_LIMIT,
    addCoreEntryManually,
    commitCoreProfile,
    isCoreCategory,
    loadCoreProfile,
    type CoreCategory,
} from "@/lib/core-memory-profile";
import { resolveAuxiliaryApiConfig, resolveUserIdentity } from "@/lib/settings-storage";
import {
    generateEmbedding,
    generateEmbeddingsBatch,
    resolveEmbeddingModel,
    searchMemories,
    getLastObservedEmbeddingDim,
} from "@/lib/memory-embedding";
import { BINDING_ACCENTS } from "@/lib/ui-accent-colors";
import {
    REVISION_META_KEYS,
    clipSupersededSpans,
    getRevisionWeight,
    isEntrySuperseded,
    readSupersededSpans,
    sliceSupersededText,
} from "@/lib/memory-revision";
import {
    resolveMemoryProvenance,
} from "@/lib/memory-provenance";
import {
    TRASH_RETENTION_DAYS,
    buildTrashBucket,
    isEntryTrashed,
    permanentlyDeleteTrashed,
    purgeExpiredTrashed,
    readEditSnapshot,
    readTrashActor,
    readTrashReason,
    readTrashRemainingDays,
    readTrashedAt,
    restoreTrashedEntry,
    revertCharacterEdit,
    trashMemoryEntry,
} from "@/lib/memory-trash";
type MemoryView = "list" | "detail" | "settings";
type MemoryTab = "short" | "shared" | "long" | "core" | "trash";
type MemoryBudgetKey = "shortTermTokenBudget" | "coreMemoryTokenBudget" | "longTermTokenBudget";

const MEMORY_TOKEN_BUDGET_MAX = 100000;
const MEMORY_TOKEN_BUDGET_MIN: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 1000,
    coreMemoryTokenBudget: 100,
    longTermTokenBudget: 200,
};
const MEMORY_TOKEN_BUDGET_STEP: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 5000,
    coreMemoryTokenBudget: 1000,
    longTermTokenBudget: 1000,
};
const MANUAL_MEMORY_CONTENT_LIMIT = 3000;
// 详情页时间线最多解析渲染的条数：全量历史可能有几万条，
// 一次性解析+渲染会把 iOS Safari 的单页内存顶爆（灰屏杀页）
const MEMORY_TIMELINE_ENTRY_CAP = 2000;

// 核心/长期记忆列表的一屏条数：每张卡片都要解析正文结构 + 渲染 Markdown，
// 几千条一次性进 DOM 会长时间卡住，所以先渲染一屏，点「显示更多」再接着渲
const MEMORY_ENTRY_PAGE_SIZE = 30;

/** 详情页兜底：时间线渲染抛错时显示提示，而不是整页白屏 */
class MemoryDetailBoundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        if (this.state.failed) {
            return <p className="text-center ts-14 mt-10 text-secondary">这一页加载出错了，返回上一页再试一次。</p>;
        }
        return this.props.children;
    }
}

type SummarizeRange = "auto" | "all" | number;

const SUMMARIZE_RANGE_OPTIONS: Array<{ value: SummarizeRange; label: string; desc?: string }> = [
    { value: "auto", label: "接着上次总结", desc: "默认方式，从上次进度继续" },
    { value: 1, label: "最近 1 天" },
    { value: 3, label: "最近 3 天" },
    { value: 7, label: "最近 7 天" },
    { value: 14, label: "最近 14 天" },
    { value: 30, label: "最近 30 天" },
    { value: "all", label: "全部历史" },
];

type MemorySourceKey = keyof NonNullable<MemoryConfig["shortTermAllowedSources"]>;

/** 记忆来源开关：同时作用于短期上下文与长期总结 */
const MEMORY_SOURCE_OPTIONS: Array<{ key: MemorySourceKey; label: string }> = [
    { key: "chat", label: "私聊上下文" },
    { key: "group_chat", label: "群聊上下文" },
    { key: "moments", label: "朋友圈" },
    { key: "checkphone", label: "查手机" },
    { key: "diary", label: "手记便签" },
    { key: "xiaohongshu", label: "小红书" },
    { key: "interview_magazine", label: "在场访谈" },
    { key: "cocreate", label: "共创" },
    { key: "game", label: "内置小游戏" },
    { key: "story", label: "剧情小剧场" },
    { key: "vn", label: "漫卷" },
    { key: "adventure", label: "地图冒险" },
    { key: "custom_app", label: "自定义应用" },
];

/** 分应用截断量的行标题：能用应用自己的名字就用，装不进 ContentAppId 的另给一个。 */
const SHORT_TERM_BUDGET_EXTRA_LABELS: Record<string, string> = {
    custom_app: "自定义应用",
};

function shortTermBudgetAppLabel(key: string): string {
    return CONTENT_APP_LABELS[key as ContentAppId] ?? SHORT_TERM_BUDGET_EXTRA_LABELS[key] ?? key;
}

type MemoryEditorDraftItem = {
    content: string;
    eventDate: string;
    importance: number; // 1-10
    keywordsText: string;
};

type MemoryEditorState = {
    type: MemoryEntry["type"];
    entry?: MemoryEntry;
    content: string;
    eventDate: string;
    dateTouched?: boolean;
    importance: number; // 1-10
    keywordsText: string;
    cleanedDrafts?: MemoryEditorDraftItem[];
};

function getLocalTodayKey(): string {
    const now = new Date();
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function formatIsoTimestamp(isoStr: string): string {
    const d = new Date(isoStr);
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    return !isNaN(d.getTime())
        ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
        : isoStr.slice(0, 16);
}

/** 事件日期与入库日期分开成两行显示，顺序固定：事件日期在上，入库在下。 */
function formatEntryDateLines(entry: MemoryEntry): string[] {
    const eventDate = typeof entry.metadata?.eventDate === "string" ? entry.metadata.eventDate.trim() : "";
    const createdDate = formatIsoTimestamp(entry.createdAt);
    if (eventDate) {
        return [`事件日期: ${eventDate}`, `入库: ${createdDate}`];
    }
    return [`入库: ${createdDate}`];
}

/* ── 长期记忆：按事件发生的「年份 / 月份」筛选 ── */

/** 中文月份名（一月 / 五月 / 十二月…） */
const CHINESE_MONTH_NAMES = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"] as const;

/** 一条记忆的事件年月。以事件发生日期为准（metadata.eventDate），没写才退回入库时间。 */
function resolveEntryYearMonth(entry: MemoryEntry): { year: string; month: number } | null {
    const rawEventDate = typeof entry.metadata?.eventDate === "string" ? entry.metadata.eventDate.trim() : "";
    const candidates = [rawEventDate, entry.createdAt].filter(Boolean);
    for (const candidate of candidates) {
        const matched = candidate.match(/^(\d{4})[-/.](\d{1,2})/);
        if (matched) {
            const month = Number(matched[2]);
            if (month >= 1 && month <= 12) return { year: matched[1], month };
        }
        const parsed = new Date(candidate);
        if (!Number.isNaN(parsed.getTime())) {
            return { year: String(parsed.getFullYear()), month: parsed.getMonth() + 1 };
        }
    }
    return null;
}

/** 1 → "一月" */
function formatMonthLabel(month: number): string {
    return CHINESE_MONTH_NAMES[month - 1] ?? `${month} 月`;
}

const memorySettingsIconStyle = (color: string): CSSProperties => ({
    "--icon-color": color,
} as CSSProperties);

function MemorySettingsIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
    return (
        <span className="card-icon" style={memorySettingsIconStyle(color)}>
            <Icon size={22} strokeWidth={1.75} />
        </span>
    );
}

function MemorySettingsSliderItem({
    icon,
    color,
    label,
    desc,
    value,
    min,
    max,
    step,
    onChange,
}: {
    icon: LucideIcon;
    color: string;
    label: string;
    desc: string;
    value: number;
    min: number;
    max: number;
    step: number;
    onChange: (value: number) => void;
}) {
    return (
        <div className="menu-item memory-slider-item">
            <div className="memory-slider-header">
                <MemorySettingsIcon icon={icon} color={color} />
                <div className="menu-label-group">
                    <span className="menu-label">{label}</span>
                    <span className="menu-desc">{desc}</span>
                </div>
                <span className="ui-slider-value memory-slider-current">{value}</span>
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={e => onChange(Number(e.target.value))}
                className="ui-slider memory-settings-slider"
                aria-label={label}
            />
        </div>
    );
}

/** 分应用截断量的一行：没单独配过时显示「默认 N」，拖一下滑块就变成单独配。 */
function MemoryAppBudgetRow({
    label,
    override,
    fallback,
    min,
    max,
    step,
    onChange,
    onReset,
}: {
    label: string;
    override?: number;
    fallback: number;
    min: number;
    max: number;
    step: number;
    onChange: (value: number) => void;
    onReset: () => void;
}) {
    const isCustom = typeof override === "number";
    return (
        <div className="memory-app-budget-row" data-custom={isCustom ? "" : undefined}>
            <div className="memory-app-budget-head">
                <span className="memory-app-budget-name">{label}</span>
                {isCustom ? (
                    <button type="button" className="memory-app-budget-reset" onClick={onReset}>跟随默认</button>
                ) : null}
                <span className="memory-app-budget-value">{isCustom ? override : `默认 ${fallback}`}</span>
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={isCustom ? override : fallback}
                onChange={e => onChange(Number(e.target.value))}
                className="ui-slider memory-app-budget-slider"
                aria-label={`${label}短期记忆截断量`}
            />
        </div>
    );
}

/* ── 选人弹窗：人名的拼音（排序 + 右侧小字） ──
   同一个名字会反复算（每次渲染都要排序），所以加一层缓存。 */

const charPinyinCache = new Map<string, string>();

/** 名字 → 无声调拼音（每个音节首字母大写，如「王小萌」→「Wang Xiao Meng」）。
 *  非汉字（英文名等）原样返回；空名字返回空串。 */
function charNamePinyin(name: string): string {
    const raw = (name ?? "").trim();
    if (!raw) return "";
    const cached = charPinyinCache.get(raw);
    if (cached !== undefined) return cached;
    let result = raw;
    try {
        const syllables = pinyin(raw, { toneType: "none", type: "array" }) as string[];
        const joined = syllables
            .map(s => {
                const word = (s ?? "").trim();
                return word ? word.charAt(0).toUpperCase() + word.slice(1) : "";
            })
            .filter(Boolean)
            .join(" ");
        result = joined || raw;
    } catch {
        result = raw;
    }
    charPinyinCache.set(raw, result);
    return result;
}

function relativeTime(isoStr: string): string {
    const diff = Date.now() - new Date(isoStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins}分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}小时前`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}天前`;
    const weeks = Math.floor(days / 7);
    if (weeks < 4) return `${weeks}周前`;
    return `${Math.floor(days / 30)}个月前`;
}

type CharacterMemoryInfo = {
    character: Character;
    longTermCount: number;
    coreCount: number;
    shortTermCount: number;
};

type Props = {
    view: MemoryView;
    selectedCharId?: string;
    onSelectChar: (charId: string) => void;
    onNotice?: (msg: string) => void;
    /** 记忆库首页左上角那颗「← Back」（首页头部由页面自己排，不走 PageShell 顶栏） */
    onBack?: () => void;
    /** 记忆库首页右上角的竖排日期，点开进「记忆设置」 */
    onOpenSettings?: () => void;
};

export function MemoryBankPage({ view, selectedCharId, onSelectChar, onNotice, onBack, onOpenSettings }: Props) {
    const [config, setConfig] = useState<MemoryConfig>(loadMemoryConfig);
    const [characters, setCharacters] = useState<CharacterMemoryInfo[]>([]);
    const [activeTab, setActiveTab] = useState<MemoryTab>("short");
    const [coreEntries, setCoreEntries] = useState<MemoryEntry[]>([]);
    const [longTermEntries, setLongTermEntries] = useState<MemoryEntry[]>([]);
    const [shortTermEvents, setShortTermEvents] = useState<NativeTimelineEntry[]>([]);
    const [sharedEvents, setSharedEvents] = useState<NativeTimelineEntry[]>([]);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [summarizing, setSummarizing] = useState(false);
    const [rebuildingCore, setRebuildingCore] = useState(false);
    const [editingPrompt, setEditingPrompt] = useState<string | null>(null);
    const [editingCorePrompt, setEditingCorePrompt] = useState<string | null>(null);
    // 最近删除页里「彻底删除」与「清空回收站」的二次确认（这里删掉就真的没了）
    const [confirmPurgeEntry, setConfirmPurgeEntry] = useState<MemoryEntry | null>(null);
    const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
    /** 批量删除的二次确认：只移入回收站，不真删 */
    const [confirmClearAll, setConfirmClearAll] = useState<null | "core" | "long_term">(null);
    const [pickedCharId, setPickedCharId] = useState<string | null>(null);
    /** 当前选中项是不是用户这次自己选的：true → 显示「本期嘉宾」，
     *  false（沿用上次打开自动预选的）→ 显示「上期嘉宾」 */
    const [pickedByUser, setPickedByUser] = useState(false);
    /** 选人弹窗：是否打开、弹窗里搜索框的词、弹窗里「待确认」的选中项
     *  （点 OK 才写回 pickedCharId，点 < BACK 直接丢掉） */
    const [charModalOpen, setCharModalOpen] = useState(false);
    const [charPickerQuery, setCharPickerQuery] = useState("");
    const [charPickerDraft, setCharPickerDraft] = useState<string | null>(null);
    const charFieldInputRef = useRef<HTMLInputElement | null>(null);
    /** 封面左下角那行「上期嘉宾：xxx」的配色：按封面图该区域的明暗自动选深浅字 */
    const [guestTone, setGuestTone] = useState<"light" | "dark" | null>(null);
    const [entryMenuId, setEntryMenuId] = useState<string | null>(null);
    const [memoryEditor, setMemoryEditor] = useState<MemoryEditorState | null>(null);
    const [savingMemory, setSavingMemory] = useState(false);
    const [embeddingAll, setEmbeddingAll] = useState(false);
    /** 正在「重新总结」的条目 id */
    const [resplittingEntryId, setResplittingEntryId] = useState<string | null>(null);
    /** 「重新总结」弹窗：先写修正思路，再带着它让模型重新总结 */
    const [resummarizeDialog, setResummarizeDialog] = useState<{ entry: MemoryEntry; instruction: string; isCore?: boolean } | null>(null);
    /** 核心记忆展开时的原文溯源结果（依据的长期记忆 + 原始记录），异步加载 */
    const [coreProvenance, setCoreProvenance] = useState<{
        longTermEntries: MemoryEntry[];
        rawEntries: Array<{ id: string; timestamp: string; sourceApp: string; content: string }>;
        earliest: string;
        latest: string;
        totalLongTerm: number;
    } | null>(null);
    const [coreProvenanceLoading, setCoreProvenanceLoading] = useState(false);
    /** 一键将旧版遗留的拆分碎片移入回收站 */
    const [cleaningFragments, setCleaningFragments] = useState(false);
    const [cleaningManualText, setCleaningManualText] = useState(false);
    const [cleaningAllLegacy, setCleaningAllLegacy] = useState(false);
    const [cleanLegacyProgress, setCleanLegacyProgress] = useState("");
    const [cleaningLegacyEntryId, setCleaningLegacyEntryId] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState("");
    const [searchingVectors, setSearchingVectors] = useState(false);
    const [searchScoreMap, setSearchScoreMap] = useState<Record<string, number> | null>(null);
    const [summarizeRangeOpen, setSummarizeRangeOpen] = useState(false);
    const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
    const [appBudgetOpen, setAppBudgetOpen] = useState(false);
    /** 核心/长期记忆列表已渲染的条数（分页：点「显示更多」再加一屏） */
    const [entryPageLimit, setEntryPageLimit] = useState(MEMORY_ENTRY_PAGE_SIZE);
    /** 长期记忆的分组筛选：年份 / 月份都为 null 时等于「全部」 */
    const [longTermYearFilter, setLongTermYearFilter] = useState<string | null>(null);
    const [longTermMonthFilter, setLongTermMonthFilter] = useState<number | null>(null);
    /** 「分组」菜单（搜索框下方那一行）是否展开 */
    const [groupMenuOpen, setGroupMenuOpen] = useState(false);
    /** 分组菜单容器（判断点外面收起） */
    const groupMenuRef = useRef<HTMLDivElement | null>(null);
    /** 底部 tab 栏右侧「+」操作菜单是否展开 */
    const [tabActionMenuOpen, setTabActionMenuOpen] = useState(false);
    const tabActionMenuRef = useRef<HTMLDivElement | null>(null);
    /** 核心记忆面板的操作（更新 / 完整重建 / 新增认知 / 历史版本）：面板注入，底部羽毛菜单调用 */
    const coreProfileActionsRef = useRef<CoreProfileActions | null>(null);

    /** 跳转后高亮闪烁的目标条目 id（例如从被接替的条目跳到新版本） */
    const [flashTargetId, setFlashTargetId] = useState<string | null>(null);

    /** 首页角色统计很重（逐角色全量读记忆 + 组装时间线）：详情页里的增删改只标脏，回到首页再算一次 */
    const charListDirtyRef = useRef(false);
    const charListLoadedRef = useRef(false);
    const markCharListDirty = useCallback(() => {
        charListDirtyRef.current = true;
    }, []);

    const disabledSourceCount = MEMORY_SOURCE_OPTIONS
        .filter(source => (config.shortTermAllowedSources ?? {})[source.key] === false).length;

    const appBudgetOverrides = config.shortTermTokenBudgetByApp ?? {};
    const customAppBudgetCount = SHORT_TERM_BUDGET_APP_KEYS
        .filter(key => typeof appBudgetOverrides[key] === "number").length;

    // Resolve selected character object from ID
    const selectedChar = selectedCharId
        ? loadCharacters().find(c => c.id === selectedCharId) ?? null
        : null;

    const loadCharacterList = useCallback(async (isCancelled?: () => boolean) => {
        const allChars = loadCharacters();

        let charIdsWithMem: string[] = [];
        try { charIdsWithMem = await getAllCharacterIdsWithMemories(); } catch { /* DB may fail */ }

        const infos: CharacterMemoryInfo[] = [];
        const seen = new Set<string>();

        // Characters with memories first
        for (const id of charIdsWithMem) {
            const char = allChars.find(c => c.id === id);
            if (!char) continue;
            seen.add(id);
            let ltCount = 0;
            let coreCount = 0;
            try {
                [ltCount, coreCount] = await Promise.all([
                    getMemoryCountByType(id, "long_term"),
                    getMemoryCountByType(id, "core"),
                ]);
            } catch { /* ignore */ }
            infos.push({ character: char, longTermCount: ltCount, coreCount, shortTermCount: 0 });
        }

        // Remaining characters
        for (const char of allChars) {
            if (seen.has(char.id)) continue;
            infos.push({ character: char, longTermCount: 0, coreCount: 0, shortTermCount: 0 });
        }

        if (isCancelled?.()) return;
        setCharacters(infos);

        // 短期计数逐个异步补齐：loadNativeTimeline 是全量组装，重数据账号
        // 在循环里同步跑完会长时间卡死主线程、瞬时吃掉大量内存
        for (const info of infos) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (isCancelled?.()) return;
            let stCount = 0;
            try { stCount = loadNativeTimeline(info.character.id).length; } catch { /* ignore */ }
            if (isCancelled?.()) return;
            setCharacters(prev => prev.map(item =>
                item.character.id === info.character.id ? { ...item, shortTermCount: stCount } : item));
        }
    }, []);

    // 角色统计（每个角色一次全量读记忆 + 一次时间线组装）只在真的要显示首页时才算：
    // 首次进入首页算一次；详情页里的增删改只标脏（markCharListDirty），回到首页再补算一次。
    useEffect(() => {
        if (view !== "list") return;
        if (charListLoadedRef.current && !charListDirtyRef.current) return;
        charListLoadedRef.current = true;
        charListDirtyRef.current = false;
        let cancelled = false;
        void loadCharacterList(() => cancelled);
        return () => { cancelled = true; };
    }, [view, loadCharacterList]);

    // Load detail data when entering detail view
    const loadDetailData = useCallback(async (charId: string) => {
        setLoading(true);
        try {
            await hydrateChatStorage();
            const [rawCore, rawLt] = await Promise.all([
                loadMemoryEntriesByType(charId, "core"),
                loadMemoryEntriesByType(charId, "long_term"),
            ]);
            // 自动清理在「最近删除」中已满 60 天（TRASH_RETENTION_DAYS）的过期条目；正常记忆一条都不碰
            const purged = await purgeExpiredTrashed([...rawCore, ...rawLt]);
            const purgedSet = purged.ids.length > 0 ? new Set(purged.ids) : null;
            const core = purgedSet ? rawCore.filter(e => !purgedSet.has(e.id)) : rawCore;
            const lt = purgedSet ? rawLt.filter(e => !purgedSet.has(e.id)) : rawLt;
            setCoreEntries(core);
            setLongTermEntries(lt);
        } catch {
            setCoreEntries([]);
            setLongTermEntries([]);
        }
        // Native timeline is sync (localStorage) — no await needed.
        // 只取最近一段（全量可能几万条），防止解析+渲染把 iOS Safari 内存顶爆
        const timeline = loadNativeTimeline(charId).slice(-MEMORY_TIMELINE_ENTRY_CAP);
        setShortTermEvents(timeline.filter(e =>
            !(e.sourceApp === "moments" && e.postAuthorType === "user")
            && !(e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue")
        ));
        setSharedEvents(timeline.filter(e =>
            (e.sourceApp === "moments" && e.postAuthorType === "user") ||
            (e.sourceApp === "chat" && e.sourceDetail === "group") ||
            (e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue")
        ));
        setLoading(false);
    }, []);

    /**
     * 记忆列表的本地增量更新：只替换/移除补丁里点名的条目，不重读整库。
     *
     * 删除 / 恢复 / 保存一条记忆时用它代替 loadDetailData——那些操作以前都要
     * 「整库重读两份 + 整表替换 state + 时间线重算一遍」，条目一多，删一条就要等一次
     * 全量刷新，连删几条就得连等几次。
     */
    const applyMemoryPatch = useCallback((patch: { upsert?: MemoryEntry[]; removeIds?: string[] }) => {
        const upsert = patch.upsert ?? [];
        const removeIds = new Set(patch.removeIds ?? []);
        if (upsert.length === 0 && removeIds.size === 0) return;
        const patchList = (prev: MemoryEntry[], type: MemoryEntry["type"]): MemoryEntry[] => {
            const incoming = upsert.filter(item => item.type === type);
            if (incoming.length === 0 && removeIds.size === 0) return prev;
            const incomingById = new Map(incoming.map(item => [item.id, item] as const));
            const existingIds = new Set(prev.map(item => item.id));
            let changed = false;
            const next: MemoryEntry[] = [];
            for (const item of prev) {
                if (removeIds.has(item.id)) { changed = true; continue; }
                const hit = incomingById.get(item.id);
                if (hit) { next.push(hit); changed = true; } else { next.push(item); }
            }
            for (const item of incoming) {
                if (!existingIds.has(item.id)) { next.push(item); changed = true; }
            }
            return changed ? next : prev;
        };
        setCoreEntries(prev => patchList(prev, "core"));
        setLongTermEntries(prev => patchList(prev, "long_term"));
    }, []);

    // 核心记忆更新/重建完成后（可能是在别的页签跑完的）：刷新当前角色的详情数据与首页统计。
    // 核心记忆面板切走页签会卸载，靠这个事件把结果补回界面，不然回来还是一片“没变化”。
    useEffect(() => {
        const onCoreUpdated = (ev: Event) => {
            const detail = (ev as CustomEvent).detail as { characterId?: string } | undefined;
            if (!selectedCharId) return;
            if (detail?.characterId && detail.characterId !== selectedCharId) return;
            void loadDetailData(selectedCharId);
            loadCharacterList();
        };
        window.addEventListener("core-memory-updated", onCoreUpdated);
        return () => window.removeEventListener("core-memory-updated", onCoreUpdated);
    }, [selectedCharId, loadDetailData, loadCharacterList]);

    // 换标签页 / 换角色 / 换搜索条件 / 换分组时，列表退回第一屏
    useEffect(() => {
        setEntryPageLimit(MEMORY_ENTRY_PAGE_SIZE);
    }, [activeTab, selectedCharId, searchQuery, searchScoreMap, longTermYearFilter, longTermMonthFilter]);

    // 换标签页 / 换角色 / 离开详情页时，分组筛选与菜单都回到初始状态
    useEffect(() => {
        setLongTermYearFilter(null);
        setLongTermMonthFilter(null);
        setGroupMenuOpen(false);
    }, [activeTab, selectedCharId, view]);

    // 分组菜单：点别处收起（与角色下拉同一套 pointerdown 捕获写法）
    useEffect(() => {
        if (!groupMenuOpen) return;
        const handlePointerDown = (event: Event) => {
            const node = groupMenuRef.current;
            const target = event.target;
            if (node && target instanceof Node && node.contains(target)) return;
            setGroupMenuOpen(false);
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [groupMenuOpen]);

    // 「+」操作菜单：点别处收起；换标签页 / 换角色时也收起
    useEffect(() => {
        if (!tabActionMenuOpen) return;
        const handlePointerDown = (event: Event) => {
            const node = tabActionMenuRef.current;
            const target = event.target;
            if (node && target instanceof Node && node.contains(target)) return;
            setTabActionMenuOpen(false);
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [tabActionMenuOpen]);

    useEffect(() => {
        setTabActionMenuOpen(false);
    }, [activeTab, selectedCharId, view]);

    // Reload detail data when view changes to detail
    useEffect(() => {
        if (view === "detail" && selectedCharId) {
            // 不管从哪个入口进的详情，都记下「上次打开的是谁」
            setLastOpenedMemoryChar(selectedCharId);
            setActiveTab("short");
            setExpandedId(null);
            setSearchQuery("");
            setSearchScoreMap(null);
            loadDetailData(selectedCharId);
        }
    }, [view, selectedCharId, loadDetailData]);

    // Reset editing prompt when leaving settings
    useEffect(() => {
        if (view !== "settings") {
            setEditingPrompt(null);
            setEditingCorePrompt(null);
        }
    }, [view]);

    // 核心记忆展开时按需追溯「这条结论是从哪些长期记忆与原始记录里提炼出来的」
    useEffect(() => {
        let cancelled = false;
        setCoreProvenance(null);
        if (!selectedCharId || !expandedId) return;
        const target = coreEntries.find(e => e.id === expandedId);
        if (!target) return;
        setCoreProvenanceLoading(true);
        void (async () => {
            try {
                const res = await resolveCoreMemorySource(selectedCharId, target);
                if (!cancelled) setCoreProvenance(res);
            } catch {
                if (!cancelled) setCoreProvenance(null);
            } finally {
                if (!cancelled) setCoreProvenanceLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [selectedCharId, expandedId, coreEntries]);

    // 选人弹窗：打开时把当前选中项带进去当「待确认项」；
    // 关掉时清空检索词（下次进来永远是干净的搜索框）。
    // 故意不自动聚焦：一弹键盘就顶掉半屏，名单根本看不见，想搜再去点搜索框。
    useEffect(() => {
        if (charModalOpen) {
            setCharPickerQuery("");
            setCharPickerDraft(pickedCharId);
            return;
        }
        setCharPickerQuery("");
    }, [charModalOpen, pickedCharId]);

    const openCharModal = () => setCharModalOpen(true);

    /** 弹窗里的「< BACK」：不改变当前选中项，直接退出 */
    const cancelCharModal = () => setCharModalOpen(false);

    /** 弹窗里的「OK」：把待确认项写回去，再退出 */
    const confirmCharModal = () => {
        if (charPickerDraft) {
            setPickedCharId(charPickerDraft);
            // 用户自己点选确定的 → 这行改口叫「本期嘉宾」
            setPickedByUser(true);
        }
        setCharModalOpen(false);
    };

    const handleSelectChar = (char: Character) => {
        // 记下「上次打开的是谁」，首页下次进来自动预选它
        setLastOpenedMemoryChar(char.id);
        onSelectChar(char.id);
    };

    // 记忆库首页：进来时自动预选「上次打开」的那个人（那个角色还在的话）
    useEffect(() => {
        if (view !== "list") return;
        if (characters.length === 0) return;
        setPickedCharId(prev => {
            if (prev) return prev;
            const last = getLastOpenedMemoryChar();
            if (!last) return prev;
            return characters.some(item => item.character.id === last) ? last : prev;
        });
        // 自动预选的不算用户手选，那一行仍叫「上期嘉宾」
        setPickedByUser(false);
    }, [view, characters]);

    // 封面左下角那行文字（上期嘉宾：xxx）按封面图对应区域的明暗自动选深浅色。
    // 区域取图片下方的横带（文字就压在那一带）；采不到（无头像 / 跨域污染）就保持默认浅灰。
    // characters 会随短期计数异步补齐反复变化，这里按「封面地址没变就别重采」挡住闪动。
    const guestToneCoverRef = useRef<string>("");
    useEffect(() => {
        let cancelled = false;
        const coverSrc = pickedCharId
            ? (characters.find(item => item.character.id === pickedCharId)?.character.avatar || "")
            : (resolveUserIdentity()?.avatarUrl || "");
        if (guestToneCoverRef.current === coverSrc) return;
        guestToneCoverRef.current = coverSrc;
        setGuestTone(null);
        if (!coverSrc) return;
        void detectImageRegionTone(coverSrc, { x0: 0, y0: 0.7, x1: 0.9, y1: 1 })
            .then(tone => { if (!cancelled) setGuestTone(tone); })
            .catch(() => { /* 保持默认色 */ });
        return () => { cancelled = true; };
    }, [pickedCharId, characters]);

    /**
     * 批量把某一类记忆全部移进「最近删除」。
     * 这里不做真正的删除——怕误删的人点错一次不该丢档，真删只留给回收站里的「彻底删除」。
     */
    const handleClearEntries = async (type: "core" | "long_term") => {
        if (!selectedCharId) return;
        const targets = (type === "core" ? coreEntries : longTermEntries).filter(e => !isEntryTrashed(e));
        try {
            const trashedEntries: MemoryEntry[] = [];
            for (const entry of targets) {
                trashedEntries.push(await trashMemoryEntry(entry, { by: "user" }));
            }
            applyMemoryPatch({ upsert: trashedEntries });
            markCharListDirty();
            showNotice(`已将 ${targets.length} 条${type === "core" ? "核心" : "长期"}记忆移入「最近删除」，可随时恢复`);
        } catch (err) {
            showNotice("批量删除失败: " + String(err));
        }
    };

    // ── 最近删除（回收站）──
    /**
     * 删除一条记忆 = 移进「最近删除」。正文完整保留、立刻停止注入，随时可恢复。
     * 真正的彻底删除只在回收站页面里做，所以主列表不需要「弃用」这第二个按钮。
     */
    const handleTrashEntry = async (entry: MemoryEntry) => {
        if (!selectedCharId) return;
        setEntryMenuId(null);
        try {
            const trashed = await trashMemoryEntry(entry, { by: "user" });
            // 只把这一条换成「已删除」的样子：主列表会自动把它藏起来、回收站页接着显示它。
            // 不再整库重读——连删几条时每次都是即时的
            applyMemoryPatch({ upsert: [trashed] });
            markCharListDirty();
            showNotice(`已移入「最近删除」，${TRASH_RETENTION_DAYS} 天内可恢复`);
        } catch (err) {
            showNotice("删除失败: " + String(err));
        }
    };

    /**
     * 「最近删除」里的核心档案条目（metadata.origin === "core_profile_entry"）：
     * 它不是普通的 core 记忆，而是核心档案删条目时留下的软删除副本。
     * 恢复 = 按原分类加回当前核心档案（生成新版本），并删掉回收站里的这条副本。
     */
    const restoreCoreProfileEntry = async (entry: MemoryEntry): Promise<boolean> => {
        if (!selectedCharId) return false;
        const profile = loadCoreProfile(selectedCharId);
        if (!profile) return false;
        const rawCategory = entry.metadata?.coreCategory;
        const category: CoreCategory = isCoreCategory(rawCategory) ? rawCategory : "others";
        const evidenceIds = Array.isArray(entry.metadata?.evidenceIds)
            ? (entry.metadata!.evidenceIds as unknown[]).map(String).filter(Boolean)
            : [];
        const historyLimit = loadMemoryConfig().coreMemoryHistoryLimit ?? DEFAULT_CORE_VERSION_HISTORY_LIMIT;
        const res = addCoreEntryManually(profile, { category, content: entry.content, evidenceIds }, historyLimit);
        if (!res.ok) return false;
        const committed = commitCoreProfile(selectedCharId, res.profile, res.version, historyLimit);
        if (!committed.ok) return false;
        await permanentlyDeleteTrashed([entry.id]);
        applyMemoryPatch({ removeIds: [entry.id] });
        return true;
    };

    const handleRestoreTrashed = async (entry: MemoryEntry) => {
        if (!selectedCharId) return;
        try {
            if (entry.type === "core" && entry.metadata?.origin === "core_profile_entry") {
                const ok = await restoreCoreProfileEntry(entry);
                markCharListDirty();
                loadCharacterList();
                showNotice(ok ? "已恢复，这条认知已回到当前核心档案" : "恢复失败");
                return;
            }
            const { entry: restored, removedDerivedCount } = await restoreTrashedEntry(entry);
            const derivedIds = Array.isArray(entry.metadata?.resplitInto)
                ? (entry.metadata!.resplitInto as unknown[]).map(String)
                : [];
            applyMemoryPatch({ upsert: [restored], removeIds: derivedIds });
            markCharListDirty();
            showNotice(
                removedDerivedCount > 0
                    ? `已恢复原记忆，并自动撤回当初派生出的 ${removedDerivedCount} 条重总结条目`
                    : "已恢复，这条记忆会重新参与记忆注入",
            );
        } catch (err) {
            showNotice("恢复失败: " + String(err));
        }
    };

    const handleRestoreAllTrashed = async (entries: MemoryEntry[]) => {
        if (!selectedCharId || entries.length === 0) return;
        try {
            // 若回收站里同时包含「原记忆」和它派生的子条目，恢复原记忆会自动撤掉子条目，这里跳过已撤掉的子条目
            const removedIds = new Set<string>();
            const upserts: MemoryEntry[] = [];
            let restoredCount = 0;
            for (const entry of entries) {
                if (removedIds.has(entry.id)) continue;
                if (entry.type === "core" && entry.metadata?.origin === "core_profile_entry") {
                    if (await restoreCoreProfileEntry(entry)) restoredCount += 1;
                    continue;
                }
                const derived = Array.isArray(entry.metadata?.resplitInto)
                    ? (entry.metadata!.resplitInto as unknown[]).map(String)
                    : [];
                for (const cid of derived) removedIds.add(cid);
                const { entry: restored } = await restoreTrashedEntry(entry);
                upserts.push(restored);
                restoredCount += 1;
            }
            applyMemoryPatch({ upsert: upserts, removeIds: Array.from(removedIds) });
            markCharListDirty();
            showNotice(`已恢复 ${restoredCount} 条记忆`);
        } catch (err) {
            showNotice("批量恢复失败: " + String(err));
        }
    };

    /** 彻底删除单条：仅在「最近删除」里可用，执行后不可恢复 */
    const handlePurgeTrashed = async (entry: MemoryEntry) => {
        if (!selectedCharId) return;
        try {
            await permanentlyDeleteTrashed([entry.id]);
            applyMemoryPatch({ removeIds: [entry.id] });
            markCharListDirty();
            showNotice("已彻底删除");
        } catch (err) {
            showNotice("删除失败: " + String(err));
        }
    };

    /** 清空回收站：把当前角色「最近删除」中的所有已删除条目彻底删除 */
    const handleEmptyTrash = async () => {
        if (!selectedCharId) return;
        const trashedIds = [...coreEntries, ...longTermEntries]
            .filter(isEntryTrashed)
            .map(e => e.id);
        if (trashedIds.length === 0) return;
        try {
            await permanentlyDeleteTrashed(trashedIds);
            applyMemoryPatch({ removeIds: trashedIds });
            markCharListDirty();
            showNotice(`已彻底清空 ${trashedIds.length} 条已删除记忆`);
        } catch (err) {
            showNotice("清空回收站失败: " + String(err));
        }
    };

    /**
     * 重新总结：必须追溯到原始对话/事件记录，无原文绝不编造。
     * instruction 是用户在弹窗里写的修正思路，会以最高优先级注入提示词。
     */
    const handleResplitEntry = async (entry: MemoryEntry, instruction?: string) => {
        if (!selectedCharId || resplittingEntryId) return;
        setEntryMenuId(null);
        setResummarizeDialog(null);
        setResplittingEntryId(entry.id);
        try {
            // 核心记忆与长期记忆的重新总结走不同链路：
            // 核心记忆依据的是「当时的长期记忆 + 它们的原始记录」，长期记忆依据的是自己的原文存档。
            if (entry.type === "core") {
                const coreRes = await resummarizeCoreMemory(
                    selectedCharId,
                    selectedChar?.name ?? "角色",
                    entry.id,
                    instruction,
                );
                if (coreRes.success) {
                    await loadDetailData(selectedCharId);
                    loadCharacterList();
                    showNotice("已按依据的长期记忆与原始记录重新提炼核心记忆，旧版本标记为历史记录（可回看）");
                } else {
                    showNotice(coreRes.error || "核心记忆重新总结失败");
                }
                return;
            }

            const res = await resplitMergedMemory(
                selectedCharId,
                selectedChar?.name ?? "角色",
                entry.id,
                instruction,
            );
            if (res.success) {
                await loadDetailData(selectedCharId);
                loadCharacterList();
                showNotice(
                    (res.createdCount ?? 0) > 1
                        ? `已按原文拆分为 ${res.createdCount} 条独立记忆并生成向量，原条目已移入「最近删除」（恢复原条目会自动撤回新条目）`
                        : "已按原始对话记录重新总结修正并更新向量，原条目已移入「最近删除」",
                );
            } else {
                showNotice(res.error || "重新总结失败");
            }
        } catch (err) {
            showNotice("重新总结出错: " + String(err));
        } finally {
            setResplittingEntryId(null);
        }
    };

    /** 清理此前旧版批量拆分遗留的 mem_lt_resplit_ 碎片（软删除进回收站，仍可恢复） */
    const handleCleanLegacyFragments = async () => {
        if (!selectedCharId || cleaningFragments) return;
        setCleaningFragments(true);
        try {
            const res = await trashAllLegacyResplitFragments(longTermEntries);
            await loadDetailData(selectedCharId);
            loadCharacterList();
            showNotice(res.count > 0 ? `已将 ${res.count} 条旧版拆分遗留碎片移入「最近删除」` : "没有需要清理的旧碎片");
        } catch (err) {
            showNotice("清理碎片出错: " + String(err));
        } finally {
            setCleaningFragments(false);
        }
    };

    /** 把角色改过的记忆还原到修改前的内容（长期记忆自动同步重算向量） */
    const handleRevertCharacterEdit = async (entry: MemoryEntry) => {
        if (!selectedCharId) return;
        try {
            const snapshot = readEditSnapshot(entry);
            if (!snapshot) {
                showNotice("这条记忆没有可还原的修改快照");
                return;
            }
            let rebuiltEmbedding: number[] | undefined;
            if (entry.type === "long_term" && config.vectorRecallEnabled) {
                const kws = Array.isArray(entry.metadata?.keywords)
                    ? (entry.metadata.keywords as unknown[]).map(String).filter(Boolean)
                    : extractMemoryStructuredMeta(snapshot.content).keywords;
                const cleanSnap = stripMemoryStructuredSections(snapshot.content) || snapshot.content;
                const embInput = kws.length > 0 ? `关键词：${kws.join("、")}\n${cleanSnap}` : cleanSnap;
                rebuiltEmbedding = await maybeBuildManualMemoryEmbedding("long_term", embInput);
            }
            const reverted = await revertCharacterEdit(entry, rebuiltEmbedding);
            if (!reverted) {
                showNotice("这条记忆没有可还原的修改快照");
                return;
            }
            applyMemoryPatch({ upsert: [reverted] });
            markCharListDirty();
            showNotice("已还原到角色修改前的版本");
        } catch (err) {
            showNotice("还原失败: " + String(err));
        }
    };

    const showNotice = (msg: string) => {
        onNotice?.(msg);
    };

    /** 滚动到指定 DOM 元素并触发 1.8s 高亮呼吸闪烁 */
    const scrollToAndFlash = useCallback((domId: string, highlightKey: string) => {
        setFlashTargetId(highlightKey);
        setTimeout(() => {
            const el = document.getElementById(domId);
            if (el) {
                el.scrollIntoView({ behavior: "smooth", block: "center" });
            }
        }, 80);
        setTimeout(() => {
            setFlashTargetId(prev => (prev === highlightKey ? null : prev));
        }, 1900);
    }, []);

    const handleManualSummarize = async (range: SummarizeRange = "auto") => {
        if (!selectedCharId || summarizing) return;
        setSummarizeRangeOpen(false);
        setSummarizing(true);
        try {
            const sinceTimestamp = typeof range === "number"
                ? new Date(Date.now() - range * 86400000).toISOString()
                : undefined;
            const afterTimestamp = range === "all"
                ? undefined
                : sinceTimestamp ?? getLastSummarizedTimestamp(selectedCharId) ?? undefined;
            const timelineCount = filterTimelineByAllowedSources(
                loadNativeTimeline(
                    selectedCharId,
                    afterTimestamp ? { afterTimestamp } : undefined,
                ),
                config.shortTermAllowedSources,
            ).length;
            if (timelineCount < 4) {
                showNotice("所选范围内事件不足 4 条");
                return;
            }

            const result = await runSummarizationPipeline(
                selectedCharId,
                selectedChar?.name ?? "",
                range === "all" ? { force: true } : sinceTimestamp ? { sinceTimestamp } : undefined,
            );
            if (result.success) {
                showNotice("总结完成");
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "总结失败");
            }
        } catch (err) {
            console.error("[MemoryBank] Manual summarize failed:", err);
            showNotice("总结失败: " + String(err));
        } finally {
            setSummarizing(false);
        }
    };

    const handleManualRebuildCore = async () => {
        if (!selectedCharId || rebuildingCore) return;
        setRebuildingCore(true);
        try {
            // 普通更新：只吃「尚未处理」的长期记忆，用增量操作（add/update/delete）维护
            // 当前生效的核心认知档案；没有待处理记忆、或本轮没有值得改的认知都属正常。
            const result = await runCoreMemoryPipeline(selectedCharId, selectedChar?.name ?? "");
            const legacyCursor = getLastCoreSummarizedTimestamp(selectedCharId);
            if (result.success) {
                if (result.statusKind === "skipped_no_pending") {
                    showNotice(legacyCursor
                        ? "暂无待处理的长期记忆"
                        : "暂无待处理的长期记忆（该角色还没有长期记忆，或已全部处理过）");
                } else if (result.skippedNoChange) {
                    showNotice("更新成功，本周期没有核心认知变化（原核心档案保持不动）");
                } else {
                    showNotice(`核心记忆已更新：新增 ${result.added ?? 0} 条、修改 ${result.updated ?? 0} 条、删除 ${result.deleted ?? 0} 条`);
                }
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "核心记忆更新失败，原有核心记忆未受影响");
            }
        } catch (err) {
            console.error("[MemoryBank] Manual core update failed:", err);
            showNotice("核心记忆更新失败: " + String(err));
        } finally {
            setRebuildingCore(false);
        }
    };

    const saveBudget = (key: MemoryBudgetKey, value: number) => {
        if (!Number.isFinite(value)) return;
        const min = MEMORY_TOKEN_BUDGET_MIN[key];
        const nextValue = Math.min(MEMORY_TOKEN_BUDGET_MAX, Math.max(min, Math.round(value)));
        const next = { ...config, [key]: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    /** 传 null = 这个应用回到跟随默认（把键删掉，而不是写一个等于默认值的数）。 */
    const saveAppBudget = (key: string, value: number | null) => {
        const nextMap = { ...(config.shortTermTokenBudgetByApp ?? {}) };
        if (value === null) {
            delete nextMap[key];
        } else {
            if (!Number.isFinite(value)) return;
            const min = MEMORY_TOKEN_BUDGET_MIN.shortTermTokenBudget;
            nextMap[key] = Math.min(MEMORY_TOKEN_BUDGET_MAX, Math.max(min, Math.round(value)));
        }
        const next = { ...config, shortTermTokenBudgetByApp: nextMap };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(200, Math.max(10, Math.round(value)));
        const next = { ...config, summarizationEventInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveCoreInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(20, Math.max(1, Math.round(value)));
        const next = { ...config, coreSummarizationInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    // ── Prompt editing ──
    const handleSavePrompt = () => {
        if (editingPrompt === null) return;
        const next = { ...config, summarizationPrompt: editingPrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("提示词已保存");
    };

    const handleResetPrompt = () => {
        setEditingPrompt(DEFAULT_SUMMARIZATION_PROMPT);
        const next = { ...config, summarizationPrompt: DEFAULT_SUMMARIZATION_PROMPT };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("已恢复默认提示词");
    };

    const handleSaveCorePrompt = () => {
        if (editingCorePrompt === null) return;
        const next = { ...config, coreMemoryPrompt: editingCorePrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已保存");
    };

    const handleResetCorePrompt = () => {
        setEditingCorePrompt(DEFAULT_CORE_MEMORY_PROMPT);
        const next = { ...config, coreMemoryPrompt: DEFAULT_CORE_MEMORY_PROMPT };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已恢复默认");
    };

    const createManualMemoryId = (type: MemoryEntry["type"]) => (
        `mem_${type === "core" ? "core" : "lt"}_manual_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    );

    const isManualMemoryEntry = (entry: MemoryEntry) => {
        const origin = String(entry.metadata?.origin ?? "");
        return origin === "user_manual" || origin === "user_edited" || entry.id.includes("_manual_");
    };

    const maybeBuildManualMemoryEmbedding = async (type: MemoryEntry["type"], content: string): Promise<number[] | undefined> => {
        if (type !== "long_term" || !config.vectorRecallEnabled) return undefined;
        const embeddingApiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
        if (!embeddingApiConfig || !resolveEmbeddingModel(embeddingApiConfig)) return undefined;
        try {
            return await generateEmbedding(content, embeddingApiConfig) ?? undefined;
        } catch {
            return undefined;
        }
    };

    // 检测该角色记忆的主流/最新向量维度（用于发现换 Embedding 模型后维度不一致的旧向量）
    const expectedVectorDim = (() => {
        const observed = getLastObservedEmbeddingDim();
        if (observed > 0) return observed;
        for (const item of longTermEntries) {
            if (Array.isArray(item.embedding) && item.embedding.length > 0) {
                return item.embedding.length;
            }
        }
        return 0;
    })();

    const isEntryVectorValid = (entry: MemoryEntry): boolean => {
        if (!Array.isArray(entry.embedding) || entry.embedding.length === 0) return false;
        if (expectedVectorDim > 0 && entry.embedding.length !== expectedVectorDim) return false;
        return true;
    };

    const handleBackfillEmbeddings = async () => {
        if (!selectedCharId || embeddingAll) return;
        const embeddingApiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
        if (!embeddingApiConfig || !resolveEmbeddingModel(embeddingApiConfig)) {
            showNotice("请先在「设置 → 绑定配置 → 辅助 API 绑定」中配置向量检索 (Embedding) 模型");
            return;
        }
        const missing = longTermEntries.filter(e => !isEntryTrashed(e) && !isEntryVectorValid(e));
        if (missing.length === 0) {
            showNotice("当前所有长期记忆均已生成有效向量");
            return;
        }
        setEmbeddingAll(true);
        let done = 0;
        try {
            const inputs: string[] = [];
            const keywordsByIdx: string[][] = [];
            for (const item of missing) {
                const parsed = extractMemoryStructuredMeta(item.content);
                const kws = Array.isArray(item.metadata?.keywords) && (item.metadata.keywords as unknown[]).length > 0
                    ? (item.metadata.keywords as unknown[]).map(String)
                    : parsed.keywords;
                const cleanBody = stripMemoryStructuredSections(item.content) || item.content;
                const embInput = kws.length > 0 ? `关键词：${kws.join("、")}\n${cleanBody}` : cleanBody;
                inputs.push(embInput);
                keywordsByIdx.push(kws);
            }

            const embeddings = await generateEmbeddingsBatch(inputs, embeddingApiConfig);
            const updatedEntries: MemoryEntry[] = [];
            for (let i = 0; i < missing.length; i++) {
                const item = missing[i];
                const emb = embeddings[i];
                const kws = keywordsByIdx[i];
                if (emb && emb.length > 0) {
                    const updated: MemoryEntry = {
                        ...item,
                        embedding: emb,
                        metadata: {
                            ...(item.metadata ?? {}),
                            ...(kws.length > 0 ? { keywords: kws } : {}),
                            embeddingDim: emb.length,
                        },
                    };
                    await saveMemoryEntry(updated);
                    updatedEntries.push(updated);
                    done += 1;
                }
            }
            // 只把补好向量的条目换进列表，不重读整库
            applyMemoryPatch({ upsert: updatedEntries });
            showNotice(done > 0 ? `已成功为 ${done}/${missing.length} 条记忆生成/更新向量` : "向量生成失败，请检查 Embedding API 配置");
        } catch (err) {
            showNotice("补全向量出错: " + String(err));
        } finally {
            setEmbeddingAll(false);
        }
    };

    const handleCleanSingleLegacyEntry = async (entry: MemoryEntry) => {
        if (!selectedCharId || cleaningLegacyEntryId || cleaningAllLegacy) return;
        setEntryMenuId(null);
        setCleaningLegacyEntryId(entry.id);
        try {
            const res = await cleanLegacyMemoryEntry(entry, selectedChar?.name ?? "角色");
            if (res.success && res.newEntries) {
                await loadDetailData(selectedCharId);
                loadCharacterList();
                showNotice(
                    res.newEntries.length > 1
                        ? `已将该条旧记忆清洗拆分为 ${res.newEntries.length} 条独立记忆`
                        : "已清洗该条记忆并补齐日期、关键词与向量",
                );
            } else {
                showNotice(res.error || "清洗旧记忆失败");
            }
        } catch (err) {
            showNotice("清洗旧记忆出错: " + String(err));
        } finally {
            setCleaningLegacyEntryId(null);
        }
    };

    const handleCleanAllLegacyMemories = async () => {
        if (!selectedCharId || cleaningAllLegacy || summarizing) return;
        const legacyTargets = longTermEntries.filter(e => !isEntryTrashed(e) && isLegacyUnorganizedMemory(e));
        if (legacyTargets.length === 0) {
            showNotice("当前没有需要清洗的长文本旧记忆");
            return;
        }
        setCleaningAllLegacy(true);
        setCleanLegacyProgress(`0/${legacyTargets.length}`);
        try {
            const res = await runBatchCleanLegacyMemories(
                selectedCharId,
                selectedChar?.name ?? "角色",
                {
                    targetEntries: legacyTargets,
                    onProgress: (done, total) => {
                        setCleanLegacyProgress(`${done}/${total}`);
                    },
                },
            );
            await loadDetailData(selectedCharId);
            loadCharacterList();
            if (res.success) {
                showNotice(`清洗完成：已将 ${res.processedCount} 条旧长文本记忆整理为 ${res.newTotalCount} 条规范记忆`);
            } else {
                showNotice(res.error || "一键清洗旧记忆失败");
            }
        } catch (err) {
            showNotice("一键清洗出错: " + String(err));
        } finally {
            setCleaningAllLegacy(false);
            setCleanLegacyProgress("");
        }
    };

    const handleRunVectorSearchTest = async () => {
        const q = searchQuery.trim();
        if (!q) {
            setSearchScoreMap(null);
            return;
        }
        const pool = (activeTab === "core" ? coreEntries : longTermEntries).filter(e => !isEntryTrashed(e));
        if (pool.length === 0 || searchingVectors) return;
        setSearchingVectors(true);
        try {
            const embeddingApiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
            const results = await searchMemories(q, pool, embeddingApiConfig, pool.length);
            const nextMap: Record<string, number> = {};
            for (const r of results) {
                nextMap[r.entry.id] = r.score;
            }
            setSearchScoreMap(nextMap);
        } catch (err) {
            showNotice("检索测试出错: " + String(err));
        } finally {
            setSearchingVectors(false);
        }
    };

    const openCreateMemoryEditor = (type: MemoryEntry["type"]) => {
        setEntryMenuId(null);
        setMemoryEditor({
            type,
            content: "",
            eventDate: getLocalTodayKey(),
            dateTouched: false,
            importance: type === "core" ? 10 : 8,
            keywordsText: "",
        });
    };

    const openEditMemoryEditor = (entry: MemoryEntry) => {
        setEntryMenuId(null);
        const parsedMeta = extractMemoryStructuredMeta(entry.content);
        const existingKeywords = Array.isArray(entry.metadata?.keywords) && (entry.metadata.keywords as unknown[]).length > 0
            ? (entry.metadata.keywords as unknown[]).map(String)
            : parsedMeta.keywords;
        const cleanBody = stripMemoryStructuredSections(entry.content) || entry.content;
        const impScore = Math.max(1, Math.min(10, Math.round((Number.isFinite(entry.importance) ? entry.importance : 0.8) * 10)));
        const existingDate = typeof entry.metadata?.eventDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.metadata.eventDate.trim())
            ? entry.metadata.eventDate.trim()
            : (parsedMeta.eventDate ?? entry.createdAt.slice(0, 10));
        setMemoryEditor({
            type: entry.type,
            entry,
            content: cleanBody,
            eventDate: existingDate || getLocalTodayKey(),
            dateTouched: true,
            importance: impScore,
            keywordsText: existingKeywords.join("、"),
        });
    };

    const handleCleanManualText = async () => {
        if (!selectedCharId || !memoryEditor || cleaningManualText || savingMemory) return;
        const rawText = memoryEditor.content.trim();
        if (!rawText) {
            showNotice("请先在输入框中粘贴或输入需要清洗的记忆文本");
            return;
        }
        setCleaningManualText(true);
        try {
            const defaultDate = memoryEditor.eventDate || getLocalTodayKey();
            const res = await cleanAndSplitManualMemoryText(
                selectedCharId,
                selectedChar?.name ?? "角色",
                rawText,
                defaultDate,
            );
            if (!res.success || !res.drafts || res.drafts.length === 0) {
                showNotice(res.error || "清洗记忆失败");
                return;
            }
            const drafts: CleanedManualMemoryDraft[] = res.drafts;
            if (drafts.length === 1) {
                const d = drafts[0];
                setMemoryEditor(prev => prev ? {
                    ...prev,
                    content: d.cleanBody,
                    eventDate: d.eventDate || prev.eventDate,
                    dateTouched: true,
                    importance: d.importance,
                    keywordsText: d.keywords.join("、"),
                    cleanedDrafts: undefined,
                } : prev);
                showNotice(`已清洗记忆并提取日期（${d.eventDate}）`);
            } else {
                setMemoryEditor(prev => prev ? {
                    ...prev,
                    cleanedDrafts: drafts.map(d => ({
                        content: d.cleanBody,
                        eventDate: d.eventDate || prev.eventDate,
                        importance: d.importance,
                        keywordsText: d.keywords.join("、"),
                    })),
                } : prev);
                showNotice(`已将长文本清洗拆分为 ${drafts.length} 条独立记忆，可逐条核对或修改事件日期后保存`);
            }
        } catch (err) {
            showNotice("清洗拆分出错: " + String(err));
        } finally {
            setCleaningManualText(false);
        }
    };

    const handleSaveManualMemory = async () => {
        if (!selectedCharId || !memoryEditor || savingMemory) return;
        const todayKey = getLocalTodayKey();
        const type = memoryEditor.type;
        const source = memoryEditor.entry;

        // Multi-draft batch save mode (after AI cleaning & splitting)
        if (memoryEditor.cleanedDrafts && memoryEditor.cleanedDrafts.length > 0) {
            const validDrafts = memoryEditor.cleanedDrafts
                .map(d => ({
                    ...d,
                    content: d.content.trim(),
                    eventDate: /^\d{4}-\d{2}-\d{2}$/.test(d.eventDate.trim())
                        ? d.eventDate.trim()
                        : (extractDateFromRawText(d.content) ?? todayKey),
                }))
                .filter(d => d.content.length > 0);
            if (validDrafts.length === 0) {
                showNotice("没有可保存的有效记忆条目");
                return;
            }

            setSavingMemory(true);
            try {
                const nowMs = Date.now();
                const embeddingApiConfig = type === "long_term" && config.vectorRecallEnabled
                    ? resolveAuxiliaryApiConfig("embeddingApiConfigId")
                    : null;
                const canEmbed = Boolean(embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig));

                const parsedDrafts = validDrafts.map(d => {
                    const structuredMeta = extractMemoryStructuredMeta(d.content);
                    const cleanContent = stripMemoryStructuredSections(d.content) || d.content;
                    const kws = d.keywordsText
                        .split(/[、，,；;|/\s]+/)
                        .map(s => s.trim())
                        .filter(Boolean);
                    const finalKeywords = kws.length > 0 ? kws : structuredMeta.keywords;
                    const normalizedImportance = Math.max(0.1, Math.min(1, Number((d.importance / 10).toFixed(2))));
                    const embeddingInput = finalKeywords.length > 0
                        ? `关键词：${finalKeywords.join("、")}\n${cleanContent}`
                        : cleanContent;
                    return {
                        cleanContent,
                        eventDate: d.eventDate,
                        finalKeywords,
                        normalizedImportance,
                        embeddingInput,
                    };
                });

                let batchEmbeddings: Array<number[] | null> = [];
                if (canEmbed && embeddingApiConfig) {
                    try {
                        batchEmbeddings = await generateEmbeddingsBatch(
                            parsedDrafts.map(d => d.embeddingInput),
                            embeddingApiConfig,
                        );
                    } catch { /* ignore */ }
                }

                let firstSavedId = "";
                const savedEntries: MemoryEntry[] = [];
                for (let i = 0; i < parsedDrafts.length; i++) {
                    const item = parsedDrafts[i];
                    const emb = batchEmbeddings[i] ?? undefined;
                    const iso = new Date(nowMs + i * 10).toISOString();
                    const isReplacingSource = Boolean(source && i === 0);
                    const entryId = isReplacingSource ? source!.id : createManualMemoryId(type);
                    if (i === 0) firstSavedId = entryId;

                    const existingAccessCount = isReplacingSource
                        ? (typeof source?.accessCount === "number"
                            ? source.accessCount
                            : (typeof source?.metadata?.accessCount === "number" ? Number(source.metadata.accessCount) : 0))
                        : 0;

                    const newEntry: MemoryEntry = {
                        id: entryId,
                        characterId: selectedCharId,
                        sourceApp: source?.sourceApp || "chat",
                        type,
                        content: item.cleanContent,
                        embedding: emb,
                        importance: item.normalizedImportance,
                        accessCount: existingAccessCount,
                        createdAt: isReplacingSource ? source!.createdAt : iso,
                        updatedAt: iso,
                        metadata: {
                            ...(isReplacingSource ? (source?.metadata ?? {}) : {}),
                            origin: "user_manual",
                            eventDate: item.eventDate,
                            accessCount: existingAccessCount,
                            keywords: item.finalKeywords,
                            topicSplitV2: true,
                            ...(emb ? { embeddingDim: emb.length } : {}),
                        },
                    };
                    await saveMemoryEntry(newEntry);
                    savedEntries.push(newEntry);
                }

                applyMemoryPatch({ upsert: savedEntries });
                setMemoryEditor(null);
                if (firstSavedId) setExpandedId(firstSavedId);
                markCharListDirty();
                showNotice(`已保存 ${parsedDrafts.length} 条${type === "core" ? "核心记忆" : "长期记忆"}`);
            } catch (error) {
                console.error("[MemoryBank] Batch save manual memories failed:", error);
                showNotice("记忆保存失败: " + String(error));
            } finally {
                setSavingMemory(false);
            }
            return;
        }

        const rawContent = memoryEditor.content.trim();
        if (!rawContent) {
            showNotice("记忆内容不能为空");
            return;
        }
        if (rawContent.length > MANUAL_MEMORY_CONTENT_LIMIT) {
            showNotice(`记忆内容过长，请控制在 ${MANUAL_MEMORY_CONTENT_LIMIT} 字以内，或使用「记忆清洗」拆分为多条`);
            return;
        }

        setSavingMemory(true);
        try {
            const now = new Date().toISOString();
            const structuredMeta = extractMemoryStructuredMeta(rawContent);
            const cleanContent = stripMemoryStructuredSections(rawContent) || rawContent;
            const manualKeywords = memoryEditor.keywordsText
                .split(/[、，,；;|/\s]+/)
                .map(s => s.trim())
                .filter(Boolean);
            const finalKeywords = manualKeywords.length > 0 ? manualKeywords : structuredMeta.keywords;
            const normalizedImportance = Math.max(0.1, Math.min(1, Number((memoryEditor.importance / 10).toFixed(2))));

            const detectedDate = structuredMeta.eventDate ?? extractDateFromRawText(rawContent);
            const resolvedEventDate = /^\d{4}-\d{2}-\d{2}$/.test(memoryEditor.eventDate.trim())
                ? (memoryEditor.dateTouched ? memoryEditor.eventDate.trim() : (detectedDate ?? memoryEditor.eventDate.trim()))
                : (detectedDate ?? todayKey);

            const contentChanged = !source || source.content.trim() !== cleanContent || finalKeywords.join(",") !== (Array.isArray(source.metadata?.keywords) ? source.metadata.keywords.join(",") : "");
            const embeddingText = finalKeywords.length > 0
                ? `关键词：${finalKeywords.join("、")}\n${cleanContent}`
                : cleanContent;
            const embedding = type === "long_term"
                ? (contentChanged || !source?.embedding?.length ? await maybeBuildManualMemoryEmbedding(type, embeddingText) : source?.embedding)
                : undefined;
            const existingAccessCount = typeof source?.accessCount === "number"
                ? source.accessCount
                : (typeof source?.metadata?.accessCount === "number" ? Number(source.metadata.accessCount) : 0);

            const entry: MemoryEntry = source
                ? {
                    ...source,
                    content: cleanContent,
                    embedding,
                    importance: normalizedImportance,
                    accessCount: existingAccessCount,
                    updatedAt: now,
                    metadata: {
                        ...(source.metadata ?? {}),
                        eventDate: resolvedEventDate,
                        origin: isManualMemoryEntry(source) ? "user_manual" : "user_edited",
                        editedByUser: true,
                        accessCount: existingAccessCount,
                        keywords: finalKeywords,
                        ...(embedding ? { embeddingDim: embedding.length } : {}),
                    },
                }
                : {
                    id: createManualMemoryId(type),
                    characterId: selectedCharId,
                    sourceApp: "chat",
                    type,
                    content: cleanContent,
                    embedding,
                    importance: normalizedImportance,
                    accessCount: 0,
                    createdAt: now,
                    updatedAt: now,
                    metadata: {
                        origin: "user_manual",
                        eventDate: resolvedEventDate,
                        accessCount: 0,
                        keywords: finalKeywords,
                        ...(embedding ? { embeddingDim: embedding.length } : {}),
                    },
                };

            await saveMemoryEntry(entry);
            applyMemoryPatch({ upsert: [entry] });
            setMemoryEditor(null);
            setExpandedId(entry.id);
            markCharListDirty();
            showNotice(type === "core" ? "核心记忆已保存" : "长期记忆已保存");
        } catch (error) {
            console.error("[MemoryBank] Save manual memory failed:", error);
            showNotice("记忆保存失败: " + String(error));
        } finally {
            setSavingMemory(false);
        }
    };

    const renderMemoryEntries = (type: MemoryEntry["type"], allEntries: MemoryEntry[], emptyText: string) => {
        const label = type === "core" ? "核心记忆" : "长期记忆";
        // 已删除的记忆只在「最近删除」里出现；已移除的角色反思旧条目不再在核心记忆页展示
        const entries = allEntries.filter(e => !isEntryTrashed(e) && e.metadata?.origin !== "character_reflection");

        const isLongTerm = type === "long_term";
        // 长期记忆：分组菜单用的「年份 → 该年出现过的月份」。
        // 年份按时间倒序；月份也倒序（十二月、十一月…），且只列真实有记忆的月份。
        const availableYearGroups = (() => {
            if (!isLongTerm) return [] as Array<{ year: string; months: number[] }>;
            const byYear = new Map<string, Set<number>>();
            for (const entry of entries) {
                const ym = resolveEntryYearMonth(entry);
                if (!ym) continue;
                const months = byYear.get(ym.year) ?? new Set<number>();
                months.add(ym.month);
                byYear.set(ym.year, months);
            }
            return [...byYear.entries()]
                .sort((a, b) => b[0].localeCompare(a[0]))
                .map(([year, months]) => ({
                    year,
                    months: [...months].sort((a, b) => b - a),
                }));
        })();
        // 当前分组标签：全部 / 2026年 / 2026年10月（月份直接用数字，好认）
        const groupFilterLabel = !longTermYearFilter && longTermMonthFilter === null
            ? "全部"
            : longTermMonthFilter === null
                ? `${longTermYearFilter ?? ""}年`.replace(/^年$/, "")
                : `${longTermYearFilter ?? ""}年${longTermMonthFilter}月`;

        // Filter or rank entries when search query is active
        const trimmedQ = searchQuery.trim().toLowerCase();
        // 视觉排序：卡片一律按时间从新到旧——以卡片顶部显示的日期为准（有事件日期用事件日期，
        // 没有就用入库日期），同一天内再按入库时间从新到旧；重要性不再参与排序。
        // 只影响这一页的展示顺序，存储层与记忆注入用的排序完全没动。
        const byTimeDesc = (a: MemoryEntry, b: MemoryEntry) => {
            const dateA = String(a.metadata?.eventDate ?? a.createdAt.slice(0, 10)).trim();
            const dateB = String(b.metadata?.eventDate ?? b.createdAt.slice(0, 10)).trim();
            if (dateA && dateB && dateA !== dateB) return dateB.localeCompare(dateA);
            return b.createdAt.localeCompare(a.createdAt);
        };
        const timeSortedEntries = [...entries].sort(byTimeDesc);
        let displayEntries = timeSortedEntries;
        if (searchScoreMap) {
            displayEntries = [...entries]
                .filter(e => (searchScoreMap[e.id] ?? 0) > 0)
                .sort((a, b) => (searchScoreMap[b.id] ?? 0) - (searchScoreMap[a.id] ?? 0));
        } else if (trimmedQ) {
            displayEntries = timeSortedEntries.filter(e => {
                const kws = Array.isArray(e.metadata?.keywords)
                    ? (e.metadata.keywords as unknown[]).map(String).join(" ").toLowerCase()
                    : "";
                const dateStr = String(e.metadata?.eventDate ?? e.createdAt.slice(0, 10)).toLowerCase();
                return e.content.toLowerCase().includes(trimmedQ) || kws.includes(trimmedQ) || dateStr.includes(trimmedQ);
            });
        }

        // 长期记忆：按「事件发生的年份 / 月份」筛选（默认全部，不改原列表的平铺样式）
        const scopedEntries = (isLongTerm && (longTermYearFilter || longTermMonthFilter !== null))
            ? displayEntries.filter(entry => {
                const ym = resolveEntryYearMonth(entry);
                if (!ym) return false;
                if (longTermYearFilter && ym.year !== longTermYearFilter) return false;
                if (longTermMonthFilter !== null && ym.month !== longTermMonthFilter) return false;
                return true;
            })
            : displayEntries;

        // 分页渲染：一屏 MEMORY_ENTRY_PAGE_SIZE 条，剩下的点「显示更多」再渲染。
        // 以前是 displayEntries.map 一把梭，长期记忆几千条时每张卡片都要解析正文 +
        // 渲染 Markdown，光是首屏就要卡很久（删一条之后还要再卡一次）。
        const visibleEntries = scopedEntries.slice(0, entryPageLimit);
        const hiddenCount = scopedEntries.length - visibleEntries.length;
        // 「被哪条记忆改写」的跳转按钮：预建一次 id 集合，
        // 别在每张卡片里 entries.some 扫一遍整表（条目多时是 O(n²)）
        const entryIdSet = new Set(entries.map(e => e.id));

        return (
            <>
                {type === "core" && entries.length > 0 && (
                    <div className="ts-11 text-secondary" style={{ padding: "4px 4px 0", fontWeight: 600 }}>
                        旧版「按周期追加」的核心记忆（只读历史）：不再参与角色扮演注入，可在上方迁移为只读历史或用「完整重建」重建认知。
                    </div>
                )}
                {entries.length > 0 && (
                    <>
                        {/* 顶部操作按钮已收进底部 tab 栏右侧的「+」菜单，这里只留搜索栏。
                            搜索栏做成共用组件（核心记忆的分类页签也用同一个），样式见 .mem-search-bar */}
                        <MemorySearchBar
                            value={searchQuery}
                            onChange={value => {
                                setSearchQuery(value);
                                if (searchScoreMap) setSearchScoreMap(null);
                            }}
                            onClear={() => {
                                setSearchQuery("");
                                setSearchScoreMap(null);
                            }}
                            placeholder={`搜索${label}关键词、日期，或输入句子测试向量召回...`}
                            onSubmit={type === "long_term" ? () => void handleRunVectorSearchTest() : undefined}
                            trailing={type === "long_term" && searchQuery.trim() ? (
                                <button
                                    type="button"
                                    className="ui-chip"
                                    style={{ padding: "4px 10px", fontSize: 11, flexShrink: 0 }}
                                    data-selected={searchScoreMap ? "" : undefined}
                                    disabled={searchingVectors}
                                    onClick={() => void handleRunVectorSearchTest()}
                                >
                                    {searchingVectors ? "计算中..." : searchScoreMap ? "已按相关度排序" : "向量召回测试"}
                                </button>
                            ) : undefined}
                        />

                        {/* 分组：搜索栏下方一行、靠最右的「全部 ›」。
                            菜单是浮层（绝对定位盖在列表上方，不把列表顶下去）：
                            [全部] → 「2026年」加粗标题（只是分组名，不可点） → 该年的月份按钮 */}
                        {isLongTerm && (
                            <div className="mem-group-wrap" ref={groupMenuRef}>
                                <div className="mem-group-row">
                                    <button
                                        type="button"
                                        className="mem-group-trigger"
                                        onClick={() => setGroupMenuOpen(open => !open)}
                                        aria-expanded={groupMenuOpen}
                                    >
                                        <span className="mem-group-trigger-label">{groupFilterLabel}</span>
                                        <ChevronDown
                                            size={16}
                                            strokeWidth={1.8}
                                            className="mem-group-trigger-chevron"
                                            data-open={groupMenuOpen ? "" : undefined}
                                            aria-hidden="true"
                                        />
                                    </button>
                                </div>
                                {groupMenuOpen && (
                                    <div className="mem-group-menu">
                                        <div className="mem-group-all-row">
                                            <button
                                                type="button"
                                                className="mem-group-chip"
                                                data-selected={!longTermYearFilter && longTermMonthFilter === null ? "" : undefined}
                                                onClick={() => {
                                                    setLongTermYearFilter(null);
                                                    setLongTermMonthFilter(null);
                                                }}
                                            >
                                                全部
                                            </button>
                                        </div>
                                        {availableYearGroups.length === 0 ? (
                                            <p className="mem-group-empty">没有可分组的时间</p>
                                        ) : availableYearGroups.map(group => (
                                            <div key={group.year} className="mem-group-year-block">
                                                {/* 年份只是分组标题，不是筛选条件：点它不会只显示当年 */}
                                                <span className="mem-group-year-label">
                                                    {group.year}年
                                                </span>
                                                <div className="mem-group-month-grid">
                                                    {group.months.map(month => (
                                                        <button
                                                            key={month}
                                                            type="button"
                                                            className="mem-group-chip"
                                                            data-selected={
                                                                longTermYearFilter === group.year && longTermMonthFilter === month ? "" : undefined
                                                            }
                                                            onClick={() => {
                                                                const isSame = longTermYearFilter === group.year && longTermMonthFilter === month;
                                                                if (isSame) {
                                                                    setLongTermMonthFilter(null);
                                                                } else {
                                                                    setLongTermYearFilter(group.year);
                                                                    setLongTermMonthFilter(month);
                                                                }
                                                            }}
                                                        >
                                                            {formatMonthLabel(month)}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                )}
                {entryMenuId && (
                    <button
                        className="mem-entry-menu-backdrop"
                        aria-label="关闭菜单"
                        onClick={() => setEntryMenuId(null)}
                    />
                )}
                {/* 核心记忆页签的默认内容：当前生效的认知档案（按分类展示、可单条增改删、
                    可更新/重建/看历史版本）。下方原有列表退为旧版只读历史数据。 */}
                {type === "core" && selectedCharId && (
                    <CoreProfilePanel
                        characterId={selectedCharId}
                        characterName={selectedChar?.name ?? "角色"}
                        onChanged={() => {
                            if (selectedCharId) void loadDetailData(selectedCharId);
                            loadCharacterList();
                        }}
                        showNotice={showNotice}
                        actionsRef={coreProfileActionsRef}
                    />
                )}
                {/* 核心记忆页签的空状态由上面的档案面板负责（它自己会说「当前核心记忆为空」），
                    这里不能再补一张「暂无核心记忆」空卡，否则新旧两套文案会同时出现 */}
                {type === "core" && entries.length === 0 ? null : entries.length === 0 ? (
                    <div className="mem-empty-card">
                        <p>{emptyText}</p>
                        <button className="mem-empty-add-btn" onClick={() => openCreateMemoryEditor(type)}>
                            <Plus size={14} />
                            <span>新增{label}</span>
                        </button>
                    </div>
                ) : displayEntries.length === 0 ? (
                    <div className="mem-empty-card">
                        <p>未找到匹配的{label}</p>
                    </div>
                ) : scopedEntries.length === 0 ? (
                    <div className="mem-empty-card">
                        <p>这个分组下没有{label}，换个月份试试</p>
                    </div>
                ) : (
                    visibleEntries.map(entry => {
                        const parsedMeta = extractMemoryStructuredMeta(entry.content);
                        const keywords = Array.isArray(entry.metadata?.keywords) && (entry.metadata.keywords as unknown[]).length > 0
                            ? (entry.metadata.keywords as unknown[]).map(String)
                            : parsedMeta.keywords;
                        const accessCount = typeof entry.accessCount === "number"
                            ? entry.accessCount
                            : (typeof entry.metadata?.accessCount === "number" ? Number(entry.metadata.accessCount) : 0);
                        const importanceVal = Number.isFinite(entry.importance) ? entry.importance : (parsedMeta.importance ?? 0.8);
                        const importanceScore = Math.max(1, Math.min(10, Math.round(importanceVal * 10)));
                        const rawHasVector = Array.isArray(entry.embedding) && entry.embedding.length > 0;
                        const vectorValid = isEntryVectorValid(entry);
                        const dimMismatch = rawHasVector && !vectorValid;
                        const matchScore = searchScoreMap ? searchScoreMap[entry.id] : undefined;
                        const isExpanded = expandedId === entry.id;
                        const cleanBody = stripMemoryStructuredSections(entry.content) || entry.content;
                        const displayMarkdown = isExpanded || cleanBody.length <= 180
                            ? cleanBody
                            : cleanBody.slice(0, 180) + "...";
                        // 被后来的记忆改写过：把被改掉的字句划掉显示，其余部分照旧
                        const supersededSpans = readSupersededSpans(entry);
                        const isSuperseded = isEntrySuperseded(entry);
                        const revisionRatioRaw = entry.metadata?.[REVISION_META_KEYS.ratio];
                        const revisionRatio = typeof revisionRatioRaw === "number" ? revisionRatioRaw : undefined;
                        const revisionWeight = getRevisionWeight(entry);
                        const revisionSourceId = typeof entry.metadata?.[REVISION_META_KEYS.by] === "string"
                            ? String(entry.metadata[REVISION_META_KEYS.by])
                            : "";
                        const hasRevisionSource = revisionSourceId
                            ? entryIdSet.has(revisionSourceId)
                            : false;

                        return (
                            <div
                                key={entry.id}
                                id={`mem-entry-card-${entry.id}`}
                                className={`g-card memory-report-card${entryMenuId === entry.id ? " is-menu-open" : ""}${flashTargetId === entry.id ? " mem-jump-flash" : ""}`}
                                onClick={() => {
                                    if (entryMenuId) {
                                        setEntryMenuId(null);
                                        return;
                                    }
                                    setExpandedId(isExpanded ? null : entry.id);
                                }}
                            >
                                <div className="mem-report-head">
                                    <span
                                        className="ts-11 text-secondary"
                                        style={{
                                            letterSpacing: "0.5px",
                                            display: "flex",
                                            flexDirection: "column",
                                            alignItems: "flex-start",
                                            gap: 1,
                                            textAlign: "left",
                                            lineHeight: 1.5,
                                        }}
                                    >
                                        {formatEntryDateLines(entry).map((line, lineIdx) => (
                                            <span key={lineIdx}>{line}</span>
                                        ))}
                                    </span>
                                    <div className="mem-report-actions">
                                        {typeof matchScore === "number" && (
                                            <span className="mem-stat-pill is-vector-ok" style={{ fontWeight: 700, borderRadius: 5 }}>
                                                匹配度 {Math.round(Math.min(1, matchScore) * 100)}%
                                            </span>
                                        )}
                                        <span
                                            className={`mem-origin-badge ${isManualMemoryEntry(entry) ? "is-manual" : ""}`}
                                            style={{ borderRadius: 5 }}
                                        >
                                            {isManualMemoryEntry(entry) ? "MANUAL" : "AUTO"}
                                        </span>
                                        <div className="mem-entry-menu-wrap">
                                            <button
                                                className="mem-entry-menu-btn"
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    setEntryMenuId(prev => prev === entry.id ? null : entry.id);
                                                }}
                                                title="更多"
                                            >
                                                <MoreHorizontal size={18} />
                                            </button>
                                            {entryMenuId === entry.id && (
                                                <div className="mem-entry-menu" onClick={event => event.stopPropagation()}>
                                                    <button onClick={() => openEditMemoryEditor(entry)}>
                                                        <Edit3 size={13} />
                                                        <span>编辑</span>
                                                    </button>
                                                    <button
                                                        onClick={() => {
                                                            setEntryMenuId(null);
                                                            setResummarizeDialog({
                                                                entry,
                                                                instruction: "",
                                                                isCore: type === "core",
                                                            });
                                                        }}
                                                        disabled={Boolean(resplittingEntryId)}
                                                        title={type === "core"
                                                            ? "回到这条核心记忆所依据的长期记忆与原始对话记录重新提炼，可先写下你希望模型修正的思路（追溯不到依据时会拒绝执行，绝不对着旧结论二次编造）"
                                                            : "回到这条记忆对应的原始对话/事件记录重新总结，可先写下你希望模型修正的思路（没有原文记录时会拒绝执行，绝不对着旧总结二次编造）"}
                                                    >
                                                        <RotateCw size={13} />
                                                        <span>
                                                            {resplittingEntryId === entry.id ? "重新总结中..." : "重新总结"}
                                                        </span>
                                                    </button>

                                                    {/* 清洗按钮只在「确实需要整理」的条目上出现：
                                                        自动总结产出、格式已规范的条目都没有清洗的意义，
                                                        菜单里直接不给这个入口，免得看着像是「每条都得点一下」。 */}
                                                    {type === "long_term" && isLegacyUnorganizedMemory(entry) && (
                                                        <button
                                                            onClick={() => void handleCleanSingleLegacyEntry(entry)}
                                                            disabled={Boolean(cleaningLegacyEntryId) || cleaningAllLegacy}
                                                            title="这条记忆的格式还没归档（长文本/多段落/带日期/缺检索关键词），可以拆条整理"
                                                        >
                                                            <Sparkles size={13} />
                                                            <span>{cleaningLegacyEntryId === entry.id ? "清洗中..." : "清洗格式"}</span>
                                                        </button>
                                                    )}
                                                    {/* 只有一个删除入口：先移进「最近删除」，真删在回收站里做。
                                                        不做「弃用」和「删除」两个按钮——两个都是删，没人愿意点两次才放心。 */}
                                                    <button
                                                        className="is-danger"
                                                        onClick={() => void handleTrashEntry(entry)}
                                                    >
                                                        <Trash2 size={13} />
                                                        <span>删除</span>
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                                <div className="ts-12 leading-[1.7] mem-markdown-body chat-markdown">
                                    {supersededSpans.length > 0 ? (
                                        // 被后来的记忆改写过：划掉改动的字句，其余照常显示。
                                        // 这段不能用 Markdown 渲染——删除线要精确到字，交给纯文本切片。
                                        <span className="mem-superseded-body">
                                            {sliceSupersededText(displayMarkdown, clipSupersededSpans(displayMarkdown, supersededSpans)).map((piece, pieceIdx) =>
                                                piece.superseded ? (
                                                    <del key={pieceIdx} className="mem-superseded-text" title="这段已被后来的记忆改写">{piece.text}</del>
                                                ) : (
                                                    <span key={pieceIdx}>{piece.text}</span>
                                                ),
                                            )}
                                        </span>
                                    ) : (
                                        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>
                                            {displayMarkdown}
                                        </ReactMarkdown>
                                    )}
                                </div>
                                {isSuperseded && (
                                    <div className="mem-superseded-note">
                                        <span>
                                            {entry.metadata?.origin === "core_summary"
                                                ? "已被新一轮核心记忆总结演进接替（仅保留作历史记录）"
                                                : "已被后来的记忆更正"}
                                            {typeof revisionRatio === "number" && revisionRatio > 0
                                                ? ` · 改动约 ${Math.round(revisionRatio * 100)}%`
                                                : ""}
                                            {entry.metadata?.origin !== "core_summary" && revisionWeight < 1
                                                ? ` · 检索权重 ${Math.round(revisionWeight * 100)}%`
                                                : ""}
                                        </span>
                                        {hasRevisionSource && (
                                            <button
                                                type="button"
                                                className="mem-superseded-jump"
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    if (searchQuery) setSearchQuery("");
                                                    if (searchScoreMap) setSearchScoreMap(null);
                                                    setExpandedId(revisionSourceId);
                                                    scrollToAndFlash(`mem-entry-card-${revisionSourceId}`, revisionSourceId);
                                                }}
                                            >
                                                {entry.metadata?.origin === "core_summary"
                                                    ? "查看最新总结"
                                                    : "查看新版本"}
                                            </button>
                                        )}
                                    </div>
                                )}
                                <div className="mem-structured-footer">
                                    <div
                                        className="mem-stats-row"
                                        style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", gap: 10 }}
                                    >
                                        {/* 重要性、访问次数都在最左侧并排，向量化状态单独靠最右 */}
                                        <span className="mem-stat-pill" style={{ background: "transparent", border: "none", padding: 0 }}>
                                            重要性 <strong>{importanceScore}/10</strong>
                                        </span>
                                        <span className="mem-stat-pill" style={{ background: "transparent", border: "none", padding: 0 }}>
                                            访问 <strong>{accessCount}</strong> 次
                                        </span>
                                        {type === "long_term" && (
                                            <span
                                                className={`mem-stat-pill ${vectorValid ? "is-vector-ok" : "is-vector-missing"}`}
                                                style={{ marginLeft: "auto", background: "transparent", border: "none", padding: 0 }}
                                            >
                                                {vectorValid
                                                    ? `● 已向量化(${entry.embedding!.length}d)`
                                                    : dimMismatch
                                                        ? "◐ 维度不符(可重算)"
                                                        : "○ 未向量化"}
                                            </span>
                                        )}
                                    </div>
                                    {keywords.length > 0 && (
                                        <div className="mem-keywords-row">
                                            {keywords.map((kw, idx) => (
                                                <span key={idx} className="mem-keyword-chip" style={{ borderRadius: 5 }}>{kw}</span>
                                            ))}
                                        </div>
                                    )}
                                </div>
                                {/* 核心记忆的原文溯源：这条结论依据的长期记忆 + 它们的原始对话记录 */}
                                {isExpanded && type === "core" && (
                                    <div className="mem-superseded-note" style={{ display: "block" }} onClick={ev => ev.stopPropagation()}>
                                        <div className="ts-11 text-secondary" style={{ fontWeight: 600, marginBottom: 4 }}>
                                            原文溯源{coreProvenance
                                                ? `（依据 ${coreProvenance.totalLongTerm} 条长期记忆 · ${coreProvenance.earliest} ~ ${coreProvenance.latest}）`
                                                : ""}
                                        </div>
                                        {coreProvenanceLoading ? (
                                            <div className="ts-11 text-secondary">正在追溯…</div>
                                        ) : !coreProvenance || coreProvenance.longTermEntries.length === 0 ? (
                                            <div className="ts-11 text-secondary">
                                                追溯不到这条核心记忆所依据的长期记忆（可能已被删除），因此无法对这条执行「重新总结」。
                                            </div>
                                        ) : (
                                            <>
                                                <div className="ts-11 text-secondary" style={{ marginBottom: 2 }}>
                                                    依据的长期记忆（{coreProvenance.longTermEntries.length} 条）：
                                                </div>
                                                <div style={{ maxHeight: 180, overflowY: "auto" }}>
                                                    {coreProvenance.longTermEntries.slice(-30).map(item => (
                                                        <div key={item.id} className="ts-11" style={{ padding: "3px 0", borderTop: "1px solid rgba(128,128,128,.15)" }}>
                                                            <span className="text-secondary" style={{ marginRight: 6 }}>
                                                                [{String(item.metadata?.eventDate ?? item.createdAt.slice(0, 10))}]
                                                            </span>
                                                            <span style={{ opacity: 0.85 }}>
                                                                {(stripMemoryStructuredSections(item.content) || item.content).slice(0, 90)}
                                                                {(stripMemoryStructuredSections(item.content) || item.content).length > 90 ? "…" : ""}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                                <div className="ts-11 text-secondary" style={{ marginTop: 6, marginBottom: 2 }}>
                                                    原始对话/事件记录（{coreProvenance.rawEntries.length} 条）：
                                                </div>
                                                {coreProvenance.rawEntries.length === 0 ? (
                                                    <div className="ts-11 text-secondary">这批长期记忆已无对应的原始记录，只能依据上面的长期记忆正文。</div>
                                                ) : (
                                                    <div style={{ maxHeight: 220, overflowY: "auto" }}>
                                                        {coreProvenance.rawEntries.map((item, idx) => (
                                                            <div key={`${item.id}_${idx}`} className="ts-11" style={{ padding: "3px 0", borderTop: "1px solid rgba(128,128,128,.15)" }}>
                                                                <span className="text-secondary" style={{ marginRight: 6 }}>[{item.sourceApp}]</span>
                                                                <span style={{ whiteSpace: "pre-wrap", opacity: 0.85 }}>{item.content}</span>
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                )}
                                {/* 长期记忆的原文溯源：仅在展开时渲染，同时兼容批次快照与手机原生历史时间线回溯 */}
                                {isExpanded && type === "long_term" && (() => {
                                    const provenance = resolveMemoryProvenance(selectedCharId!, entry);
                                    if (!provenance || provenance.entries.length === 0) {
                                        return (
                                            <div className="mem-superseded-note" style={{ display: "block" }} onClick={ev => ev.stopPropagation()}>
                                                <div className="ts-11 text-secondary">
                                                    原文溯源：未找到该日期对应的原始对话或事件记录（聊天记录可能已清理，无法执行重新总结）。
                                                </div>
                                            </div>
                                        );
                                    }
                                    return (
                                        <div className="mem-superseded-note" style={{ display: "block" }} onClick={ev => ev.stopPropagation()}>
                                            <div className="ts-11 text-secondary" style={{ fontWeight: 600, marginBottom: 4 }}>
                                                原文溯源（共 {provenance.totalEntries} 条原始记录 · {provenance.dayKey}）
                                                {provenance.entries.length < provenance.totalEntries
                                                    ? ` · 展示最近 ${provenance.entries.length} 条`
                                                    : ""}
                                            </div>
                                            <div style={{ maxHeight: 260, overflowY: "auto" }}>
                                                {provenance.entries.map((item, idx) => (
                                                    <div
                                                        key={`${item.id}_${idx}`}
                                                        className="ts-11"
                                                        style={{ padding: "3px 0", borderTop: "1px solid rgba(128,128,128,.15)" }}
                                                    >
                                                        <span className="text-secondary" style={{ marginRight: 6 }}>[{item.sourceApp}]</span>
                                                        <span style={{ whiteSpace: "pre-wrap", opacity: 0.85 }}>{item.content}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    );
                                })()}
                            </div>
                        );
                    })
                )}
                {hiddenCount > 0 && (
                    <div className="mem-pager">
                        <button
                            type="button"
                            className="ui-btn ui-btn-outline mem-pager-more ts-12"
                            onClick={() => setEntryPageLimit(n => n + MEMORY_ENTRY_PAGE_SIZE)}
                        >
                            显示更多（还有 {hiddenCount} 条）
                        </button>
                        <span className="ts-11 text-secondary">
                            已显示 {visibleEntries.length} / {scopedEntries.length} 条
                        </span>
                    </div>
                )}
            </>
        );
    };

    /**
     * 最近删除页：按当前角色隔离，分「已删除」和「被角色修改过」两摞。
     * - 已删除：不再注入 Prompt，可恢复；只有在这里点「彻底删除」才真正 drop，
     *   且删除满 60 天后会自动清理（见 memory-trash 的 purgeExpiredTrashed）。
     * - 被角色修改过：新内容在生效，但保留了修改前快照，可一键还原创。
     */
    const renderTrashTab = () => {
        const bucket = buildTrashBucket([...coreEntries, ...longTermEntries]);
        const { trashed, edited } = bucket;
        const total = trashed.length + edited.length;

        const renderCard = (entry: MemoryEntry, mode: "trashed" | "edited") => {
            const body = (stripMemoryStructuredSections(entry.content) || entry.content).trim();
            const snapshot = mode === "edited" ? readEditSnapshot(entry) : null;
            const actor = readTrashActor(entry);
            const reason = readTrashReason(entry);
            const trashedAt = readTrashedAt(entry);
            // 距自动清理还剩几天（到期会由 loadDetailData 里的清理逻辑真正删掉）
            const remainingDays = mode === "trashed" ? readTrashRemainingDays(entry) : null;
            const typeLabel = entry.type === "core" ? "核心记忆" : "长期记忆";
            // 拆分关系：原条目记着拆成了哪几条，碎片记着从哪条拆出来
            const resplitIntoCount = Array.isArray(entry.metadata?.resplitInto)
                ? (entry.metadata.resplitInto as unknown[]).length
                : 0;
            const resplitFromId = String(entry.metadata?.resplitFrom ?? "");
            const resplitDetached = Boolean(entry.metadata?.resplitDetachedBy);
            const isExpanded = expandedId === entry.id;
            const displayBody = isExpanded || body.length <= 180 ? body : body.slice(0, 180) + "...";
            return (
                <div key={entry.id} className="g-card memory-report-card">
                    <div className="mem-report-head">
                        <span
                            className="ts-11 text-secondary"
                            style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1, lineHeight: 1.5 }}
                        >
                            <span>{typeLabel} · {formatEntryDateLines(entry)[0]}</span>
                            <span>
                                {mode === "trashed"
                                    ? `删除于 ${trashedAt ? formatIsoTimestamp(trashedAt) : "未知时间"} · ${actor === "character" ? "角色" : "用户"}删除`
                                    : `角色改于 ${formatIsoTimestamp(entry.updatedAt)}`}
                                {mode === "trashed" && remainingDays !== null
                                    ? remainingDays > 0
                                        ? ` · 剩 ${remainingDays} 天自动清理`
                                        : " · 即将自动清理"
                                    : ""}
                            </span>
                        </span>
                        <div className="mem-report-actions">
                            <span className="mem-stat-pill" style={{ fontWeight: 700, borderRadius: 5 }}>
                                {mode === "trashed" ? `已删除（${TRASH_RETENTION_DAYS}天内可恢复）` : "角色改过"}
                            </span>
                        </div>
                    </div>
                    {reason && (
                        <div className="ts-11 text-secondary" style={{ padding: "2px 0" }}>
                            理由：{reason}
                        </div>
                    )}
                    {(resplitIntoCount > 0 || resplitFromId || resplitDetached) && (
                        <div className="ts-11 text-secondary" style={{ padding: "2px 0" }}>
                            {resplitIntoCount > 0
                                ? `这条记忆曾派生出 ${resplitIntoCount} 条新总结：点「恢复」会自动撤掉那些新条目，干净回到替换前的原貌。`
                                : "由重总结或拆分产生：恢复原记忆时它会被自动撤掉；单独恢复会与原记忆重复，一般不必恢复。"}
                        </div>
                    )}
                    <div
                        className="ts-13 leading-[1.7]"
                        style={{ cursor: "pointer", whiteSpace: "pre-wrap" }}
                        onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                    >
                        {displayBody}
                    </div>
                    {snapshot && (
                        <div className="mem-superseded-note" style={{ display: "block" }}>
                            <div className="ts-11 text-secondary" style={{ fontWeight: 600, marginBottom: 2 }}>
                                修改前的原文（可还原）
                            </div>
                            <div className="ts-12" style={{ whiteSpace: "pre-wrap", opacity: 0.85 }}>
                                {snapshot.content}
                            </div>
                        </div>
                    )}
                    <div className="mem-structured-footer">
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                            {mode === "trashed" ? (
                                <>
                                    <button
                                        type="button"
                                        className="mem-superseded-jump"
                                        onClick={() => void handleRestoreTrashed(entry)}
                                    >
                                        恢复
                                    </button>
                                    <button
                                        type="button"
                                        className="mem-superseded-jump"
                                        style={{ color: "var(--c-danger, #e5484d)" }}
                                        onClick={() => setConfirmPurgeEntry(entry)}
                                    >
                                        彻底删除
                                    </button>
                                </>
                            ) : (
                                <>
                                    <button
                                        type="button"
                                        className="mem-superseded-jump"
                                        onClick={() => void handleRevertCharacterEdit(entry)}
                                    >
                                        还原到修改前
                                    </button>
                                    <button
                                        type="button"
                                        className="mem-superseded-jump"
                                        onClick={() => void handleTrashEntry(entry)}
                                    >
                                        删除这条
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                </div>
            );
        };

        return (
            <>
                {total === 0 ? (
                    <div className="mem-empty-card">
                        <p>
                            最近删除是空的。角色或你删掉的记忆会先放在这里，可以随时恢复；
                            在这里点「彻底删除」才是真的删掉，超过 {TRASH_RETENTION_DAYS} 天的条目会自动清理。
                        </p>
                    </div>
                ) : (
                    <>
                        {/* 「全部恢复 / 清空回收站」也收进了底部 tab 栏右侧的「+」菜单 */}
                        {trashed.length > 0 && (
                            <>
                                <p className="menu-group-desc mx-2">
                                    已删除（不再参与记忆注入，{trashed.length} 条；删除满 {TRASH_RETENTION_DAYS} 天自动清理）
                                </p>
                                {trashed.map(entry => renderCard(entry, "trashed"))}
                            </>
                        )}
                        {edited.length > 0 && (
                            <>
                                <p className="menu-group-desc mx-2">被角色修改过（新内容仍在生效，{edited.length} 条）</p>
                                {edited.map(entry => renderCard(entry, "edited"))}
                            </>
                        )}
                    </>
                )}
            </>
        );
    };


    // ── Detail View ──
    if (view === "detail" && selectedChar) {
        // 底部「+」菜单要用到的计数：原本散在各页顶部按钮行里，按钮行收进菜单后统一在这里算
        const detailLongTermEntries = longTermEntries.filter(e => !isEntryTrashed(e) && e.metadata?.origin !== "character_reflection");
        const detailLegacyUnorganizedCount = detailLongTermEntries.filter(isLegacyUnorganizedMemory).length;
        const detailLegacyFragmentCount = detailLongTermEntries.filter(isLegacyResplitFragment).length;
        const detailMissingVectorCount = detailLongTermEntries.filter(e => !isEntryVectorValid(e)).length;
        const detailTrashBucket = buildTrashBucket([...coreEntries, ...longTermEntries]);

        return (
            <div className="flex flex-col absolute inset-0 overflow-hidden" style={{ padding: "0 16px" }}>
                {/* Content：顶部留一段空隙，别让第一张卡片的上边线贴着顶部栏的下边线 */}
                <div className="memory-detail-scroll flex-1 overflow-y-auto flex flex-col gap-2 min-h-0" style={{ paddingTop: 12 }}>
                    <MemoryDetailBoundary>
                    {loading ? (
                        <p className="text-center ts-14 mt-10 text-secondary">
                            加载中...
                        </p>
                    ) : activeTab === "short" ? (
                        /* ── Short-term: card view ── */
                        <>
                            <MemoryTimeline
                                events={shortTermEvents}
                                userName={resolveUserIdentity(selectedCharId!)?.name || "用户"}
                            />
                        </>
                    ) : activeTab === "shared" ? (
                        /* ── Shared events: card view ── */
                        sharedEvents.length === 0 ? (
                            <p className="text-center ts-14 mt-10 text-secondary">
                                暂无共享事件。用户发朋友圈或参与群聊后会自动显示。
                            </p>
                        ) : (
                            <MemoryTimeline
                                events={sharedEvents}
                                userName={resolveUserIdentity(selectedCharId!)?.name || "用户"}
                            />
                        )
                    ) : activeTab === "core" ? (
                        renderMemoryEntries("core", coreEntries, "暂无核心记忆。长期记忆累计到设定条数后会自动提炼，也可以手动新增。")
                    ) : activeTab === "trash" ? (
                        renderTrashTab()
                    ) : (
                        /* ── Long-term: Summarized Memories ── */
                        renderMemoryEntries("long_term", longTermEntries, "暂无长期记忆。点击设置页的手动总结，或直接新增一条记忆。")
                    )}
                    </MemoryDetailBoundary>
                </div>

                {/* Bottom tab bar — 短期 | 共享事件 | 长期 | 核心 | 最近删除。
                    胶囊形（两端全圆）、比原来更窄更矮；行最右是圆形「+」，
                    核心 / 长期 / 最近删除顶部那排操作按钮都收在它的菜单里 */}
                <div className="mem-tabbar-row">
                    {/* 菜单打开时的全屏毛玻璃遮罩：盖住内容与 tab 胶囊，
                        只把「+」按钮和它的菜单留在上面；点遮罩即收起菜单（走点外收起的逻辑） */}
                    {tabActionMenuOpen && <div className="mem-tab-mask" aria-hidden="true" />}
                    <div className="mem-tabbar">
                        {([
                            { key: "short" as const, icon: Clock, label: "短期" },
                            { key: "shared" as const, icon: Users, label: "共享事件" },
                            { key: "long" as const, icon: Archive, label: "长期" },
                            { key: "core" as const, icon: Archive, label: "核心" },
                            { key: "trash" as const, icon: Trash2, label: "最近删除" },
                        ]).map(tab => (
                            <button
                                key={tab.key}
                                className={`chat-tab${activeTab === tab.key ? " chat-tab-active" : ""}`}
                                onClick={() => {
                                    setActiveTab(tab.key);
                                    setEntryMenuId(null);
                                    setSearchScoreMap(null);
                                    setTabActionMenuOpen(false);
                                }}
                            >
                                <tab.icon size={18} />
                                <span>{tab.label}</span>
                            </button>
                        ))}
                    </div>
                    {/* 「+」菜单只在这三页有意义（短期 / 共享事件是只读视图，没有操作），
                        那两页整块都不渲染，胶囊自然占满整行 */}
                    {(activeTab === "long" || activeTab === "core" || activeTab === "trash") && (
                    <div className="mem-tabbar-action" ref={tabActionMenuRef}>
                        <button
                            type="button"
                            className="mem-tabbar-plus"
                            onClick={() => setTabActionMenuOpen(open => !open)}
                            aria-expanded={tabActionMenuOpen}
                            aria-label="记忆操作"
                        >
                            <Feather size={20} strokeWidth={1.9} />
                        </button>
                        {tabActionMenuOpen && (
                            <div className="mem-tab-action-menu">
                                {activeTab === "long" && (
                                    <>
                                        <button
                                            type="button"
                                            className="mem-tab-action-item"
                                            onClick={() => { setTabActionMenuOpen(false); openCreateMemoryEditor("long_term"); }}
                                        >
                                            <Plus size={15} strokeWidth={1.8} />
                                            <span>新增长期记忆</span>
                                        </button>
                                        {detailLegacyUnorganizedCount > 0 && (
                                            <button
                                                type="button"
                                                className="mem-tab-action-item"
                                                disabled={cleaningAllLegacy || summarizing}
                                                onClick={() => { setTabActionMenuOpen(false); void handleCleanAllLegacyMemories(); }}
                                            >
                                                <Sparkles size={15} strokeWidth={1.8} />
                                                <span>{cleaningAllLegacy ? `整理中(${cleanLegacyProgress})...` : `整理旧格式记忆(${detailLegacyUnorganizedCount})`}</span>
                                            </button>
                                        )}
                                        {detailLegacyFragmentCount > 0 && (
                                            <button
                                                type="button"
                                                className="mem-tab-action-item"
                                                disabled={cleaningFragments}
                                                onClick={() => { setTabActionMenuOpen(false); void handleCleanLegacyFragments(); }}
                                            >
                                                <Trash2 size={15} strokeWidth={1.8} />
                                                <span>{cleaningFragments ? "清理中..." : `清理旧拆分碎片(${detailLegacyFragmentCount})`}</span>
                                            </button>
                                        )}
                                        {detailMissingVectorCount > 0 && (
                                            <button
                                                type="button"
                                                className="mem-tab-action-item"
                                                disabled={embeddingAll}
                                                onClick={() => { setTabActionMenuOpen(false); void handleBackfillEmbeddings(); }}
                                            >
                                                <Zap size={15} strokeWidth={1.8} />
                                                <span>{embeddingAll ? "向量化中..." : `补全向量(${detailMissingVectorCount})`}</span>
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            className="mem-tab-action-item is-danger"
                                            onClick={() => { setTabActionMenuOpen(false); setConfirmClearAll("long_term"); }}
                                        >
                                            <Trash2 size={15} strokeWidth={1.8} />
                                            <span>全部移入最近删除</span>
                                        </button>
                                    </>
                                )}
                                {activeTab === "core" && (
                                    <>
                                        {/* 核心记忆的入口收在这个羽毛菜单里：更新核心记忆 / 完整重建 / 新增一条认知。
                                            单条认知的编辑、锁定、删除，以及「历史版本」的展开入口都在面板内做。 */}
                                        <button
                                            type="button"
                                            className="mem-tab-action-item"
                                            disabled={!coreProfileActionsRef.current || coreProfileActionsRef.current.busy}
                                            onClick={() => { setTabActionMenuOpen(false); coreProfileActionsRef.current?.update(); }}
                                        >
                                            <Zap size={15} strokeWidth={1.8} />
                                            <span>{coreProfileActionsRef.current?.busyLabel || "更新核心记忆"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="mem-tab-action-item"
                                            disabled={!coreProfileActionsRef.current || coreProfileActionsRef.current.busy}
                                            onClick={() => { setTabActionMenuOpen(false); coreProfileActionsRef.current?.rebuild(); }}
                                        >
                                            <Archive size={15} strokeWidth={1.8} />
                                            {/* 上次重建中途断了 → 这里改成「从头开始重建」（丢进度重来）；
                                                「继续重建」的入口在面板的提示行里 */}
                                            <span>{coreProfileActionsRef.current?.rebuildResumable ? "从头开始重建" : "完整重建"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="mem-tab-action-item"
                                            onClick={() => { setTabActionMenuOpen(false); coreProfileActionsRef.current?.toggleAdd(); }}
                                        >
                                            <Plus size={15} strokeWidth={1.8} />
                                            <span>新增一条认知</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="mem-tab-action-item is-danger"
                                            onClick={() => { setTabActionMenuOpen(false); setConfirmClearAll("core"); }}
                                        >
                                            <Trash2 size={15} strokeWidth={1.8} />
                                            <span>旧版核心记忆全部移入最近删除</span>
                                        </button>
                                    </>
                                )}
                                {activeTab === "trash" && (
                                    detailTrashBucket.trashed.length > 0 ? (
                                        <>
                                            <button
                                                type="button"
                                                className="mem-tab-action-item"
                                                onClick={() => { setTabActionMenuOpen(false); void handleRestoreAllTrashed(detailTrashBucket.trashed); }}
                                            >
                                                <RotateCcw size={15} strokeWidth={1.8} />
                                                <span>全部恢复({detailTrashBucket.trashed.length})</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="mem-tab-action-item is-danger"
                                                onClick={() => { setTabActionMenuOpen(false); setConfirmEmptyTrash(true); }}
                                            >
                                                <Trash2 size={15} strokeWidth={1.8} />
                                                <span>清空回收站({detailTrashBucket.trashed.length})</span>
                                            </button>
                                        </>
                                    ) : (
                                        <p className="mem-tab-action-empty">最近删除里没有可操作的记忆</p>
                                    )
                                )}
                            </div>
                        )}
                    </div>
                    )}
                </div>

                {/* Manual memory editor */}
                {memoryEditor && (() => {
                    const isCore = memoryEditor.type === "core";
                    const isEdit = Boolean(memoryEditor.entry);
                    const hasDrafts = Boolean(memoryEditor.cleanedDrafts && memoryEditor.cleanedDrafts.length > 0);
                    const title = `${isEdit ? "编辑" : "新增"}${isCore ? "核心记忆" : "长期记忆"}`;
                    const placeholder = isCore
                        ? "记录稳定、长期影响角色判断的事实，例如关系身份、重大约定、长期设定。"
                        : "输入单条记忆，或粘贴多段长文本后使用下方「记忆清洗」自动拆分并提取日期。";
                    const contentLength = memoryEditor.content.trim().length;
                    const overLimit = !hasDrafts && contentLength > MANUAL_MEMORY_CONTENT_LIMIT;
                    const canSave = hasDrafts
                        ? memoryEditor.cleanedDrafts!.some(d => d.content.trim().length > 0)
                        : (contentLength > 0 && !overLimit);

                    return (
                        <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => (savingMemory || cleaningManualText) ? undefined : setMemoryEditor(null)}>
                            <div className="modal-sheet mem-edit-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                <div className="modal-header" data-ui="modal-header">
                                    <button
                                        className="modal-header-btn modal-header-btn-muted"
                                        onClick={() => setMemoryEditor(null)}
                                        disabled={savingMemory || cleaningManualText}
                                    >
                                        <X size={18} />
                                    </button>
                                    <h3 className="modal-title">{title}</h3>
                                    <button
                                        className="modal-header-btn modal-header-btn-action"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || cleaningManualText || !canSave}
                                    >
                                        <Check size={18} />
                                    </button>
                                </div>
                                <div className="modal-body mem-edit-body" data-ui="modal-body">
                                    {hasDrafts ? (
                                        <div className="flex flex-col gap-3">
                                            <div className="flex justify-between items-center">
                                                <span className="ts-12 text-secondary">
                                                    已拆分为 <strong>{memoryEditor.cleanedDrafts!.length}</strong> 条独立记忆
                                                </span>
                                                <button
                                                    type="button"
                                                    className="ui-bare-btn ts-12 underline text-secondary"
                                                    disabled={savingMemory}
                                                    onClick={() => setMemoryEditor(prev => prev ? { ...prev, cleanedDrafts: undefined } : prev)}
                                                >
                                                    返回原文本
                                                </button>
                                            </div>
                                            <div className="flex flex-col gap-3" style={{ maxHeight: "48vh", overflowY: "auto", paddingRight: 2 }}>
                                                {memoryEditor.cleanedDrafts!.map((draft, idx) => (
                                                    <div key={idx} className="g-card" style={{ padding: 12, gap: 8 }}>
                                                        <div className="flex justify-between items-center">
                                                            <span className="ts-12 font-bold">第 {idx + 1} 条</span>
                                                            {memoryEditor.cleanedDrafts!.length > 1 && (
                                                                <button
                                                                    type="button"
                                                                    className="ui-bare-btn ts-11 text-secondary"
                                                                    disabled={savingMemory}
                                                                    onClick={() => setMemoryEditor(prev => {
                                                                        if (!prev?.cleanedDrafts) return prev;
                                                                        const next = prev.cleanedDrafts.filter((_, i) => i !== idx);
                                                                        return { ...prev, cleanedDrafts: next.length > 0 ? next : undefined };
                                                                    })}
                                                                >
                                                                    移除此条
                                                                </button>
                                                            )}
                                                        </div>
                                                        <textarea
                                                            className="ui-textarea ts-12"
                                                            style={{ minHeight: 72 }}
                                                            value={draft.content}
                                                            disabled={savingMemory}
                                                            onChange={e => {
                                                                const val = e.target.value;
                                                                setMemoryEditor(prev => {
                                                                    if (!prev?.cleanedDrafts) return prev;
                                                                    const next = [...prev.cleanedDrafts];
                                                                    next[idx] = { ...next[idx], content: val };
                                                                    return { ...prev, cleanedDrafts: next };
                                                                });
                                                            }}
                                                        />
                                                        <div className="flex items-center gap-2" style={{ flexWrap: "wrap" }}>
                                                            <label className="ts-11 text-secondary">事件日期：</label>
                                                            <input
                                                                type="date"
                                                                className="ui-input ts-12"
                                                                style={{ width: "auto", padding: "4px 8px" }}
                                                                value={draft.eventDate}
                                                                disabled={savingMemory}
                                                                onChange={e => {
                                                                    const val = e.target.value;
                                                                    setMemoryEditor(prev => {
                                                                        if (!prev?.cleanedDrafts) return prev;
                                                                        const next = [...prev.cleanedDrafts];
                                                                        next[idx] = { ...next[idx], eventDate: val };
                                                                        return { ...prev, cleanedDrafts: next };
                                                                    });
                                                                }}
                                                            />
                                                            <label className="ts-11 text-secondary" style={{ marginLeft: "auto" }}>
                                                                重要性：{draft.importance}/10
                                                            </label>
                                                            <input
                                                                type="range"
                                                                min={1}
                                                                max={10}
                                                                step={1}
                                                                value={draft.importance}
                                                                disabled={savingMemory}
                                                                style={{ width: 80 }}
                                                                onChange={e => {
                                                                    const val = Number(e.target.value);
                                                                    setMemoryEditor(prev => {
                                                                        if (!prev?.cleanedDrafts) return prev;
                                                                        const next = [...prev.cleanedDrafts];
                                                                        next[idx] = { ...next[idx], importance: val };
                                                                        return { ...prev, cleanedDrafts: next };
                                                                    });
                                                                }}
                                                                className="ui-slider"
                                                            />
                                                        </div>
                                                        <input
                                                            type="text"
                                                            className="ui-input ts-12"
                                                            value={draft.keywordsText}
                                                            placeholder="检索关键词，用顿号或逗号分隔"
                                                            disabled={savingMemory}
                                                            onChange={e => {
                                                                const val = e.target.value;
                                                                setMemoryEditor(prev => {
                                                                    if (!prev?.cleanedDrafts) return prev;
                                                                    const next = [...prev.cleanedDrafts];
                                                                    next[idx] = { ...next[idx], keywordsText: val };
                                                                    return { ...prev, cleanedDrafts: next };
                                                                });
                                                            }}
                                                        />
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    ) : (
                                        <>
                                            <textarea
                                                className="ui-textarea mem-edit-textarea"
                                                value={memoryEditor.content}
                                                placeholder={placeholder}
                                                disabled={savingMemory || cleaningManualText}
                                                onChange={event => {
                                                    const newText = event.target.value;
                                                    setMemoryEditor(prev => {
                                                        if (!prev) return prev;
                                                        const autoDate = !prev.dateTouched ? extractDateFromRawText(newText) : undefined;
                                                        return {
                                                            ...prev,
                                                            content: newText,
                                                            ...(autoDate ? { eventDate: autoDate } : {}),
                                                        };
                                                    });
                                                }}
                                            />
                                            <div className="flex flex-col gap-1">
                                                {/* 记忆清洗做的是「拆条 + 提取日期关键词」，核心记忆是稳定事实的整段总结，用不上 */}
                                                <div className="flex justify-between items-center" style={{ gap: 8, flexWrap: "wrap" }}>
                                                    {!isCore && (
                                                        <button
                                                            type="button"
                                                            className="ui-btn ui-btn-outline py-1.5 px-3 ts-12"
                                                            onClick={() => void handleCleanManualText()}
                                                            disabled={savingMemory || cleaningManualText || !contentLength}
                                                        >
                                                            <Sparkles size={13} className="mr-1" />
                                                            {cleaningManualText ? "清洗中..." : "记忆清洗"}
                                                        </button>
                                                    )}
                                                    <div className={`mem-edit-footer ${overLimit ? "is-over-limit" : ""}`} style={{ margin: 0, marginLeft: "auto" }}>
                                                        <span>{contentLength}/{MANUAL_MEMORY_CONTENT_LIMIT}</span>
                                                    </div>
                                                </div>
                                                {!isCore && (
                                                    <span className="ts-11 text-secondary">
                                                        将调用模型接口自动拆分长文本、提取事件日期与检索关键词，会产生一次 API 调用
                                                    </span>
                                                )}
                                            </div>
                                            <div className="mem-edit-meta-fields">
                                                <div className="mem-edit-field-row" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                                                    <label className="mem-edit-field-label" style={{ margin: 0 }}>
                                                        事件日期
                                                    </label>
                                                    <input
                                                        type="date"
                                                        className="ui-input ts-12"
                                                        style={{ width: "auto", padding: "4px 10px" }}
                                                        value={memoryEditor.eventDate}
                                                        disabled={savingMemory || cleaningManualText}
                                                        onChange={e => setMemoryEditor(prev => prev ? {
                                                            ...prev,
                                                            eventDate: e.target.value,
                                                            dateTouched: true,
                                                        } : prev)}
                                                    />
                                                </div>
                                                <div className="mem-edit-field-row">
                                                    <label className="mem-edit-field-label">重要性：{memoryEditor.importance}/10</label>
                                                    <input
                                                        type="range"
                                                        min={1}
                                                        max={10}
                                                        step={1}
                                                        value={memoryEditor.importance}
                                                        disabled={savingMemory || cleaningManualText}
                                                        onChange={e => setMemoryEditor(prev => prev ? { ...prev, importance: Number(e.target.value) } : prev)}
                                                        className="ui-slider"
                                                    />
                                                </div>
                                                <div className="mem-edit-field-row">
                                                    <label className="mem-edit-field-label">检索关键词</label>
                                                    <input
                                                        type="text"
                                                        className="ui-input ts-12"
                                                        value={memoryEditor.keywordsText}
                                                        placeholder="用顿号或逗号分隔，如：窄门、法语、约定"
                                                        disabled={savingMemory || cleaningManualText}
                                                        onChange={e => setMemoryEditor(prev => prev ? { ...prev, keywordsText: e.target.value } : prev)}
                                                    />
                                                </div>
                                            </div>
                                        </>
                                    )}
                                    <button
                                        className="ui-btn ui-btn-primary mem-edit-save-btn"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || cleaningManualText || !canSave}
                                    >
                                        {savingMemory
                                            ? "保存中..."
                                            : hasDrafts
                                                ? `确认保存 ${memoryEditor.cleanedDrafts!.length} 条记忆`
                                                : "保存记忆"}
                                    </button>
                                </div>
                            </div>
                        </div>
                    );
                })()}

                {/* 重新总结：先写修正思路，再交给模型按原文重新核对 */}
                {resummarizeDialog && (
                    <div
                        className="modal-overlay modal-overlay-bottom"
                        data-ui="modal"
                        onClick={() => { if (!resplittingEntryId) setResummarizeDialog(null); }}
                    >
                        <div className="modal-sheet mem-edit-sheet" data-ui="modal-sheet" onClick={ev => ev.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <button
                                    className="modal-header-btn modal-header-btn-muted"
                                    disabled={Boolean(resplittingEntryId)}
                                    onClick={() => setResummarizeDialog(null)}
                                >
                                    <X size={18} />
                                </button>
                                <h3 className="modal-title">{resummarizeDialog.isCore ? "重新提炼核心记忆" : "重新总结"}</h3>
                                <button
                                    className="modal-header-btn modal-header-btn-action"
                                    disabled={Boolean(resplittingEntryId)}
                                    onClick={() => void handleResplitEntry(resummarizeDialog.entry, resummarizeDialog.instruction)}
                                >
                                    <Check size={18} />
                                </button>
                            </div>
                            <div className="modal-body mem-edit-body" data-ui="modal-body">
                                <div className="ts-12 text-secondary" style={{ whiteSpace: "pre-wrap", opacity: 0.85 }}>
                                    当前记忆：
                                    {(stripMemoryStructuredSections(resummarizeDialog.entry.content) || resummarizeDialog.entry.content).slice(0, 160)}
                                    {(stripMemoryStructuredSections(resummarizeDialog.entry.content) || resummarizeDialog.entry.content).length > 160 ? "…" : ""}
                                </div>
                                <div className="mem-edit-field-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                                    <label className="mem-edit-field-label">修正思路（可留空）</label>
                                    <textarea
                                        className="ui-textarea ts-12"
                                        style={{ minHeight: 96 }}
                                        maxLength={2000}
                                        placeholder={resummarizeDialog.isCore
                                            ? "写清楚这条核心记忆哪里判断偏了、希望模型怎么改。例如：\n· 不要把单次争吵写成关系稳定恶化，那只是一次情绪\n· 角色对工作的执着是他自己的原则，不是为了让用户满意\n· 漏掉了搬去城西这件事，它改变了他对这段关系的打算"
                                            : "写清楚这条记忆哪里总结错了、希望模型怎么改。例如：\n· 他不是女生，全文的「她」都要改成「他」\n· 两件事其实没关系，不要写成因为A所以B\n· 「调侃他扮观音」只是玩笑，不要写成真的扮过"}
                                        value={resummarizeDialog.instruction}
                                        onChange={e => {
                                            const val = e.target.value;
                                            setResummarizeDialog(prev => prev ? { ...prev, instruction: val } : prev);
                                        }}
                                    />
                                    <span className="ts-11 text-secondary">
                                        {resummarizeDialog.isCore
                                            ? "会以最高优先级注入提示词；模型只能依据这条核心记忆当初依据的长期记忆与原始对话记录重写，追溯不到依据时会拒绝执行。旧版本会保留为历史记录，可回看。"
                                            : "会以最高优先级注入提示词；模型仍只能依据原始对话/事件记录改写，不会因为这段要求而编造原文没有的事。"}
                                    </span>
                                </div>
                                <button
                                    className="ui-btn ui-btn-primary mem-edit-save-btn"
                                    disabled={Boolean(resplittingEntryId)}
                                    onClick={() => void handleResplitEntry(resummarizeDialog.entry, resummarizeDialog.instruction)}
                                >
                                    {resplittingEntryId ? "重新总结中..." : "开始重新总结"}
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* 最近删除：清空回收站二次确认（不可恢复） */}
                {confirmEmptyTrash && (
                    <ConfirmDialog
                        title="彻底清空回收站？"
                        message="将把该角色「最近删除」中的所有已删除记忆彻底清除，此操作不可恢复（仍在生效的正常记忆不受影响）。"
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="彻底清空"
                        cancelLabel="取消"
                        onCancel={() => setConfirmEmptyTrash(false)}
                        onConfirm={() => {
                            setConfirmEmptyTrash(false);
                            void handleEmptyTrash();
                        }}
                    />
                )}

                {/* 最近删除：彻底删除二次确认（不可恢复） */}
                {confirmPurgeEntry && (
                    <ConfirmDialog
                        title="彻底删除这条记忆？"
                        message="这一步不可恢复，删掉之后记忆库里不会再留下内容。如果只是不想让它参与记忆注入，点「取消」让它留在「最近删除」里即可。"
                        variant="danger"
                        confirmLabel="彻底删除"
                        cancelLabel="取消"
                        onCancel={() => setConfirmPurgeEntry(null)}
                        onConfirm={() => {
                            const target = confirmPurgeEntry;
                            setConfirmPurgeEntry(null);
                            void handlePurgeTrashed(target);
                        }}
                    />
                )}

                {/* Confirm clear all long-term / core entries */}
                {confirmClearAll && (
                    <ConfirmDialog
                        title="全部移入最近删除？"
                        message={
                            confirmClearAll === "core"
                                ? "该角色的核心记忆会全部移入「最近删除」，随时可以恢复；在「最近删除」里点「彻底删除」才真的删掉，超过 60 天也会自动清理。"
                                : "该角色的长期记忆会全部移入「最近删除」，随时可以恢复；在「最近删除」里点「彻底删除」才真的删掉，超过 60 天也会自动清理。"
                        }
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="全部移入"
                        onConfirm={() => {
                            const targetType = confirmClearAll;
                            setConfirmClearAll(null);
                            void handleClearEntries(targetType);
                        }}
                        onCancel={() => setConfirmClearAll(null)}
                    />
                )}
            </div>
        );
    }

    // ── Settings View ──
    if (view === "settings") {
        const currentPrompt = editingPrompt ?? config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT;
        const currentCorePrompt = editingCorePrompt ?? config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT;
        const isModified = currentPrompt !== (config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT);
        const isDefault = (config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT) === DEFAULT_SUMMARIZATION_PROMPT;
        const isCoreModified = currentCorePrompt !== (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT);
        const isCoreDefault = (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT) === DEFAULT_CORE_MEMORY_PROMPT;

        // 只有确实存在「格式待整理」的条目时才露出这个入口；自动总结的条目不会计入
        const legacyCleanupCount = selectedCharId
            ? longTermEntries.filter(e => !isEntryTrashed(e) && isLegacyUnorganizedMemory(e)).length
            : 0;

        return (
            <div className="page-menu memory-settings-menu">
                {/* Manual summarize */}
                {selectedCharId && (
                    <>
                        <p className="menu-group-desc mx-2">手动操作</p>
                        <div className="menu-group">
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Zap} color={BINDING_ACCENTS.memory} />
                                <div className="menu-label-group">
                                    <span className="menu-label">长期记忆手动总结</span>
                                    <span className="menu-desc">将新产生的事件整理为长期记忆</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={() => setSummarizeRangeOpen(true)}
                                        disabled={summarizing}
                                    >
                                        <Zap size={12} className="mr-1" />
                                        {summarizing ? "处理中..." : "总结"}
                                    </button>
                                </div>
                            </div>
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                                <div className="menu-label-group">
                                    <span className="menu-label">核心记忆手动更新</span>
                                    <span className="menu-desc">用尚未处理的长期记忆增量更新当前核心认知档案</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={handleManualRebuildCore}
                                        disabled={rebuildingCore}
                                    >
                                        <Archive size={12} className="mr-1" />
                                        {rebuildingCore ? "处理中..." : "更新"}
                                    </button>
                                </div>
                            </div>
                            {legacyCleanupCount > 0 && (
                                <div className="menu-item">
                                    <MemorySettingsIcon icon={Sparkles} color={BINDING_ACCENTS.preset} />
                                    <div className="menu-label-group">
                                        <span className="menu-label">整理旧格式记忆（{legacyCleanupCount}）</span>
                                        <span className="menu-desc">把长文本或混杂格式的条目拆分、提取事件日期并补齐向量；自动总结的条目不在处理范围内</span>
                                    </div>
                                    <div className="menu-right">
                                        <button
                                            className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                            onClick={() => void handleCleanAllLegacyMemories()}
                                            disabled={cleaningAllLegacy || summarizing}
                                        >
                                            <Sparkles size={12} className="mr-1" />
                                            {cleaningAllLegacy ? `整理中(${cleanLegacyProgress})` : "一键整理"}
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>

                        {summarizeRangeOpen ? (
                            <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSummarizeRangeOpen(false)}>
                                <div className="modal-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                    <div className="modal-header" data-ui="modal-header">
                                        <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSummarizeRangeOpen(false)}><X size={18} /></button>
                                        <h3 className="modal-title">选择总结范围</h3>
                                        <span style={{ width: 44 }} />
                                    </div>
                                    <div className="modal-body modal-body-tight" data-ui="modal-body">
                                        <div className="menu-group">
                                            {SUMMARIZE_RANGE_OPTIONS.map(option => (
                                                <button
                                                    key={String(option.value)}
                                                    type="button"
                                                    className="menu-item w-full text-left"
                                                    onClick={() => void handleManualSummarize(option.value)}
                                                >
                                                    <div className="menu-label-group">
                                                        <span className="menu-label">{option.label}</span>
                                                        {option.desc ? <span className="menu-desc">{option.desc}</span> : null}
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ) : null}
                    </>
                )}

                {/* Memory source filter — one entry row, full picker lives in a bottom sheet */}
                <p className="menu-group-desc mx-2">记忆来源</p>
                <div className="menu-group">
                    <button type="button" className="menu-item" onClick={() => setSourcePickerOpen(true)}>
                        <MemorySettingsIcon icon={Filter} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">记忆来源</span>
                            <span className="menu-desc">选择哪些内容参与记忆</span>
                        </div>
                        <div className="menu-right">
                            <span className="menu-desc mr-1">{disabledSourceCount === 0 ? "全部开启" : `已关闭 ${disabledSourceCount} 项`}</span>
                            <ChevronRight size={16} />
                        </div>
                    </button>
                </div>

                {sourcePickerOpen ? (
                    <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSourcePickerOpen(false)}>
                        <div className="modal-sheet memory-source-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <span style={{ width: 28 }} />
                                <h3 className="modal-title">记忆来源</h3>
                                <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSourcePickerOpen(false)}><X size={18} /></button>
                            </div>
                            <div className="modal-body modal-body-tight" data-ui="modal-body">
                                <div className="memory-source-chips" style={{ "--chip-accent": BINDING_ACCENTS.memory } as CSSProperties}>
                                    {MEMORY_SOURCE_OPTIONS.map(source => {
                                        const allowed = config.shortTermAllowedSources ?? {};
                                        const isChecked = allowed[source.key] !== false;
                                        return (
                                            <button
                                                key={source.key}
                                                type="button"
                                                className="memory-source-chip"
                                                data-off={isChecked ? undefined : ""}
                                                aria-pressed={isChecked}
                                                onClick={() => {
                                                    const next = {
                                                        ...config,
                                                        shortTermAllowedSources: { ...allowed, [source.key]: !isChecked },
                                                    };
                                                    setConfig(next);
                                                    saveMemoryConfig(next);
                                                }}
                                            >
                                                {source.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}

                {/* Feature toggles */}
                <p className="menu-group-desc mx-2">自动化</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Clock} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆自动总结</span>
                            <span className="menu-desc">每隔一定条数自动将新事件整理为长期记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoSummarizeEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoSummarizeEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆自动更新</span>
                            <span className="menu-desc">每隔一定条数长期记忆，自动增量更新核心记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoBuildCoreEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoBuildCoreEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Search} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">向量召回</span>
                            <span className="menu-desc">通过 Embedding 向量与关键词混合打分，按相关性精筛长期记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.vectorRecallEnabled ?? true} onChange={(v) => {
                                const next = { ...config, vectorRecallEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    {(config.vectorRecallEnabled ?? true) && (
                        <>
                            <MemorySettingsSliderItem
                                icon={Search}
                                color={BINDING_ACCENTS.embedding}
                                label="向量召回上限 (Top-K)"
                                desc="单次最多筛选注入的相关长期记忆条数（注入时先按日期、再按重要性排序）"
                                value={config.vectorRecallTopK ?? 15}
                                min={5}
                                max={50}
                                step={1}
                                onChange={value => {
                                    const next = { ...config, vectorRecallTopK: Math.min(50, Math.max(5, Math.round(value))) };
                                    setConfig(next);
                                    saveMemoryConfig(next);
                                }}
                            />
                            <MemorySettingsSliderItem
                                icon={Filter}
                                color={BINDING_ACCENTS.embedding}
                                label="相关性最低阈值 (%)"
                                desc="混合得分低于此比例的无关记忆将被过滤（重要性 ≥ 9 的重大记忆豁免保底）"
                                value={Math.round((config.vectorMinScore ?? 0.38) * 100)}
                                min={15}
                                max={75}
                                step={5}
                                onChange={value => {
                                    const next = {
                                        ...config,
                                        vectorMinScore: Number((Math.min(75, Math.max(15, Math.round(value))) / 100).toFixed(2)),
                                    };
                                    setConfig(next);
                                    saveMemoryConfig(next);
                                }}
                            />
                        </>
                    )}
                </div>

                {/* Token budget sliders */}
                <p className="menu-group-desc mx-2">控制截断量</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem
                        icon={Users}
                        color={BINDING_ACCENTS.voice}
                        label="短期记忆+最近上下文"
                        desc="聊天历史、朋友圈、群聊与跨应用近期事件截断量"
                        value={config.shortTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.shortTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.shortTermTokenBudget}
                        onChange={value => saveBudget("shortTermTokenBudget", value)}
                    />
                    <button type="button" className="menu-item" onClick={() => setAppBudgetOpen(true)}>
                        <MemorySettingsIcon icon={SlidersHorizontal} color={BINDING_ACCENTS.voice} />
                        <div className="menu-label-group">
                            <span className="menu-label">分应用短期记忆</span>
                            <span className="menu-desc">给某个应用单独设一个截断量，不影响其它应用</span>
                        </div>
                        <div className="menu-right">
                            <span className="menu-desc mr-1">{customAppBudgetCount === 0 ? "全部跟随默认" : `已单独设 ${customAppBudgetCount} 项`}</span>
                            <ChevronRight size={16} />
                        </div>
                    </button>
                    <MemorySettingsSliderItem
                        icon={Archive}
                        color={BINDING_ACCENTS.memory}
                        label="长期记忆"
                        desc="总结记忆注入量"
                        value={config.longTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.longTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.longTermTokenBudget}
                        onChange={value => saveBudget("longTermTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆"
                        desc="高优先级里程碑注入量"
                        value={config.coreMemoryTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.coreMemoryTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.coreMemoryTokenBudget}
                        onChange={value => saveBudget("coreMemoryTokenBudget", value)}
                    />
                </div>

                {appBudgetOpen ? (
                    <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setAppBudgetOpen(false)}>
                        <div className="modal-sheet memory-app-budget-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <span style={{ width: 28 }} />
                                <h3 className="modal-title">分应用短期记忆</h3>
                                <button className="modal-header-btn modal-header-btn-muted" onClick={() => setAppBudgetOpen(false)}><X size={18} /></button>
                            </div>
                            <div className="modal-body" data-ui="modal-body">
                                <p className="memory-app-budget-hint">拖动某一行就变成单独配置，点「跟随默认」再交回上面那个总开关。</p>
                                <div className="memory-app-budget-list" style={{ "--chip-accent": BINDING_ACCENTS.voice } as CSSProperties}>
                                    {SHORT_TERM_BUDGET_APP_KEYS.map(key => (
                                        <MemoryAppBudgetRow
                                            key={key}
                                            label={shortTermBudgetAppLabel(key)}
                                            override={appBudgetOverrides[key]}
                                            fallback={config.shortTermTokenBudget}
                                            min={MEMORY_TOKEN_BUDGET_MIN.shortTermTokenBudget}
                                            max={MEMORY_TOKEN_BUDGET_MAX}
                                            step={MEMORY_TOKEN_BUDGET_STEP.shortTermTokenBudget}
                                            onChange={value => saveAppBudget(key, value)}
                                            onReset={() => saveAppBudget(key, null)}
                                        />
                                    ))}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}

                {/* Summarization interval */}
                <p className="menu-group-desc mx-2">自动总结间隔</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem
                        icon={Clock}
                        color={BINDING_ACCENTS.api}
                        label="总结间隔"
                        desc="每 N 条事件自动触发总结"
                        value={config.summarizationEventInterval ?? 50}
                        min={10}
                        max={200}
                        step={10}
                        onChange={saveInterval}
                    />
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆更新间隔"
                        desc="每 N 条长期记忆自动触发核心记忆更新"
                        value={config.coreSummarizationInterval ?? 5}
                        min={1}
                        max={20}
                        step={1}
                        onChange={saveCoreInterval}
                    />
                </div>

                {/* Summarization Prompt Editor */}
                <p className="menu-group-desc mx-2">长期记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.preset} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆总结提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{events}}"} 记录集合
                            </span>
                        </div>
                        {!isDefault && (
                            <div className="menu-right">
                                <button onClick={handleResetPrompt} className="menu-label menu-label-danger ts-12 underline">
                                    恢复默认
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <textarea
                            value={currentPrompt}
                            onChange={e => setEditingPrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isModified && (
                            <button
                                onClick={handleSavePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Zap size={14} className="mr-1.5" /> 保存提词配置
                            </button>
                        )}
                    </div>
                </div>

                <p className="menu-group-desc mx-2">核心记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆更新提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} / {"{{charName}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{previous}}"} 当前核心档案（含条目 id）、{"{{events}}"} 待处理长期记忆（含 id）。
                                这里只写「认知提炼规则」；JSON 输出协议由程序固定追加，可放心改写语言风格，但请不要删掉 {"{{previous}}"} 与 {"{{events}}"} 占位符。
                            </span>
                        </div>
                        {!isCoreDefault && (
                            <div className="menu-right">
                                <button onClick={handleResetCorePrompt} className="menu-label menu-label-danger ts-12 underline">
                                    恢复默认
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <textarea
                            value={currentCorePrompt}
                            onChange={e => setEditingCorePrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isCoreModified && (
                            <button
                                onClick={handleSaveCorePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Archive size={14} className="mr-1.5" /> 保存核心记忆提词配置
                            </button>
                        )}
                    </div>
                </div>

            </div>
        );
    }

    // ── Character List View ──
    // 版式是「左对齐刊式」：下面 JSX 的书写顺序 = 屏幕上从上到下的顺序，
    // 想让谁在前就把谁往前写，不需要 CSS order / display:contents。
    const pickerToday = new Date();
    const pickerMonth = String(pickerToday.getMonth() + 1).padStart(2, "0");
    const pickerDay = String(pickerToday.getDate()).padStart(2, "0");
    const pickerDateText = pickerToday.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
    const pickerRecordTotal = characters.reduce((s, c) => s + c.shortTermCount + c.coreCount + c.longTermCount, 0);
    const pickedCharName = pickedCharId
        ? characters.find(item => item.character.id === pickedCharId)?.character.name ?? ""
        : "";

    // 选人弹窗里的名单：按拼音首字母（整串拼音）排序，名字与拼音一起算好备用
    const pickerKeyword = charPickerQuery.trim().toLowerCase();
    const pickerRows = characters
        .map(({ character }) => ({
            character,
            pinyinText: charNamePinyin(character.name),
        }))
        .filter(row => !pickerKeyword
            || row.character.name.toLowerCase().includes(pickerKeyword)
            || row.pinyinText.toLowerCase().replace(/\s+/g, "").includes(pickerKeyword.replace(/\s+/g, "")))
        .sort((a, b) => a.pinyinText.toLowerCase().localeCompare(b.pinyinText.toLowerCase(), "en")
            || a.character.name.localeCompare(b.character.name, "zh"));

    return (
        <div className="mem-picker">
            <div className="mem-picker-card">
                {/* ① 刊头：记忆观察员 / 角色数与记录数 / VOL.26 / 当天日期 */}
                <div className="mem-picker-masthead">
                    <span>OBSERVER · 记忆观察员</span>
                    <span>{characters.length} PROFILES · {pickerRecordTotal} RECORDS</span>
                    <span>VOL.26</span>
                    <span>{pickerDateText}</span>
                </div>

                {/* ② ← Back（左）+ 竖排日期 12 / 31（右，点它进记忆设置） */}
                <div className="mem-picker-nav">
                    {onBack ? (
                        <button type="button" className="mem-picker-back" onClick={onBack}>
                            <ArrowLeft size={12} strokeWidth={2} aria-hidden="true" />
                            <span>Back</span>
                        </button>
                    ) : (
                        <span className="mem-picker-back-spacer" />
                    )}
                    {onOpenSettings ? (
                        <button
                            type="button"
                            className="mem-picker-settings"
                            onClick={onOpenSettings}
                            aria-label="记忆设置"
                        >
                            <span className="mem-picker-settings-num">{pickerMonth}</span>
                            <span className="mem-picker-settings-slash">/</span>
                            <span className="mem-picker-settings-num">{pickerDay}</span>
                        </button>
                    ) : null}
                </div>

                {/* ③ 标题块：MEMORY + 副标题 */}
                <div className="mem-picker-heading">
                    <h2 className="mem-picker-heading-title">MEMORY</h2>
                    <p className="mem-picker-heading-sub">Every moment we shared becomes a timeless memory</p>
                </div>

                {/* ④ 封面（3:4，宽 62%，左 7%）。点它弹出选人列表 */}
                <div className="mem-picker-cover-wrap">
                    <button
                        type="button"
                        className="mem-picker-cover-clip"
                        onClick={openCharModal}
                        aria-label="选择要查看记忆的角色"
                    >
                        {(() => {
                            const coverSrc = pickedCharId
                                ? (characters.find(c => c.character.id === pickedCharId)?.character.avatar || "")
                                : (resolveUserIdentity()?.avatarUrl || "");
                            return coverSrc ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                    src={coverSrc}
                                    alt=""
                                    className="mem-picker-cover"
                                    draggable={false}
                                />
                            ) : null;
                        })()}
                    </button>
                </div>

                {/* ⑤ 嘉宾：压在封面左下角。整行就是一颗按钮，前缀和人名写在同一段文字里。
                    前缀随来源变：用户自己手选的 →「本期嘉宾」，沿用上次打开自动预选的 →「上期嘉宾」 */}
                <div className="mem-char-select" data-guest-tone={guestTone ?? undefined}>
                    <button
                        type="button"
                        className={`mem-guest-button${pickedCharName ? "" : " is-placeholder"}`}
                        onClick={openCharModal}
                    >
                        {pickedByUser ? "本期嘉宾" : "上期嘉宾"}：{pickedCharName || "请选择…"}
                    </button>
                </div>

                {/* ⑥ 两行提示语 */}
                <p className="mem-picker-prompt">
                    Whose memory do you want to see?
                    <span className="mem-picker-hint">Tap a card to view</span>
                </p>

                {/* ⑦ 查看按钮 */}
                <div className="mem-picker-action">
                    <button
                        type="button"
                        className="mem-picker-go"
                        disabled={!pickedCharId}
                        onClick={() => pickedCharId && handleSelectChar(loadCharacters().find(c => c.id === pickedCharId)!)}
                    >
                        View their memories
                        <ArrowRight size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                </div>
            </div>

            {/* 选人弹窗：点封面弹出。顶栏「< BACK / OK」→ 搜索框 → 人名列表（按拼音排序） */}
            {charModalOpen ? (
                <div
                    className="modal-overlay modal-overlay-bottom mem-char-overlay"
                    data-ui="modal"
                    onClick={cancelCharModal}
                >
                    <div
                        className="mem-char-sheet"
                        data-ui="modal-sheet"
                        role="dialog"
                        aria-modal="true"
                        aria-label="选择角色"
                        onClick={event => event.stopPropagation()}
                    >
                        <div className="mem-char-modal-head">
                            <button type="button" className="mem-char-back" onClick={cancelCharModal}>
                                <ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" />
                                <span>BACK</span>
                            </button>
                            <button type="button" className="mem-char-ok" onClick={confirmCharModal}>OK</button>
                        </div>

                        {/* 搜索框：方形、8px 圆角、浅灰底、无边框无阴影；空着时内部居中「🔎 + 提示语」 */}
                        <label className="mem-char-search">
                            <input
                                ref={charFieldInputRef}
                                type="text"
                                className="mem-char-search-input"
                                value={charPickerQuery}
                                onChange={event => setCharPickerQuery(event.target.value)}
                                aria-label="检索角色人名"
                            />
                            {charPickerQuery === "" ? (
                                <span className="mem-char-search-placeholder" aria-hidden="true">
                                    <Search size={13} strokeWidth={1.9} />
                                    <span>你想查看谁的记忆呢？</span>
                                </span>
                            ) : null}
                        </label>

                        <div className="mem-char-list" role="listbox" aria-label="角色人名列表">
                            {pickerRows.length === 0 ? (
                                <p className="mem-char-empty">没有匹配的人名</p>
                            ) : (
                                pickerRows.map(({ character, pinyinText }) => (
                                    <button
                                        key={character.id}
                                        type="button"
                                        role="option"
                                        aria-selected={charPickerDraft === character.id}
                                        className={`mem-char-item${charPickerDraft === character.id ? " is-selected" : ""}`}
                                        onClick={() => setCharPickerDraft(character.id)}
                                    >
                                        <span className="mem-char-item-name">{character.name}</span>
                                        {/* 拼音只在被选中的那条显示，其余条目只留人名 */}
                                        {charPickerDraft === character.id ? (
                                            <span className="mem-char-item-pinyin">{pinyinText}</span>
                                        ) : null}
                                    </button>
                                ))
                            )}
                        </div>
                    </div>
                </div>
            ) : null}
        </div>
    );
}
