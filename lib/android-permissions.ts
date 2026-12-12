// lib/android-permissions.ts
// 「设置 → Android 权限设置」的能力注册表。
//
// 为什么单独开一个页面：这些条目跨了两个完全不同的维度，用户此前没有任何地方
// 能同时看到它们——
//   ① 系统权限：安卓有没有把这项能力给这个 App；
//   ② 角色可用性：允不允许角色在聊天里调用对应工具。
// 两者是「与」的关系：系统权限没给，角色开关开着也调不通，而失败通常是静默的，
// 用户只会看到角色"说它记了"、实际什么都没发生。把两件事情摆在同一行，
// 才能让人一眼分清"是我没授权"还是"是我没给角色开"。
//
// 全部能力只在安卓壳里存在。浏览器没有 UsageStats / 日历 / 闹钟任何一条通路，
// 这是沙箱的硬边界，不是权限问题。

import { getAndroidShell, isAndroidShell } from "./shell-bridge";
import { hasUsageAccess, isAppUsageAvailable, openUsageAccessSettings } from "./app-usage-tool";
import {
  APP_USAGE_CAPABILITY_ID,
  REAL_ALARM_CAPABILITY_ID,
  REAL_CALENDAR_CAPABILITY_ID,
  loadInternalCapabilities,
  saveInternalCapabilities,
} from "./internal-capability-storage";
import { isRealAlarmAvailable } from "./real-alarm-tool";
import {
  hasCalendarReadPermission,
  hasCalendarWritePermission,
  isRealCalendarAvailable,
  requestCalendarPermission,
} from "./real-calendar-tool";
import type { InternalCapabilityConfig } from "./settings-types";
import { loadChatAppSettings, saveChatAppSettings } from "./chat-storage";

/**
 * 系统权限状态。
 *   granted      已获得
 *   denied       未获得，可以引导用户去开
 *   auto         安装时自动授予，用户不用操作（如 SET_ALARM）
 *   unsupported  当前 APK 版本还没有这条原生实现
 */
export type AndroidPermissionState = "granted" | "denied" | "auto" | "unsupported";

export type AndroidPermissionId = "app_usage" | "calendar" | "alarm" | "notification";

export type AndroidPermissionEntry = {
    id: AndroidPermissionId;
    label: string;
    permission: AndroidPermissionState;
    /** 未授权时点「去设置」调这个；返回 false 表示系统页拉不起来 */
    openSettings?: () => boolean;
    /** 角色是否被允许调用 */
    enabled: boolean;
    /** 系统权限没拿到时，角色开关禁用（避免"看起来开了、实际调不通"） */
    requiresPermission: boolean;
};

export const ANDROID_PERMISSION_LABELS: Record<AndroidPermissionId, string> = {
    app_usage: "读取手机使用时长",
    calendar: "读写真实手机日程",
    alarm: "设置手机闹钟",
    notification: "本地消息通知",
};

/* ── 角色开关：内部能力（与聊天工具箱里那一套是同一份数据） ────────── */

function readInternalCapabilityEnabled(id: string): boolean {
    try {
        const item = loadInternalCapabilities().find(cap => cap.id === id);
        if (!item) return false;
        return item.enabled === true && item.mode !== "off";
    } catch {
        return false;
    }
}

/**
 * 能力 id → 展示名。
 * 注意不能拿 ANDROID_PERMISSION_LABELS 直接查：那边的 key 是权限 id（`alarm`），
 * 这边的 id 是能力 id（`real_alarm`），查不到会把内部 id 当成名字显示出来。
 */
const CAPABILITY_LABELS: Record<string, string> = {
    [APP_USAGE_CAPABILITY_ID]: "查看手机使用时长",
    [REAL_ALARM_CAPABILITY_ID]: "设置手机闹钟",
    [REAL_CALENDAR_CAPABILITY_ID]: "读写真实手机日程",
};

function writeInternalCapabilityEnabled(id: string, enabled: boolean): void {
    try {
        const caps = loadInternalCapabilities();
        const existing = caps.find(cap => cap.id === id);
        if (!existing) {
            // 内置能力表里没有这一条（老版本数据）时补一条，否则开关点了没反应。
            // 正常情况下走不到这里——loadInternalCapabilities 会把缺失的内置项补回来。
            const now = Date.now();
            const created: InternalCapabilityConfig = {
                id,
                name: CAPABILITY_LABELS[id] ?? id,
                description: "",
                enabled,
                mode: enabled ? "confirm" : "off",
                createdAt: now,
                updatedAt: now,
            };
            saveInternalCapabilities([...caps, created]);
            return;
        }
        saveInternalCapabilities(caps.map(cap => {
            if (cap.id !== id) return cap;
            if (!enabled) return { ...cap, enabled: false, mode: "off" as const };
            // 从关到开：mode 还是 off 就落到 confirm（都要用户确认，与工具箱口径一致）
            return { ...cap, enabled: true, mode: cap.mode === "off" ? "confirm" as const : cap.mode };
        }));
    } catch {
        // 写失败不抛：开关状态下次读完会回弹，比把设置页搞崩强
    }
}

