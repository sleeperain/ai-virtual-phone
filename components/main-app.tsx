"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowRight } from "lucide-react";

import { AccountGate } from "@/components/auth/account-gate";
import { CloudBackupScheduler } from "@/components/cloud-backup-scheduler";
import { RealityBridgeScheduler } from "@/components/reality-bridge-scheduler";
import { MediaMaintenanceScheduler } from "@/components/media-maintenance-scheduler";
import { DesktopShell } from "./desktop-shell";
import { OfflinePushRevampAnnouncement } from "./offline-push-revamp-announcement";
import { SplashAnimation } from "./splash-animation";
import { LockScreen } from "./lock-screen";
import { LocalErrorBoundary } from "@/components/ui/local-error-boundary";
import { MusicProvider } from "@/lib/music-context";
import {
  getKvHydrationError,
  hydrateKvDb,
  isKvHydrated,
  isKvStorageUnavailable,
  KV_HYDRATED_EVENT,
  resetKvHydrationForRetry,
  resetKvStorageState,
} from "@/lib/kv-db";
import { ensureSettingsStorageHydrated } from "@/lib/settings-storage";
import {
  getSettingsHydrationError,
  isSettingsHydrated,
  resetSettingsHydrationForRetry,
} from "@/lib/settings-db";
import { getThemeAssetMap, readThemeProfile } from "@/lib/theme-storage";
import { DEFAULT_THEME_PROFILE, resolveActiveIconSkins, type ThemeProfile } from "@/lib/theme-types";
import { hasPendingMcpOAuthCallback } from "@/lib/tool-executor";
import { shouldRequestPwaFullscreen } from "@/lib/pwa-display-mode";

const TEXT = {
  loading: "\u52A0\u8F7D\u4E2D...",
};

/** 启动帘子淡出时长（ms），须与 .boot-curtain[data-leaving] 的 transition 对齐 */
const BOOT_EXIT_DURATION = 340;


const BUILTIN_FONT_URLS = [
  "/fonts/huiwen.woff2",
  "/fonts/huiwen.woff2",
  "/fonts/special-elite.woff2",
  "/fonts/splash/instrument-serif-regular-400.woff2",
  "/fonts/splash/instrument-serif-italic-400.woff2",
  "/fonts/splash/inter-300.woff2",
  "/fonts/splash/inter-400.woff2",
  "/fonts/splash/inter-500.woff2",
  "/fonts/splash/major-mono-display-400.woff2",
  "/fonts/splash/jetbrains-mono-300.woff2",
  "/fonts/splash/jetbrains-mono-400.woff2",
  "/fonts/interview/noto-serif-sc.woff2",
  "/fonts/interview/bodoni-moda.woff2",
  "/fonts/interview/bodoni-moda-italic.woff2",
  "/fonts/interview/eb-garamond.woff2",
  "/fonts/interview/eb-garamond-italic.woff2",
  "/fonts/interview/long-cang.woff2",
  "/fonts/interview/cinzel.woff2",
  "/fonts/interview/press-start-2p.woff2",
  "/fonts/notewall/ximai.woff2",
  "/fonts/notewall/xiaozhitiao.woff2",
  "/fonts/notewall/huiwen-upload.woff2",
  "/fonts/notewall/chen-yuluoyan-thin.woff2",
  "/fonts/game-hall/fredoka-400.woff2",
  "/fonts/game-hall/fredoka-500.woff2",
  "/fonts/game-hall/fredoka-600.woff2",
  "/fonts/game-hall/fredoka-700.woff2",
  "/fonts/game-hall/caveat-500.woff2",
  "/fonts/game-hall/caveat-700.woff2",
  "/fonts/game-hall/zen-maru-gothic-500.woff2",
  "/fonts/game-hall/zen-maru-gothic-700.woff2",
  "/fonts/game-hall/zen-maru-gothic-900.woff2",
  "/fonts/\u5B57\u4F53/MISANS-REGULAR.woff2",
  "/fonts/\u5B57\u4F53/MISANS-MEDIUM.woff2",
  "/fonts/\u5B57\u4F53/MISANS-SEMIBOLD.woff2",
] as const;

