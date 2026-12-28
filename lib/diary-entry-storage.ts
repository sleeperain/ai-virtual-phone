import { kvGet, kvRemove, kvSet, registerDynamicPrefix, registerKvMigration } from "./kv-db";
import {
  DEFAULT_DIARY_ENTRY_TIMER_SETTINGS,
  DEFAULT_DIARY_REPLY_RULES,
  type DiaryEntry,
  type DiaryEntryAuthorType,
  type DiaryEntryBlock,
  type DiaryEntryInput,
  type DiaryEntryPatch,
  type DiaryEntryTimerSettings,
  type DiaryEntryTodoItem,
  type DiaryEntryTrigger,
  type DiaryEntryVisibility,
  type DiaryFontKind,
  type DiaryReplyMode,
  type DiaryReplyRules,
} from "./diary-entry-types";
import { loadUserIdentities, resolveActiveUserIdentityId, resolveUserIdentity } from "./settings-storage";
import { resolveCharacterIdentityId } from "./persona-scope";

const ENTRIES_KEY = "ai_phone_diary_entries_v1";
/** 按用户身份分区的日记键前缀：每个账号（用户身份）各存一份，互不相混 */
const ENTRIES_KEY_PREFIX = `${ENTRIES_KEY}::`;
const TIMER_KEY = "ai_phone_diary_entry_timer_settings_v1";
const REPLY_RULES_KEY = "ai_phone_diary_reply_rules_v1";
/** 上次填过的「我」的 ID，新写日记时自动带出来 */
const DIARY_USERNAME_KEY = "ai_phone_diary_username_v1";
/** 写日记的默认署名（在「用户设置 → 署名」里配） */
const DIARY_SIGNATURE_KEY = "ai_phone_diary_signature_v1";
/** 新日记默认权限（在「用户设置 → 隐私」里配）：公开 / 仅好友 / 私密 */
const DIARY_DEFAULT_VISIBILITY_KEY = "ai_phone_diary_default_visibility_v1";
/** 手记专用的「我」的昵称：只作用在手记里，不改账号身份（UserIdentity）的昵称 */
const DIARY_SELF_NICKNAME_KEY_PREFIX = "ai_phone_diary_self_nickname_v1::";
/** 手记昵称改过了：手记页面收到后重读一次 */
export const DIARY_SELF_NICKNAME_UPDATED_EVENT = "diary-self-nickname-updated";
// "character" 字体沿用日记还没分裂成两本之前就有的老 key，老用户设置过的字体不会丢；
// "user" 字体是新加的独立一份，跟角色那份互不影响。
export const DIARY_ENTRY_FONT_ASSET_KEY = "ai_phone_diary_entry_font_asset_v1";
export const DIARY_ENTRY_FONT_SCALE_KEY = "ai_phone_diary_entry_font_scale_v1";
export const DIARY_ENTRY_USER_FONT_ASSET_KEY = "ai_phone_diary_entry_user_font_asset_v1";
export const DIARY_ENTRY_USER_FONT_SCALE_KEY = "ai_phone_diary_entry_user_font_scale_v1";
export const MOMENT_FONT_ASSET_KEY = "ai_phone_moment_font_asset_v1";
export const MOMENT_FONT_SCALE_KEY = "ai_phone_moment_font_scale_v1";
export const MOMENT_USER_FONT_ASSET_KEY = "ai_phone_moment_user_font_asset_v1";
export const MOMENT_CHAR_FONT_ASSET_KEY = "ai_phone_moment_char_font_asset_v1";

registerKvMigration(ENTRIES_KEY);
// 分区后的动态键（ai_phone_diary_entries_v1::<身份id>）也要从 localStorage 迁进 KV 库
registerDynamicPrefix(ENTRIES_KEY_PREFIX);
registerKvMigration(TIMER_KEY);
registerKvMigration(REPLY_RULES_KEY);
registerKvMigration(DIARY_USERNAME_KEY);
registerKvMigration(DIARY_SIGNATURE_KEY);
registerKvMigration(DIARY_DEFAULT_VISIBILITY_KEY);
registerKvMigration(DIARY_ENTRY_FONT_ASSET_KEY);
registerKvMigration(DIARY_ENTRY_FONT_SCALE_KEY);
registerKvMigration(DIARY_ENTRY_USER_FONT_ASSET_KEY);
registerKvMigration(DIARY_ENTRY_USER_FONT_SCALE_KEY);
registerKvMigration(MOMENT_FONT_ASSET_KEY);
registerKvMigration(MOMENT_FONT_SCALE_KEY);
registerKvMigration(MOMENT_USER_FONT_ASSET_KEY);
registerKvMigration(MOMENT_CHAR_FONT_ASSET_KEY);

function fontAssetKey(kind: DiaryFontKind): string {
  if (kind === "moment") return MOMENT_FONT_ASSET_KEY;
  if (kind === "moment-user") return MOMENT_USER_FONT_ASSET_KEY;
  if (kind === "moment-char") return MOMENT_CHAR_FONT_ASSET_KEY;
  return kind === "user" ? DIARY_ENTRY_USER_FONT_ASSET_KEY : DIARY_ENTRY_FONT_ASSET_KEY;
}

