// lib/diary-image-storage.ts
// 手记里「从手机相册上传」的图片。
//
// 压缩与落库都在本文件里自己完成（reencodeToJpeg → writeThemeAssetRecords），
// 存在主题素材库 ai_phone_theme_db_v1 里，和朋友圈图片同一个库：
// 设置里的「自动压缩清理图片」和「清理未引用素材」因此也能覆盖到这些图——
// 日记条目里的 assetId 就是引用，删掉日记后变孤儿会被回收。
//
// 为什么不复用 theme-storage 的 saveThemeAssetFromBlob：它对 PNG 走无损
// canvas.toBlob("image/png")，既不缩边也不限体积，一张手机截图 base64 后
// 十几 MB，写 IndexedDB 极慢甚至写不进去；而且它内部在数据库打不开时是
// 静默返回的，调用方会误以为成功。这里统一重编码成 JPEG + 落库后回读校验。

import {
    checkAnimatedAssetSize,
    deleteThemeAsset,
    getThemeAssetDataUrl,
    getThemeAssetMap,
    isAnimatedImageBlob,
    writeThemeAssetRecords,
} from "./theme-storage";
import type { DiaryEntry, DiaryEntryBlock } from "./diary-entry-types";

/** 一条日记最多传几张（按「一次上传最多九张」的直觉做成整篇上限九张） */
export const DIARY_IMAGE_MAX_COUNT = 9;

/** 上传前预检：返回给用户看的错误文案，通过返回 null */
export function checkDiaryImageFile(file: File): string | null {
    const mime = (file.type || "").toLowerCase();
    // 安卓相册 / 文件选择器经常给不出 MIME（空串或 application/octet-stream），
    // 只认 file.type 会把正常照片直接挡掉，所以 MIME 不可信时退一步看扩展名。
    const trustedMime = mime.startsWith("image/");
    const unknownMime = mime === "" || mime === "application/octet-stream";
    const looksLikeImage = /\.(jpe?g|png|webp|gif|bmp|avif|hei[cf]|tiff?)$/i.test(file.name || "");
    if (!trustedMime && !unknownMime && !looksLikeImage) return "只能上传图片文件";
    // 和朋友圈一致：单张原图上限 20MB，再大先压缩也吃内存
    if (file.size > 20 * 1024 * 1024) return "这张图太大了，请换一张小于 20MB 的图片";
    return null;
}

/**
 * 兜底重编码的最长边。
 * 这里刻意比 theme-storage 的 2200 小：走到兜底时往往正是因为原图太大、
 * 手机 canvas 吃不下内存才失败，同样的尺寸再画一次大概率还是失败。
 * 1600 对日记里的配图完全够看，还能显著降低峰值内存。
 */
const DIARY_IMAGE_MAX_DIMENSION = 1600;

/** 浏览器解不开这张图（最常见的就是 iPhone 的 HEIC）：给用户一句能照做的提示 */
export class UnsupportedDiaryImageError extends Error {
    constructor() {
        super("这个格式浏览器解不开（常见于 iPhone 的 HEIC），请先在相册里转成 JPG 再传");
        this.name = "UnsupportedDiaryImageError";
    }
}

/** 目标体积：单张压到这里以内，写 IndexedDB 才快得起来 */
const DIARY_IMAGE_TARGET_BYTES = 2 * 1024 * 1024;

/**
 * 把能解码的图片重编码成 JPEG。
 *
 * 兜底路径靠它保证「存进去的图一定显示得出来」：原样存原图 dataURL 时，
 * 记录是写进素材库了，可 <img> 解不出来，用户看到的就是
 * 「方格在那儿、图永远转圈加载不出来、界面一点都不卡」。
 */
async function reencodeToJpeg(blob: Blob): Promise<Blob | null> {
    if (typeof document === "undefined") return null;
    const url = URL.createObjectURL(blob);
    try {
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const element = new Image();
            element.onload = () => resolve(element);
            element.onerror = () => reject(new Error("Failed to decode image"));
            element.src = url;
        });
        const largestSide = Math.max(image.naturalWidth, image.naturalHeight);
        const scale = largestSide > DIARY_IMAGE_MAX_DIMENSION ? DIARY_IMAGE_MAX_DIMENSION / largestSide : 1;
        const width = Math.max(1, Math.round(image.naturalWidth * scale));
        const height = Math.max(1, Math.round(image.naturalHeight * scale));

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return null;
        // 透明底（PNG / WebP）转 JPEG 会变黑，先铺一层白
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);

        const encode = (quality: number) => new Promise<Blob | null>((resolve) => {
            canvas.toBlob((result) => resolve(result), "image/jpeg", quality);
        });

        // 质量逐级往下压，直到落在目标体积内：宁可糊一点，也不能大到写不进库
        let quality = 0.9;
        let encoded = await encode(quality);
        while (encoded && encoded.size > DIARY_IMAGE_TARGET_BYTES && quality > 0.5) {
            quality = Number((quality - 0.1).toFixed(2));
            encoded = await encode(quality);
        }
        return encoded;
    } catch {
        return null;
    } finally {
        URL.revokeObjectURL(url);
    }
}

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.readAsDataURL(blob);
    });
}

function createRawAssetId(): string {
    const uuid = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return `chat_bg_${uuid}`;
}

