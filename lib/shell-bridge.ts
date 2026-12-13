// lib/shell-bridge.ts
// 安卓壳（android-shell，FloatShell）的原生桥封装。
//
// 为什么需要它：WebView 不支持 blob: 下载。页面里 `URL.createObjectURL(blob)` +
// `a[download]` 在手机 Chrome 上能存文件，在壳里存不了——壳的 DownloadListener
// 收到 blob: 时只能忽略（DownloadManager 不接受 blob，页面里的 a[download] 同样
// 没有落点）。于是「设置 → 数据管理 → 导出备份」在壳里会走到「正在导出…」
// 然后什么文件都没有。原生侧为此开了分段写入接口（ShellDownloads.kt），
// 这里负责把 Blob 切片、转 base64、逐段送过去。
//
// 设计约束：
//   - 全部方法都是「可选」的。老版本 APK 上没有这些方法，调用方必须能降级回
//     原来的浏览器下载路径，不能因为桥方法缺失就崩掉。
//   - 传输一律用字符串（JavascriptInterface 对二进制数组支持很差，Uint8Array
//     会被转成对象字面量）。base64 是这里唯一可靠的方式，代价是体积 +33%，
//     所以按 512KB 一片切开，避免一次性把几十 MB 的字符串塞过桥。

/** 原生桥暴露到 window.AndroidShell 上的方法（以壳里的 @JavascriptInterface 为准）。 */
export type AndroidShellBridge = {
  getVersion?: () => string;
  openAppSettings?: () => void;
  requestIgnoreBatteryOptimization?: () => void;

  beginSave?: (filename: string, mimeType: string, subdir: string) => string;
  appendChunk?: (token: string, base64: string) => boolean;
  finishSave?: (token: string) => string;
  abortSave?: (token: string) => void;
  getLastError?: () => string;
  getDownloadSubdir?: () => string;
  setDownloadSubdir?: (subdir: string) => string;
  describeDownloadDir?: () => string;

  /** 1.2.0+：通知权限状态与跳转（推送救不回来的主要原因是「以为权限开了」） */
  hasNotificationPermission?: () => boolean;
  openNotificationSettings?: () => void;
  /** 本地通知：不依赖 Supabase，App 在后台时由页面触发 */
  showLocalNotification?: (title: string, body: string, sessionId: string) => boolean;

  /** 1.2.0+：覆盖更新。checkForUpdate 返回 JSON 字符串 */
  checkForUpdate?: () => string;
  canInstallApk?: () => boolean;
  openInstallPermission?: () => boolean;
  downloadAndInstallUpdate?: () => string;
  clearUpdateCache?: () => void;

  /** 1.2.0+：应用使用时长（PACKAGE_USAGE_STATS 特殊权限） */
  hasUsageAccess?: () => boolean;
  openUsageAccessSettings?: () => boolean;
  queryAppUsage?: (days: number) => string;

  /** 1.3.0+：系统闹钟（SET_ALARM 普通权限，只能新建） */
  setAlarm?: (hour: number, minute: number, label: string) => string;
  setRepeatingAlarm?: (hour: number, minute: number, label: string, daysCsv: string) => string;
  nextAlarmAt?: () => number;

  /**
   * 1.4.0+：角色定时唤醒（应用自己的闹钟，不依赖推送云）。
   * 和上面几个不是一回事——那是在系统时钟里新建闹钟，这里是本应用的定时任务。
   */
  scheduleTimedWake?: (id: string, fireAt: number, title: string, body: string, sessionId: string) => string;
  cancelTimedWake?: (id: string) => void;
  cancelAllTimedWakes?: () => void;
  listTimedWakes?: () => string;
  hasExactAlarmPermission?: () => boolean;
  openExactAlarmSettings?: () => boolean;

  /** 1.4.0+：网络状态只读快照（不需要额外权限，见 NetworkStatus.kt） */
  queryNetworkStatus?: () => string;

  /**
   * 1.4.0+：城市级定位（见 CoarseLocation.kt）。
   * manifest 只声明了 ACCESS_COARSE_LOCATION，系统不会给精确位置；
   * queryLocationCity 返回的坐标是城市中心，不是用户所在坐标。
   */
  hasLocationPermission?: () => boolean;
  requestLocationPermission?: () => boolean;
  queryLocationCity?: () => string;

  /** 1.3.0+：真实日历（只碰 floatOS 专用日历） */
  hasCalendarReadPermission?: () => boolean;
  hasCalendarWritePermission?: () => boolean;
  requestCalendarPermission?: () => boolean;
  probeCalendar?: () => string;
  insertCalendarEvent?: (payloadJson: string) => string;
  queryCalendarEvents?: (days: number) => string;
};

