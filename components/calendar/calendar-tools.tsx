"use client";

// 日历的几个附加界面：备忘录（列表 / 查看 / 编辑）、一键清除、日历知情角色。
// 知情角色的表单也导给了日历设置页（CalendarAccessSection），两处用的是同一份草稿逻辑。
// 版式、文案、交互逐项照搬「用户日历与备忘录增强」插件；类名把插件的
// ucal- 前缀一对一换成 caltool-，方便和插件 CSS 逐条对照。

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft } from "lucide-react";
import {
    clearCalendarMemos,
    clearUserCalendarEvents,
    deleteCalendarMemo,
    loadCalendarExtras,
    normalizeCalendarTodos,
    reportMemoTodosChanged,
    setMemoTodoDone,
    updateCalendarExtras,
    type CalendarMemoPage,
    type CalendarTodo,
} from "@/lib/calendar-extras";
import { formatIsoDate } from "@/lib/calendar-utils";

/** 备忘录待办横幅颜色：插件里的 MEMO_BANNER_COLORS，顺序和文字都一样 */
export const MEMO_BANNER_COLORS: Array<{ key: string; label: string }> = [
    { key: "auto", label: "自动" },
    { key: "blue", label: "蓝" },
    { key: "green", label: "绿" },
    { key: "amber", label: "橙" },
    { key: "rose", label: "粉" },
    { key: "violet", label: "紫" },
    { key: "teal", label: "青" },
    { key: "slate", label: "灰" },
    { key: "lilac", label: "丁香" },
];

export function normalizeMemoBannerColor(value: unknown): string {
    const key = String(value || "auto");
    return MEMO_BANNER_COLORS.some((item) => item.key === key) ? key : "auto";
}

export type TodoReactionMode = "none" | "immediate" | "merge";

export type CalendarToolView =
    | { kind: "memoList" }
    | { kind: "memoView"; memoId: string }
    | { kind: "memoEdit"; memoId: string | null }
    | { kind: "clearMenu" }
    | { kind: "clearRange"; target: "events" | "memos" }
    | { kind: "access" }
    // 纪念日两页在 anniversary-panel.tsx 里渲染（日历页分诊），只是共用一个视图状态
    | { kind: "anniversaryList" }
    | { kind: "anniversaryEdit"; anniversaryId: string | null };

/** 确认框单独一层，叠在当前界面上面：取消后回到原来那页，编辑到一半的内容还在 */
export type CalendarConfirmRequest = {
    title: string;
    message: string;
    confirmText: string;
    onConfirm: () => void;
};

export type CalendarToolCharacter = { id: string; name: string; avatar?: string };

export type CalendarToolNav = {
    go: (view: CalendarToolView | null) => void;
    confirm: (request: CalendarConfirmRequest) => void;
    notify: (message: string) => void;
};

// ── 和插件同一套文本规整 ──

function cleanText(value: unknown, fallback = "", maxLength = 2000): string {
    const text = String(value || "").replace(/\r/g, "").trim().slice(0, maxLength);
    return text || fallback;
}

function fullText(value: unknown, fallback = ""): string {
    const text = String(value || "").replace(/\r/g, "").trim();
    return text || fallback;
}

function oneLine(value: unknown, fallback = "", maxLength = 180): string {
    return cleanText(value, fallback, maxLength).replace(/[\n\t]+/g, " ").replace(/\s{2,}/g, " ");
}

function makeId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatTodoDeadline(todo: CalendarTodo): string {
    if (!todo.dueDate) return "";
    return `${todo.dueDate}${todo.dueTime ? ` ${todo.dueTime}` : " 当天"}`;
}

/** 弹窗右上角那颗键的形态：icon = 圆形图标键（备忘录列表的＋）/ wide = 按内容撑开的文字键（保存） / icons = 一组图标 */
type ToolSheetActionVariant = "icon" | "wide" | "icons";
/** 弹窗标题栏：center = 标题居中（插件原版）；leading = 标题跟着返回键靠左 */
type ToolSheetHeaderAlign = "center" | "leading";

/** 插件 openCalendarModal 那层壳：遮罩 + 居中白卡 + 「‹ 标题 保存」。
 *  返回键回上一层，点遮罩直接关掉，和插件一样。
 *  右上角原来是颗「✓」圆点键，现在默认就是文字键「保存」。
 *  · headerAlign="leading"：标题不再居中，跟着返回键靠左，颜色降一档（备忘录查看 / 编辑两页）；
 *  · actionVariant="wide"：按内容撑开的文字键（保存 / 完成 / DONE）；
 *  · actionVariant="icons"：右上角换成「撤销 / 重做 / 分享 + 圈形三点」那组图标（备忘录查看页）。 */
