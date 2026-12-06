"use client";

// 日历设置：月历右上角单独的入口。一级是条目列表，点任意一条进它自己的子页，
// 子页返回回到列表，再返回才关掉设置（原来是一页里的五个折叠栏）。
// 条目：经期设置（原来详情页的「周期设置」弹窗）、日历知情角色（原来月历页那颗入口键的
// 弹窗，同一个表单）、读取范围设置、节假日、视图设置、生活节律提示词。中间几栏是原来
// 「用户日历与备忘录增强」插件的那张设置表，字段、文案原样照搬；节假日颜色是色板，
// 对应节假日没开时那行色板隐藏。「生活节律提示词」是覆盖「AI 生成作息」那条指令的文本框，留空即内置。
// 配色用日历自己的那套（--c-calendar-*），和经期设置、日历主题一致。

import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { PageShell } from "@/components/ui/page-shell";
import { Toggle } from "@/components/ui/form";
import { normalizeCalendarConfig, type CalendarConfig } from "@/lib/calendar-storage";
import { buildDefaultRoutinePrompt, ROUTINE_PROMPT_NAME_TOKEN } from "@/lib/calendar-engine";
import { CalendarAccessSection, MEMO_BANNER_COLORS, type CalendarToolCharacter } from "./calendar-tools";

type NumberKey = "nearMinutes" | "futureDays" | "maxEvents";

const BANNER_KEYS = new Set(MEMO_BANNER_COLORS.map((color) => color.key));

function Row({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span className="menu-label">{label}</span>
            {description && <span className="menu-desc">{description}</span>}
            {children}
        </div>
    );
}

function ToggleRow({ label, description, checked, onChange }: {
    label: string;
    description?: string;
    checked: boolean;
    onChange: (value: boolean) => void;
}) {
    return (
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div className="menu-label-group">
                <span className="menu-label">{label}</span>
                {description && <span className="menu-desc">{description}</span>}
            </div>
            <Toggle checked={checked} onChange={onChange} />
        </div>
    );
}

function HolidayColorPicker({ label, value, onChange }: { label: string; value: string; onChange: (key: string) => void }) {
    const current = BANNER_KEYS.has(value) ? value : "auto";
    return (
        <div className="calendar-color-picker caltool-settings-color-picker">
            {MEMO_BANNER_COLORS.map((color) => (
                <button
                    key={color.key}
                    type="button"
                    className={`calendar-color-swatch${color.key === "auto" ? " calendar-color-swatch-auto" : ""}`}
                    data-color={color.key === "auto" ? undefined : color.key}
                    data-active={current === color.key ? "true" : "false"}
                    title={color.label}
                    aria-label={`${label}：${color.label}`}
                    onClick={() => onChange(color.key)}
                >
                    {color.key === "auto" ? "自动" : null}
                </button>
            ))}
        </div>
    );
}

export type CalendarSettingsSection = "period" | "access" | "scope" | "holiday" | "view" | "routine";

/** 一级列表的顺序、标题、副标题 */
const SECTION_ENTRIES: Array<{ key: CalendarSettingsSection; title: string; description: string }> = [
    { key: "period", title: "经期设置", description: "周期参数、记录与预测" },
    { key: "access", title: "日历知情角色", description: "哪些角色能读取日历、接收提醒、修改日程" },
    { key: "scope", title: "读取范围设置", description: "读取范围、提醒时机与条数上限" },
    { key: "holiday", title: "节假日", description: "中国法定节日与 Ontario 公共假日" },
    { key: "view", title: "视图设置", description: "日历每周起始日" },
    { key: "routine", title: "生活节律提示词", description: "AI 生成作息时发送的指令" },
];

