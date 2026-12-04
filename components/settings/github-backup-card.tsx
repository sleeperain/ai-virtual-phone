"use client";

import { useCallback, useEffect, useState } from "react";
import { CloudDownload, CloudUpload, Github, Loader2, Save, ShieldCheck } from "lucide-react";
import { Input, Select, Toggle } from "@/components/ui/form";
import { ConfirmDialog } from "@/components/ui/modal";
import { testGitHubConnection } from "@/lib/github-backup/client";
import {
  DEFAULT_GITHUB_BACKUP_CONFIG,
  isGitHubBackupConfigured,
  loadGitHubBackupConfig,
  parseRepoInput,
  saveGitHubBackupConfig,
  type GitHubBackupConfig,
} from "@/lib/github-backup/config";
import {
  listGitHubBackups,
  loadGitHubBackupState,
  restoreFromGitHubBackup,
  runGitHubBackup,
  type GitHubBackupListItem,
  type GitHubBackupState,
} from "@/lib/github-backup/engine";

/**
 * 「备份到 GitHub 私有仓库」设置卡片。
 *
 * 交互和样式刻意与上方的 Supabase 云备份保持一致（同一套 data-cloud-* 类名）：
 * 用户看到的仍然是「立即备份 / 云端恢复 / 自动备份 / 备份间隔 / 保留份数」这一组东西，
 * 只是后端换成了 GitHub，多出一块需要手填的凭据（GitHub 没有「一串密钥自动建仓」的能力）。
 */

const GITHUB_TOKEN_URL = "https://github.com/settings/tokens?type=beta";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatTime(value?: string): string {
  if (!value) return "无记录";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return value;
  }
}

type Props = {
  onNotice?: (message: string) => void;
  /** 恢复完成后由父级弹出「请彻底重启」提示（与 Supabase 恢复走同一条路径）。 */
  onRestoreDone?: (summary: string) => void;
};

