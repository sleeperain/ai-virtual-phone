# 存储层加固记录（storage hardening）

本文档记录「本机数据暂时读取失败」拦截页频发这一批问题的根因与修法，并给出
`lib/` 下全部持久化文件的审计结论。**合并上游代码后请逐条核对本文末尾的清单**。

---

## 一、故障总览

用户侧现象只有一句：「启动就卡在『本机数据暂时读取失败』」，有的设备是白屏/一直
转圈。实际是四条独立的故障路径叠在一起：

| # | 故障现象 | 根因 | 修法 | 涉及文件 |
|---|---|---|---|---|
| 1 | 启动卡在拦截页，错误里写着「其他标签页」；关掉别的标签页后点重试仍无反应 | 探测 1.5 秒超时后返回 `blocked: false`（谎报干净状态），于是拿声明版本直接去 `open`，而这个 open 被占用时**永不回调**，启动水合永久挂起 | 超时按 `blocked: true` 收尾；`openDb` 拿到 `blocked` 立刻抛可重试错误 | `lib/kv-db.ts` |
| 2 | 同上，重试按钮像没反应 | 上一次水合卡死后 `_hydratePromise` 仍是 pending，`hydrateKvDb()` 把它原样返回，什么都没重做 | 新增 `resetKvHydrationForRetry()`，拦截页重试时与 `resetKvStorageState()` 一起调用 | `lib/kv-db.ts`、`components/main-app.tsx` |
| 3 | 恢复/导入备份后**预设、世界书、正则全变空**，随手一存真数据就没了（静默丢档，最危险） | `lib/settings-db.ts` 是模块级 `new SettingsDatabase()` + 写死 `version(1)`，备份恢复把库抬版本后每次 open 都是 `VersionError`；`hydrateSettingsDb` 的 catch **把缓存置空且照常 `_hydrated = true`** | 改为按库里真实版本打开；失败时 `_hydrated` 保持 false、缓存一个不动、失败原因经 `getSettingsHydrationError()` 暴露；加并发去重 | `lib/settings-db.ts`、`lib/dexie-resilient.ts` |
| 4 | 剧情/漫卷打开是一片空白，新建的会话与正文落不了盘 | `lib/story-storage.ts` 同样是模块级固定 `version(1)`，版本被抬高后整个剧情库读不出来；`hydrateStoryStorage` 读失败只静默 `return` | 按真实版本打开 + open 超时 + 失败原因导出 + `resetStoryStorageHydrationForRetry()` 重试出口 | `lib/story-storage.ts`、`lib/dexie-resilient.ts` |
| 5 | 九宫格悬浮球刷新后不出现（明明开着） | `lib/orb-menu-store.ts` 在**模块作用域**调 `hydrateKvDb()`，与启动流程抢水合；失败分支 `.catch` 什么都不做，缓存永远停在默认值 | 删除模块作用域水合，改由入口在水合成功后派发 `aiphone-kv-hydrated` 事件，store 订阅后清缓存重读 | `lib/orb-menu-store.ts`、`lib/kv-db.ts`、`components/main-app.tsx` |
| 6 | 与 3/4 同类，但只在恢复备份后某个功能整块失灵 | 多个 store 都是「模块级实例 + 固定版本」，全都没有版本抬高兜底 | 统一走 `lib/dexie-resilient.ts` 的兜底 | `chat-db`、`moments-db`、`vn-storage`、`map-storage`、`dwelling-storage`、`checkphone-storage`、`reading-storage`、`media-cache-storage` |

### 为什么「版本被抬高」是常态而不是意外

`lib/data-management/idb.ts` 的 `ensureStores` 在恢复备份、建缺失的 object store 时，
用的是**当前库版本 + 1**。也就是说：任何一次「恢复备份 / 导入数据」，都可能让某个库
的版本高于代码里写死的常量。此后任何 `indexedDB.open(name, 固定版本)` 都是
`VersionError`。这不是偶发故障，是每次恢复规范地会发生的事。

---

## 二、新增的公共基础设施

### `lib/dexie-resilient.ts`（新文件）