/** 片刻纪事的三份字体共用一个字号 */
function fontScaleKey(kind: DiaryFontKind): string {
  if (kind === "moment" || kind === "moment-user" || kind === "moment-char") return MOMENT_FONT_SCALE_KEY;
  return kind === "user" ? DIARY_ENTRY_USER_FONT_SCALE_KEY : DIARY_ENTRY_FONT_SCALE_KEY;
}

const DIARY_REPLY_MODES: DiaryReplyMode[] = ["none", "immediate", "delay", "merge"];

function normalizeAuthorType(value: unknown): DiaryEntryAuthorType {
  return value === "user" ? "user" : "character";
}

/** 可见范围：认不出来的（含老数据）一律当「私密」，不意外公开 */
function normalizeVisibility(value: unknown): DiaryEntryVisibility {
  return value === "public" || value === "partial" ? value : "private";
}

function normalizeVisibleTo(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map(item => cleanText(item, 120)).filter(Boolean))).slice(0, 60);
}

function normalizeReplyMode(value: unknown, fallback: DiaryReplyMode = "none"): DiaryReplyMode {
  return DIARY_REPLY_MODES.includes(value as DiaryReplyMode) ? (value as DiaryReplyMode) : fallback;
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return `${prefix}_${crypto.randomUUID()}`;
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, maxLength);
}

function cleanMultilineText(value: unknown, maxLength: number): string {
  return cleanText(value, maxLength)
    .replace(/\r\n?/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n");
}

function normalizeTags(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,，、\s]+/)
      : [];
  return Array.from(new Set(raw.map(item => cleanText(item, 16)).filter(Boolean))).slice(0, 5);
}

function normalizeTodoItems(value: unknown): DiaryEntryTodoItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): DiaryEntryTodoItem | null => {
      if (typeof item === "string") {
        const text = cleanText(item, 120);
        return text ? { text, done: false } : null;
      }
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const text = cleanText(record.text ?? record.content ?? record.title, 120);
      if (!text) return null;
      return { text, done: Boolean(record.done ?? record.completed ?? record.checked) };
    })
    .filter((item): item is DiaryEntryTodoItem => Boolean(item))
    .slice(0, 10);
}

/** 要点：字符串或 { text } 都认 */
function normalizeBulletItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => {
      if (typeof item === "string") return cleanText(item, 120);
      if (!item || typeof item !== "object") return "";
      const record = item as Record<string, unknown>;
      return cleanText(record.text ?? record.content ?? record.title, 120);
    })
    .filter(Boolean)
    .slice(0, 10);
}

function normalizeBlocks(value: unknown, fallbackBody = ""): DiaryEntryBlock[] {
  const raw = Array.isArray(value) ? value : [];
  const blocks = raw
    .map((block): DiaryEntryBlock | null => {
      if (typeof block === "string") {
        const text = cleanMultilineText(block, 900);
        return text ? { type: "paragraph", text } : null;
      }
      if (!block || typeof block !== "object") return null;
      const record = block as Record<string, unknown>;
      const type = cleanText(record.type, 32);
      if (type === "bullet" || type === "bullets" || type === "points") {
        const items = normalizeBulletItems(record.items ?? record.points ?? record.list);
        if (items.length === 0) return null;
        return {
          type: "bullet",
          title: cleanText(record.title ?? record.heading, 40),
          items,
        };
      }
      if (type === "todo" || type === "todos" || type === "list") {
        const items = normalizeTodoItems(record.items ?? record.todos ?? record.list);
        if (items.length === 0) return null;
        return {
          type: "todo",
          title: cleanText(record.title ?? record.heading, 40),
          items,
        };
      }
      if (type === "correction" || type === "strike" || type === "redaction") {
        const text = cleanText(record.text ?? record.from ?? record.old, 220);
        const replacement = cleanText(record.replacement ?? record.to ?? record.new, 220);
        if (!text && !replacement) return null;
        return {
          type: "correction",
          text: text || replacement,
          replacement: replacement || undefined,
        };
      }
      if (type === "image" || type === "picture" || type === "photo") {
        const description = cleanMultilineText(record.description ?? record.prompt ?? record.text ?? record.alt, 420);
        // 相册上传的真实图片：有 assetId 就不需要描述文字，二者有其一即可
        const assetId = cleanText(record.assetId, 160);
        if (!description && !assetId) return null;
        const assetCompressedAt = cleanText(record.assetCompressedAt, 40);
        return {
          type: "image",
          caption: cleanText(record.caption ?? record.title, 80),
          description,
          ...(assetId ? { assetId } : {}),
          ...(assetCompressedAt ? { assetCompressedAt } : {}),
        };
      }
      if (type === "quote") {
        const text = cleanMultilineText(record.text ?? record.content ?? record.body, 500);
        return text ? { type: "quote", text } : null;
      }
      const text = cleanMultilineText(record.text ?? record.content ?? record.body, 900);
      return text ? { type: "paragraph", text } : null;
    })
    .filter((block): block is DiaryEntryBlock => Boolean(block))
    .slice(0, 18);

  if (blocks.length > 0) return blocks;

  const paragraphs = cleanMultilineText(fallbackBody, 3000)
    .split(/\n{2,}|\n/)
    .map(text => text.trim())
    .filter(Boolean)
    .slice(0, 10);
  return paragraphs.map(text => ({ type: "paragraph", text }));
}

function formatDateLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, "0")}.${String(date.getDate()).padStart(2, "0")}`;
}

function normalizeTrigger(value: unknown): DiaryEntryTrigger {
  return value === "timer" ? "timer" : "manual";
}

/** 更新时刻列表：只留合法时间串，最多留最近 100 次（再多也不会无限膨胀） */
function normalizeUpdatedHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean)
    .slice(-100);
}

function diarySelfNicknameKey(): string {
  const id = resolveActiveDiaryIdentityId();
  return id ? `${DIARY_SELF_NICKNAME_KEY_PREFIX}${id}` : DIARY_SELF_NICKNAME_KEY_PREFIX;
}

/**
 * 手记里给「我」单独设的昵称：只影响手记（日记列表 / 详情 / 个人主页 / 提示词署名），
 * 和「设置 → 用户身份」里的账号昵称是两份，改这里不会动身份。没设过返回空串。
 */
export function loadDiarySelfNickname(): string {
  if (typeof window === "undefined") return "";
  const raw = kvGet(diarySelfNicknameKey());
  return typeof raw === "string" ? raw.trim().slice(0, 40) : "";
}

export function saveDiarySelfNickname(nickname: string): void {
  if (typeof window === "undefined") return;
  const value = String(nickname ?? "").trim().slice(0, 40);
  if (value) kvSet(diarySelfNicknameKey(), value);
  else kvRemove(diarySelfNicknameKey());
  window.dispatchEvent(new CustomEvent(DIARY_SELF_NICKNAME_UPDATED_EVENT));
}

/** 手记里显示的「我」的昵称：手记专用昵称优先，没设就跟着账号昵称 */
export function resolveDiarySelfNickname(identityName?: string | null): string {
  const own = loadDiarySelfNickname();
  if (own) return own;
  if (identityName !== undefined) return String(identityName ?? "").trim();
  try {
    return String(resolveUserIdentity(undefined, "diary")?.name ?? "").trim();
  } catch {
    return "";
  }
}

/** 用户写日记时填的 ID（作者名下方那行灰色小字）：记住上次填的，下次新写一篇自动带出来 */
export function loadDiaryUsername(): string {
  if (typeof window === "undefined") return "";
  const raw = kvGet(DIARY_USERNAME_KEY);
  return typeof raw === "string" ? raw.trim().slice(0, 40) : "";
}

export function saveDiaryUsername(username: string): void {
  if (typeof window === "undefined") return;
  const value = String(username ?? "").trim().replace(/^@+/, "").slice(0, 40);
  if (value) kvSet(DIARY_USERNAME_KEY, value);
  else kvRemove(DIARY_USERNAME_KEY);
}

/** 写日记的默认署名：改成在「用户设置 → 署名」里配，编辑页不再问 */
export function loadDiarySignature(): string {
  if (typeof window === "undefined") return "";
  const raw = kvGet(DIARY_SIGNATURE_KEY);
  return typeof raw === "string" ? raw.trim().slice(0, 40) : "";
}

export function saveDiarySignature(signature: string): void {
  if (typeof window === "undefined") return;
  const value = String(signature ?? "").trim().slice(0, 40);
  if (value) kvSet(DIARY_SIGNATURE_KEY, value);
  else kvRemove(DIARY_SIGNATURE_KEY);
}

/**
 * 新日记默认权限：在「用户设置 → 隐私」里选（公开 / 仅部分人可见 / 私密）。
 * 「仅部分人可见」还要连带记住勾了哪些角色，所以整个存成一个对象。
 */
export const DIARY_DEFAULT_VISIBILITY_OPTIONS: DiaryEntryVisibility[] = ["public", "partial", "private"];

export type DiaryDefaultVisibilitySetting = {
  visibility: DiaryEntryVisibility;
  /** visibility === "partial" 时默认勾上的角色 id 名单 */
  visibleTo: string[];
};

export const DEFAULT_DIARY_DEFAULT_VISIBILITY: DiaryDefaultVisibilitySetting = {
  visibility: "private",
  visibleTo: [],
};

export function loadDiaryDefaultVisibilitySetting(): DiaryDefaultVisibilitySetting {
  if (typeof window === "undefined") return { ...DEFAULT_DIARY_DEFAULT_VISIBILITY };
  try {
    const raw = kvGet(DIARY_DEFAULT_VISIBILITY_KEY);
    if (!raw) return { ...DEFAULT_DIARY_DEFAULT_VISIBILITY };
    const parsed = JSON.parse(raw) as { visibility?: unknown; visibleTo?: unknown };
    const visibility = normalizeVisibility(parsed.visibility);
    return {
      visibility,
      visibleTo: normalizeVisibleTo(parsed.visibleTo),
    };
  } catch {
    return { ...DEFAULT_DIARY_DEFAULT_VISIBILITY };
  }
}

export function saveDiaryDefaultVisibilitySetting(setting: Partial<DiaryDefaultVisibilitySetting>): void {
  if (typeof window === "undefined") return;
  const next = {
    visibility: normalizeVisibility(setting.visibility),
    visibleTo: normalizeVisibleTo(setting.visibleTo),
  };
  kvSet(DIARY_DEFAULT_VISIBILITY_KEY, JSON.stringify(next));
}

/**
 * 一篇「我的日记」在提示词里该显示的署名 —— 就是**手记里「我」的昵称**
 * （「用户设置 → 资料 → 昵称」那份手记专属昵称；没设过才退回账号身份的昵称）。
 *
 * 为什么不用条目里存的 `signature`：
 * 那是写这篇那一刻抄下来的快照，后来改了昵称它不跟着变，
 * 注入给角色的一直是个过期名字。
 *
 * 兜底顺序：
 *   1. 手记里「我」的昵称（手记专属，没设就退回账号身份昵称）；
 *   2. 条目里的快照（还没设昵称、或老数据）；
 *   3. 「我」——和列表卡片上 `userIdentity?.name || "我"` 的兜底一致。
 */
export function resolveDiaryUserSignature(entry: Pick<DiaryEntry, "signature">): string {
  const snapshot = (entry.signature ?? "").trim();
  if (typeof window === "undefined") return snapshot;
  const nickname = resolveDiarySelfNickname();
  if (nickname) return nickname;
  return snapshot || "我";
}

export function loadDiaryEntryFontAssetId(kind: DiaryFontKind = "character"): string | null {
  const raw = kvGet(fontAssetKey(kind));
  const id = typeof raw === "string" ? raw.trim() : "";
  return id || null;
}

export function saveDiaryEntryFontAssetId(assetId: string | null, kind: DiaryFontKind = "character"): void {
  const id = typeof assetId === "string" ? assetId.trim() : "";
  const key = fontAssetKey(kind);
  if (id) {
    kvSet(key, id);
  } else {
    kvRemove(key);
  }
}

export function loadDiaryEntryFontScale(kind: DiaryFontKind = "character"): number {
  const raw = Number(kvGet(fontScaleKey(kind)));
  if (!Number.isFinite(raw)) return 1;
  return Math.min(1.25, Math.max(0.85, Number(raw.toFixed(2))));
}

export function saveDiaryEntryFontScale(scale: number, kind: DiaryFontKind = "character"): void {
  const normalized = Math.min(1.25, Math.max(0.85, Number(scale.toFixed(2))));
  const key = fontScaleKey(kind);
  if (Math.abs(normalized - 1) < 0.001) {
    kvRemove(key);
    return;
  }
  kvSet(key, String(normalized));
}

export function normalizeDiaryEntry(raw: unknown): DiaryEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = cleanText(record.id, 120);
  const characterId = cleanText(record.characterId ?? record.character_id, 120);
  if (!id || !characterId) return null;

  const createdAt = typeof record.createdAt === "string"
    ? record.createdAt
    : typeof record.created_at === "string"
      ? record.created_at
      : new Date().toISOString();
  const body = cleanMultilineText(record.body ?? record.content ?? record.text, 6000);
  const blocks = normalizeBlocks(record.blocks, body);
  // 标题可以留空：不再拿正文前几个字顶上，也不塞「未命名日记」
  const title = cleanText(record.title, 80);

  return {
    id,
    characterId,
    characterName: cleanText(record.characterName ?? record.character_name, 80) || "角色",
    // 老数据没有这个字段：读到分区键时会被补上所属账号（见 loadDiaryEntriesForIdentity）
    ownerIdentityId: cleanText(record.ownerIdentityId ?? record.owner_identity_id, 120) || undefined,
    // 老数据没有这个字段：一律当成角色自己写的日记，跟以前行为一致。
    authorType: normalizeAuthorType(record.authorType ?? record.author_type),
    username: cleanText(record.username ?? record.userId ?? record.user_id, 40),
    visibility: normalizeVisibility(record.visibility),
    visibleTo: normalizeVisibleTo(record.visibleTo ?? record.visible_to),
    title,
    dateLabel: cleanText(record.dateLabel ?? record.date_label, 40) || formatDateLabel(createdAt),
    mood: cleanText(record.mood, 60),
    weather: cleanText(record.weather, 60),
    tags: normalizeTags(record.tags ?? record.labels),
    signature: cleanText(record.signature, 80),
    body: body || blocks.map(block => block.type === "paragraph" || block.type === "quote" ? block.text : "").filter(Boolean).join("\n\n"),
    blocks,
    trigger: normalizeTrigger(record.trigger),
    createdAt,
    updatedAt: typeof record.updatedAt === "string"
      ? record.updatedAt
      : typeof record.updated_at === "string"
        ? record.updated_at
        : createdAt,
    updatedHistory: normalizeUpdatedHistory(record.updatedHistory ?? record.updated_history),
    // 老数据没有这个字段：当成「上一次改动不是悄悄改的」，跟以前行为一致
    lastEditSilent: record.lastEditSilent === true,
  };
}

/** 每个用户身份（账号）各一份日记：键名带身份 id，彼此完全分开 */
function entriesKeyFor(identityId: string): string {
  return `${ENTRIES_KEY_PREFIX}${identityId}`;
}

function parseStoredEntries(raw: string | null | undefined): DiaryEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeDiaryEntry)
      .filter((entry): entry is DiaryEntry => Boolean(entry))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

/**
 * 解析结果的缓存：按「键 + 原始字符串」记忆。
 *
 * 日记一多（几百篇），每次进页面 / 每次开关弹窗都 JSON.parse + 逐篇规范化
 * 就是最重的一笔开销；而底层 kv 是同步缓存、内容没变时字符串引用也一样，
 * 这里命中缓存就可以整段跳过解析。
 *
 * 返回的是数组的浅拷贝：调用方（updateDiaryEntry 的 entries[index] = …、
 * filter 出来的新数组）改的是自己那份，不会污染缓存。
 */
const entriesParseCache = new Map<string, { raw: string; entries: DiaryEntry[] }>();

function parseStoredEntriesCached(cacheKey: string, raw: string | null | undefined): DiaryEntry[] {
  if (!raw) {
    entriesParseCache.delete(cacheKey);
    return [];
  }
  const hit = entriesParseCache.get(cacheKey);
  if (hit && hit.raw === raw) return hit.entries.slice();
  const parsed = parseStoredEntries(raw);
  entriesParseCache.set(cacheKey, { raw, entries: parsed });
  return parsed.slice();
}

function serializeEntries(entries: DiaryEntry[]): string {
  const normalized = entries
    .map(normalizeDiaryEntry)
    .filter((entry): entry is DiaryEntry => Boolean(entry))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 500);
  return JSON.stringify(normalized);
}

/** 当前正在用的用户身份（账号）id；一个身份都没有时返回空串 */
export function resolveActiveDiaryIdentityId(): string {
  try {
    return String(resolveActiveUserIdentityId() ?? "").trim();
  } catch {
    return "";
  }
}

/**
 * 老版本把全部日记都存在同一个键里（不分账号）。
 * 第一次用到分区存储时，把它们整批搬到「现在正在用的」这个身份名下——
 * 按用户确认过的口径：旧日记归当前账号，之后新写的才按账号分开。
 * 搬完就删掉旧键；一个身份都没有时什么都不做（保持原样，不会丢数据）。
 */
let legacyDiaryMigrated = false;
/**
 * 迁移目标永远是「现在正在用的」那个账号，不是调用方要读的那个账号。
 * （角色写日记 / 短期记忆注入也会调这里，它们可能先于手记页跑起来，
 *  按调用方算会把旧日记迁到别的账号名下。）
 */
function migrateLegacyDiaryEntries(): void {
  if (legacyDiaryMigrated) return;
  if (typeof window === "undefined") return;
  const activeId = resolveActiveDiaryIdentityId();
  // 一个身份都没有：什么都不做，旧键原样留着，等有身份了再迁
  if (!activeId) return;
  const legacyRaw = kvGet(ENTRIES_KEY);
  // 没有旧数据就是「没什么可迁」，标记成已完成即可
  legacyDiaryMigrated = true;
  if (!legacyRaw) return;
  const legacyEntries = parseStoredEntries(legacyRaw);
  const targetKey = entriesKeyFor(activeId);
  const existing = parseStoredEntries(kvGet(targetKey));
  const seen = new Set(existing.map(entry => entry.id));
  const merged = [
    ...existing,
    ...legacyEntries
      .filter(entry => !seen.has(entry.id))
      .map(entry => ({ ...entry, ownerIdentityId: activeId })),
  ];
  kvSet(targetKey, serializeEntries(merged));
  kvRemove(ENTRIES_KEY);
}

/** 读某个用户身份名下的全部日记（别的账号的读不到）。id 为空时回落到老键 */
export function loadDiaryEntriesForIdentity(identityId: string): DiaryEntry[] {
  if (typeof window === "undefined") return [];
  const id = String(identityId || "").trim();
  if (!id) return parseStoredEntriesCached(ENTRIES_KEY, kvGet(ENTRIES_KEY));
  migrateLegacyDiaryEntries();
  const key = entriesKeyFor(id);
  return parseStoredEntriesCached(key, kvGet(key))
    .map(entry => (entry.ownerIdentityId ? entry : { ...entry, ownerIdentityId: id }));
}

/** 写某个用户身份名下的日记（整份覆盖，其它账号那份不受影响） */
export function saveDiaryEntriesForIdentity(identityId: string, entries: DiaryEntry[]): void {
  if (typeof window === "undefined") return;
  const id = String(identityId || "").trim();
  if (!id) {
    kvSet(ENTRIES_KEY, serializeEntries(entries));
    return;
  }
  migrateLegacyDiaryEntries();
  kvSet(entriesKeyFor(id), serializeEntries(entries.map(entry => ({ ...entry, ownerIdentityId: id }))));
}

/**
 * 跨账号按 id 找一篇日记。
 * 回应队列到点的时候，用户可能已经切到别的账号上了：
 * 那时用「当前账号」去找会找不到、把待回应任务当成日记已删而丢掉。
 */
export function loadDiaryEntryAcrossIdentities(id: string): DiaryEntry | null {
  const entryId = String(id || "").trim();
  if (!entryId || typeof window === "undefined") return null;
  const identityId = locateDiaryEntryIdentityId(entryId);
  if (!identityId) return null;
  return loadDiaryEntriesForIdentity(identityId).find(entry => entry.id === entryId) ?? null;
}

/** 所有可能的日记存放位置：当前账号 + 身份列表里的每个账号 */
function listDiaryIdentityIds(): string[] {
  const ids: string[] = [];
  const active = resolveActiveDiaryIdentityId();
  if (active) ids.push(active);
  try {
    for (const identity of loadUserIdentities()) {
      const id = String(identity?.id ?? "").trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
  } catch {
    /* 身份列表读不出来就只处理当前账号 */
  }
  return ids;
}

/** 删掉某个用户身份（账号）名下的全部日记：删账号时调用 */
export function deleteDiaryEntriesForIdentity(identityId: string): void {
  const id = String(identityId || "").trim();
  if (!id || typeof window === "undefined") return;
  kvRemove(entriesKeyFor(id));
}

/**
 * 删掉某个角色相关的日记（删角色时调用）：
 * - 它自己写的日记（authorType === "character"）整条删掉，横跨所有账号分区；
 * - 用户写的日记保留，只把这个角色从「仅部分人可见」的名单里摘掉。
 */
export function deleteDiaryEntriesForCharacter(characterId: string): void {
  const id = String(characterId || "").trim();
  if (!id || typeof window === "undefined") return;
  migrateLegacyDiaryEntries();

  // 未分区的老键（理论上已迁移完，这里兜一层）
  const legacy = parseStoredEntries(kvGet(ENTRIES_KEY));
  if (legacy.length > 0) {
    let changed = false;
    const next = legacy
      .filter(entry => {
        if (entry.authorType === "character" && entry.characterId === id) {
          changed = true;
          return false;
        }
        return true;
      })
      .map(entry => {
        if (entry.visibleTo?.includes(id)) {
          changed = true;
          return { ...entry, visibleTo: entry.visibleTo.filter(cid => cid !== id) };
        }
        return entry;
      });
    if (changed) kvSet(ENTRIES_KEY, serializeEntries(next));
  }

  // 每个账号分区各扫一遍
  for (const identityId of listDiaryIdentityIds()) {
    const entries = loadDiaryEntriesForIdentity(identityId);
    if (entries.length === 0) continue;
    let changed = false;
    const next = entries
      .filter(entry => {
        if (entry.authorType === "character" && entry.characterId === id) {
          changed = true;
          return false;
        }
        return true;
      })
      .map(entry => {
        if (entry.visibleTo?.includes(id)) {
          changed = true;
          return { ...entry, visibleTo: entry.visibleTo.filter(cid => cid !== id) };
        }
        return entry;
      });
    if (changed) saveDiaryEntriesForIdentity(identityId, next);
  }
}

/** 当前账号的日记 */
export function loadDiaryEntries(): DiaryEntry[] {
  if (typeof window === "undefined") return [];
  return loadDiaryEntriesForIdentity(resolveActiveDiaryIdentityId());
}

export function saveDiaryEntries(entries: DiaryEntry[]): void {
  if (typeof window === "undefined") return;
  saveDiaryEntriesForIdentity(resolveActiveDiaryIdentityId(), entries);
}

/**
 * 新日记归哪个账号：
 *   - 角色写的 → 跟着角色走（角色绑定在哪个账号，日记就存到那个账号名下）；
 *   - 用户写的 → 当前正在用的账号。
 */
function resolveDiaryOwnerIdentityId(input: DiaryEntryInput): string {
  const explicit = cleanText(input.ownerIdentityId, 120);
  if (explicit) return explicit;
  if (normalizeAuthorType(input.authorType) === "character") {
    try {
      const bound = resolveCharacterIdentityId(cleanText(input.characterId, 120));
      if (bound) return bound;
    } catch {
      /* 绑定读不出来就按当前账号 */
    }
  }
  return resolveActiveDiaryIdentityId();
}

/** 这条日记存在哪个账号名下：先看当前账号，找不到再逐个数（角色日记可能跟着角色绑定的账号） */
function locateDiaryEntryIdentityId(entryId: string): string {
  const active = resolveActiveDiaryIdentityId();
  if (!active) return "";
  const candidates = [active];
  try {
    for (const identity of loadUserIdentities()) {
      const id = String(identity?.id ?? "").trim();
      if (id && !candidates.includes(id)) candidates.push(id);
    }
  } catch {
    /* 身份列表读不出来就只找当前账号 */
  }
  for (const id of candidates) {
    if (loadDiaryEntriesForIdentity(id).some(entry => entry.id === entryId)) return id;
  }
  return active;
}

export function createDiaryEntry(input: DiaryEntryInput): DiaryEntry {
  const now = new Date().toISOString();
  const body = cleanMultilineText(input.body, 6000);
  const ownerIdentityId = resolveDiaryOwnerIdentityId(input);
  const entry: DiaryEntry = {
    id: generateId("diary_entry"),
    characterId: cleanText(input.characterId, 120),
    characterName: cleanText(input.characterName, 80) || "角色",
    ownerIdentityId: ownerIdentityId || undefined,
    authorType: normalizeAuthorType(input.authorType),
    username: cleanText(input.username, 40),
    visibility: normalizeVisibility(input.visibility),
    visibleTo: normalizeVisibleTo(input.visibleTo),
    // 标题留空就留空，不要用正文开头冒充标题
    title: cleanText(input.title, 80),
    dateLabel: cleanText(input.dateLabel, 40) || formatDateLabel(now),
    mood: cleanText(input.mood, 60),
    weather: cleanText(input.weather, 60),
    tags: normalizeTags(input.tags),
    signature: cleanText(input.signature, 80),
    body,
    blocks: normalizeBlocks(input.blocks, body),
    trigger: input.trigger ?? "manual",
    createdAt: now,
    updatedAt: now,
    // 新条目还没被改过
    updatedHistory: [],
  };
  // 只写进它所属那个账号的那一份，别的账号完全不受影响
  saveDiaryEntriesForIdentity(ownerIdentityId, [entry, ...loadDiaryEntriesForIdentity(ownerIdentityId)]);
  return entry;
}

/** 编辑一篇已存在的日记（角色日记订正、用户日记改稿都走这个）；找不到时返回 null。*/
export function updateDiaryEntry(id: string, patch: DiaryEntryPatch): DiaryEntry | null {
  if (!id) return null;
  // 日记存在它所属的那个账号名下，改的时候去那一份里找，不去动别的账号
  const storeIdentityId = locateDiaryEntryIdentityId(id);
  const entries = loadDiaryEntriesForIdentity(storeIdentityId);
  const index = entries.findIndex(entry => entry.id === id);
  if (index < 0) return null;
  const current = entries[index];
  const now = new Date().toISOString();
  const body = patch.body !== undefined ? cleanMultilineText(patch.body, 6000) : current.body;
  const blocks = patch.blocks !== undefined ? normalizeBlocks(patch.blocks, body) : current.blocks;
  // 每次改动追加一个时刻，「通知」里就每次更新各留一条。
  // 老条目可能已经被改过却没有历史：先把它的 updatedAt 补记进去，免得丢掉那一次。
  // silent（用户替角色订正日记）不记历史：那本来就是「你更新了一则日记」这种莫名其妙的通知。
  const history = current.updatedHistory ?? [];
  // 上一次如果是悄悄改的（lastEditSilent），那次虽然动过 updatedAt，但不算一次真正的更新，
  // 不能再拿 updatedAt 兜进历史里——否则下一次编辑就会冒出「更新了」。
  const baseHistory = history.length > 0 || current.lastEditSilent === true
    ? history
    : (current.updatedAt && current.updatedAt !== current.createdAt ? [current.updatedAt] : []);
  const updatedHistory = patch.silent ? baseHistory : [...baseHistory, now].slice(-100);
  // 悄悄改还有一项修补：老版本把这次改动的时间戳推到了 updatedAt 上、历史里却是空的，
  // 后面某次编辑会顺着 updatedAt 把它当成一次「更新了」。这里把这种空历史的 updatedAt 归位到创建时刻。
  const silentResetUpdatedAt = patch.silent && history.length === 0;
  const updated: DiaryEntry = {
    ...current,
    username: patch.username !== undefined ? cleanText(patch.username, 40) : current.username,
    visibility: patch.visibility !== undefined ? normalizeVisibility(patch.visibility) : current.visibility,
    visibleTo: patch.visibleTo !== undefined ? normalizeVisibleTo(patch.visibleTo) : current.visibleTo,
    title: patch.title !== undefined ? cleanText(patch.title, 80) : current.title,
    dateLabel: patch.dateLabel !== undefined ? cleanText(patch.dateLabel, 40) || current.dateLabel : current.dateLabel,
    mood: patch.mood !== undefined ? cleanText(patch.mood, 60) : current.mood,
    weather: patch.weather !== undefined ? cleanText(patch.weather, 60) : current.weather,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : current.tags,
    signature: patch.signature !== undefined ? cleanText(patch.signature, 80) : current.signature,
    body,
    blocks,
    trigger: patch.trigger ?? current.trigger,
    // 悄悄改（用户替角色订正措辞）不动 updatedAt：它唯一的消费方就是「通知」，
    // 一旦把时间戳推到本次，下一次编辑推算旧改动时又会把它当成一次「更新了」
    updatedAt: patch.silent
      ? (silentResetUpdatedAt ? current.createdAt : current.updatedAt)
      : now,
    updatedHistory,
    lastEditSilent: Boolean(patch.silent),
  };
  entries[index] = updated;
  saveDiaryEntriesForIdentity(storeIdentityId, entries);
  return updated;
}

export function deleteDiaryEntry(id: string): void {
  if (!id) return;
  const storeIdentityId = locateDiaryEntryIdentityId(id);
  const rest = loadDiaryEntriesForIdentity(storeIdentityId).filter(entry => entry.id !== id);
  saveDiaryEntriesForIdentity(storeIdentityId, rest);
}

export function loadDiaryReplyRules(): DiaryReplyRules {
  if (typeof window === "undefined") return DEFAULT_DIARY_REPLY_RULES;
  try {
    const raw = kvGet(REPLY_RULES_KEY);
    if (!raw) return DEFAULT_DIARY_REPLY_RULES;
    const parsed = JSON.parse(raw) as Partial<DiaryReplyRules>;
    const defaultRule = parsed.default && typeof parsed.default === "object" ? parsed.default : DEFAULT_DIARY_REPLY_RULES.default;
    const characters: DiaryReplyRules["characters"] = {};
    if (parsed.characters && typeof parsed.characters === "object") {
      for (const [characterId, rule] of Object.entries(parsed.characters)) {
        if (!rule || typeof rule !== "object") continue;
        const mode = normalizeReplyMode((rule as Record<string, unknown>).mode, "none");
        const isInherit = (rule as Record<string, unknown>).mode === "inherit";
        characters[characterId] = {
          mode: isInherit ? "inherit" : mode,
          delayHours: Math.max(0.05, Math.min(720, Number((rule as Record<string, unknown>).delayHours) || 24)),
        };
      }
    }
    return {
      default: {
        mode: normalizeReplyMode(defaultRule.mode, "none"),
        delayHours: Math.max(0.05, Math.min(720, Number(defaultRule.delayHours) || 24)),
      },
      characters,
    };
  } catch {
    return DEFAULT_DIARY_REPLY_RULES;
  }
}

export function saveDiaryReplyRules(rules: DiaryReplyRules): void {
  if (typeof window === "undefined") return;
  kvSet(REPLY_RULES_KEY, JSON.stringify(rules));
}

/** 按"跟随默认 → 角色自己设置"解析出某个角色实际生效的回应规则。*/
export function resolveDiaryReplyRule(rules: DiaryReplyRules, characterId: string): { mode: DiaryReplyMode; delayHours: number } {
  const own = rules.characters[characterId];
  if (!own || own.mode === "inherit") return rules.default;
  return {
    mode: normalizeReplyMode(own.mode, rules.default.mode),
    delayHours: Math.max(0.05, Math.min(720, Number(own.delayHours) || rules.default.delayHours)),
  };
}

export function clampDiaryIntervalHours(value: unknown): number {
  return Math.max(1, Math.min(720, Number(value) || 24));
}

/** 这个角色现在在不在定时里：总开关开着，且名单为空（= 全部）或名单里有它 */
export function isDiaryCharacterScheduled(settings: DiaryEntryTimerSettings, characterId: string): boolean {
  return settings.enabled && (settings.characterIds.length === 0 || settings.characterIds.includes(characterId));
}

export function diaryCharacterIntervalHours(settings: DiaryEntryTimerSettings, characterId: string): number {
  return settings.intervalHoursByCharacter?.[characterId] ?? settings.intervalHours;
}

/**
 * 在某个角色的日记本里开关定时，只动这一个角色。名单为空表示「全部角色」：
 * 总开关关着时打开 = 只给它开；「全部」里关掉它要先展开成具体名单；关掉最后一个就关总开关（不能留空名单，空名单又成了全部）
 */
export function setDiaryCharacterScheduled(
  settings: DiaryEntryTimerSettings,
  characterId: string,
  scheduled: boolean,
  allCharacterIds: string[],
): DiaryEntryTimerSettings {
  if (scheduled) {
    if (!settings.enabled) return { ...settings, enabled: true, characterIds: [characterId] };
    if (settings.characterIds.length === 0 || settings.characterIds.includes(characterId)) return settings;
    return { ...settings, characterIds: [...settings.characterIds, characterId] };
  }
  if (!isDiaryCharacterScheduled(settings, characterId)) return settings;
  const current = settings.characterIds.length === 0 ? allCharacterIds : settings.characterIds;
  const rest = current.filter(id => id !== characterId);
  return rest.length === 0
    ? { ...settings, enabled: false, characterIds: [] }
    : { ...settings, characterIds: rest };
}

export function loadDiaryEntryTimerSettings(): DiaryEntryTimerSettings {
  if (typeof window === "undefined") return DEFAULT_DIARY_ENTRY_TIMER_SETTINGS;
  try {
    const raw = kvGet(TIMER_KEY);
    if (!raw) return DEFAULT_DIARY_ENTRY_TIMER_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<DiaryEntryTimerSettings>;
    const lastRunAtByCharacter = parsed.lastRunAtByCharacter && typeof parsed.lastRunAtByCharacter === "object"
      ? Object.fromEntries(Object.entries(parsed.lastRunAtByCharacter).map(([key, value]) => [key, String(value)]))
      : {};
    const intervalHoursByCharacter = parsed.intervalHoursByCharacter && typeof parsed.intervalHoursByCharacter === "object"
      ? Object.fromEntries(Object.entries(parsed.intervalHoursByCharacter)
        .filter(([, value]) => Number(value) > 0)
        .map(([key, value]) => [key, clampDiaryIntervalHours(value)]))
      : {};
    return {
      enabled: Boolean(parsed.enabled),
      intervalHours: clampDiaryIntervalHours(parsed.intervalHours),
      characterIds: Array.isArray(parsed.characterIds) ? parsed.characterIds.map(String).filter(Boolean) : [],
      lastRunAtByCharacter,
      intervalHoursByCharacter,
    };
  } catch {
    return DEFAULT_DIARY_ENTRY_TIMER_SETTINGS;
  }
}

export function saveDiaryEntryTimerSettings(settings: DiaryEntryTimerSettings): void {
  if (typeof window === "undefined") return;
  kvSet(TIMER_KEY, JSON.stringify({
    enabled: Boolean(settings.enabled),
    intervalHours: clampDiaryIntervalHours(settings.intervalHours),
    characterIds: settings.characterIds,
    lastRunAtByCharacter: settings.lastRunAtByCharacter,
    intervalHoursByCharacter: settings.intervalHoursByCharacter ?? {},
  }));
}
