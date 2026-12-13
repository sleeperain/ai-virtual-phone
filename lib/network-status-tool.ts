// lib/network-status-tool.ts
// 「查看网络状态」——角色工具的数据层。
//
// 两条数据来源合并：
//   ① 网页侧的 Network Information API（navigator.connection）——浏览器里也有，
//      给的是 effectiveType / downlink / rtt 这类估算值；
//   ② 安卓壳的 ConnectivityManager（NetworkStatus.kt）——只在 APK 里可用，
//      能给壳独有的两项：validated（是不是真的连得上外网）、metered（是不是在花流量）。
//
// 全部**不需要任何权限**。这是它和「使用时长 / 日历」那些工具最大的区别：
// 没有授权弹窗，装好就能用，所以默认可以开。
//
// 刻意没有实现的两项（代价远大于收益，也涉及隐私）：
//   · 信号强度 dBm / 小区信息：Android 12+ 要定位权限；
//   · WiFi 名称 SSID：Android 8.1 起要定位权限 + 系统定位开关。

import { getAndroidShell, isAndroidShell } from "./shell-bridge";

export type NetworkTransport = "wifi" | "cellular" | "ethernet" | "vpn" | "none" | "unknown";

export type NetworkSnapshot = {
  /** 是否有可用网络（网页侧 onLine 与壳侧 transport 的综合判断） */
  online: boolean;
  transport: NetworkTransport;
  /** 系统实测可以访问公网。连上 WiFi 但门户未认证时为 false。 */
  validated: boolean;
  /** 是否计费网络（在花流量）。浏览器里无从得知，恒为 null。 */
  metered: boolean | null;
  /** 估算下行带宽（Mbps），拿不到为 null */
  downlinkMbps: number | null;
  /** 估算往返延迟（ms），拿不到为 null */
  rttMs: number | null;
  /** 网络档位：slow-2g / 2g / 3g / 4g */
  effectiveType: string | null;
  /** 省流量模式是否打开 */
  saveData: boolean;
  /** 系统省电模式（会让后台任务受限）。浏览器里无从得知，恒为 null。 */
  powerSave: boolean | null;
  /** 数据来自哪一侧 */
  source: "shell" | "browser";
};

type RawShellNetwork = {
  ok?: boolean;
  transport?: string;
  validated?: boolean;
  metered?: boolean;
  downKbps?: number;
  upKbps?: number;
  powerSave?: boolean;
  error?: string;
};

type NavigatorConnection = {
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
  saveData?: boolean;
  type?: string;
};

function readNavigatorConnection(): NavigatorConnection | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & {
    connection?: NavigatorConnection;
    mozConnection?: NavigatorConnection;
    webkitConnection?: NavigatorConnection;
  };
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
}

function normalizeTransport(raw: string | undefined): NetworkTransport {
  switch ((raw || "").toLowerCase()) {
    case "wifi": return "wifi";
    case "cellular": return "cellular";
    case "ethernet": return "ethernet";
    case "vpn": return "vpn";
    case "none": return "none";
    // 浏览器给的是 "bluetooth" / "wimax" / "other" 之类，一律归到 unknown，
    // 不要瞎猜成 wifi——角色据此说的话会被用户当场戳破。
    default: return "unknown";
  }
}

/** 壳是否支持读取网络状态（老版本 APK 没有 queryNetworkStatus）。 */
export function canUseNativeNetworkStatus(): boolean {
  const bridge = getAndroidShell();
  return typeof bridge?.queryNetworkStatus === "function";
}

/**
 * 读当前网络状态。
 *
 * 永远返回一个对象，不抛错——网络状态本身是「随时可能变」的信息，
 * 拿不到就标成 null，让角色说「我不确定」比让它拿到一个错的值好。
 */
