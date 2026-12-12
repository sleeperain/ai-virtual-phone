// lib/app-usage-tool.ts
// 「查看用户手机使用时长」——角色工具的数据层。
//
// 数据来自安卓壳（android-shell 的 AppUsageReader.kt），网页侧拿不到任何系统数据：
// 浏览器沙箱没有 UsageStats 之类的能力，这是硬边界。所以本工具只在 APK 里可用，
// 浏览器 / iOS 上一律返回「当前环境不支持」。
//
// 权限：PACKAGE_USAGE_STATS 是特殊权限，用户必须在
// 「设置 → 使用情况访问权限」里手动给 floatOS 打开。没开时要给出可操作的引导，
// 而不是返回空列表——空列表会让角色误以为「TA 今天什么都没用」。

import { getAndroidShell } from "./shell-bridge";

/** 原生 queryAppUsage 返回的原始结构 */
type RawUsageResult = {
  ok?: boolean;
  hasAccess?: boolean;
  error?: string;
  from?: string;
  to?: string;
  days?: number;
  totalMs?: number;
  apps?: Array<{ pkg?: string; label?: string; ms?: number }>;
};

export type AppUsageEntry = {
  packageName: string;
  label: string;
  ms: number;
};

export type AppUsageSummary = {
  ok: boolean;
  hasAccess: boolean;
  error?: string;
  from?: string;
  to?: string;
  days: number;
  totalMs: number;
  apps: AppUsageEntry[];
};

export const APP_USAGE_MAX_DAYS = 30;

/** 壳里是否具备这个能力（老版本 APK 没有 queryAppUsage）。 */
export function isAppUsageAvailable(): boolean {
  const bridge = getAndroidShell();
  return typeof bridge?.queryAppUsage === "function";
}

/** 是否已获得「使用情况访问权限」。非壳环境恒为 false。 */
export function hasUsageAccess(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.hasUsageAccess !== "function") return false;
  try {
    return bridge.hasUsageAccess() === true;
  } catch {
    return false;
  }
}

/** 跳系统的「使用情况访问权限」页面。返回是否成功拉起。 */
export function openUsageAccessSettings(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.openUsageAccessSettings !== "function") return false;
  try {
    return bridge.openUsageAccessSettings() === true;
  } catch {
    return false;
  }
}

/** 读取最近 days 天各应用用时。失败时 ok=false 且带 error。 */
export function readAppUsage(days: number): AppUsageSummary {
  const span = Number.isFinite(days) ? Math.min(APP_USAGE_MAX_DAYS, Math.max(1, Math.round(days))) : 1;
  const bridge = getAndroidShell();
  if (typeof bridge?.queryAppUsage !== "function") {
    return { ok: false, hasAccess: false, days: span, totalMs: 0, apps: [], error: "当前环境不支持读取手机使用数据（需要 floatOS 安卓客户端）" };
  }

  let raw: string;
  try {
    raw = bridge.queryAppUsage(span);
  } catch (error) {
    return { ok: false, hasAccess: false, days: span, totalMs: 0, apps: [], error: error instanceof Error ? error.message : "读取失败" };
  }

  let parsed: RawUsageResult;
  try {
    parsed = JSON.parse(raw) as RawUsageResult;
  } catch {
    return { ok: false, hasAccess: false, days: span, totalMs: 0, apps: [], error: "读取结果无法解析" };
  }

  const apps = (parsed.apps ?? [])
    .map(item => ({
      packageName: typeof item.pkg === "string" ? item.pkg : "",
      label: typeof item.label === "string" && item.label ? item.label : (item.pkg ?? ""),
      ms: typeof item.ms === "number" && Number.isFinite(item.ms) ? item.ms : 0,
    }))
    .filter(item => item.packageName && item.ms > 0)
    .sort((a, b) => b.ms - a.ms);

  return {
    ok: parsed.ok === true,
    hasAccess: parsed.hasAccess === true,
    error: typeof parsed.error === "string" ? parsed.error : undefined,
    from: parsed.from,
    to: parsed.to,
    days: typeof parsed.days === "number" ? parsed.days : span,
    totalMs: typeof parsed.totalMs === "number" ? parsed.totalMs : apps.reduce((sum, item) => sum + item.ms, 0),
    apps,
  };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 分钟";
  const totalMinutes = Math.round(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes} 分钟`;
  if (minutes === 0) return `${hours} 小时`;
  return `${hours} 小时 ${minutes} 分钟`;
}

/**
 * 给角色看的结果文本。
 *
 * 特意写成自然语言而不是 JSON：这段文本会进 prompt，模型对
 * 「抖音 2 小时 13 分钟」这种结构比 JSON 数字更能直接引用到回复里。
 * 同时把时间跨度、统计口径写清楚，避免角色把「最近 3 天累计」说成「今天」。
 */
export function formatAppUsageForTool(summary: AppUsageSummary): string {
  if (!summary.ok) {
    if (!summary.hasAccess) {
      return [
        "读取失败：{{user}}还没有给本应用「使用情况访问权限」。",
        "这不是 bug，是 Android 的隐私限制——需要 TA 自己到「设置 → 使用情况访问权限」里手动开启。",
        "请如实告诉 TA 需要去开这个权限，不要猜测或编造任何使用数据。",
      ].join("\n");
    }
    return `读取失败：${summary.error || "未知原因"}。不要编造任何使用数据。`;
  }

  if (summary.apps.length === 0) {
    return `最近 ${summary.days} 天没有可统计的应用使用记录（可能权限刚开启，系统还在收集数据）。不要编造。`;
  }

  const lines: string[] = [];
  lines.push(`统计区间：最近 ${summary.days} 天（${summary.from ?? "?"} ~ ${summary.to ?? "?"}）`);
  lines.push(`所有应用前台用时合计：${formatDuration(summary.totalMs)}`);
  lines.push("");
  lines.push("各应用用时（降序，最多 25 条）：");
  summary.apps.forEach((app, index) => {
    lines.push(`${index + 1}. ${app.label}（${app.packageName}）：${formatDuration(app.ms)}`);
  });
  lines.push("");
  lines.push("说明：这是前台使用时长之和，后台运行不计入；口径是「最近 N 天累计」，不要说成「今天」。");
  return lines.join("\n");
}
