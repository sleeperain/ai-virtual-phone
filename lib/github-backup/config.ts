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
    excludeMedia: parsed.excludeMedia !== false,
    apiBase: typeof parsed.apiBase === "string" && parsed.apiBase.trim()
      ? parsed.apiBase.trim().replace(/\/+$/, "")
      : DEFAULT_GITHUB_BACKUP_CONFIG.apiBase,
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

/** 配置身份指纹：换仓库后旧的运行状态（上次备份时间/哈希）必须作废。 */
export function gitHubBackupIdentity(config: GitHubBackupConfig): string {
  return `${config.owner}/${config.repo}@${config.branch}`;
}
