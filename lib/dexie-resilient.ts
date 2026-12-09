// lib/dexie-resilient.ts
// Dexie 版的「按库里真实版本打开」。
//
// 故障：数据恢复（lib/data-management/idb.ts 的 ensureStores）建缺失的 object
// store 时用的是「当前库版本 + 1」，任何一次恢复/导入备份都可能把某个库抬到
// 代码声明版本之上。此后模块级 `new XxxDatabase()` + 固定 version(1) 的实例一
// open 就是 VersionError（An attempt was made to open a database using a lower
// version than the existing version），这个 store 的所有读写全废；水合的 catch
// 若还把缓存置空、照常标「已水合」，用户看到的是空数据，下一次写入就把真数据
// 覆盖掉——这就是「启动拦截页 + 静默丢档」的根因。
//
// 修法（与 lib/kv-db.ts 的 openDb 同一套思路，抽出来给各 store 复用）：
//   1) 先不带版本号探测库里真实版本，不升级、不改 schema；
//   2) 按真实版本构造 Dexie 实例（版本必须在构造时定，Dexie 的 version() 只
//      允许在 open 之前调用，open 过再补版会抛 SchemaError）；
//   3) open 带超时：被别的标签页的升级请求占住时 indexedDB 不会回调，裸 open
//      会永久挂起，拦截页的「重试」也就永远等不到结果；
//   4) open 撞上 VersionError 时重探一次，按库里真实版本重开。
//
// 只做这几件事，不碰任何业务逻辑。

import Dexie from "dexie";

/** IndexedDB 只接受 1 ~ 2^53-1 的整数版本号，超出范围 indexedDB.open 会抛
 *  TypeError（Value is outside the 'unsigned long long' value range）。
 *  探测结果是 NaN 时 `?? 默认值` 挡不住（?? 只处理 null/undefined），
 *  所以任何要传给 indexedDB.open 的版本号都必须先过这道闸。 */
const MAX_DB_VERSION = 2 ** 53 - 1;

/** 探测超时：被别的标签页的升级请求挡住的典型表现就是迟迟不回调。 */
const PROBE_TIMEOUT_MS = 1500;

/** open 超时：比探测宽松一些（open 可能要真的建表/写数据）。 */
const OPEN_TIMEOUT_MS = 5000;

export type DexieDbProbe = {
  /** 库里真实的版本号；读不到为 null。 */
  version: number | null;
  /** 底层给出的错误；null 表示没报错（可能只是超时）。 */
  error: unknown;
  /** true=被别的标签页的升级/占用挡住，跟存储损坏是两回事。 */
  blocked: boolean;
  /** true=库原本不存在（探测时触发了建库请求，已中止）；须交给 Dexie 按声明版本建。 */
  missing: boolean;
};

/** 版本号过闸：非法值一律当「没探测到」处理，绝不原样交给 indexedDB.open。 */
export function sanitizeDexieVersion(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
  if (value > MAX_DB_VERSION) return null;
  return value;
}

/** 「版本号非法」的 TypeError：重开一次就能好，别当成存储损坏。 */
export function isIllegalDexieVersionError(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const message = err.message || "";
  return message.includes("unsigned long long")
    || message.includes("IDBFactory")
    || message.includes("indexedDB.open")
    || message.includes("Value is outside");
}

/** 库里版本高于声明版本时浏览器抛的 VersionError（Dexie 会原样透出底层错误）。 */
export function isVersionError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const maybe = current as { name?: string; message?: string; inner?: unknown; cause?: unknown };
    if (maybe.name === "VersionError") return true;
    if (typeof maybe.message === "string" && /lower version|VersionError/i.test(maybe.message)) return true;
    current = maybe.inner ?? maybe.cause;
  }
  return false;
}

/**
 * 读库里真实的版本号：不带版本号打开，不触发升级，也不改 schema。
 *
 * 返回 error 的用途：UnknownError（Internal error opening backing store）这类
 * 底层故障下再 open 一次只会多一条同样的错，并且把实例标成 closed。
 */