Dexie 版的「按库里真实版本打开」，抽出来给所有 store 复用。要点：

- `probeDexieVersion()`：不带版本号打开探测，`onupgradeneeded` 立刻中止（**绝不能**
  探测出一个空库），超时按 `blocked: true` 收尾；
- `openDexie()`：open 带超时（5 秒），被占用时不会永久挂起；
- `openDexieAtStoredVersion()`：探真实版本 → 按该版本构造实例 → open；
  撞 `VersionError` 时重探一次按真实版本重开；浏览器拒收版本号时退回声明版本；
- `createResilientDexieHandle()`：给「实例在几十处被当同步常量用」的老 store 用的
  兜底句柄——保留模块级实例形态，水合时对齐一次版本，换代时通过 `let` 导出
  （ESM live binding）让所有调用点自动用上新实例；
- `sanitizeDexieVersion()`：版本号过闸。NaN 用 `?? 默认值` 挡不住（`??` 只处理
  null/undefined），`Math.max(1, NaN)` 还是 NaN，交给 `indexedDB.open` 就是那条
  `Value is outside the 'unsigned long long' value range` 的 TypeError。

### `lib/kv-db.ts` 的四处加固

1. `probeStoredDbVersion` 超时兜底返回 `blocked: true`（原来谎报 `false`）；
2. `openDb` 拿到 `probe.blocked` 直接抛「正被本站其他标签页升级或占用，请关掉其他
   标签页后重试」——可重试错误，恢复交给拦截页的重试按钮；
3. `openWithGuard()`：Dexie `open` 的 5 秒超时守卫，两处 `candidate.open()` 都换成它；
   catch 里已有的 `candidate.close()` 同时兜住超时路径（close 会中止进行中的 open，
   不会留连接占着库）；
4. catch 里新增 `VersionError` 分支：重探一次，按库里真实版本重开；
5. 新增 `resetKvHydrationForRetry()`：作废卡死的在途水合；
6. 新增 `KV_HYDRATED_EVENT` 常量 + 入口派发。

---

## 三、`lib/` 持久化文件审计表

判定标准：凡是模块级 `new Dexie(...)` / `extends Dexie` + 固定 `version(n)` 打开、
没有版本抬高兜底的，一律改造。

> 自动校验：`test/storage-audit.test.ts` 会扫描 `lib/` 下所有直接构造 Dexie 的文件，
> 缺少兜底实现就直接红灯。**加新 store 时请跑一遍 `npm test`。**

### 已加固（本次改动）

| 文件 | 状态 | 说明 |
|---|---|---|
| `lib/kv-db.ts` | 已加固 | 超时按 blocked 收尾 + open 超时守卫 + VersionError 重探 + 重试出口 |
| `lib/settings-db.ts` | 已加固 | 按真实版本打开；失败不置 `_hydrated`、不置空缓存；并发去重；重试出口 |
| `lib/story-storage.ts` | 已加固 | 同上 + open 超时 + `registerDynamicPrefix(SESSION_BACKUP_PREFIX)` |
| `lib/chat-db.ts` | 已加固 | `createResilientDexieHandle`，`chatDb` 改 `let` 导出（live binding） |
| `lib/moments-db.ts` | 已加固 | 同上，`momentsDb` 改 `let` 导出 |
| `lib/vn-storage.ts` | 已加固 | 声明版本可传入（库版本更高时补齐声明），水合前 `ensure()` |
| `lib/map-storage.ts` | 已加固 | 同上，`hydrateMapStorage` 前 `ensure()` |
| `lib/dwelling-storage.ts` | 已加固 | 同上，失败时不再把「没读出来」当「没探索过」 |
| `lib/checkphone-storage.ts` | 已加固 | 同上 |
| `lib/reading-storage.ts` | 已加固 | 同上；`reconnect()` 里也先 `ensure()` 再重开 |
| `lib/media-cache-storage.ts` | 已加固 | 同上；存取/删除/列表前 `ensure()` |
| `lib/orb-menu-store.ts` | 已加固 | 删除两处模块作用域 `hydrateKvDb()`，改订阅 `KV_HYDRATED_EVENT` |
| `components/main-app.tsx` | 已接线 | 重试：`resetKvStorageState()` + `resetKvHydrationForRetry()`；水合成功后派发事件 |

