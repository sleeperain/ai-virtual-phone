// lib/short-term-assembler.ts
// Reads native app data (chat messages, moments posts/comments) and provides
// a unified timeline. Replaces the old ShortTermEvent IndexedDB approach.
// Used by: memory-bank-page (UI display), memory-summarizer (summarization input).

import { isCalendarChangeNotice, isReadingDiscussMessage, isSystemInstructionMessage, loadChatSessions, loadChatMessages, loadChatContacts, type ChatMessage } from "./chat-storage";
import { buildGroupAdminBracketText } from "./group-admin";
import { loadMomentPosts, loadMomentComments } from "./moments-storage";
import { loadCharacters } from "./character-storage";
import { resolveUserIdentity } from "./settings-storage";
import { loadMemoryConfig } from "./memory-storage";
import { resolveShortTermTokenBudget, type MemoryConfig } from "./memory-types";
import { estimateTokens } from "./token-counter";
import { loadStoryProjectionEntries } from "./story-storage";
import { buildTwoLevelMomentThreads } from "./moments-comment-threading";
import { loadVnProjectionEntries } from "./vn-storage";
import { loadMapProjectionEntries, loadMapSharedProjectionEntries } from "./map-storage";
import { loadGameProjectionEntries } from "./game-storage";
import { loadDiaryEntries, loadDiaryEntriesForIdentity, resolveDiaryUserSignature } from "./diary-entry-storage";
import { resolveCharacterIdentityId } from "./persona-scope";
import { canCharacterSeeUserDiary, type DiaryEntry, type DiaryEntryBlock } from "./diary-entry-types";
import { loadNoteWallProjectionEntries } from "./notewall-memory";
import { loadXiaohongshuProjectionEntries } from "./xiaohongshu-memory";
import { formatXiaohongshuShareForPrompt } from "./chat-share";
import { loadBlackMarketTheaterProjectionEntries } from "./black-market-storage";
import { loadInterviewMagazineProjectionEntries } from "./interview-magazine-memory";
import { loadCoCreateProjectionEntries } from "./cocreate-memory";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import { renderUserNameMacro } from "./user-macro";
import { loadChatOfflineProjectionEntries } from "./chat-offline-storage";
import { loadCheckPhoneProjectionEntries } from "./checkphone-storage";
import { formatShoppingPaymentRequestHistory } from "./shopping-payment-request";
import { loadCustomAppTimelineEntries } from "./custom-app-storage";
import { loadRoamingTimelineEntries } from "./character-roaming-storage";
import { formatReadingAnnotationMemo, loadReadingAnnotationMemos, readingMemoLabel, resolveReadingMemoKind } from "./reading-memory";
import {
    canCharacterSeeMomentPost,
    getVisibleMomentCommentsForCharacter,
    getVisibleMomentLikesForCharacter,
} from "./character-world-storage";
import {
    formatPromptEventLabel,
    formatPromptTimestamp,
    formatStoredPromptEventContent,
    resolvePromptTimeAware,
    type PromptTimestampOptions,
} from "./prompt-time";

function formatPhotoDirectiveForPrompt(msg: ChatMessage): string {
    const description = msg.mediaData?.label?.trim() || "图片";
    const mode = msg.mediaData?.useReferenceImage === true ? "使用参考图" : "不使用参考图";
    return `[照片:${mode}:${description}]`;
}

export type NativeTimelineEntry = {
    id: string;
    sourceApp: "chat" | "moments" | "story" | "vn" | "map" | "game" | "diary" | "xiaohongshu" | "interview_magazine" | "cocreate" | "checkphone" | "custom_app" | "reading";
    sourceDetail?: "direct" | "group" | "system" | "story" | "chat_offline" | "game" | "diary_entry" | "notewall" | "xiaohongshu" | "black_market_theater" | "interview_issue" | "interview_shared_issue" | "cocreate_project" | "checkphone" | "custom_app_event" | "reading_annotation" | "reading_comment" | "reading_summary"; // chat sub-type: 1:1 vs group chat vs system note；reading 的 annotation=批注 / comment=段评 / summary=区间总结
    authorType?: "user" | "character" | "npc"; // who authored this entry
    postAuthorType?: "user" | "character"; // for moments: who owns the parent post
    sessionId?: string;
    groupSessionId?: string; // for group chat: which group session
    groupName?: string;      // for group chat: display name of the group
    timestamp: string; // ISO date
    content: string;   // formatted content for display / summarization
    momentsMeta?: NativeMomentMeta;
    customAppId?: string;
    customAppName?: string;
    customAppLabel?: string;
};

export type NativeMomentComment = {
    id: string;
    author: string;
    content: string;
    createdAt: string;
    time: string;
    replyToCommentId?: string;
    replyToAuthorName?: string;
};

export type NativeMomentMeta = {
    author: string;
    content: string;
    location?: string;
    photoUrl?: string;
    photoDescription?: string;
    comments: NativeMomentComment[];
};

/** A single feature's recent data block for prompt injection. */
export type RecentBlock = {
    tag: string;     // XML tag name, e.g. "recent_chat"
    content: string; // formatted text (empty string = this block wraps the actual history)
};

export type UnifiedRecentItem =
    | {
        kind: "event";
        timestamp: string;
        sourceApp: NativeTimelineEntry["sourceApp"];
        sourceTag: string;
        text: string;
    }
    | {
        kind: "history";
        timestamp: string;
        historyIndex: number;
    };

function isPromptHiddenChatMessage(
    msg: Pick<ChatMessage, "mediaType" | "nativeToolResult" | "nativeToolCalls">,
    options?: { includeNativeToolHistory?: boolean },
): boolean {
    // 文本协议的 tool_call / tool_result 是正常上下文。只有原生工具轮的
    // 结构化残留按 includeNativeToolHistory 开关控制。
    return (msg.nativeToolCalls?.length && !options?.includeNativeToolHistory)
        || (msg.mediaType === "tool_result" && !!msg.nativeToolResult && !options?.includeNativeToolHistory)
        || msg.mediaType === "tool_notice"
        || isCalendarChangeNotice(msg)
        || msg.mediaType === "memory_write_request";
}

function renderCharacterMacro(text: string, charName?: string | null): string {
    const resolvedName = charName?.trim() || "角色";
    return String(text ?? "").replace(/\{\{\s*char\s*\}\}/gi, resolvedName);
}

