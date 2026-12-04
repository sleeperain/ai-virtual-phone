import { DEFAULT_GITHUB_BACKUP_CONFIG, type GitHubBackupConfig } from "./config";

/**
 * GitHub 备份的存储客户端（浏览器直连 GitHub REST API）。
 *
 * 为什么不是「一个 zip 用 Contents API 提交」：
 *  - GitHub 单个 blob 硬上限 100MB，完整备份（含图）轻松超；
 *  - Contents API 走 JSON 内联内容，大文件实测不稳且无进度；
 *  - 每次全量提交会让仓库体积按备份次数线性膨胀。
 *
 * 这里用 Git Data API：对象按内容哈希命名（天然去重，同一张图一辈子只传一次），
 * 超限就切片，最后用一个 tree + 一个 commit 把所有变更原子提交。
 * 一次备份 = 一次 commit，仓库历史干净、仓库体积只随「真正新增的数据」增长。
 */

export const MAX_GITHUB_OBJECT_BYTES = 40 * 1024 * 1024;

const CONTROL_TIMEOUT_MS = 30 * 1000;
const BLOB_TIMEOUT_FLOOR_MS = 2 * 60 * 1000;
const BLOB_TIMEOUT_CAP_MS = 20 * 60 * 1000;
const RETRY_DELAYS_MS = [1500, 4000];

function apiBase(config: GitHubBackupConfig): string {
  return (config.apiBase || DEFAULT_GITHUB_BACKUP_CONFIG.apiBase || "https://api.github.com").replace(/\/+$/, "");
}

function repoRoot(config: GitHubBackupConfig): string {
  return `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
}

/**
 * 分支名里常有斜杠（feature/x、backup/main）。整串 encodeURIComponent 会把
 * 斜杠变成 %2F，GitHub 就找不到该 ref（表现为莫名其妙的 404）。
 * 按段编码才是对的。
 */
function encodeBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function authHeaders(config: GitHubBackupConfig): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${config.token}`,
  };
}

function isTransient(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TypeError) return true;
  return /^5\d\d(\s|$)|超时|timed? ?out|networkerror|failed to fetch|load failed/i.test(message);
}

async function withRetries<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length || !isTransient(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function ghFetch(
  config: GitHubBackupConfig,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  what: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${apiBase(config)}${path}`, {
      ...init,
      headers: { ...authHeaders(config), ...(init.headers as Record<string, string> | undefined) },
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${what}超时（${Math.round(timeoutMs / 1000)} 秒无响应），请检查网络后重试。`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function describeError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  let message = text;
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    message = String(data.message ?? data.error ?? text);
  } catch { /* 保留原文 */ }
  return `${res.status} ${message || res.statusText}`.trim();
}

/** 把 GitHub 的原始错误翻成用户能照做的中文。 */
export function mapGitHubError(error: string): string {
  if (/401|bad credentials/i.test(error)) {
    return "token 无效或已过期：请重新生成 fine-grained PAT，并确认已复制完整。";
  }
  if (/404|not found/i.test(error)) {
    return "找不到该仓库：请检查 owner/repo 拼写，以及 token 是否勾选了该仓库的权限（私有仓库无权限时 GitHub 也返回 404）。";
  }
  if (/403|rate limit|secondary rate/i.test(error)) {
    return "被 GitHub 拒绝了：可能是 token 权限不足（需 Contents: Read and write），或触发了接口频率限制，请稍后再试。";
  }
  if (/413|too large|payload/i.test(error)) {
    return "单个对象超出 GitHub 允许的大小，请开启「不含图片/多媒体」后重试。";
  }
  if (/409|conflict|does not match/i.test(error)) {
    return "分支已被其他地方更新（可能是另一次备份正在写入），请稍后重试。";
  }
  if (/getaddrinfo|ENOTFOUND|fetch failed|Failed to fetch|networkerror/i.test(error)) {
    return "连不上 GitHub：请检查网络（部分网络环境下 api.github.com 不可达）。";
  }
  return error;
}

// ── base64（大字节数组分块，避免爆调用栈） ──

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ── 分支与提交 ──

export type GitHubHead = { commitSha: string; treeSha: string };

/** 读分支头。分支不存在返回 null（首次备份时由调用方创建）。 */
export async function getBranchHead(config: GitHubBackupConfig): Promise<GitHubHead | null> {
  const res = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/ref/heads/${encodeBranch(config.branch)}`,
    { method: "GET" },
    CONTROL_TIMEOUT_MS,
    "读取分支",
  ));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
  const data = await res.json() as { object?: { sha?: string } };
  const commitSha = data.object?.sha;
  if (!commitSha) throw new Error("分支头返回异常，请稍后重试。");

  const commitRes = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/commits/${commitSha}`,
    { method: "GET" },
    CONTROL_TIMEOUT_MS,
    "读取提交",
  ));
  if (!commitRes.ok) throw new Error(mapGitHubError(await describeError(commitRes)));
  const commit = await commitRes.json() as { tree?: { sha?: string } };
  const treeSha = commit.tree?.sha;
  if (!treeSha) throw new Error("提交对象返回异常，请稍后重试。");
  return { commitSha, treeSha };
}

