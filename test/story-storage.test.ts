// test/story-storage.test.ts
// 任务四/七：lib/story-storage.ts 的存储加固。
//
// 改造前：模块级 `new StoryDatabase()` + 写死 version(1)；备份恢复把库抬到 1 以上
// 后每次 open 都是 VersionError，剧情库整个读不出来，而 hydrateStoryStorage 只是
// 「不置 _hydrated」，界面上就是一个空剧情 App —— 用户在里面新建会话、发消息，
// 全都落不到盘上。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHangingOpenRequest, deleteDb, seedDb } from "./indexeddb-helpers";

// story-storage 只需要 llm-prompt-assembler 里的一个时间格式化函数，
// 但那文件牵连了整棵依赖树（聊天/住所/小红书都在里面）；单测里换成桩，
// 让被测模块能干净地在 node 环境加载。
vi.mock("@/lib/llm-prompt-assembler", () => ({
  formatChatTimestamp: (value: string) => String(value ?? "").slice(11, 16),
}));

const STORY_DB_NAME = "AiPhoneStoryDB";
// 同 kv-db.test.ts：每个用例的 IDBFactory 都是新的，open 必须现取。
const realOpen = ((name: string, version?: number) => {
  const factory = indexedDB as IDBFactory;
  return version === undefined ? factory.open(name) : factory.open(name, version);
}) as typeof indexedDB.open;

function sessionRow(id: string) {
  return {
    id,
    characterId: "char_1",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function messageRow(id: string, sessionId: string) {
  return {
    id,
    sessionId,
    role: "assistant",
    rawContent: "正文",
    createdAt: "2024-01-01T00:00:01.000Z",
  };
}

beforeEach(async () => {
  vi.resetModules();
  await deleteDb(STORY_DB_NAME);
});

afterEach(async () => {
  (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
  await deleteDb(STORY_DB_NAME);
  vi.restoreAllMocks();
});

describe("库版本被抬高（恢复备份后）", () => {
  it("按库里真实版本打开，会话与正文都能读出来", async () => {
    await seedDb(
      STORY_DB_NAME,
      5,
      ["sessions", "messages"],
      [
        { store: "sessions", key: "s1", value: JSON.stringify(sessionRow("s1")) },
        { store: "messages", key: "m1", value: JSON.stringify(messageRow("m1", "s1")) },
      ],
      "id",
    );

    const { hydrateStoryStorage, isStoryStorageHydrated, loadStorySessions, loadStoryMessages } =
      await import("@/lib/story-storage");
    await hydrateStoryStorage();

    expect(isStoryStorageHydrated()).toBe(true);
    expect(loadStorySessions().map((item) => item.id)).toEqual(["s1"]);
    expect(loadStoryMessages("s1").map((item) => item.id)).toEqual(["m1"]);
  });

  it("版本抬高后新建会话能落库（不是静默丢失）", async () => {
    await seedDb(STORY_DB_NAME, 5, ["sessions", "messages"], [], "id");
    const { hydrateStoryStorage, createOrGetStorySession } = await import("@/lib/story-storage");
    await hydrateStoryStorage();

    const created = createOrGetStorySession("char_2", "main");
    await new Promise((resolve) => setTimeout(resolve, 150));

    // 再水合一次（新模块实例）应该能从库里读回刚建的这个会话
    vi.resetModules();
    const fresh = await import("@/lib/story-storage");
    await fresh.hydrateStoryStorage();
    expect(fresh.loadStorySessions().some((item) => item.id === created.id)).toBe(true);
  });
});

describe("读不出来时", () => {
  it("不置 hydrated，失败原因通过导出函数暴露", async () => {
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (name === STORY_DB_NAME && typeof version === "number") return createHangingOpenRequest();
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as typeof indexedDB.open;

    const { hydrateStoryStorage, isStoryStorageHydrated, getStoryStorageHydrationError } =
      await import("@/lib/story-storage");

    await hydrateStoryStorage();

    expect(isStoryStorageHydrated()).toBe(false);
    expect(getStoryStorageHydrationError()).toBeInstanceOf(Error);
  }, 20_000);

  it("reset 出口能在占用解除后真正重跑水合", async () => {
    await seedDb(
      STORY_DB_NAME,
      2,
      ["sessions", "messages"],
      [{ store: "sessions", key: "s2", value: JSON.stringify(sessionRow("s2")) }],
      "id",
    );

    (indexedDB as unknown as { open: typeof indexedDB.open }).open = ((name: string, version?: number) => {
      if (name === STORY_DB_NAME && typeof version === "number") return createHangingOpenRequest();
      return version === undefined ? realOpen(name) : realOpen(name, version);
    }) as typeof indexedDB.open;

    const { hydrateStoryStorage, isStoryStorageHydrated, resetStoryStorageHydrationForRetry, loadStorySessions } =
      await import("@/lib/story-storage");
    await hydrateStoryStorage();
    expect(isStoryStorageHydrated()).toBe(false);

    (indexedDB as unknown as { open: typeof indexedDB.open }).open = realOpen;
    resetStoryStorageHydrationForRetry();
    await hydrateStoryStorage();

    expect(isStoryStorageHydrated()).toBe(true);
    expect(loadStorySessions().map((item) => item.id)).toEqual(["s2"]);
  }, 20_000);
});
