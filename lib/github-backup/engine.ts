import { buildSingleSourcePayload, getBackupModules } from "../data-management/backup";
import { clearSource, importSource } from "../data-management/idb";
import { createMediaCollector, utf8Bytes, type MediaResolver } from "../data-management/serializers";
import type { DataModuleId, DataSource, ModulePayload, SourceBackup } from "../data-management/types";
import { kvGet, kvSet, registerKvMigration } from "../kv-db";
import { sha256BlobHex, sha256TextHex } from "../sha256-stream";
import {
  assertRepoIsPrivate,
  commitChanges,
  createBlob,
  ensureBackupBranch,
  getBlobBytes,
  getBranchHead,
  getTreeMap,
  MAX_GITHUB_OBJECT_BYTES,
  type TreeChange,
} from "./client";
import {
  GITHUB_BACKUP_MANIFESTS_DIR,
  GITHUB_BACKUP_OBJECTS_DIR,
  gitHubBackupIdentity,
  isEncryptionReady,
  type GitHubBackupConfig,
} from "./config";
import {
  createCipher,
  cipherDescriptor,
  decryptBytes,
  encryptBytes,
  type BackupCipher,
  type ManifestEncryption,
} from "./crypto";

/**
 * 备份到 GitHub 私有仓库的引擎。
 *
 * 仓库布局（全部落在 <dir>/ 下）：
 *   objects/<内容哈希>.gz            模块数据，gzip 后按内容哈希寻址
 *   objects/<内容哈希>.<k>.gz        超过 40MB 时切片
 *   objects/media-<sha256>.<k>.bin   媒体二进制，按内容哈希去重
 *   manifests/<时间戳>.json          一份备份的清单（提交点）
 *
 * 去重是这套设计的核心：对象名就是内容哈希，所以同一个文件无论出现在
 * 多少次备份里，仓库中都只存一份。第二次之后每次备份通常只新增几条消息
 * 和几张新图，而不是把 200MB 重新推一遍。
 */

const STATE_KEY = "ai_phone_github_backup_state_v1";
registerKvMigration(STATE_KEY);

export type GitHubBackupManifestSource = {
  index: number;
  label: string;
  records: number;
  bytes: number;
  hash: string;
  parts: string[];
  mediaRefs: string[];
};

export type GitHubBackupManifestModule = {
  id: DataModuleId;
  label: string;
  records: number;
  bytes: number;
  hash: string;
  sources: GitHubBackupManifestSource[];
  mediaRefs: string[];
};

export type GitHubBackupManifestMedia = { ref: string; bytes: number; parts: string[] };

export type GitHubBackupManifest = {
  format: "ai-phone-github-backup";
  version: 1;
  createdAt: string;
  origin: string;
  totalBytes: number;
  totalRecords: number;
  combinedHash: string;
  modules: GitHubBackupManifestModule[];
  media: GitHubBackupManifestMedia[];
  /** 存在即表示对象内容已加密；salt 随清单一起存，换设备靠它派生同一把密钥。 */
  encryption?: ManifestEncryption;
};

export type GitHubBackupState = {
  /** 配置身份指纹；换仓库/分支后旧状态自动作废。 */
  identity?: string;
  lastManifestPath?: string;
  lastCreatedAt?: string;
  /**
   * 最近一次「检查并确认无需备份」的时间。
   * 调度器用它判断到期：否则数据长期不变时，每 5 分钟就会把所有模块重读一遍算哈希，
   * 在手机上表现为明显耗电发烫。与 lastCreatedAt（真实备份时间）分开记，UI 才不会说谎。
   */
  lastCheckedAt?: string;
  lastTotalBytes?: number;
  lastTotalRecords?: number;
  lastCombinedHash?: string;
  lastResult?: "ok" | "skipped" | "error";
  lastError?: string;
};

export function loadGitHubBackupState(): GitHubBackupState {
  try {
    const raw = kvGet(STATE_KEY);
    return raw ? (JSON.parse(raw) as GitHubBackupState) : {};
  } catch {
    return {};
  }
}

function saveGitHubBackupState(state: GitHubBackupState): void {
  kvSet(STATE_KEY, JSON.stringify(state));
}

export type GitHubProgress = { percent: number; detail: string };

export type GitHubBackupOptions = {
  /** 只备份部分模块（缺省为全部）。 */
  moduleIds?: DataModuleId[];
  force?: boolean;
  excludeMedia?: boolean;
  onProgress?: (p: GitHubProgress) => void;
};