export function ToolSheet({
    title,
    // 右上角原来是个「✓」圆点键，统一换成按字撑开的「保存」
    actionText = "保存",
    actionLabel = "保存",
    hideAction = false,
    action,
    actionVariant = "wide",
    headerAlign = "center",
    page,
    headerActions,
    hideTitle = false,
    onBack,
    onAction,
    onDismiss,
    children,
}: {
    title: string;
    actionText?: string;
    actionLabel?: string;
    hideAction?: boolean;
    action?: ReactNode;
    actionVariant?: ToolSheetActionVariant;
    headerAlign?: ToolSheetHeaderAlign;
    /** 右上角换成一整组按钮（备忘录列表的「搜索 / ＋」），给了它就不再画默认那颗标题键 */
    headerActions?: ReactNode;
    /** 标题不进顶栏（备忘录列表：大字标题放到内容第一行） */
    hideTitle?: boolean;
    /** 给 CSS 认这一页用的标记（memoList / memoView / memoEdit …） */
    page?: string;
    onBack: () => void;
    onAction?: () => void;
    onDismiss: () => void;
    children: ReactNode;
}) {
    const actionClass = [
        "modal-header-btn modal-header-btn-action",
        actionVariant === "wide" ? "caltool-action-wide" : "",
        actionVariant === "icons" ? "caltool-edit-action" : "",
    ].filter(Boolean).join(" ");
    return (
        <div
            className="modal-overlay calendar-edit-modal-overlay caltool-overlay"
            onClick={(event) => { if (event.target === event.currentTarget) onDismiss(); }}
        >
            <div className="calendar-edit-modal caltool-modal" data-page={page}>
                <div className="modal-header" data-align={headerAlign}>
                    <button type="button" className="modal-header-btn modal-header-btn-muted caltool-back-btn" aria-label="返回" onClick={onBack}>
                        <ChevronLeft className="caltool-back-icon" size={20} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                    {/* 备忘录列表页不要顶栏标题：直接不渲染，顶栏只剩「返回 / 搜索 ＋」 */}
                    {hideTitle ? null : <span className="modal-header-title">{title}</span>}
                    {headerActions ? (
                        <div className="caltool-header-actions">{headerActions}</div>
                    ) : (
                        <button
                            type="button"
                            className={actionClass}
                            aria-label={actionLabel}
                            style={hideAction ? { visibility: "hidden" } : undefined}
                            onClick={onAction}
                        >
                            {/* 文字键走 HeaderTextAction 的字号；图标键原样 */}
                            {action ?? (actionVariant === "wide" ? <HeaderTextAction>{actionText}</HeaderTextAction> : actionText)}
                        </button>
                    )}
                </div>
                <div className="modal-body hide-scrollbar caltool-modal-body">{children}</div>
            </div>
        </div>
    );
}

/** 右上角文字键上的那串字：plain = 完成（15px、跟主文字同色）；
 *  caps = DONE（13px 粗体、拉开字距、降一档灰） */
export function HeaderTextAction({ children, variant = "plain" }: { children: ReactNode; variant?: "plain" | "caps" }) {
    return <span className="caltool-header-text-action" data-variant={variant}>{children}</span>;
}

/** 备忘录查看页右上角：撤销 / 重做 / 分享 三个装饰图标 + 圈形三点（整颗按钮就是「进编辑页」） */
function MemoViewToolCluster() {
    return (
        <span className="caltool-memo-view-tools">
            <span className="caltool-memo-view-tool" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="1 4 1 10 7 10" />
                    <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                </svg>
            </span>
            <span className="caltool-memo-view-tool" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="23 4 23 10 17 10" />
                    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                </svg>
            </span>
            <span className="caltool-memo-view-tool" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 15V3" />
                    <path d="M8 7l4-4 4 4" />
                    <path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
                </svg>
            </span>
            <span className="caltool-memo-view-dots" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.6" />
                    <circle cx="7.8" cy="12" r="1.4" fill="currentColor" />
                    <circle cx="12" cy="12" r="1.4" fill="currentColor" />
                    <circle cx="16.2" cy="12" r="1.4" fill="currentColor" />
                </svg>
            </span>
        </span>
    );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="caltool-field">
            <label className="menu-desc">{label}</label>
            {children}
        </div>
    );
}

/** 待办清单编辑器：插件的 renderTodoEditor（allowDeadline 时每行多一排「截止」）。
 *  除了能勾的待办，还能加要点（•）：只是一条列表项，没有勾也没有截止 */
