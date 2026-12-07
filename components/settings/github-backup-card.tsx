"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, ChevronDown, ChevronRight, CloudDownload, CloudUpload, Github, Loader2, Lock, ShieldCheck } from "lucide-react";
import { Input, Select, Toggle } from "@/components/ui/form";
import { ConfirmDialog } from "@/components/ui/modal";
import { downloadFile } from "@/lib/download-utils";
import { assertRepoIsPrivate, testGitHubConnection } from "@/lib/github-backup/client";
import {
  DEFAULT_GITHUB_BACKUP_CONFIG,
  GITHUB_BACKUP_CONFIG_FILE_NAME,
  exportGitHubBackupConfigText,
  isGitHubBackupConfigured,
  loadGitHubBackupConfig,
  parseGitHubBackupConfigText,
  parseRepoInput,
  passphraseChanged,
  saveGitHubBackupConfig,
  type GitHubBackupConfig,
  type ParsedGitHubBackupConfigFile,
} from "@/lib/github-backup/config";
import { createEncryptionSalt, isEncryptionSupported } from "@/lib/github-backup/crypto";
import {
  listGitHubBackups,
  loadGitHubBackupState,
  restoreFromGitHubBackup,
  runGitHubBackup,
  type GitHubBackupListItem,
  type GitHubBackupState,
  type GitHubRestoreMode,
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
  /** 配置是否完整，供父级切换按钮上的状态圆点使用。 */
  onConfiguredChange?: (configured: boolean) => void;
};

