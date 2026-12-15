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
  // 顶部栏的淡入淡出走 CSS 过渡（styles/phone-native-ui.css 的 --nv-header-progress）。
  // 但首帧那次「默认 collapsed → 量出来是 expanded」也会被浏览器当成一次变化去
  // 播动画，刚打开设置页时会看到顶部栏自己淡出一下。所以量完第一帧才把过渡打开。
  const [largeTitleAnimated, setLargeTitleAnimated] = useState(false);

  // 外部传进来的 ref 还要照常赋值（设置页要用它 scrollTo）
  const setBodyNode = useCallback((node: HTMLDivElement | null) => {
    bodyNodeRef.current = node;
    if (typeof bodyRef === "function") bodyRef(node);
    else if (bodyRef) (bodyRef as { current: HTMLDivElement | null }).current = node;
  }, [bodyRef]);

  // 判定只看「滚动量」：expanded 时 .page-body 的 padding-top 会削掉顶部栏那
  // 42px（让大字标题顶上去），几何位置跟着变；要是拿「标题离容器顶部还有多少
  // px」当判据，收/放会互相触发来回翻（收 → padding 变 → 又不满足了 → 放 → …）。
  // scrollTop 不受这条 padding 影响，再给「收 / 放」各一个阈值留出滞回就稳了。
  //
  // 性能：这条判定挂在 scroll（rAF 节流）上、且每次渲染后还会补量一次，
  // 所以里面不能有 getComputedStyle——那会强制样式重算 + 布局，手机上一滚就掉帧。
  // 顶部栏那 42px 是固定量，挂载时读一次记在 ref 里即可。
  const headerContentHeightRef = useRef(42);
  // 用 ref 存当前状态：measureLargeTitle 就不必依赖 state，滚动监听的 effect
  // 也不会每次收/放都拆了重挂（拆挂之间那一帧的滚动会被漏掉）。
  const collapsedRef = useRef(true);

  const measureLargeTitle = useCallback(() => {
    const body = bodyNodeRef.current;
    if (!body) return;
    const large = body.querySelector<HTMLElement>(".nv-large-title");
    // 没有大字标题的页面（各子页）：顶部栏常驻
    if (!large) {
      if (!collapsedRef.current) {
        collapsedRef.current = true;
        setLargeTitleCollapsed(true);
      }
      return;
    }
    const headerHeight = headerContentHeightRef.current;
    const scrollTop = body.scrollTop;
    const gap = large.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
    // 归一到 expanded 状态下的「内容坐标」：collapsed 时 padding-top 多算了 headerHeight
    const base = gap + scrollTop - (collapsedRef.current ? headerHeight : 0);
    // EARLY：提前量。不让顶部栏等到大字**完全**滚没了才出现——在标题还剩一小截
    // 露在页头下沿的时候就切状态，配合 CSS 那 0.3s 的进度过渡，两件事重叠着发生，
    // 看起来是「大字往上走、顶栏顺着淡进来」，而不是先消失再蹦出来。
    const EARLY = 24;
    if (collapsedRef.current) {
      // 已经收起：往回滚过阈值（再多留一个 headerHeight 的余量）才重新展开
      if (scrollTop <= Math.max(base - EARLY - headerHeight, 0)) {
        collapsedRef.current = false;
        setLargeTitleCollapsed(false);
      }
    } else if (scrollTop >= Math.max(base - EARLY, 0)) {
      collapsedRef.current = true;
      setLargeTitleCollapsed(true);
    }
  }, []);

  useLayoutEffect(() => {
    if (!largeTitleHeader) return;
    const body = bodyNodeRef.current;
    if (!body) return;
    // 顶部栏高度只在这里读一次（getComputedStyle 会强制样式重算，不能放进滚动回调）
    const measured = parseFloat(
      getComputedStyle(body).getPropertyValue("--page-header-content-height"),
    );
    if (Number.isFinite(measured) && measured > 0) headerContentHeightRef.current = measured;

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

  // 首帧量完之后才允许过渡（见上面 largeTitleAnimated 的说明）
  useEffect(() => {
    if (!largeTitleHeader) return;
    const id = window.requestAnimationFrame(() => setLargeTitleAnimated(true));
    return () => window.cancelAnimationFrame(id);
  }, [largeTitleHeader]);

  // 每次渲染后补量一次：主页 ↔ 子页切换时内容换了、滚动位置未必触发 scroll 事件
  useLayoutEffect(() => {
    if (largeTitleHeader) measureLargeTitle();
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
      className={`page-shell ${isNative ? "nv-shell" : ""} ${className ?? ""}`}
      data-large-title={largeTitleHeader ? (largeTitleCollapsed ? "collapsed" : "expanded") : undefined}
      data-large-title-animated={largeTitleHeader && largeTitleAnimated ? "1" : undefined}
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