export function TodoListEditor({
    todos,
    onChange,
    allowDeadline,
}: {
    todos: CalendarTodo[];
    onChange: (todos: CalendarTodo[]) => void;
    allowDeadline: boolean;
}) {
    const listRef = useRef<HTMLDivElement>(null);
    const focusNewRef = useRef(false);
    useEffect(() => {
        if (!focusNewRef.current) return;
        focusNewRef.current = false;
        listRef.current?.lastElementChild?.querySelector<HTMLInputElement>("input[type=text]")?.focus();
    }, [todos.length]);

    const patch = (index: number, next: Partial<CalendarTodo>) => {
        const list = [...todos];
        list[index] = { ...list[index], ...next };
        onChange(list);
    };
    return (
        <>
            <div className="caltool-checklist" ref={listRef}>
                {todos.map((todo, index) => (
                    <div key={todo.id} className="caltool-check-row">
                        {todo.bullet ? (
                            <span className="caltool-bullet-mark" aria-hidden="true">•</span>
                        ) : (
                            <input
                                type="checkbox"
                                checked={todo.done}
                                onChange={(event) => patch(index, { done: event.target.checked })}
                            />
                        )}
                        <input
                            type="text"
                            className="ui-input"
                            value={todo.text}
                            placeholder={todo.bullet ? "要点" : "待办事项"}
                            onChange={(event) => patch(index, { text: event.target.value })}
                        />
                        <button
                            type="button"
                            className="caltool-icon-button"
                            aria-label={todo.bullet ? "删除要点" : "删除待办"}
                            onClick={() => onChange(todos.filter((_, i) => i !== index))}
                        >
                            ×
                        </button>
                        {allowDeadline && !todo.bullet ? (
                            <div className="caltool-deadline-editor">
                                <span className="caltool-deadline-label">截止</span>
                                <input
                                    type="date"
                                    className="ui-input"
                                    aria-label="待办截止日期"
                                    value={todo.dueDate}
                                    onChange={(event) => patch(index, { dueDate: event.target.value })}
                                />
                                <input
                                    type="time"
                                    className="ui-input"
                                    aria-label="待办截止时间"
                                    value={todo.dueTime}
                                    onChange={(event) => patch(index, { dueTime: event.target.value })}
                                />
                            </div>
                        ) : null}
                    </div>
                ))}
            </div>
            <div className="caltool-add-rows">
                {([false, true] as const).map((bullet) => (
                    <button
                        key={bullet ? "bullet" : "todo"}
                        type="button"
                        className="caltool-add-row"
                        onClick={() => {
                            focusNewRef.current = true;
                            onChange([...todos, {
                                id: makeId("todo"), text: "", done: false, dueDate: "", dueTime: "",
                                createdAt: new Date().toISOString(),
                                ...(bullet ? { bullet: true } : {}),
                            }]);
                        }}
                    >
                        {bullet ? "＋ 添加要点" : "＋ 添加待办"}
                    </button>
                ))}
            </div>
        </>
    );
}

/** 插件 MEMO_BANNER_COLORS 那排色板，沿用原生日程编辑器的 calendar-color-swatch */
function BannerColorPicker({ value, onChange }: { value: string; onChange: (key: string) => void }) {
    return (
        <div className="calendar-color-picker caltool-banner-color-picker">
            {MEMO_BANNER_COLORS.map((color) => (
                <button
                    key={color.key}
                    type="button"
                    className={`calendar-color-swatch${color.key === "auto" ? " calendar-color-swatch-auto" : ""}`}
                    data-color={color.key === "auto" ? undefined : color.key}
                    data-active={value === color.key ? "true" : "false"}
                    title={color.label}
                    aria-label={`待办横幅颜色：${color.label}`}
                    onClick={() => onChange(color.key)}
                >
                    {color.key === "auto" ? "自动" : null}
                </button>
            ))}
        </div>
    );
}

// ── 备忘录 ──

