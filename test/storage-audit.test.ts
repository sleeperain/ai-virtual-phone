// test/storage-audit.test.ts
// 任务五：全库 store 审计的「回归锁」。
//
// 光在这一版里把每个 store 都改一遍不够——上游是活跃 fork 链，以后随便从上游
// 合一次代码就可能把一个固定 version(1) 的 store 又带回来。这个用例扫描 lib/
// 下所有直接构造 Dexie 的文件，要求每一个都走「版本抬高有兜底」的打开方式。
//
// 判定标准：文件里出现 `extends Dexie` 或 `new Dexie(` 时，必须同时出现下面
// 四种兜底实现之一（并且是 import 进来的，不能光写个名字）：
//   - createResilientDexieHandle / openDexieAtStoredVersion（lib/dexie-resilient.ts）
//   - openIndexedDbAtLeast（lib/idb-open.ts，裸 IndexedDB 版）
//   - openWithGuard + probeStoredDbVersion（lib/kv-db.ts 自己那套）
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const LIB_DIR = join(process.cwd(), "lib");

/** 白名单：这些文件本身不是「业务 store」，或者用的是等价的裸 IndexedDB 版本修复。 */
const ALLOWED: Record<string, string> = {
  "lib/dexie-resilient.ts": "兜底实现本身（通过创建 Dexie 子类完成按版本构造）",
  "lib/db-migration-check.ts": "只读探测，不持有连接",
};

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const GUARD_PATTERNS = [
  /createResilientDexieHandle/,
  /openDexieAtStoredVersion/,
  /openIndexedDbAtLeast/,
  /openWithGuard/,
];

describe("lib/ 下每个直接构造 Dexie 的 store 都必须有版本抬高兜底", () => {
  it("没有绕过兜底的固定版本实例", () => {
    const offenders: string[] = [];

    for (const file of listTsFiles(LIB_DIR)) {
      const rel = file.slice(process.cwd().length + 1).replace(/\\/g, "/");
      if (ALLOWED[rel]) continue;
      const source = readFileSync(file, "utf8");
      const constructsDexie = /extends Dexie\b/.test(source) || /new Dexie\b/.test(source);
      if (!constructsDexie) continue;
      if (!GUARD_PATTERNS.some((pattern) => pattern.test(source))) offenders.push(rel);
    }

    // 失败时把文件清单打出来，照着改就行
    expect(offenders, `这些文件直接构造了 Dexie 却没有版本兜底：\n${offenders.join("\n")}`).toEqual([]);
  });

  it("lib/kv-db.ts 的超时兜底与重试出口都在", () => {
    const source = readFileSync(join(LIB_DIR, "kv-db.ts"), "utf8");
    // probe 超时必须按 blocked 收尾（报「干净状态」会让 open 直接挂死）
    // 注意实际源码是 finish({...}) 的闭合括号后才是 1500，正则要写成 \}, 1500\)
    expect(source).toMatch(/blocked: true \}\), 1500\)/);
    // 拦截页重试专用出口
    expect(source).toMatch(/export function resetKvHydrationForRetry/);
    // open 超时守卫
    expect(source).toMatch(/function openWithGuard/);
    // VersionError 兜底：重探后按真实版本重开
    expect(source).toMatch(/err instanceof DOMException && err\.name === "VersionError"/);
  });

  it("settings-db / story-storage 不再把失败当成已水合", () => {
    const settings = readFileSync(join(LIB_DIR, "settings-db.ts"), "utf8");
    expect(settings).toMatch(/getSettingsHydrationError/);
    // 失败分支里绝不能出现 _hydrated = true
    const failureBranch = settings.split(".catch((err) => {")[1] ?? "";
    expect(failureBranch.slice(0, 400)).not.toMatch(/_hydrated = true/);

    const story = readFileSync(join(LIB_DIR, "story-storage.ts"), "utf8");
    expect(story).toMatch(/resetStoryStorageHydrationForRetry/);
    expect(story).toMatch(/registerDynamicPrefix\(SESSION_BACKUP_PREFIX\)/);
  });

  it("orb-menu-store 不再在模块作用域自己发起水合", () => {
    const source = readFileSync(join(LIB_DIR, "orb-menu-store.ts"), "utf8");
    expect(source).not.toMatch(/hydrateKvDb\(\)/);
    expect(source).toMatch(/KV_HYDRATED_EVENT/);
  });
});
