// lib/diary-image-storage.ts
// 手记里「从手机相册上传」的图片。
//
// 复用朋友圈那套：压缩走 chat-asset-storage → theme-storage 的 normalizeRasterBlob
// （最长边 2200、JPEG/WebP 逐级降质量到 2MB 以内），落库在 ai_phone_theme_db_v1。
// 因为存在同一个主题素材库，设置里的「自动压缩清理图片」和「清理未引用素材」
// 都会自动覆盖到这些图：日记条目里的 assetId 就是引用，删掉日记后变孤儿会被回收。

import { deleteThemeAsset, getThemeAssetMap, saveThemeAssetFromBlob } from "./theme-storage";
import type { DiaryEntry, DiaryEntryBlock } from "./diary-entry-types";

/** 一条日记最多传几张（按「一次上传最多九张」的直觉做成整篇上限九张） */
export const DIARY_IMAGE_MAX_COUNT = 9;

/** 上传前预检：返回给用户看的错误文案，通过返回 null */
export function checkDiaryImageFile(file: File): string | null {
    if (!file.type.startsWith("image/")) return "只能上传图片文件";
    // 和朋友圈一致：单张原图上限 20MB，再大先压缩也吃内存
    if (file.size > 20 * 1024 * 1024) return "这张图太大了，请换一张小于 20MB 的图片";
    return null;
}

/** 把一张相册图片压缩后存进素材库，返回 assetId */
export async function saveDiaryImage(file: File | Blob): Promise<string> {
    return saveThemeAssetFromBlob(file, "chat_bg");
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
