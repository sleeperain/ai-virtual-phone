"use client";

import { useEffect, useMemo, useState } from "react";
// 图标用 lucide-react。只有「所在地」那一枚例外：lucide 的 MapPin 是描边空心的，
// 没有「实心图钉 + 头部中间挖一个空心圆」这个形状，所以那一个用 mdi 的现成图形。
import {
  CircleUserRound,
  Clock,
  Heart,
  Lock,
  MessageSquare,
  MoreHorizontal,
} from "lucide-react";
import { mdiMapMarker } from "@mdi/js";

import type { UserIdentity } from "@/components/settings/user-identity";
import type { Character } from "@/lib/character-types";
import { loadCharacters } from "@/lib/character-storage";
import { loadChatContacts } from "@/lib/chat-storage";
import { getCharacterWorldGroup } from "@/lib/character-world-storage";
import { filterCharactersForActivePersona } from "@/lib/persona-scope";
import { characterHandle } from "@/lib/character-handle";
import type { DiaryEntry, DiaryEntryBlock } from "@/lib/diary-entry-types";
import { loadDiaryImages } from "@/lib/diary-image-storage";
import { DiaryBrandHeader, type DiaryBrandView } from "./diary-brand-header";

/**
 * 底部这一排图标的视觉尺寸。时间戳文字是 12px，图标只比数字大 1px 左右。
 * 现在整排都是 lucide（描边式，笔画几乎占满外框），所以四个图标给同一个 15 就等大。
 */
const ICON_CLOCK = 15;
/** 评论气泡是方头的，同样外框下比圆形的时钟显大，所以比其余几个小 1px */
const ICON_COMMENT = 14;
const ICON_HEART = 15;
const ICON_LOCK = 15;
const ICON_DOTS = 15;

/**
 * 评论：lucide 的 MessageSquare（方形、四角圆角、空心描边）。
 * 导出去给手记条目页 / 详情页复用，四处图标因此是同一套图形。
 */
export function CommentIcon({ size = ICON_COMMENT, className }: { size?: number; className?: string }) {
  return (
    <MessageSquare className={className} size={size} strokeWidth={1.8} aria-hidden="true" />
  );
}

/** 锁：lucide 的 Lock（空心锁梁 + 空心锁体，本身没有钥匙孔） */
export function LockIcon({ size = ICON_LOCK, className }: { size?: number; className?: string }) {
  return <Lock className={className} size={size} strokeWidth={1.8} aria-hidden="true" />;
}

/** 日期两侧那个黄色小圆点：实心圆，尺寸走 CSS（跟随文字缩放） */
function DayDot() {
  return (
    <svg className="diary-profile-day-dot" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="5.2" fill="currentColor" />
    </svg>
  );
}

