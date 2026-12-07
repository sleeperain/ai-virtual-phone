// lib/story-busy-store.ts
// 剧情生成现在跑到哪儿了。
//
// 为什么单独开一个模块、而不是用剧情页自己的 state：
//   切到聊天 / 回桌面时剧情 App 会被卸载（desktop-shell 只渲染当前 APP）。
//   生成请求不在卸载时 abort 了，它会继续在后台跑——可组件已经不在了，
//   状态必须放在模块级才留得住：
//     1) 剧情页重新挂载时据此恢复「正在生成」指示器和停止按钮；
//     2) 九宫格悬浮球的「最近打开」据此给剧情那一格显示状态字
//        （正在书写 / 出错了 / 已完成）。
//
// 粒度是「剧情窗口」（sessionId）：剧情按角色分成正篇和番外，各自一个窗口，
// 可能各有一股请求。悬浮球只有一个格子，所以再汇总成一个 app 状态。

/** 最近一次跑完的结果；idle = 没有可提示的 */
export type StoryRunResult = "idle" | "done" | "error";

export type StoryBusySnapshot = {
    /** 正在生成的会话 id（顺序 = 开始生成的先后）。引用稳定，值变了才换对象 */
    writing: readonly string[];
    /** 给悬浮球用的汇总状态：任一窗口在写就是 writing，否则看最近一次结果 */
    app: "idle" | "writing" | "done" | "error";
};

const EMPTY_WRITING: readonly string[] = [];
/** 服务端渲染的稳定快照：useSyncExternalStore 要求同一引用 */
const IDLE_SNAPSHOT: StoryBusySnapshot = { writing: EMPTY_WRITING, app: "idle" };

const writing = new Set<string>();
let lastResult: StoryRunResult = "idle";
let snapshot: StoryBusySnapshot = IDLE_SNAPSHOT;
const listeners = new Set<() => void>();

function publish(): void {
    const nextApp = writing.size > 0 ? "writing" : lastResult;
    const nextWriting: readonly string[] = writing.size > 0 ? Array.from(writing) : EMPTY_WRITING;
    const same = nextApp === snapshot.app
        && nextWriting.length === snapshot.writing.length
        && nextWriting.every((id, index) => snapshot.writing[index] === id);
    if (same) return;
    snapshot = { writing: nextWriting, app: nextApp };
    for (const listener of listeners) listener();
}

/** 开始写：登记某个剧情窗口正在生成。上一轮的「已完成 / 出错了」随之作废 */
export function beginStoryRun(sessionId: string): void {
    if (!sessionId) return;
    lastResult = "idle";
    writing.add(sessionId);
    publish();
}

/** 写完了：ok=false 表示这一轮是报错收场的 */
export function endStoryRun(sessionId: string, ok: boolean): void {
    writing.delete(sessionId);
    lastResult = ok ? "done" : "error";
    publish();
}

/** 用户点了停止：不算结果，也不留提示 */
export function cancelStoryRun(sessionId: string): void {
    if (!writing.delete(sessionId)) return;
    lastResult = "idle";
    publish();
}

/**
 * 结果已经被用户看到了（打开了剧情页）：「已完成 / 出错了」的提示收掉。
 * 正在写的窗口不动——那时候剧情页自己就显示着生成指示器。
 */
export function ackStoryRuns(): void {
    if (lastResult === "idle") return;
    lastResult = "idle";
    publish();
}

/** 某个剧情窗口是不是正在生成 */
export function isStorySessionWriting(sessionId: string): boolean {
    return Boolean(sessionId) && writing.has(sessionId);
}

export function getStoryBusySnapshot(): StoryBusySnapshot {
    return snapshot;
}

export function getStoryBusyServerSnapshot(): StoryBusySnapshot {
    return IDLE_SNAPSHOT;
}

export function subscribeStoryBusy(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
