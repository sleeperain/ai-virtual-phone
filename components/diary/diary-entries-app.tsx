"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
// 这个文件里的图标全部用 lucide-react，不再混 mdi
import {
  Bookmark,
  Bot,
  ChevronDown,
  ChevronLeft,
  Clock3,
  Heart,
  Lock,
  MessageSquare,
  MoreHorizontal,
  NotebookPen,
  Share,
  Trash2,
  UserRound,
  WandSparkles,
  X,
} from "lucide-react";


import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { generateDiaryEntryForCharacter } from "@/lib/diary-entry-engine";
import { useDiaryGenerating } from "@/lib/diary-generating-tracker";
import { DIARY_ENTRIES_UPDATED_EVENT } from "@/lib/diary-entry-timer-service";
import {
  DIARY_SELF_NICKNAME_UPDATED_EVENT,
  createDiaryEntry,
  deleteDiaryEntry,
  loadDiaryDefaultVisibilitySetting,
  loadDiaryEntries,
  loadDiarySelfNickname,
  loadDiaryUsername,
  saveDiarySignature,
  saveDiaryUsername,
  updateDiaryEntry,
} from "@/lib/diary-entry-storage";
import type {
  DiaryEntry,
  DiaryEntryAuthorType,
  DiaryEntryBlock,
  DiaryEntryTrigger,
  DiaryEntryVisibility,
} from "@/lib/diary-entry-types";
import { cancelDiaryReply, scheduleDiaryReply } from "@/lib/diary-reply-service";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { PERSONA_SWITCHED_EVENT, filterCharactersForActivePersona } from "@/lib/persona-scope";
import { characterHandle } from "@/lib/character-handle";
import { loadDiaryImages } from "@/lib/diary-image-storage";
import type { UserIdentity } from "@/components/settings/user-identity";
import { DiaryBrandHeader, type DiaryBrandView } from "./diary-brand-header";
import { DiaryAccountSwitchPage } from "./diary-account-switch-page";
import { CharacterAvatarGrid, DiaryWritingStatus } from "./diary-character-grid";
import { DiaryUserSettingsPage, type DiarySettingsTab } from "./diary-user-settings";
import { DiaryComposePage, type ComposeSaveInput, type ComposeTarget } from "./diary-compose-page";
import { CommentIcon, DiaryProfilePage, LockIcon, MdiIcon } from "./diary-profile-page";
import { DiaryWeatherIcon } from "./diary-weather-icon";
import { useDiaryFont } from "./use-diary-font";

/** 手记首页的三个页签：日记=我写的、朋友=TA写的、通知=近期动态 */
type DiaryHubTab = "mine" | "friends" | "notices";

const DIARY_HUB_TABS: { id: DiaryHubTab; label: string }[] = [
  { id: "mine", label: "日记" },
  { id: "friends", label: "朋友" },
  { id: "notices", label: "通知" },
];

const DIARY_VISIBILITY_LABELS: Record<DiaryEntryVisibility, string> = {
  private: "私密",
  public: "公开",
  partial: "仅部分人可见",
};

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return "";
  const diff = Date.now() - time;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatEntryTime(value);
}

/** 时间戳行最右侧的权限状态：公开的不显示，只显示「私密」和「仅部分人可见」 */
function visibilityBadge(entry: DiaryEntry): string | null {
  const visibility = entry.visibility ?? "private";
  if (visibility === "public") return null;
  return DIARY_VISIBILITY_LABELS[visibility];
}

function sortEntriesByTime(entries: DiaryEntry[]): DiaryEntry[] {
  return [...entries].sort((a, b) => {
    const timeA = new Date(a.createdAt).getTime();
    const timeB = new Date(b.createdAt).getTime();
    return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
  });
}

type DiaryEntriesAppProps = {
  /** "character" = TA的日记（角色自己写，AI 生成）；"user" = 我的日记（用户手写，给角色看） */
  kind: DiaryEntryAuthorType;
  /** 顶部栏 iFloat 点了回桌面 */
  onClose: () => void;
  /** 顶部栏星星/铃铛在两个页面间切换 */
  onSwitch: (view: DiaryBrandView) => void;
  /** 挂载时直接落在个人主页（在片刻纪事点头像菜单里的「个人主页」进来时用） */
  initialProfileOpen?: boolean;
  /** 上面那个标记已经消费掉，通知外层清空 */
  onProfileOpened?: () => void;
  onNotice?: (message: string) => void;
};

function formatEntryTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "未知时间";
  return `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, "0")}.${String(date.getDate()).padStart(2, "0")}`;
}

function formatEntryDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "未知时间";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function blockPlainText(block: DiaryEntryBlock): string {
  if (block.type === "paragraph" || block.type === "quote") return block.text;
  if (block.type === "correction") return block.replacement || block.text;
  // 相册上传的图没有文字描述，摊平成「[照片]」，让 AI 知道这篇里有图
  if (block.type === "image") {
    if (block.assetId && !block.description.trim() && !(block.caption ?? "").trim()) return "[照片]";
    return block.caption || block.description;
  }
  if (block.type === "todo") return block.items.map(item => item.text).join(" / ");
  if (block.type === "bullet") return block.items.join(" / ");
  return "";
}

/** 配图格子里的文字：用配图块本来的描述，没有描述才退回图注 */
function mediaLabel(block: DiaryEntryBlock): string {
  if (block.type !== "image") return "";
  return ((block.description ?? "").trim() || (block.caption ?? "").trim());
}

/** 配图栅格的排法：一张铺满整行，两张 / 四张排 2×2，其余三列（九宫格排法） */
function mediaGalleryClass(count: number): string {
  if (count === 1) return "diary-media-gallery is-single";
  if (count === 2 || count === 4) return "diary-media-gallery is-quad";
  return "diary-media-gallery";
}

/**
 * 底部这一排图标的视觉尺寸。时间戳文字 12px，图标只比数字大 1px 左右。
 * 全排都是 lucide（描边式，笔画几乎占满外框），所以四个图标给同一个 15 就等大。
 * 详情页那一行内容少，时间图标给 16，比列表卡片大一档。
 */
const CARD_ICON_CLOCK = 15;
const CARD_ICON_CLOCK_DETAIL = 16;
/** 评论气泡是方头的，同样外框下比圆形的时钟显大，所以比其余几个小 1px */
const CARD_ICON_COMMENT = 14;
const CARD_ICON_HEART = 15;
const CARD_ICON_LOCK = 15;
const CARD_ICON_DOTS = 15;

/** 横向三点：lucide 的 MoreHorizontal（导出的 DotsIcon 名称不变，调用处不用改） */
function DotsIcon({ size = CARD_ICON_DOTS }: { size?: number }) {
  return <MoreHorizontal size={size} strokeWidth={1.8} aria-hidden="true" />;
}

/**
 * 详情页排版：正文只排文字类块，所有图片（相册上传 + 文字图片）统一收在
 * 正文后面、时间戳前面那一块九宫格里——所以这里只把文字块按原顺序挑出来。
 */
function detailTextBlocks(blocks: DiaryEntryBlock[]): DiaryEntryBlock[] {
  return blocks.filter(block => block.type !== "image");
}

