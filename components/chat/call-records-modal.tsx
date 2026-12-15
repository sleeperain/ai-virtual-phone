"use client";

// components/chat/call-records-modal.tsx
//
// 语音通话记录弹窗（聊天页「更多功能 → 语音通话」打开）。
// 聊天室只留「发起了 / 挂断了」系统小字，通话过程正文不计入聊天记录，
// 由这里按会话回顾：
//   · 顶栏：左「<」返回，中间「通话记录」
//   · 条目第一行：↘＝角色发起 / ↖＝用户发起，右边是人名；
//     正常接通＝黑（夜间浅灰），任一方拒接＝红
//   · 人名下面灰色小字：接通显示「通话时长 mm:ss」，没接通显示「未接通」
//   · 条目右侧：通话日期 yyyy/mm/dd
//   · 点条目进「通话详情」，看这一通电话的对话过程

import { useEffect, useMemo, useState } from "react";
import {
    CALL_RECORDS_CHANGED_EVENT,
    loadCallRecords,
    type ChatCallRecord,
} from "@/lib/call-record-storage";
import { useNightActive } from "@/lib/night-mode";

const TS = (px: number) => `calc(${px}px * var(--app-text-scale, 1))`;

/** 正常接通时人名/图标的颜色：日间近黑，夜间浅灰 */
const CONNECTED_COLOR_DAY = "#252525";
const CONNECTED_COLOR_NIGHT = "#c8c8cd";
/** 任一方拒接 */
const DECLINED_COLOR = "#e5484d";

type CallRecordsModalProps = {
    sessionId: string;
    /** 会话里的对方名字（用户发起的通话条目显示它） */
    peerName: string;
    onClose: () => void;
    /** 从记录页发起一通新的语音通话 */
    onStartCall: () => void;
};

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

/** yyyy/mm/dd */
function formatRecordDate(timestamp: number): string {
    const date = new Date(timestamp);
    return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/** mm:ss（和通话界面上的计时格式一致） */
function formatCallDuration(totalSeconds: number): string {
    const safe = Math.max(0, Math.floor(totalSeconds));
    return `${pad2(Math.floor(safe / 60))}:${pad2(safe % 60)}`;
}

/** 条目上显示的人名：角色发起＝角色名字；用户发起＝被叫的对方名字 */
function recordDisplayName(record: ChatCallRecord): string {
    if (record.initiator === "character") return record.initiatorName || record.peerName;
    return record.peerName;
}

/** ↘ 角色发起 */
const IconArrowDownRight = () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <line x1="7" y1="7" x2="17" y2="17" />
        <polyline points="17 8 17 17 8 17" />
    </svg>
);

/** ↖ 用户发起 */
const IconArrowUpLeft = () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <line x1="17" y1="17" x2="7" y2="7" />
        <polyline points="7 16 7 7 16 7" />
    </svg>
);

const IconChevronLeft = () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M15 18l-6-6 6-6" />
    </svg>
);

const IconPhone = () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
);

