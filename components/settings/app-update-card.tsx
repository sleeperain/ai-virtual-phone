"use client";

// 「检查更新」卡片。
//
// 只在 floatOS 安卓壳里出现：网页版的更新由 Netlify 部署负责，不需要用户做什么，
// 放一个「检查更新」按钮只会让人以为浏览器也要手动更新。
//
// 交互链路（原生侧见 android-shell/UpdateChecker.kt）：
//   checkForUpdate()  → 读 GitHub Release 固定 tag 下 version.json，与本机 versionCode 比
//   openInstallPermission() → 没允许「安装未知应用」时跳授权页
//   downloadAndInstallUpdate() → 异步下载，完成后拉起系统安装器
// 下载结果通过 window 事件 shell-update-result 回抛（原生侧在主线程 dispatch）。
//
// 注意：Android 不允许应用静默自装，最后必然有一次系统确认弹窗。这里的文案不要
// 承诺「自动安装」，否则用户会以为卡住了。

import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, ShieldAlert, CheckCircle2, ArrowRight } from "lucide-react";

import { getAndroidShell, isAndroidShell } from "@/lib/shell-bridge";

type UpdateInfo = {
  ok: boolean;
  hasUpdate: boolean;
  current: number;
  latest?: number;
  versionName?: string;
  notes?: string;
  error?: string;
};

type Phase = "idle" | "checking" | "checkFailed" | "upToDate" | "hasUpdate" | "needPermission" | "downloading" | "done" | "error";

