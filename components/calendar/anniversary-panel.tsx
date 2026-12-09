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
  setPinnedAnniversary,
  sortAnniversaries,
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
import { Toggle } from "@/components/ui/form";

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
  const [items] = useState<CalendarAnniversary[]>(() => loadAnniversaries());
  const today = new Date();
  const rows = sortAnniversaries(items, today);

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
            // 点整条进编辑页；右上角那颗图钉只是「已置顶」的标记，
            // 真正开关置顶在编辑弹窗底部的「置顶」里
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
                {/* 只有被置顶的那条显示图钉标记；置顶开关在编辑弹窗里 */}
                {item.pinned ? (
                  <span className="caltool-anniv-pin" aria-label="已置顶">
                    <svg
                      viewBox="0 0 24 24"
                      width="12"
                      height="12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      {/* 垂直图钉：顶部横帽 + 左右对称的钉身 + 竖直向下的针 */}
                      <path d="M9 3h6" />
                      <path d="M10.2 3v6.4L8.5 12h7l-1.7-2.6V3" />
                      <path d="M12 12v9" />
                    </svg>
                  </span>
                ) : null}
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
  // 置顶：全局只能有一条，桌面「纪念日 · 双人头像」组件显示的就是它
  const [pinned, setPinned] = useState(source?.pinned ?? false);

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
    const saved = upsertAnniversary({
      id: source?.id,
      name: trimmed,
      mode,
      date,
      characterId,
      repeat,
      note: note.trim(),
    });
    // 置顶互斥单选：走 setPinnedAnniversary 才会把原来那条一起摘掉
    if (pinned) setPinnedAnniversary(saved.id);
    else if (source?.pinned) setPinnedAnniversary(null);
    nav.notify(pinned ? "纪念日已保存并置顶" : "纪念日已保存");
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

      <Field label="置顶">
        <div className="caltool-anniv-pinrow">
          <span className="caltool-anniv-pinhint">
            置顶后显示在桌面的「纪念日 · 双人头像」组件里；同时只能置顶一条。
          </span>
          <Toggle checked={pinned} onChange={setPinned} />
        </div>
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
