"use client";

// 日历的「纪念日」两页：列表页（弹窗）+ 设置页（弹窗）。
// 版式沿用日历其它弹窗（caltool-*），标题栏就是「‹ 纪念日 添加」那一套。
// 列表条目：白底、8px 圆角，左边一行「名称 + 还有/已经」，右边「N天」（数字加粗放大、「天」跟名称同号不加粗）。

import { useState } from "react";
import { formatIsoDate } from "@/lib/calendar-utils";
import {
  ANNIVERSARY_MODES,
  ANNIVERSARY_REPEATS,
  deleteAnniversary,
  describeAnniversary,
  loadAnniversaries,
  parseAnniversaryDate,
  sortAnniversaries,
  toggleAnniversaryPin,
  upsertAnniversary,
  type AnniversaryMode,
  type AnniversaryRepeat,
  type CalendarAnniversary,
} from "@/lib/calendar-anniversary";
import {
  Field,
  HeaderTextAction,
  ToolSheet,
  type CalendarToolCharacter,
  type CalendarToolNav,
} from "./calendar-tools";

export type AnniversaryToolView =
  | { kind: "anniversaryList" }
  | { kind: "anniversaryEdit"; anniversaryId: string | null };

/** 给日历页分诊用：这两页不在 CalendarToolModal 里，由 AnniversaryModal 自己渲染 */
export function isAnniversaryView(view: { kind: string }): view is AnniversaryToolView {
  return view.kind === "anniversaryList" || view.kind === "anniversaryEdit";
}

