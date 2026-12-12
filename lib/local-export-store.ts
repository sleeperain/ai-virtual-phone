// lib/local-export-store.ts
// 悬浮球宫格里「本地导出」这一格的状态机。
//
// 为什么单开一个模块级 store，而不是把状态塞进 orb-menu.tsx：
//   导出是长任务（逐个模块读库 → 打包 zip → 落盘），期间用户可能收起宫格、
//   切到别的 App，甚至让面板整个卸载再打开。状态放在模块级，重新挂载的宫格
//   还能读到「正在导出 62%」「刚导出成功」，既不丢进度，也不会因为一次误触
//   叠着跑两遍全量备份（running 状态下重复点击直接忽略）。
//
// 与「设置 → 数据管理 → 导出备份」保持同一套语义：
//   - 模块：全部模块（数据管理页的默认全选）；
//   - excludeMedia：跟数据管理页那个「本地导出·不含图片/多媒体」开关读同一个配置；
//   - 本地文件带上云服务连接信息（includeCloudCredentials），恢复后云备份直接可用。
//
// 落盘策略也照抄数据管理页：桌面浏览器导出完直接下载；iOS / Android 先把文件攒着
// （pending），等用户再点一下这一格才真正存文件——iOS 的系统分享必须是真实手势，
// 长任务结束后再自己调多半会被浏览器拒绝，所以那一下得由用户自己点出来。

import { createBackupBlob, downloadBackupBlob, formatBytes } from "@/lib/data-management/backup";
import type { BackupManifest } from "@/lib/data-management/types";
import { isAndroidBrowser, isIOSBrowser } from "@/lib/download-utils";
import { loadCloudBackupConfig } from "@/lib/cloud-backup/config";

export type LocalExportStatus = "idle" | "running" | "done" | "error";

export type LocalExportState = {
    status: LocalExportStatus;
    /** 0~100，宫格那一格的进度环用它 */
    percent: number;
    /** 备份文件已生成、但还没存成文件（移动端等用户再点一下） */
    pending: boolean;
    /** 结果说明（体量 / 失败原因），宫格挂在 title 上 */
    message?: string;
};

const IDLE_STATE: LocalExportState = { status: "idle", percent: 0, pending: false };
/** 「导出成功」保留多久再回到「本地导出」 */
const SUCCESS_HOLD_MS = 6000;
/** 失败提示保留多久 */
const ERROR_HOLD_MS = 8000;

let state: LocalExportState = IDLE_STATE;
const listeners = new Set<() => void>();

/** 已生成、等用户点一下才落盘的备份（只有移动端会走到） */
let pendingBlob: Blob | null = null;
let pendingManifest: BackupManifest | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function emit(next: LocalExportState): void {
    state = next;
    for (const listener of listeners) listener();
}

function clearResetTimer(): void {
    if (resetTimer === null) return;
    clearTimeout(resetTimer);
    resetTimer = null;
}

/**
 * 到点回到「本地导出」。
 * pending 的 blob 不动：万一用户还没点保存，下一次点击仍然能把它存下来。
 */
function scheduleIdle(delay: number): void {
    clearResetTimer();
    resetTimer = setTimeout(() => {
        resetTimer = null;
        emit({ ...IDLE_STATE, pending: Boolean(pendingBlob && pendingManifest) });
    }, delay);
}

export function getLocalExportSnapshot(): LocalExportState {
    return state;
}

/** 服务端渲染的稳定值：useSyncExternalStore 要求快照可比 */
export function getLocalExportServerSnapshot(): LocalExportState {
    return IDLE_STATE;
}

export function subscribeLocalExport(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/**
 * 点一下「本地导出」：
 *   - 正在导出 → 忽略（一次全量备份已经够重了）；
 *   - 上一份已生成、只差存文件 → 这一下就是保存（此时还是真实手势，iOS 分享能成）；
 *   - 其余情况 → 从头跑一次完整备份。
 */
export function startLocalExport(): void {
    void runLocalExport();
}

async function runLocalExport(): Promise<void> {
    if (state.status === "running") return;
    if (pendingBlob && pendingManifest) {
        await savePendingFile();
        return;
    }

    clearResetTimer();
    emit({ status: "running", percent: 0, pending: false });

    // 参数口径与「设置 → 数据管理 → 导出备份」一致：
    //   模块 = 全部（数据管理页默认全选）；excludeMedia 跟数据管理页那个
    //   「本地导出·不含图片/多媒体」开关读同一个配置；
    //   本地文件带上云服务连接信息，恢复后云备份直接是通的。
    let excludeMedia = false;
    try {
        excludeMedia = Boolean(loadCloudBackupConfig().excludeMedia);
    } catch {
        // 读不到配置就按完整备份走：宁可文件大一点，也别悄悄少了图片
    }

    try {
        const { blob, manifest } = await createBackupBlob(undefined, {
            excludeMedia,
            includeCloudCredentials: true,
            onProgress: info => {
                // 环不跑满：最后那一段留给「保存文件」，免得用户看着 100% 却还没反应
                if (state.status !== "running") return;
                emit({ ...state, percent: Math.min(96, info.percent) });
            },
        });
        const summary = `已生成备份：${manifest.modules.length} 个模块，${formatBytes(manifest.totalBytes)}`;

        if (isIOSBrowser() || isAndroidBrowser()) {
            pendingBlob = blob;
            pendingManifest = manifest;
            emit({ status: "done", percent: 100, pending: true, message: summary });
            // 不排定时：这一格要一直提示「点一下保存」，直到用户真的存下来
            return;
        }

        await downloadBackupBlob(blob, manifest, { disableNativeShare: true });
        emit({ status: "done", percent: 100, pending: false, message: `${summary}，已开始下载` });
        scheduleIdle(SUCCESS_HOLD_MS);
    } catch (error) {
        emit({
            status: "error",
            percent: 0,
            pending: false,
            message: error instanceof Error ? error.message : "导出失败，请稍后再试",
        });
        scheduleIdle(ERROR_HOLD_MS);
    }
}

/**
 * 把攒着的备份存成文件。
 * 注意这里第一个 await 就是 downloadBackupBlob：调用链一路同步走到它，
 * 浏览器的「用户手势」还没过期，iOS 的系统分享才调得起来。
 */
async function savePendingFile(): Promise<void> {
    const blob = pendingBlob;
    const manifest = pendingManifest;
    if (!blob || !manifest) return;

    emit({ status: "running", percent: 100, pending: true });
    try {
        // 安卓壳里返回值是原生落盘的真实路径；顺手显示出来，用户不用去文件管理器翻
        const savedPath = await downloadBackupBlob(blob, manifest, isIOSBrowser() ? { nativeShareOnly: true } : { disableNativeShare: true });
        pendingBlob = null;
        pendingManifest = null;
        emit({
            status: "done",
            percent: 100,
            pending: false,
            message: savedPath
                ? `已保存到 ${savedPath}`
                : `已保存备份：${formatBytes(manifest.totalBytes)}`,
        });
        scheduleIdle(SUCCESS_HOLD_MS);
    } catch (error) {
        // 没存成（比如分享面板被系统拒绝）：文件还在，继续挂着让用户再点
        emit({
            status: "done",
            percent: 100,
            pending: true,
            message: error instanceof Error ? error.message : "保存失败，再点一下重试",
        });
    }
}
