// lib/chat-avatar-override.ts
// 角色把「聊天室里的某张图片」设成自己在这个会话里用的头像。
//
// 语义与用户在聊天信息里手动换头像完全一致：写的是 ChatSession.avatarOverrides
// （键为角色 id，值是聊天图片库的 id / data: / http: 地址），只影响当前会话显示，
// 不会改角色卡本体的头像，也不影响这个角色别的会话。
// 刻意不支持 "self"：头像只能换角色自己那一份，用户的头像不归角色管。

import { loadChatMessages, loadChatSessions, saveChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { saveChatImageToIndexedDB } from "./chat-asset-storage";
import { isMediaStoreRef, loadMediaBlob } from "./media-cache-storage";
import { appToastId, showAppToast } from "./app-toast";

/** 会话头像被改写时广播：聊天室据此立刻换图，不必等重新进入会话 */
export const CHAT_AVATAR_OVERRIDES_UPDATED_EVENT = "ai-phone:chat-avatar-overrides-updated";

export type ChatAvatarOverridesUpdatedDetail = {
    sessionId: string;
    overrides: Record<string, string>;
    characterId: string;
};

/** 用哪张图：用户最近发的一张 / 角色自己最近发（生成）的一张 / 会话里最近的一张 */
export type ChatAvatarPick = "latest" | "latest_user" | "latest_self";

export type ChatAvatarResult =
    | { ok: true; value: string; label: string; already: boolean }
    | { ok: false; error: string };

function normalizePick(raw: unknown): ChatAvatarPick {
    const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (text === "latest_user" || text === "user" || text === "latest-user") return "latest_user";
    if (text === "latest_self" || text === "self" || text === "latest-self") return "latest_self";
    return "latest";
}

/** 表情包不算「聊天里的图片」：换头像只认真正的图片消息 */
export function isAvatarImageMessage(msg: ChatMessage): boolean {
    if (msg.isRetracted) return false;
    if (msg.mediaType !== "image") return false;
    if (msg.mediaData?.stickerUrl) return false;
    return typeof msg.mediaUrl === "string" && msg.mediaUrl.length > 0;
}

function matchesPick(msg: ChatMessage, pick: ChatAvatarPick, characterId: string, isGroup: boolean): boolean {
    if (pick === "latest_user") return msg.role === "user";
    if (pick === "latest_self") {
        if (msg.role !== "assistant") return false;
        // 群聊里每条消息记着是哪个角色说的；别的成员发的图不能拿来当自己的头像
        if (isGroup && msg.senderCharacterId && msg.senderCharacterId !== characterId) return false;
        return true;
    }
    return msg.role === "user" || msg.role === "assistant";
}

function dataUrlToBlob(dataUrl: string): Blob | null {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
    if (!match) return null;
    const mime = match[1] || "image/png";
    try {
        if (match[2]) {
            const binary = atob(match[3]);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
            return new Blob([bytes], { type: mime });
        }
        return new Blob([decodeURIComponent(match[3])], { type: mime });
    } catch {
        return null;
    }
}

async function blobFromUrl(url: string): Promise<Blob | null> {
    if (url.startsWith("data:")) return dataUrlToBlob(url);
    if (url.startsWith("blob:") || /^https?:/i.test(url)) {
        try {
            const response = await fetch(url);
            if (!response.ok) return null;
            const blob = await response.blob();
            return blob.size > 0 ? blob : null;
        } catch {
            return null;
        }
    }
    return null;
}

async function saveImageAsset(blob: Blob): Promise<string | null> {
    try {
        return await saveChatImageToIndexedDB(blob);
    } catch {
        // 体积超限 / 浏览器不支持 IndexedDB 之类：这一张存不进图片库
        return null;
    }
}

/**
 * 把消息里的图片变成可以直接当头像用的值：
 * - 本地图片（data: / blob: / media-store 引用）统一搬进聊天图片库，拿到稳定的 id；
 * - 已经在聊天图片库里的 id 原样沿用；
 * - 外链 http(s) 原样保存（和手动换头像支持的形式一致）。
 */
async function toAvatarValue(mediaUrl: string): Promise<string | null> {
    if (isMediaStoreRef(mediaUrl)) {
        const loaded = await loadMediaBlob(mediaUrl).catch(() => null);
        if (!loaded) return null;
        const saved = await saveImageAsset(loaded.blob);
        // 搬不进图片库时退回直接引用媒体缓存：能显示，只是刷新后可能失效
        return saved || mediaUrl;
    }
    if (/^https?:\/\//i.test(mediaUrl)) return mediaUrl;
    const blob = await blobFromUrl(mediaUrl);
    if (blob) {
        const saved = await saveImageAsset(blob);
        if (saved) return saved;
    }
    // 都不是：当作聊天图片库已有的 id
    return mediaUrl;
}

function pickMessage(
    messages: ChatMessage[],
    pick: ChatAvatarPick,
    characterId: string,
    isGroup: boolean,
    messageId?: string,
): ChatMessage | null {
    const images = messages.filter(isAvatarImageMessage);
    if (messageId) {
        const exact = images.find(msg => msg.id === messageId);
        if (exact) return exact;
    }
    const eligible = images.filter(msg => matchesPick(msg, pick, characterId, isGroup));
    return eligible.length > 0 ? eligible[eligible.length - 1] : null;
}

function resolveSession(sessionId: string): ChatSession | null {
    return loadChatSessions().find(item => item.id === sessionId) || null;
}

/**
 * 角色把聊天里的一张图片设为自己在当前会话的头像。
 * 只写会话级覆盖，键固定为角色 id（不接受 "self"）。
 */
export async function setChatAvatarFromChatImage(params: {
    sessionId: string;
    characterId: string;
    which?: string;
    messageId?: string;
}): Promise<ChatAvatarResult> {
    const { sessionId, characterId } = params;
    if (!sessionId || !characterId) return { ok: false, error: "缺少会话或角色信息" };

    const session = resolveSession(sessionId);
    if (!session) return { ok: false, error: "找不到这个会话" };
    if (characterId === "self") return { ok: false, error: "只能换角色自己的头像" };

    const pick = normalizePick(params.which);
    const messageId = typeof params.messageId === "string" ? params.messageId.trim() : "";
    const message = pickMessage(
        loadChatMessages(sessionId),
        pick,
        characterId,
        Boolean(session.isGroup),
        messageId || undefined,
    );
    if (!message || !message.mediaUrl) {
        return {
            ok: false,
            error: pick === "latest_user"
                ? "这个聊天里还没有用户发过的图片（表情包不算）"
                : pick === "latest_self"
                    ? "这个聊天里还没有你自己发过的图片（表情包不算）"
                    : "这个聊天里还没有可以用作头像的图片（表情包不算）",
        };
    }

    const value = await toAvatarValue(message.mediaUrl);
    if (!value) return { ok: false, error: "这张图片读不出来，没能换成头像" };

    const already = session.avatarOverrides?.[characterId] === value;
    if (!already) {
        const overrides = { ...(session.avatarOverrides || {}), [characterId]: value };
        const sessions = loadChatSessions();
        const index = sessions.findIndex(item => item.id === sessionId);
        if (index === -1) return { ok: false, error: "找不到这个会话" };
        sessions[index] = { ...sessions[index], avatarOverrides: overrides };
        saveChatSessions(sessions);

        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent<ChatAvatarOverridesUpdatedDetail>(CHAT_AVATAR_OVERRIDES_UPDATED_EVENT, {
                detail: { sessionId, overrides, characterId },
            }));
            // 换成功了给用户一个看得见的提示（全屏 toast，不受弹窗层级影响）
            showAppToast({ id: appToastId("chat-avatar"), text: "头像已换成这张聊天里的图片", duration: 2400 });
        }
    }

    const label = message.mediaData?.label?.trim() || "聊天里的图片";
    return { ok: true, value, label, already };
}