export function GitHubBackupCard({ onNotice, onRestoreDone }: Props) {
  const [config, setConfig] = useState<GitHubBackupConfig>(DEFAULT_GITHUB_BACKUP_CONFIG);
  const [draft, setDraft] = useState<GitHubBackupConfig>(DEFAULT_GITHUB_BACKUP_CONFIG);
  const [editing, setEditing] = useState(false);
  const [repoInput, setRepoInput] = useState("");
  // 首次进入且未配置时默认展开教程：绝大多数人卡在「去哪拿 token、勾什么权限」。
  const [helpOpen, setHelpOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMessage, setTestMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const [backingUp, setBackingUp] = useState(false);
  const [progress, setProgress] = useState<{ percent: number; detail: string } | null>(null);
  const [state, setState] = useState<GitHubBackupState>({});

  const [showRestore, setShowRestore] = useState(false);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreList, setRestoreList] = useState<GitHubBackupListItem[]>([]);
  const [restorePending, setRestorePending] = useState<GitHubBackupListItem | null>(null);

  useEffect(() => {
    const loaded = loadGitHubBackupConfig();
    setConfig(loaded);
    setDraft(loaded);
    setRepoInput(loaded.owner && loaded.repo ? `${loaded.owner}/${loaded.repo}` : "");
    setEditing(!isGitHubBackupConfigured(loaded));
    setHelpOpen(!isGitHubBackupConfigured(loaded));
    setState(loadGitHubBackupState());
  }, []);

  const configured = isGitHubBackupConfigured(config);
  const busy = backingUp || restoring;

  const persist = useCallback((next: GitHubBackupConfig): GitHubBackupConfig => {
    const saved = saveGitHubBackupConfig(next);
    setConfig(saved);
    return saved;
  }, []);

  const updateConfig = (patch: Partial<GitHubBackupConfig>) => {
    persist({ ...config, ...patch });
  };

  const saveDraft = () => {
    const parsed = parseRepoInput(repoInput);
    if (!parsed.owner || !parsed.repo) {
      onNotice?.("仓库请填 owner/repo 形式，例如 me/my-phone-backup。");
      return null;
    }
    if (!draft.token.trim()) {
      onNotice?.("请填写 GitHub token。");
      return null;
    }
    const saved = persist({ ...draft, owner: parsed.owner, repo: parsed.repo });
    setDraft(saved);
    setEditing(false);
    setTestMessage(null);
    return saved;
  };

  const runTest = async () => {
    const target = saveDraft();
    if (!target) return;
    setTesting(true);
    setTestMessage(null);
    try {
      const result = await testGitHubConnection(target);
      if (result.ok) {
        const privacy = result.private ? "私有仓库" : "⚠️ 公开仓库（任何人可见）";
        const write = result.canWrite ? "可写" : "⚠️ 只读，无法备份";
        setTestMessage({ ok: result.canWrite, text: `连接成功：${privacy} · ${write}（默认分支 ${result.defaultBranch}）` });
      } else {
        setTestMessage({ ok: false, text: result.error });
      }
    } catch (error) {
      setTestMessage({ ok: false, text: error instanceof Error ? error.message : "连接测试失败。" });
    } finally {
      setTesting(false);
    }
  };

  const runBackupNow = async () => {
    if (busy) return;
    setBackingUp(true);
    setProgress(null);
    try {
      const target = persist(config);
      const result = await runGitHubBackup(target, { force: true, excludeMedia: target.excludeMedia, onProgress: setProgress });
      setState(loadGitHubBackupState());
      if (result.status === "skipped") {
        onNotice?.("数据没有变化，已跳过本次备份。");
      } else {
        const uploaded = result.uploadedObjects > 0 ? `新增 ${result.uploadedObjects} 个对象，` : "全部复用已有对象，";
        onNotice?.(`GitHub 备份完成：${uploaded}${formatBytes(result.totalBytes)}。`);
      }
    } catch (error) {
      setState(loadGitHubBackupState());
      onNotice?.(error instanceof Error ? error.message : "GitHub 备份失败。");
    } finally {
      setBackingUp(false);
      setProgress(null);
    }
  };

  const openRestore = async () => {
    const next = !showRestore;
    setShowRestore(next);
    if (!next) return;
    setRestoreLoading(true);
    try {
      const target = persist(config);
      setRestoreList(await listGitHubBackups(target));
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "读取 GitHub 备份列表失败。");
      setRestoreList([]);
    } finally {
      setRestoreLoading(false);
    }
  };

  const confirmRestore = async (item: GitHubBackupListItem) => {
    setRestorePending(null);
    setRestoring(true);
    setProgress(null);
    try {
      const target = persist(config);
      // 恢复是救命路径：同 ID 以备份为准，本机额外数据保留。
      const result = await restoreFromGitHubBackup(target, item.path, { overwrite: true, onProgress: setProgress });
      const restored = result.added + result.overwritten;
      if (restored === 0 && result.errors.length > 0) {
        throw new Error(`GitHub 恢复失败：${result.errors[0]}`);
      }
      setShowRestore(false);
      const errorNote = result.errors.length > 0 ? `，${result.errors.length} 项出错` : "";
      const detail = result.errors.length > 0 ? `\n错误详情：${result.errors.slice(0, 3).join("；")}` : "";
      onRestoreDone?.(`已从 GitHub 恢复：新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}${errorNote}。${detail}`);
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "GitHub 恢复失败。");
    } finally {
      setRestoring(false);
      setProgress(null);
    }
  };

  return (
    <>
      <div className="menu-item data-readonly-item">
        <DataGitHubIcon />
        <div className="menu-label-group">
          <span className="menu-label">备份到你的 GitHub 私有仓库</span>
          <span className="menu-desc">按内容去重分片存储，保留份数自动清理</span>
        </div>
      </div>

      <div className="data-cloud-form">
        <div className="flex items-center gap-3">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${configured ? "bg-green-500" : "bg-black/20"}`} />
          <span className="menu-label flex-1">
            {configured ? "已配置" : "未配置"}
            {configured ? <span className="menu-desc">{` · ${config.owner}/${config.repo}@${config.branch}`}</span> : null}
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-outline shrink-0 py-1 px-3 ts-12"
            onClick={() => {
              setDraft(config);
              setRepoInput(config.owner && config.repo ? `${config.owner}/${config.repo}` : "");
              setEditing(!editing);
            }}
            disabled={busy}
          >
            {editing ? "收起" : "配置"}
          </button>
        </div>

        {editing && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%" }}>
            <div className="flex items-center gap-2">
              <span className="menu-desc flex-1" style={{ lineHeight: 1.6 }}>配置只需要一个私有仓库 + 一个 token，照着下面做一次就行。</span>
              <button
                type="button"
                className="ui-btn ui-btn-outline shrink-0 py-1 px-3 ts-12"
                onClick={() => setHelpOpen(!helpOpen)}
              >
                {helpOpen ? "收起教程" : "看配置教程"}
              </button>
            </div>

            {helpOpen && (
              <div className="data-cloud-status" style={{ display: "block", lineHeight: 1.8 }}>
                <b>配置教程（约 3 分钟，只做一次）</b>
                <ol style={{ paddingLeft: 18, margin: "8px 0 0", display: "flex", flexDirection: "column", gap: 12 }}>

                  <li>
                    <b>建一个私有仓库。</b>打开{" "}
                    <a href="https://github.com/new" target="_blank" rel="noreferrer">github.com/new</a>，
                    Repository name 随便填（例如 <b>my-phone-backup</b>）。
                    <br />
                    ⚠️ <b>必须选 Private</b>：选 Public 等于把你的聊天记录放到人人可见的地方。
                    <br />
                    再勾上 <b>Add a README file</b>（空仓库建不了备份分支），最后点 Create repository。
                  </li>

                  <li>
                    <b>生成 token。</b>打开{" "}
                    <a href={GITHUB_TOKEN_URL} target="_blank" rel="noreferrer">这个页面</a>（GitHub 头像 → Settings →
                    Developer settings → Personal access tokens → Fine-grained tokens），点 <b>Generate new token</b>。
                    <br />
                    · Token name：填 <b>ai-phone-backup</b>；
                    <br />
                    · Expiration：建议选 <b>No expiration</b>，否则到期后备份会突然失败，需要重新来一遍；
                    <br />
                    · Repository access：选 <b>Only select repositories</b>，然后<b>只勾选</b>刚建的那个仓库；
                    <br />
                    · 展开 <b>Repository permissions</b>，找到 <b>Contents</b>，改成 <b>Read and write</b>（其余权限一个都不用给）；
                    <br />
                    · 拉到页面底部点 <b>Generate token</b>。
                  </li>

                  <li>
                    <b>复制 token。</b>页面会显示一串 <b>github_pat_</b> 开头的内容，点旁边复制按钮。
                    <br />
                    ⚠️ 它<b>只显示这一次</b>，关掉页面就再也看不到，只能重新生成一个新的。
                  </li>

                  <li>
                    <b>填回下面三个输入框。</b>
                    <br />
                    · <b>Token</b>：粘贴刚复制的那串；
                    <br />
                    · <b>仓库</b>：填 <b>你的用户名/仓库名</b>（例如 <b>xiaoming/my-phone-backup</b>）。
                    也可以直接把仓库网页地址整条粘进来，会自动拆开；
                    <br />
                    · <b>备份分支</b>：保持默认 <b>ai-phone-backup</b> 即可。备份会写进这个独立分支，
                    不会弄乱你的代码分支历史。
                  </li>

                  <li>
                    <b>点「保存并测试」。</b>看到「连接成功：私有仓库 · 可写」就说明通了。
                    <br />
                    如果提示「公开仓库」或「只读」，说明第 1 步或第 2 步的选项选错了，回去改一下。
                  </li>

                  <li>
                    <b>点「立即备份」跑第一次。</b>数据量大时第一次会比较久，之后每次只上传新增的消息和图片。
                    想让它自动跑，再打开下面的「自动备份」开关。
                  </li>
                </ol>
                <div style={{ marginTop: 10, opacity: 0.85 }}>
                  补充：token 只存在这台设备的浏览器里，不会上传到任何服务器，也不会被你自己的备份带出去；
                  换设备或清除浏览器数据后需要重新填一次。同一个 token 会给创建分支、上传、读取备份列表用。
                </div>
                <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid rgba(128,128,128,0.25)", lineHeight: 1.8 }}>
                  <b>备份里包含什么（重要）</b>
                  <br />
                  和 Supabase 那套一样，备份是完整数据快照，因此<b>也包含「设置与规则」里的 API 配置</b>
                  （各家模型 API Key、语音/生图配置等）。这是故意的：换设备恢复后不用重新配一遍。
                  <br />
                  所以这个仓库必须是 <b>Private</b>，并且 token 只给<b>这一个仓库</b>的 Contents 权限——
                  这样即使 token 泄露，攻击者也碰不到你其他的仓库。
                  <br />
                  GitHub 备份自身的 token <b>不会</b>被写进备份，避免「钥匙和保险箱放在一起」。
                </div>
              </div>
            )}
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">Token</span>
              <Input
                type="password"
                autoComplete="off"
                placeholder="github_pat_..."
                value={draft.token}
                onChange={(e) => setDraft({ ...draft, token: e.target.value })}
              />
            </label>
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">仓库（owner/repo）</span>
              <Input
                placeholder="me/my-phone-backup"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
              />
            </label>
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">备份分支</span>
              <Input
                placeholder="ai-phone-backup"
                value={draft.branch}
                onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
              />
            </label>
            <div className="menu-item data-readonly-item" style={{ padding: "8px 0" }}>
              <div className="menu-label-group">
                <span className="menu-label">不含图片/多媒体</span>
                <span className="menu-desc">只备份文字与结构化数据，体积小很多；勾选后恢复不含图片</span>
              </div>
              <span className="menu-right">
                <Toggle
                  checked={draft.excludeMedia}
                  onChange={(checked) => setDraft({ ...draft, excludeMedia: checked })}
                />
              </span>
            </div>
            <div className="data-cloud-actions">
              <button type="button" className={`ui-btn ui-btn-primary ${testing ? "is-busy" : ""}`} onClick={() => void runTest()} disabled={testing || busy}>
                {testing ? <><Loader2 size={16} className="animate-spin" /> 测试中…</> : <><ShieldCheck size={16} /> 保存并测试</>}
              </button>
              <button type="button" className="ui-btn ui-btn-outline" onClick={() => { if (saveDraft()) onNotice?.("配置已保存。"); }} disabled={busy}>
                <Save size={16} /> 仅保存
              </button>
            </div>
            {testMessage && (
              <div className={`data-cloud-result ${testMessage.ok ? "" : "is-err"}`} role="status">{testMessage.text}</div>
            )}
          </div>
        )}

        <div className="data-cloud-actions">
          <button
            type="button"
            className={`ui-btn ui-btn-primary ${backingUp ? "is-busy" : ""}`}
            onClick={() => void runBackupNow()}
            disabled={busy || !configured}
          >
            {backingUp ? <><Loader2 size={16} className="animate-spin" /> 备份中…</> : <><CloudUpload size={16} /> 立即备份</>}
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-outline"
            onClick={() => void openRestore()}
            disabled={busy || !configured}
          >
            <CloudDownload size={16} /> {showRestore ? "收起" : "云端恢复"}
          </button>
        </div>

        {(backingUp || restoring) && progress && (
          <div className="data-cloud-progress" role="status">
            <div className="data-cloud-progress-track">
              <div className="data-cloud-progress-fill" style={{ width: `${Math.min(100, Math.round(progress.percent))}%` }} />
            </div>
            <span className="data-cloud-progress-text">{progress.detail} · {Math.round(progress.percent)}%</span>
          </div>
        )}

        {state.lastCreatedAt && (
          <div className="data-cloud-status">
            上次备份：{formatTime(state.lastCreatedAt)}
            {typeof state.lastTotalBytes === "number" ? ` · ${formatBytes(state.lastTotalBytes)}` : ""}
            {state.lastResult === "skipped" ? " · 无变化已跳过" : ""}
          </div>
        )}
        {state.lastResult === "error" && state.lastError && (
          <div className="data-cloud-result is-err" role="status">最近一次 GitHub 备份失败：{state.lastError}</div>
        )}

        {showRestore && (
          <div className="data-cloud-restore">
            <div className="data-cloud-status">恢复会合并写入：同 ID 以备份为准，本机额外数据会保留。</div>
            {restoring ? (
              <div className="data-cloud-progress" role="status">
                <div className="data-cloud-progress-track">
                  <div className="data-cloud-progress-fill" style={{ width: `${Math.min(100, Math.round(progress?.percent ?? 0))}%` }} />
                </div>
                <span className="data-cloud-progress-text">
                  {progress ? `${progress.detail} · ${Math.round(progress.percent)}%` : "正在从 GitHub 恢复，请稍候…"}
                </span>
              </div>
            ) : restoreLoading ? (
              <div className="data-cloud-status"><Loader2 size={14} className="animate-spin" /> 读取 GitHub 备份…</div>
            ) : restoreList.length === 0 ? (
              <div className="data-cloud-status">该仓库还没有备份。</div>
            ) : (
              <ul className="data-cloud-restore-list">
                {restoreList.map((item) => (
                  <li key={item.path} className="data-cloud-restore-item">
                    <div className="menu-label-group">
                      <span className="menu-label">
                        {formatTime(item.createdAt)}{item.error ? " · 清单损坏" : ""}
                      </span>
                      <span className="menu-desc">
                        {item.error ?? `${formatBytes(item.totalBytes)} · ${item.totalRecords} 项`}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                      onClick={() => setRestorePending(item)}
                      disabled={busy || Boolean(item.error)}
                    >
                      恢复
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="menu-item data-readonly-item">
        <div className="menu-label-group">
          <span className="menu-label">自动备份</span>
          <span className="menu-desc">开启后按间隔在后台静默备份到 GitHub。</span>
        </div>
        <span className="menu-right">
          <Toggle
            checked={config.enabled}
            onChange={(checked) => updateConfig({ enabled: checked })}
            disabled={!configured}
          />
        </span>
      </div>

      <div className="data-cloud-options">
        <label className="data-cloud-field">
          <span className="menu-desc ml-1">备份间隔</span>
          <Select
            value={String(config.intervalHours)}
            onChange={(e) => updateConfig({ intervalHours: Number(e.target.value) })}
            disabled={!config.enabled}
          >
            <option value="0.5">每 30 分钟</option>
            <option value="1">每小时</option>
            <option value="6">每 6 小时</option>
            <option value="12">每 12 小时</option>
            <option value="24">每天</option>
          </Select>
        </label>
        <label className="data-cloud-field">
          <span className="menu-desc ml-1">保留份数</span>
          <Select
            value={String(config.keepCount)}
            onChange={(e) => updateConfig({ keepCount: Number(e.target.value) })}
            disabled={!config.enabled}
          >
            <option value="2">2 份</option>
            <option value="3">3 份</option>
            <option value="5">5 份</option>
          </Select>
        </label>
      </div>

      {restorePending && (
        <ConfirmDialog
          title="确认从 GitHub 恢复？"
          message={`将把 ${formatTime(restorePending.createdAt)} 这份 GitHub 备份合并到本机数据；本机没有的数据会新增，同 ID 数据以备份为准，本机额外数据会保留。建议先「立即备份」当前数据。是否继续？`}
          icon={CloudDownload}
          variant="action"
          confirmLabel="确认恢复"
          onConfirm={() => void confirmRestore(restorePending)}
          onCancel={() => setRestorePending(null)}
        />
      )}
    </>
  );
}

function DataGitHubIcon() {
  return (
    <span className="ui-icon-circle" style={{ width: 34, height: 34, flexShrink: 0 }}>
      <Github size={17} strokeWidth={2} />
    </span>
  );
}
