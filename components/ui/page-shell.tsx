"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { ChevronLeft } from "lucide-react";

import { registerBackLayer } from "@/lib/back-navigation";

/**
 * 把本页的返回动作接进全局返回栈：系统返回手势 / 浏览器后退会先退这一层，
 * 走的是和点左上角返回箭头完全相同的逻辑。
 */
function usePageBackLayer(onBack: (() => void) | undefined): void {
  const onBackRef = useRef(onBack);

  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);

  // 只在「有没有返回动作」真正变化时注册/注销，页面间切换不会把栈越堆越深
  const enabled = typeof onBack === "function";

  useEffect(() => {
    if (!enabled) return;
    return registerBackLayer(() => {
      onBackRef.current?.();
    });
  }, [enabled]);
}

type PageShellProps = {
  title?: ReactNode;
  onBack?: () => void;
  leftAction?: ReactNode;
  rightAction?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  bodyRef?: Ref<HTMLDivElement>;
  /**
   * 页头风格。
   *  default：原样（返回键是纯图标方块，标题居中）。
   *  native ：设置 / 外观这类系统页面用——返回键与标题连排、系统蓝；
   *           没有标题时返回键自己显示「返回」两字，有标题时显示成「‹ 数据管理」。
   * 样式见 styles/phone-native-ui.css。
   */
  headerStyle?: "default" | "native";
  /**
   * 大标题页头（iOS 风格）。
   * 页内如果有贴在内容顶部的大字标题（.nv-large-title），启动后默认把顶部栏的
   * 返回键 / 标题 / 右侧按钮全部藏起来，只留大字标题；等大字标题滚出可视区后
   * 顶部栏才淡入。没有大字标题的页面（子页）顶部栏照常常驻，不受影响。
   */
  largeTitleHeader?: boolean;
};

