export type DiaryEntryTrigger = "manual" | "timer";

export type DiaryEntryAuthorType = "character" | "user";

/** 手记里各自一套字体的几本：TA的日记、我的日记、片刻纪事。
 *  片刻纪事另有两份：聊天里收的「我」说的话、角色说的话各用各的（没传就跟片刻纪事那份走） */
export type DiaryFontKind = DiaryEntryAuthorType | "moment" | "moment-user" | "moment-char";

export type DiaryEntryTodoItem = {
  text: string;
  done: boolean;
};

export type DiaryEntryBlock =
  | { type: "paragraph"; text: string }
  | { type: "quote"; text: string }
  | { type: "correction"; text: string; replacement?: string }
  | { type: "todo"; title?: string; items: DiaryEntryTodoItem[] }
  /** 要点：一串 • 列表项，不能勾 */
  | { type: "bullet"; title?: string; items: string[] }
  | {
      type: "image";
      caption?: string;
      description: string;
      /**
       * 用户从相册上传的真实图片：存阅读图片库 / 主题图片库的 asset id（data URL 在库里）。
       * 老数据没有这个字段，只有 description（描述型配图，聊天里生成的那种）。
       */
      assetId?: string;
      /** 自动维护把这批图片重新压缩过的时刻（有了就不再重复压） */
      assetCompressedAt?: string;
    };

/** 用户写日记时选的可见范围：私密 / 公开 / 仅部分人可见 / 仅好友 */
export type DiaryEntryVisibility = "private" | "public" | "partial" | "friends";

export type DiaryEntry = {
  id: string;
  characterId: string;
  characterName: string;
  /** 这篇日记属于哪个用户身份（账号）。日记按身份分开存，一个账号看不到另一个的 */
  ownerIdentityId?: string;
  /** "character"（角色写自己的日记，默认，兼容老数据）| "user"（用户手写，给角色看的日记） */
  authorType: DiaryEntryAuthorType;
  /** 仅 authorType === "user" 时有意义：作者名下方那行灰色 ID（不带 @ 存入，展示时补） */
  username?: string;
  /** 仅 authorType === "user" 时有意义：这篇日记给谁看。老数据没有就按「私密」处理 */
  visibility?: DiaryEntryVisibility;
  /** visibility === "partial" 时能看到的角色 id 名单 */
  visibleTo?: string[];
  title: string;
  dateLabel: string;
  mood: string;
  weather: string;
  tags: string[];
  /** 仅 authorType === "user" 时有意义：写在日记末尾的署名 */
  signature: string;
  body: string;
  blocks: DiaryEntryBlock[];
  trigger: DiaryEntryTrigger;
  createdAt: string;
  updatedAt: string;
  /** 每次改动的时刻（升序）。「通知」里每次更新各算一条，所以这里必须逐次记下来；
   *  没有这个字段的老条目只知道自己被改过，按一条更新处理 */
  updatedHistory?: string[];
  /** 上一次改动是不是「悄悄改的」（用户替角色订正措辞等）。
   *  这种改动会照常更新 updatedAt，但不进 updatedHistory；
   *  有了这个标记，下一次编辑推算旧改动时才不会把这次悄悄改又当成一次「更新了」 */
  lastEditSilent?: boolean;
};

/**
 * 角色能不能读到时用户手写的那篇日记（决定它会不会被注入短期记忆、能不能被回应）。
 *
 * 用户日记的 `characterId` 只是存储归属（写的时候借列表第一位角色挂上去），
 * 并不代表「写给谁看」——真正决定谁能看的是 visibility：
 * - private：谁都看不到（默认，老数据也按这个算）
 * - public：所有角色都能看到
 * - partial：只有 visibleTo 里列出的角色能看到
 *
 * 角色自己写的日记不走这里，属于角色本人。
 */