function MemoCard({ memo, nav }: { memo: CalendarMemoPage; nav: CalendarToolNav }) {
    const preview = oneLine(memo.body, memo.checklist.map((item) => item.text).filter(Boolean).join(" · ") || "空白备忘录", 120);
    const date = memo.updatedAt
        ? new Date(memo.updatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
        : "";
    return (
        <button type="button" className="caltool-memo-card" onClick={() => nav.go({ kind: "memoView", memoId: memo.id })}>
            <b>{memo.title || "无标题备忘录"}</b>
            <span>{preview}</span>
            <small>{date}</small>
        </button>
    );
}

function MemoList({ nav, close }: { nav: CalendarToolNav; close: () => void }) {
    const all = [...loadCalendarExtras().memos].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    // 搜索：点放大镜收起「备忘录」大字，换成一整行搜索框；
    // 输入后右侧按钮由「取消」变「搜索」，空着点它就是退出搜索。
    const [searchOpen, setSearchOpen] = useState(false);
    const [draft, setDraft] = useState("");
    const [keyword, setKeyword] = useState("");
    const searchRef = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (searchOpen) searchRef.current?.focus();
    }, [searchOpen]);
    const closeSearch = () => {
        setSearchOpen(false);
        setDraft("");
        setKeyword("");
    };
    const applySearch = () => setKeyword(draft.trim());
    const typed = draft.trim().length > 0;
    // 关键词范围：标题 / 正文 / 清单文字
    const matched = keyword
        ? all.filter((memo) => `${memo.title}\n${memo.body}\n${memo.checklist.map((item) => item.text).join("\n")}`
            .toLowerCase().includes(keyword.toLowerCase()))
        : all;
    const memos = matched.filter((memo) => !memo.archived);
    const archived = matched.filter((memo) => memo.archived);
    // 归档的收在最下面，默认折着
    const [archivedOpen, setArchivedOpen] = useState(false);
    return (
        <ToolSheet
            title="备忘录"
            page="memoList"
            hideTitle
            headerActions={(
                <>
                    <button
                        type="button"
                        className="caltool-header-icon-btn"
                        aria-label={searchOpen ? "退出搜索" : "搜索备忘录"}
                        onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
                    >
                        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                            <circle cx="10.5" cy="10.5" r="6.5" />
                            <path d="M15.4 15.4 20 20" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        className="caltool-header-icon-btn"
                        aria-label="新建备忘录"
                        onClick={() => nav.go({ kind: "memoEdit", memoId: null })}
                    >
                        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                            <path d="M12 5v14" />
                            <path d="M5 12h14" />
                        </svg>
                    </button>
                </>
            )}
            onBack={searchOpen ? closeSearch : close}
            onDismiss={close}
        >
            {searchOpen ? (
                <div className="caltool-memo-searchbar">
                    <span className="caltool-memo-search-glyph" aria-hidden="true">
                        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                            <circle cx="10.5" cy="10.5" r="6.5" />
                            <path d="M15.4 15.4 20 20" />
                        </svg>
                    </span>
                    <input
                        ref={searchRef}
                        type="text"
                        className="caltool-memo-search-input"
                        aria-label="搜索笔记"
                        placeholder="搜索笔记"
                        value={draft}
                        enterKeyHint="search"
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key !== "Enter") return;
                            event.preventDefault();
                            if (typed) applySearch();
                            else closeSearch();
                        }}
                    />
                    <button
                        type="button"
                        className="caltool-memo-search-action"
                        onClick={() => (typed ? applySearch() : closeSearch())}
                    >
                        {typed ? "搜索" : "取消"}
                    </button>
                </div>
            ) : (
                <h2 className="caltool-memo-list-title">备忘录</h2>
            )}
            {all.length === 0 ? (
                <div className="caltool-empty">
                    <b>还没有备忘录</b>
                    <span>点右上角 ＋ 新建一页，可以写文字或清单。</span>
                </div>
            ) : keyword && matched.length === 0 ? (
                <div className="caltool-empty">
                    <b>没有找到相关备忘录</b>
                    <span>换个关键词再搜一次，或者点右侧「取消」退出搜索。</span>
                </div>
            ) : memos.length ? (
                <div className="caltool-memo-list">
                    {memos.map((memo) => <MemoCard key={memo.id} memo={memo} nav={nav} />)}
                </div>
            ) : null}
            {archived.length ? (
                <>
                    <button
                        type="button"
                        className="caltool-memo-archive-fold"
                        data-open={archivedOpen ? "true" : undefined}
                        aria-expanded={archivedOpen}
                        onClick={() => setArchivedOpen((open) => !open)}
                    >
                        <span>已归档 · {archived.length}</span>
                        <i aria-hidden="true" />
                    </button>
                    {archivedOpen ? (
                        <div className="caltool-memo-list caltool-memo-list-archived">
                            {archived.map((memo) => <MemoCard key={memo.id} memo={memo} nav={nav} />)}
                        </div>
                    ) : null}
                </>
            ) : null}
        </ToolSheet>
    );
}

function MemoViewer({ memoId, nav, close }: { memoId: string; nav: CalendarToolNav; close: () => void }) {
    const memo = loadCalendarExtras().memos.find((item) => item.id === memoId) ?? null;
    const missing = memo === null;
    useEffect(() => {
        if (!missing) return;
        nav.notify("这页备忘录已经不存在");
        nav.go({ kind: "memoList" });
    }, [missing, nav]);
    if (!memo) return null;
    const checklist = normalizeCalendarTodos(memo.checklist);
    return (
        <ToolSheet
            title="备忘录"
            page="memoView"
            headerAlign="leading"
            actionVariant="icons"
            actionLabel="编辑备忘录"
            action={<MemoViewToolCluster />}
            onBack={() => nav.go({ kind: "memoList" })}
            onDismiss={close}
            onAction={() => nav.go({ kind: "memoEdit", memoId })}
        >
            <h2 className="caltool-memo-view-title">{memo.title || "无标题备忘录"}</h2>
            {memo.body ? <div className="caltool-memo-view-body">{fullText(memo.body)}</div> : null}
            {checklist.length ? (
                <section className="caltool-memo-view-checklist">
                    <label className="menu-desc">清单</label>
                    {checklist.map((todo) => {
                        if (todo.bullet) {
                            return (
                                <div key={todo.id} className="caltool-view-todo is-bullet">
                                    <span className="caltool-bullet-mark" aria-hidden="true">•</span>
                                    <span className="caltool-view-todo-content"><b>{todo.text}</b></span>
                                </div>
                            );
                        }
                        const deadline = formatTodoDeadline(todo);
                        return (
                            <label key={todo.id} className={`caltool-view-todo${todo.done ? " is-done" : ""}`}>
                                <input
                                    type="checkbox"
                                    checked={todo.done}
                                    onChange={(event) => setMemoTodoDone(memo.id, todo.id, event.target.checked)}
                                />
                                <span className="caltool-view-todo-content">
                                    <b>{todo.text}</b>
                                    {deadline ? <small>截止：{deadline}</small> : null}
                                </span>
                            </label>
                        );
                    })}
                </section>
            ) : !memo.body ? (
                <div className="caltool-empty">空白备忘录</div>
            ) : null}
        </ToolSheet>
    );
}

