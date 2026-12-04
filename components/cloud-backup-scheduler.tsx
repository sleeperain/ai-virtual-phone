"use client";

import { useEffect } from "react";

import { isCloudBackupConfigured, loadCloudBackupConfig } from "@/lib/cloud-backup/config";
import { loadCloudBackupState, runCloudBackup } from "@/lib/cloud-backup/engine";
import { gitHubBackupIdentity, isGitHubBackupConfigured, loadGitHubBackupConfig } from "@/lib/github-backup/config";
import { loadGitHubBackupState, runGitHubBackup } from "@/lib/github-backup/engine";

// Module-level guard so overlapping timers/mounts never run two backups at once.
// 两条通道（Supabase / GitHub）共用这个锁：串行执行，避免同时抓库把页面拖死。
let backupRunning = false;

function isDue(lastCreatedAt: string | undefined, intervalHours: number): boolean {
  const dueMs = intervalHours * 3600_000;
  const last = lastCreatedAt ? Date.parse(lastCreatedAt) : 0;
  if (!Number.isFinite(last) || last <= 0) return true;
  return Date.now() - last >= dueMs;
}

/**
 * Invisible component that drives auto cloud backup. Mounted once at the app
 * root. It checks every few minutes whether a backup is due (per the user's
 * interval) and, when idle, runs an incremental backup in the background.
 *
 * 两条独立通道，各自有开关、间隔和保留份数：
 *   - Supabase Storage（lib/cloud-backup）
 *   - GitHub 私有仓库（lib/github-backup）
 * 每个 tick 最多启动一条，另一条留到下一个 tick——同时跑会争抢内存和网络。
 */
export function CloudBackupScheduler() {
  useEffect(() => {
    let cancelled = false;

    const runWhenIdle = (fn: () => void) => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => fn(), { timeout: 4000 });
      } else {
        window.setTimeout(fn, 400);
      }
    };

    const start = (task: () => Promise<unknown>) => {
      runWhenIdle(async () => {
        if (cancelled || backupRunning) return;
        backupRunning = true;
        try {
          await task();
        } catch {
          /* silent — surfaced in the data page status on next open */
        } finally {
          backupRunning = false;
        }
      });
    };

    const tick = () => {
      if (cancelled || backupRunning) return;

      const supabaseConfig = loadCloudBackupConfig();
      if (supabaseConfig.enabled && isCloudBackupConfigured(supabaseConfig)) {
        const state = loadCloudBackupState();
        if (isDue(state.lastCreatedAt, supabaseConfig.intervalHours)) {
          // Cloud uploads are chunked, so large media is fine — always back up in full.
          start(() => runCloudBackup(supabaseConfig, { excludeMedia: false }));
          return;
        }
      }

      const githubConfig = loadGitHubBackupConfig();
      if (githubConfig.enabled && isGitHubBackupConfigured(githubConfig)) {
        const state = loadGitHubBackupState();
        // 换过仓库/分支后旧状态作废，视为立刻到期。
        // 用 lastCheckedAt（含「数据没变、已跳过」）而不是 lastCreatedAt，
        // 否则数据长期不变时每一轮都会重新读库算哈希，手机上就是半夜发烫。
        const sameRepo = state.identity === gitHubBackupIdentity(githubConfig);
        const lastCheckedAt = sameRepo ? (state.lastCheckedAt ?? state.lastCreatedAt) : undefined;
        if (isDue(lastCheckedAt, githubConfig.intervalHours)) {
          start(() => runGitHubBackup(githubConfig, { excludeMedia: githubConfig.excludeMedia }));
        }
      }
    };

    const interval = window.setInterval(tick, 5 * 60_000);
    const initial = window.setTimeout(tick, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.clearTimeout(initial);
    };
  }, []);

  return null;
}
