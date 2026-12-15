"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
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
  // 页面主体是独立滚动容器（.page-body），顶部栏不跟着滚，所以只要判断
  // 大字标题的底边有没有被滚到容器上沿之外：滚出去了 → 顶部栏显示。
  const bodyNodeRef = useRef<HTMLDivElement | null>(null);
  const [largeTitleCollapsed, setLargeTitleCollapsed] = useState(true);

  // 外部传进来的 ref 还要照常赋值（设置页要用它 scrollTo）
  const setBodyNode = useCallback((node: HTMLDivElement | null) => {
    bodyNodeRef.current = node;
    if (typeof bodyRef === "function") bodyRef(node);
    else if (bodyRef) (bodyRef as { current: HTMLDivElement | null }).current = node;
  }, [bodyRef]);

  const measureLargeTitle = useCallback(() => {
    const body = bodyNodeRef.current;
    if (!body) return;
    const large = body.querySelector<HTMLElement>(".nv-large-title");
    // 没有大字标题的页面（各子页）：顶部栏常驻
    if (!large) {
      setLargeTitleCollapsed(true);
      return;
    }
    const gap = large.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
    setLargeTitleCollapsed(gap <= 8);
  }, []);

  useLayoutEffect(() => {
    if (!largeTitleHeader) return;
    const body = bodyNodeRef.current;
    if (!body) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measureLargeTitle();
      });
    };
    measureLargeTitle();
    body.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      body.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [largeTitleHeader, measureLargeTitle]);

  // 每次渲染后补量一次：主页 ↔ 子页切换时内容换了、滚动位置未必触发 scroll 事件
  useLayoutEffect(() => {
    if (largeTitleHeader) measureLargeTitle();
  });

  return (
    <div
      className={`page-shell ${isNative ? "nv-shell" : ""} ${className ?? ""}`}
      data-large-title={largeTitleHeader ? (largeTitleCollapsed ? "collapsed" : "expanded") : undefined}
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
