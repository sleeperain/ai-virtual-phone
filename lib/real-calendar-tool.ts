// lib/real-calendar-tool.ts
// 「读写真实手机日程」——角色工具的数据层。
//
// 数据来自安卓壳（android-shell 的 CalendarBridge.kt），浏览器侧拿不到任何系统日历：
// 浏览器没有 CalendarContract，这是硬边界。所以本工具只在 APK 里可用。
//
// 隔离原则（原生侧强制，这里也照说一遍，免得以后有人放宽）：
//   写入只针对原生自动创建的「小手机」专用日历（ACCOUNT_TYPE_LOCAL、不参与云同步），
//   calendarId 不接受网页传值。读取同样只读那个日历 —— 系统日历里可能有公司会议、
//   家庭共享日程，角色不该看到。
//
// 权限：READ_CALENDAR / WRITE_CALENDAR 是运行时权限，但 WebView 里没有对应的
// requestPermissions 通路，必须由壳侧发起申请，所以这里走 requestCalendarPermission()。

import { getAndroidShell } from "./shell-bridge";

/** 原生 probeCalendar() 的返回结构 */
export type CalendarProbe = {
  ok: boolean;
  hasRead: boolean;
  hasWrite: boolean;
  canWrite: boolean;
  canCreateLocal: boolean;
  ownCalendarId: number;
  calendars: Array<{
    id: number;
    displayName: string;
    accountName: string;
    accountType: string;
    accessLevel: number;
    canWrite: boolean;
    visible: boolean;
    isFloatOs: boolean;
  }>;
  error?: string;
};

export type RealCalendarEvent = {
  id: number;
  title: string;
  beginMs: number;
  endMs: number;
  allDay: boolean;
  location: string;
};

export type CalendarQueryResult = {
  ok: boolean;
  days: number;
  from?: number;
  to?: number;
  events: RealCalendarEvent[];
  note?: string;
  error?: string;
};

export type CalendarInsertResult = {
  ok: boolean;
  eventId?: number;
  calendarId?: number;
  title?: string;
  beginMs?: number;
  endMs?: number;
  allDay?: boolean;
  error?: string;
};

export const CALENDAR_MAX_QUERY_DAYS = 31;

/** 壳里是否具备这个能力（老版本 APK 没有这些方法）。 */
export function isRealCalendarAvailable(): boolean {
  const bridge = getAndroidShell();
  return typeof bridge?.probeCalendar === "function";
}

export function hasCalendarReadPermission(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.hasCalendarReadPermission !== "function") return false;
  try {
    return bridge.hasCalendarReadPermission() === true;
  } catch {
    return false;
  }
}

export function hasCalendarWritePermission(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.hasCalendarWritePermission !== "function") return false;
  try {
    return bridge.hasCalendarWritePermission() === true;
  } catch {
    return false;
  }
}

/**
 * 发起日历权限申请。返回的值只代表「调用前是否已授权」——
 * 系统弹窗是异步的，调用方应在回到前台后再用 has*Permission() 查一次。
 */
export function requestCalendarPermission(): boolean {
  const bridge = getAndroidShell();
  if (typeof bridge?.requestCalendarPermission !== "function") return false;
  try {
    return bridge.requestCalendarPermission() === true;
  } catch {
    return false;
  }
}