declare global {
  interface Window {
    AndroidShell?: AndroidShellBridge;
  }
}

/** 拿到壳桥；不在壳里（或老版本壳）时返回 null。 */
export function getAndroidShell(): AndroidShellBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as Window).AndroidShell;
  if (!bridge || typeof bridge !== "object") return null;
  return bridge;
}

/** 是否具备「把 Blob 存成文件」的能力（老版本壳只有 getVersion，没有 beginSave）。 */
export function isAndroidShell(): boolean {
  const bridge = getAndroidShell();
  return Boolean(bridge?.beginSave && bridge.appendChunk && bridge.finishSave);
}

/** 单片刻度：512KB 原始数据 ≈ 683KB base64 字符串，过桥不会触发大对象告警。 */
const CHUNK_BYTES = 512 * 1024;

function readSliceAsBase64(slice: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取文件分片失败"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      // dataURL 形如 data:application/zip;base64,XXXX，桥那边只要逗号后的部分
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.readAsDataURL(slice);
  });
}

function bridgeError(bridge: AndroidShellBridge, fallback: string): string {
  try {
    const detail = bridge.getLastError?.() ?? "";
    return detail || fallback;
  } catch {
    return fallback;
  }
}

/**
 * 把 Blob 存成文件，返回给用户看的落点（如 `Download/float/ai-phone-backup-xxx.zip`）。
 * 失败抛错，错误信息尽量是原生侧的原话（「无法创建目录…」这类）。
 */
export async function saveBlobViaShell(
  blob: Blob,
  filename: string,
  onProgress?: (percent: number) => void,
): Promise<string> {
  const bridge = getAndroidShell();
  if (!bridge?.beginSave || !bridge.appendChunk || !bridge.finishSave) {
    throw new Error("当前环境不支持保存文件");
  }

  const subdir = getShellDownloadSubdir();
  const token = bridge.beginSave(filename, blob.type || "application/octet-stream", subdir);
  if (!token) throw new Error(bridgeError(bridge, "无法创建下载文件"));

  try {
    const total = blob.size;
    for (let offset = 0; offset < total; offset += CHUNK_BYTES) {
      const slice = blob.slice(offset, Math.min(total, offset + CHUNK_BYTES));
      const base64 = await readSliceAsBase64(slice);
      if (!bridge.appendChunk(token, base64)) {
        throw new Error(bridgeError(bridge, "写入文件失败，可能是存储空间不足"));
      }
      // 留 1% 给最后的 finish：写到 100% 却还没生成文件，用户会以为卡住了
      onProgress?.(Math.min(99, Math.round(((offset + slice.size) / total) * 100)));
    }

    const path = bridge.finishSave(token);
    if (!path) throw new Error(bridgeError(bridge, "保存文件失败"));
    onProgress?.(100);
    return path;
  } catch (error) {
    // 中途失败要把原生侧的半成品删掉，否则「下载」目录里会留一个残缺压缩包，
    // 用户拿去导入只会得到「备份文件格式不受支持」。
    try {
      bridge.abortSave?.(token);
    } catch { /* 清理失败不掩盖原始错误 */ }
    throw error;
  }
}

