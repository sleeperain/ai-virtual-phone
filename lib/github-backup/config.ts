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

// ══════════════════════════════════════════════════════════════════
// 配置搬家（导出 / 导入一个 txt 文件）
//
// 为什么需要：token 只在创建时显示一次，之后 GitHub 再也拿不出来；本机配置又
// 刻意被排除在任何备份之外（钥匙不和保险箱放一起）。于是换设备 / 清浏览器数据
// 就等于永久丢失这份凭据，用户只能重新生成 token、重新勾权限、重新配一遍仓库和
// 口令——仓库名或分支记错一个字符，之前的备份就再也连不上了。
// 所以把整份配置导成一个由用户自己保管的文件，相当于把钥匙实体化。
// ══════════════════════════════════════════════════════════════════

/** 导出文件名。用户要求固定名字：搬家时一眼就能认出是哪一个文件。 */
export const GITHUB_BACKUP_CONFIG_FILE_NAME = "Github备份配置.txt";
/** 文件里的格式标识，导入时用来确认「选的是不是这个文件」。 */
export const GITHUB_BACKUP_CONFIG_FILE_FORMAT = "ai-phone-github-backup-config";
/** 当前文件版本（字段只增不改时不必升版本）。 */
export const GITHUB_BACKUP_CONFIG_FILE_VERSION = 1;

/** 值里混进换行会把 key=value 结构撑破，导出前一律压成单行。 */
function oneLine(value: string): string {
  return (value || "").replace(/[\r\n]+/g, " ").trim();
}

/**
 * 整份配置 → 人可读的 txt 文本。
 *
 * 刻意用「注释 + key = value」而不是 JSON：用户搬家时可能要在手机上查看、手抄，
 * 甚至手动改一个仓库名再用；JSON 漏个引号就整份读不出来。
 */
export function exportGitHubBackupConfigText(config: GitHubBackupConfig, exportedAt: Date = new Date()): string {
  const c = normalizeGitHubBackupConfig(config);
  const lines = [
    "# ===== AI 虚拟手机 · GitHub 备份配置 =====",
    "# 由「设置 → 数据管理 → 备份到你的 GitHub 私有仓库 → 导出配置」生成。",
    "#",
    "# 换设备的用法：",
    "#   1. 在新设备同一个位置点「导入配置」，选回本文件；",
    "#   2. 点「云端恢复」，从仓库里挑一份备份把数据恢复出来。",
    "#   连接信息和数据都在，不必重新生成 Token，也不用重新配仓库。",
    "#",
    "# 本文件只保存三样：Token、仓库、分支。",
    "# 备份目录（dir）和企业版 API 地址只有在改过、不是默认值时才多出一行。",
    "# 注意：如果仓库里的备份开了「备份加密」，恢复时还需要当初设置的加密口令；",
    "#       本文件刻意不保存口令，请自己另外记住。",
    "#",
    "# ⚠️ Token 是仓库的钥匙，请妥善保管：",
    "#   · 不要发到群聊 / 论坛，不要上传到公开仓库或公开网盘；",
    "#   · 建议存进密码管理器，或只有你能访问的加密盘；",
    "#   · 怀疑泄露时：去 GitHub → Settings → Developer settings 吊销它，",
    "#     再生成新的填回设置里。吊销只废掉这把钥匙，仓库里的备份数据不受影响。",
    "#",
    "# 格式：每行「字段 = 值」，# 开头是注释。可以手改后重新导入；留空表示未设置。",
    "",
    `format = ${GITHUB_BACKUP_CONFIG_FILE_FORMAT}`,
    `version = ${GITHUB_BACKUP_CONFIG_FILE_VERSION}`,
    `exportedAt = ${exportedAt.toISOString()}`,
    "",
    "# 凭据：fine-grained PAT，只需目标私有仓库的 Contents: Read and write",
    `token = ${oneLine(c.token)}`,
    "",
    "# 备份仓库（必须是 Private 仓库）",
    `owner = ${oneLine(c.owner)}`,
    `repo = ${oneLine(c.repo)}`,
    `branch = ${oneLine(c.branch)}`,
  ];
  // 这两项只在改过非默认值时才写：默认情况下文件保持「三行干净」，
  // 改过的人也不会因为文件里缺它们而在新设备上找不到旧备份。
  if (c.dir && c.dir !== DEFAULT_GITHUB_BACKUP_CONFIG.dir) lines.push(`dir = ${oneLine(c.dir)}`);
  if (c.apiBase && c.apiBase !== DEFAULT_GITHUB_BACKUP_CONFIG.apiBase) lines.push(`apiBase = ${oneLine(c.apiBase)}`);
  lines.push("");
  return lines.join("\n");
}

/**
 * 字段别名表（键在查表前已小写、去空白/下划线/连字符）。
 * 允许别名是为了兼容用户手改过的文件、以及历史上导出的旧格式。
 */
const CONFIG_FIELD_ALIASES: Record<string, keyof GitHubBackupConfig> = {
  token: "token",
  pat: "token",
  githubpat: "token",
  githubtoken: "token",
  ghtoken: "token",
  owner: "owner",
  user: "owner",
  username: "owner",
  account: "owner",
  repo: "repo",
  repository: "repo",
  branch: "branch",
  ref: "branch",
  dir: "dir",
  directory: "dir",
  folder: "dir",
  path: "dir",
  enabled: "enabled",
  auto: "enabled",
  autobackup: "enabled",
  intervalhours: "intervalHours",
  interval: "intervalHours",
  hours: "intervalHours",
  keepcount: "keepCount",
  keep: "keepCount",
  excludemedia: "excludeMedia",
  encrypt: "encrypt",
  encryption: "encrypt",
  passphrase: "passphrase",
  password: "passphrase",
  key: "passphrase",
  encryptsalt: "encryptSalt",
  salt: "encryptSalt",
  apibase: "apiBase",
  api: "apiBase",
  endpoint: "apiBase",
  // 中文键：方便用户手抄/手改
  令牌: "token",
  仓库: "repo",
  用户名: "owner",
  分支: "branch",
  目录: "dir",
  自动备份: "enabled",
  间隔: "intervalHours",
  保留份数: "keepCount",
  加密: "encrypt",
  口令: "passphrase",
};

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    if ((first === '"' || first === "'") && value.endsWith(first)) return value.slice(1, -1);
  }
  return value;
}