export function canCharacterSeeUserDiary(
  entry: Pick<DiaryEntry, "visibility" | "visibleTo"> & { ownerIdentityId?: string },
  characterId: string,
  characterOwnerIdentityId?: string,
  options?: { isChatFriend?: boolean },
): boolean {
  if (!characterId) return false;
  // 账号之间的日记互不相通：日记属于哪个账号，就只给「绑定在那个账号上」的角色看。
  // 哪怕这篇是「公开」，也不跨账号——公开只在这个账号自己的角色之间生效。
  const entryOwner = (entry.ownerIdentityId ?? "").trim();
  const characterOwner = (characterOwnerIdentityId ?? "").trim();
  if (entryOwner && characterOwner && entryOwner !== characterOwner) return false;
  const visibility = entry.visibility ?? "private";
  if (visibility === "public") return true;
  // 仅好友：只有「在聊天里已经和用户成为好友（有聊天联系人）」的角色能看
  if (visibility === "friends") return Boolean(options?.isChatFriend);
  if (visibility === "partial") return (entry.visibleTo ?? []).includes(characterId);
  return false;
}

export type DiaryEntryInput = {
  characterId: string;
  characterName: string;
  /** 不传就按「角色写的跟角色绑定的账号走、用户写的跟当前账号走」自动定 */
  ownerIdentityId?: string;
  authorType?: DiaryEntryAuthorType;
  username?: string;
  visibility?: DiaryEntryVisibility;
  visibleTo?: string[];
  title: string;
  dateLabel?: string;
  mood?: string;
  weather?: string;
  tags?: string[];
  signature?: string;
  body: string;
  blocks: DiaryEntryBlock[];
  trigger?: DiaryEntryTrigger;
};

/** 编辑一篇已存在日记时可以改的字段；不传的字段保持原样 */
export type DiaryEntryPatch = Partial<Omit<DiaryEntryInput, "characterId" | "authorType">> & {
  /** true = 这次编辑不记改动历史（「通知」里不会多出一条「更新了」）。
   *  用户替角色订正日记走这条，免得本来是角色的日记却冒出「你更新了一则日记」 */
  silent?: boolean;
};

export type DiaryEntryTimerSettings = {
  enabled: boolean;
  intervalHours: number;
  characterIds: string[];
  lastRunAtByCharacter: Record<string, string>;
  /** 在某个角色的日记本里单独设的间隔；没设的用 intervalHours */
  intervalHoursByCharacter: Record<string, number>;
};

export const DEFAULT_DIARY_ENTRY_TIMER_SETTINGS: DiaryEntryTimerSettings = {
  enabled: false,
  intervalHours: 24,
  characterIds: [],
  lastRunAtByCharacter: {},
  intervalHoursByCharacter: {},
};

// ── 用户写日记后，角色如何回应（手记 App「我的日记」专用） ──────────

export type DiaryReplyMode = "none" | "immediate" | "delay" | "merge";

export type DiaryReplyRule = {
  mode: DiaryReplyMode;
  delayHours: number;
};

/** 角色单独设置：mode 比 DiaryReplyRule 多一个 "inherit"（跟随 default）。
 *  故意不写成 `DiaryReplyRule & { mode: ... }`——交叉类型会把两个 mode 字段
 *  取交集，"inherit" 不在 DiaryReplyMode 里，交出来的类型反而丢了 "inherit"。 */
export type DiaryReplyCharacterRule = {
  mode: DiaryReplyMode | "inherit";
  delayHours: number;
};

export type DiaryReplyRules = {
  default: DiaryReplyRule;
  /** 未出现在这里的角色跟随 default；mode 为 "inherit" 也表示跟随 default */
  characters: Record<string, DiaryReplyCharacterRule>;
};

export const DEFAULT_DIARY_REPLY_RULE: DiaryReplyRule = { mode: "none", delayHours: 24 };

export const DEFAULT_DIARY_REPLY_RULES: DiaryReplyRules = {
  default: DEFAULT_DIARY_REPLY_RULE,
  characters: {},
};