function MemoEditor({ memoId, nav, close }: { memoId: string | null; nav: CalendarToolNav; close: () => void }) {
    const [source] = useState<CalendarMemoPage | null>(
        () => (memoId ? loadCalendarExtras().memos.find((item) => item.id === memoId) ?? null : null),
    );
    const [title, setTitle] = useState(source?.title ?? "");
    const [body, setBody] = useState(source?.body ?? "");
    const [bannerColor, setBannerColor] = useState(() => normalizeMemoBannerColor(source?.bannerColor));
    const [checklist, setChecklist] = useState<CalendarTodo[]>(
        () => normalizeCalendarTodos(source?.checklist).map((todo) => ({ ...todo })),
    );
    const back = () => nav.go(source ? { kind: "memoView", memoId: source.id } : { kind: "memoList" });

    /** 存这页（改了一半就点归档 / 移出归档也一起存下） */
    const persist = (archived: boolean) => {
        const now = new Date().toISOString();
        const memo: CalendarMemoPage = {
            id: source?.id ?? makeId("memo"),
            title: oneLine(title, "无标题备忘录", 200),
            body: fullText(body, ""),
            bannerColor,
            checklist: normalizeCalendarTodos(checklist),
            createdAt: source?.createdAt || now,
            updatedAt: now,
            ...(archived ? { archived: true } : {}),
        };
        const memos = loadCalendarExtras().memos.filter((item) => item.id !== memo.id);
        memos.push(memo);
        updateCalendarExtras({ memos });
        // 编辑时顺手勾掉的待办，也算完成（和插件一样，只看原来就有的那几条）
        if (source) reportMemoTodosChanged(memo, source.checklist);
    };
    const save = () => {
        persist(source?.archived === true);
        nav.notify("备忘录已保存");
        back();
    };
    const toggleArchived = () => {
        const archived = source?.archived !== true;
        persist(archived);
        nav.notify(archived ? "已归档，不再进提示词" : "已移出归档");
        nav.go({ kind: "memoList" });
    };

    return (
        <ToolSheet
            title={source ? "编辑备忘录" : "新增备忘录"}
            page="memoEdit"
            headerAlign="leading"
            actionVariant="wide"
            actionLabel="完成"
            action={<HeaderTextAction variant="caps">DONE</HeaderTextAction>}
            onBack={back}
            onDismiss={close}
            onAction={save}
        >
            <Field label="标题">
                <input type="text" className="ui-input" value={title} placeholder="标题" onChange={(event) => setTitle(event.target.value)} />
            </Field>
            <Field label="正文（可选）">
                <textarea className="ui-textarea" rows={10} value={body} placeholder="写点什么……" onChange={(event) => setBody(event.target.value)} />
            </Field>
            <Field label="待办横幅颜色">
                <BannerColorPicker value={bannerColor} onChange={setBannerColor} />
            </Field>
            <section className="caltool-section">
                <label className="menu-desc">清单</label>
                <div>
                    <TodoListEditor todos={checklist} onChange={setChecklist} allowDeadline />
                </div>
            </section>
            {source ? (
                <button type="button" className="caltool-archive-button" onClick={toggleArchived}>
                    {/* 收纳盒：盖子 + 盒身 + 把手 */}
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="4" width="18" height="4" rx="1" />
                        <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
                        <path d="M10 12h4" />
                    </svg>
                    <span>{source.archived ? "移出归档" : "归档备忘录"}</span>
                </button>
            ) : null}
            {source ? (
                <button
                    type="button"
                    className="caltool-danger-button"
                    onClick={() => nav.confirm({
                        title: "删除备忘录？",
                        message: "这页文字和清单会被删除，无法恢复。",
                        confirmText: "删除",
                        onConfirm: () => {
                            deleteCalendarMemo(source.id);
                            nav.go({ kind: "memoList" });
                        },
                    })}
                >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 6h18" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                        <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                        <line x1="10" y1="11" x2="10" y2="17" />
                        <line x1="14" y1="11" x2="14" y2="17" />
                    </svg>
                    <span>删除备忘录</span>
                </button>
            ) : null}
        </ToolSheet>
    );
}

// ── 一键清除 ──

function ClearOption({ title, description, icon, danger, className, onClick }: {
    title: string; description: string; icon: string; danger?: boolean; className?: string; onClick: () => void;
}) {
    return (
        <button
            type="button"
            className={`caltool-clear-option${danger ? " is-danger" : ""}${className ? ` ${className}` : ""}`}
            onClick={onClick}
        >
            <span className="caltool-clear-symbol">{icon}</span>
            <span className="caltool-clear-copy">
                <b>{title}</b>
                <small>{description}</small>
            </span>
            <span className="caltool-clear-arrow">›</span>
        </button>
    );
}