export function DiaryEntriesApp({
  kind,
  onClose,
  onSwitch,
  initialProfileOpen = false,
  onProfileOpened,
  onNotice,
}: DiaryEntriesAppProps) {
  const [entries, setEntries] = useState<DiaryEntry[]>([]);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [writePanelOpen, setWritePanelOpen] = useState(false);
  const [composeTarget, setComposeTarget] = useState<ComposeTarget | null>(null);
  const [activeEntry, setActiveEntry] = useState<DiaryEntry | null>(null);
  const [deleteCandidateEntry, setDeleteCandidateEntry] = useState<DiaryEntry | null>(null);
  /** 用户设置页（资料 / 定时 / 隐私 / 字体 / 署名）：null = 没打开，否则是当前页签 */
  const [settingsTab, setSettingsTab] = useState<DiarySettingsTab | null>(null);
  /** 「切换账号」页：头像菜单里点「登出」进来，整页盖在当前页之上，返回就回到原页 */
  const [accountSwitchOpen, setAccountSwitchOpen] = useState(false);
  /**
   * 个人主页：null = 没打开；"user" = 我自己的；角色 id = 那个角色的主页。
   * 头像菜单、日记卡片上的头像都能进来；整页覆盖列表。
   */
  const [profileTarget, setProfileTarget] = useState<string | null>(initialProfileOpen ? "user" : null);
  const [localGeneratingIds, setGeneratingCharacterIds] = useState<string[]>([]);
  // Merge in the module-level tracker so background generation (timer, or a
  // batch started before leaving the app) is visible again after re-entry.
  const trackedGeneratingIds = useDiaryGenerating();
  const generatingCharacterIds = useMemo(
    () => Array.from(new Set([...localGeneratingIds, ...trackedGeneratingIds])),
    [localGeneratingIds, trackedGeneratingIds],
  );
  // 手记首页三页签：日记（我写的）/ 朋友（TA写的）/ 通知（近期动态）
  const [tab, setTab] = useState<DiaryHubTab>("mine");
  const [userIdentity, setUserIdentity] = useState<UserIdentity | null>(null);
  // 页签上方那张发布卡片
  const [publishTitle, setPublishTitle] = useState("");
  const [publishBody, setPublishBody] = useState("");
  // 新日记的默认权限在「用户设置 → 隐私」里配，进来就用它（连带默认勾选的角色）
  const [publishVisibility, setPublishVisibility] = useState<DiaryEntryVisibility>(
    () => loadDiaryDefaultVisibilitySetting().visibility,
  );
  const [publishVisibleTo, setPublishVisibleTo] = useState<string[]>(
    () => loadDiaryDefaultVisibilitySetting().visibleTo,
  );
  const [permissionOpen, setPermissionOpen] = useState(false);
  // 标题输入行默认收起，点正文/输入后才展开
  const [composeTitleOpen, setComposeTitleOpen] = useState(false);
  /**
   * 列表每次渲染的条数上限：先渲染 10 张，末尾挂一个「点击加载更多」，
   * 点一次再放 10 张。切页签、切换账号、列表被清空时都重置回 10。
   */
  const LIST_PAGE_SIZE = 10;
  const [listLimit, setListLimit] = useState(LIST_PAGE_SIZE);
  /** 「点击加载更多」按下后文字先变「加载中」，下一拍再把后面的条目放出来 */
  const [loadingMore, setLoadingMore] = useState(false);

  // 换页签 / 换账号就回到第一页
  useEffect(() => {
    setListLimit(LIST_PAGE_SIZE);
  }, [tab, userIdentity?.id]);

  /**
   * 「通知」页签的分页：一次渲染 20 条，超出时在白卡外面挂「显示更多通知」
   * （按钮放在卡片外，不占卡片里的位置）。
   */
  const notices = useMemo(() => buildDiaryNotices(entries), [entries]);
  const [noticeLimit, setNoticeLimit] = useState(NOTICE_PAGE_SIZE);
  /** 点了「显示更多通知」后文字先变「加载中...」，下一拍再放后面的条目 */
  const [loadingMoreNotices, setLoadingMoreNotices] = useState(false);

  // 日记变了（新增 / 删除 / 更新）就回到第一页，免得停在上一轮的展开深度上
  useEffect(() => {
    setNoticeLimit(NOTICE_PAGE_SIZE);
    setLoadingMoreNotices(false);
  }, [notices]);

  const notify = useCallback((message: string) => {
    onNotice?.(message);
  }, [onNotice]);

  const font = useDiaryFont(kind, notify);

  const refreshEntries = useCallback(() => {
    setEntries(loadDiaryEntries());
  }, []);

  // 「初始就落在个人主页」这个标记只用一次：状态已经吃进 profileOpen，通知外层清掉
  useEffect(() => {
    if (!initialProfileOpen) return;
    onProfileOpened?.();
  }, [initialProfileOpen, onProfileOpened]);

  const deleteEntry = useCallback((entry: DiaryEntry) => {
    deleteDiaryEntry(entry.id);
    cancelDiaryReply(entry.id);
    setActiveEntry(current => current?.id === entry.id ? null : current);
    setDeleteCandidateEntry(current => current?.id === entry.id ? null : current);
    refreshEntries();
    notify(`已删除${entry.authorType === "user" ? "" : ` ${entry.characterName}`}的日记。`);
  }, [notify, refreshEntries]);

  useEffect(() => {
    // 手记里能挑的角色也跟着当前账号走：日记已经按账号分开存，
    // 不按账号过滤的话，跨账号的角色会写出「在别的账号名下、当前看不到」的日记
    setCharacters(filterCharactersForActivePersona(loadCharacters()));
    refreshEntries();
    // 发布卡片左上角那个 26×26 头像跟着「当前账号」走。
    // 日记按用户身份分开存，所以账号一变，角色和列表都要跟着重读一份
    const syncIdentity = () => {
      // 手记里「我」的昵称是手记专属的一份（用户设置 → 资料 → 昵称）；
      // 没设过才退回账号身份的昵称，改这里不会动 UserIdentity
      const baseIdentity = resolveUserIdentity(undefined, "diary");
      const diaryNickname = loadDiarySelfNickname();
      setUserIdentity(baseIdentity && diaryNickname ? { ...baseIdentity, name: diaryNickname } : baseIdentity);
      setCharacters(filterCharactersForActivePersona(loadCharacters()));
      refreshEntries();
    };
    syncIdentity();
    window.addEventListener("settings-identities-updated", syncIdentity);
    window.addEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, syncIdentity);
    window.addEventListener(PERSONA_SWITCHED_EVENT, syncIdentity);
    return () => {
      window.removeEventListener("settings-identities-updated", syncIdentity);
      window.removeEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, syncIdentity);
      window.removeEventListener(PERSONA_SWITCHED_EVENT, syncIdentity);
    };
  }, [refreshEntries]);

  // 定时 / 回应 / 字体 / 署名这些设置都搬进用户设置页了，这里只跟着刷新列表
  useEffect(() => {
    const handleEntriesUpdated = () => {
      refreshEntries();
    };
    window.addEventListener(DIARY_ENTRIES_UPDATED_EVENT, handleEntriesUpdated);
    return () => window.removeEventListener(DIARY_ENTRIES_UPDATED_EVENT, handleEntriesUpdated);
  }, [refreshEntries]);

  const resolveTargets = useCallback((characterIds: string[]): Character[] => {
    const stored = loadCharacters();
    const uniqueIds = Array.from(new Set(characterIds.filter(Boolean)));
    return uniqueIds
      .map(characterId => characters.find(item => item.id === characterId) ?? stored.find(item => item.id === characterId))
      .filter(Boolean) as Character[];
  }, [characters]);

  const generateForCharacters = useCallback(async (characterIds: string[], trigger: DiaryEntryTrigger = "manual") => {
    const targets = resolveTargets(characterIds);
    if (targets.length === 0) {
      notify("找不到角色。");
      return;
    }

    const targetIds = targets.map(character => character.id);
    setGeneratingCharacterIds(prev => Array.from(new Set([...prev, ...targetIds])));
    try {
      const baseEntries = loadDiaryEntries();
      const results = await Promise.all(targets.map(async character => {
        try {
          return {
            status: "fulfilled" as const,
            character,
            draft: await generateDiaryEntryForCharacter(character.id, baseEntries, trigger),
          };
        } catch {
          return { status: "rejected" as const, character };
        }
      }));

      const createdEntries: DiaryEntry[] = [];
      const failedNames: string[] = [];
      for (const result of results) {
        if (result.status === "rejected") {
          failedNames.push(result.character.name);
          continue;
        }
        try {
          createdEntries.push(createDiaryEntry({
            characterId: result.character.id,
            characterName: result.character.name,
            title: result.draft.title,
            mood: result.draft.mood,
            weather: result.draft.weather,
            tags: result.draft.tags,
            body: result.draft.body,
            blocks: result.draft.blocks,
            trigger,
          }));
        } catch {
          failedNames.push(result.character.name);
        }
      }

      refreshEntries();
      if (createdEntries.length === 1 && failedNames.length === 0) {
        notify(`${createdEntries[0].characterName} 写了一篇日记。`);
      } else if (createdEntries.length > 0) {
        notify(`已生成 ${createdEntries.length} 篇日记${failedNames.length ? `，${failedNames.length} 个失败` : ""}。`);
      } else {
        notify(failedNames.length ? `日记生成失败：${failedNames.join("、")}` : "日记生成失败。");
      }
    } finally {
      setGeneratingCharacterIds(prev => prev.filter(id => !targetIds.includes(id)));
    }
  }, [notify, refreshEntries, resolveTargets]);

  const saveComposeEntry = useCallback((input: ComposeSaveInput, editingId?: string) => {
    // 编辑器传来的 authorType 优先（「日记」「朋友」两个页签共用这套页面），兜底才用 kind
    const authorType = input.authorType ?? kind;
    // 署名和 ID 都在「用户设置 → 署名」里配；这里把用到的值记住，下次新写一篇直接带出来
    if (authorType === "user") {
      saveDiaryUsername(input.username);
      saveDiarySignature(input.signature);
    }
    // body 是给"近期日记"这类只读纯文本上下文用的摊平版本；用 blockPlainText 而不是只拼
    // paragraph/quote，这样 correction/todo/image 这些板块的内容也不会在摊平时丢掉。
    const body = input.blocks.map(blockPlainText).filter(Boolean).join("\n\n");
    if (!editingId) {
      const character = resolveTargets([input.characterId])[0];
      const created = createDiaryEntry({
        characterId: input.characterId,
        characterName: character?.name ?? "角色",
        authorType,
        username: input.username,
        title: input.title,
        mood: input.mood,
        weather: input.weather,
        tags: input.tags,
        // 用户写的日记署个人主页的昵称（和列表卡片上显示的作者名同一份）；
        // 以前这里优先读旧的全局签名键，改名之后存下来的还是旧名字
        signature: authorType === "user" ? (userIdentity?.name || "我") : "",
        visibility: input.visibility,
        visibleTo: input.visibleTo,
        body,
        blocks: input.blocks,
        trigger: "manual",
      });
      refreshEntries();
      setComposeTarget(null);
      if (created.authorType === "user") scheduleDiaryReply(created);
      setTab("mine");
      notify("日记已保存。");
      return;
    }
    const updated = updateDiaryEntry(editingId, {
      username: input.username,
      title: input.title,
      mood: input.mood,
      weather: input.weather,
      tags: input.tags,
      signature: input.signature,
      visibility: input.visibility,
      visibleTo: input.visibleTo,
      body,
      blocks: input.blocks,
      // 改的是角色写的日记：这多半是用户在订正/润色，不算「更新了」的动静
      silent: authorType === "character",
    });
    refreshEntries();
    setComposeTarget(null);
    if (updated) setActiveEntry(current => (current && current.id === updated.id ? updated : current));
    notify("日记已更新。");
  }, [kind, notify, refreshEntries, resolveTargets, userIdentity]);

  /** 顶部发布卡片的「发送」：直接写一篇「我的」日记，不再走选择角色的弹窗 */
  const publishEntry = useCallback(() => {
    const body = publishBody.trim();
    const title = publishTitle.trim();
    if (!body && !title) {
      notify("先写点什么再发送。");
      return;
    }
    // 日记条目必须有归属角色（存储层会把没有 characterId 的条目丢掉），取列表第一位兜底
    const target = characters[0];
    if (!target) {
      notify("还没有角色，先在手机里创建一位角色。");
      return;
    }
    const created = createDiaryEntry({
      characterId: target.id,
      characterName: target.name,
      authorType: "user",
      username: loadDiaryUsername(),
      title,
      body,
      blocks: body ? [{ type: "paragraph", text: body }] : [],
      visibility: publishVisibility,
      visibleTo: publishVisibility === "partial" ? publishVisibleTo : [],
      trigger: "manual",
    });
    setPublishTitle("");
    setPublishBody("");
    // 发完回到默认权限（而不是写死私密），和设置里配的一致
    const defaultVisibility = loadDiaryDefaultVisibilitySetting();
    setPublishVisibility(defaultVisibility.visibility);
    setPublishVisibleTo(defaultVisibility.visibleTo);
    setPermissionOpen(false);
    setComposeTitleOpen(false);
    setTab("mine");
    refreshEntries();
    scheduleDiaryReply(created);
    notify("日记已发布。");
  }, [
    characters,
    notify,
    publishBody,
    publishTitle,
    publishVisibility,
    publishVisibleTo,
    refreshEntries,
  ]);

  /** 写日记：不再弹「写给谁」，署名和可见范围都在发布卡片/表单里定，这里只借第一位角色做条目归属 */
  const openUserCompose = useCallback(() => {
    const target = characters[0];
    if (!target) {
      notify("还没有角色，先在手机里创建一位角色。");
      return;
    }
    setComposeTarget({ mode: "create", characterId: target.id, authorType: "user" });
  }, [characters, notify]);

  const togglePublishVisibleTo = useCallback((characterId: string) => {
    setPublishVisibleTo(prev => prev.includes(characterId)
      ? prev.filter(id => id !== characterId)
      : [...prev, characterId]);
  }, []);

  /** 「日记」页签：我写的；「朋友」页签：TA 写的 */
  const mySortedEntries = useMemo(
    () => sortEntriesByTime(entries.filter(entry => entry.authorType === "user")),
    [entries],
  );
  const friendSortedEntries = useMemo(
    () => sortEntriesByTime(entries.filter(entry => entry.authorType === "character")),
    [entries],
  );

  /** 当前页签的完整列表 / 这次渲染出来的那一段 / 后面还有没有 */
  const activeList = tab === "mine" ? mySortedEntries : friendSortedEntries;
  const visibleEntries = activeList.slice(0, listLimit);
  const hasMoreEntries = activeList.length > listLimit;

  const loadMoreEntries = useCallback(() => {
    if (loadingMore) return;
    setLoadingMore(true);
    // 先让文字变成「加载中」，再放数据（这里读的是内存，很快）
    window.setTimeout(() => {
      setListLimit(limit => limit + 10);
      setLoadingMore(false);
    }, 250);
  }, [loadingMore]);

  /** 通知页签再放 20 条（按钮点击与滚动到底共用这一条） */
  const loadMoreNotices = useCallback(() => {
    if (loadingMoreNotices) return;
    setLoadingMoreNotices(true);
    window.setTimeout(() => {
      setNoticeLimit(limit => limit + NOTICE_PAGE_SIZE);
      setLoadingMoreNotices(false);
    }, 250);
  }, [loadingMoreNotices]);

  /**
   * 三个页签的滚动区：滑到底（离底不足 100px）就自动加载下一批，
   * 不用非得点那个「显示更多…」按钮。
   * 内容还不够一屏撑出滚动条时，这里也补一次，
   * 免得按钮藏在屏幕下方、又没有滚动可滑。
   */
  const hubScrollRef = useRef<HTMLDivElement | null>(null);
  const handleHubScroll = useCallback(() => {
    const el = hubScrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 100) return;
    if (tab === "notices") {
      if (notices.length > noticeLimit) loadMoreNotices();
      return;
    }
    if (hasMoreEntries) loadMoreEntries();
  }, [hasMoreEntries, loadMoreEntries, loadMoreNotices, noticeLimit, notices.length, tab]);

  /**
   * 内容还没占满一屏（滚不动、也就滑不到底）时也自动补一批，
   * 直到能滚动或者没有更多了为止——否则「显示更多…」按钮会被挤在屏幕外。
   */
  useEffect(() => {
    const el = hubScrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.clientHeight > 100) return;
    if (tab === "notices") {
      if (notices.length > noticeLimit) loadMoreNotices();
      return;
    }
    if (hasMoreEntries) loadMoreEntries();
  }, [hasMoreEntries, listLimit, loadMoreEntries, loadMoreNotices, noticeLimit, notices.length, tab]);

  // 「切换账号」也是一整页：放在最前面，从哪个页点头像菜单的「登出」进来都先看它
  if (accountSwitchOpen) {
    return (
      <DiaryAccountSwitchPage
        onBack={() => setAccountSwitchOpen(false)}
        // 切换账号后一律回到日记页（手记列表的「日记」页签），并把之前开着的子页清掉
        onSwitched={() => {
          setAccountSwitchOpen(false);
          setSettingsTab(null);
          setProfileTarget(null);
          setComposeTarget(null);
          setActiveEntry(null);
          setTab("mine");
          refreshEntries();
        }}
      />
    );
  }

  // 写日记 / 编辑日记也是一整页：顶部栏复用详情页那套，底下是标题、正文、底部工具栏
  if (composeTarget) {
    return (
      <DiaryComposePage
        target={composeTarget}
        characters={characters}
        // 只是新日记落库时存进 signature 的默认值，界面上不显示
        defaultSignature={userIdentity?.name || "我"}
        userAvatar={userIdentity?.avatarUrl || ""}
        onSave={saveComposeEntry}
        onBack={() => setComposeTarget(null)}
      />
    );
  }

  // 用户设置也是一整页：顶部栏品牌 + 「用户设置」标签行 + 五个等分页签
  if (settingsTab) {
    return (
      <DiaryUserSettingsPage
        view="entries"
        tab={settingsTab}
        onTabChange={setSettingsTab}
        characters={characters}
        onClose={onClose}
        onSwitch={onSwitch}
        onExit={() => setSettingsTab(null)}
        // 设置页头像菜单里的「个人主页」：退出设置、进个人主页
        onOpenProfile={() => {
          setSettingsTab(null);
          setProfileTarget("user");
        }}
        // 菜单里的「登出」：进「切换账号」页
        onLogout={() => setAccountSwitchOpen(true)}
        onNotice={notify}
      />
    );
  }

  // 个人主页也是一整页：顶部栏复用片刻纪事那套，下面是资料 + 按天合并的日记。
  // "user" 是我的主页；角色 id 就是那个角色的主页（只列他自己写的日记）
  if (profileTarget) {
    const isUserProfile = profileTarget === "user";
    return (
      <DiaryProfilePage
        view={kind === "user" ? "entries" : "moments"}
        identity={userIdentity}
        character={isUserProfile ? null : (characters.find(item => item.id === profileTarget) ?? null)}
        entries={entries}
        onBack={() => setProfileTarget(null)}
        // 铃铛：先退出个人主页，再切回手记列表（否则 view 本来就叫 entries，点了没反应）
        onSwitch={(next) => {
          setProfileTarget(null);
          onSwitch(next);
        }}
        onOpenSettings={() => setSettingsTab("info")}
        // 角色主页上点菜单里的「个人主页」：切回我自己的主页
        onOpenProfile={() => setProfileTarget("user")}
        // 菜单里的「登出」：进「切换账号」页
        onLogout={() => setAccountSwitchOpen(true)}
        // 三点菜单「编辑」：复用写日记页的编辑模式，存完仍回到个人主页
        onEdit={entry => setComposeTarget({ mode: "edit", entry })}
        // 三点菜单「删除」：个人主页里已经确认过一次，这里直接删
        onDelete={entry => deleteEntry(entry)}
      />
    );
  }

  // 日记详情是一整页（不再是弹窗）：进入后整页替换列表
  if (activeEntry) {
    return (
      <>
        <DiaryEntryDetailPage
          entry={activeEntry}
          character={characters.find(character => character.id === activeEntry.characterId)}
          userIdentity={userIdentity}
          fontStyle={font.style}
          onBack={() => setActiveEntry(null)}
          onEdit={() => setComposeTarget({ mode: "edit", entry: activeEntry })}
          onDelete={() => {
            const entryToDelete = activeEntry;
            setActiveEntry(null);
            setDeleteCandidateEntry(entryToDelete);
          }}
          // 详情页点头像：退出详情、进作者主页
          onOpenProfile={(target) => {
            setActiveEntry(null);
            setProfileTarget(target);
          }}
        />
      </>
    );
  }

  return (
    <section className="diary-app diary-entry-app" style={font.style}>
      {generatingCharacterIds.length > 0 && (
        <div className="diary-generating-toast" role="status">
          <span className="diary-generating-toast-spinner" aria-hidden="true" />
          正在生成日记{generatingCharacterIds.length > 1 ? `（${generatingCharacterIds.length} 篇）` : ""}…
        </div>
      )}
      <DiaryBrandHeader
        view="entries"
        onClose={onClose}
        onSwitch={onSwitch}
        avatarLabel="账户菜单"
        // 头像下拉里「个人主页」在「设置」上面
        onOpenProfile={() => setProfileTarget("user")}
        // 「设置」：所有设置都收在用户设置页的五个页签里，默认落在「资料」
        onOpenSettings={() => setSettingsTab("info")}
        // 「登出」：进「切换账号」页
        onLogout={() => setAccountSwitchOpen(true)}
      />

      <main className="diary-entry-main diary-hub-main">
        {/* 不参与滚动的工具条：输入卡片 + 按钮行 + 三个页签 */}
        <div className="diary-hub-toolbar">
          {/* 输入卡片：上边线贴在顶部栏下框线上；头像常驻，标题行点正文后才展开 */}
          <section
            className={`diary-hub-compose ${composeTitleOpen ? "is-expanded" : "is-collapsed"}`}
            onFocusCapture={() => setComposeTitleOpen(true)}
            onClick={() => setComposeTitleOpen(true)}
          >
            <span className="diary-hub-compose-avatar" aria-hidden="true">
              {userIdentity?.avatarUrl ? <img src={userIdentity.avatarUrl} alt="" /> : <UserRound size={14} />}
            </span>
            {composeTitleOpen ? (
              <>
                <input
                  type="text"
                  className="diary-hub-compose-title"
                  value={publishTitle}
                  onChange={event => setPublishTitle(event.target.value)}
                  placeholder="标题"
                  maxLength={80}
                  aria-label="日记标题"
                />
                <div className="diary-hub-compose-divider" aria-hidden="true" />
              </>
            ) : null}
            <textarea
              className="diary-hub-compose-body"
              value={publishBody}
              onChange={event => setPublishBody(event.target.value)}
              placeholder="写点什么…"
              rows={composeTitleOpen ? 4 : 1}
              aria-label="日记正文"
            />

            {/* 权限 + 发送：属于这张输入卡片的一部分，靠右一行（点按钮不触发展开标题） */}
            <div className="diary-hub-compose-actions" onClick={event => event.stopPropagation()}>
              <div className="diary-hub-permission">
                <button
                  type="button"
                  className="diary-hub-permission-btn"
                  onClick={() => setPermissionOpen(open => !open)}
                  aria-haspopup="true"
                  aria-expanded={permissionOpen}
                >
                  {DIARY_VISIBILITY_LABELS[publishVisibility]}
                  <ChevronDown size={12} />
                </button>
                {permissionOpen ? (
                  <>
                    <div className="diary-hub-permission-backdrop" onClick={() => setPermissionOpen(false)} />
                    <div className="diary-hub-permission-menu" role="menu">
                      {(Object.keys(DIARY_VISIBILITY_LABELS) as DiaryEntryVisibility[]).map(mode => (
                        <button
                          key={mode}
                          type="button"
                          role="menuitemradio"
                          aria-checked={publishVisibility === mode}
                          className={publishVisibility === mode ? "is-active" : ""}
                          onClick={() => {
                            setPublishVisibility(mode);
                            if (mode !== "partial") setPermissionOpen(false);
                          }}
                        >
                          {DIARY_VISIBILITY_LABELS[mode]}
                        </button>
                      ))}
                      {publishVisibility === "partial" ? (
                        <div className="diary-hub-permission-people">
                          {characters.length === 0 ? (
                            <p>暂无角色可选</p>
                          ) : characters.map(character => (
                            <label key={character.id}>
                              <input
                                type="checkbox"
                                checked={publishVisibleTo.includes(character.id)}
                                onChange={() => togglePublishVisibleTo(character.id)}
                              />
                              <span>{character.name}</span>
                            </label>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
              <button
                type="button"
                className="diary-hub-send-btn"
                onClick={publishEntry}
                disabled={!publishTitle.trim() && !publishBody.trim()}
              >
                发送
              </button>
            </div>
          </section>

          {/* 三个页签：日记 / 朋友 / 通知，等分宽度，选中变蓝 */}
          <div className="diary-hub-tabs" role="tablist" aria-label="手记分类">
            {DIARY_HUB_TABS.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={`diary-hub-tab ${tab === item.id ? "is-active" : ""}`}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {/* 只有这一块滚动：起点就是三个页签的下边线；条目仍收回一张圆角白卡里。
            滑到底部会自动加载下一批（三个页签都吃这一套），按钮只是备选 */}
        <div className="diary-hub-scroll" ref={hubScrollRef} onScroll={handleHubScroll}>
          <div className="diary-hub-entries">
            {tab === "notices" ? (
              <DiaryHubNoticeList
                notices={notices.slice(0, noticeLimit)}
                characters={characters}
                userIdentity={userIdentity}
              />
            ) : null}

            {tab !== "notices" && activeList.length === 0 ? (
              <div className="diary-entry-empty">
                <NotebookPen size={34} strokeWidth={1.5} />
                <h2>{tab === "mine" ? "还没有日记" : "还没有TA的日记"}</h2>
                {/* 提示文案里的关键词本身就是按钮，不再单独放一个按钮 */}
                {tab === "mine" ? (
                  <p>
                    在上面写一句，或者{" "}
                    <button type="button" className="diary-hub-empty-link" onClick={openUserCompose}>
                      写下第一篇
                    </button>
                    。
                  </p>
                ) : (
                  <p>
                    <button type="button" className="diary-hub-empty-link" onClick={() => setWritePanelOpen(true)}>
                      让角色先写一篇
                    </button>
                    ，纸面会从这里开始铺开。
                  </p>
                )}
              </div>
            ) : null}

            {tab !== "notices"
              ? visibleEntries.map(entry => (
                <DiaryEntryCard
                  key={entry.id}
                  entry={entry}
                  character={characters.find(c => c.id === entry.characterId)}
                  userIdentity={userIdentity}
                  // 点头像：我的日记进我的主页，TA 的日记进那个角色的主页
                  onOpenProfile={setProfileTarget}
                  // 三点菜单里的删除：走列表页那个确认弹窗
                  onDelete={setDeleteCandidateEntry}
                  onClick={(event) => {
                    event.stopPropagation();
                    setActiveEntry(entry);
                  }}
                />
              ))
              : null}

            {/* 最后一条下面留 12px 白：和卡片之间一条细分割线，看着仍是卡片的一部分 */}
            {tab !== "notices" && activeList.length > 0 ? (
              <div className="diary-hub-entries-tail" aria-hidden="true" />
            ) : null}
          </div>

          {/* 三个页签共用同一个「显示更多」文字按钮：放在白卡外面（不占卡片里的位置），
              灰色小字纯文字，点了变「加载中...」再放下一批。日记 / 朋友一次 10 条，通知一次 20 条 */}
          {tab === "notices" ? (
            notices.length > noticeLimit || loadingMoreNotices ? (
              <button
                type="button"
                className="diary-more-text-btn diary-hub-more-btn"
                disabled={loadingMoreNotices}
                onClick={loadMoreNotices}
              >
                {loadingMoreNotices ? "加载中..." : "显示更多通知"}
              </button>
            ) : null
          ) : (hasMoreEntries || loadingMore) ? (
            <button
              type="button"
              className="diary-more-text-btn diary-hub-more-btn"
              disabled={loadingMore}
              onClick={loadMoreEntries}
            >
              {loadingMore ? "加载中..." : "显示更多日记"}
            </button>
          ) : null}
        </div>
      </main>

      {tab === "mine" ? (
        <button
          type="button"
          className="diary-entry-write-btn"
          onClick={openUserCompose}
        >
          <NotebookPen size={18} strokeWidth={1.7} />
          <span>写日记</span>
        </button>
      ) : tab === "friends" ? (
        <button type="button" className="diary-entry-write-btn" onClick={() => setWritePanelOpen(true)}>
          <WandSparkles size={18} strokeWidth={1.7} />
          <span>让TA写</span>
        </button>
      ) : null}

      {writePanelOpen ? (
        <DiaryEntryWritePanel
          characters={characters}
          generatingCharacterIds={generatingCharacterIds}
          onGenerateMany={generateForCharacters}
          onClose={() => setWritePanelOpen(false)}
        />
      ) : null}

      {deleteCandidateEntry ? (
        <div
          className="nw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="diary-entry-delete-title"
          onClick={() => setDeleteCandidateEntry(null)}
        >
          <section className="nw-delete-confirm" onClick={event => event.stopPropagation()}>
            <div className="nw-delete-confirm-icon">
              <Trash2 size={24} strokeWidth={1.8} />
            </div>
            <h2 id="diary-entry-delete-title">删除日记</h2>
            <p>这篇日记会被删除，对应的短期记忆事件也会消失。</p>
            <div>
              <button type="button" className="nw-secondary-btn" onClick={() => setDeleteCandidateEntry(null)}>取消</button>
              <button type="button" className="nw-danger-btn" onClick={() => deleteEntry(deleteCandidateEntry)}>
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

function DiaryEntryCardContent({ entry, character, userIdentity, onOpenProfile, onDelete }: {
  entry: DiaryEntry;
  character?: Character;
  /** location 供时间戳上方那行显示「我的所在地」，其余字段照旧 */
  userIdentity?: Pick<UserIdentity, "name" | "avatarUrl" | "handle" | "location"> | null;
  /** 点头像进这一篇作者的（个人 / 角色）主页 */
  onOpenProfile?: () => void;
  /** 三点菜单里的「删除」 */
  onDelete?: () => void;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  /** 「喜欢」只是点亮状态，不入库（和详情页、个人主页一致） */
  const [liked, setLiked] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // 列表卡片只显示段落和引用；待办/要点/涂改这些要进详情页才看得到
  const preview = useMemo(() => {
    return entry.blocks
      .filter(block => block.type === "paragraph" || block.type === "quote")
      .map(blockPlainText)
      .filter(Boolean)
      .join("\n")
      .trim();
  }, [entry.blocks]);

  // 配图单独排成正方形格子放在正文上面
  const images = useMemo(
    () => entry.blocks
      .filter(block => block.type === "image")
      .map(mediaLabel)
      .filter(label => label.length > 0),
    [entry.blocks],
  );

  // 相册上传的真实图片：读出来渲染成正方形格子
  const assetIds = useMemo(
    () => entry.blocks
      .filter((block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image")
      .map(block => block.assetId)
      .filter((id): id is string => Boolean(id)),
    [entry.blocks],
  );
  const [uploadedUrls, setUploadedUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    if (assetIds.length === 0) return;
    let cancelled = false;
    void loadDiaryImages(assetIds).then(map => {
      if (!cancelled) setUploadedUrls(prev => ({ ...prev, ...map }));
    });
    return () => { cancelled = true; };
  }, [assetIds]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    // 检查在 6 行限制下是否产生溢出
    if (el.scrollHeight > el.clientHeight + 1) {
      setCanExpand(true);
    }
  }, [preview]);

  const isMine = entry.authorType === "user";
  // 我写的日记：作者名/头像/ID 都跟「当前账号」走（ID 就是「用户设置 → 资料」里那个）；
  // 日记自己的 username 字段早就没有输入入口了，不再读它。
  // TA 的日记显示角色名的拼音（同名自动补序号），不再露手机号格式的微信号
  const charHandle = character ? characterHandle(character) : "";
  const authorName = isMine ? (userIdentity?.name || "我") : entry.characterName;
  const avatar = isMine ? (userIdentity?.avatarUrl || "") : (character?.avatar || "");
  const username = isMine ? (userIdentity?.handle ?? "").trim() : "";
  const subline = isMine ? (username ? `@${username}` : "") : `@${charHandle}`;
  // 底部那把锁：只有「我写的」日记才有可见范围，私密 / 仅部分人可见挂锁，公开的不挂。
  // 角色写的日记没有可见范围这个概念，别给它们凭空挂一把锁。
  const lockLabel = isMine ? visibilityBadge(entry) : null;

  return (
    <div className="diary-flat-card-inner">
      {/* 第一行最左侧是32*32px的角色圆形头像，右侧第一行角色名（黑），第二行小一号字 ID（@角色名拼音） */}
      <div className="diary-flat-card-author-row">
        {/* 点头像进作者主页：卡片本身是个按钮，头像用 span + role 包一层，避免按钮套按钮 */}
        <span
          className={`diary-flat-card-avatar ${onOpenProfile ? "is-clickable" : ""}`}
          role={onOpenProfile ? "button" : undefined}
          tabIndex={onOpenProfile ? 0 : undefined}
          aria-label={onOpenProfile ? `查看${authorName}的主页` : undefined}
          onClick={(event) => {
            if (!onOpenProfile) return;
            event.stopPropagation();
            onOpenProfile();
          }}
          onKeyDown={(event) => {
            if (!onOpenProfile) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            onOpenProfile();
          }}
        >
          {avatar ? <img src={avatar} alt={authorName} /> : isMine ? <UserRound size={17} /> : <Bot size={18} />}
        </span>
        <div className="diary-flat-card-author-info">
          <span className="diary-flat-card-author-name">{authorName}</span>
          {subline ? <span className="diary-flat-card-author-id">{subline}</span> : null}
        </div>
      </div>

      {/* 配图：正文上方的格子，一张铺满整行、两张/四张排 2×2，其余三列。
          相册上传的真实图片排在描述型配图前面 */}
      {images.length + assetIds.length > 0 ? (
        <div className={mediaGalleryClass(images.length + assetIds.length)}>
          {assetIds.map((id, index) => (
            <div key={`${entry.id}-upload-${index}`} className="diary-media-tile is-photo">
              {uploadedUrls[id] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={uploadedUrls[id]} alt="" draggable={false} />
              ) : null}
            </div>
          ))}
          {images.map((label, index) => (
            <div key={`${entry.id}-image-${index}`} className="diary-media-tile">
              <span>{label}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 日记标题：配图下方、正文上方（和个人主页同一处位置） */}
      {entry.title ? <h3 className="diary-flat-card-title">{entry.title}</h3> : null}

      {/* 日记正文：只铺段落和引用，其余板块进详情页看。展开/收起按钮直接跟在文本后 */}
      {preview ? (
        <div
          ref={bodyRef}
          className={`diary-flat-card-body ${!isExpanded ? "is-clamped" : ""}`}
        >
          <span>{preview}</span>
          {canExpand && (
            <button
              type="button"
              className="diary-flat-card-expand-inline-btn"
              onClick={(e) => {
                e.stopPropagation();
                setIsExpanded(!isExpanded);
              }}
            >
              {isExpanded ? "收起" : "展开"}
            </button>
          )}
        </div>
      ) : null}

      {/* 时间戳上方那一行：天气图标 + 我的所在地 / TA的心情。
          组件内部用的就是下面这行同款容器与 time-group，所以缩进、字号、
          颜色、行高、图标大小全部跟时间戳一致 */}
      <DiaryWeatherIcon
        weather={entry.weather}
        mood={entry.mood}
        location={userIdentity?.location}
        isMine={isMine}
        size={CARD_ICON_CLOCK}
      />

      {/* 最后一行：左侧「时间戳 · 评论 · 爱心 · 锁」，最右侧横向三点菜单（菜单里只有删除）。
          时间戳和正文一样缩进到人名左边，由 CSS 的 --my-diary-author-indent 兜着 */}
      <div
        className="diary-flat-card-footer"
        // 这一行里的按钮各管各的，别冒泡上去触发「打开详情」
        onClick={event => event.stopPropagation()}
      >
        {/* 时钟和时分成一组（内部 4px），和个人主页的 .diary-profile-entry-time 一个节奏 */}
        <span className="diary-flat-card-time-group">
          <Clock3 size={CARD_ICON_CLOCK} className="diary-flat-clock-svg" strokeWidth={1.8} aria-hidden="true" />
          <time className="diary-flat-card-time">{formatEntryDateTime(entry.createdAt)}</time>
        </span>
        <button type="button" className="diary-flat-card-action" aria-label="评论">
          <MessageSquare size={CARD_ICON_COMMENT} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`diary-flat-card-action ${liked ? "is-liked" : ""}`}
          aria-label={liked ? "取消喜欢" : "喜欢"}
          aria-pressed={liked}
          onClick={() => setLiked(value => !value)}
        >
          <Heart
            size={CARD_ICON_HEART}
            strokeWidth={1.8}
            fill={liked ? "currentColor" : "none"}
            aria-hidden="true"
          />
        </button>
        {/* 非公开的日记才在爱心右边挂一把锁（公开的不显示）；颜色跟这行的字一样（currentColor） */}
        {lockLabel ? (
          <span className="diary-flat-card-lock" title={lockLabel} aria-label={lockLabel}>
            <LockIcon size={CARD_ICON_LOCK} />
          </span>
        ) : null}

        {/* 三点菜单推到最右侧；点开只有「删除」一项 */}
        <span className="diary-flat-card-more-wrap">
          <button
            type="button"
            className="diary-flat-card-action"
            aria-label="更多"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              event.stopPropagation();
              setMenuOpen(open => !open);
            }}
          >
            <DotsIcon />
          </button>
          {menuOpen ? (
            <>
              <span
                className="diary-flat-card-menu-backdrop"
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuOpen(false);
                }}
              />
              <span className="diary-flat-card-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={(event) => {
                    event.stopPropagation();
                    setMenuOpen(false);
                    onDelete?.();
                  }}
                >
                  删除
                </button>
              </span>
            </>
          ) : null}
        </span>
      </div>
    </div>
  );
}

function DiaryEntryCard({ entry, character, userIdentity, onClick, onOpenProfile, onDelete }: {
  entry: DiaryEntry;
  character?: Character;
  /** 原样转给 DiaryEntryCardContent，location 供时间戳上方那行用 */
  userIdentity?: Pick<UserIdentity, "name" | "avatarUrl" | "handle" | "location"> | null;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  /** 这卡片上头像点了进谁的主页（我 → "user"，角色 → 角色 id） */
  onOpenProfile?: (target: string) => void;
  /** 三点菜单里的「删除」 */
  onDelete?: (entry: DiaryEntry) => void;
}) {
  // 整张卡可点进详情，但底部那行有评论 / 爱心 / 三点几个真按钮，
  // 按钮里不能再套按钮，所以这里用 div + role="button"，键盘 Enter / 空格照样能进详情
  return (
    <div
      role="button"
      tabIndex={0}
      className="diary-flat-card"
      draggable={false}
      onContextMenu={event => event.preventDefault()}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        // 焦点在里面的按钮上时，键盘事件交给按钮自己处理
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClick(event as unknown as MouseEvent<HTMLElement>);
      }}
    >
      <DiaryEntryCardContent
        entry={entry}
        character={character}
        userIdentity={userIdentity}
        onOpenProfile={onOpenProfile
          ? () => onOpenProfile(entry.authorType === "user" ? "user" : entry.characterId)
          : undefined}
        onDelete={onDelete ? () => onDelete(entry) : undefined}
      />
    </div>
  );
}

type DiaryNotice = {
  id: string;
  text: string;
  time: string;
  isMine: boolean;
  characterId: string;
};

/**
 * 「通知」页签：把日记动态摊成一条条通知。
 * 一篇日记先有一条「发布了」，之后每改一次各多一条「更新了」——
 * 发布那条不会被改写成更新，改几次就留几条。
 */
function buildDiaryNotices(entries: DiaryEntry[]): DiaryNotice[] {
  const notices: DiaryNotice[] = [];
  for (const entry of entries) {
    const mine = entry.authorType === "user";
    const who = mine ? "你" : entry.characterName;
    // 没有标题就不带书名号，只留「谁发布了一则日记」
    const titlePart = entry.title ? `：《${entry.title}》` : "";
    notices.push({
      id: `${entry.id}-publish`,
      text: `${who}发布了一则日记${titlePart}`,
      time: entry.createdAt,
      isMine: mine,
      characterId: entry.characterId,
    });
    // 每次改动各一条；没有 updatedHistory 的老条目只能知道自己被改过，按一条算
    const history = entry.updatedHistory && entry.updatedHistory.length > 0
      ? entry.updatedHistory
      : (entry.updatedAt && entry.createdAt && entry.updatedAt !== entry.createdAt ? [entry.updatedAt] : []);
    history.forEach((at, index) => {
      notices.push({
        id: `${entry.id}-update-${index}`,
        text: `${who}更新了一则日记${titlePart}`,
        time: at,
        isMine: mine,
        characterId: entry.characterId,
      });
    });
  }
  return notices
    .sort((a, b) => {
      const timeA = new Date(a.time).getTime();
      const timeB = new Date(b.time).getTime();
      return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
    })
    // 上限放宽到 300：列表现在按 20 条分页「显示更多通知」，
    // 原来只留 60 条的话点两下就见底了
    .slice(0, 300);
}

/** 通知列表一页显示多少条：够一页才在白卡外面挂「显示更多通知」 */
const NOTICE_PAGE_SIZE = 20;

/** 通知列表本体（白卡里那一层）。分页由外层管，按钮也在白卡外面。 */
function DiaryHubNoticeList({ notices, characters, userIdentity }: {
  /** 这次要渲染的那些条（外层已经切好页） */
  notices: DiaryNotice[];
  characters: Character[];
  userIdentity: UserIdentity | null;
}) {
  if (notices.length === 0) {
    return (
      <div className="diary-entry-empty">
        <Clock3 size={32} strokeWidth={1.5} />
        <h2>还没有动态</h2>
        <p>有人写了日记，这里会出现记录。</p>
      </div>
    );
  }

  return (
    <ul className="diary-hub-notice-list">
      {notices.map(notice => {
        const character = characters.find(item => item.id === notice.characterId);
        const avatar = notice.isMine ? (userIdentity?.avatarUrl || "") : (character?.avatar || "");
        return (
          <li key={notice.id} className="diary-hub-notice">
            <span className="diary-hub-notice-avatar" aria-hidden="true">
              {avatar ? <img src={avatar} alt="" /> : notice.isMine ? <UserRound size={15} /> : <Bot size={15} />}
            </span>
            <span className="diary-hub-notice-text">{notice.text}</span>
            <time className="diary-hub-notice-time">{formatRelativeTime(notice.time)}</time>
          </li>
        );
      })}
    </ul>
  );
}

/* 字体 / 定时 / 回应 / 署名四个弹窗已并入用户设置页（diary-user-settings.tsx）；
   写日记 / 编辑日记已改成独立整页（diary-compose-page.tsx）。旧的弹窗表单和板块编辑器已删除。 */

function DiaryEntryWritePanel({ characters, generatingCharacterIds, onGenerateMany, onClose }: {
  characters: Character[];
  generatingCharacterIds: string[];
  onGenerateMany: (characterIds: string[], trigger?: DiaryEntryTrigger) => Promise<void> | void;
  onClose: () => void;
}) {
  const [selectedImmediateIds, setSelectedImmediateIds] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const busy = confirming || generatingCharacterIds.length > 0;

  const toggleImmediateCharacter = (characterId: string) => {
    setSelectedImmediateIds(prev => prev.includes(characterId)
      ? prev.filter(id => id !== characterId)
      : [...prev, characterId]);
  };

  const handleConfirm = async () => {
    if (busy || selectedImmediateIds.length === 0) return;
    setConfirming(true);
    try {
      await onGenerateMany(selectedImmediateIds, "manual");
      setSelectedImmediateIds([]);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="nw-modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <section className="diary-entry-settings diary-entry-write-panel" onClick={event => event.stopPropagation()}>
        <header>
          <div>
            <h2>让TA写一篇</h2>
            <p>选择角色后确认，会并行生成日记。</p>
          </div>
          <button type="button" className="diary-icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </header>

        <CharacterAvatarGrid
          characters={characters}
          selectedIds={selectedImmediateIds}
          busyIds={generatingCharacterIds}
          disabled={busy}
          onToggle={toggleImmediateCharacter}
        />
        {selectedImmediateIds.length > 0 ? (
          <button
            type="button"
            className={`diary-entry-confirm-btn ${confirming ? "is-loading" : ""}`}
            disabled={busy}
            onClick={handleConfirm}
            aria-busy={confirming}
          >
            <span className="note-wall-primary-content">
              {confirming ? <span className="note-wall-primary-spinner" aria-hidden="true" /> : null}
              <span>{confirming ? <DiaryWritingStatus /> : `确认（${selectedImmediateIds.length}）`}</span>
            </span>
          </button>
        ) : null}
      </section>
    </div>
  );
}

/** 日记详情：独立整页，顶部栏沿用「TA的手记」那套，下面是完整内容的日记卡片 */
function DiaryEntryDetailPage({ entry, character, userIdentity, fontStyle, onBack, onEdit, onDelete, onOpenProfile }: {
  entry: DiaryEntry;
  character?: Character;
  /** location 供时间戳上方那行显示「我的所在地」，其余字段照旧 */
  userIdentity?: Pick<UserIdentity, "name" | "avatarUrl" | "handle" | "location"> | null;
  fontStyle?: CSSProperties;
  onBack: () => void;
  onEdit: () => void;
  onDelete?: () => void;
  /** 点头像进作者主页 */
  onOpenProfile?: (target: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  // 「喜欢」「小纸条」只是点亮状态，不入库（跟参考代码一致）
  const [liked, setLiked] = useState(false);
  const [bookmarked, setBookmarked] = useState(false);
  /** 相册上传的真实图片：assetId → dataURL */
  const [detailImages, setDetailImages] = useState<Record<string, string>>({});
  /** 读到库里有记录、但 <img> 解不出来的图（历史里没转码就落库的 HEIC 等） */
  const [detailBroken, setDetailBroken] = useState<Record<string, boolean>>({});
  /** 图片是否已经从素材库读回来过：读完才敢说某张是「丢了」，否则只是还在读 */
  const [detailImagesLoaded, setDetailImagesLoaded] = useState(false);
  useEffect(() => {
    const ids = entry.blocks
      .filter((block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image")
      .map(block => block.assetId)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) {
      setDetailImagesLoaded(true);
      return;
    }
    let cancelled = false;
    void loadDiaryImages(ids).then(map => {
      if (cancelled) return;
      setDetailImages(prev => ({ ...prev, ...map }));
      setDetailImagesLoaded(true);
    });
    return () => { cancelled = true; };
  }, [entry.blocks]);
  // 详情页的图片单独汇总：上传的真实图片 + 文字图片，统一排在正文之后
  const detailMedia = useMemo(() => {
    const assetIds: string[] = [];
    const labels: string[] = [];
    for (const block of entry.blocks) {
      if (block.type !== "image") continue;
      if (block.assetId) assetIds.push(block.assetId);
      else labels.push(mediaLabel(block));
    }
    return { assetIds, labels };
  }, [entry.blocks]);
  const isMine = entry.authorType === "user";
  const authorName = isMine ? (userIdentity?.name || "我") : entry.characterName;
  const avatar = isMine ? (userIdentity?.avatarUrl || "") : (character?.avatar || "");
  // 和列表卡片一致：角色用角色名的拼音，我的日记用「用户设置 → 资料」里的 ID
  const charHandle = character ? characterHandle(character) : "";
  const username = isMine ? (userIdentity?.handle ?? "").trim() : "";
  const subline = isMine ? (username ? `@${username}` : "") : `@${charHandle}`;
  // 权限状态放在时间戳行最右侧；公开的不显示
  const permission = isMine ? visibilityBadge(entry) : null;

  return (
    <section className="diary-app diary-entry-app diary-detail-page" style={fontStyle}>
      {/* 详情页用普通顶部栏（返回箭头 + 居中标题），品牌栏只出现在两个列表页 */}
      <header className="diary-app-header diary-entry-header diary-detail-header">
        <button type="button" className="diary-icon-btn" onClick={onBack} aria-label="返回">
          <ChevronLeft size={20} />
        </button>
        <div>
          <h1>{`${authorName} • 日记`}</h1>
        </div>
        <span className="diary-header-spacer" />
      </header>

      <div className="diary-detail-scroll">
        <article className="diary-flat-card diary-detail-card">
          <div className="diary-flat-card-inner">
            {/* 第一行：头像 + 作者名 + 副行（@角色名拼音 / 我的 ID），与主页卡片一致；点头像进作者主页 */}
            <div className="diary-flat-card-author-row">
              <span
                className={`diary-flat-card-avatar ${onOpenProfile ? "is-clickable" : ""}`}
                role={onOpenProfile ? "button" : undefined}
                tabIndex={onOpenProfile ? 0 : undefined}
                aria-label={onOpenProfile ? `查看${authorName}的主页` : undefined}
                onClick={onOpenProfile
                  ? () => onOpenProfile(entry.authorType === "user" ? "user" : entry.characterId)
                  : undefined}
                onKeyDown={onOpenProfile
                  ? (event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onOpenProfile(entry.authorType === "user" ? "user" : entry.characterId);
                  }
                  : undefined}
              >
                {avatar ? <img src={avatar} alt={authorName} /> : isMine ? <UserRound size={17} /> : <Bot size={18} />}
              </span>
              <div className="diary-flat-card-author-info">
                <span className="diary-flat-card-author-name">{authorName}</span>
                {subline ? <span className="diary-flat-card-author-id">{subline}</span> : null}
              </div>
            </div>

            {entry.title ? <h2 className="diary-detail-title">{entry.title}</h2> : null}

            {/* 详情页不显示心情/天气/标签这些记号 */}

            {/* 完整内容：详情页把文字板块全部铺开；图片统一挪到后面按九宫格排 */}
            <div className="diary-entry-blocks diary-detail-blocks">
              {/* 正文只排文字类块；图片统一收在正文后面那一块九宫格里 */}
              {detailTextBlocks(entry.blocks).map((block, index) => (
                <DiaryBlockView key={`${block.type}-${index}`} block={block} />
              ))}
            </div>

            {/* 图片统一放在正文后面、时间戳前面，按九宫格排 */}
            {detailMedia.assetIds.length + detailMedia.labels.length > 0 ? (
              <div className={mediaGalleryClass(detailMedia.assetIds.length + detailMedia.labels.length)}>
                {detailMedia.assetIds.map((assetId, imageIndex) => (
                  <div key={`detail-upload-${imageIndex}`} className="diary-media-tile is-photo">
                    {detailImages[assetId] && !detailBroken[assetId] ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={detailImages[assetId]}
                        alt=""
                        draggable={false}
                        onError={() => setDetailBroken(prev => ({ ...prev, [assetId]: true }))}
                      />
                    ) : (
                      // 以前这里渲染成空白格：读者看不出是「图坏了」还是「还没加载完」
                      <span className="diary-media-tile-hint">
                        {detailBroken[assetId]
                          ? "加载失败"
                          : detailImagesLoaded ? "图片已丢失" : "加载中…"}
                      </span>
                    )}
                  </div>
                ))}
                {detailMedia.labels.map((label, imageIndex) => (
                  <div key={`detail-label-${imageIndex}`} className="diary-media-tile">
                    <span>{label}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {/* 时间戳上方那一行：天气图标 + 我的所在地 / TA的心情。
                和下面时间戳同一个容器与 time-group，所以样式完全一致；
                详情页时间图标大一号，这里也跟着用同一个常量 */}
            <DiaryWeatherIcon
              weather={entry.weather}
              mood={entry.mood}
              location={userIdentity?.location}
              isMine={isMine}
              size={CARD_ICON_CLOCK_DETAIL}
            />

            {/* 时间 / 锁和列表卡片、个人主页同一枚 lucide 图标；详情页时间图标大一号。
                时钟和时分包成一组，组内和行内都是 4px，不会把图标和文字拉开 */}
            <div className="diary-flat-card-footer">
              <span className="diary-flat-card-time-group">
                <Clock3
                  size={CARD_ICON_CLOCK_DETAIL}
                  className="diary-flat-clock-svg"
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
                <time className="diary-flat-card-time">{formatEntryDateTime(entry.createdAt)}</time>
              </span>
              {permission ? (
                <span className="diary-entry-permission">
                  <Lock size={CARD_ICON_LOCK} strokeWidth={1.8} aria-hidden="true" />
                  <span>{permission}</span>
                </span>
              ) : null}
            </div>

            {/* 时间戳下方一行伪按钮装饰：按文字宽度比例分格，格间分割线用相邻元素左侧 1px 阴影画 */}
            <div className="diary-detail-actions">
              <button
                type="button"
                className={`diary-detail-action ${liked ? "is-liked" : ""}`}
                onClick={() => setLiked(value => !value)}
                aria-pressed={liked}
              >
                <Heart size={21} strokeWidth={1.6} aria-hidden="true" />
                <span>喜欢</span>
              </button>
              <button
                type="button"
                className={`diary-detail-action ${bookmarked ? "is-bookmarked" : ""}`}
                onClick={() => setBookmarked(value => !value)}
                aria-pressed={bookmarked}
              >
                <Bookmark size={21} strokeWidth={1.6} aria-hidden="true" />
                <span>小纸条</span>
              </button>
              <button type="button" className="diary-detail-action">
                <Share size={21} strokeWidth={1.6} aria-hidden="true" />
                <span>存为图片</span>
              </button>
              <div className="diary-detail-more">
                <button
                  type="button"
                  className="diary-detail-action"
                  onClick={() => setMenuOpen(open => !open)}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label="更多操作"
                >
                  {/* 标准的三点省略号：三个等距实心圆，比 lucide 那版更居中、更规整 */}
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle cx="5" cy="12" r="1.9" />
                    <circle cx="12" cy="12" r="1.9" />
                    <circle cx="19" cy="12" r="1.9" />
                  </svg>
                </button>
                {menuOpen ? (
                  <>
                    <div className="diary-detail-more-backdrop" onClick={() => setMenuOpen(false)} />
                    <div className="diary-detail-more-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => { setMenuOpen(false); onEdit(); }}
                      >
                        编辑
                      </button>
                      {onDelete ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => { setMenuOpen(false); onDelete(); }}
                        >
                          删除
                        </button>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
            </div>
          </div>
        </article>
      </div>
    </section>
  );
}

function DiaryBlockView({ block }: { block: DiaryEntryBlock }) {
  // 涂改默认只显示「（有更改）」，点开才露出原句（不加删除线）
  const [correctionOpen, setCorrectionOpen] = useState(false);
  if (block.type === "quote") {
    return <blockquote className="diary-entry-quote">{block.text}</blockquote>;
  }
  if (block.type === "correction") {
    // 默认显示改写后的句子；点「（有更改）」换成改写前的原句，再点「（恢复）」换回来。
    // 没有改写后的内容时退回原句，按钮就不显示了。
    const revised = (block.replacement ?? "").trim();
    const shown = correctionOpen || !revised ? block.text : revised;
    const canToggle = Boolean(revised) && revised !== block.text;
    return (
      <p className="diary-entry-correction">
        <span className="diary-entry-correction-text">{shown}</span>
        {canToggle ? (
          <button
            type="button"
            className="diary-entry-correction-toggle"
            onClick={() => setCorrectionOpen(open => !open)}
            aria-expanded={correctionOpen}
          >
            {correctionOpen ? "（恢复）" : "（有更改）"}
          </button>
        ) : null}
      </p>
    );
  }
  if (block.type === "todo") {
    return (
      <section className="diary-entry-todo">
        {block.title ? <h3>{block.title}</h3> : null}
        <ul>
          {block.items.map((item, index) => (
            <li key={`${item.text}-${index}`} data-done={item.done ? "true" : "false"}>
              <span />
              <p>{item.text}</p>
            </li>
          ))}
        </ul>
      </section>
    );
  }
  if (block.type === "bullet") {
    return (
      <section className="diary-entry-todo diary-entry-bullets">
        {block.title ? <h3>{block.title}</h3> : null}
        <ul>
          {block.items.map((item, index) => (
            <li key={`${item}-${index}`}>
              <span />
              <p>{item}</p>
            </li>
          ))}
        </ul>
      </section>
    );
  }
  if (block.type === "image") {
    return (
      <figure className="diary-entry-image-block">
        <div>{block.description}</div>
        {block.caption ? <figcaption>{block.caption}</figcaption> : null}
      </figure>
    );
  }
  return <p className="diary-entry-paragraph">{block.text}</p>;
}
