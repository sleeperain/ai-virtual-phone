"use client";

import { useEffect, useRef, type ReactNode, type Ref } from "react";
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
}: PageShellProps) {
  usePageBackLayer(onBack);

  const isNative = headerStyle === "native";
  // 空标题（"" / null / undefined / false）视作「没有标题」：
  // native 页头这时让返回键自带「返回」文案，免得只剩一个孤零零的箭头。
  const hasTitle = !(title === undefined || title === null || title === "" || title === false);

  return (
    <div className={`page-shell ${isNative ? "nv-shell" : ""} ${className ?? ""}`}>
      <header className="page-header" data-ui="header">
        <div className="page-header-safe-area" />
        <div className="page-header-content">
          {onBack ? (
            <button className="page-back-btn" type="button" onClick={onBack} aria-label="返回">
              <ChevronLeft size={isNative ? 22 : 24} strokeWidth={isNative ? 2.2 : 1.5} />
              {isNative && !hasTitle ? <span className="page-back-text">返回</span> : null}
            </button>
          ) : leftAction ? (
            <span>{leftAction}</span>
          ) : (
            <span style={{ width: 40 }} />
          )}
          <span className="page-title">{title}</span>
          <span className="page-header-right">{rightAction ?? <span style={{ width: 40 }} />}</span>
        </div>
      </header>
      <div ref={bodyRef} className="page-body" data-ui="body">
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
