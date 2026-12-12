import { canUseShellNotification, showShellNotification } from "./shell-bridge";
import { loadChatAppSettings } from "./chat-storage";

export const CHAT_MESSAGE_NOTICE_EVENT = "ai-chat-message-notice";
export const CHAT_OPEN_SESSION_EVENT = "ai-chat-open-session";

export type ChatMessageNoticeDetail = {
  sessionId: string;
  body: string;
  senderName?: string;
  avatar?: string | null;
  isGroup?: boolean;
};

export function dispatchChatMessageNotice(detail: ChatMessageNoticeDetail): void {
  if (typeof window === "undefined") return;
  const body = detail.body.trim();
  if (!detail.sessionId || !body) return;
  window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_NOTICE_EVENT, {
    detail: { ...detail, body },
  }));

  // 安卓壳：WebView 里没有 Notification（构造直接抛错）也没有可用的 SW 推送，
  // 页面内的通知派发在壳里是死的。这里直接把同一条内容交给原生去弹系统通知
  // ——不经过 Supabase、不依赖长连接，只要页面还活着就能提醒。
  //
  // 只在页面不可见时弹：用户正停在聊天室里看着消息进来，再弹一条系统通知是骚扰。
  // desktop-shell 的监听走的是同一个判断，两边不会各弹一次（那边在 WebView 里弹不出来）。
  if (!canUseShellNotification()) return;
  if (typeof document !== "undefined" && document.visibilityState !== "hidden") return;
  try {
    if (loadChatAppSettings().browserNotificationsEnabled !== true) return;
  } catch {
    // 读不到设置就按「没开」处理：宁可少弹一条，也不要绕过用户的开关
    return;
  }
  showShellNotification(
    detail.senderName?.trim() || "小手机",
    body,
    detail.sessionId,
  );
}

// 打开联系人 tab 的「添加朋友」页并预载指定角色资料（名片点击添加）
export const CHAT_OPEN_ADD_CONTACT_EVENT = "ai-chat-open-add-contact";

export function dispatchOpenAddContact(characterId: string): void {
  if (typeof window === "undefined" || !characterId) return;
  window.dispatchEvent(new CustomEvent(CHAT_OPEN_ADD_CONTACT_EVENT, { detail: { characterId } }));
}
