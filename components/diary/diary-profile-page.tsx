"use client";

import { useMemo, useState } from "react";
import {
  mdiAccount,
  mdiClockOutline,
  mdiHeart,
  mdiHeartOutline,
  mdiMapMarker,
} from "@mdi/js";

import type { UserIdentity } from "@/components/settings/user-identity";
import type { Character } from "@/lib/character-types";
import type { DiaryEntry, DiaryEntryBlock } from "@/lib/diary-entry-types";
import { DiaryBrandHeader, type DiaryBrandView } from "./diary-brand-header";

/**
 * 底部这一排图标的视觉尺寸。时间戳文字是 12px，图标要「看起来」只比数字大 1px 左右。
 * mdi 的圆（钟表 / 爱心 / 点）在 24 格视框里只占 18 格，17 × 0.75 ≈ 12.75，
 * 正好比 12px 大不到 1px，不会再显得大一圈。
 * 评论是圆角方头气泡，方形比圆「显大」，外框单独给 15 才和钟表视觉等大。
 */
const ICON_CLOCK = 17;
const ICON_COMMENT = 16;
const ICON_HEART = 17;
const ICON_LOCK = 17;
const ICON_DOTS = 17;

/**
 * mdi 标准图形，24 格视框、纯色填充。
 * 导出去给手记条目页 / 详情页复用：时间、评论、爱心、锁这四个图标全走这一套，
 * 免得一处是 mdi 实心、一处是 lucide 线框，点进去风格都不一样。
 */
export function MdiIcon({ path, size = 16, className }: {
  path: string;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/**
 * 评论：空心气泡，四角圆润（不用 mdiCommentOutline，那枚方头四角是尖的）。
 * 和时钟 / 爱心 / 锁一样都是描边式，重量才一致。
 */
export function CommentIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 整枚图标是一条闭合轮廓（圆角方气泡 + 左下尾巴一并画完）。
          之前把尾巴单画成一个三角形，描边在十几像素下两笔会糊在一起像实心；
          现在尾巴就是轮廓的一段，内部是透的，不会再看出填充面 */}
      <path
        d="M7 4H17A4 4 0 0 1 21 8V13A4 4 0 0 1 17 17H12L5.4 21.8L7 17A4 4 0 0 0 3 13V8A4 4 0 0 0 7 4Z"
      />
    </svg>
  );
}

/**
 * 锁：空心锁，锁梁和锁体都只描边。
 * 不用 mdiLock——那枚图形正中挖了一个钥匙孔，缩到十几像素时只剩一个灰点。
 */
export function LockIcon({ size = 17, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 锁梁：半圆拱 */}
      <path d="M7.8 10.6V7.6a4.2 4.2 0 0 1 8.4 0v3" />
      {/* 锁体：空心方框，中间不挖钥匙孔 */}
      <rect x="4.6" y="10.6" width="14.8" height="9.8" rx="2.2" />
    </svg>
  );
}

/** 日期两侧那个黄色小圆点：实心圆，尺寸走 CSS（跟随文字缩放） */
function DayDot() {
  return (
    <svg className="diary-profile-day-dot" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="5.2" fill="currentColor" />
    </svg>
  );
}

/**
 * 横向三点：三个正中、等距的实心圆，圆心落在 12 这条中线上。
 * 不用 mdi 那条路径——它是描边式写法，缩放后三个点偏上下、间距也不均。
 */
function DotsIcon({ size = ICON_DOTS }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="5.5" cy="12" r="2" fill="currentColor" />
      <circle cx="12" cy="12" r="2" fill="currentColor" />
      <circle cx="18.5" cy="12" r="2" fill="currentColor" />
    </svg>
  );
}

/**
 * 一块在个人主页上要不要出文字：
 * 留段落、引用和涂改（涂改只显示改后的句子，原文不露）；
 * 要点、待办、配图都不进正文。
 * 注意：引用在这里只当普通文字排，句子下方不画那条虚线。
 */
function blockText(block: DiaryEntryBlock): string {
  switch (block.type) {
    case "paragraph":
    case "quote":
      return block.text;
    case "correction":
      return (block.replacement ?? "").trim() || block.text;
    default:
      return "";
  }
}

/** 配图格子里的文字：用配图块本来的那段文字（描述），没有描述才退回图注 */
function imageLabel(block: DiaryEntryBlock): string {
  if (block.type !== "image") return "";
  return ((block.description ?? "").trim() || (block.caption ?? "").trim());
}

/** 配图栅格的排法：一张铺满整行，两张 / 四张排 2×2，其余三列（九宫格排法） */
function mediaGalleryClass(count: number): string {
  if (count === 1) return "diary-media-gallery is-single";
  if (count === 2 || count === 4) return "diary-media-gallery is-quad";
  return "diary-media-gallery";
}