export function probeDexieVersion(name: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<DexieDbProbe> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || typeof indexedDB === "undefined") {
      resolve({ version: null, error: null, blocked: false, missing: false });
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(name);
    } catch (error) {
      resolve({ version: null, error, blocked: false, missing: false });
      return;
    }
    let settled = false;
    const finish = (result: DexieDbProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    // 被别的标签页的升级请求占住时 onsuccess 不会来。超时按「疑似被占用」收尾，
    // 绝不能报成 clean 状态——那会让上层拿声明版本硬开，然后一直挂起。
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ version: null, error: null, blocked: true, missing: false });
    }, timeoutMs);
    // 库不存在时 onupgradeneeded 会触发：必须立刻中止，绝不能留下一个空库。
    // 留空不处理的后果是「探测」把库建成 v1 且没有任何 object store，随后 Dexie
    // 按同一版本打开会认为无需升级，.stores() 根本不执行 → 表永远建不出来。
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      try {
        request.transaction?.abort();
      } catch {
        // 中止失败也无妨：下面的 onerror 会兜住，按「库不存在」处理
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        // 已经超时放弃了：这次连接没人要，关掉防泄漏
        db.close();
        return;
      }
      finish({
        version: sanitizeDexieVersion(db.version),
        error: null,
        blocked: false,
        missing: false,
      });
      db.close();
    };
    request.onerror = () => {
      // 这次 error 是我们自己中止建库造成的 AbortError：库原本不存在，
      // 属于正常情况，交给 Dexie 按声明版本创建，不能当成存储故障。
      if (missing) {
        finish({ version: null, error: null, blocked: false, missing: true });
        return;
      }
      finish({ version: null, error: request.error ?? new Error(`打开数据库失败：${name}`), blocked: false, missing: false });
    };
    request.onblocked = () => {
      finish({ version: null, error: null, blocked: true, missing: false });
    };
  });
}

/**
 * 带超时的 open。裸 open 在「被别的标签页的升级请求占住」时会永久挂起，
 * 启动水合就跟着挂死，用户只能看到一直转圈或者干脆白屏。
 */
export function openDexie(db: Dexie, timeoutMs: number = OPEN_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("数据库打开超时（可能被其他标签页占用）")), timeoutMs);
    db.open()
      .then(() => { clearTimeout(timer); resolve(); })
      .catch((err) => { clearTimeout(timer); reject(err); });
  });
}

/**
 * 给「模块级已经有实例、调用点遍地」的库用的兜底句柄。
 *
 * 为什么不能直接改成 `await openDexieAtStoredVersion()`：这些库的实例在几十处
 * 调用点被当作同步常量用（`chatDb.messages.put(...)`），改成异步拿实例要动一大片
 * 业务代码。这里保留「模块级实例」的形态，只在启动水合时探一次真实版本：
 * 版本被抬高（恢复备份导致）就新建一个按真实版本打开的实例，并通过可变的
 * 模块级导出（ESM live binding）让所有调用点自动用上新实例；
 * 旧实例此时已经处于 closed 状态（open 失败），继续用它只会一直 DatabaseClosedError。
 */
export type ResilientDexieHandle<T extends Dexie> = {
  /** 当前实例（可能是初始的、也可能是修好版本后的）。 */
  readonly current: T;
  /**
   * 按库里真实版本对齐实例。水合开头调一次即可；失败返回错误，由调用方决定
   * 是否当作「读失败」处理。
   */
  ensure(): Promise<{ ok: boolean; error?: unknown }>;
  /** 作废缓存的状态，让下一次 ensure 重新探测（重试入口用）。 */
  reset(): void;
};

export function createResilientDexieHandle<T extends Dexie>(options: {
  name: string;
  declaredVersion: number;
  create: (version: number) => T;
  /** 实例换代时同步给模块级可变导出（ESM live binding）。 */
  onSwap?: (db: T) => void;
}): ResilientDexieHandle<T> {
  const { name, declaredVersion, create } = options;
  let instance = create(declaredVersion);
  let opening: Promise<{ ok: boolean; error?: unknown }> | null = null;

  const align = async (): Promise<{ ok: boolean; error?: unknown }> => {
    // 先按声明版本开；打不开再按库里真实版本重建。不用 probeDexieVersion 先探——
    // 声明版本正常时不该多付一次 open 的代价。
    try {
      await openDexie(instance);
      return { ok: true };
    } catch (err) {
      const realVersion = sanitizeDexieVersion(instance.verno);
      try {
        instance.close();
      } catch {
        // 关不掉也不影响判断
      }
      if (isVersionError(err)) {
        // 库版本被抬高（多为恢复备份）：按真实版本重建实例。
        const probed = await probeDexieVersion(name);
        const target = sanitizeDexieVersion(probed.version) ?? realVersion ?? declaredVersion;
        const next = create(Math.max(target, declaredVersion));
        try {
          await openDexie(next);
          instance = next;
          options.onSwap?.(next);
          console.warn(`[Dexie] 库「${name}」版本被抬到 ${target}，已按真实版本重新打开（多为恢复备份导致）`);
          return { ok: true };
        } catch (retryErr) {
          try {
            next.close();
          } catch {
            // 同上
          }
          return { ok: false, error: retryErr };
        }
      }
      return { ok: false, error: err };
    }
  };

  return {
    get current() {
      return instance;
    },
    ensure() {
      if (!opening) {
        opening = align().finally(() => {
          opening = null;
        });
      }
      return opening;
    },
    reset() {
      opening = null;
    },
  };
}