/** 仓库默认分支名（用于首次创建备份分支）。 */
async function getDefaultBranch(config: GitHubBackupConfig): Promise<string> {
  const res = await withRetries(() => ghFetch(
    config,
    repoRoot(config),
    { method: "GET" },
    CONTROL_TIMEOUT_MS,
    "读取仓库",
  ));
  if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
  const data = await res.json() as { default_branch?: string };
  return data.default_branch || "main";
}

/**
 * 确保备份分支存在。不存在就从默认分支切一个——
 * 备份数据必须落在独立分支，不能污染代码分支的提交历史。
 */
export async function ensureBackupBranch(config: GitHubBackupConfig): Promise<GitHubHead> {
  const existing = await getBranchHead(config);
  if (existing) return existing;

  const defaultBranch = await getDefaultBranch(config);
  const defaultHead = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
    { method: "GET" },
    CONTROL_TIMEOUT_MS,
    "读取默认分支",
  ));
  if (!defaultHead.ok) {
    const detail = await describeError(defaultHead);
    // 空仓库没有任何 commit，无法从它切分支。
    if (/409|empty/i.test(detail) || defaultHead.status === 404) {
      throw new Error("该仓库还没有任何提交，无法创建备份分支。请在仓库里先提交一个 README 再试。");
    }
    throw new Error(mapGitHubError(detail));
  }
  const headData = await defaultHead.json() as { object?: { sha?: string } };
  const baseSha = headData.object?.sha;
  if (!baseSha) throw new Error("默认分支头返回异常，请稍后重试。");

  const createRes = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/refs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${config.branch}`, sha: baseSha }),
    },
    CONTROL_TIMEOUT_MS,
    "创建分支",
  ));
  if (!createRes.ok) {
    const detail = await describeError(createRes);
    if (!/already exists/i.test(detail)) throw new Error(mapGitHubError(detail));
  }
  const created = await getBranchHead(config);
  if (!created) throw new Error("备份分支创建后仍无法读取，请重试。");
  return created;
}

/** 列出整个分支的路径 → blob sha（用于对象去重和清单枚举）。 */
export async function getTreeMap(config: GitHubBackupConfig, treeSha: string): Promise<Map<string, string>> {
  const res = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/trees/${treeSha}?recursive=1`,
    { method: "GET" },
    CONTROL_TIMEOUT_MS,
    "读取文件树",
  ));
  if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
  const data = await res.json() as { tree?: Array<{ path?: string; type?: string; sha?: string }>; truncated?: boolean };
  if (data.truncated) {
    throw new Error("仓库文件树过大无法完整读取（超过 GitHub 的 tree 返回上限）。请换一个专用仓库做备份。");
  }
  const map = new Map<string, string>();
  for (const entry of data.tree ?? []) {
    if (entry.type === "blob" && entry.path && entry.sha) map.set(entry.path, entry.sha);
  }
  return map;
}