export type GitHubBackupRunResult = {
  status: "ok" | "skipped";
  uploadedObjects: number;
  totalBytes: number;
  totalRecords: number;
  manifestPath: string;
};

// ── 路径与小工具 ──

/**
 * 对象路径。
 *
 * 加密对象必须落在独立子目录：对象名是「明文」的内容哈希，加密与明文会算出
 * 同一个名字。若共用路径，用户先明文备份一次、再开启加密备份时，uploadObject
 * 会因为「路径已存在」直接复用那份明文对象，而新清单却标着 encryption——
 * 恢复时拿明文去解密必然失败，表现为「口令正确却报解密失败、数据回不来」。
 * 加一层 enc/ 前缀让两种存储格式互不干扰。
 */
function objectPath(config: GitHubBackupConfig, name: string, encrypted: boolean): string {
  return `${config.dir}/${GITHUB_BACKUP_OBJECTS_DIR}/${encrypted ? "enc/" : ""}${name}`;
}

function manifestPath(config: GitHubBackupConfig, stamp: string): string {
  return `${config.dir}/${GITHUB_BACKUP_MANIFESTS_DIR}/${stamp}.json`;
}

/**
 * 切片尺寸要比 createBlob 的上限小一圈：AES-GCM 会给每个分片加上 iv(12)
 * 加认证标签(16) 字节。若按 40MB 整切，加密后的分片必然略超 40MB，
 * 被 createBlob 当成「对象过大」拒绝——明明没超却报错，用户完全无从下手。
 */
const PLAIN_SLICE_BYTES = MAX_GITHUB_OBJECT_BYTES - 1024;

function sliceBytes(bytes: Uint8Array, max: number): Uint8Array[] {
  if (bytes.length <= max) return [bytes];
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += max) {
    parts.push(bytes.subarray(offset, offset + max));
  }
  return parts;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") return bytes;
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzipBytes(bytes: Uint8Array): Promise<string> {
  if (typeof DecompressionStream === "undefined") return new TextDecoder().decode(bytes);
  try {
    const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  } catch {
    // 浏览器不支持 CompressionStream 时是按未压缩存的。
    return new TextDecoder().decode(bytes);
  }
}

function isRestorablePayload(value: unknown, moduleId: DataModuleId): value is ModulePayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<ModulePayload>;
  if (payload.moduleId !== moduleId || !Array.isArray(payload.sources) || payload.sources.length === 0) return false;
  return payload.sources.every((source) => {
    if (!source || typeof source !== "object") return false;
    if (source.type === "kv" || source.type === "localStorage") return Array.isArray(source.records);
    return source.type === "indexeddb" && typeof source.dbName === "string" && Array.isArray(source.stores);
  });
}

function isValidManifest(value: unknown): value is GitHubBackupManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<GitHubBackupManifest>;
  return manifest.format === "ai-phone-github-backup"
    && manifest.version === 1
    && typeof manifest.createdAt === "string"
    && Number.isFinite(Date.parse(manifest.createdAt))
    && typeof manifest.totalBytes === "number"
    && typeof manifest.totalRecords === "number"
    && typeof manifest.combinedHash === "string"
    && Array.isArray(manifest.modules)
    // 加密参数来自仓库内容（可能是被改过的清单），必须校验形状再拿去派生密钥。
    && (manifest.encryption === undefined || (
      manifest.encryption
      && typeof manifest.encryption.salt === "string"
      && manifest.encryption.salt.length > 0
      && typeof manifest.encryption.iterations === "number"
      && Number.isFinite(manifest.encryption.iterations)
      && manifest.encryption.iterations >= 10_000
      && manifest.encryption.iterations <= 10_000_000
    ))
    && manifest.modules.every((mod) => (
      mod
      && typeof mod.id === "string"
      && typeof mod.label === "string"
      && Array.isArray(mod.sources)
      && mod.sources.every((source) => (
        source
        && Array.isArray(source.parts)
        && source.parts.every((part) => typeof part === "string" && part.length > 0)
      ))
    ));
}

/** 备份目录下已有的清单，新的在前。 */
export function listManifestPaths(config: GitHubBackupConfig, treeMap: Map<string, string>): string[] {
  const prefix = `${config.dir}/${GITHUB_BACKUP_MANIFESTS_DIR}/`;
  return Array.from(treeMap.keys())
    .filter((path) => path.startsWith(prefix) && path.endsWith(".json"))
    .sort((a, b) => b.localeCompare(a));
}