/**
 * 把一张**已经确认能解码**的图落库。
 *
 * 普通图片传进来的都是 reencodeToJpeg 产出的 JPEG；动图（GIF）例外，
 * 它必须保留原始编码，否则会被 canvas 拍成静帧。
 * 无论哪种，落库后都回读校验一次——存不进去必须当场报错。
 */
async function saveDiaryImageRaw(blob: Blob): Promise<{ assetId: string; dataUrl: string }> {
    // 调用方保证传进来的 blob 已经能解码（见 reencodeToJpeg）：这里只负责落库
    const dataUrl = await blobToDataUrl(blob);
    if (!dataUrl.startsWith("data:")) throw new Error("读取图片失败");
    const mimeType = blob.type || (/^data:([^;]+);base64,/.exec(dataUrl)?.[1] ?? "image/jpeg");
    const assetId = createRawAssetId();
    await writeThemeAssetRecords([{
        id: assetId,
        type: "chat_bg",
        mimeType,
        dataUrl,
        updatedAt: new Date().toISOString(),
    }]);

    // 必须回读确认真的写进去了：theme-storage 的 saveAssetRecord 在 IndexedDB
    // 打不开（无痕模式 / 空间满 / 被浏览器拦）时会**静默返回、不抛错**。
    // 不回读的话，预览用的是内存里这份 dataURL 看着一切正常，
    // 重新进日记才变成空白格——用户既看不到也删不掉。
    const stored = await getThemeAssetDataUrl(assetId);
    if (!stored) throw new Error("图片没能存进本地存储，请检查是否在无痕模式或空间已满");
    return { assetId, dataUrl };
}

/**
 * 把一张相册图片压缩后存进素材库。
 * 同时把 dataURL 一起返回：预览直接用这份，不必再读一次库，
 * 避免"上传完了却久久不出图"。
 */
export async function saveDiaryImage(
    file: File | Blob,
): Promise<{ assetId: string; dataUrl: string }> {
    // 动图必须原样保留（canvas 只能取到第一帧），体积超限就让用户换一张
    if (isAnimatedImageBlob(file)) {
        const tooLarge = checkAnimatedAssetSize(file);
        if (tooLarge) throw new Error(tooLarge);
        return saveDiaryImageRaw(file);
    }

    // 其余一律自己压成 JPEG 再落库。
    //
    // 这里刻意不走 theme-storage 的 saveThemeAssetFromBlob：它对 PNG 走的是
    // 无损 canvas.toBlob("image/png")，既不缩小尺寸也不限体积。一张 2200px 的
    // 手机截图 base64 后动辄十几 MB，写 IndexedDB 极慢甚至写不进去——
    // 表现就是「上传完加载半天不显示」，重进日记还变成空白格。
    const reencoded = await reencodeToJpeg(file);
    if (!reencoded) throw new UnsupportedDiaryImageError();
    return saveDiaryImageRaw(reencoded);
}

/**
 * 本地素材库能不能写：写一条极小的记录再读回来。
 *
 * 为什么要探这个：theme-storage 的 saveAssetRecord 在数据库打不开时**静默返回**，
 * 不回读的话整个上传链路看起来全是成功的，用户却什么也看不到。
 * 上传前先探一次，不通就直接说清楚，别让人白等一场。
 */
export async function probeDiaryImageStorage(): Promise<string | null> {
    if (typeof indexedDB === "undefined") return "这个浏览器环境不支持本地存储（IndexedDB）";
    const assetId = createRawAssetId();
    try {
        // 1×1 的透明 PNG，几十字节，不会占空间
        await writeThemeAssetRecords([{
            id: assetId,
            type: "chat_bg",
            mimeType: "image/png",
            dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            updatedAt: new Date().toISOString(),
        }]);
        const stored = await getThemeAssetDataUrl(assetId);
        if (!stored) return "本地素材库写不进去（可能开了无痕模式，或浏览器禁止了本站存储）";
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : "本地素材库不可用";
    } finally {
        await deleteThemeAsset(assetId).catch(() => undefined);
    }
}

export async function loadDiaryImages(assetIds: string[]): Promise<Record<string, string>> {
    return getThemeAssetMap(assetIds);
}

export async function deleteDiaryImage(assetId: string): Promise<void> {
    if (!assetId) return;
    await deleteThemeAsset(assetId).catch(() => undefined);
}

/** 收集一条日记里所有图片 assetId（删除日记 / 替换图片时用来回收） */
export function collectDiaryImageAssetIds(entry: Pick<DiaryEntry, "blocks"> | null | undefined): string[] {
    if (!entry) return [];
    const ids: string[] = [];
    for (const block of entry.blocks ?? []) {
        if (block.type === "image" && block.assetId) ids.push(block.assetId);
    }
    return ids;
}

/** 收集一组日记里的全部图片 assetId */
export function collectDiaryImageAssetIdsFromEntries(entries: DiaryEntry[]): string[] {
    return entries.flatMap(entry => collectDiaryImageAssetIds(entry));
}

/** 某个块是不是「相册上传的真实图片」 */
export function isUploadedImageBlock(block: DiaryEntryBlock): block is Extract<DiaryEntryBlock, { type: "image" }> {
    return block.type === "image" && Boolean(block.assetId);
}
