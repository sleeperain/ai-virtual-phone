"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, UserRound } from "lucide-react";

import type { UserIdentity } from "@/components/settings/user-identity";
import { loadUserIdentities, resolveActiveUserIdentityId } from "@/lib/settings-storage";
import { PERSONA_SWITCHED_EVENT, switchActiveIdentity } from "@/lib/persona-scope";

/** 第二行那串「@ID」：没填 ID 时和主页一样退回 @user_id */
function displayHandle(identity: UserIdentity): string {
  const handle = (identity.handle ?? "").trim().replace(/^@+/, "");
  return `@${handle || "user_id"}`;
}

/**
 * 「切换账号」页：头像菜单里「登出」进来的一整页。
 * 顶部栏左侧是返回箭头（退出本页）、居中是标题「切换账号」；
 * 下面一张带浅色边框的小圆角白卡，平铺全部用户身份——一条身份 = 一个账号。
 */
export function DiaryAccountSwitchPage({ onBack, onSwitched }: {
  onBack: () => void;
  /** 登录（切换）完成后去哪：外层决定，默认退出本页。手记这边固定回日记页 */
  onSwitched?: (identity: UserIdentity) => void;
}) {
  const [identities, setIdentities] = useState<UserIdentity[]>(() => loadUserIdentities());
  const [activeId, setActiveId] = useState<string>(() => resolveActiveUserIdentityId());

  // 别处改过身份（新增 / 改名 / 删除）后回到本页要对得上
  useEffect(() => {
    const sync = () => {
      setIdentities(loadUserIdentities());
      setActiveId(resolveActiveUserIdentityId());
    };
    sync();
    window.addEventListener("settings-identities-updated", sync);
    window.addEventListener(PERSONA_SWITCHED_EVENT, sync);
    return () => {
      window.removeEventListener("settings-identities-updated", sync);
      window.removeEventListener(PERSONA_SWITCHED_EVENT, sync);
    };
  }, []);

  /** 点「登录」：切到这条身份（本来就是当前账号就不用切），然后回日记页 */
  const handleLogin = useCallback((identity: UserIdentity) => {
    if (identity.id !== activeId) {
      if (!switchActiveIdentity(identity.id)) return;
      setActiveId(identity.id);
      // 切换只写了「当前账号」这一个键，广播一次让顶部栏头像、列表跟着刷新
      window.dispatchEvent(new CustomEvent("settings-identities-updated"));
    }
    // 切换后统一回日记页；没人接这个回调（理论上不会）就退回原页
    if (onSwitched) onSwitched(identity);
    else onBack();
  }, [activeId, onBack, onSwitched]);

  return (
    <section className="diary-app diary-entry-app diary-account-switch-page">
      <header className="diary-app-header diary-entry-header diary-account-switch-header">
        <button type="button" className="diary-icon-btn" onClick={onBack} aria-label="返回">
          <ChevronLeft size={20} />
        </button>
        <div>
          <h1>切换账号</h1>
        </div>
        <span className="diary-header-spacer" />
      </header>

      <div className="diary-account-switch-scroll">
        {identities.length > 0 ? (
          <div className="diary-account-list">
            {identities.map(identity => (
              <div key={identity.id} className="diary-account-row">
                <span className="diary-account-avatar">
                  {identity.avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={identity.avatarUrl} alt="" referrerPolicy="no-referrer" />
                  ) : (
                    <UserRound size={22} strokeWidth={1.6} aria-hidden="true" />
                  )}
                </span>
                <span className="diary-account-info">
                  <strong className="diary-account-name">{identity.name || "未命名账号"}</strong>
                  <span className="diary-account-id">{displayHandle(identity)}</span>
                </span>
                <button
                  type="button"
                  className="diary-hub-send-btn diary-account-login-btn"
                  onClick={() => handleLogin(identity)}
                >
                  登录
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
