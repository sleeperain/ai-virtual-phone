// lib/qa-busy-store.ts
// 只回答一个问题：工坊（答疑 App）现在是不是正在输出。
//
// 为什么要单独开一个极小的 store，而不是直接读 qa-chat-store 的快照：
//   qa-chat-store 会连锁 import qa-agent-engine / qa-agent-tools / qa-github-write，
//   而桌面悬浮球只需要一个布尔值。为了一个 true/false 把整条工具链拉进桌面壳
//   不划算，所以让 qa-chat-store 在自己 emit 的时候把状态同步到这里，
//   消费方（悬浮球的「最近打开」）只认这个 10 行的模块。

let generating = false;
const listeners = new Set<() => void>();

/** 由 qa-chat-store 在每次状态变化时调用（同值不触发通知） */
export function setQaGenerating(next: boolean): void {
    if (generating === next) return;
    generating = next;
    for (const listener of listeners) listener();
}

export function getQaGeneratingSnapshot(): boolean {
    return generating;
}

/** 服务端渲染的稳定值：useSyncExternalStore 要求快照可比 */
export function getQaGeneratingServerSnapshot(): boolean {
    return false;
}

export function subscribeQaGenerating(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
