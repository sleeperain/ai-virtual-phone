// lib/recent-chat.ts
// 「最近交流」要回答一个问题：用户最近一次**自己发消息**是在哪个聊天室？
//
// 为什么不用 session.updatedAt：那个字段是"这个会话最后有动静"，AI 主动发消息、
// 后台回复、未读提醒都会更新它。用户想一键回到"我刚聊过的那个人/那个群"，
// 所以必须看用户自己发出的最后一条消息，而不是会话的最后活跃时间。
//
// 为什么不是遍历全部消息：聊天记录可能有几万条。这里只扫「最近活跃过的前若干会话」，
// 每个会话再取最后一小段消息。某会话如果拥有最新的用户消息，它的 updatedAt 一定
// 不早于那条消息的时间，因此必定落在最近活跃的那批里——扫描范围足够，代价可控。

import {
    loadChatContacts,
    loadChatMessages,
    loadChatSessions,
    type ChatSession,
} from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import { getLastChatOfflineTurn } from "@/lib/chat-offline-storage";

/** 最多扫多少个最近活跃会话（远大于"最近一次发消息"可能落在的范围） */
const SCAN_SESSION_LIMIT = 20;
/** 每个会话只看最后这么多条（用户消息在很靠后的位置） */
const SCAN_MESSAGE_LIMIT = 80;

export type LatestUserChat = {
    sessionId: string;
    /** 会话显示名：群聊取群名，单聊取备注 / 联系人昵称 / 角色名 */
    name: string;
    /** 用户最后一条消息的时间（ISO） */
    createdAt: string;
};

function timeOf(value?: string | null): number {
    if (!value) return 0;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
}

function firstNonEmpty(...values: Array<string | undefined | null>): string {
    for (const value of values) {
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
}

/** 角色名：角色库存在 kv 里，水合前查不到，所以这里按 id 兜底成「角色」而不是扔掉整条 */
function characterNameById(characterId?: string): string {
    if (!characterId) return "";
    try {
        return loadCharacters().find(item => item.id === characterId)?.name ?? "";
    } catch {
        return "";
    }
}

/**
 * 会话显示名，和会话列表口径一致：
 *   群聊 → 群名 → 成员名（退出/未命名的群也能看出是谁）→「群聊」
 *   单聊 → 备注 → 联系人昵称 → 角色名 →「聊天」
 * 全部取不到时也要给一句人话，别在格子里留空。
 *
 * 【注意 session.contactId 的含义】它存的其实是**角色 id**，不是联系人记录的 id：
 * createOrGetSession(searchResult.id) 传进来的是 Character.id，而
 * restoreContactsForPrivateSessions 里也是拿 characterIds.has(session.contactId) 判断的。
 * 早先按 contact.id 反查，永远查不到，于是所有单聊都退化成「聊天」。
 * 这里两种写法都认，避免历史数据/未来改动又对不上。
 */
export function resolveChatSessionName(session: ChatSession): string {
    if (session.isGroup) {
        const memberNames = (session.participantIds ?? [])
            .slice(0, 2)
            .map(characterNameById)
            .filter(Boolean);
        return firstNonEmpty(
            session.groupName,
            memberNames.length > 0 ? memberNames.join("、") : "",
            "群聊",
        );
    }
    const contacts = loadChatContacts();
    const key = session.contactId;
    const contact = contacts.find(item => item.characterId === key) ?? contacts.find(item => item.id === key);
    const characterId = contact?.characterId ?? key;
    return firstNonEmpty(
        session.alias,
        contact?.nickname,
        characterNameById(characterId),
        "聊天",
    );
}

/**
 * 找「最近一次由用户发出消息」的聊天室。
 * 线上消息和线下（离线模式）轮次都算——两种模式都是用户在说话。
 * 没有发过任何消息时返回 null。
 */
export function getLatestUserChat(): LatestUserChat | null {
    let sessions: ChatSession[];
    try {
        sessions = loadChatSessions();
    } catch {
        return null;
    }
    if (sessions.length === 0) return null;

    // 按会话活跃时间倒序，只看最近这批
    const recentSessions = [...sessions]
        .sort((a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt))
        .slice(0, SCAN_SESSION_LIMIT);

    let best: LatestUserChat | null = null;
    let bestTime = 0;

    for (const session of recentSessions) {
        let latestUserTime = 0;

        try {
            const messages = loadChatMessages(session.id, SCAN_MESSAGE_LIMIT);
            // 从后往前找第一条用户发的、没被撤回的消息
            for (let i = messages.length - 1; i >= 0; i--) {
                const message = messages[i];
                if (message.role !== "user") continue;
                if (message.isRetracted) continue;
                latestUserTime = timeOf(message.createdAt);
                break;
            }
        } catch {
            // 单个会话读失败不影响其它会话
        }

        // 线下模式最后一轮同样是用户发起的一次交流
        try {
            const offlineTurn = getLastChatOfflineTurn(session.id);
            const offlineTime = timeOf(offlineTurn?.createdAt);
            if (offlineTime > latestUserTime) latestUserTime = offlineTime;
        } catch {
            // 同上
        }

        if (latestUserTime > bestTime) {
            bestTime = latestUserTime;
            best = {
                sessionId: session.id,
                name: resolveChatSessionName(session),
                createdAt: new Date(latestUserTime).toISOString(),
            };
        }
    }

    return best;
}
