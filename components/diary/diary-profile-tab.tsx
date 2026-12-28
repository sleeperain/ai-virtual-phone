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
 * 昵称是手记专属的一份（只影响手记：列表、详情、个人主页、提示词署名），
 * 不会去改「设置 → 用户身份」里的账号昵称；其余四项仍直接写当前账号（UserIdentity）。
 * 分享卡片自己的署名仍在「署名」页签里单独设。
 */
export function DiaryProfileTab({ onNotice }: { onNotice?: (message: string) => void }) {
  const [identity, setIdentity] = useState<UserIdentity | null>(null);
  /** 手记专属昵称（空 = 跟账号昵称一样） */
  const [nickname, setNickname] = useState<string>(() => loadDiarySelfNickname());
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (loadUserIdentities().length === 0) saveUserIdentities([createFallbackIdentity()]);
    const sync = () => setIdentity(resolveUserIdentity(undefined, "diary"));
    const syncNickname = () => setNickname(loadDiarySelfNickname());
    sync();
    window.addEventListener("settings-identities-updated", sync);
    window.addEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, syncNickname);
    return () => {
      window.removeEventListener("settings-identities-updated", sync);
      window.removeEventListener(DIARY_SELF_NICKNAME_UPDATED_EVENT, syncNickname);
    };
  }, []);

  // 改哪个字段就写哪个字段；saveUserIdentities 会广播事件，顶部栏头像等一起刷新
  const patch = useCallback((updates: Partial<UserIdentity>) => {
    const targetId = resolveActiveUserIdentityId();
    if (!targetId) return;
    setIdentity(prev => (prev && prev.id === targetId ? { ...prev, ...updates } : prev));
    saveUserIdentities(loadUserIdentities().map(item => (
      item.id === targetId ? { ...item, ...updates } : item
    )));
  }, []);

  const pickAvatar = async (file: File | null) => {
    if (!file) return;
    try {
      patch({ avatarUrl: await fileToDataUrl(file) });
      onNotice?.("头像已更新。");
    } catch {
      onNotice?.("这张图读不出来，换一张试试。");
    }
  };

  if (!identity) {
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
            {identity.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={identity.avatarUrl} alt="" />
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
              {identity.avatarUrl ? (
                <button type="button" className="diary-info-avatar-btn" onClick={() => patch({ avatarUrl: "" })}>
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
          value={nickname || identity.name}
          maxLength={40}
          placeholder="别人看到的名字"
          onChange={event => {
            const next = event.target.value;
            setNickname(next);
            saveDiarySelfNickname(next);
          }}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">ID</span>
        <input
          className="diary-info-input"
          value={identity.handle ?? ""}
          maxLength={40}
          placeholder="不填就显示 @user_id"
          onChange={event => patch({ handle: event.target.value })}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">个性签名</span>
        <textarea
          className="diary-info-textarea"
          value={identity.signature ?? ""}
          maxLength={80}
          rows={2}
          placeholder="个人主页上那句带引号的话"
          onChange={event => patch({ signature: event.target.value })}
        />
      </label>

      <label className="diary-info-field">
        <span className="diary-info-label">所在地</span>
        <input
          className="diary-info-input"
          value={identity.location ?? ""}
          maxLength={40}
          placeholder="想写就写，比如「杭州」"
          onChange={event => patch({ location: event.target.value })}
        />
      </label>

      <p className="diary-info-note">
        昵称只给手记用（日记列表、详情、个人主页），不会改动账号身份的昵称；
        ID、头像、签名、所在地仍跟账号走。分享卡片上的署名在「署名」页签里单独设置。
      </p>
    </div>
  );
}