/** 当前下载子目录（相对系统「下载」目录）；不在壳里返回空串。 */
export function getShellDownloadSubdir(): string {
  const bridge = getAndroidShell();
  if (!bridge?.getDownloadSubdir) return "";
  try {
    return bridge.getDownloadSubdir() || "";
  } catch {
    return "";
  }
}

/** 设置下载子目录，返回清洗后真正生效的值（原生侧会去掉非法字符）。 */
export function setShellDownloadSubdir(value: string): string {
  const bridge = getAndroidShell();
  if (!bridge?.setDownloadSubdir) return getShellDownloadSubdir();
  try {
    return bridge.setDownloadSubdir(value) || getShellDownloadSubdir();
  } catch {
    return getShellDownloadSubdir();
  }
}

/** 给界面显示的实际落点，如「Download/float」。 */
export function describeShellDownloadDir(): string {
  const bridge = getAndroidShell();
  if (!bridge?.describeDownloadDir) return "";
  try {
    return bridge.describeDownloadDir() || "";
  } catch {
    return "";
  }
}

/* ── 本地通知 ─────────────────────────────────────────────────────────
 * WebView 里没有可用的通知能力：`new Notification()` 在 Android WebView 上抛
 * Illegal constructor，也没有可用的 Service Worker 推送。所以「App 在后台时收到
 * 角色消息」这件事必须交给原生：
 *   页面检测到新消息 → 经 AndroidShell.showLocalNotification 弹系统通知
 *   → 用户点击 → 回到 App → 原生命令页面切到对应会话。
 *
 * 注意边界：这条链路只在**页面还活着**时有效。App 进程被系统杀掉后，没有进程去
 * 生成消息，也就不会有通知——那不是这里能解决的（需要服务端定时任务）。
 */

/** 点通知时原生会派发的事件名（见 MainActivity.injectOpenSession） */
export const SHELL_OPEN_SESSION_EVENT = "shell-open-session";

/** 通知要跳转的目标会话；原生冷启动时写在 window 上，热启动时走事件。 */
export type ShellOpenSessionDetail = { sessionId: string };

declare global {
  interface Window {
    /** 点通知进入时，原生注入的待打开会话 id */
    __shellOpenSessionId?: string;
  }
}

/** 是否支持本地通知（老壳没有这个方法）。 */
export function canUseShellNotification(): boolean {
  return Boolean(getAndroidShell()?.showLocalNotification);
}

/**
 * 弹一条本地通知。sessionId 传会话 id，用户点通知就会回到那个聊天室。
 * 返回 false 表示当前环境不支持（浏览器里永远 false，浏览器有自己的通知通道）。
 */
export function showShellNotification(title: string, body: string, sessionId: string): boolean {
  const bridge = getAndroidShell();
  if (!bridge?.showLocalNotification) return false;
  try {
    return bridge.showLocalNotification(title, body, sessionId) === true;
  } catch {
    return false;
  }
}

/**
 * 取出原生注入的待打开会话并清掉。
 *
 * 冷启动时要靠这个：用户点通知 → App 起来 → 页面才开始加载，原生派发的
 * `shell-open-session` 事件早于任何组件挂载，会被丢掉。所以原生同时把 id 写在
 * `window.__shellOpenSessionId` 上，由消费方在挂载时主动来取。
 */
export function consumePendingOpenSession(): string | null {
  if (typeof window === "undefined") return null;
  const sessionId = window.__shellOpenSessionId;
  if (!sessionId) return null;
  delete window.__shellOpenSessionId;
  return sessionId;
}

/** 订阅「点通知要打开某会话」。返回取消函数。 */
export function subscribeShellOpenSession(handler: (sessionId: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const sessionId = (event as CustomEvent<ShellOpenSessionDetail>).detail?.sessionId;
    if (typeof sessionId === "string" && sessionId) handler(sessionId);
  };
  window.addEventListener(SHELL_OPEN_SESSION_EVENT, listener);
  return () => window.removeEventListener(SHELL_OPEN_SESSION_EVENT, listener);
}
