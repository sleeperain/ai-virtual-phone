import { kvGet, kvSet, registerKvMigration } from "../kv-db";

/**
 * 备份到 GitHub 私有仓库的配置。
 *
 * 与 Supabase 那套（lib/cloud-backup）并存、互不干扰：两条通道各自独立配置、
 * 独立调度、独立轮转保留份数。用户可以在数据管理页同时开启，互为冗余。
 *
 * 存储模型上刻意不走「一个 zip 提交进仓库」：GitHub 单文件硬上限 100MB，
 * 而完整备份（含图片）轻松超过这个数。这里按内容哈希分片存对象，
 * 每个分片 ≤40MB，且相同内容永远只上传一次（见 client.ts）。
 */

const CONFIG_KEY = "ai_phone_github_backup_config_v1";
registerKvMigration(CONFIG_KEY);

export type GitHubBackupConfig = {
  /** fine-grained PAT：只需目标私有仓库的 Contents: Read and write。 */
  token: string;
  /** 仓库属主（用户或组织）。 */
  owner: string;
  /** 仓库名。 */
  repo: string;
  /**
   * 备份写入的分支。默认独立分支，绝不默认写 main——
   * 备份是纯粹的二进制数据，混进代码分支会把提交历史淹掉。
   */
  branch: string;
  /** 仓库内的备份根目录。 */
  dir: string;
  /** 自动备份开关。 */
  enabled: boolean;
  /** 自动备份间隔（小时）。 */
  intervalHours: number;
  /** 保留多少份备份（滚动删除更早的）。 */
  keepCount: number;
  /** 剔除图片/多媒体，备份体积可降一个数量级。 */
  excludeMedia: boolean;
  /** 上传前用口令加密备份内容（仓库里只存密文）。 */
  encrypt: boolean;
  /**
   * 加密口令。只存在本机配置里，且该配置文件本身被排除在任何备份之外
   * （见 data-management/modules.ts 的 GITHUB_BACKUP_CREDENTIAL_KV_KEYS）。
   * ⚠️ 口令丢失 = 云端备份永久无法恢复，没有任何找回手段。
   */
  passphrase: string;
  /** base64 salt，开启加密时生成一次后固定，保证多份备份用同一把密钥。 */
  encryptSalt: string;
  /** 默认 https://api.github.com；GitHub Enterprise 可覆盖。 */
  apiBase?: string;
};

export const DEFAULT_GITHUB_BACKUP_CONFIG: GitHubBackupConfig = {
  token: "",
  owner: "",
  repo: "",
  branch: "ai-phone-backup",
  dir: "backups",
  enabled: false,
  intervalHours: 24,
  keepCount: 3,
  excludeMedia: false,
  encrypt: false,
  passphrase: "",
  encryptSalt: "",
  apiBase: "https://api.github.com",
};

/** 一次备份产生的对象都放在这个子目录下，便于整目录清理。 */
export const GITHUB_BACKUP_OBJECTS_DIR = "objects";
/** 每份备份一个清单文件（提交点）。 */
export const GITHUB_BACKUP_MANIFESTS_DIR = "manifests";

/**
 * 容忍用户粘贴整条网址或 owner/repo 混填：
 * "https://github.com/me/my-phone" → { owner: "me", repo: "my-phone" }
 */
export function parseRepoInput(input: string): { owner: string; repo: string } {
  const raw = (input || "").trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (!raw) return { owner: "", repo: "" };
  const fromUrl = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+)$/i.exec(raw);
  if (fromUrl) return { owner: fromUrl[1], repo: fromUrl[2] };
  const pair = /^([^/\s]+)\/([^/\s]+)$/.exec(raw);
  if (pair) return { owner: pair[1], repo: pair[2] };
  return { owner: "", repo: "" };
}

export function normalizeDir(value: string): string {
  return (value || "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/") || DEFAULT_GITHUB_BACKUP_CONFIG.dir;
}

export function normalizeBranch(value: string): string {
  return (value || "").trim().replace(/^\/+|\/+$/g, "") || DEFAULT_GITHUB_BACKUP_CONFIG.branch;
}

/**
 * API 地址只能是 https。
 * token 放在 Authorization 头里发出去，一旦落到 http:// 上就是链路上明文可见，
 * 任何中间人都能拿走它去读写你的备份仓库。非 https 一律退回官方地址。
 */
