// test/settings-db.test.ts
// 任务三/七：lib/settings-db.ts 的「静默丢档」加固。
//
// 改造前的丢档路径（这个文件就是它的回归测试）：
//   备份恢复把 AiPhoneSettingsDB 抬到 1 以上 → 模块级固定 version(1) 的实例
//   open 抛 VersionError → hydrateSettingsDb 的 catch 把三个缓存置空、照常
//   _hydrated = true → 界面显示空预设/空世界书 → 用户随手一存，整包 clear +
//   bulkPut 把库里的真数据覆盖掉。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHangingOpenRequest, deleteDb, dumpStore, seedDb } from "./indexeddb-helpers";

const SETTINGS_DB_NAME = "AiPhoneSettingsDB";
const MIGRATED_FLAG = "ai_phone_settings_idb_migrated_v1";
// 同 kv-db.test.ts：每个用例的 IDBFactory 都是新的，open 必须现取。
const realOpen = ((name: string, version?: number) => {
  const factory = indexedDB as IDBFactory;
  return version === undefined ? factory.open(name) : factory.open(name, version);
}) as typeof indexedDB.open;

function preset(id: string, name: string) {
  return { id, name } as unknown as { id: string; name: string };
}

beforeEach(async () => {
  vi.resetModules();
  await deleteDb(SETTINGS_DB_NAME);
  localStorage.removeItem(MIGRATED_FLAG);
});

afterEach(async () => {
  (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
  await deleteDb(SETTINGS_DB_NAME);
  localStorage.removeItem(MIGRATED_FLAG);
  vi.restoreAllMocks();
});

describe("库版本被抬高（恢复备份后）", () => {
  it("按库里真实版本打开，数据照常读出来，不会看到空预设", async () => {
    // 恢复备份后的现场：库在 v4，里面已经有用户数据
    await seedDb(
      SETTINGS_DB_NAME,
      4,
      ["presets", "worldBooks", "regexes"],
      [{ store: "presets", key: "p1", value: JSON.stringify(preset("p1", "我的预设")) }],
      "id",
    );
    localStorage.setItem(MIGRATED_FLAG, "1");

    const { hydrateSettingsDb, isSettingsHydrated, readPresetsCache, getSettingsHydrationError } =
      await import("@/lib/settings-db");
    await hydrateSettingsDb();

    expect(getSettingsHydrationError()).toBeNull();
    expect(isSettingsHydrated()).toBe(true);
    // 这条断言就是原 bug 的反面：以前这里会是空数组
    expect(readPresetsCache().map((item) => item.id)).toEqual(["p1"]);
  });

  it("版本抬高后写入能真正落库（不是静默失败）", async () => {
    await seedDb(
      SETTINGS_DB_NAME,
      4,
      ["presets", "worldBooks", "regexes"],
      [{ store: "presets", key: "old", value: JSON.stringify(preset("old", "旧预设")) }],
      "id",
    );
    localStorage.setItem(MIGRATED_FLAG, "1");

    const { hydrateSettingsDb, writePresetsCache } = await import("@/lib/settings-db");
    await hydrateSettingsDb();
    // 已水合：这次是用户主动改预设，走整包替换语义
    writePresetsCache([preset("new", "新预设")]);
    await new Promise((resolve) => setTimeout(resolve, 120));

    const rows = await dumpStore<{ id: string }>(SETTINGS_DB_NAME, "presets");
    expect(rows.map((row) => row.id)).toEqual(["new"]);
  });
});

describe("IndexedDB 打不开时", () => {
  it("不置 _hydrated，不把缓存当成「本来就没有」，失败原因可查", async () => {
    localStorage.setItem(MIGRATED_FLAG, "1");
    // 打开被占住：open 永远不回调（模拟别的标签页正在升级）
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (name === SETTINGS_DB_NAME && typeof version === "number") return createHangingOpenRequest();
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as typeof indexedDB.open;

    const { hydrateSettingsDb, isSettingsHydrated, getSettingsHydrationError, readPresetsCache, writePresetsCache } =
      await import("@/lib/settings-db");

    await hydrateSettingsDb();

    // 关键：失败绝不能标成「已水合」（那会让写路径走 clear + bulkPut 的整包覆盖）
    expect(isSettingsHydrated()).toBe(false);
    expect(getSettingsHydrationError()).toBeInstanceOf(Error);
    // 缓存也不该被「置空成空数组」伪装成「本来就没有」
    expect(readPresetsCache()).toEqual([]);

    // 占用解除后再写：因为 _hydrated 仍是 false，走的是「追加」语义，
    // 库里原有的数据不会被这份缓存快照覆盖掉。
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
    await seedDb(
      SETTINGS_DB_NAME,
      1,
      ["presets", "worldBooks", "regexes"],
      [{ store: "presets", key: "kept", value: JSON.stringify(preset("kept", "库里的")) }],
      "id",
    );
    writePresetsCache([preset("added", "追加的")]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const rows = await dumpStore<{ id: string }>(SETTINGS_DB_NAME, "presets");
    const ids = rows.map((row) => row.id).sort();
    expect(ids).toContain("kept");
    expect(ids).toContain("added");
  }, 20_000);

  it("重试出口能作废失败状态，占用解除后能正常水合", async () => {
    await seedDb(
      SETTINGS_DB_NAME,
      2,
      ["presets", "worldBooks", "regexes"],
      [{ store: "presets", key: "p9", value: JSON.stringify(preset("p9", "恢复")) }],
      "id",
    );
    localStorage.setItem(MIGRATED_FLAG, "1");

    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (name === SETTINGS_DB_NAME && typeof version === "number") return createHangingOpenRequest();
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as typeof indexedDB.open;

    const { hydrateSettingsDb, isSettingsHydrated, resetSettingsHydrationForRetry, readPresetsCache } =
      await import("@/lib/settings-db");
    await hydrateSettingsDb();
    expect(isSettingsHydrated()).toBe(false);

    // 占用解除 + 点「重试」
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
    resetSettingsHydrationForRetry();
    await hydrateSettingsDb();

    expect(isSettingsHydrated()).toBe(true);
    expect(readPresetsCache().map((item) => item.id)).toEqual(["p9"]);
  }, 20_000);
});
