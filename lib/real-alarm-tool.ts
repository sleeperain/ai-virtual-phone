// lib/real-alarm-tool.ts
// 「设置手机闹钟」——角色工具的数据层。
//
// 数据来自安卓壳（android-shell 的 AlarmScheduler.kt）。浏览器侧没有任何闹钟接口。
//
// 能力边界（很重要，别让角色误以为能改闹钟）：
//   Android 只允许**新建**闹钟（AlarmClock.ACTION_SET_ALARM）。读取、修改、删除
//   已有闹钟的接口都不开放，ACTION_DISMISS_ALARM 只能关掉正在响的那一个。
//   所以「把 7 点的闹钟改成 8 点」做不到，只能「再给你加一个」。
//
// 权限：SET_ALARM 是普通权限，安装时自动授予，这里不需要任何授权流程。

import { getAndroidShell } from "./shell-bridge";

export type AlarmSetResult = {
  ok: boolean;
  hour?: number;
  minute?: number;
  label?: string;
  /**
   * true 表示「今天这个点已经过了，已顺延到明天」。
   * 调用方必须把这件事说出去，否则角色会说「6 点叫你」而实际是明早 6 点。
   */
  dayRolled?: boolean;
  repeatDays?: string;
  skipUiRequested?: boolean;
  error?: string;
};

/** 壳里是否具备这个能力（老版本 APK 没有 setAlarm）。 */
export function isRealAlarmAvailable(): boolean {
  const bridge = getAndroidShell();
  return typeof bridge?.setAlarm === "function";
}

/**
 * 设置一个单次闹钟。
 * @param hour 0-23（设备本地时间，不是 UTC）
 * @param minute 0-59
 * @param label 闹钟标签，会显示在系统时钟 App 里（可空）
 */
export function setRealAlarm(hour: number, minute: number, label = ""): AlarmSetResult {
  const bridge = getAndroidShell();
  if (typeof bridge?.setAlarm !== "function") {
    return { ok: false, error: "当前环境不支持设置系统闹钟（需要 floatOS 安卓客户端）" };
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return { ok: false, error: "小时需要在 0-23 之间" };
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { ok: false, error: "分钟需要在 0-59 之间" };
  }
  try {
    const raw = bridge.setAlarm(hour, minute, label);
    return JSON.parse(raw) as AlarmSetResult;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "设置闹钟失败" };
  }
}

/**
 * 设置带重复日的闹钟。部分 ROM（含 ColorOS）会忽略重复日，
 * 所以调用方应把「可能不生效」提示给用户，而不是当成必定成功。
 * @param days 1=周一 … 7=周日
 */
export function setRealRepeatingAlarm(hour: number, minute: number, label: string, days: number[]): AlarmSetResult {
  const bridge = getAndroidShell();
  if (typeof bridge?.setRepeatingAlarm !== "function") {
    return { ok: false, error: "当前客户端版本不支持重复闹钟" };
  }
  const csv = days.filter(day => Number.isInteger(day) && day >= 1 && day <= 7).join(",");
  if (!csv) return { ok: false, error: "重复日需要在 1-7 之间" };
  try {
    const raw = bridge.setRepeatingAlarm(hour, minute, label, csv);
    return JSON.parse(raw) as AlarmSetResult;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "设置闹钟失败" };
  }
}

/** 最近一个已设闹钟的触发时间（毫秒）；读不到返回 -1。仅供展示。 */
export function nextAlarmTime(): number {
  const bridge = getAndroidShell();
  if (typeof bridge?.nextAlarmAt !== "function") return -1;
  try {
    return bridge.nextAlarmAt();
  } catch {
    return -1;
  }
}

/** 给模型看的时间描述，如「明天 07:30」。 */
export function formatAlarmTime(hour: number, minute: number, dayRolled: boolean): string {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return `${dayRolled ? "明天" : "今天"} ${hh}:${mm}`;
}