/* ── 通知开关：走聊天 App 设置里那个「消息提醒」，与网页版共用 ─────── */

function readNotificationEnabled(): boolean {
    try {
        return loadChatAppSettings().browserNotificationsEnabled === true;
    } catch {
        return false;
    }
}

function writeNotificationEnabled(enabled: boolean): void {
    try {
        saveChatAppSettings({ ...loadChatAppSettings(), browserNotificationsEnabled: enabled });
    } catch {
        // 同上
    }
}

/* ── 各能力的系统权限探测 ─────────────────────────────────────────── */

function readUsagePermission(): AndroidPermissionState {
    if (!isAppUsageAvailable()) return "unsupported";
    return hasUsageAccess() ? "granted" : "denied";
}

/**
 * 日历权限要读写**都**给才算「已授权」——写入需要 WRITE，读取需要 READ，
 * 只给一半时页面显示「已授权」会误导：角色点 add 会直接失败。
 */
function readCalendarPermission(): AndroidPermissionState {
    if (!isRealCalendarAvailable()) return "unsupported";
    const read = hasCalendarReadPermission();
    const write = hasCalendarWritePermission();
    return read && write ? "granted" : "denied";
}

function readNotificationPermission(): AndroidPermissionState {
    const bridge = getAndroidShell();
    if (typeof bridge?.hasNotificationPermission !== "function") return "unsupported";
    try {
        return bridge.hasNotificationPermission() === true ? "granted" : "denied";
    } catch {
        return "denied";
    }
}

/**
 * 读全部条目。每次调用都重新探一遍——用户很可能刚从系统设置回来，
 * 缓存住只会显示过期状态。调用方在 mount / 回前台 / 点完「去设置」后都该重读。
 */
export function readAndroidPermissions(): AndroidPermissionEntry[] {
    if (!isAndroidShell()) return [];

    const bridge = getAndroidShell();

    return [
        {
            id: "app_usage",
            label: ANDROID_PERMISSION_LABELS.app_usage,
            permission: readUsagePermission(),
            openSettings: () => openUsageAccessSettings(),
            enabled: readInternalCapabilityEnabled(APP_USAGE_CAPABILITY_ID),
            requiresPermission: true,
        },
        {
            id: "calendar",
            label: ANDROID_PERMISSION_LABELS.calendar,
            permission: readCalendarPermission(),
            openSettings: () => {
                // 系统权限弹窗是异步的：requestCalendarPermission() 第一次调用必然
                // 还没拿到权限。不能把它的 false 当成「页面拉不起来」，否则用户明明
                // 看到了弹窗，页面却弹一句「系统设置页打不开」。
                requestCalendarPermission();
                return true;
            },
            enabled: readInternalCapabilityEnabled(REAL_CALENDAR_CAPABILITY_ID),
            requiresPermission: true,
        },
        {
            // SET_ALARM 是普通权限，安装时自动授予，用户不用点任何授权。
            // 所以原生能力一旦存在，这条永远是 granted（"auto" 语义）。
            id: "alarm",
            label: ANDROID_PERMISSION_LABELS.alarm,
            permission: isRealAlarmAvailable() ? "auto" : "unsupported",
            enabled: readInternalCapabilityEnabled(REAL_ALARM_CAPABILITY_ID),
            requiresPermission: true,
        },
        {
            id: "notification",
            label: ANDROID_PERMISSION_LABELS.notification,
            permission: readNotificationPermission(),
            openSettings: () => {
                if (typeof bridge?.openNotificationSettings !== "function") return false;
                try {
                    bridge.openNotificationSettings();
                    return true;
                } catch {
                    return false;
                }
            },
            enabled: readNotificationEnabled(),
            requiresPermission: true,
        },
    ];
}

/** 写一条的角色开关。返回是否写入成功（失败时调用方应重读一次回弹）。 */
export function setAndroidPermissionEnabled(id: AndroidPermissionId, enabled: boolean): boolean {
    if (id === "notification") {
        writeNotificationEnabled(enabled);
        return true;
    }
    if (id === "app_usage") {
        writeInternalCapabilityEnabled(APP_USAGE_CAPABILITY_ID, enabled);
        return true;
    }
    if (id === "alarm") {
        writeInternalCapabilityEnabled(REAL_ALARM_CAPABILITY_ID, enabled);
        return true;
    }
    if (id === "calendar") {
        writeInternalCapabilityEnabled(REAL_CALENDAR_CAPABILITY_ID, enabled);
        return true;
    }
    return false;
}
