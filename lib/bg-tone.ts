type RgbColor = { r: number; g: number; b: number };
type CssColor = RgbColor & { a: number };

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseCssColor(value: string): CssColor | null {
  const normalized = value.trim();
  const commaRgb = normalized.match(
    /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i,
  );
  const spaceRgb = normalized.match(
    /rgba?\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+%?))?\s*\)/i,
  );
  const rgb = commaRgb || spaceRgb;
  if (rgb) {
    const rawAlpha = rgb[4];
    const alpha = rawAlpha?.endsWith("%")
      ? Number(rawAlpha.slice(0, -1)) / 100
      : Number(rawAlpha ?? 1);
    return {
      r: clampChannel(Number(rgb[1])),
      g: clampChannel(Number(rgb[2])),
      b: clampChannel(Number(rgb[3])),
      a: Math.max(0, Math.min(1, alpha)),
    };
  }

  const srgb = normalized.match(
    /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)/i,
  );
  if (srgb) {
    const rawAlpha = srgb[4];
    const alpha = rawAlpha?.endsWith("%")
      ? Number(rawAlpha.slice(0, -1)) / 100
      : Number(rawAlpha ?? 1);
    return {
      r: clampChannel(Number(srgb[1]) * 255),
      g: clampChannel(Number(srgb[2]) * 255),
      b: clampChannel(Number(srgb[3]) * 255),
      a: Math.max(0, Math.min(1, alpha)),
    };
  }

  const hex = normalized.match(/^#([\da-f]{3,8})$/i)?.[1];
  if (!hex) return null;
  const expanded = hex.length <= 4
    ? hex.split("").map((part) => part + part).join("")
    : hex;
  return {
    r: parseInt(expanded.slice(0, 2), 16),
    g: parseInt(expanded.slice(2, 4), 16),
    b: parseInt(expanded.slice(4, 6), 16),
    a: expanded.length >= 8 ? parseInt(expanded.slice(6, 8), 16) / 255 : 1,
  };
}

function colorBrightness(color: RgbColor): number {
  return 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
}

function composite(foreground: CssColor, background: RgbColor): RgbColor {
  return {
    r: foreground.r * foreground.a + background.r * (1 - foreground.a),
    g: foreground.g * foreground.a + background.g * (1 - foreground.a),
    b: foreground.b * foreground.a + background.b * (1 - foreground.a),
  };
}

function toHex(color: RgbColor): string {
  return `#${[color.r, color.g, color.b]
    .map((channel) => clampChannel(channel).toString(16).padStart(2, "0"))
    .join("")}`;
}