### 原本就安全（说明原因）

| 文件 | 状态 | 原因 |
|---|---|---|
| `lib/idb-open.ts` | 原本安全 | 就是 `openIndexedDbAtLeast` 兜底实现本身（VersionError 时不带版本重开） |
| `lib/dexie-resilient.ts` | 原本安全 | 本次新增的兜底实现本身 |
| `lib/memory-storage.ts` | 原本安全 | 走 `openIndexedDbAtLeast`，无 Dexie |
| `lib/theme-storage.ts` | 原本安全 | 走 `openIndexedDbAtLeast`，无 Dexie |
| `lib/music-storage.ts` | 原本安全 | 走 `openIndexedDbAtLeast`，无 Dexie |
| `lib/data-management/idb.ts` | 原本安全 | 裸 IndexedDB 且版本由自己按「当前版本 +1」决定，不走固定常量 |
| `lib/wallet-storage.ts` | 原本安全 | 走 kv（`kvGet/kvSet`），版本由 `lib/kv-db.ts` 统一兜底 |
| `lib/backpack-storage.ts` | 原本安全 | 同上（`backpack_items_v1`） |
| `lib/widget-storage.ts` | 原本安全 | 同上 |
| `lib/weixin-storage.ts` | 原本安全 | 同上 |
| `lib/xiaohongshu-storage.ts` | 原本安全 | 同上 |
| `lib/tool-storage.ts` | 原本安全 | 同上 |
| `lib/api-log-store.ts` | 原本安全 | 同上 |
| `lib/calendar-storage.ts` | 原本安全 | 同上 |
| `lib/custom-app-storage.ts` | 原本安全 | 同上（含 `registerDynamicPrefix` 的数据桶） |
| `lib/desktop-layout-storage.ts` | 原本安全 | 同上 |
| `lib/character-storage.ts` / `character-version-storage.ts` / `character-world-storage.ts` / `character-roaming-storage.ts` | 原本安全 | 同上 |
| `lib/diary-entry-storage.ts` / `diary-image-storage.ts` | 原本安全 | kv / 复用主题素材库 |
| `lib/moment-storage.ts` / `moments-storage.ts` | 原本安全 | 同上 |
| `lib/shopping-storage.ts` / `timed-wake-storage.ts` / `menstrual-storage.ts` / `friend-request-storage.ts` | 原本安全 | 同上 |
| `lib/game-storage.ts` / `black-market-storage.ts` / `interview-magazine-storage.ts` / `cocreate-storage.ts` | 原本安全 | 同上 |
| `lib/chat-offline-storage.ts` / `chat-plugin-storage.ts` / `chat-asset-storage.ts` | 原本安全 | 同上（聊天图片复用主题素材库） |
| `lib/css-asset-storage.ts` / `css-scheme-storage.ts` / `custom-sticker-storage.ts` | 原本安全 | 同上 |
| `lib/vn-asset-storage.ts` / `reading-memory.ts` / `reading-marks.ts` | 原本安全 | 同上 |
| `lib/internal-capability-storage.ts` / `idle-reconnect-storage.ts` / `reality-bridge/storage.ts` | 原本安全 | 同上 |
| `components/world-builder/model-db.ts` / `scene-db.ts` | 原本安全 | 不在 `lib/`；裸 IndexedDB 且先不带版本打开、缺表时自行 +1 修复 |

---

## 四、测试矩阵（`test/`，vitest + fake-indexeddb）

