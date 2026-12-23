// lib/core-memory-ops.ts
// 核心记忆「更新 / 完整重建」的运行状态与执行入口。
//
// 为什么放在模块级，而不是面板组件的 state 里：
//   面板只在「核心」页签里挂载。用户点了更新/重建之后随手切到别的页签，
//   面板就卸载了——原来放在组件里的 busy / 进度文字会一起消失，
//   再切回来看到的是一片“恢复原状”，看起来像任务中断了（其实还在跑）。
//   所以把状态和调用都放到模块级（与 lib/memory-busy-store.ts 同一套做法），
//   切页签、甚至面板卸载，进度都还在，回来能接着看到「正在更新…」和结果。
//
// 只负责状态与提示文案；真正的生成在 lib/core-memory-builder.ts。

import { describeCoreUpdateStatus } from "./core-memory-profile";
import {
    getCoreRebuildResumeInfo,
    runCoreMemoryPipeline,
    runCoreMemoryRebuild,
} from "./core-memory-builder";

export type CoreOpKind = "" | "update" | "rebuild";

export type CoreOpState = {
    /** "" = 没有在跑；否则是正在跑的操作 */
    kind: CoreOpKind;
    /** 运行中的文字（如「第 2/5 批（12 条长期记忆）」） */
    label: string;
    /** 本次操作的结论提示：留在面板上，切页签回来还看得到 */
    message: string;
};

const IDLE_STATE: CoreOpState = { kind: "", label: "", message: "" };

const states = new Map<string, CoreOpState>();
const listeners = new Set<() => void>();

function publish(characterId: string, next: CoreOpState): void {
    const prev = states.get(characterId) ?? IDLE_STATE;
    if (prev.kind === next.kind && prev.label === next.label && prev.message === next.message) return;
    if (next.kind === "" && next.label === "" && next.message === "") {
        states.delete(characterId);
    } else {
        states.set(characterId, next);
    }
    for (const listener of listeners) listener();
}

export function getCoreOpState(characterId: string): CoreOpState {
    if (!characterId) return IDLE_STATE;
    return states.get(characterId) ?? IDLE_STATE;
}

/** 服务端渲染用的稳定快照（useSyncExternalStore 要求同一引用） */
export function getCoreOpServerState(): CoreOpState {
    return IDLE_STATE;
}

export function subscribeCoreOp(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function patchCoreOpState(characterId: string, patch: Partial<CoreOpState>): void {
    publish(characterId, { ...getCoreOpState(characterId), ...patch });
}

/** 清掉上一次留下的结论提示（用户已看到 / 开始新一轮） */
export function clearCoreOpMessage(characterId: string): void {
    if (!getCoreOpState(characterId).message) return;
    patchCoreOpState(characterId, { message: "" });
}

/** 普通更新：用尚未处理的长期记忆增量更新当前核心档案 */
export async function runCoreUpdateOp(
    characterId: string,
    characterName: string,
): Promise<{ success: boolean; message: string }> {
    if (!characterId) return { success: false, message: "缺少角色" };
    if (getCoreOpState(characterId).kind) {
        return { success: false, message: "核心记忆正在处理中，请稍候" };
    }
    patchCoreOpState(characterId, { kind: "update", label: "正在更新核心记忆...", message: "" });
    try {
        const res = await runCoreMemoryPipeline(characterId, characterName);
        let message: string;
        if (!res.success) {
            message = res.error || "更新失败，原有核心记忆未受影响";
        } else if (res.statusKind === "skipped_no_pending") {
            message = describeCoreUpdateStatus("skipped_no_pending").message;
        } else if (res.skippedNoChange) {
            message = describeCoreUpdateStatus("success_no_change").message;
        } else {
            message = describeCoreUpdateStatus("success", {
                added: res.added,
                updated: res.updated,
                deleted: res.deleted,
            }).message + (res.capacityWarning ? `（${res.capacityWarning}）` : "");
        }
        patchCoreOpState(characterId, { kind: "", label: "", message });
        return { success: res.success, message };
    } catch (err) {
        const message = `核心记忆更新失败：${(err as Error)?.message || String(err)}`;
        patchCoreOpState(characterId, { kind: "", label: "", message });
        return { success: false, message };
    }
}

/**
 * 完整重建；上次跑到一半断了（失败 / 关页面 / 断网）会自动从断点接着跑，
 * 已经跑完的批次不会重跑。传 restart=true 才是彻底从头开始。
 */
export async function runCoreRebuildOp(
    characterId: string,
    characterName: string,
    options?: { restart?: boolean },
): Promise<{ success: boolean; message: string }> {
    if (!characterId) return { success: false, message: "缺少角色" };
    if (getCoreOpState(characterId).kind) {
        return { success: false, message: "核心记忆正在处理中，请稍候" };
    }
    const resumeInfo = options?.restart ? null : getCoreRebuildResumeInfo(characterId);
    const resuming = Boolean(resumeInfo?.resumable);
    patchCoreOpState(characterId, {
        kind: "rebuild",
        label: resuming ? "正在继续重建..." : "正在完整重建...",
        message: "",
    });
    try {
        const res = await runCoreMemoryRebuild(characterId, characterName, {
            restart: options?.restart,
            onProgress: p => patchCoreOpState(characterId, {
                label: `第 ${p.doneBatches}/${p.totalBatches} 批（${p.processedCount} 条长期记忆）`,
            }),
        });
        let message: string;
        if (res.success) {
            message = `完整重建完成：共 ${res.rebuiltEntries} 条认知（${res.batches} 批）`;
        } else {
            const after = getCoreRebuildResumeInfo(characterId);
            const base = res.error || "重建失败，原有核心记忆未受影响";
            message = after.resumable
                ? `${base}｜已处理 ${after.doneCount}/${after.totalCount} 条，可点「继续重建」接着跑`
                : base;
        }
        patchCoreOpState(characterId, { kind: "", label: "", message });
        return { success: res.success, message };
    } catch (err) {
        const after = getCoreRebuildResumeInfo(characterId);
        const message = `核心记忆重建失败：${(err as Error)?.message || String(err)}`
            + (after.resumable ? `｜已处理 ${after.doneCount}/${after.totalCount} 条，可点「继续重建」接着跑` : "");
        patchCoreOpState(characterId, { kind: "", label: "", message });
        return { success: false, message };
    }
}

/** 仅用于测试：清空所有角色的运行状态 */
export function resetCoreOpStates(): void {
    if (states.size === 0) return;
    states.clear();
    for (const listener of listeners) listener();
}