export type ResilientOpenOptions<T extends Dexie> = {
  /** 库名（与 Dexie 构造里的名字一致） */
  name: string;
  /** 代码里声明的库版本（schema 最高版本） */
  declaredVersion: number;
  /** 按指定版本构造实例；schema 全部在 create 里声明 */
  create: (version: number) => T;
  /** open 超时（毫秒） */
  openTimeoutMs?: number;
  /** 探测超时（毫秒） */
  probeTimeoutMs?: number;
};

/**
 * 按库里真实版本打开一个 Dexie 库。
 *
 * 调用方一律用 `await` 拿实例：版本号只能在构造时定，没法在模块作用域同步
 * 探出真实版本，所以「模块级 new XxxDatabase()」这个写法本身就是版本抬高的
 * 故障源。
 */
export async function openDexieAtStoredVersion<T extends Dexie>(options: ResilientOpenOptions<T>): Promise<T> {
  const { name, create } = options;
  const declared = sanitizeDexieVersion(options.declaredVersion) ?? 1;
  const openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;

  // 探测超时不能一次就判「被占用」。1.5 秒在手机上太短：冷启动、库较大、
  // 页面刚唤醒时，一次正常的 open 也可能超过这个时间，于是被误判成
  // 「正被其他标签页占用」，水合直接失败——预设、世界书、正则全部读不出来，
  // 聊天静默退回内置预设、世界书完全不注入（用户实报的高频故障）。
  // 所以：超时先按更长的时限重探一次，仍然不行才认定真的被占用。
  const baseProbeTimeout = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  let probe = await probeDexieVersion(name, baseProbeTimeout);
  if (probe.blocked) {
    probe = await probeDexieVersion(name, baseProbeTimeout * 3);
  }
  if (probe.blocked) {
    // 两次都超时但底层没报错：多半是设备慢而不是真被占用。这里仍然尝试
    // 直接 open（openDexie 自己有 5 秒超时，不会永久挂起），失败再往上报，
    // 免得把「慢」永久判成「坏」。
    const fallback = create(sanitizeDexieVersion(options.declaredVersion) ?? 1);
    try {
      await openDexie(fallback, openTimeoutMs);
      return fallback;
    } catch {
      try {
        fallback.close();
      } catch {
        // 关不掉不影响判断
      }
    }
    throw new Error(`本地数据库「${name}」正被本站其他标签页升级或占用，请关掉其他标签页后重试`);
  }
  if (probe.error && !isIllegalDexieVersionError(probe.error)) {
    throw probe.error;
  }

  const probedVersion = sanitizeDexieVersion(probe.version);
  // 三种情况：
  // 1) 库不存在（首次部署/新 origin）：按声明版本建，Dexie 会执行 .stores()；
  // 2) 库里版本比声明版本低（旧库）：按声明版本打开，走正常的升级把新表建出来；
  // 3) 库里版本被恢复备份抬高：按库里版本打开，Dexie 算出的 diff 为空，不动数据。
  let version = probedVersion ?? declared;
  if (probe.missing || probedVersion === null || probedVersion < declared) version = declared;
  version = sanitizeDexieVersion(version) ?? declared;

  let candidate = create(version);
  try {
    await openDexie(candidate, openTimeoutMs);
    return candidate;
  } catch (err) {
    // 关掉再重开。close() 会中止进行中的 open，不会留一个连接占着库——
    // 挂起/超时这条路径也靠它收尾。
    try {
      candidate.close();
    } catch {
      // 关不掉也不影响后面的判断
    }
    if (isVersionError(err)) {
      // 探测超时/竞态导致按声明版本打开失败：重探一次，按库里真实版本重开。
      const reprobe = await probeDexieVersion(name, options.probeTimeoutMs ?? PROBE_TIMEOUT_MS);
      const realVersion = sanitizeDexieVersion(reprobe.version)
        ?? sanitizeDexieVersion(candidate.verno)
        ?? declared;
      const retry = create(realVersion > declared ? realVersion : declared);
      try {
        await openDexie(retry, openTimeoutMs);
        console.warn(`[Dexie] 库「${name}」版本被抬到 ${realVersion}，已按真实版本打开（多为恢复备份导致）`);
        return retry;
      } catch (retryErr) {
        try {
          retry.close();
        } catch {
          // 同上
        }
        throw retryErr;
      }
    }
    if (isIllegalDexieVersionError(err) && version !== declared) {
      // 浏览器仍然拒收版本号：退回声明版本重开一次。这类错跟数据损坏无关。
      const fallback = create(declared);
      try {
        await openDexie(fallback, openTimeoutMs);
        return fallback;
      } catch (fallbackErr) {
        try {
          fallback.close();
        } catch {
          // 同上
        }
        throw fallbackErr;
      }
    }
    throw err;
  }
}