| 用例文件 | 覆盖 |
|---|---|
| `test/kv-db.test.ts` | 探测三态（库不存在不建空库 / 正常读出版本 / 超时与 onblocked 都按 blocked）；空库（v1 无 object store）就地重建且数据不丢；版本被抬高按真实版本打开；非法版本号过闸不抛 `unsigned long long` TypeError；探测期被占住抛可重试错误；在途水合卡死时 `resetKvHydrationForRetry` 让下一次调用真重跑；open 挂死 5 秒后抛超时错 |
| `test/settings-db.test.ts` | 版本抬高后不再读到空预设；版本抬高后写入能真正落库；打不开时 `_hydrated` 保持 false、失败原因可查、写路径走追加不清库；重试出口能在占用解除后正常水合 |
| `test/story-storage.test.ts` | 版本抬高后会话与正文读得出、新建会话能落库；读不出来时 `_hydrated` 保持 false 且有错误可查；`reset` 出口能真正重跑 |
| `test/storage-audit.test.ts` | 静态审计：`lib/` 下每个直接构造 Dexie 的文件都必须有版本兜底；kv-db 的超时/重探/重试出口必须在位；settings/story 失败分支不得置 `_hydrated`；orb-menu-store 不得在模块作用域水合 |

跑法：`npm test`（`vitest run`）。

> 依赖：`vitest` + `fake-indexeddb`，没有引入其他新依赖，Dexie 版本未升级。
> 新增依赖后请本地跑一次 `npm install` 刷新 `package-lock.json`——CI 用 `npm ci`，
> 锁文件不同步时会退回 `npm install`（见 `.github/workflows/ci.yml` 的注释）。

---

## 五、CI（`.github/workflows/ci.yml`）

**只由 PR 与手动触发**（`pull_request` + `workflow_dispatch`），不监听 push。
直接推 main 时的部署安全性由部署平台（当前是 Netlify，见 `netlify.toml`）负责——它每次
推送都会构建一遍，CI 再跑一遍属重复劳动；而测试只要有一处没过，就会每推一次发一封失败邮件，噪声会淹掉真信号。
想跑回归：Actions → 左侧「CI」→ Run workflow。

顺序是：安装依赖 → 类型检查 → eslint → `npm test` → `npm run build`。

**只有 `test` 和 `build` 是门槛**（失败即红）；`typecheck` 与 `lint` 设了
`continue-on-error`，只作提示。原因：`next.config.mjs` 里已经关掉了构建期的类型检查与
eslint（`ignoreBuildErrors` / `ignoreDuringBuilds`），其注释列明项目存在若干历史 TS
错误（chat-message-list 缺模块、weixin 路由 socket 字段、world-builder prop 不匹配等）。
把这个当门槛的结果是「Vercel 部署成功、CI 每次推送都失败发邮件」，那种红没有信息量。

> 记住：**CI 红不等于线上坏了**。部署平台（当前是 Netlify）不跑这份 workflow，判断站点
> 是否正常看部署平台的构建结果；CI 红要当作「要么测试回归，要么构建挂了」来看。

Node 版本**固定为 `24`**，与 `package.json` 的 `engines` 写同一个大版本（`24.x`）。
这里刻意不用范围值：曾写成 `">=20"`，结果 Vercel 按范围解析成当时最新的 26.x，
而项目实际跑在 24.x，部署面板就出现「实际 26.x / 项目设置 24.x」的覆盖警告。
范围值会让每个托管平台各自解析成不同版本，平台改默认 Node 时项目会被悄悄带上去。

**两个不同的「Node 版本」警告，别混：**

| 警告 | 说的是谁 | 修法 |
|---|---|---|
| Vercel 面板「实际 26.x / 项目设置 24.x」 | **项目**跑在哪个 Node（由 `engines` 决定） | `engines` 写固定大版本 `24.x`，不写范围 |
| Actions「Node.js 20 已被弃用…actions/checkout@v4、actions/setup-node@v4」 | **Action 自身代码**的运行时（与构建用哪个 Node 无关） | Action 升到 `@v5`（v5 本身基于 node24） |

后者的成因：GitHub 淘汰了 Actions 的 node20 运行时，会把声明 node20 的 Action
强制搬到 node24 上跑——行为仍然正常，只是刷警告。本仓库的 `ci.yml` 与
`sync-lockfile.yml` 已升到 `actions/checkout@v5` / `actions/setup-node@v5`；
`node-version: "24"` 这一项与它无关，两者要分别改。

