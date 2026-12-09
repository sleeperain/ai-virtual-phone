// 桌面组件的显示偏好（目前只有一项：隐藏组件下方那行标签）。
//
// 为什么不塞进 ThemeProfile.cssOverrides：那是「主题」的一部分，导入/重置主题会连带
// 改动它；而「要不要看到组件名字」是使用习惯，跟换不换壁纸无关，所以单独一个键，
// 走自己的广播事件——桌面上的 WidgetRenderer 用 useSyncExternalStore 订阅它，
// 开关一拨立刻生效，不需要等主题重渲染。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const STORAGE_KEY = "ai_phone_widget_display_v1";
registerKvMigration(STORAGE_KEY);

export type WidgetDisplaySettings = {
    /** 隐藏桌面组件下方那行文字（默认的 widgets，以及组件名） */
    hideLabel: boolean;
};

const DEFAULT_SETTINGS: WidgetDisplaySettings = { hideLabel: false };

/** 设置变更广播：桌面组件靠它重新判断要不要渲染文字 */
export const WIDGET_DISPLAY_UPDATED_EVENT = "widget-display-settings-updated";

// getSnapshot 必须返回稳定引用，否则 useSyncExternalStore 会判定每次都变了而无限重渲染
let _cache: WidgetDisplaySettings | null = null;

export function getWidgetDisplaySettings(): WidgetDisplaySettings {
    if (_cache) return _cache;
    let next = DEFAULT_SETTINGS;
    if (typeof window !== "undefined") {
        try {
            const raw = kvGet(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw) as Partial<WidgetDisplaySettings> | null;
                if (parsed && typeof parsed === "object") {
                    // 老数据/损坏数据一律按「显示」处理
                    next = { hideLabel: parsed.hideLabel === true };
                }
            }
        } catch {
            next = DEFAULT_SETTINGS;
        }
    }
    _cache = next;
    return next;
}

export function saveWidgetDisplaySettings(patch: Partial<WidgetDisplaySettings>): WidgetDisplaySettings {
    const next: WidgetDisplaySettings = { ...getWidgetDisplaySettings(), ...patch };
    _cache = next;
    if (typeof window !== "undefined") {
        try {
            kvSet(STORAGE_KEY, JSON.stringify(next));
        } catch {
            // 存储写不进也不影响本次会话的即时效果
        }
        window.dispatchEvent(new CustomEvent(WIDGET_DISPLAY_UPDATED_EVENT));
    }
    return next;
}

export function subscribeWidgetDisplaySettings(listener: () => void): () => void {
    if (typeof window === "undefined") return () => { };
    window.addEventListener(WIDGET_DISPLAY_UPDATED_EVENT, listener);
    return () => window.removeEventListener(WIDGET_DISPLAY_UPDATED_EVENT, listener);
}