const BUILTIN_FONT_LOAD_SPECS = [
  '400 1em "Instrument Serif"',
  'italic 400 1em "Instrument Serif"',
  '300 1em "Inter"',
  '400 1em "Inter"',
  '500 1em "Inter"',
  '400 1em "Major Mono Display"',
  '300 1em "JetBrains Mono"',
  '400 1em "JetBrains Mono"',
  '400 1em "Huiwen"',
  '400 1em "Noto Serif SC"',
  '400 1em "Source Han Serif SC"',
  '400 1em "Bodoni Moda"',
  'italic 400 1em "Bodoni Moda"',
  '400 1em "EB Garamond"',
  'italic 400 1em "EB Garamond"',
  '400 1em "Long Cang"',
  '400 1em "Cinzel"',
  '400 1em "Press Start 2P"',
  '400 1em "Special Elite"',
  '400 1em "NoteWall Ximai"',
  '400 1em "NoteWall Xiaozhitiao"',
  '400 1em "NoteWall Huiwen"',
  '400 1em "Game Hall Fredoka"',
  '500 1em "Game Hall Fredoka"',
  '600 1em "Game Hall Fredoka"',
  '700 1em "Game Hall Fredoka"',
  '500 1em "Game Hall Caveat"',
  '700 1em "Game Hall Caveat"',
  '500 1em "Game Hall Zen Maru Gothic"',
  '700 1em "Game Hall Zen Maru Gothic"',
  '900 1em "Game Hall Zen Maru Gothic"',
  '400 1em "MiSans"',
  '500 1em "MiSans"',
  '600 1em "MiSans"',
] as const;

const FONT_CACHE_BATCH_SIZE = 3;
const FONT_CACHE_BATCH_DELAY_MS = 80;

type IdleDeadlineLike = {
  didTimeout: boolean;
  timeRemaining: () => number;
};