/** 上传一个二进制对象，返回其 blob sha。 */
export async function createBlob(config: GitHubBackupConfig, bytes: Uint8Array): Promise<string> {
  if (bytes.length > MAX_GITHUB_OBJECT_BYTES) {
    throw new Error(`单个对象 ${(bytes.length / 1024 / 1024).toFixed(1)}MB 超出上限，请开启「不含图片/多媒体」后重试。`);
  }
  const timeoutMs = Math.min(BLOB_TIMEOUT_CAP_MS, BLOB_TIMEOUT_FLOOR_MS + Math.ceil(bytes.length / 1024) * 25);
  return withRetries(async () => {
    const res = await ghFetch(config, `${repoRoot(config)}/git/blobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: bytesToBase64(bytes), encoding: "base64" }),
    }, timeoutMs, "上传");
    if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
    const data = await res.json() as { sha?: string };
    if (!data.sha) throw new Error("上传返回异常（缺少 sha），请重试。");
    return data.sha;
  });
}

/** 下载一个 blob 的原始字节。 */
export async function getBlobBytes(config: GitHubBackupConfig, sha: string): Promise<Uint8Array> {
  return withRetries(async () => {
    const res = await ghFetch(config, `${repoRoot(config)}/git/blobs/${sha}`, {
      method: "GET",
      headers: { Accept: "application/vnd.github.raw" },
    }, BLOB_TIMEOUT_CAP_MS, "下载");
    if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
    return new Uint8Array(await res.arrayBuffer());
  });
}

export type TreeChange = { path: string; sha: string | null };

/**
 * 把一批新增/删除原子提交到备份分支：一个 tree + 一个 commit + 一次 ref 更新。
 * 中途失败不会留下半份备份——上一次 commit 仍然完好。
 */
export async function commitChanges(
  config: GitHubBackupConfig,
  head: GitHubHead,
  changes: TreeChange[],
  message: string,
): Promise<string> {
  if (changes.length === 0) return head.commitSha;

  const treeRes = await withRetries(() => ghFetch(config, `${repoRoot(config)}/git/trees`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      base_tree: head.treeSha,
      tree: changes.map((change) => ({
        path: change.path,
        mode: "100644",
        type: "blob",
        // sha: null 表示删除该路径
        sha: change.sha,
      })),
    }),
  }, CONTROL_TIMEOUT_MS * 2, "写入文件树"));
  if (!treeRes.ok) throw new Error(mapGitHubError(await describeError(treeRes)));
  const newTree = (await treeRes.json() as { sha?: string }).sha;
  if (!newTree) throw new Error("文件树创建失败（缺少 sha），请重试。");

  const commitRes = await withRetries(() => ghFetch(config, `${repoRoot(config)}/git/commits`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, tree: newTree, parents: [head.commitSha] }),
  }, CONTROL_TIMEOUT_MS, "创建提交"));
  if (!commitRes.ok) throw new Error(mapGitHubError(await describeError(commitRes)));
  const newCommit = (await commitRes.json() as { sha?: string }).sha;
  if (!newCommit) throw new Error("提交创建失败（缺少 sha），请重试。");

  const refRes = await withRetries(() => ghFetch(
    config,
    `${repoRoot(config)}/git/refs/heads/${encodeBranch(config.branch)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sha: newCommit, force: false }),
    },
    CONTROL_TIMEOUT_MS,
    "更新分支",
  ));
  if (!refRes.ok) throw new Error(mapGitHubError(await describeError(refRes)));
  return newCommit;
}

export type GitHubProbeResult =
  | { ok: true; private: boolean; defaultBranch: string; canWrite: boolean }
  | { ok: false; error: string };

export type GitHubRepoMeta = { private: boolean; defaultBranch: string; canWrite: boolean };

/** 读仓库元信息：可见性、默认分支、当前 token 有没有写权限。 */
export async function getRepoMeta(config: GitHubBackupConfig): Promise<GitHubRepoMeta> {
  const res = await ghFetch(config, repoRoot(config), { method: "GET" }, CONTROL_TIMEOUT_MS, "读取仓库");
  if (!res.ok) throw new Error(mapGitHubError(await describeError(res)));
  const data = await res.json() as {
    private?: boolean;
    default_branch?: string;
    permissions?: { push?: boolean; admin?: boolean };
  };
  // 仓库详情接口对某些 token 不返回 permissions；此时不武断判定不可写。
  const canWrite = data.permissions ? Boolean(data.permissions.push || data.permissions.admin) : true;
  return { private: Boolean(data.private), defaultBranch: data.default_branch || "main", canWrite };
}

/**
 * 公开仓库一律拒绝：备份里是明文的聊天记录和各家 API Key，
 * 推到公开仓库等于挂在互联网上等扫描器来抓。这是硬拦截，不是提示——
 * 用户自己也可能手滑把仓库建成 Public，必须挡在写数据之前。
 */
export async function assertRepoIsPrivate(config: GitHubBackupConfig): Promise<GitHubRepoMeta> {
  const meta = await getRepoMeta(config);
  if (!meta.private) {
    throw new Error("该仓库是公开仓库（Public），已拒绝备份。公开仓库里的备份会被任何人和自动扫描器读取，请把仓库改为 Private 后重试。");
  }
  return meta;
}

/** 连接自检：能否读到仓库、是不是私有、token 有没有写权限。不动任何数据。 */
export async function testGitHubConnection(config: GitHubBackupConfig): Promise<GitHubProbeResult> {
  if (!config.token.trim() || !config.owner.trim() || !config.repo.trim()) {
    return { ok: false, error: "请先填写 token、仓库属主和仓库名。" };
  }
  try {
    const meta = await getRepoMeta(config);
    return {
      ok: true,
      private: meta.private,
      defaultBranch: meta.defaultBranch,
      canWrite: meta.canWrite,
    };
  } catch (error) {
    return { ok: false, error: mapGitHubError(error instanceof Error ? error.message : String(error)) };
  }
}

export { base64ToBytes, bytesToBase64 };
