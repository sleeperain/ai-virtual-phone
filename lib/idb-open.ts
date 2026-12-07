// Resilient IndexedDB open.
//
// Several stores open their database at a fixed version constant. The data
// backup/restore engine, however, bumps a database's version whenever it needs to
// create object stores. After restoring into a fresh browser the stored version
// can end up HIGHER than the code's constant, and `indexedDB.open(name, fixed)`
// then fails with "An attempt was made to open a database using a lower version
// than the existing version." — breaking that whole store.
//
// openIndexedDbAtLeast() opens normally at minVersion (so first-time creation and
// real upgrades run the onUpgrade callback), and only if that throws a VersionError
// (the stored DB is already newer) does it reopen without a version, adopting the
// existing schema — whose stores were already created by the restore.

export function openIndexedDbAtLeast(
  name: string,
  minVersion: number,
  onUpgrade: (db: IDBDatabase, oldVersion: number, tx: IDBTransaction | null) => void,
): Promise<IDBDatabase> {
  const openAt = (version?: number): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        // 版本号只接受 1 ~ 2^53-1 的整数：NaN / 负数 / 超范围会让 indexedDB.open
        // 直接抛 TypeError（Value is outside the 'unsigned long long' value range），
        // 调用方的 catch 只处理 VersionError，这个 store 就会被整块打成「打不开」。
        // 非法值一律退回不带版本的 open。
        req = typeof version === "number" && Number.isSafeInteger(version) && version >= 1
          ? indexedDB.open(name, version)
          : indexedDB.open(name);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = (event) => onUpgrade(req.result, event.oldVersion, req.transaction);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error(`打开数据库失败：${name}`));
      // blocked 时 req.error 恒为 null，原来 reject(null) 会让调用方的 .catch(() => null)
      // 把错误彻底吞掉，最后表现成「写入静默失败、界面上什么都没有」。
      // 这里给一个有意义的错误，至少能顺着日志/提示查到是被占用还是被拦。
      req.onblocked = () => reject(new Error(`数据库 ${name} 被其他页面或标签页占用，暂时打不开`));
    });

  return openAt(minVersion).catch((err: unknown) => {
    // The stored DB is already at a higher version (e.g. inflated by a restore) —
    // reopen at whatever version exists; its stores are already there.
    if (err instanceof DOMException && err.name === "VersionError") {
      return openAt(undefined);
    }
    throw err;
  });
}
