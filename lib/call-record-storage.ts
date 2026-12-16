// lib/call-record-storage.ts
//
// 语音通话记录（按会话存）。
//
// 这是**额外**的一份，不影响原有链路：通话的「发起了 / 挂断了 / 拒绝了 / 取消了」
// 和通话中说的每一句话，照旧 pushChatMessage 写进聊天记录 —— 短期记忆的时间线
// （lib/short-term-assembler）读的就是聊天消息，不写进去记忆总结就看不到通话内容。
//
// 这里额外按会话存一份结构化记录（状态、时长、对话过程），只是为了让用户能在
// 聊天页 更多功能面板 →「语音通话」的通话记录弹窗里集中回看
// （components/chat/call-records-modal.tsx），免得一通电话散在聊天记录里不好翻。
//
// 一条记录的生命周期：
//   ringing（拨出 / 来电中）→ connected（正常接通） / declined（被拒接） / cancelled（取消、未接）
// 只在同一个 sessionId 里持久化（KV 库 / IndexedDB），清浏览器数据会一起丢，
// 跟聊天记录同一个命运 —— 备份导出时按现有 kv 快照一起走。

import { kvGet, kvSet } from "./kv-db";

export type CallRecordStatus = "ringing" | "connected" | "declined" | "cancelled";

/** 通话过程里的一句（用户说的 / 角色回的），来源是通话界面上的字幕 */
export type CallRecordTurn = {
    role: "user" | "assistant";
    text: string;
};

export type ChatCallRecord = {
    id: string;
    sessionId: string;
    /** 会话里的聊天对象（角色 id） */
    contactId: string;
    /** 会话里的对方名字（用户发起的通话列表里显示这个名字） */
    peerName: string;
    /** 谁发起的：character=角色打过来，user=我拨出去 */
    initiator: "user" | "character";
    /** 发起人的显示名（角色发起＝角色名，用户发起＝用户昵称） */
    initiatorName: string;
    status: CallRecordStatus;
    /** 通话时长（秒）；未接通为 0 */
    durationSeconds: number;
    /** 通话开始时间（毫秒时间戳） */
    startedAt: number;
    /** 这一通电话的对话过程（未接通时为空） */
    transcript: CallRecordTurn[];
};

/** 记录有增改时广播；detail: { sessionId } */
export const CALL_RECORDS_CHANGED_EVENT = "chat-call-records-changed";

const KEY_PREFIX = "chat-call-records:";
/** 一个会话最多留多少条，免得无限长 */
const MAX_RECORDS_PER_SESSION = 200;

function keyOf(sessionId: string): string {
    return `${KEY_PREFIX}${sessionId}`;
}

function isCallRecord(value: unknown): value is ChatCallRecord {
    if (!value || typeof value !== "object") return false;
    const record = value as ChatCallRecord;
    return typeof record.id === "string"
        && typeof record.sessionId === "string"
        && (record.initiator === "user" || record.initiator === "character")
        && typeof record.startedAt === "number";
}

/** 读某个会话的通话记录，按开始时间倒序（最新的在最上面） */
export function loadCallRecords(sessionId: string): ChatCallRecord[] {
    const raw = kvGet(keyOf(sessionId));
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(isCallRecord)
            .map(record => ({
                ...record,
                durationSeconds: typeof record.durationSeconds === "number" ? record.durationSeconds : 0,
                transcript: Array.isArray(record.transcript) ? record.transcript : [],
            }))
            .sort((a, b) => b.startedAt - a.startedAt);
    } catch {
        return [];
    }
}

function saveCallRecords(sessionId: string, records: ChatCallRecord[]): void {
    kvSet(keyOf(sessionId), JSON.stringify(records.slice(0, MAX_RECORDS_PER_SESSION)));
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CALL_RECORDS_CHANGED_EVENT, { detail: { sessionId } }));
    }
}

/**
 * 通话开始：记一条 ringing 状态的记录。
 * 同 id 幂等（React StrictMode 会把挂载 effect 跑两遍，别多出一条）；
 * 音频组件卸载兜底可能已经把这条标成结束，重挂时按同 id 原样复位成 ringing。
 */
export function beginCallRecord(input: {
    id: string;
    sessionId: string;
    contactId: string;
    peerName: string;
    initiator: "user" | "character";
    initiatorName: string;
    /** 不传用当前时间 */
    startedAt?: number;
}): void {
    const existing = loadCallRecords(input.sessionId).filter(record => record.id !== input.id);
    const record: ChatCallRecord = {
        id: input.id,
        sessionId: input.sessionId,
        contactId: input.contactId,
        peerName: input.peerName,
        initiator: input.initiator,
        initiatorName: input.initiatorName,
        status: "ringing",
        durationSeconds: 0,
        startedAt: input.startedAt ?? Date.now(),
        transcript: [],
    };
    saveCallRecords(input.sessionId, [record, ...existing]);
}

/** 删掉一条通话记录（通话详情页右上角「删除」） */
export function deleteCallRecord(sessionId: string, id: string): void {
    const records = loadCallRecords(sessionId);
    const next = records.filter(record => record.id !== id);
    if (next.length === records.length) return;
    saveCallRecords(sessionId, next);
}

/** 通话结束：写最终状态、时长与对话过程 */
export function finishCallRecord(
    sessionId: string,
    id: string,
    patch: {
        status: Exclude<CallRecordStatus, "ringing">;
        durationSeconds?: number;
        transcript?: CallRecordTurn[];
    },
): void {
    const records = loadCallRecords(sessionId);
    const index = records.findIndex(record => record.id === id);
    if (index < 0) return;
    records[index] = {
        ...records[index],
        status: patch.status,
        durationSeconds: patch.durationSeconds ?? 0,
        transcript: patch.transcript ?? [],
    };
    saveCallRecords(sessionId, records);
}
