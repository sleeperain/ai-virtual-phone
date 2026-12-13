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
  NETWORK_STATUS_CAPABILITY_ID,
  REAL_ALARM_CAPABILITY_ID,
  REAL_CALENDAR_CAPABILITY_ID,
  TIMED_WAKE_CAPABILITY_ID,
  USER_LOCATION_CAPABILITY_ID,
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
import {
  canUseNativeTimedWake,
  hasExactAlarmPermission,
  openExactAlarmSettings,
} from "./timed-wake-alarm";
import { canUseNativeNetworkStatus } from "./network-status-tool";
import { hasLocationPermission, isLocationAvailable, requestLocationPermission } from "./location-tool";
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

export type AndroidPermissionId = "app_usage" | "calendar" | "alarm" | "notification" | "timed_wake" | "network_status" | "location";

/**
 * 分组：页面上每组上方有一行灰色小字分组名。
 *
 * 分组依据是「用户会去哪找这个东西」，不是技术上的权限类型——
 * 同样是闹钟相关，「设置手机闹钟」和「角色定时唤醒」放一起，
 * 因为用户想到的是"闹钟"，不会去想前者用 SET_ALARM、后者用 AlarmManager。
 */
export type AndroidPermissionGroup = "system" | "notification" | "calendar" | "alarm" | "location";

export const ANDROID_PERMISSION_GROUP_LABELS: Record<AndroidPermissionGroup, string> = {
    system: "系统权限",
    notification: "通知",
    calendar: "日历",
    alarm: "闹钟",
    location: "定位",
};

/** 页面上的分组顺序。getAndroidPermissionGroups() 按这个顺序输出。 */
export const ANDROID_PERMISSION_GROUP_ORDER: AndroidPermissionGroup[] = [
    "system",
    "notification",
    "calendar",
    "alarm",
    "location",
];