/** 「AI 生成作息」提示词编辑器：改的是发出去的那整段指令，留空就回到内置那份 */
function RoutinePromptEditor({ value, onChange }: { value: string; onChange: (next: string) => void }) {
    // 输入过程留在本地，失焦才落盘——和上面数字输入一个思路，别每敲一个字写一次存储
    const [draft, setDraft] = useState(value);
    const commit = (next: string) => {
        setDraft(next);
        onChange(next);
    };
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <textarea
                className="ui-input caltool-settings-full-input"
                style={{ minHeight: 200, resize: "vertical", lineHeight: 1.6, fontSize: 13 }}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                    if (draft !== value) onChange(draft);
                }}
                placeholder="留空：使用内置提示词"
                spellCheck={false}
            />
            <div style={{ display: "flex", gap: 8 }}>
                <button
                    type="button"
                    className="calendar-block-btn"
                    data-variant="ghost"
                    onClick={() => commit(buildDefaultRoutinePrompt())}
                >
                    填入内置提示词
                </button>
                <button
                    type="button"
                    className="calendar-block-btn"
                    data-variant="ghost"
                    onClick={() => commit("")}
                >
                    清空（恢复内置）
                </button>
            </div>
        </div>
    );
}

export function CalendarSettingsPage({
    config,
    onChange,
    onBack,
    periodSection,
    characters = [],
    onNotice,
    initialSection = null,
}: {
    config: CalendarConfig;
    onChange: (next: CalendarConfig) => void;
    onBack: () => void;
    /** 经期设置子页的内容（状态在日历页里） */
    periodSection: ReactNode;
    /** 「日历知情角色」子页用的角色列表 */
    characters?: CalendarToolCharacter[];
    onNotice?: (message: string) => void;
    /** 一进来就进哪个子页（详情页的周期设置按钮直接打开经期设置） */
    initialSection?: CalendarSettingsSection | null;
}) {
    const set = (patch: Partial<CalendarConfig>) => onChange(normalizeCalendarConfig({ ...config, ...patch }));
    /** null = 停在一级列表；其余 = 正在看的那个子页 */
    const [current, setCurrent] = useState<CalendarSettingsSection | null>(initialSection ?? null);

    const numberField = (key: NumberKey) => (
        <input
            // 失焦才保存，和插件设置页一样；存进去会被夹到合法范围，key 跟着值变好让框里显示夹过的数
            key={`${key}:${config[key]}`}
            className="ui-input caltool-settings-full-input"
            type="number"
            inputMode="numeric"
            defaultValue={config[key]}
            onBlur={(event) => set({ [key]: Number(event.target.value) || 0 } as Partial<CalendarConfig>)}
        />
    );

    /** 各子页的内容。字段、文案和旧版折叠栏里一模一样，只是外壳换成了独立页面 */
    const sectionBody = (key: CalendarSettingsSection): ReactNode => {
        switch (key) {
            case "period":
                return periodSection;
            case "access":
                return (
                    <CalendarAccessSection
                        characters={characters}
                        notify={(message) => onNotice?.(message)}
                        onDone={() => setCurrent(null)}
                    />
                );
            case "scope":
                return (
                    <>
                        <Row label="角色读取范围">
                            <select
                                className="ui-select"
                                value={config.scope}
                                onChange={(event) => set({ scope: event.target.value as CalendarConfig["scope"] })}
                            >
                                <option value="chat_and_story">聊天 + 群聊 + 剧情</option>
                                <option value="chat_only">仅聊天与群聊</option>
                                <option value="story_only">仅剧情</option>
                            </select>
                        </Row>
                        <Row
                            label="提前提醒分钟数"
                            description="进入日程开始/待办截止前 N 分钟后，每个获准角色只主动提醒一次；全天未完成待办按当天 24:00 计算。0 为关闭，范围 0–1440。"
                        >
                            {numberField("nearMinutes")}
                        </Row>
                        <Row label="读取未来天数" description="今天至未来 N 天，范围 1–31。带截止日期的备忘录待办也使用这个范围。">
                            {numberField("futureDays")}
                        </Row>
                        <Row label="每轮最多日程数" description="限制提示词长度，范围 1–150。">
                            {numberField("maxEvents")}
                        </Row>
                        <ToggleRow
                            label="包含今天已结束日程"
                            checked={config.includePastToday}
                            onChange={(value) => set({ includePastToday: value })}
                        />
                    </>
                );
            case "holiday":
                return (
                    <>
                        <ToggleRow
                            label="中国法定节日"
                            description="纯离线按现行法定节日本日与农历计算；不含每年另行公布的调休、补班安排。"
                            checked={config.chinaHolidays}
                            onChange={(value) => set({ chinaHolidays: value })}
                        />
                        <ToggleRow
                            label="Ontario 公共假日"
                            description="纯离线计算 Ontario 九个法定公共假日的实际日期。"
                            checked={config.ontarioHolidays}
                            onChange={(value) => set({ ontarioHolidays: value })}
                        />
                        {config.chinaHolidays ? (
                            <Row label="中国节假日横幅颜色" description="选择中国节假日在日历详情页中的 Banner 颜色。">
                                <HolidayColorPicker
                                    label="中国节假日横幅颜色"
                                    value={config.chinaHolidayColor}
                                    onChange={(key) => set({ chinaHolidayColor: key })}
                                />
                            </Row>
                        ) : null}
                        {config.ontarioHolidays ? (
                            <Row label="Ontario 节假日横幅颜色" description="选择 Ontario 节假日在日历详情页中的 Banner 颜色。">
                                <HolidayColorPicker
                                    label="Ontario 节假日横幅颜色"
                                    value={config.ontarioHolidayColor}
                                    onChange={(key) => set({ ontarioHolidayColor: key })}
                                />
                            </Row>
                        ) : null}
                    </>
                );
            case "view":
                return (
                    <Row label="日历每周起始日" description="只调整日历的显示顺序，不改变日程日期。">
                        <select
                            className="ui-select"
                            value={config.weekStartDay}
                            onChange={(event) => set({ weekStartDay: event.target.value === "sunday" ? "sunday" : "monday" })}
                        >
                            <option value="monday">周一</option>
                            <option value="sunday">周日</option>
                        </select>
                    </Row>
                );
            case "routine":
                return (
                    <>
                        <Row
                            label="AI 生成作息时发送的提示词"
                            description={`留空则使用内置提示词；填写后整段替换内置内容（预设、世界书、人设等仍会照常拼在前面，这里只是最后那一条指令）。${ROUTINE_PROMPT_NAME_TOKEN} 会替换为角色名。`}
                        >
                            <RoutinePromptEditor
                                value={config.routinePrompt || ""}
                                onChange={(next) => set({ routinePrompt: next })}
                            />
                        </Row>
                        <span className="menu-desc">
                            注意：生成结果要靠固定格式解析（每行 6 段：类型|开始时间|结束时间|地点|事项|备注，「类型」填「工作日」或「节假日」）。
                            自定义时请保留这段格式说明，否则生成结果无法入库。
                        </span>
                    </>
                );
        }
    };

    // 日历外壳是 flex 列布局，page-shell 自带 position: relative，直接放进去只会占半屏；
    // 外面套一层铺满的底
    if (current) {
        // 子页：标题栏就是这一项的名字，返回先回到列表
        const entry = SECTION_ENTRIES.find((item) => item.key === current);
        return (
            <div className="calendar-settings-layer">
                <PageShell title={entry?.title ?? "日历设置"} onBack={() => setCurrent(null)}>
                    <div className="calendar-settings-body calendar-settings-subpage">{sectionBody(current)}</div>
                </PageShell>
            </div>
        );
    }

    return (
        <div className="calendar-settings-layer">
            <PageShell title="日历设置" onBack={onBack}>
                {/* 已经是单独一页了，内容直接铺在页面上，不再垫一层圆角卡片；一级用条目列表 */}
                <div className="calendar-settings-body calendar-settings-list">
                    {SECTION_ENTRIES.map((entry) => (
                        <button
                            key={entry.key}
                            type="button"
                            className="calendar-settings-entry"
                            onClick={() => setCurrent(entry.key)}
                        >
                            <span className="calendar-settings-entry-copy">
                                <span className="calendar-settings-entry-title">{entry.title}</span>
                                <span className="calendar-settings-entry-desc">{entry.description}</span>
                            </span>
                            <ChevronRight size={17} className="calendar-settings-entry-arrow" aria-hidden="true" />
                        </button>
                    ))}
                </div>
            </PageShell>
        </div>
    );
}
