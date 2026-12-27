"use client";

import { useRef, type PointerEvent as ReactPointerEvent } from "react";

/** 面板「往下拖就收起」的手势，挂在面板的把手 / 顶栏上。
 *
 *  - 只从把手、顶栏起手：下面的内容区要留给滚动，从那儿起手会跟列表抢手势；
 *  - 拖的时候直接写元素的 transform，不走 React state —— 阅读器那棵树很大，
 *    每一帧 pointermove 都 setState 会重渲染整棵树，手指还没松就先卡了；
 *  - 竖直位移超过阈值（默认 96px，面板矮的时候取面板高度的 1/4）就收起，
 *    没拖够就弹回原位；
 *  - 先横向划（横位移比竖的大）当误触，直接放弃跟踪，交给页面自己的手势。 */
export function useSheetDragClose(
    getPanel: () => HTMLElement | null,
    onClose: () => void,
    threshold = 96,
) {
    const drag = useRef<{ id: number; x: number; y: number; axis: "none" | "x" | "y" } | null>(null);

    const applyOffset = (dy: number) => {
        const el = getPanel();
        if (!el) return;
        // 进场动画（reading-sheet-in）fill 是 both，会盖住行内 transform，拖之前先关掉。
        // 之后一直保持 none：不然恢复成动画名会再播一遍「从底部滑上来」。
        el.style.animation = "none";
        el.style.transition = "none";
        el.style.transform = `translateY(${dy}px)`;
    };

    const settleBack = () => {
        const el = getPanel();
        if (!el) return;
        el.style.transition = "transform 0.22s cubic-bezier(0.22, 0.68, 0.35, 1)";
        el.style.transform = "";
    };

    const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
        // 鼠标只认左键，触屏 / 手写笔都算
        if (e.pointerType === "mouse" && e.button !== 0) return;
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: "none" };
    };

    const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
        const state = drag.current;
        if (!state || state.id !== e.pointerId) return;
        const dx = e.clientX - state.x;
        const dy = e.clientY - state.y;
        if (state.axis === "none") {
            // 手指刚放上去会有几 px 抖动，先看方向再决定跟不跟
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            state.axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
            if (state.axis === "x") {
                drag.current = null;
                return;
            }
            e.currentTarget.setPointerCapture(e.pointerId);
        }
        applyOffset(Math.max(0, dy));
    };

    const finish = (e: ReactPointerEvent<HTMLElement>) => {
        const state = drag.current;
        if (!state || state.id !== e.pointerId) return;
        drag.current = null;
        const el = getPanel();
        if (!el) return;
        // 拖出屏幕外再松手，clientY 会比面板高还大，钳回 0 起算
        const dy = Math.max(0, e.clientY - state.y);
        const limit = Math.min(threshold, el.offsetHeight * 0.25);
        if (state.axis === "y" && dy > limit) {
            onClose();
            return;
        }
        if (state.axis === "y") settleBack();
    };

    return {
        onPointerDown,
        onPointerMove,
        onPointerUp: finish,
        onPointerCancel: finish,
    };
}
