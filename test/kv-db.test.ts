// test/kv-db.test.ts
// 任务一/七：lib/kv-db.ts 的存储加固。
//
// 每个用例都「重新 import 一次模块」——kv-db 的库连接、缓存、水合状态全是
// 模块级的，共享会让用例互相污染（前一个用例水合成功会让后一个用例直接跳过）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KV_DB_NAME,
  createHangingOpenRequest,
  deleteDb,
  dumpStore,
  expectStillPending,
  inspectDb,
  seedDb,
} from "./indexeddb-helpers";

// 不要在模块加载时把 open 绑死在某个工厂上：setup.ts 每个用例会换一个新的
// IDBFactory，绑死的引用会指向「上一条用例那块磁盘」，afterEach 恢复后反而读不到
// 当次的数据。这里每次都从全局现取。
const realOpen = ((name: string, version?: number) => {
  const factory = indexedDB as IDBFactory;
  return version === undefined ? factory.open(name) : factory.open(name, version);
}) as typeof indexedDB.open;

beforeEach(() => {
  vi.resetModules();
});

afterEach(async () => {
  // 恢复被用例替换过的 indexedDB.open
  (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
  await deleteDb(KV_DB_NAME);
  vi.restoreAllMocks();
});

describe("probeStoredDbVersion 三态", () => {
  it("库不存在：报 missing 且不留下空库", async () => {
    const { probeStoredDbVersion } = await import("@/lib/kv-db");

    const probe = await probeStoredDbVersion();

    expect(probe.missing).toBe(true);
    expect(probe.version).toBeNull();
    expect(probe.blocked).toBe(false);
    // 关键：探测绝不能把库建出来（否则会留下 v1 且没有 entries 表的空库）
    expect(await inspectDb(KV_DB_NAME)).toBeNull();
  });

  it("库存在：读出真实版本号", async () => {
    await seedDb(KV_DB_NAME, 3, ["entries"]);
    const { probeStoredDbVersion } = await import("@/lib/kv-db");

    const probe = await probeStoredDbVersion();

    expect(probe.version).toBe(3);
    expect(probe.blocked).toBe(false);
    expect(probe.hasEntries).toBe(true);
  });

  it("被别的标签页占住（onblocked）：按 blocked 收尾，不谎报成干净状态", async () => {
    const { probeStoredDbVersion } = await import("@/lib/kv-db");
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = () => {
      const request = createHangingOpenRequest();
      // 别的标签页正在升级：浏览器给的是 onblocked，没有 onsuccess
      queueMicrotask(() => request.onblocked?.(new Event("blocked") as never));
      return request;
    };

    const probe = await probeStoredDbVersion();

    expect(probe.blocked).toBe(true);
    expect(probe.version).toBeNull();
  });

  it("探测超时（回调永不到来）：同样按 blocked 收尾", async () => {
    const { probeStoredDbVersion } = await import("@/lib/kv-db");
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = () => createHangingOpenRequest();

    const probe = await probeStoredDbVersion();

    // 1.5 秒兜底后必须报 blocked，而不是「干净、没有版本」
    expect(probe.blocked).toBe(true);
    expect(probe.error).toBeNull();
  }, 10_000);
});

describe("空库就地重建", () => {
  it("v1 且没有 entries 表：升一版把表建出来，原有数据不丢", async () => {
    // 造出「被旧版探测逻辑搞坏」的那种库：v1，没有任何 object store
    await seedDb(KV_DB_NAME, 1, []);
    const before = await inspectDb(KV_DB_NAME);
    expect(before?.version).toBe(1);
    expect(before?.stores).toEqual([]);

    const { hydrateKvDb, isKvHydrated, kvGet, kvSet, getKvHydrationError } = await import("@/lib/kv-db");
    await hydrateKvDb();

    expect(getKvHydrationError()).toBeNull();
    expect(isKvHydrated()).toBe(true);

    // 表被建出来了（版本升到 2 以上），读写正常
    const after = await inspectDb(KV_DB_NAME);
    expect(after?.stores).toContain("entries");
    expect(after!.version).toBeGreaterThan(1);

    kvSet("probe_key", "probe_value");
    expect(kvGet("probe_key")).toBe("probe_value");
    // 等 fire-and-forget 落盘
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await dumpStore(KV_DB_NAME, "entries")).some((row) => row.key === "probe_key")).toBe(true);
  });
});

