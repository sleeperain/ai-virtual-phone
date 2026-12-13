import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { armNativeTimedWake, cancelNativeTimedWake } from "./timed-wake-alarm";

export const TIMED_WAKE_SCHEDULES_KEY = "ai_phone_timed_wake_schedules_v1";

registerKvMigration(TIMED_WAKE_SCHEDULES_KEY);

export type TimedWakeSchedule = {
    id: string;
    sessionId: string;
    characterId: string;
    fireAt: number;
    createdAt: number;
    delayMinutes: number;
    intent: string;
    /** 创建来源：tool=角色自己约的（"你当时想着"视角）/ user=用户预约（"TA拜托你"视角）。缺省按 tool。 */
    source?: "tool" | "user";
};

export function makeTimedWakeId(sessionId: string): string {
    return `timed_wake_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadTimedWakeSchedules(): TimedWakeSchedule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(TIMED_WAKE_SCHEDULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isTimedWakeSchedule);
    } catch {
        return [];
    }
}

function saveTimedWakeSchedules(schedules: TimedWakeSchedule[]): void {
    if (typeof window === "undefined") return;
    kvSet(TIMED_WAKE_SCHEDULES_KEY, JSON.stringify(schedules));
}

/**
 * 存一条预约，并顺手交给安卓壳的系统闹钟。
 *
 * 系统闹钟这一步是「App 被杀之后还能到点提醒你」的唯一通路
 * （见 lib/timed-wake-alarm.ts）；页面活着时仍然由 follow-up-service 的轮询
 * 抢先处理，所以这里只是多上一道保险，不改变原有行为。
 * 在浏览器里 armNativeTimedWake 是空操作。
 */
export function saveTimedWakeSchedule(schedule: TimedWakeSchedule): void {
    const all = loadTimedWakeSchedules();
    // 同一会话只留最新一条：旧的那条要连系统闹钟一起撤掉，
    // 否则它到点还会按旧文案弹一次通知。
    for (const stale of all) {
        if (stale.sessionId === schedule.sessionId && stale.id !== schedule.id) {
            cancelNativeTimedWake(stale.id);
        }
    }
    const next = all.filter(item => item.sessionId !== schedule.sessionId);
    next.push(schedule);
    saveTimedWakeSchedules(next);
    armNativeTimedWake(schedule);
}

export function clearTimedWakeSchedule(sessionId: string): void {
    const all = loadTimedWakeSchedules();
    for (const item of all) {
        if (item.sessionId === sessionId) cancelNativeTimedWake(item.id);
    }
    saveTimedWakeSchedules(all.filter(item => item.sessionId !== sessionId));
}

/**
 * 摘掉一条预约。**页面处理完这条预约时必须走这里**（而不是直接改存储），
 * 否则系统闹钟还挂着，九十秒后会替你弹一条「有人来找你了」——
 * 而那条消息其实早就生成了。
 */
export function removeTimedWakeSchedule(id: string): void {
    cancelNativeTimedWake(id);
    saveTimedWakeSchedules(loadTimedWakeSchedules().filter(item => item.id !== id));
}

function isTimedWakeSchedule(value: unknown): value is TimedWakeSchedule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<TimedWakeSchedule>;
    return typeof item.id === "string"
        && typeof item.sessionId === "string"
        && typeof item.characterId === "string"
        && typeof item.fireAt === "number"
        && typeof item.createdAt === "number"
        && typeof item.delayMinutes === "number"
        && typeof item.intent === "string";
}