function parseBoolish(value: string): boolean {
  return /^(1|true|yes|y|on|是|开|开启)$/i.test(value.trim());
}

export type ParsedGitHubBackupConfigFile = {
  config: GitHubBackupConfig;
  /**
   * 文件里真正出现过的字段。导入时只覆盖这些字段，
   * 本机其余的设置（尤其是备份加密开关与口令）保持原样——
   * 文件只带 token/仓库/分支，不该顺手把本机开着的加密清掉。
   */
  fields: (keyof GitHubBackupConfig)[];
  /** 导入时值得提醒用户的点（缺 token、仓库不完整等）。不影响导入结果本身。 */
  warnings: string[];
};

/**
 * txt → 配置。解析失败一律抛错（错误文案直接给用户看），
 * 「能读出字段但字段不全」则走 warnings 交给 UI 提示，不阻断导入。
 */
export function parseGitHubBackupConfigText(text: string): ParsedGitHubBackupConfigFile {
  const raw = (text || "").replace(/^\uFEFF/, "");
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("文件是空的，没读到任何内容。");

  const warnings: string[] = [];
  const patch: Partial<GitHubBackupConfig> = {};
  const fields: (keyof GitHubBackupConfig)[] = [];
  let formatOk = false;
  let formatMismatch = false;
  let recognized = 0;
  /** 仓库可能被写成「owner/repo」一整串，拆开要在所有行读完后再做。 */
  let repoValue = "";

  const applyPair = (rawKey: string, rawValue: string) => {
    const key = rawKey.trim().toLowerCase().replace(/[\s_\-]/g, "");
    const value = stripQuotes(rawValue.trim());
    if (key === "format") {
      if (value === GITHUB_BACKUP_CONFIG_FILE_FORMAT) formatOk = true;
      else formatMismatch = true;
      return;
    }
    // version / exportedAt 只是给人看的信息，不参与配置。
    if (key === "version" || key === "exportedat" || key === "导出时间") return;
    const field = CONFIG_FIELD_ALIASES[key];
    if (!field) return;
    recognized += 1;
    if (!fields.includes(field)) fields.push(field);
    switch (field) {
      case "enabled":
      case "excludeMedia":
      case "encrypt":
        patch[field] = parseBoolish(value);
        break;
      case "intervalHours":
      case "keepCount":
        patch[field] = Number(value);
        break;
      case "repo":
        repoValue = value;
        patch.repo = value;
        break;
      default:
        // 其余都是字符串字段（token / owner / branch / dir / passphrase / encryptSalt / apiBase）
        (patch as Record<string, unknown>)[field] = value;
    }
  };

  if (trimmed.startsWith("{")) {
    // 兼容：用户可能直接把配置粘成 JSON 存成了 txt
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("文件看起来是 JSON，但解析失败（可能被截断或改坏了）。请重新导出一次。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("文件内容不是一份 GitHub 备份配置。");
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "object") continue;
      applyPair(k, String(v));
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith("#") || s.startsWith("//")) continue;
      // 分隔符取第一个（= 或 :），值里允许再出现这些字符（如 apiBase 的 https://）
      const idx = s.search(/[=:：＝]/);
      if (idx <= 0) continue;
      applyPair(s.slice(0, idx), s.slice(idx + 1));
    }
  }

  if (recognized === 0) {
    throw new Error(
      formatMismatch
        ? `这不是本应用的 GitHub 备份配置文件（format 应为 ${GITHUB_BACKUP_CONFIG_FILE_FORMAT}）。`
        : "没有读到任何可识别的配置字段，请确认选的是「Github备份配置.txt」。",
    );
  }
  if (formatMismatch && !formatOk) {
    warnings.push("文件头的格式标识不是本应用的 GitHub 备份配置格式，已按字段尽力解析，导入后请核对仓库与分支。");
  }

  // 「owner/repo」整串或整条仓库网址：拆开覆盖
  if (repoValue && repoValue.includes("/")) {
    const pair = parseRepoInput(repoValue);
    if (pair.owner && pair.repo) {
      patch.owner = pair.owner;
      patch.repo = pair.repo;
      if (!fields.includes("owner")) fields.push("owner");
    }
  }

  const config = normalizeGitHubBackupConfig(patch);
  if (!config.token) warnings.push("文件里没有读到 Token，导入后仍需手动填写。");
  if (!config.owner || !config.repo) warnings.push("文件里没有读到完整的仓库（owner/repo），导入后需要补填。");
  // 加密相关的告警只对「文件里确实带了加密字段」的老格式生效；
  // 现在的导出不再写 encrypt/passphrase，所以正常情况下不会触发。
  if (fields.includes("encrypt") && config.encrypt && !config.passphrase.trim()) {
    warnings.push("文件标记了「备份加密」，但没有口令：已加密的历史备份将无法恢复，请补上当初设置的口令。");
  }
  if (fields.includes("encrypt") && config.encrypt && !config.encryptSalt.trim()) {
    warnings.push("文件标记了「备份加密」，但缺少加密盐值（encryptSalt），已加密的历史备份将无法解密；请确认导出文件是否完整。");
  }
  return { config, fields, warnings };
}