type WindowWithIdleCallback = Window & {
  requestIdleCallback?: (callback: (deadline: IdleDeadlineLike) => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

function scheduleIdleTask(callback: () => void): () => void {
  if (typeof window === "undefined") {
    return () => { };
  }

  const idleWindow = window as WindowWithIdleCallback;
  if (typeof idleWindow.requestIdleCallback === "function") {
    const handle = idleWindow.requestIdleCallback(() => callback(), { timeout: 2400 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }

  const handle = window.setTimeout(callback, 600);
  return () => window.clearTimeout(handle);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function cacheFontUrl(url: string): Promise<void> {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) return;
  await response.arrayBuffer();
}

async function warmBuiltinFonts(shouldStop: () => boolean): Promise<void> {
  if (typeof window === "undefined") return;

  for (let index = 0; index < BUILTIN_FONT_URLS.length; index += FONT_CACHE_BATCH_SIZE) {
    if (shouldStop()) return;
    const batch = BUILTIN_FONT_URLS.slice(index, index + FONT_CACHE_BATCH_SIZE);
    await Promise.all(batch.map((url) => cacheFontUrl(url).catch(() => undefined)));
    if (shouldStop()) return;
    await wait(FONT_CACHE_BATCH_DELAY_MS);
  }

  if (shouldStop() || !document.fonts) return;
  await Promise.all(BUILTIN_FONT_LOAD_SPECS.map((spec) => document.fonts.load(spec).catch(() => [])));
}

function SplashScreen({ ready = false, onEnter }: { ready?: boolean; onEnter?: () => void }) {
  return (
    <main className="app-root splash-root">
      <section
        className="phone-shell-wrap splash-shell-wrap"
        aria-label={TEXT.loading}
      >
        <div className="phone-case">
          <div className="phone-frame">
            <div className="phone-shell splash-phone-screen">
              <SplashAnimation />
              <button
                type="button"
                className={ready ? "splash-enter-button splash-enter-button-show" : "splash-enter-button"}
                onClick={onEnter}
                disabled={!ready}
                aria-label="Enter"
              >
                <ArrowRight size={18} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}

/**
 * 锁屏那一屏：外壳、机身边框和开屏动画共用同一套，只有里面的内容换成锁屏。
 *
 * ⚠️ 这里必须把「和状态栏有关的外观设置」一并交给锁屏外壳，否则锁屏会比桌面多画一截：
 * 桌面那份 .phone-shell-wrap 带着 data-hide-top-bar 和整套主题 CSS 变量（见
 * desktop-shell 的 render），而锁屏是独立渲染的一屏，桌面此时根本还没挂载——
 * 于是「隐藏顶部状态栏」「隐藏灵动岛」「状态栏占位上移」这三项设置对锁屏一律不生效，
 * 用户关掉之后锁屏上仍然是完整的状态栏加灵动岛。
 */
function LockScreenView({
  wallpaperAssetId,
  hideTopBar,
  cssOverrides,
  statusBarDropPx,
  onUnlock,
}: {
  wallpaperAssetId: string | null;
  /** 来自主题配置：true = 不显示虚拟顶部状态栏（和桌面同一条开关） */
  hideTopBar: boolean;
  /** 来自主题配置的 CSS 变量覆盖（--status-island-visibility / --status-bar-top 等） */
  cssOverrides: Record<string, string>;
  /** 来自主题配置：安卓上把整块画面上移、裁掉状态栏占位 */
  statusBarDropPx: number;
  onUnlock: () => void;
}) {
  // 主题的 CSS 变量平时是桌面壳以 :root 样式表注入的（见 desktop-shell 的
  // themeOverridesCSS），锁屏阶段桌面还没挂载，这里只能就地内联一份。
  const displayStyle = {
    ...cssOverrides,
    "--status-bar-drop": `${statusBarDropPx}px`,
  } as unknown as CSSProperties;
  return (
    <main className="app-root splash-root">
      <section
        className="phone-shell-wrap splash-shell-wrap"
        aria-label="锁屏"
        data-hide-top-bar={hideTopBar ? "1" : "0"}
        style={displayStyle}
      >
        <div className="phone-case">
          <div className="phone-frame">
            <div className="phone-shell splash-phone-screen lock-phone-screen">
              <LockScreen wallpaperAssetId={wallpaperAssetId} onUnlock={onUnlock} />
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}

type PreparedDesktopTheme = {
  profile: ThemeProfile;
  assets: Record<string, string>;
};

function collectFirstPaintThemeAssetIds(profile: ThemeProfile): string[] {
  const ids = [
    profile.wallpaperAssetId,
    profile.fontAssetId,
    profile.dockSkinAssetId,
    ...Object.values(resolveActiveIconSkins(profile))
  ].filter((value): value is string => Boolean(value));
  return Array.from(new Set(ids));
}

function preloadImageDataUrl(url: string): Promise<void> {
  if (typeof window === "undefined" || !url.startsWith("data:image/")) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const image = new Image();
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      if (typeof image.decode === "function") {
        void image.decode().catch(() => undefined).finally(resolve);
        return;
      }
      resolve();
    };
    image.onload = finish;
    image.onerror = finish;
    image.src = url;
    if (image.complete) {
      finish();
    }
  });
}

async function prepareDesktopThemeForFirstPaint(): Promise<PreparedDesktopTheme> {
  const profile = readThemeProfile();
  const assetIds = collectFirstPaintThemeAssetIds(profile);
  const assets = assetIds.length ? await getThemeAssetMap(assetIds) : {};
  await Promise.all(Object.values(assets).map(preloadImageDataUrl));
  return { profile, assets };
}

/** 把水合失败的错误拍成「名字 + 文案」，直接显示给用户，方便他复制发过来。 */
function describeHydrationError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || "Error", message: error.message || String(error) };
  }
  if (error && typeof error === "object") {
    const maybe = error as { name?: unknown; message?: unknown };
    const name = typeof maybe.name === "string" ? maybe.name : "Error";
    const message = typeof maybe.message === "string" ? maybe.message : "";
    if (name !== "Error" || message) return { name, message };
  }
  const text = error === null || error === undefined ? "" : String(error);
  return { name: "Error", message: text };
}

