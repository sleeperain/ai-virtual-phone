"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { mdiAccount } from "@mdi/js";

import type { UserIdentity } from "@/components/settings/user-identity";
import {
  DIARY_SELF_NICKNAME_UPDATED_EVENT,
  loadDiarySelfNickname,
  saveDiarySelfNickname,
} from "@/lib/diary-entry-storage";
import {
  loadUserIdentities,
  resolveActiveUserIdentityId,
  resolveUserIdentity,
  saveUserIdentities,
} from "@/lib/settings-storage";

/** 读成压缩后的 dataURL：头像最多 400px，存本地就够 */
function fileToDataUrl(file: File, maxSize = 400, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const scale = Math.min(maxSize / img.width, maxSize / img.height, 1);
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("no-2d-context"));
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/webp", quality));
      };
      img.onerror = reject;
      img.src = reader.result as string;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** 一个空账号。只在「一条身份都没有」时兜底建出来，免得资料页空着没法填 */
function createFallbackIdentity(): UserIdentity {
  return {
    id: `identity-me-${Date.now()}`,
    name: "我",
    avatarUrl: "",
    bio: "",
    gender: "保密",
    age: "",
    occupation: "",
    customSettings: "",
    handle: "",
    location: "",
    signature: "",
  };
}

/**
 * 用户设置 → 资料：昵称 / ID / 头像 / 个性签名 / 所在地。
 * 改动先落在草稿里，点「保存」才写进存储：
 * 昵称是手记专属的一份（只影响手记：列表、详情、个人主页、提示词署名），
 * 不会去改「设置 → 用户身份」里的账号昵称；其余四项写当前账号（UserIdentity）。
 * 分享卡片自己的署名仍在「署名」页签里单独设。
 */
export function DiaryProfileTab({ onNotice }: { onNotice?: (message: string) => void }) {
  /** 已保存的那份（来自存储） */
  const [identity, setIdentity] = useState<UserIdentity | null>(null);
  /** 正在编辑的草稿：点「保存」之前都只改这里，不落库 */
  const [draft, setDraft] = useState<{
    nickname: string;
    avatarUrl: string;
    handle: string;
    signature: string;
    location: string;
  } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (loadUserIdentities().length === 0) saveUserIdentities([createFallbackIdentity()]);
    const sync = () => {
      const next = resolveUserIdentity(undefined, "diary");
      setIdentity(next);
      // 别处改了资料（或换了账号）：草稿跟着重铺一遍
      setDraft(next
        ? {
          nickname: loadDiarySelfNickname() || next.name,
          avatarUrl: next.avatarUrl ?? "",
          handle: next.handle ?? "",
          signature: next.signature ?? "",
          location: next.location ?? "",
        }
        : null);
    };
    sync();
    window.addEventListener("settings-identities-updated", sync);
    window.addEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("settings-identities-updated", sync);
      window.removeEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, sync);
    };
  }, []);

  /** 只改草稿，不写存储 */
  const editDraft = useCallback((updates: Partial<NonNullable<typeof draft>>) => {
    setDraft(prev => (prev ? { ...prev, ...updates } : prev));
  }, []);

  /**
   * 点「保存」才真正落库：
   * 昵称写进手记专属昵称键（空 = 跟账号昵称一样），
   * 其余四项写当前账号（UserIdentity）。saveUserIdentities 会广播事件，
   * 顶部栏头像、列表、个人主页一起刷新。
   */
  const saveDraft = useCallback(() => {
    if (!draft) return;
    const targetId = resolveActiveUserIdentityId();
    if (!targetId) return;
    // 昵称和账号名一样时不单独存，回到「跟账号昵称一样」的状态
    saveDiarySelfNickname(draft.nickname.trim() === identity?.name ? "" : draft.nickname);
    saveUserIdentities(loadUserIdentities().map(item => (
      item.id === targetId
        ? {
          ...item,
          avatarUrl: draft.avatarUrl,
          handle: draft.handle,
          signature: draft.signature,
          location: draft.location,
        }
        : item
    )));
    onNotice?.("资料已保存。");
  }, [draft, identity?.name, onNotice]);

  const pickAvatar = async (file: File | null) => {
    if (!file) return;
    try {
      editDraft({ avatarUrl: await fileToDataUrl(file) });
    } catch {
      onNotice?.("这张图读不出来，换一张试试。");
    }
  };

  if (!identity || !draft) {
    return <p className="diary-info-note">正在读取账号…</p>;
  }

  return (
    <div className="diary-info-form">
      {/* 头像 */}
      <div className="diary-info-field">
        <span className="diary-info-label">头像</span>
        <div className="diary-info-avatar-row">
          <button
            type="button"
            className="diary-info-avatar"
            onClick={() => fileRef.current?.click()}
            aria-label="更换头像"
          >
            {draft.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={draft.avatarUrl} alt="" />
            ) : (
              <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path d={mdiAccount} fill="currentColor" />
              </svg>
            )}
          </button>
          <div className="diary-info-avatar-actions">
            <span className="diary-info-avatar-hint">手记列表、写日记、个人主页都显示这张</span>
            <div className="diary-info-avatar-buttons">
              <button type="button" className="diary-info-avatar-btn" onClick={() => fileRef.current?.click()}>
                换一张
              </button>
              {draft.avatarUrl ? (
                <button type="button" className="diary-info-avatar-btn" onClick={() => editDraft({ avatarUrl: "" })}>
                  清除
                </button>
              ) : null}
            </div>
          </div>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={event => {
            const file = event.target.files?.[0] || null;
            event.target.value = "";
            void pickAvatar(file);
          }}
        />
      </div>

      <label className="diary-info-field">
        <span className="diary-info-label">昵称</span>
        <input
          className="diary-info-input"
          value={draft.nickname}
          maxLength={40}
          placeholder="别人看到的名字"
          onChange={event => editDraft({ nickname: event.target.value })}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">ID</span>
        <input
          className="diary-info-input"
          value={draft.handle}
          maxLength={40}
          placeholder="不填就显示 @user_id"
          onChange={event => editDraft({ handle: event.target.value })}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">个性签名</span>
        <textarea
          className="diary-info-textarea"
          value={draft.signature}
          maxLength={80}
          rows={2}
          placeholder="个人主页上那句带引号的话"
          onChange={event => editDraft({ signature: event.target.value })}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">所在地</span>
        <input
          className="diary-info-input"
          value={draft.location}
          maxLength={40}
          placeholder="想写就写，比如「杭州」"
          onChange={event => editDraft({ location: event.target.value })}
        />
      </label>

      {/* 保存：UI 复用发布卡片那个「发送」按钮（.diary-hub-send-btn）。
          点它才把这一页的改动写进存储 */}
      <div className="diary-info-save-row">
        <button
          type="button"
          className="diary-hub-send-btn diary-info-save-btn"
          onClick={saveDraft}
        >
          保存
        </button>
      </div>

      <p className="diary-info-note">
        分享卡片上的署名在「署名」页签里单独设置。
      </p>
    </div>
  );
}
