// lib/memory-busy-store.ts
// 记忆总结跑到哪儿了（给悬浮球用）。
//
// 为什么单独开一个模块、而不是用记忆库页自己的 state：
//   自动总结是在聊天引擎里后台触发的，用户可能正停在桌面 / 别的 APP 上，
//   记忆库页根本没挂载；失败也就没人告诉他。状态放模块级才留得住，
//   九宫格悬浮球据此把「记忆库」那一格的字换成红色的「出错了」。
//
// 与剧情那套（lib/story-busy-store.ts）保持一致的口径：
//   - 快照只在状态翻转时换对象，不会跟着流式输出 / 每次打点重画悬浮球；
//   - 「事件不足」这类正常跳过不记错误，只有真正失败的才提示。

/** 汇总状态：idle=没有可提示的、running=正在总结、error=上一轮失败了 */
export type MemoryBusyState = "idle" | "running" | "error";

export type MemoryBusySnapshot = {
    state: MemoryBusyState;
    /** 失败原因（只给排查用，悬浮球上只显示「出错了」四个字） */
    error: string;
    /** 失败发生在哪个角色身上，鼠标悬停提示用得到 */
    characterName: string;
};

const IDLE_SNAPSHOT: MemoryBusySnapshot = { state: "idle", error: "", characterName: "" };

/** 正在跑的角色集合：同一时刻可能有多个角色在总结，任一在跑就算 running */
const running = new Set<string>();
let lastError = "";
let lastErrorCharacter = "";
let snapshot: MemoryBusySnapshot = IDLE_SNAPSHOT;
const listeners = new Set<() => void>();

function publish(): void {
    const nextState: MemoryBusyState = running.size > 0 ? "running" : (lastError ? "error" : "idle");
    // 三个字段都没变就不换快照：多开一个角色跑总结不该让悬浮球重画
    if (
        nextState === snapshot.state
        && lastError === snapshot.error
        && lastErrorCharacter === snapshot.characterName
    ) {
        return;
    }
    snapshot = { state: nextState, error: lastError, characterName: lastErrorCharacter };
    for (const listener of listeners) listener();
}

/**
 * 开始总结：登记某个角色正在跑。
 * 上一轮的「出错了」同时作废——新一轮开始了，旧的错误提示不该继续挂着。
 */
export function beginMemorySummarize(characterId: string): void {
    if (!characterId) return;
    running.add(characterId);
    lastError = "";
    lastErrorCharacter = "";
    publish();
}

/** 这一轮结束了：ok=false 表示以失败收场 */
export function endMemorySummarize(characterId: string, ok: boolean, error?: string): void {
    running.delete(characterId);
    if (ok) {
        lastError = "";
        lastErrorCharacter = "";
    } else {
        lastError = error || "记忆总结失败";
        lastErrorCharacter = characterId;
    }
    publish();
}

/** 用户已经看到错误了（点进记忆库 / 点了「出错了」）：提示收掉 */
export function ackMemorySummarizeError(): void {
    if (!lastError) return;
    lastError = "";
    lastErrorCharacter = "";
    publish();
}

export function getMemoryBusySnapshot(): MemoryBusySnapshot {
    return snapshot;
}

/** 服务端渲染的稳定快照：useSyncExternalStore 要求同一引用 */
export function getMemoryBusyServerSnapshot(): MemoryBusySnapshot {
    return IDLE_SNAPSHOT;
}

export function subscribeMemoryBusy(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
