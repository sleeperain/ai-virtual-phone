// lib/timed-wake-alarm.ts
// 「角色过多久联系我」的原生定时唤醒（Android 壳专属）。
//
// 解决的问题：网页侧的定时唤醒靠 follow-up-service 的 3 秒轮询，只有在 WebView
// 进程活着时才会触发。App 被划掉之后，用户看到的就是「说好一小时后找我，
// 一小时后什么都没有」。
//
// 做法：把「到点」这件事交给系统闹钟（TimedWakeAlarm.kt）。闹钟挂在系统上，
// 进程被杀也照样触发；到点时弹一条本地通知，用户点进来落到那个会话，
// 页面起来后轮询发现 fireAt 已过，立刻生成回复。
//
// 边界（必须让调用方知道）：
//   · 进程死亡时**不会**在后台把回复生成好——生成要跑 WebView 里的 JS 和用户的
//     API key，没有进程就跑不了。通知是「提醒你来收」，不是「消息已经在那儿了」。
//   · 浏览器里这个方法永远是空操作；没有这条原生能力的老 APK 同理。
//     所以它只是「锦上添花」，本地轮询那条主路径不能因为它在就以为不必跑了。

import { getAndroidShell } from "./shell-bridge";

/** 壳是否支持原生定时唤醒。 */
export function canUseNativeTimedWake(): boolean {
  return Boolean(getAndroidShell()?.scheduleTimedWake);
}

/**
 * 通知文案。
 *
 * 注意：这里刻意**不用角色名**——名字要现查角色库，而本模块会被
 * timed-wake-storage 在「存一条预约」的时机调用，那条路径可能在角色库水合之前跑。
 * 查不到就会得到「角色」这种兜底文案，不如直接用中性句子。
 * `intent` 是角色自己写下的那句话（「一小时后找你」），做正文最准确。
 */
function buildNotification(schedule: {
  intent: string;
  source?: "tool" | "user";
}): { title: string; body: string } {
  const body = schedule.intent.trim() || "有人在等你回话";
  return {
    title: schedule.source === "user" ? "你设的提醒到点了" : "有人来找你了",
    body,
  };
}

/**
 * 预约一条原生定时唤醒。返回是否成功交给原生（不代表到点一定能响，
 * 精确闹钟权限拿不到时系统可能会攒批延后）。
 */
export function armNativeTimedWake(schedule: {
  id: string;
  sessionId: string;
  fireAt: number;
  intent: string;
  source?: "tool" | "user";
}): boolean {
  const bridge = getAndroidShell();
  if (!bridge?.scheduleTimedWake) return false;
  if (!schedule.id || !schedule.fireAt) return false;
  const { title, body } = buildNotification(schedule);
  try {
    const raw = bridge.scheduleTimedWake(schedule.id, schedule.fireAt, title, body, schedule.sessionId);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { ok?: boolean; reason?: string };
    if (parsed?.ok !== true) {
      // already_due 是正常情况（预约时刻已经过去，页面自己会处理），不算失败
      if (parsed?.reason !== "already_due") {
        console.warn("[TimedWake] 原生预约未生效：", parsed?.reason ?? raw);
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 撤掉一条。页面已经处理完这条预约时必须调用，否则到点会多弹一次通知。 */
export function cancelNativeTimedWake(id: string): void {
  const bridge = getAndroidShell();
  if (!bridge?.cancelTimedWake || !id) return;
  try {
    bridge.cancelTimedWake(id);
  } catch {
    // 撤不掉最多多一条通知，不值得把调用方搞崩
  }
}

/** 全部撤掉（用户关掉所有主动消息时）。 */
export function cancelAllNativeTimedWakes(): void {
  const bridge = getAndroidShell();
  if (!bridge?.cancelAllTimedWakes) return;
  try {
    bridge.cancelAllTimedWakes();
  } catch {
    // 同上
  }
}

/** 当前还挂在系统闹钟里的预约 id 集合，供对账用（浏览器里返回空数组）。 */
export function listNativeTimedWakeIds(): string[] {
  const bridge = getAndroidShell();
  if (!bridge?.listTimedWakes) return [];
  try {
    const raw = bridge.listTimedWakes();
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => (item && typeof item === "object" ? String((item as { id?: unknown }).id ?? "") : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 是否已获得「精确闹钟」权限。浏览器 / 老壳 / 低版本安卓都返回 true（那条路本来就不需要）。 */
export function hasExactAlarmPermission(): boolean {
  const bridge = getAndroidShell();
  if (!bridge?.hasExactAlarmPermission) return true;
  try {
    return bridge.hasExactAlarmPermission() === true;
  } catch {
    return true;
  }
}

/** 跳「闹钟和提醒」授权页。返回 false 表示拉不起来（浏览器里永远 false）。 */
export function openExactAlarmSettings(): boolean {
  const bridge = getAndroidShell();
  if (!bridge?.openExactAlarmSettings) return false;
  try {
    return bridge.openExactAlarmSettings() === true;
  } catch {
    return false;
  }
}
