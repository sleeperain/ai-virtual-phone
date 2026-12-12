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

  const busy = phase === "checking" || phase === "downloading";

  return (
    <div className="g-card">
      <div className="flex items-start gap-3">
        <RefreshCw
          size={20}
          className={`shrink-0 mt-0.5 text-[var(--c-icon-active)] ${phase === "checking" ? "animate-spin" : ""}`}
        />
        <div className="flex flex-col gap-2 flex-1 min-w-0">
          <span className="menu-label font-semibold">应用更新</span>
          <span className="menu-desc ts-13 leading-relaxed !mt-0">
            {phase === "idle" && "检查 floatOS 是否有新版本。网页内容会随部署自动更新，只有壳本身（原生功能）需要重新安装。"}
            {phase === "checking" && "正在检查…"}
            {phase === "checkFailed" && `检查失败：${message}`}
            {phase === "upToDate" && `已是最新版本（${info?.versionName ?? ""}，构建 ${info?.current ?? "?"}）。`}
            {phase === "hasUpdate" && (
              <>
                发现新版本 {info?.versionName}（构建 {info?.latest}，当前 {info?.current}）。
                {info?.notes ? ` ${info.notes}` : ""}
              </>
            )}
            {phase === "needPermission" && (message || "需要先允许本应用安装未知应用，授权后回来再点一次。")}
            {phase === "downloading" && (message || "正在下载更新…")}
            {phase === "done" && (message || "已下载完成，请在系统弹窗里确认安装")}
            {phase === "error" && `更新失败：${message}`}
          </span>

          <div className="flex flex-wrap items-center gap-2 mt-1">
            {(phase === "idle" || phase === "checkFailed" || phase === "upToDate" || phase === "error" || phase === "done") && (
              <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => void runCheck()} disabled={busy}>
                <RefreshCw size={14} /> 检查更新
              </button>
            )}
            {phase === "hasUpdate" && (
              <button type="button" className="ui-btn ui-btn-primary py-1 px-3 ts-12" onClick={startDownload} disabled={busy}>
                <Download size={14} /> 下载并安装
              </button>
            )}
            {phase === "needPermission" && (
              <button
                type="button"
                className="ui-btn ui-btn-primary py-1 px-3 ts-12"
                onClick={() => {
                  getAndroidShell()?.openInstallPermission?.();
                }}
              >
                <ArrowRight size={14} /> 去授权
              </button>
            )}
            {phase === "downloading" && (
              <span className="menu-desc ts-12 !mt-0 flex items-center gap-1">
                <RefreshCw size={13} className="animate-spin" /> 下载中，请勿退出…
              </span>
            )}
            {phase === "done" && (
              <span className="menu-desc ts-12 !mt-0 flex items-center gap-1 text-[var(--c-icon-green)]">
                <CheckCircle2 size={13} /> 已完成
              </span>
            )}
          </div>

          {(phase === "hasUpdate" || phase === "needPermission") && (
            <span className="menu-desc ts-12 !mt-0 flex items-start gap-1">
              <ShieldAlert size={13} className="shrink-0 mt-0.5" />
              安装时系统会弹一次确认，需要你点「安装」。签名一致时可以直接覆盖，数据不会丢。
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