describe("版本被抬高（模拟备份恢复）", () => {
  it("按库里真实版本打开成功，数据完整读出来", async () => {
    // 恢复备份后库被抬到 5，且里面已有数据
    await seedDb(KV_DB_NAME, 5, ["entries"], [
      { store: "entries", key: "restored_key", value: "restored_value" },
    ]);
    const { hydrateKvDb, isKvHydrated, kvGet, getKvHydrationError } = await import("@/lib/kv-db");

    await hydrateKvDb();

    expect(getKvHydrationError()).toBeNull();
    expect(isKvHydrated()).toBe(true);
    expect(kvGet("restored_key")).toBe("restored_value");
  });

  it("版本号非法（NaN / 超范围）时退回声明版本，不抛 unsigned long long TypeError", async () => {
    const { sanitizeDbVersion } = await import("@/lib/kv-db");

    // 这些值一旦原样传给 indexedDB.open 就是那条 TypeError
    expect(sanitizeDbVersion(Number.NaN)).toBeNull();
    expect(sanitizeDbVersion(Number.POSITIVE_INFINITY)).toBeNull();
    expect(sanitizeDbVersion(0)).toBeNull();
    expect(sanitizeDbVersion(-1)).toBeNull();
    expect(sanitizeDbVersion(1.5)).toBeNull();
    expect(sanitizeDbVersion(2 ** 53)).toBeNull();
    expect(sanitizeDbVersion(3)).toBe(3);

    // 端到端：库正常、探测正常时水合不因为版本判断抛任何 TypeError
    await seedDb(KV_DB_NAME, 2, ["entries"]);
    const { hydrateKvDb, getKvHydrationError, isKvHydrated } = await import("@/lib/kv-db");
    await hydrateKvDb();
    expect(getKvHydrationError()).toBeNull();
    expect(isKvHydrated()).toBe(true);
  });
});

describe("open 挂死与重试", () => {
  it("探测期就被占住时，直接抛可重试错误（不去 open 挂死）", async () => {
    const { hydrateKvDb, getKvHydrationError, isKvHydrated, resetKvStorageState, resetKvHydrationForRetry } =
      await import("@/lib/kv-db");
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = () => {
      const request = createHangingOpenRequest();
      queueMicrotask(() => request.onblocked?.(new Event("blocked") as never));
      return request;
    };

    await hydrateKvDb();

    // 失败但没有被判成「底层存储损坏」：这类错关掉占用标签页就能好，必须可重试
    expect(isKvHydrated()).toBe(false);
    expect(getKvHydrationError()).toBeInstanceOf(Error);
    expect(String((getKvHydrationError() as Error).message)).toContain("其他标签页");

    // 占用解除后重试必须真的重跑
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
    await seedDb(KV_DB_NAME, 1, ["entries"]);
    resetKvStorageState();
    resetKvHydrationForRetry();
    await hydrateKvDb();
    expect(isKvHydrated()).toBe(true);
  });

  it("在途水合卡死时，resetKvHydrationForRetry 让下一次调用真正重跑", async () => {
    const { hydrateKvDb, isKvHydrated, resetKvHydrationForRetry, resetKvStorageState, kvGet } =
      await import("@/lib/kv-db");
    await seedDb(KV_DB_NAME, 1, ["entries"], [
      { store: "entries", key: "after_retry", value: "yes" },
    ]);

    // 让 open 挂死：探测照常成功（库已存在），但 Dexie 的 open 永远不回调
    let hangOpen = true;
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (hangOpen && typeof version === "number") return createHangingOpenRequest();
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as typeof indexedDB.open;

    const first = hydrateKvDb();
    await expectStillPending(first);

    // 不作废：拿到的还是同一个 pending promise（这就是「重试没反应」的根因）
    expect(hydrateKvDb()).toBe(first);
    await expectStillPending(hydrateKvDb());

    // 作废之后：新的 promise，且占用解除后能真正水合成功
    resetKvStorageState();
    resetKvHydrationForRetry();
    hangOpen = false;
    const second = hydrateKvDb();
    expect(second).not.toBe(first);
    await second;

    expect(isKvHydrated()).toBe(true);
    expect(kvGet("after_retry")).toBe("yes");
  });

  it("open 挂死不处理时，5 秒超时守卫会抛错并清掉实例（不会永久挂起）", async () => {
    const { hydrateKvDb, getKvHydrationError, isKvHydrated } = await import("@/lib/kv-db");
    await seedDb(KV_DB_NAME, 1, ["entries"]);

    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (typeof version === "number") return createHangingOpenRequest();
      return realOpen(name);
    }) as typeof indexedDB.open;

    await hydrateKvDb();

    expect(isKvHydrated()).toBe(false);
    expect(getKvHydrationError()).toBeInstanceOf(Error);
    expect(String((getKvHydrationError() as Error).message)).toContain("超时");
  }, 20_000);
});