/** 横向三点：lucide 的 MoreHorizontal */
function DotsIcon({ size = ICON_DOTS }: { size?: number }) {
  return <MoreHorizontal size={size} strokeWidth={1.8} aria-hidden="true" />;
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

/** 一篇日记在主页上的样子：正方形图片格子在上，正文在下。
 *  images 是文字标签（描述型配图），assetIds 是相册上传的真实图片。 */
type EntryContent = { images: string[]; assetIds: string[]; text: string };

function entryContent(entry: DiaryEntry): EntryContent {
  const blocks = entry.blocks ?? [];
  const assetIds = blocks
    .filter((block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image")
    .map(block => block.assetId)
    .filter((id): id is string => Boolean(id));
  const images = blocks.map(imageLabel).filter(label => label.length > 0);
  const text = blocks.map(blockText).filter(value => value.trim().length > 0).join("\n").trim();
  // 老条目可能只有 body 没有 blocks，那种情况才退回 body；
  // 有 blocks 时正文就别兜 body 了，否则被排除的要点/引用/待办会从 body 里漏回来
  return { images, assetIds, text: text || (blocks.length === 0 ? (entry.body ?? "").trim() : "") };
}

/** 可见范围标记：公开返回 null（不显示锁），私密 / 仅部分人可见返回那句短说明 */
function visibilityBadge(entry: DiaryEntry): string | null {
  const visibility = entry.visibility ?? "private";
  if (visibility === "public") return null;
  if (visibility === "friends") return "仅好友";
  return visibility === "partial" ? "仅部分人可见" : "私密";
}

/** 时间戳的时分，如「00:22」 */
function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

type DayGroup = { key: string; label: string; sortValue: number; entries: DiaryEntry[] };

/**
 * 同一天归到一张卡：日期标题「3月8日 2026」。
 * 排序都是「最近的在上」：日期块按日期倒序，每个日期块里也按时间倒序，
 * 刚写的日记永远出现在最上面。
 */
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
      // 组内也是最近的在前
      const sorted = [...list].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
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
  onLogout,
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
  /** 顶部栏头像菜单里的「登出」：进「切换账号」页 */
  onLogout?: () => void;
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
  /** 相册上传的真实图片：assetId → dataURL（只读当前页用到的那些） */
  const [diaryImages, setDiaryImages] = useState<Record<string, string>>({});
  /** 一屏先渲染 10 天（一个日期卡算一天），下面挂「显示更多日记」 */
  const DAY_PAGE_SIZE = 10;
  const [dayLimit, setDayLimit] = useState(DAY_PAGE_SIZE);
  /** 点了「显示更多日记」后文字先变「加载中...」，下一拍再放后面的天 */
  const [loadingMoreDays, setLoadingMoreDays] = useState(false);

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
  /** 这次渲染出来的那几天 / 后面还有没有 */
  const visibleDays = days.slice(0, dayLimit);
  const hasMoreDays = days.length > dayLimit;

  // 换到另一个人的主页（我的 ↔ 某个角色）就回到第一页，避免上一个人的「已展开天数」带过来
  useEffect(() => {
    setDayLimit(DAY_PAGE_SIZE);
    setLoadingMoreDays(false);
  }, [character?.id, identity?.id]);

  // 只把「这次真的会渲染的那几天」里的相册图片读出来。
  // 以前是整份日记里的图片一次全读：日记一多就白读几十上百张图的 dataURL，
  // 进主页那一下会明显卡住。现在跟着分页走，点「显示更多日记」才再读新增那几天的。
  useEffect(() => {
    const ids = visibleDays.flatMap(day => day.entries.flatMap(entry => entryContent(entry).assetIds));
    if (ids.length === 0) return;
    // 已经读过的不用重复读（分页是往后追加，前面的图还在）
    const missing = ids.filter(id => !diaryImages[id]);
    if (missing.length === 0) return;
    let cancelled = false;
    void loadDiaryImages(missing).then(map => {
      if (!cancelled) setDiaryImages(prev => ({ ...prev, ...map }));
    });
    return () => { cancelled = true; };
    // diaryImages 不进依赖：它只是「已经读过哪些」的备忘录，
    // 放进依赖会因为读到图又触发一次自身，白跑一轮
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleDays]);
  // 照片数 = 这些日记里配图块的个数
  const photoCount = useMemo(
    () => shownEntries.reduce(
      (total, entry) => total + (entry.blocks ?? []).filter(block => block.type === "image").length,
      0,
    ),
    [shownEntries],
  );

  const name = character ? character.name : (identity?.name || "我");
  // 角色没有「ID」这一栏，用角色名的拼音（同名时自动补序号），不再用手机号格式的微信号
  const handle = character
    ? characterHandle(character)
    : (identity?.handle ?? "").trim();
  // 角色卡没有个性签名 / 所在地字段，这两项只在个人主页出现
  const signature = character ? "" : (identity?.signature ?? "").trim();
  const location = character ? "" : (identity?.location ?? "").trim();
  const avatar = character ? (character.avatar || "") : (identity?.avatarUrl || "");

  /**
   * 「关注者 / 朋友」两个数，用户主页和角色主页口径不同：
   *
   * 用户主页
   *   关注者 = 和这个账号绑定的角色卡数量（角色归谁看绑定，和角色列表同一套规则）；
   *   朋友   = 这些角色里，已经在聊天里加为好友（有聊天联系人）的数量——
   *            绑定了角色卡但还没加好友的不算。
   *
   * 角色主页
   *   关注者 = 它所在世界观（角色卷宗）里的全部角色数量；
   *   朋友   = 世界观设定里明确和它有关联的角色数量（关系的任一端是它，按对方去重），
   *            如果用户在聊天里已经和它成为好友，再 +1。
   */
  const followerCount = (() => {
    try {
      if (!character) {
        return filterCharactersForActivePersona(loadCharacters()).length;
      }
      const group = getCharacterWorldGroup(character.id);
      return group ? group.memberIds.length : 0;
    } catch {
      return 0;
    }
  })();

  const friendCount = (() => {
    try {
      const contactCharacterIds = new Set(loadChatContacts().map(contact => contact.characterId));
      if (!character) {
        return filterCharactersForActivePersona(loadCharacters())
          .filter(item => contactCharacterIds.has(item.id))
          .length;
      }
      const group = getCharacterWorldGroup(character.id);
      const related = new Set<string>();
      for (const relation of group?.relations ?? []) {
        if (relation.fromCharacterId === character.id) related.add(relation.toCharacterId);
        else if (relation.toCharacterId === character.id) related.add(relation.fromCharacterId);
      }
      related.delete(character.id);
      // 用户在聊天里已经和这个角色成为朋友，再 +1
      return related.size + (contactCharacterIds.has(character.id) ? 1 : 0);
    } catch {
      return 0;
    }
  })();

  // 统计：日记 / 照片（手记里的条数与配图张数）+ 关注者 / 朋友
  const stats = [
    { value: shownEntries.length, label: "日记" },
    { value: photoCount, label: "照片" },
    { value: followerCount, label: "关注者" },
    { value: friendCount, label: "朋友" },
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
        onLogout={onLogout}
      />

      <div className="diary-profile-scroll">
        <div className="diary-profile-hero">
          <span className="diary-profile-avatar">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatar} alt={name} />
            ) : (
              <CircleUserRound size={30} strokeWidth={1.5} aria-hidden="true" />
            )}
          </span>
          <p className="diary-profile-name">{name}</p>
          <p className="diary-profile-id">@{handle || "user_id"}</p>
          {signature ? <p className="diary-profile-signature">“{signature}”</p> : null}

          {location ? (
            <p className="diary-profile-location">
              {/* 实心图钉，头部中间是一个空心圆点 */}
              <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d={mdiMapMarker} fill="currentColor" />
              </svg>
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
          ) : visibleDays.map((day, dayIndex) => (
            <div key={day.key} className="diary-profile-day-card">
              {/* 第一行：居中日期，左右各一个黄色小圆点（与日期水平间距 5px） */}
              <div className="diary-profile-day-head">
                <DayDot />
                <span className="diary-profile-day-label">{day.label}</span>
                <DayDot />
              </div>
              {day.entries.map((entry, entryIndex) => {
                const { images, assetIds, text } = entryContent(entry);
                const uploadedUrls = assetIds.map(id => diaryImages[id]).filter(Boolean);
                const mediaCount = uploadedUrls.length + images.length;
                const isLiked = Boolean(liked[entry.id]);
                const menuOpen = menuEntryId === entry.id;
                // 非公开（私密 / 仅部分人可见）才在爱心右边挂一把锁
                const permission = visibilityBadge(entry);
                // 最后一篇的三点菜单朝上打开，避免贴着滚动区底部被裁掉
                const menuUp = dayIndex === visibleDays.length - 1 && entryIndex === day.entries.length - 1;
                return (
                  <article key={entry.id} className="diary-profile-entry">
                    {/* 配图排在最上面（标题之上）：灰底尖角、文字居中；
                        一张铺满整行、两张/四张排 2×2，其余三列 */}
                    {mediaCount > 0 ? (
                      <div className={mediaGalleryClass(mediaCount)}>
                        {uploadedUrls.map((url, imageIndex) => (
                          <div key={`${entry.id}-upload-${imageIndex}`} className="diary-media-tile is-photo">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={url} alt="" draggable={false} />
                          </div>
                        ))}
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
                        <Clock size={ICON_CLOCK} strokeWidth={1.8} aria-hidden="true" />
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
                        <Heart
                          size={ICON_HEART}
                          strokeWidth={1.8}
                          fill={isLiked ? "currentColor" : "none"}
                          aria-hidden="true"
                        />
                      </button>
                      {/* 角色个人主页里不挂锁：可见范围只影响"角色能不能读到"，
                          这里看的是角色自己写的日记，锁会让人误会。 */}
                      {permission && !character ? (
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

          {/* 「显示更多日记」：一屏先渲染 10 天，后面还有才出现；
              灰色小字纯文字按钮，点了先变「加载中...」再放后面的天 */}
          {hasMoreDays || loadingMoreDays ? (
            <button
              type="button"
              className="diary-profile-more-btn"
              disabled={loadingMoreDays}
              onClick={() => {
                if (loadingMoreDays) return;
                setLoadingMoreDays(true);
                window.setTimeout(() => {
                  setDayLimit(limit => limit + DAY_PAGE_SIZE);
                  setLoadingMoreDays(false);
                }, 250);
              }}
            >
              {loadingMoreDays ? "加载中..." : "显示更多日记"}
            </button>
          ) : null}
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