export function readNetworkStatus(): NetworkSnapshot {
  const conn = readNavigatorConnection();
  const browserOnline = typeof navigator === "undefined" ? true : navigator.onLine !== false;

  const base: NetworkSnapshot = {
    online: browserOnline,
    transport: normalizeTransport(conn?.type),
    validated: browserOnline,
    metered: null,
    downlinkMbps: typeof conn?.downlink === "number" && conn.downlink > 0 ? conn.downlink : null,
    rttMs: typeof conn?.rtt === "number" && conn.rtt > 0 ? conn.rtt : null,
    effectiveType: typeof conn?.effectiveType === "string" && conn.effectiveType ? conn.effectiveType : null,
    saveData: conn?.saveData === true,
    powerSave: null,
    source: "browser",
  };

  if (!canUseNativeNetworkStatus()) return base;

  let raw: string;
  try {
    raw = getAndroidShell()!.queryNetworkStatus!();
  } catch {
    return base;
  }

  let parsed: RawShellNetwork;
  try {
    parsed = JSON.parse(raw) as RawShellNetwork;
  } catch {
    return base;
  }
  if (parsed?.ok !== true) return base;

  const transport = normalizeTransport(parsed.transport);
  const hasTransport = transport !== "none";
  const validated = parsed.validated === true;

  return {
    ...base,
    // 壳的判断比 onLine 可靠：能拿到 transport 且非 none、且系统校验过连通性，
    // 才算真的在线。反过来 transport=none 时，就算 onLine 报 true 也该算离线。
    online: hasTransport && validated,
    transport,
    validated,
    metered: typeof parsed.metered === "boolean" ? parsed.metered : null,
    powerSave: typeof parsed.powerSave === "boolean" ? parsed.powerSave : null,
    source: "shell",
  };
}

/** 是否值得把「查看网络状态」这个工具交给角色（壳里才给，浏览器里没有 validated/metered）。 */
export function isNetworkStatusAvailable(): boolean {
  return isAndroidShell() && canUseNativeNetworkStatus();
}

const TRANSPORT_LABELS: Record<NetworkTransport, string> = {
  wifi: "WiFi",
  cellular: "移动数据",
  ethernet: "有线网络",
  vpn: "VPN",
  none: "没有网络",
  unknown: "未知网络类型",
};

const EFFECTIVE_LABELS: Record<string, string> = {
  "slow-2g": "极慢（约 2G 以下）",
  "2g": "很慢（2G 级）",
  "3g": "一般（3G 级）",
  "4g": "良好（4G 级）",
};

/** 把快照压成一句人话，直接进提示词。 */
export function formatNetworkStatusForTool(snapshot: NetworkSnapshot): string {
  if (!snapshot.online) {
    if (snapshot.transport === "none") return "当前没有网络连接（飞行模式、没插卡或 WiFi/Mobile data 已关闭）。";
    if (snapshot.transport !== "unknown" && !snapshot.validated) {
      return `已连上${TRANSPORT_LABELS[snapshot.transport]}，但系统校验不通过——可能连的是需要网页认证的公共 WiFi，或该网络实际没有外网。`;
    }
    return "当前连不上网络。";
  }

  const parts: string[] = [];
  parts.push(`网络类型：${TRANSPORT_LABELS[snapshot.transport] || "未知"}`);
  if (snapshot.effectiveType) {
    parts.push(`网络档位：${EFFECTIVE_LABELS[snapshot.effectiveType] ?? snapshot.effectiveType}`);
  }
  if (snapshot.downlinkMbps !== null) {
    parts.push(`估算下载带宽：约 ${snapshot.downlinkMbps.toFixed(1)} Mbps`);
  }
  if (snapshot.rttMs !== null) {
    parts.push(`估算往返延迟：约 ${Math.round(snapshot.rttMs)} ms`);
  }
  if (snapshot.metered !== null) {
    // 这条对角色最有用：在花流量时别建议对方看视频
    parts.push(snapshot.metered ? "计费网络：是（正在消耗移动数据）" : "计费网络：否（不计流量）");
  }
  if (snapshot.saveData) {
    parts.push("省流量模式：已开启");
  }
  if (snapshot.powerSave) {
    parts.push("系统省电模式：已开启（后台任务可能被系统限制）");
  }
  return `${parts.join("；")}。`;
}
