// test/setup.ts
// 存储加固测试的基础环境。
//
// 1) fake-indexeddb：node 里没有 IndexedDB，用内存实现顶上；
// 2) window：被测模块（lib/kv-db.ts 等）大量用 `typeof window === "undefined"`
//    判断「是不是浏览器」，node 里必须补一个，否则整条水合路径会被直接跳过，
//    测试就测不到东西；
// 3) localStorage：kv-db 对登记过的键会做 localStorage 镜像/迁移，补一个内存实现。
import "fake-indexeddb/auto";

// 被测代码用 window 判断运行环境；这里让它指向 node 的全局对象。
// （Dexie 在 window 存在时会从 window 上取 indexedDB，fake-indexeddb/auto
//  已经把 indexedDB 挂在 globalThis 上，所以一并可见。）
const globalAny = globalThis as unknown as Record<string, unknown>;

if (typeof globalAny.window === "undefined") {
  globalAny.window = globalThis;
}

if (typeof globalAny.localStorage === "undefined") {
  const store = new Map<string, string>();
  const localStorageShim = {
    get length() {
      return store.size;
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string): string | null {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      store.set(key, String(value));
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    clear(): void {
      store.clear();
    },
  };
  // window.localStorage 与全局 localStorage 指向同一份
  globalAny.localStorage = localStorageShim;
  (globalAny.window as Record<string, unknown>).localStorage = localStorageShim;
}