export function normalizeApiBase(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
  if (!raw) return DEFAULT_GITHUB_BACKUP_CONFIG.apiBase as string;
  if (/^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/i.test(raw)) return raw; // 本机调试
  if (!/^https:\/\//i.test(raw)) return DEFAULT_GITHUB_BACKUP_CONFIG.apiBase as string;
  return raw;
}

function clampInterval(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_GITHUB_BACKUP_CONFIG.intervalHours;
  // 下限 0.5h：定时器本身 5 分钟一跳，再密没有意义只会刷接口。
  return Math.min(168, Math.max(0.5, n));
}

function clampKeepCount(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_GITHUB_BACKUP_CONFIG.keepCount;
  return Math.min(10, Math.max(2, n));
}

export function normalizeGitHubBackupConfig(parsed: Partial<GitHubBackupConfig>): GitHubBackupConfig {
  return {
    token: typeof parsed.token === "string" ? parsed.token.trim() : "",
    owner: typeof parsed.owner === "string" ? parsed.owner.trim() : "",
    repo: typeof parsed.repo === "string" ? parsed.repo.trim() : "",
    branch: normalizeBranch(parsed.branch ?? ""),
    dir: normalizeDir(parsed.dir ?? ""),
    enabled: Boolean(parsed.enabled),
    intervalHours: clampInterval(parsed.intervalHours),
    keepCount: clampKeepCount(parsed.keepCount),
    // 与 DEFAULT_GITHUB_BACKUP_CONFIG 保持一致：默认 false（完整备份，含媒体）。
    // 原写法 `!== false` 在字段缺失时会得到 true，与默认值相反，
    // 同一份配置读出来的行为取决于字段是否存在，属于会咬人的不一致。
    excludeMedia: parsed.excludeMedia === true,
    encrypt: Boolean(parsed.encrypt),
    passphrase: typeof parsed.passphrase === "string" ? parsed.passphrase : "",
    encryptSalt: typeof parsed.encryptSalt === "string" ? parsed.encryptSalt : "",
    apiBase: normalizeApiBase(parsed.apiBase),
  };
}

export function loadGitHubBackupConfig(): GitHubBackupConfig {
  try {
    const raw = kvGet(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_GITHUB_BACKUP_CONFIG };
    return normalizeGitHubBackupConfig(JSON.parse(raw) as Partial<GitHubBackupConfig>);
  } catch {
    return { ...DEFAULT_GITHUB_BACKUP_CONFIG };
  }
}

export function saveGitHubBackupConfig(config: GitHubBackupConfig): GitHubBackupConfig {
  const next = normalizeGitHubBackupConfig(config);
  kvSet(CONFIG_KEY, JSON.stringify(next));
  return next;
}

export function isGitHubBackupConfigured(config: GitHubBackupConfig): boolean {
  return Boolean(
    (config.token || "").trim()
    && (config.owner || "").trim()
    && (config.repo || "").trim()
    && (config.branch || "").trim(),
  );
}

/**
 * 加密是否真正可用。开了开关却没口令（或没有 salt）时必须报错而不是
 * 「静默按未加密上传」——那等于用户以为加了密，实际明文躺在仓库里。
 */
export function isEncryptionReady(config: GitHubBackupConfig): boolean {
  return config.encrypt && Boolean(config.passphrase.trim()) && Boolean(config.encryptSalt.trim());
}

/** 配置身份指纹：换仓库后旧的运行状态（上次备份时间/哈希）必须作废。 */
export function gitHubBackupIdentity(config: GitHubBackupConfig): string {
  return `${config.owner}/${config.repo}@${config.branch}`;
}

/**
 * 更换口令就是更换密钥，历史对象全部解不开。返回 true 表示口令发生了变化，
 * 调用方应当提示用户：之前的备份仍然只能用旧口令恢复。
 *
 * 这个判断必须覆盖「开启加密时改了草稿口令」的情形：此时 config.encrypt
 * 还是 false、draft.encrypt 才是 true，旧写法要求两边都为 true 会漏报，
 * 用户在开启前改了口令却看不到任何提醒。
 */
export function passphraseChanged(prev: GitHubBackupConfig, next: GitHubBackupConfig): boolean {
  if (!next.encrypt || !next.passphrase.trim()) return false;
  if (!prev.passphrase.trim()) return false; // 首次设置口令不算「变更」
  return prev.passphrase !== next.passphrase;
}