/** 一篇日记在主页上的样子：正方形图片格子在上，正文在下 */
type EntryContent = { images: string[]; text: string };

function entryContent(entry: DiaryEntry): EntryContent {
  const blocks = entry.blocks ?? [];
  const images = blocks.map(imageLabel).filter(label => label.length > 0);
  const text = blocks.map(blockText).filter(value => value.trim().length > 0).join("\n").trim();
  // 老条目可能只有 body 没有 blocks，那种情况才退回 body；
  // 有 blocks 时正文就别兜 body 了，否则被排除的要点/引用/待办会从 body 里漏回来
  return { images, text: text || (blocks.length === 0 ? (entry.body ?? "").trim() : "") };
}

/** 可见范围标记：公开返回 null（不显示锁），私密 / 仅部分人可见返回那句短说明 */
function visibilityBadge(entry: DiaryEntry): string | null {
  const visibility = entry.visibility ?? "private";
  if (visibility === "public") return null;
  return visibility === "partial" ? "仅部分人可见" : "私密";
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
 * 个人主页：顶部栏沿用片刻纪事那套，往下是一叠居中的资料和按天合并的日记。
 * 传了 character 就是「某个角色」的主页——只列他自己写的日记，
 * 个性签名和所在地这两项角色卡没有对应字段，角色主页不显示。
 */
export function DiaryProfilePage({
  view,
  identity,
  character = null,
  entries,
  onBack,
  onSwitch,
  onOpenSettings,
  onOpenProfile,
  onEdit,
  onDelete,
}: {
  view: DiaryBrandView;
  identity: UserIdentity | null;
  /** 有值 = 看的是这个角色的主页；不传 = 看自己的主页 */
  character?: Character | null;
  /** 手记条目（不含片刻触事）；按主页归属在这里筛 */
  entries: DiaryEntry[];
  /** 顶部栏左侧：回手记列表 */
  onBack: () => void;
  onSwitch: (view: DiaryBrandView) => void;
  onOpenSettings: () => void;
  /** 顶部栏头像菜单里的「个人主页」：角色主页上点了切回自己的主页 */
  onOpenProfile?: () => void;
  /** 三点菜单里的「编辑」：交给上层打开编辑页 */
  onEdit?: (entry: DiaryEntry) => void;
  /** 三点菜单里的「删除」 */
  onDelete?: (entry: DiaryEntry) => void;
}) {
  const [liked, setLiked] = useState<Record<string, boolean>>({});
  /** 当前展开三点菜单的日记 id（同一时间只开一个） */
  const [menuEntryId, setMenuEntryId] = useState<string | null>(null);
  /** 等待二次确认的删除对象 */
  const [deleteCandidate, setDeleteCandidate] = useState<DiaryEntry | null>(null);

  const isMe = !character;
  // 自己的主页取「我写的」，角色的主页取「这一个角色写的」
  const shownEntries = useMemo(
    () => entries.filter(entry => (
      character
        ? entry.authorType === "character" && entry.characterId === character.id
        : entry.authorType === "user"
    )),
    [character, entries],
  );
  const days = useMemo(() => groupByDay(shownEntries), [shownEntries]);
  // 照片数 = 这些日记里配图块的个数
  const photoCount = useMemo(
    () => shownEntries.reduce(
      (total, entry) => total + (entry.blocks ?? []).filter(block => block.type === "image").length,
      0,
    ),
    [shownEntries],
  );

  const name = character ? character.name : (identity?.name || "我");
  // 角色没有「ID」这一栏，沿用列表卡片那套 @手机号
  const handle = character
    ? (character.wechatID || character.id || "").trim()
    : (identity?.handle ?? "").trim();
  // 角色卡没有个性签名 / 所在地字段，这两项只在个人主页出现
  const signature = character ? "" : (identity?.signature ?? "").trim();
  const location = character ? "" : (identity?.location ?? "").trim();
  const avatar = character ? (character.avatar || "") : (identity?.avatarUrl || "");

  // 只统计手记里的日记条数和配图张数（不包含片刻触事）；关注者 / 朋友这一版先不显示
  const stats = [
    { value: shownEntries.length, label: "日记" },
    { value: photoCount, label: "照片" },
  ];

  return (
    <section className="diary-app diary-entry-app diary-profile-page">
      <DiaryBrandHeader
        view={view}
        onClose={onBack}
        // 左侧和手记页一样显示 iFloat 文字（不再是返回箭头），点了回手记列表
        markAriaLabel="返回手记"
        avatarLabel="账户菜单"
        onSwitch={onSwitch}
        onOpenSettings={onOpenSettings}
        onOpenProfile={onOpenProfile}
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
              {/* 实心图钉、头部中间挖一个空心圆 */}
              <MdiIcon path={mdiMapMarker} size={15} />
              <span>{location}</span>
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
            <p className="diary-profile-empty">
              {character ? `${character.name}还没有写过日记。` : "还没有日记。写一篇，这里会按天收起来。"}
            </p>
          ) : days.map((day, dayIndex) => (
            <div key={day.key} className="diary-profile-day-card">
              {/* 第一行：居中日期，左右各一个黄色小圆点（与日期水平间距 5px） */}
              <div className="diary-profile-day-head">
                <DayDot />
                <span className="diary-profile-day-label">{day.label}</span>
                <DayDot />
              </div>
              {day.entries.map((entry, entryIndex) => {
                const { images, text } = entryContent(entry);
                const isLiked = Boolean(liked[entry.id]);
                const menuOpen = menuEntryId === entry.id;
                // 非公开（私密 / 仅部分人可见）才在爱心右边挂一把锁
                const permission = visibilityBadge(entry);
                // 最后一篇的三点菜单朝上打开，避免贴着滚动区底部被裁掉
                const menuUp = dayIndex === days.length - 1 && entryIndex === day.entries.length - 1;
                return (
                  <article key={entry.id} className="diary-profile-entry">
                    {/* 配图排在最上面（标题之上）：灰底尖角、文字居中；
                        一张铺满整行、两张/四张排 2×2，其余三列 */}
                    {images.length > 0 ? (
                      <div className={mediaGalleryClass(images.length)}>
                        {images.map((label, imageIndex) => (
                          <div key={`${entry.id}-image-${imageIndex}`} className="diary-media-tile">
                            <span>{label}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {entry.title ? <h3 className="diary-profile-entry-title">{entry.title}</h3> : null}
                    {text ? <div className="diary-profile-entry-body">{text}</div> : null}
                    <div className="diary-profile-entry-foot">
                      <span className="diary-profile-entry-time">
                        <MdiIcon path={mdiClockOutline} size={ICON_CLOCK} />
                        {formatClock(entry.createdAt)}
                      </span>
                      <button type="button" className="diary-profile-entry-btn" aria-label="评论">
                        <CommentIcon size={ICON_COMMENT} />
                      </button>
                      <button
                        type="button"
                        className={`diary-profile-entry-btn ${isLiked ? "is-liked" : ""}`}
                        aria-label={isLiked ? "取消喜欢" : "喜欢"}
                        aria-pressed={isLiked}
                        onClick={() => setLiked(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                      >
                        <MdiIcon path={isLiked ? mdiHeart : mdiHeartOutline} size={ICON_HEART} />
                      </button>
                      {/* 爱心右边：非公开的日记带一把小锁，公开的不显示 */}
                      {permission ? (
                        <span className="diary-profile-entry-lock" title={permission} aria-label={permission}>
                          <LockIcon size={ICON_LOCK} />
                        </span>
                      ) : null}
                      {/* 三点：点开是「编辑 / 删除」两个按钮的小菜单；别人的日记不给这项 */}
                      {isMe ? (
                      <div className="diary-profile-entry-more-wrap">
                        <button
                          type="button"
                          className="diary-profile-entry-btn"
                          aria-label="更多"
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={() => setMenuEntryId(current => (current === entry.id ? null : entry.id))}
                        >
                          <DotsIcon />
                        </button>
                        {menuOpen ? (
                          <>
                            <div
                              className="diary-profile-entry-menu-backdrop"
                              onClick={() => setMenuEntryId(null)}
                            />
                            <div
                              className={`diary-profile-entry-menu ${menuUp ? "is-up" : ""}`}
                              role="menu"
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setMenuEntryId(null);
                                  onEdit?.(entry);
                                }}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="is-danger"
                                onClick={() => {
                                  setMenuEntryId(null);
                                  setDeleteCandidate(entry);
                                }}
                              >
                                删除
                              </button>
                            </div>
                          </>
                        ) : null}
                      </div>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      {/* 删除前先问一句：和列表页那个删除确认弹窗同一套皮肤 */}
      {deleteCandidate ? (
        <div
          className="nw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="diary-profile-delete-title"
          onClick={() => setDeleteCandidate(null)}
        >
          <section className="nw-delete-confirm" onClick={event => event.stopPropagation()}>
            <h2 id="diary-profile-delete-title">删除日记</h2>
            <p>这篇日记会被删除，对应的短期记忆事件也会消失。</p>
            <div>
              <button type="button" className="nw-secondary-btn" onClick={() => setDeleteCandidate(null)}>取消</button>
              <button
                type="button"
                className="nw-danger-btn"
                onClick={() => {
                  const target = deleteCandidate;
                  setDeleteCandidate(null);
                  if (target) onDelete?.(target);
                }}
              >
                <span className="note-wall-primary-content">
                  <span>删除</span>
                </span>
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}
