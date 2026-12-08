// test/indexeddb-helpers.ts
// 存储加固测试用的小工具：直接对着 fake-indexeddb 造各种「坏库」场景。
import { expect } from "vitest";

export const KV_DB_NAME = "AiPhoneKvDB";

/** 删库（测试之间必须清干净：模块级状态之外，库本身也是有状态的）。 */
export function deleteDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    // 还有连接没关时 deleteDatabase 会 blocked；测试里不该有这种残留
    req.onblocked = () => resolve();
  });
}

/**
 * 造一个指定版本的库。
 * stores 为空数组时，产出的就是「v1 且没有任何 object store」的那种坏库
 * （旧版探测逻辑把库建成空库、Dexie 又按同版本打开时不执行 .stores()，就是这个后果）。
 */
export function seedDb(
  name: string,
  version: number,
  stores: string[],
  data: Array<{ store: string; key: string; value: string }> = [],
  keyPath = "key",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const store of stores) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath });
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (data.length === 0) {
        db.close();
        resolve();
        return;
      }
      const tx = db.transaction(stores, "readwrite");
      for (const row of data) {
        // keyPath 为 "key" 时是 kv 那种 {key,value} 行；其他情况（settings/story）
        // 直接把 value 当整条记录写进去，主键取 value[keyPath]。
        tx.objectStore(row.store).put(keyPath === "key" ? { key: row.key, value: row.value } : { ...row.value });
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}

/** 读一个库当前的版本号与 object store 名（不触发升级）。 */
export function inspectDb(name: string): Promise<{ version: number; stores: string[] } | null> {
  return new Promise((resolve) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      // 库不存在：中止，别在这里建出一个空库
      try {
        req.transaction?.abort();
      } catch {
        // ignore
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const info = { version: db.version, stores: Array.from(db.objectStoreNames) };
      db.close();
      resolve(info);
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

/** 直接读一个 store 里的全部记录（用来验证「原有数据没丢」）。 */
export function dumpStore<T = { key: string; value: string }>(name: string, store: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      try {
        req.transaction?.abort();
      } catch {
        // ignore
      }
    };
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(store)) {
        db.close();
        resolve([]);
        return;
      }
      const tx = db.transaction(store, "readonly");
      const all = tx.objectStore(store).getAll();
      all.onsuccess = () => {
        db.close();
        resolve(all.result as T[]);
      };
      all.onerror = () => {
        db.close();
        reject(all.error);
      };
    };
  });
}

/** 一个「永远不回调」的 open 请求：模拟被别的标签页的升级请求占住、open 挂死。 */
export function createHangingOpenRequest(): IDBOpenDBRequest {
  const request = {
    onsuccess: null,
    onerror: null,
    onblocked: null,
    onupgradeneeded: null,
    readyState: "pending",
    result: undefined,
    error: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  };
  return request as unknown as IDBOpenDBRequest;
}

/** 断言一个 promise 在给定时间内还没有 settle（用来验证「确实挂住了」）。 */
export async function expectStillPending(promise: Promise<unknown>, ms = 120): Promise<void> {
  const marker = Symbol("pending");
  const raced = await Promise.race([
    promise.then(() => "settled", () => "settled"),
    new Promise<symbol>((resolve) => setTimeout(() => resolve(marker), ms)),
  ]);
  expect(raced).toBe(marker);
}