async function readManifest(
  config: GitHubBackupConfig,
  treeMap: Map<string, string>,
  path: string,
): Promise<GitHubBackupManifest> {
  const sha = treeMap.get(path);
  if (!sha) throw new Error("仓库中找不到该备份清单。");
  const bytes = await getBlobBytes(config, sha);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("该备份清单已损坏，无法解析。");
  }
  if (!isValidManifest(parsed)) throw new Error("该备份清单格式不受支持或字段缺失。");
  return parsed;
}

export type GitHubBackupListItem = {
  path: string;
  createdAt: string;
  totalBytes: number;
  totalRecords: number;
  /** 该备份是否加密；恢复时需要口令。 */
  encrypted?: boolean;
  error?: string;
};

function stampToIso(path: string): string {
  const name = path.split("/").pop() ?? "";
  const match = /^(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\.json$/.exec(name);
  return match ? `${match[1]}${match[2]}:${match[3]}:${match[4]}.${match[5]}` : new Date(0).toISOString();
}

/** 列出可恢复的备份（新→旧）。清单读失败的不阻塞列表，标记为损坏。 */
export async function listGitHubBackups(config: GitHubBackupConfig): Promise<GitHubBackupListItem[]> {
  // 只读操作不该创建分支：以前这里调 ensureBackupBranch，用户只是点开
  // 「云端恢复」看一眼，仓库里就会多出一条空备份分支，令人困惑。
  // 分支不存在说明还没备份过，直接返回空列表即可。
  const head = await getBranchHead(config);
  if (!head) return [];
  const treeMap = await getTreeMap(config, head.treeSha);
  const items: GitHubBackupListItem[] = [];
  for (const path of listManifestPaths(config, treeMap)) {
    try {
      const manifest = await readManifest(config, treeMap, path);
      items.push({
        path,
        createdAt: manifest.createdAt,
        totalBytes: manifest.totalBytes,
        totalRecords: manifest.totalRecords,
        encrypted: Boolean(manifest.encryption),
      });
    } catch (error) {
      items.push({
        path,
        createdAt: stampToIso(path),
        totalBytes: 0,
        totalRecords: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return items;
}

// ── 备份 ──

let operationRunning: "backup" | "restore" | null = null;

async function withOperationLock<T>(kind: "backup" | "restore", task: () => Promise<T>): Promise<T> {
  if (operationRunning) throw new Error("已有 GitHub 备份或恢复正在运行，请等待它完成。");
  operationRunning = kind;
  try {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) return await task();
    return await locks.request(
      "ai-phone-github-backup-v1",
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error("另一个页面正在执行 GitHub 备份或恢复，请稍后再试。");
        return task();
      },
    );
  } finally {
    operationRunning = null;
  }
}

export async function runGitHubBackup(
  config: GitHubBackupConfig,
  options: GitHubBackupOptions = {},
): Promise<GitHubBackupRunResult> {
  try {
    return await withOperationLock("backup", () => runGitHubBackupInternal(config, options));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    saveGitHubBackupState({ ...loadGitHubBackupState(), identity: gitHubBackupIdentity(config), lastResult: "error", lastError: message });
    throw error;
  }
}

async function runGitHubBackupInternal(
  config: GitHubBackupConfig,
  options: GitHubBackupOptions,
): Promise<GitHubBackupRunResult> {
  const onProgress = options.onProgress ?? (() => {});
  onProgress({ percent: 1, detail: "连接 GitHub…" });

  const identity = gitHubBackupIdentity(config);
  const previous = loadGitHubBackupState();
  const state: GitHubBackupState = previous.identity === identity ? previous : { identity };

  // 公开仓库硬拦截：写在任何上传动作之前。自动备份同样走这条路径，
  // 所以即使配置是旧的（或仓库中途被改成 Public），也推不上去。
  await assertRepoIsPrivate(config);

  // 开了加密就必须能真加密：口令/salt 缺失时直接报错，
  // 绝不「静默退回明文上传」——那会让用户以为加了密，其实明文躺在仓库里。
  if (config.encrypt && !isEncryptionReady(config)) {
    throw new Error("备份加密已开启，但口令或 salt 不完整。请在配置里重新设置加密口令。");
  }
  let cipher: BackupCipher | null = null;
  if (config.encrypt) {
    onProgress({ percent: 1, detail: "派生加密密钥…" });
    cipher = await createCipher(config.passphrase.trim(), config.encryptSalt.trim());
  }

  const head = await ensureBackupBranch(config);
  // 一次性拿到全仓库路径表：对象是否已存在、有哪些清单，全从这里判断。
  onProgress({ percent: 3, detail: "读取仓库文件列表…" });
  const treeMap = await getTreeMap(config, head.treeSha);

  // 已存在的对象不再上传（对象名 = 内容哈希，存在即内容一致）
  const pending: TreeChange[] = [];
  const plannedPaths = new Set<string>();
  let uploadedObjects = 0;
  let totalBytes = 0;
  let totalRecords = 0;

  const uploadObject = async (path: string, bytes: Uint8Array): Promise<void> => {
    if (treeMap.has(path) || plannedPaths.has(path)) return;
    // 路径用的是明文哈希：同一内容在多份备份间复用，所以已存在的对象直接跳过。
    // 加密时 salt 跨备份固定，密钥不变，复用的旧密文仍解得开。
    const payload = cipher ? await encryptBytes(cipher, bytes) : bytes;
    const sha = await createBlob(config, payload);
    pending.push({ path, sha });
    plannedPaths.add(path);
    uploadedObjects += 1;
  };

  const modules = getBackupModules(options.moduleIds);
  const totalSources = Math.max(1, modules.reduce((sum, mod) => sum + mod.sources.length, 0));
  let completedSources = 0;

  const manifestModules: GitHubBackupManifestModule[] = [];
  const manifestMedia = new Map<string, GitHubBackupManifestMedia>();
  const moduleHashes: string[] = [];

  for (const dataModule of modules) {
    const sourceManifests: GitHubBackupManifestSource[] = [];
    const moduleMediaRefs = new Set<string>();
    const sourceHashes: string[] = [];
    let moduleBytes = 0;
    let moduleRecords = 0;

    for (let sourceIndex = 0; sourceIndex < dataModule.sources.length; sourceIndex += 1) {
      const sourceLabel = dataModule.sources[sourceIndex].label ?? `数据源 ${sourceIndex + 1}`;
      const spanStart = 5 + (completedSources / totalSources) * 82;
      const span = 82 / totalSources;
      onProgress({ percent: spanStart, detail: `读取 ${dataModule.label} · ${sourceLabel}…` });

      const collector = createMediaCollector();
      const built = await buildSingleSourcePayload(dataModule, sourceIndex, { excludeMedia: options.excludeMedia }, collector);
      if (built.warnings.length > 0) throw new Error(built.warnings.join("；"));

      let json: string | null = JSON.stringify(built.payload);
      built.payload = null as unknown as typeof built.payload;
      const hash = await sha256TextHex(json);
      // 清单里记的是「原始数据大小」，不是压缩后大小：用户要看的是真实数据量。
      const sourceBytes = utf8Bytes(json);

      const gz = await gzipBytes(new TextEncoder().encode(json));
      json = null;
      const slices = sliceBytes(gz, PLAIN_SLICE_BYTES);
      const parts: string[] = [];
      for (let k = 0; k < slices.length; k += 1) {
        onProgress({
          percent: spanStart + span * (0.3 + 0.6 * (k / slices.length)),
          detail: slices.length > 1
            ? `上传 ${dataModule.label} · ${sourceLabel} · 分片 ${k + 1}/${slices.length}`
            : `上传 ${dataModule.label} · ${sourceLabel}…`,
        });
        const path = objectPath(config, slices.length === 1 ? `${hash}.gz` : `${hash}.${k}.gz`, Boolean(cipher));
        await uploadObject(path, slices[k]);
        parts.push(path);
      }

      // 媒体：按内容哈希存，同一张图无论被多少条记录引用都只存一份
      const mediaRefs = Array.from(collector.media.keys());
      let mediaBytes = 0;
      for (let mediaIndex = 0; mediaIndex < mediaRefs.length; mediaIndex += 1) {
        const ref = mediaRefs[mediaIndex];
        moduleMediaRefs.add(ref);
        const blob = collector.media.get(ref)!;
        const existing = manifestMedia.get(ref);
        // 同一个媒体被多个数据源引用时体积只能算一次，
        // 否则清单里的总量会按引用次数虚高（界面上看着像数据膨胀了）。
        if (existing) continue;
        mediaBytes += blob.size;

        const bytes = new Uint8Array(await blob.arrayBuffer());
        const mediaSlices = sliceBytes(bytes, PLAIN_SLICE_BYTES);
        const mediaParts: string[] = [];
        for (let k = 0; k < mediaSlices.length; k += 1) {
          onProgress({
            percent: spanStart + span * 0.9,
            detail: `上传 ${dataModule.label} 媒体 ${mediaIndex + 1}/${mediaRefs.length}`,
          });
          const path = objectPath(
            config,
            mediaSlices.length === 1 ? `media-${ref}.bin` : `media-${ref}.${k}.bin`,
            Boolean(cipher),
          );
          await uploadObject(path, mediaSlices[k]);
          mediaParts.push(path);
        }
        manifestMedia.set(ref, { ref, bytes: blob.size, parts: mediaParts });
      }

      sourceManifests.push({
        index: sourceIndex,
        label: sourceLabel,
        records: built.records,
        bytes: sourceBytes + mediaBytes,
        hash,
        parts,
        mediaRefs,
      });
      sourceHashes.push(`${sourceIndex}:${hash}`);
      moduleBytes += sourceBytes + mediaBytes;
      moduleRecords += built.records;
      completedSources += 1;
    }

    const hash = await sha256TextHex(sourceHashes.join("|"));
    moduleHashes.push(`${dataModule.id}:${hash}`);
    totalBytes += moduleBytes;
    totalRecords += moduleRecords;
    manifestModules.push({
      id: dataModule.id,
      label: dataModule.label,
      records: moduleRecords,
      bytes: moduleBytes,
      hash,
      sources: sourceManifests,
      mediaRefs: Array.from(moduleMediaRefs),
    });
  }

  // 把「是否加密」算进变更指纹：用户开关加密后，数据内容没变但存储格式变了，
  // 必须产生一份新备份，否则会被「无变化」逻辑跳过、云端仍只有旧的明文对象。
  const storageShape = config.encrypt ? "aes-gcm-256" : "plain";
  const combinedHash = await sha256TextHex(`${storageShape}|${moduleHashes.join("|")}`);

  // 没有任何新对象 → 数据没变化，不产生新备份（避免刷出一堆相同快照）
  if (!options.force && uploadedObjects === 0 && state.lastCombinedHash === combinedHash && state.lastManifestPath) {
    saveGitHubBackupState({
      ...state,
      lastResult: "skipped",
      lastError: undefined,
      lastCheckedAt: new Date().toISOString(),
    });
    return { status: "skipped", uploadedObjects: 0, totalBytes, totalRecords, manifestPath: state.lastManifestPath };
  }

  onProgress({ percent: 90, detail: "写入备份清单…" });
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const manifest: GitHubBackupManifest = {
    format: "ai-phone-github-backup",
    version: 1,
    createdAt,
    origin: typeof window !== "undefined" ? window.location.origin : "",
    totalBytes,
    totalRecords,
    combinedHash,
    modules: manifestModules,
    media: Array.from(manifestMedia.values()),
    ...(cipher ? { encryption: cipherDescriptor(cipher) } : {}),
  };
  const newManifestPath = manifestPath(config, stamp);
  const manifestSha = await createBlob(config, new TextEncoder().encode(JSON.stringify(manifest)));
  pending.push({ path: newManifestPath, sha: manifestSha });

  // 轮转：保留最新 keepCount 份，其余清单与其独占对象一起删掉
  onProgress({ percent: 95, detail: "清理旧备份…" });
  const allManifests = [newManifestPath, ...listManifestPaths(config, treeMap)];
  const retained = allManifests.slice(0, Math.max(2, config.keepCount));
  const dropped = allManifests.slice(retained.length);

  if (dropped.length > 0) {
    // 先读出保留清单引用的全部对象。任何一份读失败就整体放弃清理——
    // 宁可多留几个孤儿对象，也不能删掉仍在被引用的数据。
    const keepRefs = new Set<string>();
    let refsComplete = true;
    for (const path of retained) {
      if (path === newManifestPath) continue;
      try {
        const old = await readManifest(config, treeMap, path);
        const mediaPaths = new Map((old.media ?? []).map((item) => [item.ref, item.parts ?? []] as const));
        // mediaRefs 存的是内容哈希，不是路径。某个 ref 在 media 表里找不到
        // 实体，说明这份清单不完整——此时绝不能继续 GC，否则会删掉仍在用的图。
        const incomplete = old.modules.some((mod) => (mod.mediaRefs ?? []).some((ref) => !mediaPaths.has(ref)));
        if (incomplete) { refsComplete = false; break; }
        for (const mod of old.modules) {
          for (const source of mod.sources) source.parts.forEach((part) => keepRefs.add(part));
          for (const ref of mod.mediaRefs ?? []) mediaPaths.get(ref)!.forEach((part) => keepRefs.add(part));
        }
        for (const media of old.media ?? []) media.parts.forEach((part) => keepRefs.add(part));
      } catch {
        refsComplete = false;
        break;
      }
    }
    // 本次新增的对象全部被新清单引用
    for (const mod of manifest.modules) {
      for (const source of mod.sources) source.parts.forEach((part) => keepRefs.add(part));
      (mod.mediaRefs ?? []).forEach((ref) => keepRefs.add(ref));
    }
    for (const media of manifest.media) media.parts.forEach((part) => keepRefs.add(part));

    for (const path of dropped) pending.push({ path, sha: null });

    if (refsComplete) {
      // 只删「被淘汰清单引用、且保留清单不再引用」的对象。
      //
      // 早期写法是遍历整个 objects/ 目录、删掉所有未被引用的对象——那会把
      // 另一台设备刚上传、还没来得及写清单的对象一起删掉（它此刻确实不被
      // 任何清单引用）。navigator.locks 只在同源同浏览器的标签页之间有效，
      // 跨设备拦不住，Supabase 那套是靠 24 小时 GC 宽限期兜的，而 GitHub 的
      // tree API 不返回对象时间戳，做不了宽限期。
      //
      // 改成只看被淘汰清单的引用集合：并发的另一台设备上传的新对象不在其中，
      // 天然安全。代价是失败运行留下的孤儿对象不会被清理——宁可多占点空间，
      // 也不能删掉别人正在写的备份。
      const droppedRefs = new Set<string>();
      for (const path of dropped) {
        try {
          const gone = await readManifest(config, treeMap, path);
          const mediaPaths = new Map((gone.media ?? []).map((item) => [item.ref, item.parts ?? []] as const));
          for (const mod of gone.modules) {
            for (const source of mod.sources) source.parts.forEach((part) => droppedRefs.add(part));
            for (const ref of mod.mediaRefs ?? []) mediaPaths.get(ref)?.forEach((part) => droppedRefs.add(part));
          }
          for (const media of gone.media ?? []) media.parts.forEach((part) => droppedRefs.add(part));
        } catch {
          // 读不出来就整轮放弃对象清理（清单本身仍会删除，它已不参与轮转）。
          droppedRefs.clear();
          break;
        }
      }
      for (const path of droppedRefs) {
        if (keepRefs.has(path) || plannedPaths.has(path)) continue;
        if (!treeMap.has(path)) continue;
        pending.push({ path, sha: null });
      }
    }
  }

  onProgress({ percent: 98, detail: "提交到 GitHub…" });
  if (pending.length > 0) {
    await commitChanges(
      config,
      head,
      pending,
      `backup: ${manifest.createdAt} (${manifest.modules.length} modules, ${manifest.totalRecords} records)`,
    );
  }

  saveGitHubBackupState({
    identity,
    lastManifestPath: newManifestPath,
    lastCreatedAt: createdAt,
    lastCheckedAt: createdAt,
    lastTotalBytes: totalBytes,
    lastTotalRecords: totalRecords,
    lastCombinedHash: combinedHash,
    lastResult: "ok",
    lastError: undefined,
  });
  onProgress({ percent: 100, detail: "完成" });

  return { status: "ok", uploadedObjects, totalBytes, totalRecords, manifestPath: newManifestPath };
}

// ── 恢复 ──

/** 媒体缓存预算：同一张图被 N 条记录引用时不必重复下载。 */
const MEDIA_CACHE_MAX_BYTES = 96 * 1024 * 1024;

/**
 * 恢复语义：
 *  - merge（默认）：备份里的同 ID 记录覆盖本机，本机额外数据保留；
 *  - replace：先把本机「备份里存在的这块数据」清空，再整份写回，恢复后与快照一致。
 *    只清备份里有的键、按备份里列出的表清 IndexedDB——绝不按当前模块定义去清，
 *    否则会删掉快照里根本没有的新库/新键，把本机删成一份并不存在的旧版本。
 */
export type GitHubRestoreMode = "merge" | "replace";

export type GitHubRestoreResult = {
  added: number;
  skipped: number;
  overwritten: number;
  /** replace 模式下被清掉的本机旧记录数。 */
  removed: number;
  errors: string[];
};

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** 把备份数据源翻译成「本机同一块数据」的定位描述，交给 clearSource 清空。 */
function localSourceOf(payload: SourceBackup): DataSource {
  if (payload.type === "indexeddb") {
    // 只清备份里列出的表；stores 为空（导出时库打不开）时等于不清任何表，
    // 绝不退回「清整库」——那会把快照里没有的内容一起抹掉。
    return { type: "indexeddb", dbName: payload.dbName, stores: payload.stores.map((store) => store.name) };
  }
  if (payload.type === "kv") return { type: "kv", keys: payload.records.map((record) => record.key) };
  return { type: "localStorage", keys: payload.records.map((record) => record.key) };
}

export type GitHubRestoreOptions = {
  overwrite?: boolean;
  /** 缺省 merge（合并写入），replace 为覆盖写入。 */
  mode?: GitHubRestoreMode;
  moduleIds?: DataModuleId[];
  onProgress?: (p: GitHubProgress) => void;
  /**
   * 恢复口令。加密备份必须提供；不给就退回本机配置里存的口令
   * （换设备场景下本机没有配置，只能由用户当场输入）。
   */
  passphrase?: string;
};

export async function restoreFromGitHubBackup(
  config: GitHubBackupConfig,
  manifestPathToRestore: string,
  options: GitHubRestoreOptions = {},
): Promise<GitHubRestoreResult> {
  return withOperationLock("restore", () => restoreFromGitHubBackupInternal(config, manifestPathToRestore, options));
}

async function restoreFromGitHubBackupInternal(
  config: GitHubBackupConfig,
  manifestPathToRestore: string,
  options: GitHubRestoreOptions,
): Promise<GitHubRestoreResult> {
  const onProgress = options.onProgress ?? (() => {});
  onProgress({ percent: 1, detail: "连接 GitHub 并读取清单…" });

  // 恢复也不该在公开仓库上操作：虽然恢复只读，但公开仓库本身就说明
  // 这份备份可能已经泄露，先拒绝比让人以为一切正常更诚实。
  await assertRepoIsPrivate(config);

  const head = await ensureBackupBranch(config);
  const treeMap = await getTreeMap(config, head.treeSha);
  const manifest = await readManifest(config, treeMap, manifestPathToRestore);

  // 清单里带 encryption 就说明对象是密文；salt 从清单取，
  // 这样在全新设备上只凭口令也能解开（本机没有那份配置）。
  let cipher: BackupCipher | null = null;
  if (manifest.encryption) {
    const passphrase = (options.passphrase ?? config.passphrase ?? "").trim();
    if (!passphrase) throw new Error("这份备份已加密，请先输入备份口令。");
    onProgress({ percent: 2, detail: "派生解密密钥…" });
    cipher = await createCipher(passphrase, manifest.encryption.salt, manifest.encryption.iterations);
  }

  const selected = options.moduleIds && options.moduleIds.length > 0 ? new Set(options.moduleIds) : null;
  const replaceMode = options.mode === "replace";
  const total: GitHubRestoreResult = { added: 0, skipped: 0, overwritten: 0, removed: 0, errors: [] };

  // 按路径取对象：treeMap 里有 sha 才说明仓库中确实存在该对象。
  const downloadObject = async (path: string): Promise<Uint8Array | null> => {
    const sha = treeMap.get(path);
    if (!sha) return null;
    const raw = await getBlobBytes(config, sha);
    // 密文解不开（口令错/被篡改）直接抛错：让人看到明确原因，
    // 而不是拿一堆解不开的字节去走后面的完整性校验、报一个含糊的「校验失败」。
    if (cipher) return decryptBytes(cipher, raw);
    return raw;
  };

  // manifest.media 在异常/手改的清单里可能缺失，直接 .map 会抛 TypeError，
  // 表现为「点了恢复没反应」或一堆看不懂的报错。
  const mediaByRef = new Map((manifest.media ?? []).map((item) => [item.ref, item] as const));
  const invalidMedia = new Set<string>();
  const mediaCache = new Map<string, Blob>();
  let mediaCacheBytes = 0;
  const cacheMedia = (ref: string, blob: Blob) => {
    if (blob.size > MEDIA_CACHE_MAX_BYTES) return;
    while (mediaCacheBytes + blob.size > MEDIA_CACHE_MAX_BYTES && mediaCache.size > 0) {
      const oldest = mediaCache.entries().next().value as [string, Blob];
      mediaCache.delete(oldest[0]);
      mediaCacheBytes -= oldest[1].size;
    }
    mediaCache.set(ref, blob);
    mediaCacheBytes += blob.size;
  };

  const resolver: MediaResolver = async (ref) => {
    if (invalidMedia.has(ref)) return null;
    const cached = mediaCache.get(ref);
    if (cached) return cached;
    const media = mediaByRef.get(ref);
    if (!media) { invalidMedia.add(ref); return null; }
    const chunks: BlobPart[] = [];
    for (const path of media.parts) {
      const bytes = await downloadObject(path);
      if (!bytes) { invalidMedia.add(ref); return null; }
      chunks.push(bytes as unknown as BlobPart);
    }
    const combined = new Blob(chunks);
    // 内容寻址的意义就在这：校验通过才敢写回用户的数据。
    if (await sha256BlobHex(combined) !== ref) { invalidMedia.add(ref); return null; }
    cacheMedia(ref, combined);
    return combined;
  };

  const selectedModules = manifest.modules.filter((mod) => !selected || selected.has(mod.id));
  const totalBytes = Math.max(1, selectedModules.reduce((sum, mod) => sum + (mod.bytes || 1), 0));
  let doneBytes = 0;
  const percent = (fraction: number) => 2 + Math.min(96, 96 * (doneBytes + fraction) / totalBytes);

  for (const mod of selectedModules) {
    for (const source of mod.sources) {
      const empty = source.parts.length === 0;
      if (empty) {
        total.errors.push(`${mod.label} · ${source.label}: 清单里缺少对象`);
        doneBytes += source.bytes || 1;
        continue;
      }

      onProgress({ percent: percent(0), detail: `下载 ${mod.label} · ${source.label}…` });
      let raw: Uint8Array | null;
      try {
        const chunks: Uint8Array[] = [];
        for (let i = 0; i < source.parts.length; i += 1) {
          const bytes = await downloadObject(source.parts[i]);
          if (!bytes) { chunks.length = 0; break; }
          chunks.push(bytes);
          onProgress({
            percent: percent((source.bytes || 1) * 0.7 * ((i + 1) / source.parts.length)),
            detail: source.parts.length > 1
              ? `下载 ${mod.label} · ${source.label} · 分片 ${i + 1}/${source.parts.length}`
              : `下载 ${mod.label} · ${source.label}…`,
          });
        }
        raw = chunks.length === source.parts.length ? concatBytes(chunks) : null;
      } catch (error) {
        total.errors.push(`${mod.label} · ${source.label}: 下载失败：${error instanceof Error ? error.message : String(error)}`);
        doneBytes += source.bytes || 1;
        continue;
      }
      if (!raw) {
        total.errors.push(`${mod.label} · ${source.label}: 云端对象缺失`);
        doneBytes += source.bytes || 1;
        continue;
      }

      let payload: ModulePayload;
      try {
        onProgress({ percent: percent((source.bytes || 1) * 0.75), detail: `解压并校验 ${mod.label} · ${source.label}…` });
        const json = await gunzipBytes(raw);
        if (await sha256TextHex(json) !== source.hash) throw new Error("完整性校验失败");
        const parsed = JSON.parse(json) as unknown;
        if (!isRestorablePayload(parsed, mod.id)) throw new Error("数据结构不匹配");
        payload = parsed;
      } catch (error) {
        total.errors.push(`${mod.label} · ${source.label}: 解析或校验失败（${error instanceof Error ? error.message : String(error)}）`);
        doneBytes += source.bytes || 1;
        continue;
      }

      for (let index = 0; index < payload.sources.length; index += 1) {
        const sourcePayload = payload.sources[index];
        // 覆盖写入：先把本机这一块清空，备份里没有的记录才会真正消失。
        // 清空安排在「下载 + 校验通过」之后：网络或口令出错时不会先删本机数据。
        if (replaceMode) {
          onProgress({ percent: percent((source.bytes || 1) * 0.85), detail: `清空本机 ${mod.label} · ${source.label}…` });
          try {
            const cleared = await clearSource(localSourceOf(sourcePayload));
            total.removed += cleared.removed;
            for (const message of cleared.errors) {
              total.errors.push(`${mod.label} · ${source.label}: 清空失败：${message}`);
            }
          } catch (error) {
            // 清不干净也继续写：写回去至少能救回一部分，比停在半空好。
            total.errors.push(`${mod.label} · ${source.label}: 清空失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        onProgress({ percent: percent((source.bytes || 1) * 0.9), detail: `写入 ${mod.label} · ${source.label}…` });
        try {
          const result = await importSource(sourcePayload, replaceMode || Boolean(options.overwrite), resolver);
          total.added += result.added;
          total.skipped += result.skipped;
          total.overwritten += result.overwritten;
          total.errors.push(...result.errors);
        } catch (error) {
          // 一个数据源写崩不中断整场恢复，否则后面的模块全部丢掉。
          total.errors.push(`${mod.label} · ${source.label}: 写入失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      doneBytes += source.bytes || 1;
    }
  }

  if (invalidMedia.size > 0) {
    total.errors.push(`${invalidMedia.size} 个媒体对象缺失或损坏，部分图片/文件可能丢失`);
  }
  onProgress({ percent: 100, detail: "完成" });
  return total;
}