export function PageShell({
  title = "",
  onBack,
  leftAction,
  rightAction,
  children,
  footer,
  className,
  bodyRef,
  headerStyle = "default",
  largeTitleHeader = false,
}: PageShellProps) {
  usePageBackLayer(onBack);

  const isNative = headerStyle === "native";
  // 空标题（"" / null / undefined / false）视作「没有标题」：
  // native 页头这时让返回键自带「返回」文案，免得只剩一个孤零零的箭头。
  const hasTitle = !(title === undefined || title === null || title === "" || title === false);

  // ── 大标题页头 ──
  // 页面主体是独立滚动容器（.page-body），顶部栏不跟着滚。按「大字标题的底边
  // 被滚到了什么位置」算出一个 0→1 的进度，直接写进 --nv-header-progress：
  //   0 = 大字标题还在顶部 → 顶部栏整条透明，也不占那 42px 高度；
  //   1 = 大字标题已经滚出去 → 顶部栏完全显示，42px 也留出来。
  //
  // 进度是跟着滚动逐帧算出来的，CSS 侧不再有 transition。之前用「0/1 两挡 +
  // CSS 过渡」的写法有个副作用：点进子页时进度要从 0 过渡到 1，于是先看到
  // 「子页内容置顶 → 顶部栏淡入 → 内容又被 padding 推下去」。现在切页那一次
  // 计算直接把进度落在正确值上，瞬时完成，只有滚动才有连续变化。
  const shellNodeRef = useRef<HTMLDivElement | null>(null);
  const bodyNodeRef = useRef<HTMLDivElement | null>(null);
  // 顶部栏那 42px 是固定量：挂载时读一次记下来（getComputedStyle 会强制样式
  // 重算 + 布局，绝不能放进滚动回调里）
  const headerContentHeightRef = useRef(42);
  const headerProgressRef = useRef(1);

  // 外部传进来的 ref 还要照常赋值（设置页要用它 scrollTo）
  const setBodyNode = useCallback((node: HTMLDivElement | null) => {
    bodyNodeRef.current = node;
    if (typeof bodyRef === "function") bodyRef(node);
    else if (bodyRef) (bodyRef as { current: HTMLDivElement | null }).current = node;
  }, [bodyRef]);

  const applyHeaderProgress = useCallback(() => {
    const body = bodyNodeRef.current;
    const shell = shellNodeRef.current;
    if (!body || !shell) return;
    const large = body.querySelector<HTMLElement>(".nv-large-title");

    let progress = 1;
    if (large) {
      const headerHeight = headerContentHeightRef.current;
      const scrollTop = body.scrollTop;
      const gap = large.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
      // 归一到「进度 = 1」时的内容坐标：padding-top 里那 headerHeight × 进度 是会
      // 变的，减掉它，base 才是与当前进度无关的定值（否则会自激来回翻）。
      const base = gap + scrollTop - headerProgressRef.current * headerHeight;
      // EARLY：提前量 —— 不等大字完全滚没就开始淡入，两件事重叠着发生，
      // 看起来是「大字往上走、顶栏顺着淡进来」，而不是先消失再蹦出来。
      const EARLY = 24;
      // FADE：淡入走过的滚动距离（px）。这段距离内进度从 0 线性走到 1。
      const FADE = 36;
      const end = Math.max(base - EARLY, 0);
      const start = Math.max(end - FADE, 0);
      if (scrollTop <= start) progress = 0;
      else if (scrollTop >= end) progress = 1;
      else progress = (scrollTop - start) / (end - start);
    }

    headerProgressRef.current = progress;
    shell.style.setProperty("--nv-header-progress", String(progress));
    // 顶部栏完全看不见时让它不接收点击（不然会挡住下面的大字标题）
    if (progress <= 0) shell.setAttribute("data-large-title", "expanded");
    else shell.removeAttribute("data-large-title");
  }, []);

  useLayoutEffect(() => {
    if (!largeTitleHeader) return;
    const body = bodyNodeRef.current;
    if (!body) return;
    const measured = parseFloat(
      getComputedStyle(body).getPropertyValue("--page-header-content-height"),
    );
    if (Number.isFinite(measured) && measured > 0) headerContentHeightRef.current = measured;

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        applyHeaderProgress();
      });
    };
    applyHeaderProgress();
    body.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      body.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [largeTitleHeader, applyHeaderProgress]);

  // 每次渲染后补算一次：主页 ↔ 子页切换时内容换了、滚动位置未必触发 scroll 事件。
  // 用 useLayoutEffect 保证在浏览器绘制前就把进度写对（切页不会闪一下）。
  useLayoutEffect(() => {
    if (largeTitleHeader) applyHeaderProgress();
  });

  // 点大字标题 = 点返回（同一个 onBack）。
  // 用事件委托挂在滚动容器上：各页面只要写 <h2 class="nv-large-title"> 就自动
  // 获得这个行为，标题本身不用管事件。expanded 时顶部栏整条让位了，所以那一屏
  // 的返回入口就是这块大字（否则只剩看不见的箭头和侧滑）。
  useEffect(() => {
    if (!largeTitleHeader || !onBack) return;
    const body = bodyNodeRef.current;
    if (!body) return;

    // 点击：在点击时才去找 .nv-large-title（不在挂载时抓死节点），
    // 这样主页 ↔ 子页切换、标题重新渲染都不需要重新挂监听。
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest || !target.closest(".nv-large-title")) return;
      onBack();
    };
    body.addEventListener("click", onClick);

    // 键盘同样可用：role / tabIndex / aria-label 补上，Enter、空格也能触发
    const large = body.querySelector<HTMLElement>(".nv-large-title");
    const onKey = (event: KeyboardEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      if (!event.target.classList.contains("nv-large-title")) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onBack();
    };
    if (large) {
      large.setAttribute("role", "button");
      large.setAttribute("tabindex", "0");
      large.setAttribute(
        "aria-label",
        `${typeof title === "string" && title ? title : "当前页"}：返回`,
      );
      large.addEventListener("keydown", onKey);
    }

    return () => {
      body.removeEventListener("click", onClick);
      large?.removeEventListener("keydown", onKey);
    };
  }, [largeTitleHeader, onBack, title]);

  return (
    <div
      ref={shellNodeRef}
      className={`page-shell ${isNative ? "nv-shell" : ""} ${className ?? ""}`}
      // data-large-title-mode：这个页壳启用了「大标题页头」，CSS 靠它挂进度相关的规则。
      // data-large-title（顶部栏是否让位）与 --nv-header-progress 都由
      // applyHeaderProgress 直接写在 DOM 上 —— 滚动时逐帧改，走 React state
      // 每帧重渲染太费；React 不声明它们，重渲染时也就不会覆盖掉。
      data-large-title-mode={largeTitleHeader ? "1" : undefined}
    >
      <header className="page-header" data-ui="header">
        <div className="page-header-safe-area" />
        <div className="page-header-content">
          {onBack ? (
            // native 页头：标题直接放进返回键里，整块「‹ 标题」是一个可点区域，
            // 点箭头、点标题、点中间的空隙都能返回（只认箭头那一小块太反直觉）。
            <button className="page-back-btn" type="button" onClick={onBack} aria-label="返回">
              <ChevronLeft size={isNative ? 22 : 24} strokeWidth={isNative ? 2.2 : 1.5} />
              {isNative && !hasTitle ? <span className="page-back-text">返回</span> : null}
              {isNative && hasTitle ? <span className="page-title">{title}</span> : null}
            </button>
          ) : leftAction ? (
            <span>{leftAction}</span>
          ) : (
            <span style={{ width: 40 }} />
          )}
          {/* 标题已经被收进返回键时不再重复渲染（默认页头的居中标题保持原位） */}
          {isNative && onBack && hasTitle ? null : <span className="page-title">{title}</span>}
          <span className="page-header-right">{rightAction ?? <span style={{ width: 40 }} />}</span>
        </div>
      </header>
      <div ref={setBodyNode} className="page-body" data-ui="body">
        {children}
      </div>
      {footer}
    </div>
  );
}

/**
 * Floating overlay header for canvas-style pages (e.g. character page).
 * Uses absolute positioning + pointer-events-none so the canvas beneath
 * remains interactive. The back button uses pointer-events-auto.
 */
type PageOverlayHeaderProps = {
  title: ReactNode;
  onBack: () => void;
  rightAction?: ReactNode;
  className?: string;
};

export function PageOverlayHeader({ title, onBack, rightAction, className }: PageOverlayHeaderProps) {
  usePageBackLayer(onBack);

  return (
    <header className={`page-header pointer-events-none absolute top-0 left-0 right-0 z-10 ${className ?? ""}`}>
      <div className="page-header-safe-area" />
      <div className="page-header-content">
        <button className="page-back-btn pointer-events-auto" type="button" onClick={onBack} aria-label="返回">
          <ChevronLeft size={24} strokeWidth={1.5} />
        </button>
        <span className="page-title">{title}</span>
        <span className="page-header-right pointer-events-auto">{rightAction ?? <span style={{ width: 40 }} />}</span>
      </div>
    </header>
  );
}