/** 条目里那行灰字：2024-03-08 → 2024年3月8日；每年重复的再带一句「每年」 */
function formatAnniversaryDate(value: string): string {
  const date = parseAnniversaryDate(value);
  if (!date) return value || "日期未设置";
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function AnniversaryList({ nav, close }: { nav: CalendarToolNav; close: () => void }) {
  // 每次进这一页重新读（编辑页存完回来要能看到新的一条）
  const [items, setItems] = useState<CalendarAnniversary[]>(() => loadAnniversaries());
  const today = new Date();
  const rows = sortAnniversaries(items, today);

  // 图钉是互斥单选：点某条置顶时，原来那条自动摘下（桌面组件只显示一条）
  const handleTogglePin = (id: string) => {
    const pinned = toggleAnniversaryPin(id);
    setItems(loadAnniversaries());
    nav.notify(pinned ? "已置顶，桌面组件显示这一条" : "已取消置顶");
  };

  return (
    <ToolSheet
      title="纪念日"
      page="anniversaryList"
      actionVariant="wide"
      actionLabel="添加"
      action={<HeaderTextAction>添加</HeaderTextAction>}
      onBack={close}
      onDismiss={close}
      onAction={() => nav.go({ kind: "anniversaryEdit", anniversaryId: null })}
    >
      {rows.length === 0 ? (
        <div className="caltool-empty">
          <span>暂无纪念日，点击右上角“添加”设置</span>
        </div>
      ) : (
        <div className="caltool-anniv-list">
          {rows.map((item) => {
            const summary = describeAnniversary(item, today);
            // 条目本身是可点区域（进编辑页）；右上角的图钉是独立按钮，
            // 所以外层不能再是 <button>（按钮不能嵌套按钮）
            return (
              <div
                key={item.id}
                className="caltool-anniv-item"
                data-pinned={item.pinned ? "true" : undefined}
                role="button"
                tabIndex={0}
                onClick={() => nav.go({ kind: "anniversaryEdit", anniversaryId: item.id })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    nav.go({ kind: "anniversaryEdit", anniversaryId: item.id });
                  }
                }}
              >
                <button
                  type="button"
                  className="caltool-anniv-pin"
                  data-active={item.pinned ? "true" : undefined}
                  title={item.pinned ? "取消置顶" : "置顶到桌面组件"}
                  aria-label={item.pinned ? "取消置顶" : "置顶到桌面组件"}
                  aria-pressed={item.pinned ? true : false}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleTogglePin(item.id);
                  }}
                >
                  {/* 图钉：置顶那条填充实心，其余是灰色描边 */}
                  <svg
                    viewBox="0 0 24 24"
                    width="13"
                    height="13"
                    fill={item.pinned ? "currentColor" : "none"}
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    {item.pinned ? (
                      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    ) : (
                      <>
                        <path d="M12 17v5" />
                        <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                      </>
                    )}
                  </svg>
                </button>
                <span className="caltool-anniv-copy">
                  {/* 第一行：名称 + 还有/已经；第二行：灰色小字日期 */}
                  <span className="caltool-anniv-line">
                    <span className="caltool-anniv-name">{item.name || "纪念日"}</span>
                    <span className="caltool-anniv-word">{summary ? summary.word : "还有"}</span>
                  </span>
                  <span className="caltool-anniv-date">{formatAnniversaryDate(item.date)}</span>
                </span>
                <span className="caltool-anniv-days">
                  <i>{summary ? summary.days : "—"}</i>
                  <em>天</em>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </ToolSheet>
  );
}

function AnniversaryEditor({
  anniversaryId,
  characters,
  nav,
  close,
}: {
  anniversaryId: string | null;
  characters: CalendarToolCharacter[];
  nav: CalendarToolNav;
  close: () => void;
}) {
  const [source] = useState<CalendarAnniversary | null>(
    () => (anniversaryId ? loadAnniversaries().find((item) => item.id === anniversaryId) ?? null : null),
  );
  const [name, setName] = useState(source?.name ?? "");
  const [mode, setMode] = useState<AnniversaryMode>(source?.mode ?? "countdown");
  const [date, setDate] = useState(source?.date ?? formatIsoDate(new Date()));
  const [characterId, setCharacterId] = useState(source?.characterId ?? "");
  // 新建时默认「不重复」：多数人记的是「已经过了多少天」这种一次性累计，
  // 默认每年重复会让正数模式只算最近一次周年，天数被截断
  const [repeat, setRepeat] = useState<AnniversaryRepeat>(source?.repeat ?? "none");
  const [note, setNote] = useState(source?.note ?? "");

  const back = () => nav.go({ kind: "anniversaryList" });

  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      nav.notify("请填写纪念日名称");
      return;
    }
    if (!date) {
      nav.notify("请选择时间");
      return;
    }
    upsertAnniversary({
      id: source?.id,
      name: trimmed,
      mode,
      date,
      characterId,
      repeat,
      note: note.trim(),
    });
    nav.notify("纪念日已保存");
    back();
  };

  return (
    <ToolSheet
      title={source ? "编辑纪念日" : "添加纪念日"}
      page="anniversaryEdit"
      actionVariant="wide"
      actionLabel="保存"
      action={<HeaderTextAction>保存</HeaderTextAction>}
      onBack={back}
      onDismiss={close}
      onAction={save}
    >
      <Field label="纪念日名称">
        <input
          type="text"
          className="ui-input"
          value={name}
          placeholder="比如：在一起的日子"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>

      <Field label="正数 / 倒数">
        <div className="caltool-anniv-seg">
          {ANNIVERSARY_MODES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="caltool-anniv-seg-btn"
              data-active={mode === value ? "true" : undefined}
              onClick={() => setMode(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </Field>

      <Field label="时间">
        <input
          type="date"
          className="ui-input"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </Field>

      <Field label="相关角色（可不设置）">
        <select
          className="ui-select"
          value={characterId}
          onChange={(event) => setCharacterId(event.target.value)}
        >
          <option value="">不设置</option>
          {[...characters]
            .sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN"))
            .map((character) => (
              <option key={character.id} value={character.id}>
                {character.name || "未命名角色"}
              </option>
            ))}
        </select>
      </Field>

      <Field label="重复">
        <select
          className="ui-select"
          value={repeat}
          onChange={(event) => setRepeat(event.target.value === "none" ? "none" : "yearly")}
        >
          {ANNIVERSARY_REPEATS.map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </Field>

      <Field label="备注（可为空）">
        <textarea
          className="ui-textarea"
          rows={4}
          value={note}
          placeholder="想记的细节……"
          onChange={(event) => setNote(event.target.value)}
        />
      </Field>

      {source ? (
        <button
          type="button"
          className="caltool-danger-button"
          onClick={() => nav.confirm({
            title: "删除这条纪念日？",
            message: `「${source.name || "纪念日"}」会被删除，无法恢复。`,
            confirmText: "删除",
            onConfirm: () => {
              deleteAnniversary(source.id);
              nav.notify("纪念日已删除");
              back();
            },
          })}
        >
          <span>删除纪念日</span>
        </button>
      ) : null}
    </ToolSheet>
  );
}

/** 入口：按 view 渲染列表页或设置页 */
export function AnniversaryModal({
  view,
  nav,
  characters,
}: {
  view: AnniversaryToolView;
  nav: CalendarToolNav;
  characters: CalendarToolCharacter[];
}) {
  const close = () => nav.go(null);
  if (view.kind === "anniversaryEdit") {
    return (
      <AnniversaryEditor
        key={view.anniversaryId ?? "new"}
        anniversaryId={view.anniversaryId}
        characters={characters}
        nav={nav}
        close={close}
      />
    );
  }
  return <AnniversaryList nav={nav} close={close} />;
}
