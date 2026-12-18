"use client";

// 桌面文字 / 组件（套件）配色随壁纸明暗自适应。
//
// 状态栏那套（lib/bg-tone.ts 的 updateStatusBarTone）只反「状态栏」那一行文字；
// 桌面图标标签和桌面组件的颜色在 styles/tokens.css 里是写死的常量：
//   --c-home-label  桌面图标标签文字
//   --c-home-text  组件主文字（大号数字 / 正文）
//   --c-home-sub    组件辅文字（日期 / 标签 / 提示）
//   --c-home-card   组件底色
//   --c-home-glass  组件毛玻璃底色
//   --c-home-border 组件分割线 / 边框
//   --c-home-pink   组件装饰粉（心形 / 引号 / 符号）
// 这里按当前壁纸的亮度，在上面那套「浅壁纸 → 深字」和下面这套「深壁纸 → 浅字」之间切换。
//
// 变量直接写在 .phone-shell 的内联样式上：它比 :root（tokens.css 的默认值、
// 以及外观里 cssOverrides 注入的 :root 覆盖）更靠近元素一层，所以开着开关时
// 自适应结果优先；关掉时 removeProperty 全部撤掉，回落到默认值 / 用户自己的 CSS。

import { detectElementTone } from "@/lib/bg-tone";

/** light = 浅色壁纸（配深字）；dark = 深色壁纸（配浅字） */
export type HomeTone = "light" | "dark";

export const HOME_TONE_VARS: Record<HomeTone, Record<string, string>> = {
  light: {
    "--c-home-label": "#4A4A4A",
    "--c-home-text": "rgba(0, 0, 0, 0.65)",
    "--c-home-sub": "rgba(0, 0, 0, 0.35)",
    "--c-home-card": "rgba(255, 255, 255, 0.01)",
    "--c-home-glass": "rgba(255, 255, 255, 0.3)",
    "--c-home-border": "rgba(0, 0, 0, 0.06)",
    "--c-home-pink": "rgba(255, 160, 175, 0.5)",
  },
  dark: {
    "--c-home-label": "rgba(255, 255, 255, 0.94)",
    "--c-home-text": "rgba(255, 255, 255, 0.9)",
    "--c-home-sub": "rgba(255, 255, 255, 0.58)",
    "--c-home-card": "rgba(255, 255, 255, 0.16)",
    "--c-home-glass": "rgba(255, 255, 255, 0.2)",
    "--c-home-border": "rgba(255, 255, 255, 0.2)",
    "--c-home-pink": "rgba(255, 190, 205, 0.62)",
  },
};

const HOME_TONE_VAR_KEYS = Object.keys(HOME_TONE_VARS.light);

/** 把某一套配色写到 shell 上，并打上 data-home-tone 方便自定义 CSS 挂钩。 */
export function applyHomeTone(shell: HTMLElement, tone: HomeTone): void {
  const vars = HOME_TONE_VARS[tone];
  for (const key of HOME_TONE_VAR_KEYS) {
    shell.style.setProperty(key, vars[key]);
  }
  shell.dataset.homeTone = tone;
}

/** 关掉自适应：撤掉写上去的变量，回落到 tokens.css 默认值 / 用户自己的 CSS。 */
export function clearHomeTone(shell: HTMLElement): void {
  for (const key of HOME_TONE_VAR_KEYS) {
    shell.style.removeProperty(key);
  }
  delete shell.dataset.homeTone;
}

/**
 * 采样桌面壁纸（.phone-wallpaper）的明暗。
 * 采全图而不是只看顶部：桌面文字和组件铺满整屏，按整屏平均亮度判断更准。
 * 壁纸上的透明度蒙层（壁纸不透明度 < 100 时那层白）由 detectElementTone 一并合成。
 * 采不到（没有壁纸元素 / 图片还没解出来）返回 null，调用方保持现状即可。
 */
export async function detectWallpaperTone(shell: HTMLElement): Promise<HomeTone | null> {
  const wallpaper = shell.querySelector<HTMLElement>(".phone-wallpaper");
  if (!wallpaper) return null;
  try {
    return await detectElementTone(wallpaper, 1);
  } catch {
    return null;
  }
}
