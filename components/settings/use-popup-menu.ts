"use client";

import { useEffect, type RefObject } from "react";

/**
 * 顶部栏「⋯」下拉菜单的收起逻辑：点菜单外任一位置、或按 Esc 都关掉。
 *
 * 挂在菜单按钮外面的包裹层 ref 上：包裹层以内（按钮 + 面板）不处理，
 * 所以点按钮仍然是 toggle、点菜单项由菜单项自己负责关闭。
 */
export function usePopupMenu(
    open: boolean,
    onClose: () => void,
    ref: RefObject<HTMLElement | null>,
) {
    useEffect(() => {
        if (!open) return;

        const handlePointerDown = (event: Event) => {
            const host = ref.current;
            if (!host) return;
            const target = event.target;
            if (target instanceof Node && host.contains(target)) return;
            onClose();
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") onClose();
        };

        // 捕获阶段监听：菜单项自己的 stopPropagation 挡不住这里
        document.addEventListener("pointerdown", handlePointerDown, true);
        document.addEventListener("keydown", handleKeyDown, true);
        return () => {
            document.removeEventListener("pointerdown", handlePointerDown, true);
            document.removeEventListener("keydown", handleKeyDown, true);
        };
    }, [open, onClose, ref]);
}