function clearEvents(nav: CalendarToolNav, start?: string, end?: string): void {
    const count = clearUserCalendarEvents(start, end);
    nav.notify(count ? `已清除 ${count} 条日程` : "所选范围内没有日程");
}

function clearMemos(nav: CalendarToolNav, start?: string, end?: string): void {
    const count = clearCalendarMemos(start, end);
    nav.notify(count ? `已清除 ${count} 页备忘录` : "所选范围内没有备忘录");
}

function ClearMenu({ nav, close }: { nav: CalendarToolNav; close: () => void }) {
    // 插件：点选项先关掉这层，再弹确认框；确认框取消就回到日历
    const ask = (request: CalendarConfirmRequest) => {
        nav.go(null);
        nav.confirm(request);
    };
    return (
        <ToolSheet title="一键清除" hideAction onBack={close} onDismiss={close}>
            <div className="caltool-clear-list">
                <ClearOption title="按日期清除日程" description="手动选择开始与结束日期" icon="日" onClick={() => nav.go({ kind: "clearRange", target: "events" })} />
                <ClearOption title="按日期清除备忘录" description="按备忘录创建日期筛选" icon="记" onClick={() => nav.go({ kind: "clearRange", target: "memos" })} />
                <ClearOption title="清除全部日程" description="保留所有备忘录" icon="日" danger onClick={() => ask({
                    title: "清除全部日程？",
                    message: "全部用户日程、对应备注和待办都会被删除；备忘录会保留。",
                    confirmText: "全部清除",
                    onConfirm: () => clearEvents(nav),
                })} />
                <ClearOption title="清除全部备忘录" description="保留所有日程" icon="记" danger onClick={() => ask({
                    title: "清除全部备忘录？",
                    message: "全部备忘录正文、清单和截止日期都会被删除；日程会保留。",
                    confirmText: "全部清除",
                    onConfirm: () => clearMemos(nav),
                })} />
                <ClearOption title="清除全部日程和备忘录" description="删除用户日历中的全部内容" icon="全" danger onClick={() => ask({
                    title: "清除全部内容？",
                    message: "全部用户日程、日程详情和备忘录都会被删除，无法恢复。",
                    confirmText: "全部清除",
                    onConfirm: () => {
                        const events = clearUserCalendarEvents();
                        const memos = clearCalendarMemos();
                        nav.notify(events || memos ? `已清除 ${events} 条日程、${memos} 页备忘录` : "日历里本来就是空的");
                    },
                })} />
            </div>
        </ToolSheet>
    );
}

function ClearRange({ target, nav, close }: { target: "events" | "memos"; nav: CalendarToolNav; close: () => void }) {
    const [today] = useState(() => formatIsoDate(new Date()));
    const [start, setStart] = useState(today);
    const [end, setEnd] = useState(today);
    const isEvents = target === "events";
    return (
        <ToolSheet
            title={isEvents ? "按日期清除日程" : "按日期清除备忘录"}
            actionLabel="继续清除"
            onBack={() => nav.go({ kind: "clearMenu" })}
            onDismiss={close}
            onAction={() => {
                if (!start || !end || end < start) {
                    nav.notify("请选择正确的开始和结束日期");
                    return;
                }
                nav.go(null);
                nav.confirm({
                    title: "确认清除？",
                    message: isEvents
                        ? `${start} 至 ${end} 的用户日程、日程备注和待办会被删除。`
                        : `${start} 至 ${end} 创建的备忘录会被删除；按创建日期计算。`,
                    confirmText: "清除",
                    onConfirm: () => (isEvents ? clearEvents(nav, start, end) : clearMemos(nav, start, end)),
                });
            }}
        >
            <div className="caltool-clear-date-grid">
                <Field label="开始日期">
                    <input
                        type="date"
                        className="ui-input"
                        value={start}
                        onChange={(event) => {
                            const next = event.target.value;
                            setStart(next);
                            if (end < next) setEnd(next);
                        }}
                    />
                </Field>
                <Field label="结束日期">
                    <input type="date" className="ui-input" value={end} min={start} onChange={(event) => setEnd(event.target.value)} />
                </Field>
            </div>
            <p className="caltool-clear-hint">
                {isEvents ? "日期范围包含开始和结束当天。" : "备忘录按创建日期筛选；待办的截止日期不会改变备忘录的创建日期。"}
            </p>
        </ToolSheet>
    );
}

export function CalendarConfirmSheet({ request, close }: { request: CalendarConfirmRequest; close: () => void }) {
    return (
        <ToolSheet title={request.title} hideAction onBack={close} onDismiss={close}>
            <p className="caltool-confirm-text">{request.message}</p>
            <div className="caltool-confirm-actions">
                <button type="button" className="calendar-block-btn" data-variant="ghost" onClick={close}>取消</button>
                <button
                    type="button"
                    className="calendar-block-btn caltool-confirm-danger"
                    data-variant="primary"
                    onClick={() => { close(); request.onConfirm(); }}
                >
                    {request.confirmText}
                </button>
            </div>
        </ToolSheet>
    );
}