/** 探测能力：能不能读、能不能写、能不能建专用日历。 */
export function probeCalendar(): CalendarProbe {
  const empty: CalendarProbe = {
    ok: false,
    hasRead: false,
    hasWrite: false,
    canWrite: false,
    canCreateLocal: false,
    ownCalendarId: -1,
    calendars: [],
    error: "当前环境不支持读写真实日历（需要 floatOS 安卓客户端）",
  };
  const bridge = getAndroidShell();
  if (typeof bridge?.probeCalendar !== "function") return empty;
  let raw: string;
  try {
    raw = bridge.probeCalendar();
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : "探测失败" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CalendarProbe>;
    return {
      ok: parsed.ok === true,
      hasRead: parsed.hasRead === true,
      hasWrite: parsed.hasWrite === true,
      canWrite: parsed.canWrite === true,
      canCreateLocal: parsed.canCreateLocal === true,
      ownCalendarId: typeof parsed.ownCalendarId === "number" ? parsed.ownCalendarId : -1,
      calendars: Array.isArray(parsed.calendars) ? parsed.calendars : [],
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch {
    return { ...empty, error: "探测结果无法解析" };
  }
}

/**
 * 查未来 days 天的日程（只读专用日历）。
 * 读不到权限时返回 ok:false 且带明确 error——不要返回空数组冒充「今天没日程」，
 * 那会让角色以为用户今天很闲。
 */
export function queryRealCalendar(days: number): CalendarQueryResult {
  const span = Number.isFinite(days) ? Math.min(CALENDAR_MAX_QUERY_DAYS, Math.max(1, Math.round(days))) : 1;
  const bridge = getAndroidShell();
  if (typeof bridge?.queryCalendarEvents !== "function") {
    return { ok: false, days: span, events: [], error: "当前环境不支持读取真实日历（需要 floatOS 安卓客户端）" };
  }
  let raw: string;
  try {
    raw = bridge.queryCalendarEvents(span);
  } catch (error) {
    return { ok: false, days: span, events: [], error: error instanceof Error ? error.message : "读取失败" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CalendarQueryResult>;
    return {
      ok: parsed.ok === true,
      days: typeof parsed.days === "number" ? parsed.days : span,
      from: parsed.from,
      to: parsed.to,
      events: Array.isArray(parsed.events) ? parsed.events : [],
      note: typeof parsed.note === "string" ? parsed.note : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch {
    return { ok: false, days: span, events: [], error: "读取结果无法解析" };
  }
}

export type CalendarInsertInput = {
  title: string;
  beginMs: number;
  endMs: number;
  allDay?: boolean;
  location?: string;
  description?: string;
};

/** 写一条日程到专用日历。 */
export function insertRealCalendarEvent(input: CalendarInsertInput): CalendarInsertResult {
  const bridge = getAndroidShell();
  if (typeof bridge?.insertCalendarEvent !== "function") {
    return { ok: false, error: "当前环境不支持写入真实日历（需要 floatOS 安卓客户端）" };
  }
  try {
    const raw = bridge.insertCalendarEvent(JSON.stringify(input));
    const parsed = JSON.parse(raw) as Partial<CalendarInsertResult>;
    return { ...parsed, ok: parsed.ok === true } as CalendarInsertResult;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "写入失败" };
  }
}

/* ── 给角色看的格式化 ───────────────────────────────────────── */

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 毫秒 → 本地「MM-DD HH:mm」；全天事件只给日期。 */
export function formatEventTime(beginMs: number, endMs: number, allDay: boolean): string {
  const start = new Date(beginMs);
  const date = `${start.getMonth() + 1}月${start.getDate()}日`;
  if (allDay) return `${date}（全天）`;
  const end = new Date(endMs);
  const endText = end.getDate() === start.getDate() && end.getMonth() === start.getMonth()
    ? `${pad(end.getHours())}:${pad(end.getMinutes())}`
    : `${end.getMonth() + 1}月${end.getDate()}日 ${pad(end.getHours())}:${pad(end.getMinutes())}`;
  return `${date} ${pad(start.getHours())}:${pad(start.getMinutes())}–${endText}`;
}

/** 把查询结果压成给模型看的一段文本（比让它读 JSON 更省 token 也更准）。 */
export function formatCalendarQueryForPrompt(result: CalendarQueryResult): string {
  if (!result.ok) return `读取真实日历失败：${result.error ?? "未知原因"}`;
  if (result.events.length === 0) {
    return result.note || `未来 ${result.days} 天内没有日程。`;
  }
  const lines = [`未来 ${result.days} 天内的日程（共 ${result.events.length} 条）：`];
  for (const event of result.events) {
    const where = event.location ? `，地点：${event.location}` : "";
    lines.push(`- ${formatEventTime(event.beginMs, event.endMs, event.allDay)} ${event.title}${where}`);
  }
  return lines.join("\n");
}
