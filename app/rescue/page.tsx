"use client";

// 数据救援页（只读）。
//
// 用途：当主应用因为 IndexedDB 打不开而卡在启动拦截页时，用这个页面把当前 origin
// 里**还能读到的**数据原样导出成 JSON 文件。
//
// 铁律（改这个文件前先读一遍）：
//   1. 绝不写任何东西。不 createObjectStore、不 put、不 delete、不 clear、
//      不 deleteDatabase —— 启动拦截页存在的意义就是「别在读不到的状态下覆盖数据」，
//      救援页更不能破这个例。
//   2. 绝不用带版本号的 open。带版本会触发升级，等于改 schema。
//   3. 不带版本 open 一个**不存在**的库会新建一个空库，所以 onupgradeneeded 里
//      必须立刻 abort 掉事务，否则会在用户的存储里凭空多出空数据库。
//   4. 不 import 任何应用内部模块（kv-db / chat-db / data-management 等），
//      它们有模块级副作用（比如 Dexie 实例化后自动开库），这里必须完全独立。
//
// 访问路径：站点地址 + /rescue

import { useState } from "react";

/** indexedDB.databases() 不支持时的兜底清单（取自本项目的库名约定）。 */
const KNOWN_DB_NAMES = [
  "AiPhoneKvDB",
  "AiPhoneChatDB",
  "AiPhoneSettingsDB",
  "AiPhoneMediaCacheDB",
  "AiPhoneQaDB",
  "AiPhoneMomentsDB",
  "AiPhoneStoryDB",
  "AiPhoneVnDB",
  "AiPhoneMapDB",
  "AiPhoneDwellingDB",
  "AiPhoneCheckPhoneDB",
  "AiPhoneMascotDB",
  "ai_phone_memory_db_v1",
  "ai_phone_music_db_v1",
  "ai_phone_theme_db_v1",
  "reading-db",
  "reading-appearance-assets",
  "reading-raw-files",
  "world-builder-models",
  "world-builder-scenes",
];

type DbInfo = {
  name: string;
  stores: { name: string; count: number }[];
  error: string | null;
};

type LogLine = { kind: "info" | "ok" | "warn" | "err"; text: string };

const STYLE_BOX: React.CSSProperties = {
  border: "1px solid rgba(255,255,255,0.14)",
  borderRadius: 10,
  padding: "12px 14px",
  marginBottom: 10,
  background: "rgba(255,255,255,0.04)",
};

const STYLE_BTN: React.CSSProperties = {
  padding: "7px 16px",
  borderRadius: 14,
  border: "1px solid rgba(255,255,255,0.22)",
  background: "rgba(255,255,255,0.08)",
  color: "#e8e8ef",
  fontSize: 13,
  cursor: "pointer",
};

function errorName(error: unknown): string {
  if (error && typeof error === "object") {
    const maybe = error as { name?: unknown; message?: unknown };
    const name = typeof maybe.name === "string" ? maybe.name : "Error";
    const message = typeof maybe.message === "string" ? maybe.message : "";
    return message ? `${name}: ${message}` : name;
  }
  return String(error);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      // "data:xxx;base64,AAAA" → 只取逗号后面的部分
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("Blob 读取失败"));
    reader.readAsDataURL(blob);
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 把 IndexedDB 里的值转成可 JSON 化的结构。
 * Blob / ArrayBuffer 体积可能很大，但媒体缓存本来就是这么存的，只能照实带出去。
 */
async function encodeValue(value: unknown, depth = 0): Promise<unknown> {
  if (depth > 6) return "[嵌套过深已省略]";
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return { __type: "BigInt", value: value.toString() };
  if (value instanceof Date) return { __type: "Date", value: value.toISOString() };
  if (value instanceof Blob) {
    return { __type: "Blob", mime: value.type, size: value.size, base64: await blobToBase64(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { __type: "ArrayBuffer", base64: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return {
      __type: "TypedArray",
      name: value.constructor?.name ?? "Unknown",
      base64: bytesToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)),
    };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await encodeValue(item, depth + 1));
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = await encodeValue(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** 读出某个库的全部表名与记录数；库打不开时把错误带回来，而不是抛掉。 */
async function inspectDb(name: string): Promise<DbInfo> {
  return new Promise<DbInfo>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      // 不带版本：不触发升级
      request = indexedDB.open(name);
    } catch (error) {
      resolve({ name, stores: [], error: errorName(error) });
      return;
    }
    request.onupgradeneeded = () => {
      // 走到这里说明这个库本不存在。立刻中止，绝不留下一个空库。
      try {
        request.transaction?.abort();
      } catch {
        // 忽略：中止失败时下面的 onerror 会兜底
      }
    };
    request.onerror = () => {
      resolve({ name, stores: [], error: errorName(request.error ?? new Error("打开失败")) });
    };
    request.onblocked = () => {
      resolve({ name, stores: [], error: "被其他页面占用（请先关掉本站其它标签页）" });
    };
    request.onsuccess = () => {
      const db = request.result;
      void (async () => {
        const stores: { name: string; count: number }[] = [];
        try {
          for (const storeName of Array.from(db.objectStoreNames)) {
            let count = 0;
            try {
              const tx = db.transaction(storeName, "readonly");
              count = await new Promise<number>((res, rej) => {
                const req = tx.objectStore(storeName).count();
                req.onsuccess = () => res(req.result);
                req.onerror = () => rej(req.error);
              });
            } catch {
              count = -1; // -1 = 读不出来
            }
            stores.push({ name: storeName, count });
          }
          resolve({ name, stores, error: null });
        } catch (error) {
          resolve({ name, stores, error: errorName(error) });
        } finally {
          db.close();
        }
      })();
    };
  });
}