/** 编辑重复系列里的一次、点保存时问范围（插件 openSeriesSaveChoice），叠在编辑框上面 */
export function CalendarSeriesSaveChoice({ onCurrent, onAll, close }: {
    onCurrent: () => void;
    onAll: () => void;
    close: () => void;
}) {
    return (
        <ToolSheet title="保存重复日程" hideAction onBack={close} onDismiss={close}>
            <p className="caltool-series-save-intro">这条日程属于一个重复系列。请选择本次修改的范围。</p>
            <div className="caltool-series-save-list">
                <ClearOption
                    className="caltool-series-save-option"
                    title="仅修改这一次"
                    description="只保存当前这一天，其他日期保持原样"
                    icon="1"
                    onClick={() => { close(); onCurrent(); }}
                />
                <ClearOption
                    className="caltool-series-save-option"
                    title="修改整个重复日程"
                    description="同步修改这个系列已有及之后生成的日程"
                    icon="全"
                    onClick={() => { close(); onAll(); }}
                />
            </div>
        </ToolSheet>
    );
}

// ── 日历知情角色 ──

function normalizeReaction(value: unknown): TodoReactionMode {
    return value === "immediate" || value === "merge" ? value : "none";
}

const REACTION_OPTIONS: Array<[TodoReactionMode, string]> = [
    ["none", "完成待办后：不回应"],
    ["immediate", "完成待办后：立即回应"],
    ["merge", "完成待办后：与下次消息合并"],
];
const REACTION_SHORT: Record<string, string> = { none: "不回应", immediate: "立即回应", merge: "下次合并" };
const WRITE_OPTIONS: Array<[string, string]> = [
    ["allow", "修改权限：可修改"],
    ["deny", "修改权限：不可修改"],
];
const WRITE_SHORT: Record<string, string> = { allow: "可修改", deny: "不可修改" };

/** 插件的紧凑下拉：原生 select 透明铺满（点了照样弹系统选单），上面只显示短标签和一个箭头 */
function CompactAccessSelect({ className, options, shortLabels, value, disabled, onChange }: {
    className: string;
    options: Array<[string, string]>;
    shortLabels: Record<string, string>;
    value: string;
    disabled: boolean;
    onChange: (value: string) => void;
}) {
    return (
        <span className={`caltool-compact-select ${className}`} data-disabled={disabled ? "true" : "false"}>
            <select
                className="ui-select caltool-access-select"
                disabled={disabled}
                value={value}
                onChange={(event) => onChange(event.target.value)}
            >
                {options.map(([optionValue, label]) => <option key={optionValue} value={optionValue}>{label}</option>)}
            </select>
            <span className="caltool-compact-select-display">{shortLabels[value] || value}</span>
            <span className="caltool-compact-select-arrow" aria-hidden="true">⌄</span>
        </span>
    );
}

/** 知情角色的草稿状态：勾选、待办回应方式、修改权限。弹窗版和设置页子页共用一份。 */
function useCalendarAccessDraft() {
    const [initial] = useState(() => loadCalendarExtras());
    // 从没保存过就是谁都没勾（插件原来当成全部允许，所有角色都会看日历、都会发提醒）
    const [selected, setSelected] = useState<Set<string>>(() => new Set(initial.characterAccess ?? []));
    const [reactions, setReactions] = useState<Record<string, TodoReactionMode>>(() => Object.fromEntries(
        Object.entries(initial.todoReactions).map(([id, mode]) => [id, normalizeReaction(mode)]),
    ));
    const [writeAccess, setWriteAccess] = useState<Record<string, boolean>>(() => ({ ...initial.writeAccess }));

    /** 落盘并返回要提示的那句话 */
    const save = () => {
        const current = loadCalendarExtras();
        // 回应方式整张表都留着（取消勾选的角色以后再勾上还是原来的选项），
        // 待回应队列只留仍被允许、且选了「合并」的角色
        const todoCompletionQueue = current.todoCompletionQueue.filter((record) => {
            const characterId = String((record as { characterId?: unknown } | null)?.characterId ?? "");
            return selected.has(characterId) && reactions[characterId] === "merge";
        });
        updateCalendarExtras({ characterAccess: Array.from(selected), todoReactions: reactions, todoCompletionQueue, writeAccess });
        return "角色日历权限、待办回应与修改权限已保存";
    };

    return { selected, setSelected, reactions, setReactions, writeAccess, setWriteAccess, save };
}

type CalendarAccessDraft = ReturnType<typeof useCalendarAccessDraft>;