### 没有本地 node 环境时怎么同步锁文件

`package.json` 新增依赖后必须让 `package-lock.json` 跟上，否则托管平台走严格安装
（`npm ci`）会直接失败：

```
npm ci can only install packages when your package.json and package-lock.json are in sync
```

只有手机、跑不了 `npm install` 的话，用仓库自带的
`.github/workflows/sync-lockfile.yml`：

1. 打开仓库 Actions 页面 → 左侧选「Sync package-lock」→ **Run workflow**；
2. 它在 GitHub 的机器上跑 `npm install --package-lock-only`（只算锁文件，不装
   node_modules，几秒完成），有变化就自动提交回 `main`；
3. 跑完看提交记录里有没有一条 `chore(deps): 同步 package-lock...` 即可。

用的是 Actions 自带的 `GITHUB_TOKEN`，**不需要用户自己的 PAT**；提交带 `[skip ci]`，
不会额外触发一轮完整 CI。若 `main` 开了分支保护，这一步可能被拒，需要临时放开。

---

## 六、合并上游注意事项 ⚠

上游链路是活跃 fork：**xiaolongbao0709 → Siyuan-Deng → 本仓库**。合并上游之后，
**必须逐条核对下面这份清单**，防止上游代码把本地加固冲掉（这些都是「看起来改回去了
也能跑、但故障会复现」的地方）：

1. `lib/kv-db.ts`
   - [ ] 探测超时兜底返回的是 `blocked: true`（不是 `false`）
   - [ ] `openDb` 里 `if (probe.blocked) { throw ... }` 还在
   - [ ] 两处 `candidate.open()` 仍然走 `openWithGuard(candidate)`
   - [ ] catch 里的 `VersionError` 分支还在
   - [ ] `resetKvHydrationForRetry()` 与 `KV_HYDRATED_EVENT` 都还在
2. `components/main-app.tsx`
   - [ ] 重试按钮里 `resetKvStorageState()` **和** `resetKvHydrationForRetry()` 都在调用
   - [ ] 水合成功后派发 `KV_HYDRATED_EVENT`
3. `lib/settings-db.ts`
   - [ ] 不再是模块级 `new SettingsDatabase()`；走 `openDexieAtStoredVersion`
   - [ ] 失败分支里**没有** `_hydrated = true`、**没有**把三个缓存置空
   - [ ] `getSettingsHydrationError()` / `resetSettingsHydrationForRetry()` 还在
4. `lib/story-storage.ts`
   - [ ] 按真实版本打开；`readStoryTables` 里失败会重置实例
   - [ ] `registerDynamicPrefix(SESSION_BACKUP_PREFIX)` 还在
   - [ ] `resetStoryStorageHydrationForRetry()` 还在
5. `lib/orb-menu-store.ts`
   - [ ] 模块作用域**没有** `hydrateKvDb()` 调用，改为订阅 `KV_HYDRATED_EVENT`
6. 其余 store（`chat-db`、`moments-db`、`vn-storage`、`map-storage`、`dwelling-storage`、
   `checkphone-storage`、`reading-storage`、`media-cache-storage`）
   - [ ] 仍然走 `createResilientDexieHandle`；构造函数仍接受版本参数
   - [ ] `chatDb` / `momentsDb` 仍是 `let` 导出（若被改回 `const`，换代后别的模块
         会继续用已经 closed 的旧实例）
7. `lib/dexie-resilient.ts` 与 `lib/idb-open.ts`
   - [ ] 两个兜底实现文件都在、都没有被回退成固定版本
8. `test/` 与 `.github/workflows/ci.yml`
   - [ ] `npm test` 仍能跑；`test/storage-audit.test.ts` 仍然红灯能拦住回归
   - [ ] `package.json` 里 `test` / `typecheck` 脚本与 `engines` 没被删掉

> 最省事的核对方式：合完上游直接跑 `npm run typecheck && npm test`，
> 审计用例会把「被冲掉的兜底」直接点出文件名。