function firstBackgroundImageUrl(backgroundImage: string): string | null {
  return backgroundImage.match(/url\(\s*["']?(.+?)["']?\s*\)/i)?.[1] || null;
}

function firstGradientColor(backgroundImage: string): CssColor | null {
  if (!/(?:linear|radial)-gradient\(/i.test(backgroundImage)) return null;
  const gradient = backgroundImage.match(/rgba?\([^)]*\)|#[\da-f]{3,8}/i)?.[0];
  return gradient ? parseCssColor(gradient) : null;
}

// ── 采样缓存 ──
// 壁纸是一条 data URL（整张图几 MB）。每采一次颜色都要 new Image() 把整张图解码进内存，
// 而同一张壁纸会被反复问：状态栏每次切 App / App 内 DOM 变化都采一遍（120ms 防抖后），
// 桌面配色自适应（桌面文字 / 组件随壁纸明暗自适应）又拿同一个地址采整张图。
// 以前每次都重新解码，而且「上部 40%」和「整张」还各解一遍：安卓 Chrome 上就是一次
// 几百毫秒的主线程卡顿；切后台回来浏览器已把解码结果丢掉，回来还得再解一次，
// 表现就是「放一会儿回来格外卡、还容易崩」。
// 现在一张图只解码一次，缓存 50×50 的像素（约 10KB），不同采样范围都从这份像素算。
const SAMPLE_SIDE = 50;
const SAMPLE_CACHE_LIMIT = 3;
const samplePixelsByUrl = new Map<string, Promise<Uint8ClampedArray | null>>();

function loadSamplePixels(url: string): Promise<Uint8ClampedArray | null> {
  const cached = samplePixelsByUrl.get(url);
  if (cached) return cached;
  const pending = loadSamplePixelsUncached(url);
  samplePixelsByUrl.set(url, pending);
  while (samplePixelsByUrl.size > SAMPLE_CACHE_LIMIT) {
    const oldest = samplePixelsByUrl.keys().next().value;
    if (oldest === undefined) break;
    samplePixelsByUrl.delete(oldest);
  }
  return pending;
}

function loadSamplePixelsUncached(url: string): Promise<Uint8ClampedArray | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = SAMPLE_SIDE;
      canvas.height = SAMPLE_SIDE;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(null); return; }
      ctx.drawImage(img, 0, 0, SAMPLE_SIDE, SAMPLE_SIDE);
      try {
        resolve(ctx.getImageData(0, 0, SAMPLE_SIDE, SAMPLE_SIDE).data);
      } catch {
        // 跨域图片会污染画布，读不出来就按「采不到」处理
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** 用缓存像素按比例算平均色：sampleRatio = 1 是整张，0.4 只看上部 40%。 */
function averageSamplePixels(pixels: Uint8ClampedArray, sampleRatio: number): RgbColor | null {
  const sampleRows = Math.max(1, Math.min(SAMPLE_SIDE, Math.round(SAMPLE_SIDE * sampleRatio)));
  const end = Math.min(pixels.length, sampleRows * SAMPLE_SIDE * 4);
  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;
  for (let i = 0; i < end; i += 4) {
    const alpha = pixels[i + 3] / 255;
    red += (pixels[i] * alpha) + (255 * (1 - alpha));
    green += (pixels[i + 1] * alpha) + (255 * (1 - alpha));
    blue += (pixels[i + 2] * alpha) + (255 * (1 - alpha));
    weight += 1;
  }
  return weight > 0 ? { r: red / weight, g: green / weight, b: blue / weight } : null;
}

/**
 * 采样图片的平均颜色。
 * sampleRatio 默认 0.4 → 只看上部 40%（状态栏所在位置）；
 * 传 1 采全图（桌面文字 / 组件随壁纸配色用）。
 * 同一张图只解码一次，之后换采样范围直接复用缓存像素。
 */
async function sampleImageColor(url: string, sampleRatio = 0.4): Promise<RgbColor | null> {
  const pixels = await loadSamplePixels(url);
  if (!pixels) return null;
  return averageSamplePixels(pixels, sampleRatio);
}

/** 保留亮度检测 API，供旧调用方使用。 */
export async function detectImageBrightness(url: string): Promise<"light" | "dark"> {
  const color = await sampleImageColor(url);
  return colorBrightness(color || { r: 248, g: 247, b: 242 }) < 128 ? "dark" : "light";
}

/** 采样区域（按图片宽高的 0~1 比例给出）。用于「压在图上那一行字」按背景选深浅色。 */
export type SampleRegion = { x0: number; y0: number; x1: number; y1: number };

/** 用缓存像素按比例矩形算平均色（透明像素先合成到白底上）。 */
function averageSamplePixelsInRegion(pixels: Uint8ClampedArray, region: SampleRegion): RgbColor | null {
  const toIndex = (v: number) => Math.max(0, Math.min(SAMPLE_SIDE, Math.round(v * SAMPLE_SIDE)));
  const x0 = Math.min(SAMPLE_SIDE - 1, toIndex(region.x0));
  const y0 = Math.min(SAMPLE_SIDE - 1, toIndex(region.y0));
  const x1 = Math.max(x0 + 1, toIndex(region.x1));
  const y1 = Math.max(y0 + 1, toIndex(region.y1));
  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * SAMPLE_SIDE + x) * 4;
      if (i + 3 >= pixels.length) continue;
      const alpha = pixels[i + 3] / 255;
      red += (pixels[i] * alpha) + (255 * (1 - alpha));
      green += (pixels[i + 1] * alpha) + (255 * (1 - alpha));
      blue += (pixels[i + 2] * alpha) + (255 * (1 - alpha));
      weight += 1;
    }
  }
  return weight > 0 ? { r: red / weight, g: green / weight, b: blue / weight } : null;
}

/**
 * 采样图片某一区域的明暗。
 * 返回 "light" = 该区域偏亮（上面压深字），"dark" = 偏暗（上面压浅字）；
 * 采不到（跨域图片污染画布 / 解码失败）返回 null，调用方保持原样即可。
 * 与 sampleImageColor 共用同一份缓存像素，同一张图只解码一次。
 */
export async function detectImageRegionTone(
  url: string,
  region: SampleRegion = { x0: 0, y0: 0, x1: 1, y1: 1 },
): Promise<"light" | "dark" | null> {
  const pixels = await loadSamplePixels(url);
  if (!pixels) return null;
  const color = averageSamplePixelsInRegion(pixels, region);
  if (!color) return null;
  return colorBrightness(color) < 128 ? "dark" : "light";
}

/**
 * 检测任意 DOM 元素的视觉背景颜色。
 * 依次检查 background-image（URL）和 background-color。
 */
async function detectElementColor(el: HTMLElement, sampleRatio = 0.4): Promise<RgbColor | null> {
  const style = getComputedStyle(el);
  const backgroundColor = parseCssColor(style.backgroundColor);
  const solidBackground = backgroundColor && backgroundColor.a > 0
    ? composite(backgroundColor, { r: 255, g: 255, b: 255 })
    : null;

  // 1. 优先检测背景图片
  const bgImage = style.backgroundImage;
  const imageUrl = firstBackgroundImageUrl(bgImage);
  if (imageUrl) {
    const sampled = await sampleImageColor(imageUrl, sampleRatio);
    if (sampled) {
      // 主题壁纸使用白色 linear-gradient 作为透明度蒙层，合成后才是屏幕实际颜色。
      const overlay = firstGradientColor(bgImage);
      return overlay ? composite(overlay, sampled) : sampled;
    }
  }

  // 2. 纯 CSS 渐变没有 URL，用首个渐变色与底色合成近似顶部主色。
  const gradient = firstGradientColor(bgImage);
  if (gradient) return composite(gradient, solidBackground || { r: 255, g: 255, b: 255 });

  // 3. 检测背景色
  if (solidBackground) return solidBackground;

  return null;
}

/**
 * 检测任意 DOM 元素的视觉背景亮度。
 * sampleRatio 同 sampleImageColor：默认只看上部 40%（状态栏场景），
 * 传 1 采整张背景图（桌面文字 / 组件随壁纸配色用）。
 */
export async function detectElementTone(el: HTMLElement, sampleRatio = 0.4): Promise<"light" | "dark"> {
  const color = await detectElementColor(el, sampleRatio);
  return colorBrightness(color || { r: 248, g: 247, b: 242 }) < 128 ? "dark" : "light";
}

/**
 * 按优先级查找当前可见的背景元素。
 * 更具体的（如聊天室）优先于更通用的（如 app 外壳）。
 */
function findBgElements(shell: HTMLElement, activeApp: string | null): HTMLElement[] {
  if (!activeApp) {
    // 主页 → 壁纸
    const wallpaper = shell.querySelector(".phone-wallpaper") as HTMLElement | null;
    return wallpaper ? [wallpaper] : [];
  }

  // 按优先级：具体子页面 > app 容器 > workspace 兜底
  const selectors = [
    '[class*="session-"]',        // 聊天室（z-20，最上层）
    '.qa-app-shell',               // 工坊
    '.reading-app-surface',        // 阅读书架/阅读器（暖黄色背景）
    '.page-body',                  // 页面内容底色（page-shell 自身通常透明）
    '.page-shell',                // 设置/外观/资源库
    '[class*="char-page"]',       // 角色管理
    '.chat-app',                  // 聊天 app 容器（联系人/会话列表）
    '.phone-app-pane > *',        // 任何 app 最外层容器（改进 fallback）
  ];

  const found: HTMLElement[] = [];
  for (const sel of selectors) {
    const elements = Array.from(shell.querySelectorAll(sel)) as HTMLElement[];
    for (const el of elements) {
      const style = getComputedStyle(el);
      const visible = style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
      if (visible && !found.includes(el)) found.push(el);
    }
  }
  return found;
}

let latestToneUpdate = 0;

/**
 * 检测当前可见背景的亮度并设置 --status-bar-color。
 * 由 desktop-shell 在 app 切换和 DOM 变化时调用。
 */
export async function updateStatusBarTone(shell: HTMLElement, activeApp: string | null) {
  const updateId = ++latestToneUpdate;
  const elements = findBgElements(shell, activeApp);
  let color: RgbColor | null = null;
  for (const el of elements) {
    color = await detectElementColor(el);
    if (color || updateId !== latestToneUpdate) break;
  }
  color ||= parseCssColor(getComputedStyle(document.documentElement).getPropertyValue("--c-page-body-bg"));
  if (updateId !== latestToneUpdate) return;
  const resolvedColor = color || { r: 248, g: 247, b: 242 };
  const tone = colorBrightness(resolvedColor) < 128 ? "dark" : "light";

  shell.style.setProperty(
    "--status-bar-color",
    tone === "dark" ? "rgba(255,255,255,0.9)" : "#1a1a1a"
  );

  // Drive the browser/PWA status-bar background to follow the actual page color.
  // Chrome/Edge use this meta tag for the Android status bar in standalone/minimal-ui.
  if (typeof document !== "undefined") {
    let meta = document.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = toHex(resolvedColor);
  }
}