function clipTimelineText(value: string, maxLength: number): string {
    const normalized = value.replace(/\s+/g, " ").trim();
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

function formatDiaryBlockForTimeline(block: DiaryEntryBlock): string {
    if (block.type === "paragraph" || block.type === "quote") return block.text;
    if (block.type === "correction") return block.replacement || block.text;
    if (block.type === "image") return block.caption || block.description;
    if (block.type === "todo") return [
        block.title,
        block.items.map(item => `${item.done ? "完成" : "待办"}:${item.text}`).join(" / "),
    ].filter(Boolean).join(" ");
    if (block.type === "bullet") return [block.title, block.items.map(item => `•${item}`).join(" ")].filter(Boolean).join(" ");
    return "";
}

/** 配图单独摘成一句「配图：…」：正文段落里不再混进图片描述，读起来才是一篇正常的日记 */
function diaryTimelineImages(entry: DiaryEntry): string[] {
    return entry.blocks
        .filter((block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image")
        .map(block => {
            const caption = (block.caption ?? "").trim();
            const description = (block.description ?? "").trim();
            // 相册上传的图没有描述文字；图和图注都有时两个都留，只留一个时给哪个都行
            if (caption && description && caption !== description) return `${caption}（${description}）`;
            // 都没有也别整段跳过：说明这里确实有张照片
            return caption || description || "照片";
        });
}

/** 正文只拼文字块——图片由 diaryTimelineImages 统一收口到末尾那句「配图」 */
function diaryTimelineText(entry: DiaryEntry): string {
    const fromBlocks = entry.blocks
        .filter(block => block.type !== "image")
        .map(formatDiaryBlockForTimeline)
        .filter(Boolean)
        .join(" ")
        .trim();
    return fromBlocks || entry.body.trim();
}

/**
 * 一条日记在提示词里长什么样。
 *
 * 目标是「用户写了一篇日记：正文；配图：…」这种简洁形式，所以：
 *
 * - **标题留空就不写**。以前这里是 `entry.title.trim() || "未命名日记"`，
 *   于是没写标题的日记会被注入成《未命名日记》——用户根本没起过这个名字，
 *   模型却当成日记真叫这个。现在标题为空就整段不带书名号。
 * - **不写「写给某某」**。用户日记的 `characterId` 只是存储归属（写的时候借列表第一位
 *   角色挂上去），不代表写给谁看；公开是所有人都能看到，说成「写给第一个角色」
 *   会让模型以为这篇只属于那一个角色。
 * - **署名现读现算**。条目里的 `signature` 是写那一刻的快照，后来改了署名它不跟，
 *   注入的会一直是旧名字（见 resolveDiaryUserSignature）。
 * - **配图单独一句**。以前图片描述混在正文里，和段落黏在一起分不清哪是文字哪是图。
 */
function formatDiaryEntryForTimeline(entry: DiaryEntry, timeAware: boolean, timestampOptions?: PromptTimestampOptions): string {
    const text = diaryTimelineText(entry);
    const images = diaryTimelineImages(entry);
    const markers = Array.from(new Set([
        entry.mood,
        entry.weather,
        ...entry.tags,
    ].map(item => item.trim()).filter(Boolean))).slice(0, 4);
    const markerText = markers.length > 0 ? `（${markers.join(" / ")}）` : "";
    // 标题留空就整段不写，不编一个「未命名日记」塞给模型
    const title = entry.title.trim();
    const titlePart = title ? `《${title}》` : "";
    // 「我的日记」是用户手写的，不能说成是角色自己写的——那样会让模型误以为
    // 这是角色自己的日记，读到里面对角色说的话时会自相矛盾。
    // 但也别写「给某某的」：公开日记所有角色都能看到，不是写给某一个角色的。
    const byline = entry.authorType === "user" ? "用户写了一篇日记" : `${entry.characterName}写了一篇日记`;
    const imagePart = images.length > 0 ? `；配图：${images.join("；")}` : "";
    const signature = entry.authorType === "user" ? resolveDiaryUserSignature(entry) : "";
    const signaturePart = signature ? `（署名：${signature}）` : "";
    const bodyText = clipTimelineText(text || title, 900);
    return `${formatPromptEventLabel("日记", entry.createdAt, timeAware, timestampOptions)} ${byline}${titlePart}${markerText}：${bodyText}${imagePart}${signaturePart}`;
}

/**
 * Load a unified timeline of native app data for a character.
 * Aggregates chat messages and moments interactions into a single sorted list.
 *
 * @param characterId - The character to load data for
 * @param options.afterTimestamp - Only include entries after this ISO timestamp
 */
export function loadNativeTimeline(
    characterId: string,
    options?: {
        afterTimestamp?: string;
        userName?: string;
        appId?: import("./settings-types").ContentAppId;
        excludeOfflineSessionId?: string;
        timeAware?: boolean;
        promptTimestampOptions?: PromptTimestampOptions;
    }
): NativeTimelineEntry[] {
    const entries: NativeTimelineEntry[] = [];
    const chars = loadCharacters();
    const userName = options?.userName ?? resolveUserIdentity(characterId, options?.appId)?.name ?? "用户";
    const charName = chars.find(c => c.id === characterId)?.name ?? "角色";
    const timeAware = resolvePromptTimeAware(options?.timeAware);
    const timestampOptions = options?.promptTimestampOptions;

    // ── Chat messages ──
    const sessions = loadChatSessions();
    // Include direct chat session AND group sessions where this character participates
    const session = sessions.find(s => !s.isGroup && s.contactId === characterId);
    const groupSessions = sessions.filter(s => s.isGroup && s.participantIds?.includes(characterId));

    // Process group sessions
    for (const gs of groupSessions) {
        const messages = loadChatMessages(gs.id);
        for (const msg of messages) {
            if (msg.isRetracted) continue;
            if (isPromptHiddenChatMessage(msg)) continue;
            if (options?.afterTimestamp && msg.createdAt <= options.afterTimestamp) continue;

            let sender: string;
            if (msg.role === "user") sender = userName;
            else if (msg.role === "tool") sender = "工具";
            else if (isSystemInstructionMessage(msg)) sender = "系统指令";
            else if (msg.role === "system") continue; // skip system messages in group timeline
            else sender = msg.senderName || "未知";

            const msgLabel = formatPromptEventLabel(`群聊「${gs.groupName || "群聊"}」`, msg.createdAt, timeAware, timestampOptions);
            let content = stripStateAndInnerForPrompt(msg.content || "");

            // Action notifications: group format with names
            if (msg.mediaType === "accept_red_packet") content = `[${msg.mediaData?.claimer || ""}领取了${msg.mediaData?.owner || ""}的红包]`;
            else if (msg.mediaType === "decline_red_packet") content = `[${msg.mediaData?.claimer || ""}退回了${msg.mediaData?.owner || ""}的红包]`;
            else if (msg.mediaType === "accept_transfer") content = `[${msg.mediaData?.claimer || ""}领取了${msg.mediaData?.owner || ""}的转账]`;
            else if (msg.mediaType === "decline_transfer") content = `[${msg.mediaData?.claimer || ""}退回了${msg.mediaData?.owner || ""}的转账]`;
            else if (msg.mediaType === "accept_payment_request") content = `[${msg.mediaData?.claimer || ""}接受了${msg.mediaData?.owner || ""}的代付]`;
            else if (msg.mediaType === "decline_payment_request") content = `[${msg.mediaData?.claimer || ""}拒绝了${msg.mediaData?.owner || ""}的代付]`;
            else if (msg.mediaType === "poke") content = `[${msg.mediaData?.pokeSender || ""}拍了拍${msg.mediaData?.pokeTarget || ""}]`;
            else if (msg.mediaType === "group_admin_notice" && msg.mediaData?.adminAction) {
                content = buildGroupAdminBracketText(
                    msg.mediaData.adminAction,
                    msg.mediaData.adminActorName || "",
                    msg.mediaData.adminTargetName || "",
                    msg.mediaData.adminMuteMinutes,
                );
            }
            // Represent rich media as text when content is empty
            else if (!content && msg.mediaType) {
                if (msg.mediaType === "sticker") content = `[表情包:${msg.mediaData?.label || "贴纸"}]`;
                else if (msg.mediaType === "audio") content = `[语音条:${msg.mediaData?.label || "语音消息"}]`;
                else if (msg.mediaType === "image") content = formatPhotoDirectiveForPrompt(msg);
                else if (msg.mediaType === "red_packet") {
                    const cnt = msg.mediaData?.count;
                    content = cnt && cnt > 1
                        ? `[红包:${msg.mediaData?.amount ?? 0}:${cnt}:${msg.mediaData?.label || "恭喜发财"}]`
                        : `[红包:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "恭喜发财"}]`;
                }
                else if (msg.mediaType === "transfer") {
                    const sn = msg.mediaData?.senderName;
                    const rn = msg.mediaData?.recipientName;
                    content = sn && rn
                        ? `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}:${sn}:${rn}]`
                        : `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}]`;
                }
                else if (msg.mediaType === "contact_card") {
                    content = `[名片:${msg.mediaData?.contactCardName || msg.mediaData?.label || "联系人"}]`;
                }
                else if (msg.mediaType === "gift") {
                    const giftName = msg.mediaData?.giftName || msg.mediaData?.label || "礼物";
                    content = msg.mediaData?.recipientName
                        ? `[礼物:${giftName}:${msg.mediaData.recipientName}]`
                        : `[礼物:${giftName}]`;
                }
                else if (msg.mediaType === "payment_request") content = formatShoppingPaymentRequestHistory({
                    amount: msg.mediaData?.amount,
                    amountLabel: msg.mediaData?.paymentRequestAmountLabel,
                    items: msg.mediaData?.paymentRequestItems,
                    itemsText: msg.mediaData?.paymentRequestItemsText,
                });
                else if (msg.mediaType === "music_share") content = `[音乐分享:${msg.mediaData?.musicTitle || ""}]`;
                else if (msg.mediaType === "xiaohongshu_note_share") content = formatXiaohongshuShareForPrompt({
                    author: msg.mediaData?.xiaohongshuAuthor,
                    title: msg.mediaData?.xiaohongshuTitle,
                    body: msg.mediaData?.xiaohongshuBody,
                    description: msg.mediaData?.xiaohongshuDescription,
                });
                else if (msg.mediaType === "location") content = `[位置:${msg.mediaData?.label || ""}]`;
            }

            if (!content.trim()) continue;

            entries.push({
                id: msg.id,
                sourceApp: "chat",
                sourceDetail: "group",
                groupSessionId: gs.id,
                groupName: gs.groupName || "群聊",
                timestamp: msg.createdAt,
                content: `${msgLabel} ${sender}: ${content}`,
            });
        }
    }

    if (session) {
        const messages = loadChatMessages(session.id);
        for (const msg of messages) {
            if (msg.isRetracted) continue;
            if (isPromptHiddenChatMessage(msg)) continue;
            if (options?.afterTimestamp && msg.createdAt <= options.afterTimestamp) continue;

            const msgLabel = formatPromptEventLabel("私聊", msg.createdAt, timeAware, timestampOptions);

            // 日历修改通知：灰色提示，不是谁说的话
            if (isCalendarChangeNotice(msg)) continue;
            if (msg.role === "system") {
                // UI-only notification — skip from prompt
                if (msg.mediaType === "music_notify") continue;
                if (msg.mediaType === "tool_notice") continue;
                if (msg.mediaType === "memory_write_request") continue;
                if (isSystemInstructionMessage(msg)) {
                    entries.push({
                        id: msg.id,
                        sourceApp: "chat",
                        sourceDetail: "system",
                        timestamp: msg.createdAt,
                        content: `${msgLabel} [系统指令] ${msg.content || ""}`,
                    });
                    continue;
                }
                // Music not found — reformat for prompt
                if (msg.mediaType === "music_not_found") {
                    const mTitle = msg.mediaData?.musicTitle || "未知歌曲";
                    entries.push({
                        id: msg.id,
                        sourceApp: "chat",
                        sourceDetail: "system",
                        timestamp: msg.createdAt,
                        content: `${msgLabel} ${mTitle}未被检索到，播放失败`,
                    });
                    continue;
                }
                entries.push({
                    id: msg.id,
                    sourceApp: "chat",
                    sourceDetail: "system",
                    timestamp: msg.createdAt,
                    content: `${msgLabel} ${msg.content || ""}`,
                });
                continue;
            }

            const sender = msg.role === "user" ? userName : msg.role === "tool" ? "工具" : charName;
            let content = stripStateAndInnerForPrompt(msg.content || "");

            // Action notifications: always override content to bracket format (stored content is natural language for UI)
            if (msg.mediaType === "accept_red_packet") content = "[领取红包]";
            else if (msg.mediaType === "decline_red_packet") content = "[拒收红包]";
            else if (msg.mediaType === "accept_transfer") content = "[领取转账]";
            else if (msg.mediaType === "decline_transfer") content = "[拒收转账]";
            else if (msg.mediaType === "accept_payment_request") content = "[接受代付]";
            else if (msg.mediaType === "decline_payment_request") content = "[拒绝代付]";
            else if (msg.mediaType === "poke") content = `[我拍了拍${msg.mediaData?.pokeTarget || ""}]`;
            // Represent rich media as text when content is empty
            else if (!content && msg.mediaType) {
                if (msg.mediaType === "sticker") content = `[表情包:${msg.mediaData?.label || "贴纸"}]`;
                else if (msg.mediaType === "audio") content = `[语音条:${msg.mediaData?.label || "语音消息"}]`;
                else if (msg.mediaType === "image") content = formatPhotoDirectiveForPrompt(msg);
                else if (msg.mediaType === "red_packet") content = `[红包:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "恭喜发财"}]`;
                else if (msg.mediaType === "transfer") content = `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}]`;
                else if (msg.mediaType === "contact_card") {
                    content = `[名片:${msg.mediaData?.contactCardName || msg.mediaData?.label || "联系人"}]`;
                }
                else if (msg.mediaType === "gift") {
                    const giftName = msg.mediaData?.giftName || msg.mediaData?.label || "礼物";
                    content = msg.mediaData?.recipientName
                        ? `[礼物:${giftName}:${msg.mediaData.recipientName}]`
                        : `[礼物:${giftName}]`;
                }
                else if (msg.mediaType === "payment_request") content = formatShoppingPaymentRequestHistory({
                    amount: msg.mediaData?.amount,
                    amountLabel: msg.mediaData?.paymentRequestAmountLabel,
                    items: msg.mediaData?.paymentRequestItems,
                    itemsText: msg.mediaData?.paymentRequestItemsText,
                });
                else if (msg.mediaType === "app_card") {
                    const appName = msg.mediaData?.appName || "APP";
                    const title = msg.mediaData?.appCardTitle || msg.mediaData?.label || "应用卡片";
                    const body = msg.mediaData?.appCardBody || msg.mediaData?.appCardSummary || msg.content;
                    content = body ? `[${appName}卡片:${title}]${body}` : `[${appName}卡片:${title}]`;
                }
                else if (msg.mediaType === "voice_call" || msg.mediaType === "video_call") content = `[我发起了${msg.mediaType === "voice_call" ? "语音" : "视频"}通话]`;
                else if (msg.mediaType === "location") content = `[位置:${msg.mediaData?.label || ""}]`;
                else if (msg.mediaType === "music_share") content = `[音乐分享:${msg.mediaData?.musicTitle || ""}]`;
                else if (msg.mediaType === "xiaohongshu_note_share") content = formatXiaohongshuShareForPrompt({
                    author: msg.mediaData?.xiaohongshuAuthor,
                    title: msg.mediaData?.xiaohongshuTitle,
                    body: msg.mediaData?.xiaohongshuBody,
                    description: msg.mediaData?.xiaohongshuDescription,
                });
                else if (msg.mediaType === "media_file") {
                    const ft = msg.mediaData?.fileType;
                    const label = msg.mediaData?.fileName || "文件";
                    if (ft === "image") content = `[工具生成的图片:${label}]`;
                    else if (ft === "audio") content = `[工具生成的音频:${label}]`;
                    else if (ft === "video") content = `[工具生成的视频:${label}]`;
                    else content = `[工具生成的文件:${label}]`;
                }
            }

            if (!content.trim()) continue;

            entries.push({
                id: msg.id,
                sourceApp: "chat",
                sourceDetail: "direct",
                timestamp: msg.createdAt,
                content: `${msgLabel} ${sender}: ${content}`,
            });
        }
    }

    // ── Moments posts & comments (grouped by post) ──
    // Each post + its comments become ONE timeline entry.
    const posts = loadMomentPosts();
    for (const post of posts) {
        if (!canCharacterSeeMomentPost(post, characterId)) continue;
        const isCharPost = post.authorId === characterId;
        const isUserPost = post.authorType === "user";
        const comments = getVisibleMomentCommentsForCharacter(post, characterId, loadMomentComments(post.id));
        const likes = getVisibleMomentLikesForCharacter(post, characterId, post.likes);
        const filteredComments = options?.afterTimestamp
            ? comments.filter(c => c.createdAt > options.afterTimestamp!)
            : comments;
        const filteredLikes = options?.afterTimestamp
            ? likes.filter(like => like.createdAt > options.afterTimestamp!)
            : likes;
        const didCharacterLike = filteredLikes.some(like => like.authorType === "character" && like.authorId === characterId);
        const didCharacterComment = filteredComments.some(comment => comment.authorType === "character" && comment.authorId === characterId);
        const wasCharacterRepliedTo = filteredComments.some(comment => comment.replyToAuthorType === "character" && comment.replyToAuthorId === characterId);
        if (!isCharPost && !isUserPost && !didCharacterLike && !didCharacterComment && !wasCharacterRepliedTo) continue;

        const postAuthor = post.authorType === "character"
            ? chars.find(ch => ch.id === post.authorId)
            : undefined;
        const authorName = isUserPost ? userName : (post.authorId === characterId ? charName : (postAuthor?.name ?? "某人"));
        const postAuthorType = isUserPost ? "user" as const : "character" as const;

        // Skip entire post if both post and all comments are before afterTimestamp
        if (options?.afterTimestamp && post.createdAt <= options.afterTimestamp && filteredComments.length === 0 && filteredLikes.length === 0) continue;
        const eventTimestamps = [post.createdAt, ...filteredComments.map(c => c.createdAt), ...filteredLikes.map(like => like.createdAt)]
            .filter(Boolean)
            .sort();
        const eventTimestamp = eventTimestamps[eventTimestamps.length - 1] || post.createdAt;

        // Build post line
        const postLabel = formatPromptEventLabel("朋友圈", post.createdAt, timeAware, timestampOptions);
        const locationPart = post.location ? ` 📍${post.location}` : "";
        const photoMode = post.photoUseReferenceImage === true ? "使用参考图" : "不使用参考图";
        const photoPart = post.photoDescription ? `，[照片:${photoMode}:${post.photoDescription}]` : "";
        const lines: string[] = [
            `${postLabel} ${authorName}发了一条动态："${post.content}"${photoPart}${locationPart}`,
        ];
        const structuredComments: NativeMomentComment[] = [];

        const resolveLikeName = (like: typeof filteredLikes[number]): string => {
            if (like.authorType === "user") return userName;
            if (like.authorId === characterId) return charName;
            if (like.authorType === "npc") return like.authorName || "未知";
            return chars.find(ch => ch.id === like.authorId)?.name ?? "未知";
        };

        const likeNames = filteredLikes.map(resolveLikeName).filter(Boolean);
        if (likeNames.length > 0) {
            lines.push(`♡ 点赞：${likeNames.join("，")}`);
        }

        // Resolve comment author name
        const resolveCommentName = (c: typeof filteredComments[number]): string => {
            if (c.authorType === "user") return userName;
            if (c.authorId === characterId) return charName;
            if (c.authorType === "npc") return c.authorName!;
            return chars.find(ch => ch.id === c.authorId)?.name ?? "未知";
        };
        // Resolve reply target name
        const resolveReplyTarget = (c: typeof filteredComments[number]): string | undefined => {
            if (!c.replyToAuthorId) return undefined;
            if (c.replyToAuthorName) return c.replyToAuthorName;
            if (c.replyToAuthorType === "user") return userName;
            if (c.replyToAuthorId === characterId) return charName;
            if (c.replyToAuthorType === "npc") {
                // Look up NPC name from the comment being replied to
                const targetComment = filteredComments.find(fc => fc.id === c.replyToCommentId);
                return targetComment?.authorName ?? c.replyToAuthorId;
            }
            return chars.find(ch => ch.id === c.replyToAuthorId)?.name ?? "未知";
        };

        // Build two-level threaded comment lines
        const threads = buildTwoLevelMomentThreads(filteredComments);
        for (const thread of threads) {
            const rootName = resolveCommentName(thread.root);
            const rootTs = timeAware ? formatPromptTimestamp(thread.root.createdAt, timestampOptions) : "";
            lines.push(`💬 ${rootTs ? `${rootTs} ` : ""}${rootName}评论："${thread.root.content}"`);
            for (const reply of thread.replies) {
                const replyName = resolveCommentName(reply);
                const replyTarget = resolveReplyTarget(reply);
                const replyTs = timeAware ? formatPromptTimestamp(reply.createdAt, timestampOptions) : "";
                lines.push(`  ↳ ${replyTs ? `${replyTs} ` : ""}${replyName}→${replyTarget || rootName}："${reply.content}"`);
            }
        }

        // Build structured comments for momentsMeta
        for (const comment of filteredComments) {
            const cName = resolveCommentName(comment);
            const replyToAuthorName = resolveReplyTarget(comment);
            structuredComments.push({
                id: comment.id,
                author: cName,
                content: comment.content,
                createdAt: comment.createdAt,
                time: formatPromptTimestamp(comment.createdAt, timestampOptions),
                replyToCommentId: comment.replyToCommentId,
                replyToAuthorName,
            });
        }

        entries.push({
            id: post.id,
            sourceApp: "moments",
            authorType: postAuthorType,
            postAuthorType,
            timestamp: eventTimestamp,
            content: lines.join("\n"),
            momentsMeta: {
                author: authorName,
                content: post.content,
                location: post.location,
                photoUrl: post.photoUrl,
                photoDescription: post.photoDescription,
                comments: structuredComments,
            },
        });
    }

    // ── Story projections ──
    const storyEntries = loadStoryProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
        userName,
        charName,
    });
    for (const storyEntry of storyEntries) {
        entries.push({
            id: storyEntry.id,
            sourceApp: "story",
            sourceDetail: "story",
            timestamp: storyEntry.timestamp,
            content: formatStoredPromptEventContent(storyEntry.content, {
                label: "事件",
                timestamp: storyEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Offline chat projections ──
    const offlineEntries = loadChatOfflineProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
        excludeSessionId: options?.excludeOfflineSessionId,
    });
    for (const offlineEntry of offlineEntries) {
        entries.push({
            id: offlineEntry.id,
            sourceApp: "chat",
            sourceDetail: "chat_offline",
            sessionId: offlineEntry.sessionId,
            groupSessionId: offlineEntry.groupSessionId,
            timestamp: offlineEntry.timestamp,
            content: formatStoredPromptEventContent(offlineEntry.content, {
                label: "事件",
                timestamp: offlineEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Black market theater projections ──
    const theaterEntries = loadBlackMarketTheaterProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const theaterEntry of theaterEntries) {
        entries.push({
            id: theaterEntry.id,
            sourceApp: "story",
            sourceDetail: "black_market_theater",
            timestamp: theaterEntry.timestamp,
            content: formatStoredPromptEventContent(theaterEntry.content, {
                label: "小剧场",
                timestamp: theaterEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── VN projections ──
    const vnEntries = loadVnProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const vnEntry of vnEntries) {
        entries.push({
            id: vnEntry.id,
            sourceApp: "vn",
            timestamp: vnEntry.timestamp,
            content: formatStoredPromptEventContent(vnEntry.content, {
                label: "事件",
                timestamp: vnEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Map adventure projections ──
    const mapEntries = loadMapProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const mapEntry of mapEntries) {
        entries.push({
            id: mapEntry.id,
            sourceApp: "map",
            timestamp: mapEntry.timestamp,
            content: formatStoredPromptEventContent(renderUserNameMacro(mapEntry.content, userName), {
                label: "跑团游戏",
                timestamp: mapEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // Multi-character adventure worlds are shared context, but still part of the
    // same recent timeline and should not ride a separate shared-memory channel.
    const sharedMapEntries = loadMapSharedProjectionEntries([characterId], {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const mapEntry of sharedMapEntries) {
        entries.push({
            id: mapEntry.id,
            sourceApp: "map",
            timestamp: mapEntry.timestamp,
            content: formatStoredPromptEventContent(renderUserNameMacro(mapEntry.content, userName), {
                label: "跑团游戏",
                timestamp: mapEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Game hall projections ──
    const gameEntries = loadGameProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const gameEntry of gameEntries) {
        entries.push({
            id: gameEntry.id,
            sourceApp: "game",
            sourceDetail: "game",
            authorType: "character",
            timestamp: gameEntry.timestamp,
            content: `${formatPromptEventLabel("小游戏", gameEntry.timestamp, timeAware, timestampOptions)} ${gameEntry.summary}`,
        });
    }

    // ── Diary entries ──
    // 角色写的日记：只有本人的那本，别人看不到。
    // 用户手写的「我的日记」：能不能被这个角色看到，只看可见范围（见 canCharacterSeeUserDiary）。
    //   - 私密：任何角色都读不到，绝不能进短期记忆；
    //   - 公开：所有角色都能读到；
    //   - 仅部分人可见：只有被勾选的角色的记忆里有。
    //   用户日记的 characterId 只是存储归属（借列表第一位角色挂上去），不能拿它当"写给谁"。
    // 另外角色自己写日记时（appId === "diary"）绝不掺用户日记——那种情况是角色记录自己的
    // 生活，混进用户日记会让它变成回应用户的日记。
    // 账号隔离：日记按用户身份分开存，这里只读「这个角色绑定的那个账号」名下的那份。
    // 另一个账号写的日记（哪怕设了「公开」）完全不在这一份里，角色也就读不到。
    const diaryOwnerIdentityId = (() => {
        try {
            return resolveCharacterIdentityId(characterId) || "";
        } catch {
            return "";
        }
    })();
    // 「仅好友」那档要判断这个角色是不是已经和用户成为好友（有聊天联系人）
    const diaryIsChatFriend = (() => {
        try {
            return loadChatContacts().some(contact => contact.characterId === characterId);
        } catch {
            return false;
        }
    })();
    const diaryEntries = (diaryOwnerIdentityId
        ? loadDiaryEntriesForIdentity(diaryOwnerIdentityId)
        : loadDiaryEntries()).filter(entry => {
        if (options?.afterTimestamp && entry.createdAt <= options.afterTimestamp) return false;
        if (entry.authorType === "user") {
            if (options?.appId === "diary") return false;
            return canCharacterSeeUserDiary(entry, characterId, diaryOwnerIdentityId, {
                isChatFriend: diaryIsChatFriend,
            });
        }
        return entry.characterId === characterId;
    });
    for (const diaryEntry of diaryEntries) {
        entries.push({
            id: diaryEntry.id,
            sourceApp: "diary",
            sourceDetail: "diary_entry",
            // 用户手写的那本要标成 user，不能一律 character：
            // 记忆区等按这个字段区分「谁写的」，标错会显示成角色写的
            authorType: diaryEntry.authorType,
            timestamp: diaryEntry.createdAt,
            content: formatDiaryEntryForTimeline(diaryEntry, timeAware, timestampOptions),
        });
    }

    // ── Note wall projections ──
    const noteWallEntries = loadNoteWallProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const noteWallEntry of noteWallEntries) {
        entries.push({
            id: noteWallEntry.id,
            sourceApp: "diary",
            sourceDetail: "notewall",
            authorType: "character",
            timestamp: noteWallEntry.timestamp,
            content: formatStoredPromptEventContent(noteWallEntry.content, {
                label: "便签墙",
                timestamp: noteWallEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Xiaohongshu projections ──
    const xiaohongshuEntries = loadXiaohongshuProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const xiaohongshuEntry of xiaohongshuEntries) {
        entries.push({
            id: xiaohongshuEntry.id,
            sourceApp: "xiaohongshu",
            sourceDetail: "xiaohongshu",
            authorType: "character",
            timestamp: xiaohongshuEntry.timestamp,
            content: formatStoredPromptEventContent(xiaohongshuEntry.content, {
                label: "小红书",
                timestamp: xiaohongshuEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Check phone projections ──
    const checkPhoneEntries = loadCheckPhoneProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const checkPhoneEntry of checkPhoneEntries) {
        const rendered = renderCharacterMacro(renderUserNameMacro(checkPhoneEntry.content, userName), charName);
        entries.push({
            id: checkPhoneEntry.id,
            sourceApp: "checkphone",
            sourceDetail: "checkphone",
            authorType: "user",
            timestamp: checkPhoneEntry.timestamp,
            content: formatStoredPromptEventContent(rendered, {
                label: "查手机",
                timestamp: checkPhoneEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Interview magazine projections ──
    const interviewEntries = loadInterviewMagazineProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const interviewEntry of interviewEntries) {
        entries.push({
            id: interviewEntry.id,
            sourceApp: "interview_magazine",
            sourceDetail: interviewEntry.shared ? "interview_shared_issue" : "interview_issue",
            authorType: "character",
            timestamp: interviewEntry.timestamp,
            content: formatStoredPromptEventContent(renderUserNameMacro(interviewEntry.content, userName), {
                label: "访谈",
                timestamp: interviewEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Co-create projections ──
    const cocreateEntries = loadCoCreateProjectionEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const cocreateEntry of cocreateEntries) {
        entries.push({
            id: cocreateEntry.id,
            sourceApp: "cocreate",
            sourceDetail: "cocreate_project",
            authorType: "character",
            sessionId: cocreateEntry.sessionId,
            timestamp: cocreateEntry.timestamp,
            content: formatStoredPromptEventContent(cocreateEntry.content, {
                label: "共创",
                timestamp: cocreateEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Custom app timeline events ──
    const customAppEntries = loadCustomAppTimelineEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const customEntry of customAppEntries) {
        const label = customEntry.appLabel || customEntry.appName || "APP";
        entries.push({
            id: customEntry.id,
            sourceApp: "custom_app",
            sourceDetail: "custom_app_event",
            authorType: "user",
            timestamp: customEntry.createdAt,
            customAppId: customEntry.appId,
            customAppName: customEntry.appName,
            customAppLabel: label,
            content: formatStoredPromptEventContent(customEntry.summary, {
                label,
                timestamp: customEntry.createdAt,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Character autonomous roaming tool actions ──
    const roamingEntries = loadRoamingTimelineEntries(characterId, {
        afterTimestamp: options?.afterTimestamp,
    });
    for (const roamEntry of roamingEntries) {
        entries.push({
            id: roamEntry.id,
            sourceApp: "custom_app",
            sourceDetail: "custom_app_event",
            authorType: "character",
            timestamp: roamEntry.timestamp,
            customAppLabel: "自主活动",
            content: formatStoredPromptEventContent(roamEntry.content, {
                label: "自主活动",
                timestamp: roamEntry.timestamp,
                timeAware,
                timestampOptions,
            }),
        });
    }

    // ── Reading annotations & range summaries ──
    // 只进批注和手动区间总结，不进荧光笔/划线——标记不带信息量，不该占记忆。
    for (const memo of loadReadingAnnotationMemos()) {
        if (memo.characterId !== characterId) continue;
        if (options?.afterTimestamp && memo.createdAt <= options.afterTimestamp) continue;
        // 批注 / 段评 / 区间总结在时间线里要能分得开：记忆区那个小标签读的就是 sourceDetail，
        // 全标成 reading_annotation 的话段评会被显示成「批注」。
        const memoKind = resolveReadingMemoKind(memo);
        entries.push({
            id: `reading_anno_${memo.id}`,
            sourceApp: "reading",
            sourceDetail: memo.kind === "summary"
                ? "reading_summary"
                : memoKind === "comment" ? "reading_comment" : "reading_annotation",
            authorType: memo.authorType,
            timestamp: memo.createdAt,
            content: formatStoredPromptEventContent(
                formatReadingAnnotationMemo(memo, { userName, characterName: charName }),
                { label: readingMemoLabel(memo), timestamp: memo.createdAt, timeAware, timestampOptions },
            ),
        });
    }

    // Sort by timestamp ascending
    entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return entries;
}

// Fixed order — lower = further from LLM output (appears higher in prompt)
const FEATURE_ORDER: Record<string, number> = { map: 0, game: 0.5, moments: 1, xiaohongshu: 1.5, checkphone: 1.7, story: 2, vn: 2, theater: 2.2, interview: 2.35, cocreate: 2.4, diary_entry: 2.45, notewall: 2.5, custom_app: 2.6, reading: 2.7, group_chat: 3, chat: 4 };
// Map appId → XML tag name for the "current feature" wrapper
const FEATURE_TAG: Record<string, string> = {
    chat: "recent_chat",
    group_chat: "recent_group_chat",
    moments: "recent_moments",
    story: "recent_events",
    vn: "recent_events",
    adventure: "recent_game",
    game: "recent_game",
    diary: "recent_notewall",
    xiaohongshu: "recent_xiaohongshu",
    checkphone: "recent_checkphone",
    interview_magazine: "recent_interview",
    cocreate: "recent_cocreate",
    reading: "recent_reading",
};

function getFeatureTag(appId: string): string {
    return appId === "custom_app" || appId.startsWith("custom_app:") ? "recent_custom_app" : FEATURE_TAG[appId] ?? FEATURE_TAG.chat;
}

function isChatOfflineEntry(entry: NativeTimelineEntry): boolean {
    return entry.sourceDetail === "chat_offline";
}

function formatCoReadingTimestamp(isoStr: string, timeAware: boolean, timestampOptions?: PromptTimestampOptions): string {
    if (!timeAware) return "";
    const ts = formatPromptTimestamp(isoStr, timestampOptions);
    return ts ? ts.replace("(", "（").replace(")", "）") : "";
}

function getReadingBookTitle(msg: ChatMessage, fallback = "当前书籍"): string {
    return msg.mediaData?.readingBookTitle?.trim() || fallback;
}

function buildCoReadingBoundaryEntries(
    history: ChatMessage[],
    params: { characterName: string; userName: string; timeAware: boolean; timestampOptions?: PromptTimestampOptions },
): NativeTimelineEntry[] {
    const entries: NativeTimelineEntry[] = [];
    let lastMode: "chat" | "reading" | null = null;
    let activeBookTitle = "";

    for (const msg of history) {
        if (msg.isRetracted) continue;
        if (isPromptHiddenChatMessage(msg)) continue;
        const mode = isReadingDiscussMessage(msg) ? "reading" : "chat";
        const bookTitle = mode === "reading" ? getReadingBookTitle(msg, activeBookTitle || "当前书籍") : activeBookTitle || "当前书籍";

        if (mode !== lastMode) {
            if (mode === "reading") {
                activeBookTitle = bookTitle;
                entries.push({
                    id: `coreading_start_${msg.id}`,
                    sourceApp: "chat",
                    sourceDetail: "direct",
                    sessionId: msg.sessionId,
                    timestamp: msg.createdAt,
                    content: `[共读${formatCoReadingTimestamp(msg.createdAt, params.timeAware, params.timestampOptions)}]${params.userName}和${params.characterName}开始了共读《${activeBookTitle}》`,
                });
            } else if (lastMode === "reading") {
                entries.push({
                    id: `coreading_end_${msg.id}`,
                    sourceApp: "chat",
                    sourceDetail: "direct",
                    sessionId: msg.sessionId,
                    timestamp: msg.createdAt,
                    content: `[共读${formatCoReadingTimestamp(msg.createdAt, params.timeAware, params.timestampOptions)}]${params.userName}和${params.characterName}结束了共读《${activeBookTitle || "当前书籍"}》`,
                });
            }
            lastMode = mode;
        }

        if (mode === "reading") activeBookTitle = bookTitle;
    }

    return entries;
}

/** Keep newest entries that fit within a token budget. */
function truncateTimelineByTokenBudget(
    entries: NativeTimelineEntry[],
    budget: number,
): NativeTimelineEntry[] {
    if (budget <= 0) return entries;
    let total = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
        total += estimateTokens(entries[i].content) + 4;
        if (total > budget) return entries.slice(i + 1);
    }
    return entries;
}

/**
 * Drop timeline entries whose source app the user has switched off in
 * 记忆来源 settings. Applies to every consumer of the timeline — the
 * short-term context assembler as well as long-term summarization.
 */
export function filterTimelineByAllowedSources(
    entries: NativeTimelineEntry[],
    allowed?: MemoryConfig["shortTermAllowedSources"],
): NativeTimelineEntry[] {
    const rules = allowed ?? loadMemoryConfig().shortTermAllowedSources ?? {};
    return entries.filter(entry => {
        const source = entry.sourceApp;
        if (source === "chat") {
            if (entry.sourceDetail === "group") return rules.group_chat !== false;
            return rules.chat !== false;
        }
        if (source === "story") return rules.story !== false;
        if (source === "vn") return rules.vn !== false;
        if (source === "map") return rules.adventure !== false;
        return (rules as Record<string, boolean | undefined>)[source] !== false;
    });
}

/**
 * Unified interface for all modules to get short-term memory context.
 *
 * Returns `RecentBlock[]` + `truncatedHistory`.
 * All short-term content (timeline entries + history messages) is merged into one
 * timestamped pool and truncated from the oldest until total tokens ≤ the app's
 * short-term budget (shortTermTokenBudgetByApp[appId], else shortTermTokenBudget).
 *
 * For history-style appIds, the current feature's block has empty content because
 * the actual content is the history turns (wrapped by the assembler).
 */
/** 该角色私聊会话的消息，过滤口径与时间线里那批 [私聊] 条目保持一致，
 *  免得换成真实历史之后反而混进纯 UI 的提示消息。 */
function loadDirectChatHistoryForPrompt(characterId: string): ChatMessage[] {
    const session = loadChatSessions().find(s => !s.isGroup && s.contactId === characterId);
    if (!session) return [];
    return loadChatMessages(session.id).filter(msg => {
        if (msg.isRetracted) return false;
        if (isPromptHiddenChatMessage(msg)) return false;
        if (isCalendarChangeNotice(msg)) return false;
        if (msg.role === "system") {
            if (msg.mediaType === "music_notify") return false;
            if (msg.mediaType === "tool_notice") return false;
            if (msg.mediaType === "memory_write_request") return false;
        }
        return true;
    });
}

export function prepareShortTermContext(
    characterId: string,
    appId: string,
    options?: {
        userName?: string;
        history?: ChatMessage[];
        excludeGroupSessionId?: string;
        excludeOfflineSessionId?: string;
        includeNativeToolHistory?: boolean;
        includeDirectChatEntries?: boolean;
        /** 把该角色的私聊会话当成真正的对话历史读入，让 user/char 的发言各自带上
         *  user / assistant 角色，而不是压成 <shortTermMemory> 里的 [私聊] 文本流水。
         *  一次性生成类（日记）用；同一批内容会从时间线事件里去掉，避免进两遍。 */
        chatAsHistory?: boolean;
        timeAware?: boolean;
        promptTimestampOptions?: PromptTimestampOptions;
        /** 分应用截断量按哪个应用算。默认就是 appId；只有少数功能（比如阅读批注
         *  借用 chat 的装配方式）需要和装配用的 appId 分开。 */
        budgetAppId?: string;
        /** 剧情专用：用户在侧栏里打开了「注入短期记忆」时传 true，
         *  连聊天流水 / 线下摘要（含共读记录）也一并进剧情上下文，并且不再吃 1200 token 的聊天事件上限。
         *  不传（默认）时沿用原来的硬排除：剧情上下文不注入任何聊天类事件。 */
        includeChatSources?: boolean;
    },
): {
    recentBlocks: RecentBlock[];
    truncatedHistory: ChatMessage[];
    wbActivationContext: string;
    unifiedRecentItems: UnifiedRecentItem[];
} {
    const timeAware = resolvePromptTimeAware(options?.timeAware);
    let timeline = loadNativeTimeline(characterId, {
        userName: options?.userName,
        appId: appId as import("./settings-types").ContentAppId,
        excludeOfflineSessionId: options?.excludeOfflineSessionId,
        timeAware,
        promptTimestampOptions: options?.promptTimestampOptions,
    });

    const memConfig = loadMemoryConfig();
    timeline = filterTimelineByAllowedSources(timeline, memConfig.shortTermAllowedSources);

    // Activation context: full timeline for keyword matching (not truncated)
    const wbActivationContext = timeline.slice(-10).map(e => e.content).join("\n");
    const budget = resolveShortTermTokenBudget(memConfig, options?.budgetAppId ?? appId);
    const currentTag = getFeatureTag(appId);
    // 剧情同时装着「本场景长篇正文」和「其它场景的记忆事件」：本场景历史必须先占住预算，
    // 聊天/线下记录只吃剩余额度。原来所有内容混在一个池子里按时间从旧到新截断，
    // 而聊天流水通常比剧情历史更新，于是先被截掉的是剧情自己的历史——模型只看到聊天摘要，
    // 续写/重试就接不上剧情，还会把聊天里的事当成当前场景的事。
    const historyPriority = appId === "story";
    // 剧情里聊天/线下事件另设上限：番外这类刚开局的历史很短，剩余额度很大，
    // 不设限就会被聊天摘要灌满（表现就是动不动提聊天里的事，IF 线也照提）。
    // includeChatSources（用户在侧栏打开了「注入短期记忆」）时这条上限不生效。
    const STORY_CHAT_EVENT_TOKEN_CAP = 1200;
    // 剧情与聊天是两个不同场景，默认剧情上下文不注入聊天流水与线下摘要。
    // 除了占额度，更严重的是：番外这类新开局没有自己的历史，模型只能照着上下文里
    // 仅有的内容写，于是把聊天里的人和事当成本次设定，甚至照抄线下聊天的
    // <content>/<summary> 输出格式。跨场景记忆交给长期记忆，短期上下文保持本场景纯净。
    // 例外：用户在剧情侧栏里打开了「注入短期记忆」开关（includeChatSources），这时按用户意愿放行。
    const excludeChatSources = appId === "story" && !options?.includeChatSources;
    const history = options?.history?.length
        ? options.history
        : (options?.chatAsHistory ? loadDirectChatHistoryForPrompt(characterId) : []);
    const characterName = loadCharacters().find(c => c.id === characterId)?.name ?? "角色";
    // 拿到了私聊历史才切换表示方式：一条都没读到（没有会话、存储还没 hydrate）时保持
    // 原样走时间线事件，否则会既跳过事件又没有历史可放，把聊天上下文整段弄丢。
    const chatAsHistory = options?.chatAsHistory === true && history.length > 0;
    const wrapsCurrentHistory = appId === "chat" || appId === "group_chat" || appId === "story" || appId === "vn" || appId === "adventure" || chatAsHistory;
    const skipDirectChatEntries = (appId === "chat" || chatAsHistory) && !options?.includeDirectChatEntries;

    // ── Collect non-history entries per block ──
    const raw: { tag: string; order: number; entries: NativeTimelineEntry[] }[] = [];

    // All moments-related entries now participate in the unified recent timeline.
    const momentsEntries = timeline.filter(e => e.sourceApp === "moments");
    if (momentsEntries.length > 0) {
        raw.push({ tag: "recent_moments", order: FEATURE_ORDER.moments, entries: momentsEntries });
    }

    if (appId !== "story") {
        const storyEntries = timeline.filter(e =>
            e.sourceApp === "story"
            && e.sourceDetail !== "black_market_theater"
            && !isChatOfflineEntry(e)
        );
        if (storyEntries.length > 0) {
            raw.push({ tag: "recent_events", order: FEATURE_ORDER.story, entries: storyEntries });
        }
    }

    const theaterEntries = timeline.filter(e => e.sourceApp === "story" && e.sourceDetail === "black_market_theater");
    if (theaterEntries.length > 0) {
        raw.push({ tag: "recent_theater", order: FEATURE_ORDER.theater, entries: theaterEntries });
    }

    if (appId !== "vn") {
        const vnEntries = timeline.filter(e => e.sourceApp === "vn");
        if (vnEntries.length > 0) {
            raw.push({ tag: "recent_events", order: FEATURE_ORDER.vn, entries: vnEntries });
        }
    }

    // Map adventure projections — skip in adventure mode (already has full journal/stream context)
    if (appId !== "adventure") {
        const mapEventEntries = timeline.filter(e => e.sourceApp === "map");
        if (mapEventEntries.length > 0) {
            raw.push({ tag: "recent_game", order: FEATURE_ORDER.map, entries: mapEventEntries });
        }
    }

    const gameEventEntries = timeline.filter(e => e.sourceApp === "game");
    if (gameEventEntries.length > 0) {
        raw.push({ tag: "recent_game", order: FEATURE_ORDER.game, entries: gameEventEntries });
    }

    const diaryEntries = timeline.filter(e => e.sourceApp === "diary" && e.sourceDetail === "diary_entry");
    if (diaryEntries.length > 0) {
        raw.push({ tag: "recent_diary", order: FEATURE_ORDER.diary_entry, entries: diaryEntries });
    }

    const noteWallEntries = timeline.filter(e => e.sourceApp === "diary" && e.sourceDetail === "notewall");
    if (noteWallEntries.length > 0) {
        raw.push({ tag: "recent_notewall", order: FEATURE_ORDER.notewall, entries: noteWallEntries });
    }

    const xiaohongshuEntries = timeline.filter(e => e.sourceApp === "xiaohongshu");
    if (xiaohongshuEntries.length > 0) {
        raw.push({ tag: "recent_xiaohongshu", order: FEATURE_ORDER.xiaohongshu, entries: xiaohongshuEntries });
    }

    const checkPhoneEntries = timeline.filter(e => e.sourceApp === "checkphone");
    if (checkPhoneEntries.length > 0) {
        raw.push({ tag: "recent_checkphone", order: FEATURE_ORDER.checkphone, entries: checkPhoneEntries });
    }

    const interviewEntries = timeline.filter(e => e.sourceApp === "interview_magazine");
    if (interviewEntries.length > 0) {
        raw.push({ tag: "recent_interview", order: FEATURE_ORDER.interview, entries: interviewEntries });
    }

    const cocreateEntries = timeline.filter(e => e.sourceApp === "cocreate");
    if (cocreateEntries.length > 0) {
        raw.push({ tag: "recent_cocreate", order: FEATURE_ORDER.cocreate, entries: cocreateEntries });
    }

    const customAppEntries = timeline.filter(e => e.sourceApp === "custom_app");
    if (customAppEntries.length > 0) {
        raw.push({ tag: "recent_custom_app", order: FEATURE_ORDER.custom_app, entries: customAppEntries });
    }

    // 共读批注 / 区间总结。时间线里一直有它们（记忆区就是读时间线），但没有任何一条
    // raw.push 把它们收进提示词块，于是角色「记得」只体现在记忆区，模型一个字都收不到
    // ——问角色书里的批注，它只能说没看见。
    const readingEntries = timeline.filter(e => e.sourceApp === "reading");
    if (readingEntries.length > 0) {
        raw.push({ tag: "recent_reading", order: FEATURE_ORDER.reading, entries: readingEntries });
    }

    const groupChatEntries = excludeChatSources ? [] : timeline.filter(e =>
        e.sourceApp === "chat"
        && e.sourceDetail === "group"
        && e.groupSessionId !== options?.excludeGroupSessionId
    );
    if (groupChatEntries.length > 0) {
        raw.push({ tag: "recent_group_chat", order: FEATURE_ORDER.group_chat, entries: groupChatEntries });
    }

    // Direct chat from timeline — skipped only when the current history already comes from chat/group_chat.
    if (!skipDirectChatEntries && !excludeChatSources) {
        const chatEntries = timeline.filter(e => e.sourceApp === "chat" && e.sourceDetail === "direct");
        if (chatEntries.length > 0) {
            raw.push({ tag: "recent_chat", order: FEATURE_ORDER.chat, entries: chatEntries });
        }
    }

    const offlineGroupChatEntries = excludeChatSources ? [] : timeline.filter(e => isChatOfflineEntry(e) && e.groupSessionId);
    if (offlineGroupChatEntries.length > 0) {
        raw.push({ tag: "recent_group_chat", order: FEATURE_ORDER.group_chat, entries: offlineGroupChatEntries });
    }

    const offlineDirectChatEntries = excludeChatSources ? [] : timeline.filter(e => isChatOfflineEntry(e) && !e.groupSessionId);
    if (offlineDirectChatEntries.length > 0) {
        raw.push({ tag: "recent_chat", order: FEATURE_ORDER.chat, entries: offlineDirectChatEntries });
    }

    const coReadingEntries = excludeChatSources ? [] : buildCoReadingBoundaryEntries(history, {
        characterName,
        userName: options?.userName ?? "用户",
        timeAware,
        timestampOptions: options?.promptTimestampOptions,
    });
    if (coReadingEntries.length > 0) {
        raw.push({ tag: "recent_chat", order: FEATURE_ORDER.chat, entries: coReadingEntries });
    }

    // Sort blocks: by order ascending, current feature always last
    raw.sort((a, b) => {
        const aCur = a.tag === currentTag ? 1 : 0;
        const bCur = b.tag === currentTag ? 1 : 0;
        if (aCur !== bCur) return aCur - bCur;
        return a.order - b.order;
    });

    // ── Unified truncation: merge entries + history by timestamp, truncate from oldest ──
    type PoolItem =
        | { kind: "entry"; timestamp: string; tokens: number; entryId: string; sourceTag: string }
        | { kind: "history"; timestamp: string; tokens: number; msgIdx: number };

    const pool: PoolItem[] = [];
    const entryMeta = new Map<string, { entry: NativeTimelineEntry; sourceTag: string }>();
    for (const r of raw) {
        for (const e of r.entries) {
            entryMeta.set(e.id, { entry: e, sourceTag: r.tag });
            pool.push({ kind: "entry", timestamp: e.timestamp, tokens: estimateTokens(e.content) + 4, entryId: e.id, sourceTag: r.tag });
        }
    }
    for (let i = 0; i < history.length; i++) {
        if (isPromptHiddenChatMessage(history[i], { includeNativeToolHistory: options?.includeNativeToolHistory })) continue;
        pool.push({ kind: "history", timestamp: history[i].createdAt, tokens: estimateTokens(history[i].content) + 4, msgIdx: i });
    }

    pool.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    // Determine survivors
    const survivingEntryIds = new Set<string>();
    const survivingMsgIndices = new Set<number>();
    if (budget <= 0) {
        // 不限预算：全部保留
        for (const p of pool) {
            if (p.kind === "entry") survivingEntryIds.add(p.entryId);
            else survivingMsgIndices.add(p.msgIdx);
        }
    } else if (historyPriority) {
        // 本场景历史优先：历史从新到旧先占满预算……
        let remaining = budget;
        for (let i = pool.length - 1; i >= 0; i--) {
            const p = pool[i];
            if (p.kind !== "history") continue;
            // 保底：最新一条历史无论多大都必须留下。剧情是连续性创作，没有最近一轮就彻底接不上；
            // 而它一旦被裁光，上下文里通常只剩聊天/线下摘要，模型会照着那些内容另起炉灶
            // ——输出成线下聊天的 <content>/<summary> 格式、写完全无关的角色，就是这么来的。
            if (p.tokens > remaining && survivingMsgIndices.size > 0) break;
            remaining -= p.tokens;
            survivingMsgIndices.add(p.msgIdx);
        }
        // ……剩余额度再按从新到旧给事件，其中聊天/线下（含线下摘要）另吃自己的上限。
        const isChatSourceEntry = (entryId: string): boolean =>
            entryMeta.get(entryId)?.entry.sourceApp === "chat";
        // 用户主动打开了「注入短期记忆」：聊天类事件不再另设上限，和其它事件一样只受总预算约束
        let chatRemaining = options?.includeChatSources
            ? Number.POSITIVE_INFINITY
            : Math.min(STORY_CHAT_EVENT_TOKEN_CAP, remaining);
        for (let i = pool.length - 1; i >= 0; i--) {
            const p = pool[i];
            if (p.kind !== "entry") continue;
            if (p.tokens > remaining) continue;
            if (isChatSourceEntry(p.entryId)) {
                if (p.tokens > chatRemaining) continue;
                chatRemaining -= p.tokens;
            }
            remaining -= p.tokens;
            survivingEntryIds.add(p.entryId);
        }
    } else {
        // 原逻辑：整体按时间从最旧开始截到预算内
        let total = pool.reduce((sum, p) => sum + p.tokens, 0);
        let startIdx = 0;
        while (total > budget && startIdx < pool.length) {
            total -= pool[startIdx].tokens;
            startIdx++;
        }
        for (let i = startIdx; i < pool.length; i++) {
            const p = pool[i];
            if (p.kind === "entry") survivingEntryIds.add(p.entryId);
            else survivingMsgIndices.add(p.msgIdx);
        }
    }

    // Build truncated history (preserve original order)
    const truncatedHistoryWithOrigIdx = history
        .map((msg, idx) => ({ msg, idx }))
        .filter(item => survivingMsgIndices.has(item.idx));
    const truncatedHistory = truncatedHistoryWithOrigIdx.map(item => item.msg);
    const historyIndexMap = new Map<number, number>();
    truncatedHistoryWithOrigIdx.forEach((item, idx) => {
        historyIndexMap.set(item.idx, idx);
    });

    // Build recentBlocks from surviving entries
    const recentBlocks: RecentBlock[] = [];
    for (const r of raw) {
        const surviving = r.entries.filter(e => survivingEntryIds.has(e.id));
        if (surviving.length === 0) continue;
        recentBlocks.push({ tag: r.tag, content: surviving.map(e => e.content).join("\n\n") });
    }

    // History-style apps use an empty wrapper block around the real history turns.
    if (wrapsCurrentHistory && truncatedHistory.length > 0) {
        recentBlocks.push({ tag: currentTag, content: "" });
    }

    const unifiedRecentItems: UnifiedRecentItem[] = [];
    for (const item of pool) {
        if (item.kind === "entry") {
            if (!survivingEntryIds.has(item.entryId)) continue;
            const meta = entryMeta.get(item.entryId);
            if (!meta) continue;
            unifiedRecentItems.push({
                kind: "event",
                timestamp: item.timestamp,
                sourceApp: meta.entry.sourceApp,
                sourceTag: meta.sourceTag,
                text: meta.entry.content,
            });
            continue;
        }

        if (!survivingMsgIndices.has(item.msgIdx)) continue;
        const historyIndex = historyIndexMap.get(item.msgIdx);
        if (historyIndex === undefined) continue;
        unifiedRecentItems.push({
            kind: "history",
            timestamp: item.timestamp,
            historyIndex,
        });
    }

    return { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems };
}

function buildNativeTimelineKey(entry: NativeTimelineEntry): string {
    return [entry.sourceApp, entry.sourceDetail ?? "", entry.groupSessionId ?? "", entry.id].join(":");
}

export function prepareGroupShortTermContext(
    characterIds: string[],
    history: ChatMessage[],
    options?: {
        userName?: string;
        excludeGroupSessionId?: string;
        excludeOfflineSessionId?: string;
        includeNativeToolHistory?: boolean;
        timeAware?: boolean;
        promptTimestampOptions?: PromptTimestampOptions;
    },
): {
    truncatedHistory: ChatMessage[];
    wbActivationContext: string;
    unifiedRecentItems: UnifiedRecentItem[];
} {
    const uniqueCharacterIds = [...new Set(characterIds)];
    const timelineByKey = new Map<string, NativeTimelineEntry>();
    const timeAware = resolvePromptTimeAware(options?.timeAware);
    const memConfig = loadMemoryConfig();
    const allowed = memConfig.shortTermAllowedSources ?? {};

    for (const characterId of uniqueCharacterIds) {
        let timeline = loadNativeTimeline(characterId, {
            userName: options?.userName,
            appId: "group_chat",
            excludeOfflineSessionId: options?.excludeOfflineSessionId,
            timeAware,
            promptTimestampOptions: options?.promptTimestampOptions,
        });
        timeline = filterTimelineByAllowedSources(timeline, allowed);
        for (const entry of timeline) {
            if (entry.sourceApp === "chat" && entry.sourceDetail === "group" && entry.groupSessionId === options?.excludeGroupSessionId) {
                continue;
            }
            timelineByKey.set(buildNativeTimelineKey(entry), entry);
        }
    }

    const timeline = [...timelineByKey.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const activationPool = [
        ...timeline.map(entry => ({ timestamp: entry.timestamp, content: entry.content })),
        ...history.filter(msg => msg.mediaType !== "tool_notice" && !isCalendarChangeNotice(msg)).map(msg => ({ timestamp: msg.createdAt, content: msg.content })),
    ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const wbActivationContext = activationPool.slice(-10).map(item => item.content).join("\n");

    const budget = resolveShortTermTokenBudget(memConfig, "group_chat");

    const raw: { tag: string; order: number; entries: NativeTimelineEntry[] }[] = [];

    const momentsEntries = timeline.filter(e => e.sourceApp === "moments");
    if (momentsEntries.length > 0) {
        raw.push({ tag: "recent_moments", order: FEATURE_ORDER.moments, entries: momentsEntries });
    }

    const storyEntries = timeline.filter(e =>
        e.sourceApp === "story"
        && e.sourceDetail !== "black_market_theater"
        && !isChatOfflineEntry(e)
    );
    if (storyEntries.length > 0) {
        raw.push({ tag: "recent_events", order: FEATURE_ORDER.story, entries: storyEntries });
    }

    const theaterEntries = timeline.filter(e => e.sourceApp === "story" && e.sourceDetail === "black_market_theater");
    if (theaterEntries.length > 0) {
        raw.push({ tag: "recent_theater", order: FEATURE_ORDER.theater, entries: theaterEntries });
    }

    const vnEntries = timeline.filter(e => e.sourceApp === "vn");
    if (vnEntries.length > 0) {
        raw.push({ tag: "recent_events", order: FEATURE_ORDER.vn, entries: vnEntries });
    }

    const mapEntries = timeline.filter(e => e.sourceApp === "map");
    if (mapEntries.length > 0) {
        raw.push({ tag: "recent_game", order: FEATURE_ORDER.map, entries: mapEntries });
    }

    const gameEntries = timeline.filter(e => e.sourceApp === "game");
    if (gameEntries.length > 0) {
        raw.push({ tag: "recent_game", order: FEATURE_ORDER.game, entries: gameEntries });
    }

    const diaryEntries = timeline.filter(e => e.sourceApp === "diary" && e.sourceDetail === "diary_entry");
    if (diaryEntries.length > 0) {
        raw.push({ tag: "recent_diary", order: FEATURE_ORDER.diary_entry, entries: diaryEntries });
    }

    const noteWallEntries = timeline.filter(e => e.sourceApp === "diary" && e.sourceDetail === "notewall");
    if (noteWallEntries.length > 0) {
        raw.push({ tag: "recent_notewall", order: FEATURE_ORDER.notewall, entries: noteWallEntries });
    }

    const xiaohongshuEntries = timeline.filter(e => e.sourceApp === "xiaohongshu");
    if (xiaohongshuEntries.length > 0) {
        raw.push({ tag: "recent_xiaohongshu", order: FEATURE_ORDER.xiaohongshu, entries: xiaohongshuEntries });
    }

    const checkPhoneEntries = timeline.filter(e => e.sourceApp === "checkphone");
    if (checkPhoneEntries.length > 0) {
        raw.push({ tag: "recent_checkphone", order: FEATURE_ORDER.checkphone, entries: checkPhoneEntries });
    }

    const interviewEntries = timeline.filter(e => e.sourceApp === "interview_magazine");
    if (interviewEntries.length > 0) {
        raw.push({ tag: "recent_interview", order: FEATURE_ORDER.interview, entries: interviewEntries });
    }

    const cocreateEntries = timeline.filter(e => e.sourceApp === "cocreate");
    if (cocreateEntries.length > 0) {
        raw.push({ tag: "recent_cocreate", order: FEATURE_ORDER.cocreate, entries: cocreateEntries });
    }

    const customAppEntries = timeline.filter(e => e.sourceApp === "custom_app");
    if (customAppEntries.length > 0) {
        raw.push({ tag: "recent_custom_app", order: FEATURE_ORDER.custom_app, entries: customAppEntries });
    }

    // 共读批注 / 区间总结。时间线里一直有它们（记忆区就是读时间线），但没有任何一条
    // raw.push 把它们收进提示词块，于是角色「记得」只体现在记忆区，模型一个字都收不到
    // ——问角色书里的批注，它只能说没看见。
    const readingEntries = timeline.filter(e => e.sourceApp === "reading");
    if (readingEntries.length > 0) {
        raw.push({ tag: "recent_reading", order: FEATURE_ORDER.reading, entries: readingEntries });
    }

    const groupChatEntries = timeline.filter(e => e.sourceApp === "chat" && e.sourceDetail === "group");
    if (groupChatEntries.length > 0) {
        raw.push({ tag: "recent_group_chat", order: FEATURE_ORDER.group_chat, entries: groupChatEntries });
    }

    const directChatEntries = timeline.filter(e => e.sourceApp === "chat" && e.sourceDetail === "direct");
    if (directChatEntries.length > 0) {
        raw.push({ tag: "recent_chat", order: FEATURE_ORDER.chat, entries: directChatEntries });
    }

    const offlineGroupChatEntries = timeline.filter(e => isChatOfflineEntry(e) && e.groupSessionId);
    if (offlineGroupChatEntries.length > 0) {
        raw.push({ tag: "recent_group_chat", order: FEATURE_ORDER.group_chat, entries: offlineGroupChatEntries });
    }

    const offlineDirectChatEntries = timeline.filter(e => isChatOfflineEntry(e) && !e.groupSessionId);
    if (offlineDirectChatEntries.length > 0) {
        raw.push({ tag: "recent_chat", order: FEATURE_ORDER.chat, entries: offlineDirectChatEntries });
    }

    type PoolItem =
        | { kind: "entry"; timestamp: string; tokens: number; entryId: string }
        | { kind: "history"; timestamp: string; tokens: number; msgIdx: number };

    const pool: PoolItem[] = [];
    const entryMeta = new Map<string, NativeTimelineEntry>();
    for (const block of raw) {
        for (const entry of block.entries) {
            const key = buildNativeTimelineKey(entry);
            entryMeta.set(key, entry);
            pool.push({
                kind: "entry",
                timestamp: entry.timestamp,
                tokens: estimateTokens(entry.content) + 4,
                entryId: key,
            });
        }
    }
    for (let i = 0; i < history.length; i++) {
        if (isPromptHiddenChatMessage(history[i], { includeNativeToolHistory: options?.includeNativeToolHistory })) continue;
        pool.push({
            kind: "history",
            timestamp: history[i].createdAt,
            tokens: estimateTokens(history[i].content) + 4,
            msgIdx: i,
        });
    }

    pool.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    let total = pool.reduce((sum, item) => sum + item.tokens, 0);
    let startIdx = 0;
    if (budget > 0) {
        while (total > budget && startIdx < pool.length) {
            total -= pool[startIdx].tokens;
            startIdx++;
        }
    }

    const survivingMsgIndices = new Set<number>();
    for (let i = startIdx; i < pool.length; i++) {
        const item = pool[i];
        if (item.kind === "history") {
            survivingMsgIndices.add(item.msgIdx);
        }
    }
    const truncatedHistoryWithOrigIdx = history
        .map((msg, idx) => ({ msg, idx }))
        .filter((item) => survivingMsgIndices.has(item.idx));
    const truncatedHistory = truncatedHistoryWithOrigIdx.map(item => item.msg);
    const historyIndexMap = new Map<number, number>();
    truncatedHistoryWithOrigIdx.forEach((item, idx) => {
        historyIndexMap.set(item.idx, idx);
    });

    const unifiedRecentItems: UnifiedRecentItem[] = [];
    for (let i = startIdx; i < pool.length; i++) {
        const item = pool[i];
        if (item.kind === "entry") {
            const entry = entryMeta.get(item.entryId);
            if (!entry) continue;
            unifiedRecentItems.push({
                kind: "event",
                timestamp: item.timestamp,
                sourceApp: entry.sourceApp,
                sourceTag: entry.sourceDetail === "group" ? "recent_group_chat" : (
                    entry.sourceApp === "moments" ? "recent_moments" :
                        entry.sourceApp === "map" ? "recent_game" :
                            entry.sourceApp === "game" ? "recent_game" :
                                entry.sourceApp === "xiaohongshu" ? "recent_xiaohongshu" :
                                    entry.sourceApp === "checkphone" ? "recent_checkphone" :
                                        entry.sourceApp === "interview_magazine" ? "recent_interview" :
                                                entry.sourceApp === "cocreate" ? "recent_cocreate" :
                                                    entry.sourceApp === "custom_app" ? "recent_custom_app" :
                                                        entry.sourceApp === "reading" ? "recent_reading" :
                                                        entry.sourceApp === "story" && entry.sourceDetail === "black_market_theater" ? "recent_theater" :
                                                            entry.sourceApp === "diary" && entry.sourceDetail === "diary_entry" ? "recent_diary" :
                                                                entry.sourceApp === "diary" && entry.sourceDetail === "notewall" ? "recent_notewall" :
                                                                    entry.sourceApp === "chat" ? "recent_chat" : "recent_events"
                ),
                text: entry.content,
            });
            continue;
        }

        const historyIndex = historyIndexMap.get(item.msgIdx);
        if (historyIndex === undefined) continue;
        unifiedRecentItems.push({
            kind: "history",
            timestamp: item.timestamp,
            historyIndex,
        });
    }

    return { truncatedHistory, wbActivationContext, unifiedRecentItems };
}

/**
 * Format timeline entries for the summarization pipeline.
 * Returns the formatted event text and time range.
 */
export function formatTimelineForSummarization(
    entries: NativeTimelineEntry[],
    options?: { timeAware?: boolean },
): { eventsText: string; earliest: string; latest: string; count: number } | null {
    if (entries.length === 0) return null;

    const timeAware = resolvePromptTimeAware(options?.timeAware);
    const eventsText = entries
        .map(e => `- ${timeAware ? e.content : formatStoredPromptEventContent(e.content, {
            label: "事件",
            timestamp: e.timestamp,
            timeAware,
        })}`)
        .join("\n");
    return {
        eventsText,
        earliest: entries[0].timestamp,
        latest: entries[entries.length - 1].timestamp,
        count: entries.length,
    };
}