export function MainApp() {
  const [preparedDesktopTheme, setPreparedDesktopTheme] = useState<PreparedDesktopTheme | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [splashDismissed, setSplashDismissed] = useState(false);
  const [kvHydrateFailed, setKvHydrateFailed] = useState(false);
  const [initAttempt, setInitAttempt] = useState(0);
  const [errorCopied, setErrorCopied] = useState(false);
  // 降级运行：浏览器底层存储打不开，KV 读不出来，但放行进入（否则页面完全打不开）。
  const [storageDegraded, setStorageDegraded] = useState(false);
  // 设置库（预设 / 世界书 / 正则所在的 AiPhoneSettingsDB）水合失败的原因。
  // 手机端没有控制台，而这条失败以前只写 console.warn：用户能看到的只有
  // 「预设变成默认预设、世界书没注入、回答不遵守格式」，却没有任何线索。
  // 这里把它摆到屏幕上，至少能说清是哪一步崩的。
  const [settingsHydrateError, setSettingsHydrateError] = useState<string | null>(null);
  // 开屏那一屏显示什么：pending = 配置还没读出来，animation = 开屏动画，lock = 锁屏。
  // 主题配置存在 IndexedDB 里，水合完成前 kvGet 只有空缓存、读出来永远是默认值，
  // 所以必须等水合完再定，否则「关掉开屏动画」只在当次会话生效、重开又播回动画。
  const [splashMode, setSplashMode] = useState<"pending" | "animation" | "lock">("pending");
  const [lockWallpaperAssetId, setLockWallpaperAssetId] = useState<string | null>(null);
  // 锁屏外壳要用的外观设置（是否显示虚拟状态栏 / 灵动岛可见性 / 状态栏占位上移）。
  // 和锁屏壁纸、开屏模式一样必须等水合完再读：水合前 kvGet 只有空缓存，读出来永远是默认值。
  const [bootDisplay, setBootDisplay] = useState<{
    hideTopBar: boolean;
    cssOverrides: Record<string, string>;
    statusBarDropPx: number;
  }>(() => ({
    hideTopBar: DEFAULT_THEME_PROFILE.hideTopBar,
    cssOverrides: {},
    statusBarDropPx: 0,
  }));
  // 帘子正在淡出。解锁/进入时先淡出再卸载，避免瞬间硬切到桌面。
  const [bootLeaving, setBootLeaving] = useState(false);
  const bootExitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 桌面是否已经挂载。桌面内部 savedTheme / themeAssets 只在首次挂载时读一次 props，
  // 所以必须等首屏主题预加载有结果再挂，否则会先按默认值画一遍、资源到位后再"刷新"一次。
  //
  // 挂载时机是「进入时才挂」而不是「启动就挂」：桌面那一坨初始化很重，和开屏动画
  // 跑在同一条主线程上就是直接抢帧，动画会一顿一顿。现在启动阶段只跑动画/锁屏，
  // 点进去的那一刻才付挂载开销，这段时间动画还在播、帘子也还没淡出，看不出空等。
  const [desktopMounted, setDesktopMounted] = useState(false);
  const desktopMountedRef = useRef(false);
  const pendingBootDismissRef = useRef(false);

  const dismissBoot = useCallback(() => {
    // 桌面还没挂好就先记下，等挂好再淡出，避免帘子揭开时底下是空的
    if (!desktopMountedRef.current) {
      pendingBootDismissRef.current = true;
      // 进入的这一刻才开始挂桌面：启动阶段让动画独享主线程
      setDesktopMounted(true);
      return;
    }
    setBootLeaving(true);
    clearTimeout(bootExitTimer.current);
    // 时长与 .boot-curtain[data-leaving] 的 transition 对齐
    bootExitTimer.current = setTimeout(() => setSplashDismissed(true), BOOT_EXIT_DURATION);
  }, []);

  useEffect(() => () => clearTimeout(bootExitTimer.current), []);

  // 桌面挂上以后，如果之前已经点过「进入」，这里接着把帘子淡掉
  useEffect(() => {
    desktopMountedRef.current = desktopMounted;
    if (desktopMounted && pendingBootDismissRef.current) {
      pendingBootDismissRef.current = false;
      dismissBoot();
    }
  }, [desktopMounted, dismissBoot]);

  useEffect(() => {
    let cancelled = false;

    // 申请持久化存储：批准后 iOS/安卓不会再因存储压力擅自回收 IndexedDB
    // （摊主钥匙、聊天记录等都存在里面）。静默尽力而为，被拒也无碍。
    void navigator.storage?.persist?.().catch(() => {});

    void (async () => {
      await hydrateKvDb();
      if (cancelled) return;
      // 水合失败默认绝不放行：此时所有 KV 数据（设置/绑定/线下记录等）在内存里
      // 都是空的，进入后任何一次保存都会拿空数据整包覆盖 IndexedDB 里的真实历史。
      //
      // 例外：浏览器底层存储本身打不开（UnknownError / DatabaseClosedError）时，
      // 覆盖根本不可能发生——写也写不进去。这种情况再拦，用户拿到的是「网页
      // 完全打不开」，连设置页都进不去，比进去看到一个空桌面更糟。所以降级放行。
      // 注意 isKvHydrated() 保持 false：孤儿素材清理等流程靠它避免拿空引用误删文件。
      const storageBrokenNow = isKvStorageUnavailable();
      const degraded = !isKvHydrated() && storageBrokenNow;
      if (!isKvHydrated() && !degraded) {
        setKvHydrateFailed(true);
        return;
      }
      setKvHydrateFailed(false);
      setStorageDegraded(degraded);
      // kv 真的读出来了：通知模块作用域的 store（九宫格配置、最近打开等）
      // 作废水合前缓存住的那份默认值。只在水合成功时派发——失败时缓存本来就是
      // 空的，刷新只会把默认值再读一遍，反而盖掉真实的失败态。
      if (isKvHydrated() && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(KV_HYDRATED_EVENT));
      }

      // 设置库（预设 / 世界书 / 正则）是另一个 IndexedDB：AiPhoneSettingsDB。
      // 启动时如果只等 kv、不等它，进入桌面后所有 readPresetsCache() 都是空的：
      //   · 提示词查看器只显示「默认预设（内置）」
      //   · 预设页 / 世界书页 / 正则页列表为空
      //   · 绑定里的 presetId 被判成悬空，可能被改写成内置预设
      // 之前只有「设置 → 配置绑定」等少数页面会自己 await，于是出现
      // 「必须先点进绑定页，预设才加载出来」这种怪现象。
      // 这里统一在启动阶段水合一次，让所有页面直接读到真实数据。
      // 失败不拦入口（与 kv 不同）：读不出来不会造成覆盖写入，各写路径已自行兜底。
      try {
        await ensureSettingsStorageHydrated();
      } catch (error) {
        console.warn("[MainApp] settings storage hydration failed:", error);
      }
      // hydrateSettingsDb 内部会把异常吞掉（既有调用方大多不接 catch），
      // 真实状态只能从 isSettingsHydrated / getSettingsHydrationError 读。
      // 失败时把原因摆到界面上：这条一失败，预设/世界书/正则就全是空的，
      // 聊天会退回内置预设、世界书完全不注入——必须让用户看得见发生了什么。
      if (!isSettingsHydrated()) {
        const described = describeHydrationError(getSettingsHydrationError());
        setSettingsHydrateError(described.message ? `${described.name}: ${described.message}` : described.name);
      } else {
        setSettingsHydrateError(null);
      }

      // 水合完成，主题配置才是真的：这时才决定开屏是播动画还是进锁屏。
      // 降级时缓存是空的，读出来就是默认主题——但无论如何必须给 splashMode 一个
      // 结果，它停在 "pending" 的时候帘子里什么都不渲染，用户看到的就是一直白屏。
      let bootProfile: ThemeProfile | null = null;
      try {
        bootProfile = readThemeProfile();
      } catch (error) {
        console.warn("[MainApp] theme profile read failed:", error);
      }
      setLockWallpaperAssetId(bootProfile?.lockWallpaperAssetId ?? null);
      setSplashMode(bootProfile?.splashAnimationEnabled === false ? "lock" : "animation");
      // 锁屏外壳的状态栏相关设置：和桌面同一份主题配置，读不到就按默认值（等同于以前的行为）
      setBootDisplay({
        hideTopBar: bootProfile?.hideTopBar ?? DEFAULT_THEME_PROFILE.hideTopBar,
        cssOverrides: bootProfile?.cssOverrides ?? {},
        statusBarDropPx: bootProfile?.statusBarDropPx ?? 0,
      });

      let nextPreparedTheme: PreparedDesktopTheme | null = null;
      // 降级时不从 IndexedDB 预加载主题资源：库打不开，这一步只会白等甚至挂住。
      if (!degraded) {
        try {
          nextPreparedTheme = await prepareDesktopThemeForFirstPaint();
        } catch (error) {
          console.warn("[MainApp] desktop theme preload failed:", error);
        }
      }

      if (cancelled) return;
      setPreparedDesktopTheme(nextPreparedTheme);
      setHydrated(true);
      if (hasPendingMcpOAuthCallback()) {
        // OAuth 回调要马上回到原页面，别让用户再点一次进入，但也走淡出
        dismissBoot();
      }
    })();

    // 安卓全屏兜底。是否请求全屏在每次点击时读取，设置切换后无需重载。
    const isMobile = window.matchMedia("(max-width: 500px) and (hover: none) and (pointer: coarse)").matches;
    if (!isMobile) return () => {
      cancelled = true;
    };

    function tryFullscreen() {
      if (!shouldRequestPwaFullscreen()) return;
      const doc = document.documentElement;
      if (document.fullscreenElement) return;
      doc.requestFullscreen?.().catch(() => { });
    }
    document.addEventListener("click", tryFullscreen);
    return () => {
      cancelled = true;
      document.removeEventListener("click", tryFullscreen);
    };
  }, [initAttempt, dismissBoot]);

  if (kvHydrateFailed) {
    // 拦截页必须把真实错误显示出来：只给一句「打不开」，用户除了重启什么也做不了，
    // 排查时也只能靠猜——「清后台重试很多次都进不去」就是被这层沉默盖住的
    // （真实错误可能是 VersionError，重启多少次都是同一个结果）。
    const hydrationError = describeHydrationError(getKvHydrationError());
    const errorText = hydrationError.message
      ? `${hydrationError.name}: ${hydrationError.message}`
      : hydrationError.name;
    // 库版本高于程序版本：多见于恢复/导入过备份之后。这种错重启、清后台都无效，
    // 而清站点数据会在打不开的前提下把数据一起删掉——单独警告一句。
    const versionMismatch = hydrationError.name === "VersionError";
    // 浏览器底层存储打不开（UnknownError / Internal error opening backing store）：
    // 跟版本无关，重试基本无效，而且清站点数据会把数据一起删掉——单独警告。
    const storageUnavailable = isKvStorageUnavailable();
    return (
      <main className="app-root" style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "100dvh", padding: "0 28px", background: "#0c0c12", color: "#e8e8ef" }}>
        <div style={{ maxWidth: 360, textAlign: "center" }}>
          <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 12 }}>本机数据暂时读取失败</div>
          <div style={{ fontSize: 13, lineHeight: 1.8, opacity: 0.75, marginBottom: 20 }}>
            浏览器的本地数据库（IndexedDB）没能打开。数据本身还在，为了避免在读不到数据的状态下继续使用把历史记录覆盖掉，应用先暂停进入。
            <br />可以先重试；仍然不行的话，试试关掉本站的其他标签页、重启浏览器，或确认没有开无痕/隐私模式。
          </div>
          {storageUnavailable ? (
            <div style={{ textAlign: "left", fontSize: 12, lineHeight: 1.7, padding: "10px 12px", marginBottom: 18, borderRadius: 10, background: "rgba(255,120,120,0.12)", border: "1px solid rgba(255,120,120,0.35)", color: "#ff9a9a" }}>
              这次的错误来自浏览器底层存储（IndexedDB 打不开，典型报错是 UnknownError / Internal error opening backing store），
              不是数据库版本问题，重启和重试通常都好不了。<b>请不要清除本站数据</b>。
              可以先关掉本站其它标签页、完全退出浏览器再打开；仍然不行，就点下面的「数据救援（只读导出）」把还能读到的内容先导出来。
            </div>
          ) : null}
          {versionMismatch ? (
            <div style={{ textAlign: "left", fontSize: 12, lineHeight: 1.7, padding: "10px 12px", marginBottom: 18, borderRadius: 10, background: "rgba(255,180,80,0.12)", border: "1px solid rgba(255,180,80,0.35)", color: "#ffcf8a" }}>
              这次的错误是「数据库版本比程序新」，一般在恢复或导入过备份之后出现，重启和清后台都不会好。
              <b>请不要清除本站数据</b>——那会在打不开的前提下把数据一起删掉。把下面的错误发给小坊即可。
            </div>
          ) : null}
          <div style={{ display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                setErrorCopied(false);
                setKvHydrateFailed(false);
                // 清掉上一次的「存储不可用」判定，重试时重新探一次库：
                // 用户关掉占用中的标签页之后，往往就能恢复正常。
                resetKvStorageState();
                // 上一次水合若卡在 open 上（被占用/超时），_hydratePromise 还是个
                // pending 的 promise：不作废它的话 hydrateKvDb() 把旧 promise 原样返回，
                // 重试等于什么都没做，界面就一直停在拦截页。两个 reset 合起来才保证
                // 「重试」在任何失败路径下（含 open 挂死）都是真重试。
                resetKvHydrationForRetry();
                // 重新水合后（下面的 effect）会重新读 isKvHydrated() /
                // getKvHydrationError() 驱动界面：成功就进桌面，仍失败就带着新的
                // 错误详情回到这张拦截页。
                setInitAttempt((n) => n + 1);
              }}
              style={{ padding: "10px 32px", borderRadius: 20, border: "1px solid rgba(255,255,255,0.2)", background: "rgba(255,255,255,0.08)", color: "#fff", fontSize: 14, cursor: "pointer" }}
            >
              重试
            </button>
            {/* 拦截页必须给出这条路：数据库打不开时，用户唯一的诉求就是先把数据导出去。
                以前只写「重启浏览器」，等于把 /rescue 藏起来（用户实报：救援页打不开）。 */}
            <a
              href="/rescue"
              style={{ padding: "10px 20px", borderRadius: 20, border: "1px solid rgba(120,220,160,0.45)", background: "rgba(120,220,160,0.10)", color: "#a8f0c4", fontSize: 14, textDecoration: "none" }}
            >
              数据救援（只读导出）
            </a>
          </div>
          <div style={{ marginTop: 20, textAlign: "left" }}>
            <div style={{ fontSize: 11, opacity: 0.5, marginBottom: 6 }}>错误详情（发给小坊时请附上这段）</div>
            <div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, lineHeight: 1.6, wordBreak: "break-all", maxHeight: 130, overflow: "auto", padding: "8px 10px", borderRadius: 8, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.12)" }}>
              {errorText}
            </div>
            <button
              type="button"
              onClick={() => {
                const clip = navigator.clipboard;
                if (!clip?.writeText) return;
                void clip.writeText(errorText).then(() => setErrorCopied(true)).catch(() => undefined);
              }}
              style={{ marginTop: 8, padding: "6px 14px", borderRadius: 14, border: "1px solid rgba(255,255,255,0.18)", background: "transparent", color: "#e8e8ef", fontSize: 12, cursor: "pointer" }}
            >
              {errorCopied ? "已复制" : "复制错误"}
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <AccountGate>
      {/* 设置库读取失败提示条：预设/世界书/正则在另一个库里，它没读出来时聊天会
          静默退回内置预设（世界书完全不注入），而界面上一切看起来正常——这是
          最难排查的一种状态，必须显式告诉用户，并给出重试。 */}
      {settingsHydrateError ? (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            zIndex: 4001,
            padding: "8px 12px",
            fontSize: 11,
            lineHeight: 1.6,
            color: "#ffc9c9",
            background: "rgba(46,14,14,0.96)",
            borderBottom: "1px solid rgba(255,120,120,0.4)",
          }}
        >
          设置数据（预设 / 世界书 / 正则）这次没读出来，聊天会退回内置预设、世界书不会注入。
          数据仍在磁盘上，<b>不要清除站点数据</b>。
          <div style={{ marginTop: 4, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 10, opacity: 0.8, wordBreak: "break-all" }}>
            {settingsHydrateError}
          </div>
          <button
            type="button"
            onClick={() => {
              setSettingsHydrateError(null);
              // 上一次水合若卡在 open 上，_hydrating 仍是 pending：不作废它，
              // 重试时 hydrateSettingsDb 会把旧 promise 原样返回，等于什么都没做。
              resetSettingsHydrationForRetry();
              setInitAttempt((n) => n + 1);
            }}
            style={{ marginTop: 6, padding: "4px 12px", borderRadius: 12, border: "1px solid rgba(255,150,150,0.5)", background: "transparent", color: "#ffc9c9", fontSize: 11, cursor: "pointer" }}
          >
            重试读取
          </button>
        </div>
      ) : null}
      {/* 降级提示条：读不出来却什么都不说，用户会以为数据被删了，然后在空数据上
          继续操作、以为「保存成功了」。宁可难看也要说清楚。 */}
      {storageDegraded ? (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            zIndex: 4000,
            padding: "8px 12px",
            fontSize: 11,
            lineHeight: 1.6,
            color: "#ffcf8a",
            background: "rgba(38,26,10,0.96)",
            borderBottom: "1px solid rgba(255,180,80,0.35)",
          }}
        >
          本机数据库这次没读出来（浏览器底层存储报错），当前是空的临时状态：能看到界面，但这次的操作不会被保存。
          请先关掉本站其它标签页、完全退出浏览器再打开。数据仍在磁盘上，<b>不要清除站点数据</b>。
        </div>
      ) : null}
      {/* 桌面在「进入」那一刻才挂上来（见 dismissBoot），启动阶段只渲染开屏动画/锁屏：
          两边同线程跑，桌面那坨初始化会把动画拖成幻灯片。

          挂之前必须满足两个条件：desktopMounted（用户点了进入）和 hydrated
          （首屏主题预加载已有结果）。DesktopShell 里的 savedTheme / themeAssets 都是
          useState 初始化，只在首次挂载时读一次 props，提前用 null 挂上去会先按默认
          主题画一遍、等资源到位又整体换一次——表现就是"桌面已经能点了，过一会又刷新一下"。 */}
      {desktopMounted && hydrated ? (
        <main className="app-root">
          <MusicProvider>
            <LocalErrorBoundary
              label="桌面"
              hint="桌面在渲染时崩了，本地数据没有丢。可以点重试；反复出现就把控制台里的报错发给小坊。"
            >
              <DesktopShell
                initialThemeProfile={preparedDesktopTheme?.profile}
                initialThemeAssets={preparedDesktopTheme?.assets}
              />
            </LocalErrorBoundary>
            <OfflinePushRevampAnnouncement />
            <CloudBackupScheduler />
            <RealityBridgeScheduler />
            <MediaMaintenanceScheduler />
          </MusicProvider>
        </main>
      ) : null}

      {!splashDismissed ? (
        <div className="boot-curtain" data-leaving={bootLeaving ? "1" : undefined}>
          {/* 帘子里的内容一挂上就直接可见，不再等什么遮罩/揭幕时机 */}
          {splashMode !== "pending" ? (
            <div className="boot-reveal" data-ready="1">
              {splashMode === "lock" ? (
                <LockScreenView
                  wallpaperAssetId={lockWallpaperAssetId}
                  hideTopBar={bootDisplay.hideTopBar}
                  cssOverrides={bootDisplay.cssOverrides}
                  statusBarDropPx={bootDisplay.statusBarDropPx}
                  onUnlock={dismissBoot}
                />
              ) : (
                <SplashScreen ready={hydrated} onEnter={dismissBoot} />
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </AccountGate>
  );
}