export type AndroidPermissionEntry = {
    id: AndroidPermissionId;
    /** 所属分组，决定这一行出现在哪一段下面 */
    group: AndroidPermissionGroup;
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
    timed_wake: "角色定时唤醒",
    network_status: "查看网络状态",
    location: "知道你在哪个城市",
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
    [TIMED_WAKE_CAPABILITY_ID]: "角色定时唤醒",
    [NETWORK_STATUS_CAPABILITY_ID]: "查看网络状态",
    [USER_LOCATION_CAPABILITY_ID]: "知道你在哪个城市",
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
 * 角色定时唤醒的「精确闹钟」权限。
 *
 * 这条和前三条性质不同：拿不到也**能用**，只是可能不准时。
 * 没有精确闹钟权限时代码会退到 setAndAllowWhileIdle——在 Doze 下系统会把
 * 唤醒攒到附近几个窗口一起放行，提醒可能晚几分钟到十几分钟。
 * 所以页面上的开关不按这条禁用（见下面 requiresPermission: false）。
 */
function readTimedWakePermission(): AndroidPermissionState {
    if (!canUseNativeTimedWake()) return "unsupported";
    return hasExactAlarmPermission() ? "granted" : "denied";
}

/**
 * 网络状态：**不需要任何权限**。
 *
 * 只要壳里有这个原生方法就算可用（ACCESS_NETWORK_STATE 是安装即授予的普通权限，
 * 用户没有任何要点的东西）。所以这里只区分「当前壳版本支持 / 不支持」，
 * 不存在 denied——这正是用户勾选「统一写在权限设置页」时最该讲清的一点：
 * 它不是一条需要授权的权限。
 */
function readNetworkStatusPermission(): AndroidPermissionState {
    return canUseNativeNetworkStatus() ? "auto" : "unsupported";
}

/**
 * 城市级定位。
 *
 * 注意这里显示的是**用户看到的那个权限**：manifest 只声明了
 * ACCESS_COARSE_LOCATION，系统给的也是"大致位置"，不会出现精确位置的选项。
 * 所以状态文案按普通运行时权限处理（已授权 / 未获得），不需要额外解释精度。
 */
function readLocationPermission(): AndroidPermissionState {
    if (!isLocationAvailable()) return "unsupported";
    return hasLocationPermission() ? "granted" : "denied";
}

/**
 * 读全部条目。每次调用都重新探一遍——用户很可能刚从系统设置回来，
 * 缓存住只会显示过期状态。调用方在 mount / 回前台 / 点完「去设置」后都该重读。
 */
export function readAndroidPermissions(): AndroidPermissionEntry[] {
    if (!isAndroidShell()) return [];

    const bridge = getAndroidShell();

    // 顺序按页面上的分组顺序写，不依赖调用方再排一遍：
    // system → notification → calendar → alarm → location。
    // 组内顺序＝用户理解的先后：常用的、和"我能用什么"直接相关的放前面。
    return [
        {
            id: "app_usage",
            group: "system",
            label: ANDROID_PERMISSION_LABELS.app_usage,
            permission: readUsagePermission(),
            openSettings: () => openUsageAccessSettings(),
            enabled: readInternalCapabilityEnabled(APP_USAGE_CAPABILITY_ID),
            requiresPermission: true,
        },
        {
            id: "network_status",
            group: "system",
            label: ANDROID_PERMISSION_LABELS.network_status,
            permission: readNetworkStatusPermission(),
            // 没有需要用户去开的东西：不需要任何权限，也就没有「去设置」入口
            enabled: readInternalCapabilityEnabled(NETWORK_STATUS_CAPABILITY_ID),
            requiresPermission: false,
        },
        {
            id: "notification",
            group: "notification",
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
        {
            id: "calendar",
            group: "calendar",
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
            group: "alarm",
            label: ANDROID_PERMISSION_LABELS.alarm,
            permission: isRealAlarmAvailable() ? "auto" : "unsupported",
            enabled: readInternalCapabilityEnabled(REAL_ALARM_CAPABILITY_ID),
            requiresPermission: true,
        },
        {
            id: "timed_wake",
            group: "alarm",
            label: ANDROID_PERMISSION_LABELS.timed_wake,
            permission: readTimedWakePermission(),
            openSettings: () => {
                // 没有精确闹钟权限也照样能约（会退到不精确的闹钟），
                // 所以这条开关不由权限决定，只把状态摆出来 + 给一个授权入口。
                if (openExactAlarmSettings()) return true;
                // 个别 ROM（含部分 ColorOS 版本）没有这个页面，退到应用详情页
                if (typeof bridge?.openAppSettings !== "function") return false;
                try {
                    bridge.openAppSettings();
                    return true;
                } catch {
                    return false;
                }
            },
            enabled: readInternalCapabilityEnabled(TIMED_WAKE_CAPABILITY_ID),
            // 关键：这条**不**按权限禁用开关。拿不到精确闹钟只是「可能晚几分钟」，
            // 而不是「完全不能用」——按别的条目那样禁用会让用户以为功能坏了。
            requiresPermission: false,
        },
        {
            id: "location",
            group: "location",
            label: ANDROID_PERMISSION_LABELS.location,
            permission: readLocationPermission(),
            openSettings: () => {
                // 和日历一样：系统弹窗是异步的，第一次调用时必然还没拿到权限，
                // 不能把它的 false 当成「页面拉不起来」。
                requestLocationPermission();
                return true;
            },
            enabled: readInternalCapabilityEnabled(USER_LOCATION_CAPABILITY_ID),
            requiresPermission: true,
        },
    ];
}

/**
 * 按分组切好，给页面直接渲染用。
 *
 * 空组不返回——将来某条被删掉时，页面上不会留下一个只有标题的空段落。
 * 组内保持 readAndroidPermissions 给的顺序。
 */
export function getAndroidPermissionGroups(): Array<{
    group: AndroidPermissionGroup;
    label: string;
    entries: AndroidPermissionEntry[];
}> {
    const entries = readAndroidPermissions();
    const result: Array<{ group: AndroidPermissionGroup; label: string; entries: AndroidPermissionEntry[] }> = [];
    for (const group of ANDROID_PERMISSION_GROUP_ORDER) {
        const items = entries.filter(entry => entry.group === group);
        if (items.length === 0) continue;
        result.push({ group, label: ANDROID_PERMISSION_GROUP_LABELS[group], entries: items });
    }
    return result;
}

/* ── 保活入口（只在安卓壳里显示） ────────────────────────────────────
 * 和上面那些「系统权限」并列摆在同一页，但性质是"引导用户去别处点两下"，
 * 不涉及角色能不能调用的开关，所以单独走一个列表。
 * 国产 ROM（ColorOS / MIUI 等）杀掉后台的原因十次有八次在这两条上：
 *   ① 电池优化被系统默认打开 → 后台进程被冻结，闹钟和推送一起哑掉；
 *   ② 「自启动」被关 → 重启手机后 BootReceiver 根本不会被调用。
 * 两个系统页都没有稳定的跨 ROM Intent，只能开应用详情页让用户自己找。 */

export type AndroidKeepAliveAction = {
    id: "battery" | "app_settings";
    label: string;
    desc: string;
    run: () => boolean;
};

export function readAndroidKeepAliveActions(): AndroidKeepAliveAction[] {
    if (!isAndroidShell()) return [];
    const bridge = getAndroidShell();
    return [
        {
            id: "battery",
            label: "关闭电池优化",
            desc: "不关的话后台进程会被冻结，定时唤醒和消息推送都会哑掉",
            run: () => {
                if (typeof bridge?.requestIgnoreBatteryOptimization !== "function") return false;
                try {
                    bridge.requestIgnoreBatteryOptimization();
                    return true;
                } catch {
                    return false;
                }
            },
        },
        {
            id: "app_settings",
            label: "应用设置（自启动 / 允许后台活动）",
            desc: "国产系统需手动打开「自启动」，否则重启手机后定时唤醒会失效",
            run: () => {
                if (typeof bridge?.openAppSettings !== "function") return false;
                try {
                    bridge.openAppSettings();
                    return true;
                } catch {
                    return false;
                }
            },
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
    if (id === "timed_wake") {
        writeInternalCapabilityEnabled(TIMED_WAKE_CAPABILITY_ID, enabled);
        return true;
    }
    if (id === "network_status") {
        writeInternalCapabilityEnabled(NETWORK_STATUS_CAPABILITY_ID, enabled);
        return true;
    }
    if (id === "location") {
        writeInternalCapabilityEnabled(USER_LOCATION_CAPABILITY_ID, enabled);
        return true;
    }
    return false;
}