export function GitHubBackupCard({ onNotice, onRestoreDone, onConfiguredChange }: Props) {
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
  /**
   * 恢复语义。默认合并（同 ID 以备份为准，本机额外的数据保留）；
   * replace = 覆盖写入：先清空本机对应数据再整份写回，用于「回滚到某份快照」。
   * 覆盖会删掉备份里没有的本机数据，所以默认绝不能是它。
   */
  const [restoreMode, setRestoreMode] = useState<GitHubRestoreMode>("merge");
  /** 恢复加密备份时用户当场输入的口令（换设备场景下本机没有配置）。 */
  const [restorePassphrase, setRestorePassphrase] = useState("");
  /** 加密开关旁的确认：开启前必须让用户明确知道「口令丢了就完了」。 */
  const [encryptPending, setEncryptPending] = useState(false);

  /** 配置搬家的隐藏文件选择框（导入用）。 */
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [importing, setImporting] = useState(false);
  /** 解析成功、等用户确认写入本机配置的那一份。 */
  const [importPending, setImportPending] = useState<ParsedGitHubBackupConfigFile | null>(null);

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

  // 把「是否已配置」同步给父级，切换按钮上的状态圆点才不会一直是灰的。
  useEffect(() => {
    onConfiguredChange?.(configured);
  }, [configured, onConfiguredChange]);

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
    // 开了加密却没有口令/salt：拦住。否则引擎会走到「上了保险箱却没锁」的状态。
    if (draft.encrypt && !draft.passphrase.trim()) {
      onNotice?.("已开启备份加密，请先设置加密口令。");
      return null;
    }
    const next: GitHubBackupConfig = {
      ...draft,
      owner: parsed.owner,
      repo: parsed.repo,
      // salt 只在首次开启加密时生成一次：换 salt 等于换密钥，历史对象就解不开了。
      encryptSalt: draft.encrypt && !draft.encryptSalt ? createEncryptionSalt() : draft.encryptSalt,
    };
    if (!next.encrypt) {
      next.passphrase = "";
      next.encryptSalt = "";
    }
    const saved = persist(next);
    setDraft(saved);
    setEditing(false);
    setTestMessage(null);
    return saved;
  };

  /**
   * 导出配置：只写 Token、仓库、分支三样（备份目录/API 地址改过才多一行）。
   * 这是唯一能跨设备带走凭据的通道——token 不会进任何备份。
   * 加密口令刻意不写：换设备后用这份文件连上仓库，恢复时再输口令。
   */
  const exportConfig = async () => {
    // 编辑区开着时按「当前表单内容」导出，而不是已保存的 config：
    // 用户刚粘完 token 就想导出一份留底，读 config 会导出一份还没 token 的旧配置。
    // 这里刻意不要求表单先通过校验（saveDraft 会拦下仓库格式等错误）——
    // 导出只是一份留底，不该因为仓库还没填好就出不来。
    let target: GitHubBackupConfig = config;
    if (editing) {
      const parsed = parseRepoInput(repoInput);
      target = {
        ...draft,
        ...(parsed.owner && parsed.repo ? { owner: parsed.owner, repo: parsed.repo } : {}),
      };
    }
    if (!target.token.trim()) {
      onNotice?.("当前还没有配置 Token，没有可导出的内容。");
      return;
    }
    try {
      const text = exportGitHubBackupConfigText(target);
      await downloadFile(
        new Blob([text], { type: "text/plain;charset=utf-8" }),
        GITHUB_BACKUP_CONFIG_FILE_NAME,
      );
      onNotice?.(`已导出 ${GITHUB_BACKUP_CONFIG_FILE_NAME}（Token、仓库、分支）。该文件等同仓库钥匙，请存放在只有你能访问的地方。`);
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "导出配置失败。");
    }
  };

  const handleImportFile = async (file: File | null) => {
    if (!file) return;
    setImporting(true);
    try {
      const parsed = parseGitHubBackupConfigText(await file.text());
      // 不直接写入：导入会覆盖本机已有配置，先让用户看一眼要覆盖成什么。
      setImportPending(parsed);
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "读取配置文件失败。");
    } finally {
      setImporting(false);
    }
  };

  const confirmImport = (pending: ParsedGitHubBackupConfigFile) => {
    setImportPending(null);
    // 只覆盖文件里出现过的字段。文件只带 token/仓库/分支，
    // 本机的备份加密开关、口令、自动备份设置一律保持原样——
    // 否则「导入一份新 token」会顺手把已开的加密悄悄关掉，之后的备份变明文。
    const merged: GitHubBackupConfig = { ...loadGitHubBackupConfig() };
    for (const field of pending.fields) {
      (merged as Record<string, unknown>)[field] = (pending.config as Record<string, unknown>)[field];
    }
    const saved = persist(merged);
    setDraft(saved);
    setRepoInput(saved.owner && saved.repo ? `${saved.owner}/${saved.repo}` : "");
    // 配置不完整（文件缺 token 等）时把编辑区打开，让用户当场补。
    setEditing(!isGitHubBackupConfigured(saved));
    setTestMessage(null);
    setState(loadGitHubBackupState());
    const head = `配置已导入：${saved.owner || "（未填）"}/${saved.repo || "（未填）"}@${saved.branch}。`;
    const tail = pending.warnings.length > 0
      ? ` ${pending.warnings[0]}`
      : " 接下来点「云端恢复」就能从仓库里把数据取回来。";
    onNotice?.(head + tail);
  };

  /**
   * 统一的「保存/行动前先验仓库」入口。
   * 公开仓库必须在这里被挡住，不能只靠连接测试的提示文案——
   * 用户完全可以跳过测试直接点「立即备份」。
   */
  const requirePrivateRepo = async (): Promise<GitHubBackupConfig | null> => {
    // 正在编辑就先校验并保存草稿；否则直接用已保存的配置。
    const saved = editing ? saveDraft() : persist(config);
    if (!saved) return null;
    try {
      const meta = await assertRepoIsPrivate(saved);
      if (!meta.canWrite) {
        onNotice?.("该 token 对这个仓库只有读权限，无法备份。请确认已勾选 Contents: Read and write。");
        return null;
      }
      return saved;
    } catch (error) {
      setTestMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
      setEditing(true);
      onNotice?.(error instanceof Error ? error.message : "仓库校验失败。");
      return null;
    }
  };

  const runTest = async () => {
    const target = saveDraft();
    if (!target) return;
    setTesting(true);
    setTestMessage(null);
    try {
      const result = await testGitHubConnection(target);
      if (!result.ok) {
        setTestMessage({ ok: false, text: result.error });
      } else if (!result.private) {
        // 公开仓库直接拦死：备份里是明文聊天记录和各家 API Key，
        // 推上去等于挂在互联网上等扫描器来抓。
        setTestMessage({
          ok: false,
          text: "这是公开仓库（Public），已拒绝使用。公开仓库里的备份会被任何人和自动扫描器读取。请到 GitHub → 仓库 Settings → 最下方 Danger Zone → Change visibility 改为 Private 后重试。",
        });
      } else {
        const write = result.canWrite ? "可写" : "⚠️ 只读，无法备份";
        setTestMessage({ ok: result.canWrite, text: `连接成功：私有仓库 · ${write}（默认分支 ${result.defaultBranch}）` });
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
      // 先验仓库可见性：公开仓库一律拒绝，绝不能把明文备份推上去。
      const target = await requirePrivateRepo();
      if (!target) return;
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
      const target = await requirePrivateRepo();
      if (!target) { setRestoreLoading(false); setShowRestore(false); return; }
      setRestoreList(await listGitHubBackups(target));
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "读取 GitHub 备份列表失败。");
      setRestoreList([]);
    } finally {
      setRestoreLoading(false);
    }
  };

  const confirmRestore = async (item: GitHubBackupListItem, mode: GitHubRestoreMode) => {
    setRestorePending(null);
    setRestoring(true);
    setProgress(null);
    try {
      const target = persist(config);
      // merge：同 ID 以备份为准、本机额外数据保留；replace：先清空本机对应数据再写回。
      const result = await restoreFromGitHubBackup(target, item.path, {
        overwrite: true,
        mode,
        passphrase: restorePassphrase.trim() || undefined,
        onProgress: setProgress,
      });
      const restored = result.added + result.overwritten;
      if (restored === 0 && result.errors.length > 0) {
        throw new Error(`GitHub 恢复失败：${result.errors[0]}`);
      }
      setShowRestore(false);
      // 口令不留在内存里：恢复成功后立刻清掉，避免挂在组件状态里。
      setRestorePassphrase("");
      const errorNote = result.errors.length > 0 ? `，${result.errors.length} 项出错` : "";
      const removedNote = mode === "replace" ? `，清空本机旧数据 ${result.removed} 项` : "";
      const detail = result.errors.length > 0 ? `\n错误详情：${result.errors.slice(0, 3).join("；")}` : "";
      onRestoreDone?.(`已从 GitHub ${mode === "replace" ? "覆盖恢复" : "恢复"}：新增 ${result.added}，覆盖 ${result.overwritten}${removedNote}，跳过 ${result.skipped}${errorNote}。${detail}`);
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "GitHub 恢复失败。");
    } finally {
      setRestoring(false);
      setProgress(null);
    }
  };

  /**
   * 配置搬家（导入/导出）。放在配置区里紧跟「备份分支」输入框之后：
   * 它搬的就是上面这几个字段，摆在凭据旁边，用户配完顺手就能存一份留底。
   * 教程展开时也插在教程第 4 步的分支输入框下面，两种状态位置一致。
   */
  // 注意：coreFields 里引用了 configTransferBlock，所以后者必须先声明——
  // JSX 的 {...} 是在构造 coreFields 的那一刻就求值的，声明在后面会踩到 TDZ。
  const configTransferBlock = (
    <>
      <div className="data-cloud-actions" style={{ flexWrap: "wrap" }}>
        <button
          type="button"
          className="ui-btn ui-btn-outline py-1 px-3 ts-12"
          onClick={() => void exportConfig()}
          disabled={busy || (!draft.token.trim() && !config.token.trim())}
        >
          <ArrowDownToLine size={14} /> 导出配置
        </button>
        <button
          type="button"
          className={`ui-btn ui-btn-outline py-1 px-3 ts-12 ${importing ? "is-busy" : ""}`}
          onClick={() => importInputRef.current?.click()}
          disabled={busy || importing}
        >
          {importing ? <><Loader2 size={14} className="animate-spin" /> 读取中…</> : <><ArrowUpFromLine size={14} /> 导入配置</>}
        </button>
        <input
          ref={importInputRef}
          type="file"
          accept=".txt,text/plain"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            // 清空 value：同一个文件选第二次也要能触发 onChange。
            e.target.value = "";
            void handleImportFile(file);
          }}
        />
      </div>
      <span className="menu-desc" style={{ lineHeight: 1.7 }}>
        「导出配置」把 Token、仓库、分支写成一份 <b>{GITHUB_BACKUP_CONFIG_FILE_NAME}</b>。
        搬家时在新设备「导入配置」选回它，再点「云端恢复」就能从仓库取回数据，不必重新生成 Token。
        该文件等同钥匙，不在任何备份里，请自己妥善保管。
      </span>
    </>
  );

  /**
   * 三个必填输入框。教程展开时它们被放进对应步骤里，边看边填不用来回滚；
   * 教程收起时原样摆在下方，熟手可以直接填。
   */
  const coreFields = (
    <>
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
      {configTransferBlock}
    </>
  );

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
            {!helpOpen && (
              <button
                type="button"
                className="data-text-link"
                onClick={() => setHelpOpen(true)}
              >
                点击查看配置教程
                <ChevronRight size={13} strokeWidth={2.5} aria-hidden="true" />
              </button>
            )}

            {helpOpen && (
              // 用 menu-desc 拿回小字号：不挂这个类，教程会退回浏览器默认 16px，
              // 比旁边说明文字大一圈（用户截图反馈「字怎么那么大」）。
              // 同时不用任何 data-cloud-* 类——那些带裁剪/限高规则，
              // 把输入框塞进去会被切掉一块，表现为删不掉字、按钮点不到。
              <div
                className="menu-desc"
                style={{ width: "100%", lineHeight: 1.8 }}
              >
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
                    <b>把 token 填在这里。</b>粘贴刚复制的那串（<b>github_pat_</b> 开头）：
                    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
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
                        <span className="menu-desc ml-1">仓库（第 1 步建的，填 用户名/仓库名）</span>
                        <Input
                          placeholder="me/my-phone-backup"
                          value={repoInput}
                          onChange={(e) => setRepoInput(e.target.value)}
                        />
                      </label>
                      <span className="menu-desc">
                        也可以直接把仓库网页地址整条粘进来，会自动拆开。
                      </span>
                      <label className="data-cloud-field">
                        <span className="menu-desc ml-1">备份分支</span>
                        <Input
                          placeholder="ai-phone-backup"
                          value={draft.branch}
                          onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
                        />
                      </label>
                      {/* 教程态也放在分支输入框下面，与收起态位置一致 */}
                      {configTransferBlock}
                      <span className="menu-desc">
                        分支保持默认 <b>ai-phone-backup</b> 即可：备份会写进这个独立分支，不会弄乱你的代码分支历史。
                      </span>
                      {/* 按钮紧跟输入框：教程很长，放在教程外面会因为键盘遮挡而点不到 */}
                      <button
                        type="button"
                        className={`ui-btn ui-btn-primary ${testing ? "is-busy" : ""}`}
                        onClick={() => void runTest()}
                        disabled={testing || busy}
                      >
                        {testing ? <><Loader2 size={16} className="animate-spin" /> 测试中…</> : <><ShieldCheck size={16} /> 保存并测试</>}
                      </button>
                    </div>
                  </li>

                  <li>
                    <b>点下面的「保存并测试」。</b>看到「连接成功：私有仓库 · 可写」就说明通了。
                    <br />
                    如果提示公开仓库或只读，说明第 1 步或第 2 步的选项选错了，回去改一下。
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
                <button
                  type="button"
                  className="data-text-link-plain"
                  style={{ marginTop: 12 }}
                  onClick={() => setHelpOpen(false)}
                >
                  <ChevronDown size={13} strokeWidth={2.5} aria-hidden="true" />
                  收起教程
                </button>
              </div>
            )}
            {/* 教程展开时输入框已在第 4 步里，这里不再重复一遍 */}
            {!helpOpen && coreFields}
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
            <div className="menu-item data-readonly-item" style={{ padding: "8px 0" }}>
              <div className="menu-label-group">
                <span className="menu-label">备份加密</span>
                <span className="menu-desc">上传前用口令加密，仓库里只存密文。口令丢失则备份永久无法恢复。</span>
              </div>
              <span className="menu-right">
                <Toggle
                  checked={draft.encrypt}
                  onChange={(checked) => {
                    // 从关到开：先让用户确认「口令丢了救不回来」再生成 salt。
                    if (checked && !draft.encrypt) { setEncryptPending(true); return; }
                    // 从开到关：口令和 salt 一起清掉，避免残留后被误当成可用密钥。
                    setDraft({ ...draft, encrypt: false, passphrase: "", encryptSalt: "" });
                  }}
                />
              </span>
            </div>

            {draft.encrypt && (
              <>
                <label className="data-cloud-field">
                  <span className="menu-desc ml-1">加密口令（务必自己记住，无法找回）</span>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    placeholder="设置一个只有你知道的口令"
                    value={draft.passphrase}
                    onChange={(e) => setDraft({ ...draft, passphrase: e.target.value })}
                  />
                </label>
                {draft.passphrase.trim() && !isEncryptionSupported() && (
                  <div className="data-cloud-result is-err" role="status">
                    当前页面不是 HTTPS 环境，浏览器不提供加密能力，无法使用备份加密。
                  </div>
                )}
                {passphraseChanged(config, draft) && (
                  <div className="data-cloud-result is-err" role="status">
                    口令已改动：新备份用新口令，但之前的备份仍然只能用旧口令恢复。
                  </div>
                )}
              </>
            )}

            {/* 教程展开时它自己的第 4 步里已经有一个「保存并测试」，这里再放一个
                就是同一屏两个同样的主按钮，用户不知道该点哪个，所以整块让位。
                （原来这里还有个「仅保存」，已按需求去掉：保存+测试已覆盖保存动作。） */}
            {!helpOpen && (
              // 独占一行：它是这里唯一的主操作，宽度铺满比缩在左边一小块更容易点中，
              // 视觉上也和下面「立即备份」那排按钮区分开（那是两个并列动作）。
              // ⚠️ .data-cloud-actions 在 components.css 里是 repeat(2, minmax(0,1fr)) 的两列网格，
              // 只放一个按钮时它只占第一列（表现为半个宽）。给按钮加 width:100% 治不了这个问题——
              // 那是列内宽度。必须把容器本身改成单列，所以这里用内联 gridTemplateColumns 覆盖。
              <div className="data-cloud-actions" style={{ gridTemplateColumns: "1fr" }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-primary ${testing ? "is-busy" : ""}`}
                  onClick={() => void runTest()}
                  disabled={testing || busy}
                >
                  {testing ? <><Loader2 size={16} className="animate-spin" /> 测试中…</> : <><ShieldCheck size={16} /> 保存并测试</>}
                </button>
              </div>
            )}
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

        {/* 只在备份时显示。恢复的进度条画在下面「云端恢复」展开区里面，这里再画
            一条就是同一个进度显示两遍（用户实报）。恢复期间该区域一直是展开的，
            且按钮都 disabled，用户没法把它收起来，所以内层那条一定会显示。 */}
        {backingUp && progress && (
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
            {config.encrypt ? " · 已加密" : ""}
            {state.lastResult === "skipped" ? " · 无变化已跳过" : ""}
          </div>
        )}
        {state.lastResult === "error" && state.lastError && (
          <div className="data-cloud-result is-err" role="status">最近一次 GitHub 备份失败：{state.lastError}</div>
        )}

        {showRestore && (
          <div className="data-cloud-restore">
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">恢复方式</span>
              <Select
                value={restoreMode}
                onChange={(e) => setRestoreMode(e.target.value === "replace" ? "replace" : "merge")}
                disabled={busy}
              >
                <option value="merge">合并写入（本机额外数据保留）</option>
                <option value="replace">覆盖写入（回到这份备份的样子）</option>
              </Select>
            </label>
            <div className="data-cloud-status">
              {restoreMode === "replace"
                ? "覆盖写入：先清空本机对应数据再整份写回，备份之后新增的内容会被删除。"
                : "恢复会合并写入：同 ID 以备份为准，本机额外数据会保留。"}
            </div>
            {/* 换设备场景：本机没有加密配置，口令只能当场输入。
                有加密备份时就把输入框摆出来，不必等点完恢复再报错。 */}
            {restoreList.some((item) => item.encrypted) && (
              <label className="data-cloud-field">
                <span className="menu-desc ml-1">备份口令（加密备份必填）</span>
                <Input
                  type="password"
                  autoComplete="off"
                  placeholder="输入当初设置的加密口令"
                  value={restorePassphrase}
                  onChange={(e) => setRestorePassphrase(e.target.value)}
                />
              </label>
            )}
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
                      onClick={() => {
                        setRestorePassphrase(config.encrypt ? config.passphrase : "");
                        setRestorePending(item);
                      }}
                      disabled={busy || Boolean(item.error)}
                    >
                      {item.encrypted ? <><Lock size={12} /> 恢复</> : "恢复"}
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

      {importPending && (
        <ConfirmDialog
          title="导入这份 GitHub 备份配置？"
          message={[
            `将把「${GITHUB_BACKUP_CONFIG_FILE_NAME}」里的连接信息写入本机：`,
            "",
            `· 仓库：${importPending.config.owner || "（空）"}/${importPending.config.repo || "（空）"}@${importPending.config.branch}`,
            `· Token：${importPending.config.token ? "已读到" : "未读到"}`,
            "",
            "导入只是把「连哪个仓库」配好，之后点「云端恢复」才会真正取回数据。",
            "本机其他设置（备份加密、自动备份等）保持原样，不会被这个文件改动。",
            ...(importPending.warnings.length > 0 ? ["", ...importPending.warnings.map((item) => `⚠️ ${item}`)] : []),
          ].join("\n")}
          icon={ArrowUpFromLine}
          variant="action"
          confirmLabel="确认导入"
          onConfirm={() => confirmImport(importPending)}
          onCancel={() => setImportPending(null)}
        />
      )}

      {encryptPending && (
        <ConfirmDialog
          title="确认开启备份加密？"
          message={"开启后，备份内容会用你的口令加密后再上传，仓库里只存密文。\n\n⚠️ 口令不会保存在任何服务器上，一旦忘记，已加密的备份将永久无法恢复，任何人（包括你自己和我们）都救不回来。请务必记在安全的地方。\n\n开启后会自动生成一个固定的密钥盐值（salt），后续备份共用同一把密钥。是否继续？"}
          icon={Lock}
          variant="danger"
          confirmLabel="我已记住口令，开启"
          onConfirm={() => {
            setEncryptPending(false);
            setDraft({ ...draft, encrypt: true, encryptSalt: draft.encryptSalt || createEncryptionSalt() });
          }}
          onCancel={() => setEncryptPending(false)}
        />
      )}

      {restorePending && (
        <ConfirmDialog
          title={restoreMode === "replace" ? "确认覆盖恢复？" : "确认从 GitHub 恢复？"}
          message={restoreMode === "replace"
            ? `将把 ${formatTime(restorePending.createdAt)} 这份 GitHub 备份覆盖写入本机：先清空本机对应数据，再整份写回，恢复后本机数据与这份备份一致。\n\n⚠️ 这份备份之后在本机新增或修改的内容（新聊天、新角色等）会被删除，且无法撤销。请先点「立即备份」保存当前状态，再回来做覆盖恢复。是否继续？${restorePending.encrypted ? "\n\n⚠️ 这份备份已加密，恢复前会在下一步要求输入口令。" : ""}`
            : `将把 ${formatTime(restorePending.createdAt)} 这份 GitHub 备份合并到本机数据；本机没有的数据会新增，同 ID 数据以备份为准，本机额外数据会保留。建议先「立即备份」当前数据。是否继续？${restorePending.encrypted ? "\n\n⚠️ 这份备份已加密，恢复前会在下一步要求输入口令。" : ""}`}
          icon={CloudDownload}
          variant={restoreMode === "replace" ? "danger" : "action"}
          confirmLabel={restoreMode === "replace" ? "我已了解，覆盖恢复" : "确认恢复"}
          onConfirm={() => void confirmRestore(restorePending, restoreMode)}
          onCancel={() => { setRestorePending(null); setRestorePassphrase(""); }}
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
