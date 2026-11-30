"use client";

import { useMemo, useState } from "react";
import {
  mdiAccount,
  mdiClockOutline,
  mdiCommentOutline,
  mdiDotsHorizontal,
  mdiHeart,
  mdiHeartOutline,
  mdiMapMarkerOutline,
} from "@mdi/js";

import type { UserIdentity } from "@/components/settings/user-identity";
import type { DiaryEntry, DiaryEntryBlock } from "@/lib/diary-entry-types";
import { DiaryBrandHeader, type DiaryBrandView } from "./diary-brand-header";

/** mdi 标准图形，24 格视框、纯色填充 */
function MdiIcon({ path, size = 16 }: { path: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/** 把一块摊成纯文本：个人主页只显示文字版 */
function blockText(block: DiaryEntryBlock): string {
  switch (block.type) {
    case "paragraph":
    case "quote":
      return block.text;
    case "correction":
      return [block.text, block.replacement].filter(Boolean).join(" → ");
    case "todo":
      return block.items.map(item => item.text).filter(Boolean).join("\n");
    case "bullet":
      return block.items.filter(Boolean).join("\n");
    case "image":
      return block.description;
    default:
      return "";
  }
}

function entryText(entry: DiaryEntry): string {
  // 老条目可能只有 body 没有 blocks，两种都兜着
  const blocks = entry.blocks ?? [];
  const fromBlocks = blocks.map(blockText).filter(text => text.trim().length > 0).join("\n");
  return fromBlocks || entry.body || "";
}

/** 时间戳的时分，如「00:22」 */
function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

type DayGroup = { key: string; label: string; sortValue: number; entries: DiaryEntry[] };

/** 同一天归到一张卡：日期标题「3月8日 2026」，组内按时间从早到晚 */
function groupByDay(entries: DiaryEntry[]): DayGroup[] {
  const buckets = new Map<string, DiaryEntry[]>();
  for (const entry of entries) {
    const date = new Date(entry.createdAt);
    if (Number.isNaN(date.getTime())) continue;
    const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    const list = buckets.get(key);
    if (list) list.push(entry);
    else buckets.set(key, [entry]);
  }
  return Array.from(buckets.entries())
    .map(([key, list]) => {
      const sorted = [...list].sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );
      const first = new Date(sorted[0].createdAt);
      return {
        key,
        label: `${first.getMonth() + 1}月${first.getDate()}日 ${first.getFullYear()}`,
        // 按当天 0 点的本地时间排序，避免拼字符串时出现 Invalid Date
        sortValue: new Date(first.getFullYear(), first.getMonth(), first.getDate()).getTime(),
        entries: sorted,
      };
    })
    .sort((a, b) => b.sortValue - a.sortValue);
}

/**
 * 个人主页：顶部栏沿用片刻纪事那套（左侧返回），往下是一叠居中的资料和按天合并的日记。
 */
export function DiaryProfilePage({ view, identity, entries, onBack, onSwitch, onOpenSettings }: {
  view: DiaryBrandView;
  identity: UserIdentity | null;
  /** 手记条目（不含片刻触事）；这里只取「我」写的那部分 */
  entries: DiaryEntry[];
  /** 顶部栏左侧返回：回手记列表 */
  onBack: () => void;
  onSwitch: (view: DiaryBrandView) => void;
  onOpenSettings: () => void;
}) {
  const [liked, setLiked] = useState<Record<string, boolean>>({});

  const myEntries = useMemo(() => entries.filter(entry => entry.authorType === "user"), [entries]);
  const days = useMemo(() => groupByDay(myEntries), [myEntries]);
  // 照片数 = 这些日记里配图块的个数
  const photoCount = useMemo(
    () => myEntries.reduce(
      (total, entry) => total + (entry.blocks ?? []).filter(block => block.type === "image").length,
      0,
    ),
    [myEntries],
  );

  const name = identity?.name || "我";
  const handle = (identity?.handle ?? "").trim();
  const signature = (identity?.signature ?? "").trim();
  const location = (identity?.location ?? "").trim();
  const avatar = identity?.avatarUrl || "";

  // 只统计手记里的日记条数和配图张数（不包含片刻触事）；关注者 / 朋友这一版先不显示
  const stats = [
    { value: myEntries.length, label: "日记" },
    { value: photoCount, label: "照片" },
  ];

  return (
    <section className="diary-app diary-entry-app diary-profile-page">
      <DiaryBrandHeader
        view={view}
        onClose={onBack}
        backIcon
        avatarLabel="账户菜单"
        onSwitch={onSwitch}
        onOpenSettings={onOpenSettings}
      />

      <div className="diary-profile-scroll">
        <div className="diary-profile-hero">
          <span className="diary-profile-avatar">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatar} alt={name} />
            ) : (
              <MdiIcon path={mdiAccount} size={30} />
            )}
          </span>
          <p className="diary-profile-name">{name}</p>
          <p className="diary-profile-id">@{handle || "user_id"}</p>
          {signature ? <p className="diary-profile-signature">“{signature}”</p> : null}

          {location ? (
            <p className="diary-profile-location">
              <MdiIcon path={mdiMapMarkerOutline} size={14} />
              {location}
            </p>
          ) : null}

          <div className="diary-profile-stats">
            {stats.map(item => (
              <div key={item.label} className="diary-profile-stat">
                <span className="diary-profile-stat-value">{item.value}</span>
                <span className="diary-profile-stat-label">{item.label}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="diary-profile-days">
          {days.length === 0 ? (
            <p className="diary-profile-empty">还没有日记。写一篇，这里会按天收起来。</p>
          ) : days.map(day => (
            <div key={day.key} className="diary-profile-day-card">
              {/* 第一行：居中日期 */}
              <div className="diary-profile-day-head">{day.label}</div>
              {day.entries.map(entry => {
                const text = entryText(entry);
                const isLiked = Boolean(liked[entry.id]);
                return (
                  <article key={entry.id} className="diary-profile-entry">
                    {entry.title ? <h3 className="diary-profile-entry-title">{entry.title}</h3> : null}
                    {text ? <div className="diary-profile-entry-body">{text}</div> : null}
                    <div className="diary-profile-entry-foot">
                      <span className="diary-profile-entry-time">
                        <MdiIcon path={mdiClockOutline} size={13} />
                        {formatClock(entry.createdAt)}
                      </span>
                      <button type="button" className="diary-profile-entry-btn" aria-label="评论">
                        <MdiIcon path={mdiCommentOutline} size={16} />
                      </button>
                      <button
                        type="button"
                        className={`diary-profile-entry-btn ${isLiked ? "is-liked" : ""}`}
                        aria-label={isLiked ? "取消喜欢" : "喜欢"}
                        aria-pressed={isLiked}
                        onClick={() => setLiked(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                      >
                        <MdiIcon path={isLiked ? mdiHeart : mdiHeartOutline} size={16} />
                      </button>
                      <button
                        type="button"
                        className="diary-profile-entry-btn diary-profile-entry-more"
                        aria-label="更多"
                      >
                        <MdiIcon path={mdiDotsHorizontal} size={16} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