export function AppUpdateCard() {
  const [installed, setInstalled] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    setInstalled(isAndroidShell());
  }, []);

  // 原生侧下载完成后 dispatch 这个事件；成功的提示与失败原因都从这里来
  useEffect(() => {
    if (!installed) return;
    const onResult = (event: Event) => {
      const detail = (event as CustomEvent<{ success?: boolean; message?: string }>).detail;
      if (detail?.success) {
        setPhase("done");
        setMessage(detail.message || "已下载完成，请在系统弹窗里确认安装");
      } else {
        setPhase("error");
        setMessage(detail?.message || "更新失败");
      }
    };
    window.addEventListener("shell-update-result", onResult);
    return () => window.removeEventListener("shell-update-result", onResult);
  }, [installed]);

  const runCheck = useCallback(async () => {
    const bridge = getAndroidShell();
    if (!bridge?.checkForUpdate) return;
    setPhase("checking");
    setMessage("");
    // 原生方法是同步阻塞的网络请求，走一次事件循环再调用，避免按钮状态来不及渲染
    await new Promise(resolve => setTimeout(resolve, 30));
    try {
      const raw = bridge.checkForUpdate();
      const parsed = JSON.parse(raw) as UpdateInfo;
      setInfo(parsed);
      if (!parsed.ok) {
        setPhase("checkFailed");
        setMessage(parsed.error || "检查更新失败");
        return;
      }
      setPhase(parsed.hasUpdate ? "hasUpdate" : "upToDate");
    } catch (error) {
      setPhase("checkFailed");
      setMessage(error instanceof Error ? error.message : "检查更新失败");
    }
  }, []);

  const startDownload = useCallback(() => {
    const bridge = getAndroidShell();
    if (!bridge?.downloadAndInstallUpdate) return;
    // 没允许「安装未知应用」时，先跳授权页；回来再点一次即可
    if (bridge.canInstallApk && !bridge.canInstallApk()) {
      setPhase("needPermission");
      bridge.openInstallPermission?.();
      return;
    }
    try {
      const raw = bridge.downloadAndInstallUpdate();
      const parsed = JSON.parse(raw) as { ok?: boolean; status?: string; message?: string };
      if (parsed.status === "needsPermission") {
        setPhase("needPermission");
        setMessage(parsed.message || "请先允许安装未知应用");
        return;
      }
      if (parsed.ok === false) {
        setPhase("error");
        setMessage(parsed.message || "无法开始下载");
        return;
      }
      setPhase("downloading");
      setMessage(parsed.message || "正在下载更新…");
    } catch (error) {
      setPhase("error");
      setMessage(error instanceof Error ? error.message : "无法开始下载");
    }
  }, []);

  // 浏览器里没有「应用版本」这个概念（页面永远是最新的），整块不渲染
  if (!installed) return null;

  // 状态文案：右上标题下方那行小字，跟卡片其它行同一个 menu-desc 口径
  const statusText = (() => {
    switch (phase) {
      case "idle":
        return "网页内容随部署自动更新，只有壳本身（原生功能）需要重新安装。";
      case "checking":
        return "正在检查…";
      case "checkFailed":
        return `检查失败：${message}`;
      case "upToDate":
        return `已是最新版本（${info?.versionName ?? ""}，构建 ${info?.current ?? "?"}）。`;
      case "hasUpdate":
        return `发现新版本 ${info?.versionName}（构建 ${info?.latest}，当前 ${info?.current}）。${info?.notes ? ` ${info.notes}` : ""}`;
      case "needPermission":
        return message || "需要先允许本应用安装未知应用，授权后回来再点一次。";
      case "downloading":
        return message || "正在下载更新…";
      case "done":
        return message || "已下载完成，请在系统弹窗里确认安装";
      case "error":
        return `更新失败：${message}`;
      default:
        return "";
    }
  })();

  // 右侧动作区：按阶段换内容，宽度随内容收缩，永远贴最右
  const action = (() => {
    switch (phase) {
      case "checking":
        return (
          <span className="menu-desc ts-12 !mt-0 flex items-center gap-1 whitespace-nowrap">
            <RefreshCw size={13} className="animate-spin" /> 检查中…
          </span>
        );
      case "downloading":
        return (
          <span className="menu-desc ts-12 !mt-0 flex items-center gap-1 whitespace-nowrap">
            <RefreshCw size={13} className="animate-spin" /> 下载中…
          </span>
        );
      case "done":
        return (
          <span className="menu-desc ts-12 !mt-0 flex items-center gap-1 whitespace-nowrap text-[var(--c-icon-green)]">
            <CheckCircle2 size={13} /> 已完成
          </span>
        );
      case "hasUpdate":
        return (
          <button type="button" className="ui-btn ui-btn-primary py-1 px-3 ts-12 whitespace-nowrap" onClick={startDownload}>
            <Download size={14} /> 下载并安装
          </button>
        );
      case "needPermission":
        return (
          <button
            type="button"
            className="ui-btn ui-btn-primary py-1 px-3 ts-12 whitespace-nowrap"
            onClick={() => {
              getAndroidShell()?.openInstallPermission?.();
            }}
          >
            <ArrowRight size={14} /> 去授权
          </button>
        );
      default:
        return (
          <button
            type="button"
            className="ui-btn ui-btn-outline py-1 px-3 ts-12 whitespace-nowrap"
            onClick={() => void runCheck()}
          >
            <RefreshCw size={14} /> {phase === "idle" ? "检查更新" : "重新检查"}
          </button>
        );
    }
  })();

  return (
    <div className="g-card">
      {/* 图标 + 文案在左，动作贴最右：与设置页其它 menu-item 的排布一致，
          不再把按钮塞在说明文字下面（那会把一行撑成三段，看着很挤）。 */}
      <div className="flex items-center gap-3">
        <RefreshCw
          size={20}
          className={`shrink-0 text-[var(--c-icon-active)] ${phase === "checking" ? "animate-spin" : ""}`}
        />
        <div className="flex flex-col gap-1 flex-1 min-w-0">
          <span className="menu-label font-semibold">应用更新</span>
          <span className="menu-desc ts-13 leading-relaxed !mt-0">{statusText}</span>
        </div>
        <div className="shrink-0">{action}</div>
      </div>

      {/* 安装提示单独占一行：内容较长，塞在右侧会把动作按钮挤变形 */}
      {(phase === "hasUpdate" || phase === "needPermission") && (
        <span className="menu-desc ts-12 !mt-0 flex items-start gap-1 mt-2">
          <ShieldAlert size={13} className="shrink-0 mt-0.5" />
          安装时系统会弹一次确认，需要你点「安装」。签名一致时可以直接覆盖，数据不会丢。
        </span>
      )}
    </div>
  );
}