/** 角色列表本体：全选 / 全不选 + 每个角色一行（勾选 + 待办回应 / 修改权限两个下拉） */
function CalendarAccessList({ characters, draft }: { characters: CalendarToolCharacter[]; draft: CalendarAccessDraft }) {
    const sorted = [...characters].sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN"));
    const { selected, setSelected, reactions, setReactions, writeAccess, setWriteAccess } = draft;
    if (sorted.length === 0) return <div className="caltool-empty">还没有可选择的角色</div>;
    return (
        <>
            <div className="caltool-access-actions">
                <button type="button" className="caltool-text-button" onClick={() => setSelected(new Set(sorted.map((character) => String(character.id))))}>全选</button>
                <button type="button" className="caltool-text-button" onClick={() => setSelected(new Set())}>全不选</button>
            </div>
            <div className="caltool-access-list">
                {sorted.map((character) => {
                    const id = String(character.id);
                    const on = selected.has(id);
                    return (
                        <label key={id} className="caltool-access-row">
                            <span className="caltool-access-avatar">
                                {character.avatar
                                    // eslint-disable-next-line @next/next/no-img-element
                                    ? <img src={character.avatar} alt="" />
                                    : String(character.name || "角").slice(0, 1)}
                            </span>
                            <span className="caltool-access-copy">
                                <span className="caltool-access-name">{character.name || "未命名角色"}</span>
                                <CompactAccessSelect
                                    className="caltool-reaction-control"
                                    options={REACTION_OPTIONS}
                                    shortLabels={REACTION_SHORT}
                                    value={reactions[id] ?? "none"}
                                    disabled={!on}
                                    onChange={(value) => {
                                        const mode = normalizeReaction(value);
                                        setReactions((prev) => ({ ...prev, [id]: mode }));
                                    }}
                                />
                                <CompactAccessSelect
                                    className="caltool-write-control"
                                    options={WRITE_OPTIONS}
                                    shortLabels={WRITE_SHORT}
                                    value={writeAccess[id] === true ? "allow" : "deny"}
                                    disabled={!on}
                                    onChange={(value) => setWriteAccess((prev) => ({ ...prev, [id]: value === "allow" }))}
                                />
                            </span>
                            <input
                                type="checkbox"
                                checked={on}
                                onChange={(event) => {
                                    const checked = event.target.checked;
                                    setSelected((prev) => {
                                        const next = new Set(prev);
                                        if (checked) next.add(id);
                                        else next.delete(id);
                                        return next;
                                    });
                                }}
                            />
                        </label>
                    );
                })}
            </div>
        </>
    );
}

const ACCESS_INTRO = "右侧勾选后，角色可以在聊天与剧情中读取日历并接收临近提醒。两个菜单分别控制待办完成后的回应方式，以及角色能否在私聊中修改日历；修改权限不包含任何删除操作。";

/** 弹窗版：月历页那颗入口键打开的这层 */
function AccessPanel({ characters, nav, close }: { characters: CalendarToolCharacter[]; nav: CalendarToolNav; close: () => void }) {
    const draft = useCalendarAccessDraft();
    return (
        <ToolSheet
            title="日历知情角色"
            actionVariant="wide"
            actionLabel="完成"
            action={<HeaderTextAction>完成</HeaderTextAction>}
            onBack={close}
            onDismiss={close}
            onAction={() => {
                nav.notify(draft.save());
                close();
            }}
        >
            <p className="caltool-access-intro">{ACCESS_INTRO}</p>
            <CalendarAccessList characters={characters} draft={draft} />
        </ToolSheet>
    );
}

/** 设置页里的「日历知情角色」子页：同一份表单，底部一颗保存键，存完回列表 */
export function CalendarAccessSection({
    characters,
    notify,
    onDone,
}: {
    characters: CalendarToolCharacter[];
    notify: (message: string) => void;
    onDone: () => void;
}) {
    const draft = useCalendarAccessDraft();
    return (
        <div className="calendar-access-section">
            <p className="caltool-access-intro">{ACCESS_INTRO}</p>
            <CalendarAccessList characters={characters} draft={draft} />
            <button
                type="button"
                className="calendar-block-btn"
                data-variant="primary"
                onClick={() => {
                    notify(draft.save());
                    onDone();
                }}
            >
                保存
            </button>
        </div>
    );
}

/** 入口：按 view 渲染对应的界面 */
export function CalendarToolModal({
    view,
    nav,
    characters,
}: {
    view: CalendarToolView;
    nav: CalendarToolNav;
    characters: CalendarToolCharacter[];
}) {
    const close = () => nav.go(null);
    switch (view.kind) {
        case "memoList": return <MemoList nav={nav} close={close} />;
        case "memoView": return <MemoViewer key={view.memoId} memoId={view.memoId} nav={nav} close={close} />;
        case "memoEdit": return <MemoEditor key={view.memoId ?? "new"} memoId={view.memoId} nav={nav} close={close} />;
        case "clearMenu": return <ClearMenu nav={nav} close={close} />;
        case "clearRange": return <ClearRange key={view.target} target={view.target} nav={nav} close={close} />;
        case "access": return <AccessPanel characters={characters} nav={nav} close={close} />;
    }
}
