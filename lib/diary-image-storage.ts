// lib/diary-image-storage.ts
// 手记里「从手机相册上传」的图片。
//
// 复用朋友圈那套：压缩走 chat-asset-storage → theme-storage 的 normalizeRasterBlob
// （最长边 2200、JPEG/WebP 逐级降质量到 2MB 以内），落库在 ai_phone_theme_db_v1。
// 因为存在同一个主题素材库，设置里的「自动压缩清理图片」和「清理未引用素材」
// 都会自动覆盖到这些图：日记条目里的 assetId 就是引用，删掉日记后变孤儿会被回收。

import {
    deleteThemeAsset,
    getThemeAssetDataUrl,
    getThemeAssetMap,
    saveThemeAssetFromBlob,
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
 * 兜底：不经过 canvas 重编码，直接把原图存成素材记录的 dataURL。
 *
 * 为什么需要这条：theme-storage 的压缩要先 loadImageFromBlob 解码，碰到 HEIC、
 * 部分安卓相册返回的特殊格式或超大图时 canvas 会解码失败抛错，于是"上传老是失败"。
 * 这里退一步先把图存进来，能看能存最重要——压缩交给设置里的自动维护再处理。
 */
async function saveDiaryImageRaw(blob: Blob): Promise<{ assetId: string; dataUrl: string }> {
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
    let lastError: unknown = null;
    try {
        const assetId = await saveThemeAssetFromBlob(file, "chat_bg");
        const dataUrl = await getThemeAssetDataUrl(assetId);
        if (dataUrl) return { assetId, dataUrl };
    } catch (error) {
        lastError = error;
        console.warn("[DiaryImage] 压缩保存失败，改用原图兜底:", error);
    }
    try {
        return await saveDiaryImageRaw(file);
    } catch (error) {
        console.warn("[DiaryImage] 原图兜底也失败:", error);
        throw lastError ?? error;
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
