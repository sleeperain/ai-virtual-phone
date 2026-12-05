"use client";

// 剧情 · 番外分享到聊天室
//
// 两件事要分开：
//   1. 卡片是给「用户」看的，只显示正文前三行；
//   2. 角色看不到卡片，他「看到」的是整篇正文——所以全文一起存进 mediaData，
//      由 formatRichMediaForHistory 拼成一句提示词进上下文。
//
// 标题只从**第一行**取：《……》整行才算标题，第 2 行往后出现书名号一律当正文。

import { addChatContact, createOrGetSession, loadChatSessions, pushChatMessage } from "./chat-storage";

/** 卡片上「写于 yyyy/mm/dd」的格式 */
export function formatStoryExtraShareDate(iso?: string): string {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

/**
 * 拆出标题和正文。
 * 只有第一行、并且整行就是《……》时才算标题；没匹配到就整篇都是正文、标题留空。
 * 标题返回的是书名号**里面**的字，书名号由展示方补（卡片和提示词各自加）。
 */
export function splitStoryShareContent(paragraphs: string[]): {
    title: string;
    body: string;
    bodyParagraphs: string[];
} {
    const items = paragraphs.map((item) => item.trim()).filter(Boolean);
    if (items.length === 0) return { title: "", body: "", bodyParagraphs: [] };
    const match = /^《([^《》]+)》$/.exec(items[0]);
    if (!match) {
        return { title: "", body: items.join("\n\n"), bodyParagraphs: items };
    }
    const rest = items.slice(1);
    return { title: match[1].trim(), body: rest.join("\n\n"), bodyParagraphs: rest };
}

/** 提示词里那句：{{user}} 向你分享了一篇番外剧情 {{标题}}：{{全文}}（没标题就不要那一段） */
export function formatStoryExtraShareForPrompt(input: {
    userName: string;
    title?: string;
    body?: string;
}): string {
    const user = (input.userName || "").trim() || "对方";
    const title = (input.title || "").trim();
    const body = (input.body || "").trim();
    const head = title ? `《${title}》` : "";
    return `${user} 向你分享了一篇番外剧情${head}：${body}`;
}

export type ShareStoryExtraResult = {
    ok: boolean;
    sessionId?: string;
    messageId?: string;
    error?: string;
};

/**
 * 把一篇番外分享到某个角色的私聊。
 * 和背包送礼同一套落点规则：必须连联系人一起补，只建会话不建联系人，
 * 卡片会落在一个消息列表里看不见的会话里。
 */
export function shareStoryExtraToChat(input: {
    /** 分享给谁（角色 id） */
    targetCharacterId: string;
    /** 书名号里的标题，没有就空 */
    title: string;
    /** 正文全文（不含标题那一行）。角色读的就是这一份 */
    body: string;
    /** 卡面改用的片段（「自己选取」选中的文字）；不给就是卡面显示开头 */
    preview?: string;
    /** 这篇番外所属的角色名，卡片上写「文/角色名」 */
    authorName: string;
    /** 这条剧情消息的创建时间（ISO），卡片上写「写于 …」 */
    writtenAt: string;
}): ShareStoryExtraResult {
    const targetCharacterId = String(input.targetCharacterId || "").trim();
    if (!targetCharacterId) return { ok: false, error: "没有选择分享给谁" };
    const body = String(input.body || "").trim();
    if (!body) return { ok: false, error: "这条没有能分享的正文" };

    try {
        const existing = loadChatSessions().find(
            (session) => session.isGroup !== true && session.contactId === targetCharacterId,
        );
        let sessionId = existing?.id || "";
        if (!sessionId) {
            addChatContact(targetCharacterId);
            sessionId = createOrGetSession(targetCharacterId).id;
        }

        const message = pushChatMessage({
            sessionId,
            role: "user",
            content: "",
            mediaType: "story_extra_share",
            mediaData: {
                storyExtraTitle: String(input.title || "").trim(),
                storyExtraBody: body,
                ...(String(input.preview || "").trim() ? { storyExtraPreview: String(input.preview || "").trim() } : {}),
                storyExtraAuthor: String(input.authorName || "").trim(),
                storyExtraWrittenAt: input.writtenAt,
            },
        });
        return { ok: true, sessionId, messageId: message.id };
    } catch (error) {
        console.warn("[story-share] 分享番外失败", error);
        return { ok: false, error: "分享失败，请重试" };
    }
}