export function CallRecordsModal({ sessionId, peerName, onClose, onStartCall }: CallRecordsModalProps) {
    const night = useNightActive();
    const [records, setRecords] = useState<ChatCallRecord[]>([]);
    const [detailId, setDetailId] = useState<string | null>(null);

    useEffect(() => {
        const refresh = () => setRecords(loadCallRecords(sessionId));
        refresh();
        window.addEventListener(CALL_RECORDS_CHANGED_EVENT, refresh);
        return () => window.removeEventListener(CALL_RECORDS_CHANGED_EVENT, refresh);
    }, [sessionId]);

    const detail = useMemo(
        () => (detailId ? records.find(record => record.id === detailId) ?? null : null),
        [records, detailId],
    );

    const mainColor = night ? CONNECTED_COLOR_NIGHT : CONNECTED_COLOR_DAY;
    const mutedColor = night ? "rgba(200,200,205,0.6)" : "rgba(37,37,37,0.55)";
    const dividerColor = night ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
    const accentColor = detail ? detail.status === "declined" ? DECLINED_COLOR : mainColor : mainColor;

    return (
        <div
            className="modal-overlay"
            data-ui="modal"
            onClick={() => {
                if (detail) setDetailId(null);
                else onClose();
            }}
        >
            <div
                className="modal-dialog"
                data-ui="modal-dialog"
                onClick={event => event.stopPropagation()}
                style={{
                    // .modal-dialog 自带 align-items:center / gap:16px / max-width:300px：
                    // 不覆盖的话内容会被挤成内容宽度并居中（顶栏的 < 会和标题贴在一起、
                    // 日期跑到中间、分隔线缩水），所以这里显式拉满整块宽度
                    width: "min(88vw, 380px)",
                    maxWidth: "min(88vw, 380px)",
                    maxHeight: "72vh",
                    padding: 0,
                    gap: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "stretch",
                    overflow: "hidden",
                    borderRadius: 16,
                    background: "var(--c-panel, #ffffff)",
                    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
                }}
            >
                {/* 顶栏：左 <，中间标题 */}
                <div
                    style={{
                        display: "grid",
                        gridTemplateColumns: "1fr auto 1fr",
                        alignItems: "center",
                        padding: "12px 14px",
                        borderBottom: `1px solid ${dividerColor}`,
                    }}
                >
                    <button
                        type="button"
                        onClick={() => {
                            if (detail) setDetailId(null);
                            else onClose();
                        }}
                        aria-label={detail ? "返回通话记录" : "关闭通话记录"}
                        title={detail ? "返回通话记录" : "关闭"}
                        style={{
                            justifySelf: "start",
                            display: "flex",
                            alignItems: "center",
                            padding: 4,
                            border: "none",
                            background: "transparent",
                            color: accentColor,
                            cursor: "pointer",
                        }}
                    >
                        <IconChevronLeft />
                    </button>
                    <span style={{ fontSize: TS(16), fontWeight: 600, color: detail ? accentColor : mainColor }}>
                        {detail ? "通话详情" : "通话记录"}
                    </span>
                    <span />
                </div>

                {!detail ? (
                    <>
                        <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
                            {records.length === 0 ? (
                                <div style={{ padding: "48px 16px", textAlign: "center", fontSize: TS(13), color: mutedColor }}>
                                    还没有通话记录
                                </div>
                            ) : records.map(record => {
                                const connected = record.status === "connected";
                                const declined = record.status === "declined";
                                const accent = declined ? DECLINED_COLOR : mainColor;
                                return (
                                    <button
                                        key={record.id}
                                        type="button"
                                        onClick={() => setDetailId(record.id)}
                                        style={{
                                            display: "flex",
                                            alignItems: "center",
                                            gap: 12,
                                            width: "100%",
                                            padding: "12px 16px",
                                            border: "none",
                                            borderBottom: `1px solid ${dividerColor}`,
                                            background: "transparent",
                                            textAlign: "left",
                                            cursor: "pointer",
                                        }}
                                    >
                                        <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                                            <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                                                <span style={{ display: "flex", flexShrink: 0, color: accent }} aria-hidden="true">
                                                    {record.initiator === "character" ? <IconArrowDownRight /> : <IconArrowUpLeft />}
                                                </span>
                                                <span
                                                    style={{
                                                        fontSize: TS(15),
                                                        fontWeight: 600,
                                                        color: accent,
                                                        overflow: "hidden",
                                                        textOverflow: "ellipsis",
                                                        whiteSpace: "nowrap",
                                                    }}
                                                >
                                                    {recordDisplayName(record)}
                                                </span>
                                            </span>
                                            <span style={{ fontSize: TS(12), color: mutedColor }}>
                                                {connected
                                                    ? `通话时长 ${formatCallDuration(record.durationSeconds)}`
                                                    : "未接通"}
                                            </span>
                                        </span>
                                        <span style={{ fontSize: TS(12), color: mutedColor, flexShrink: 0 }}>
                                            {formatRecordDate(record.startedAt)}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>

                        {/* 记录页底部：发起新的语音通话 */}
                        <div style={{ padding: "10px 16px", borderTop: `1px solid ${dividerColor}` }}>
                            <button
                                type="button"
                                onClick={onStartCall}
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    gap: 8,
                                    width: "100%",
                                    padding: "10px 0",
                                    border: "none",
                                    borderRadius: 12,
                                    background: night ? "rgba(120,160,255,0.22)" : "rgba(90,140,255,0.12)",
                                    color: mainColor,
                                    fontSize: TS(14),
                                    fontWeight: 600,
                                    cursor: "pointer",
                                }}
                            >
                                <IconPhone />
                                <span>发起语音通话</span>
                            </button>
                        </div>
                    </>
                ) : (
                    <div
                        style={{
                            flex: 1,
                            minHeight: 0,
                            overflowY: "auto",
                            padding: "12px 16px 16px",
                            display: "flex",
                            flexDirection: "column",
                            gap: 10,
                        }}
                    >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span style={{ display: "flex", color: accentColor }} aria-hidden="true">
                                {detail.initiator === "character" ? <IconArrowDownRight /> : <IconArrowUpLeft />}
                            </span>
                            <span style={{ fontSize: TS(15), fontWeight: 600, color: accentColor }}>
                                {recordDisplayName(detail)}
                            </span>
                        </div>
                        <div style={{ fontSize: TS(12), color: mutedColor }}>
                            {detail.status === "connected"
                                ? `通话时长 ${formatCallDuration(detail.durationSeconds)}`
                                : "未接通"}
                            {" · "}
                            {detail.initiator === "character" ? "对方发起" : "我发起"}
                            {" · "}
                            {formatRecordDate(detail.startedAt)}
                        </div>

                        {detail.transcript.length === 0 ? (
                            <div style={{ paddingTop: 6, fontSize: TS(13), color: mutedColor }}>
                                这一通电话没有留下对话内容
                            </div>
                        ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 4 }}>
                                {detail.transcript.map((turn, index) => (
                                    <div
                                        key={`${index}-${turn.role}`}
                                        style={{
                                            display: "flex",
                                            justifyContent: turn.role === "user" ? "flex-end" : "flex-start",
                                        }}
                                    >
                                        <div
                                            style={{
                                                maxWidth: "80%",
                                                padding: "6px 10px",
                                                borderRadius: 12,
                                                background: turn.role === "user"
                                                    ? (night ? "rgba(120,160,255,0.24)" : "rgba(90,140,255,0.14)")
                                                    : (night ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.06)"),
                                                color: mainColor,
                                                fontSize: TS(13),
                                                lineHeight: 1.55,
                                                whiteSpace: "pre-wrap",
                                                wordBreak: "break-word",
                                            }}
                                        >
                                            {turn.text}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