/** 导出一个库：逐表游标读取，遇到坏表只跳过它，不放弃整个库。 */
async function exportDb(
  name: string,
  targets: string[],
  onLog: (line: LogLine) => void,
): Promise<void> {
  const opened = await new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(name);
    } catch (error) {
      onLog({ kind: "err", text: `${name}: 打开失败 ${errorName(error)}` });
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      try {
        request.transaction?.abort();
      } catch {
        // 同上
      }
    };
    request.onerror = () => {
      onLog({ kind: "err", text: `${name}: 打开失败 ${errorName(request.error ?? new Error("未知错误"))}` });
      resolve(null);
    };
    request.onblocked = () => {
      onLog({ kind: "warn", text: `${name}: 被占用，已放弃` });
      resolve(null);
    };
    request.onsuccess = () => resolve(request.result);
  });
  if (!opened) return;

  const db = opened;
  const dump: Record<string, unknown> = {};
  try {
    const storeNames = targets.length > 0
      ? targets.filter((store) => db.objectStoreNames.contains(store))
      : Array.from(db.objectStoreNames);

    for (const storeName of storeNames) {
      onLog({ kind: "info", text: `${name} / ${storeName}: 读取中…` });
      const records: { key: unknown; value: unknown }[] = [];
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        await new Promise<void>((resolve, reject) => {
          const req = store.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              resolve();
              return;
            }
            // 先原样收着，游标排空后再异步序列化（IDB 事务里不能 await）
            records.push({ key: cursor.primaryKey, value: cursor.value });
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
          tx.onabort = () => reject(tx.error ?? new Error("事务中止"));
        });
      } catch (error) {
        onLog({ kind: "err", text: `${name} / ${storeName}: 读取失败，已跳过（${errorName(error)}）` });
        continue;
      }

      const encoded: { key: unknown; value: unknown }[] = [];
      for (const record of records) {
        try {
          encoded.push({ key: await encodeValue(record.key), value: await encodeValue(record.value) });
        } catch (error) {
          encoded.push({ key: null, value: `[单条记录序列化失败: ${errorName(error)}]` });
        }
      }
      dump[storeName] = encoded;
      onLog({ kind: "ok", text: `${name} / ${storeName}: ${encoded.length} 条` });
    }
  } finally {
    db.close();
  }

  const payload = {
    __rescue: true,
    exportedAt: new Date().toISOString(),
    dbName: name,
    stores: dump,
  };
  const text = JSON.stringify(payload);
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `rescue-${name}-${Date.now()}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);

  const mb = (blob.size / 1024 / 1024).toFixed(2);
  onLog({ kind: "ok", text: `${name}: 已导出 ${mb} MB` });
}

function downloadText(fileName: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export default function RescuePage() {
  const [dbs, setDbs] = useState<DbInfo[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [scanned, setScanned] = useState(false);

  const log = (line: LogLine) => setLogs((prev) => [...prev, line]);

  async function handleScan() {
    setBusy(true);
    setScanned(true);
    setLogs([]);
    setDbs([]);
    log({ kind: "info", text: "开始扫描本机数据库（只读，不写入任何东西）…" });

    let names: string[] = [];
    try {
      if (typeof indexedDB.databases === "function") {
        const list = await indexedDB.databases();
        names = list.map((item) => item.name).filter((name): name is string => Boolean(name));
        log({ kind: "info", text: `indexedDB.databases() 返回 ${names.length} 个库` });
      }
    } catch (error) {
      log({ kind: "warn", text: `indexedDB.databases() 不可用（${errorName(error)}），改用已知库名逐个探测` });
    }
    if (names.length === 0) {
      names = [...KNOWN_DB_NAMES];
      log({ kind: "info", text: `改为逐个探测 ${names.length} 个已知库名` });
    }

    const result: DbInfo[] = [];
    for (const name of names) {
      const info = await inspectDb(name);
      if (info.error) {
        log({ kind: "err", text: `${name}: ${info.error}` });
      } else {
        const total = info.stores.reduce((sum, store) => sum + Math.max(0, store.count), 0);
        log({ kind: "ok", text: `${name}: ${info.stores.length} 张表 / ${total} 条` });
      }
      result.push(info);
    }
    setDbs(result);
    setBusy(false);
    log({ kind: "info", text: "扫描结束。能列出来的库都是「打得开」的，点它后面的按钮导出。" });
  }

  async function handleExportOne(info: DbInfo) {
    setBusy(true);
    await exportDb(info.name, [], log);
    setBusy(false);
  }

  function handleExportLocalStorage() {
    try {
      const records: Record<string, string> = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key) continue;
        const value = localStorage.getItem(key);
        if (value !== null) records[key] = value;
      }
      downloadText(
        `rescue-localStorage-${Date.now()}.json`,
        JSON.stringify({ __rescue: true, exportedAt: new Date().toISOString(), records }, null, 2),
        "application/json",
      );
      log({ kind: "ok", text: `localStorage: 已导出 ${Object.keys(records).length} 个键` });
    } catch (error) {
      log({ kind: "err", text: `localStorage 读取失败: ${errorName(error)}` });
    }
  }

  // 「先导重要的」：出问题最要紧的是 kv（角色/设置/记录）和聊天库
  const KV_DB = "AiPhoneKvDB";
  const kvInfo = dbs.find((item) => item.name === KV_DB);
  const usable = dbs.filter((item) => !item.error);

  return (
    <main style={{ minHeight: "100dvh", background: "#0c0c12", color: "#e8e8ef", padding: "22px 18px 60px", fontFamily: "system-ui, -apple-system, sans-serif" }}>
      <h1 style={{ fontSize: 18, fontWeight: 700, margin: "0 0 6px" }}>数据救援（只读）</h1>
      <p style={{ fontSize: 12, lineHeight: 1.8, opacity: 0.7, margin: "0 0 18px" }}>
        这个页面不加载主应用，也<b>不会写入、删除任何数据</b>。它只尝试把本机 IndexedDB 里还能读到的内容导出成 JSON 文件。
        导出后请先存到别的地方，再考虑修复浏览器。
      </p>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
        <button type="button" onClick={handleScan} disabled={busy} style={{ ...STYLE_BTN, opacity: busy ? 0.5 : 1 }}>
          {scanned ? "重新扫描" : "扫描本机数据库"}
        </button>
        <button type="button" onClick={handleExportLocalStorage} disabled={busy} style={{ ...STYLE_BTN, opacity: busy ? 0.5 : 1 }}>
          导出 localStorage
        </button>
        {kvInfo && !kvInfo.error ? (
          <button
            type="button"
            onClick={() => { void handleExportOne(kvInfo); }}
            disabled={busy}
            style={{ ...STYLE_BTN, border: "1px solid rgba(120,220,160,0.5)", color: "#a8f0c4", opacity: busy ? 0.5 : 1 }}
          >
            先导 AiPhoneKvDB（角色/设置）
          </button>
        ) : null}
      </div>

      {scanned && dbs.length > 0 && usable.length === 0 ? (
        <div style={{ ...STYLE_BOX, border: "1px solid rgba(255,120,120,0.4)", background: "rgba(255,120,120,0.10)", color: "#ff9a9a", fontSize: 12, lineHeight: 1.8 }}>
          所有数据库都打不开——这是浏览器底层存储故障（常见报错是 UnknownError / Internal error opening backing store），不是本页读错了库，换页面重试也一样。
          <br />能做的：① 关掉本站所有其它标签页，完全退出浏览器再打开；② 确认没开无痕/隐私模式、系统磁盘没满；
          <br />③ <b>不要</b>点「清除站点数据」，那会连同数据一起删掉；④ 之前导出过备份的话，修复后在「设置 → 数据管理」里重新导入即可。
        </div>
      ) : null}

      {dbs.length > 0 ? (
        <div style={{ marginBottom: 18 }}>
          <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 8 }}>
            共 {dbs.length} 个库，其中 {usable.length} 个打得开
          </div>
          {dbs.map((info) => (
            <div key={info.name} style={STYLE_BOX}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <div style={{ fontSize: 13, fontWeight: 600, wordBreak: "break-all" }}>{info.name}</div>
                <button
                  type="button"
                  onClick={() => { void handleExportOne(info); }}
                  disabled={busy || Boolean(info.error)}
                  style={{ ...STYLE_BTN, padding: "5px 12px", fontSize: 12, opacity: info.error ? 0.4 : busy ? 0.5 : 1 }}
                >
                  导出
                </button>
              </div>
              {info.error ? (
                <div style={{ fontSize: 11, color: "#ff9a9a", marginTop: 6, wordBreak: "break-all" }}>打不开：{info.error}</div>
              ) : (
                <div style={{ fontSize: 11, opacity: 0.6, marginTop: 6 }}>
                  {info.stores.map((store) => `${store.name}(${store.count < 0 ? "读取失败" : store.count})`).join("、") || "（空库）"}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {logs.length > 0 ? (
        <div>
          <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 8 }}>日志</div>
          <div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, lineHeight: 1.7, maxHeight: 320, overflow: "auto", padding: "10px 12px", borderRadius: 10, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.12)" }}>
            {logs.map((line, index) => (
              <div
                key={index}
                style={{
                  color: line.kind === "err" ? "#ff9a9a" : line.kind === "warn" ? "#ffcf8a" : line.kind === "ok" ? "#a8f0c4" : "#c9c9d2",
                  wordBreak: "break-all",
                }}
              >
                {line.text}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </main>
  );
}
