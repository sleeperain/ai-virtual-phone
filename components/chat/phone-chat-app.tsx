"use client";

import { memo, useState, useEffect, useRef } from "react";
import { ChatMessageList } from "./chat-message-list";
import { ChatContactsList } from "./chat-contacts-list";
import { MomentsFeed } from "./moments-feed";
import { ChatRoom } from "./chat-room";
import { MascotChatRoom } from "./mascot-chat-room";
import { UserProfilePanel } from "./user-profile-panel";
import { MessageCircle, Users, Aperture, UserRound } from "lucide-react";
import { ChatSession, loadChatSessions, pushChatMessage, hydrateChatStorage } from "@/lib/chat-storage";
import { notifyMascotPageContext } from "@/lib/mascot-events";
import { loadCharacters } from "@/lib/character-storage";
import { SessionCustomCSS } from "@/components/ui/session-custom-css";
import { nightSlotKeys } from "@/lib/night-mode";
import { kvGet } from "@/lib/kv-db";
import { formatXiaohongshuShareForPrompt, type ChatSharePayload } from "@/lib/chat-share";
import { CHAT_OPEN_SESSION_EVENT, CHAT_OPEN_ADD_CONTACT_EVENT } from "@/lib/chat-notification-events";
import { subscribeShellOpenSession } from "@/lib/shell-bridge";
import { CHAT_SESSIONS_MERGED_EVENT, type ChatSessionsMergedDetail } from "@/lib/chat-session-merge";
import { getMascotSettingsSnapshot } from "@/lib/mascot-settings";
import { registerBackLayer } from "@/lib/back-navigation";

type TabKey = "messages" | "contacts" | "feeds" | "me";

/**
 * 从悬浮球等外部入口直接落到「主页」下的某个子页。
 * 由 desktop-shell 通过 props 传进来（ChatSubPage，见 lib/app-page-entries.ts），
 * 落到「主页」tab 后由 UserProfilePanel 自己认领并打开对应子页。
 */
export type ChatSubPageTarget = "plugins" | "api-log";

export type PhoneChatAppProps = {
    onClose: () => void;
    initialSessionId?: string | null;
    onSessionChange?: (session: ChatSession | null) => void;
    sharePayload?: ChatSharePayload | null;
    onShareDone?: () => void;
    /**
     * 进来就落在「主页」下的某个子页（扩展插件 / 后台记录）。
     * 挂在 props 上而不是走事件：聊天 App 是懒挂载的，第一次点宫格那一刻才创建，
     * 事件那条路会赶在组件存在的同一帧派发，容易错过；props 一定读得到。
     */
    initialSubPage?: ChatSubPageTarget | null;
    /** 子页被消费掉（比如用户点了返回）后通知外层清掉，避免下次进来又自动打开 */
    onSubPageConsumed?: () => void;
};

export const PhoneChatApp = memo(function PhoneChatApp({ onClose, initialSessionId, onSessionChange, sharePayload, onShareDone, initialSubPage, onSubPageConsumed }: PhoneChatAppProps) {
    const [activeTab, setActiveTab] = useState<TabKey>("messages");
    const [activeSession, setActiveSession] = useState<ChatSession | null>(null);
    const [activeMascot, setActiveMascot] = useState(false);
    // Chat app-level custom CSS (affects all chat pages, lower priority than per-session CSS)
    const [chatAppCSS, setChatAppCSS] = useState(() =>
        typeof window !== "undefined" ? kvGet("chat-app-custom-css") || "" : ""
    );
    // Cache all visited sessions so their ChatRoom stays mounted (hidden)
    const [visitedSessions, setVisitedSessions] = useState<Map<string, ChatSession>>(new Map());
    const [dbReady, setDbReady] = useState(false);
    const [hideTabBar, setHideTabBar] = useState(false);

    // Hydrate IndexedDB → in-memory caches on mount
    useEffect(() => {
        hydrateChatStorage().then(() => {
            setDbReady(true);
            // Resolve initial session after hydration
            if (initialSessionId) {
                const s = loadChatSessions().find(s => s.id === initialSessionId);
                if (s) setActiveSession(s);
            }
        });
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // 安卓壳：点「角色消息」通知进来时，直接落到那个聊天室（对标微信/QQ 的通知跳转）。
    //
    // 两条路都要走，因为冷启动和热启动的时序完全不同：
    //   - 冷启动：App 被通知拉起，原生在页面「就绪之前」就写好了 window.__shellOpenSessionId
    //     并派发了事件——那时本组件还没挂载，事件必然丢失，只能靠挂载时主动取全局变量；
    //   - 热启动：页面一直活着，事件能正常收到。
    // dbReady 之前不读：那时 loadChatSessions() 还是空的（详见上面的水合顺序）。
    // 待打开会话由 desktop-shell 消费（它负责先打开聊天 App 并把 id 经
    // chatInitSessionId 传进来，见那边的 subscribeShellOpenSession）。这里只订阅
    // 运行中到达的事件，覆盖「聊天 App 已经开着、用户又在通知栏点了一条」的情况。
    // 不要在这里再调 consumePendingOpenSession：两处抢同一个全局变量，
    // 谁先跑到谁清掉，另一个就永远拿不到。
    useEffect(() => {
        if (!dbReady) return;
        const openSession = (sessionId: string) => {
            const session = loadChatSessions().find(s => s.id === sessionId);
            if (!session) return;
            setActiveMascot(false);
            setActiveSession(session);
            setActiveTab("messages");
        };
        return subscribeShellOpenSession(openSession);
    }, [dbReady]);

    // React to external session navigation (e.g., incoming call acceptance)
    // Only fires when initialSessionId CHANGES after mount (mount case handled by hydration above)
    const prevInitSessionId = useRef(initialSessionId);
    useEffect(() => {
        if (initialSessionId === prevInitSessionId.current) return;
        prevInitSessionId.current = initialSessionId;
        if (!dbReady) return;
        if (!initialSessionId) {
            setActiveSession(null);
            return;
        }
        const s = loadChatSessions().find(s => s.id === initialSessionId);
        if (s) setActiveSession(s);
    }, [initialSessionId, dbReady]);

    // When sharePayload is set, switch to contacts tab (and close any open chat room)
    useEffect(() => {
        if (sharePayload) {
            setActiveSession(null);
            setActiveMascot(false);
            setActiveTab("contacts");
        }
    }, [sharePayload]);

    // 外部要求落到「主页」下的某个子页（扩展插件 / 后台记录）：
    // 先切到「主页」tab，具体开哪个子页交给 UserProfilePanel 的 initialOpen 认领。
    // 这里不清会话：用户可能正停在某个聊天室里，切完 tab 后聊天室仍保持挂载（只是不可见），
    // 返回时不会被踢回列表。
    useEffect(() => {
        if (!initialSubPage) return;
        setActiveMascot(false);
        setActiveTab("me");
    }, [initialSubPage]);

    useEffect(() => {
        const handler = (e: Event) => {
            const sessionId = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
            if (!sessionId) return;
            const session = loadChatSessions().find(s => s.id === sessionId);
            if (!session) return;
            setActiveMascot(false);
            setActiveSession(session);
            setActiveTab("messages");
        };
        window.addEventListener(CHAT_OPEN_SESSION_EVENT, handler);
        return () => window.removeEventListener(CHAT_OPEN_SESSION_EVENT, handler);
    }, []);

    // 重复会话被合并：被删会话的聊天室缓存一并卸载
    useEffect(() => {
        const handler = (e: Event) => {
            const removed = (e as CustomEvent<ChatSessionsMergedDetail>).detail?.removedSessionIds;
            if (!removed?.length) return;
            const removedSet = new Set(removed);
            setVisitedSessions(prev => {
                if (![...prev.keys()].some(id => removedSet.has(id))) return prev;
                const next = new Map(prev);
                removedSet.forEach(id => next.delete(id));
                return next;
            });
            setActiveSession(prev => (prev && removedSet.has(prev.id) ? null : prev));
        };
        window.addEventListener(CHAT_SESSIONS_MERGED_EVENT, handler);
        return () => window.removeEventListener(CHAT_SESSIONS_MERGED_EVENT, handler);
    }, []);

    // 名片点击「加好友」：关会话、切联系人 tab，待添加角色经 prop 交给列表打开添加页
    const [pendingAddContactId, setPendingAddContactId] = useState<string | null>(null);
    // 名片来源的原聊天室：添加页按返回时回到这里
    const addContactReturnSessionRef = useRef<string | null>(null);
    const activeSessionIdRef = useRef<string | null>(null);
    activeSessionIdRef.current = activeSession?.id ?? null;
    useEffect(() => {
        const handler = (e: Event) => {
            const characterId = (e as CustomEvent<{ characterId?: string }>).detail?.characterId;
            if (!characterId) return;
            addContactReturnSessionRef.current = activeSessionIdRef.current;
            setActiveSession(null);
            setActiveMascot(false);
            setActiveTab("contacts");
            setPendingAddContactId(characterId);
        };
        window.addEventListener(CHAT_OPEN_ADD_CONTACT_EVENT, handler);
        return () => window.removeEventListener(CHAT_OPEN_ADD_CONTACT_EVENT, handler);
    }, []);

    // Notify parent of session changes + cache visited session + push mascot context
    useEffect(() => {
        onSessionChange?.(activeSession);
        if (activeSession) {
            setActiveMascot(false);
            setVisitedSessions(prev => {
                if (prev.has(activeSession.id)) return prev;
                const next = new Map(prev);
                next.set(activeSession.id, activeSession);
                return next;
            });
            // Push session info to mascot context so 小卷 can access sessionId
            const chars = loadCharacters();
            const char = chars.find(c => c.id === activeSession.contactId);
            notifyMascotPageContext({
                page: "chat",
                mode: "chatting",
                label: `聊天 · ${(activeSession as Record<string, unknown>).alias as string || char?.name || "对话"}`,
                fields: { sessionId: activeSession.id, contactId: activeSession.contactId },
            });
        }
    }, [activeSession]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!activeMascot) return;
        onSessionChange?.(null);
        notifyMascotPageContext({
            page: "chat",
            mode: "chatting",
            label: `聊天 · ${getMascotSettingsSnapshot().nickname || "AI助手"}`,
            fields: { sessionId: "mascot", contactId: "mascot" },
        });
    }, [activeMascot]); // eslint-disable-line react-hooks/exhaustive-deps

    const handleSelectContact = (sess: ChatSession | null) => {
        if (sharePayload && sess) {
            if (sharePayload.type === "music") {
                pushChatMessage({
                    sessionId: sess.id,
                    role: "user",
                    content: "",
                    mediaType: "music_share",
                    mediaData: {
                        musicTitle: sharePayload.title,
                        musicArtist: sharePayload.artist,
                        label: `${sharePayload.title} - ${sharePayload.artist}`,
                        // 分享时顺手把封面存进消息，之后卡片不再依赖音乐 App 的当前状态
                        ...(sharePayload.coverUrl ? { musicCoverUrl: sharePayload.coverUrl } : {}),
                    },
                });

            } else {
                const content = formatXiaohongshuShareForPrompt({
                    author: sharePayload.authorName,
                    title: sharePayload.title,
                    body: sharePayload.body,
                    description: sharePayload.description,
                });
                pushChatMessage({
                    sessionId: sess.id,
                    role: "user",
                    content,
                    mediaType: "xiaohongshu_note_share",
                    mediaData: {
                        xiaohongshuAuthor: sharePayload.authorName,
                        xiaohongshuTitle: sharePayload.title,
                        xiaohongshuBody: sharePayload.body,
                        xiaohongshuDescription: sharePayload.description,
                        xiaohongshuNoteType: sharePayload.noteType,
                        xiaohongshuTags: sharePayload.tags,
                        xiaohongshuImageAssetId: sharePayload.imageAssetId,
                        xiaohongshuCoverIcon: sharePayload.coverIcon,
                        xiaohongshuTone: sharePayload.tone,
                    },
                });
            }
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: sess.id } }));
            onShareDone?.();
        }
        setActiveMascot(false);
        setActiveSession(sess);
        setActiveTab("messages");
    };

    const handleSelectMascot = () => {
        setActiveSession(null);
        setActiveMascot(true);
        setActiveTab("messages");
    };

    // Listen for CSS updates from settings panel
    useEffect(() => {
        const onCSSUpdate = () => setChatAppCSS(kvGet("chat-app-custom-css") || "");
        window.addEventListener("chat-app-css-updated", onCSSUpdate);
        return () => window.removeEventListener("chat-app-css-updated", onCSSUpdate);
    }, []);

    // Listen for tab bar hide/show from sub-pages (e.g. CSS editor)
    useEffect(() => {
        const onHide = (e: Event) => setHideTabBar((e as CustomEvent).detail);
        window.addEventListener("chat-hide-tabbar", onHide);
        return () => window.removeEventListener("chat-hide-tabbar", onHide);
    }, []);

    // ── 返回手势的层级（先注册的在栈底）──
    // 说明：全局默认是「一刀切」——不管在第几层，滑动都直接回桌面，此时下面这两层
    // 会被桌面层抢先，不生效；只有把 window.__aiVirtualPhoneBackNavStepwise 设成
    // true 切到逐级模式时，才会按这里注册的顺序逐层退。
    // 1) 不在会话里但停在别的 tab 上：回「消息」列表
    const inRoom = Boolean(activeSession || activeMascot);
    useEffect(() => {
        // 房间层和 tab 层互斥，避免两层叠在一起导致滑一次退两层
        if (inRoom) return;
        if (activeTab === "messages") return;
        return registerBackLayer(() => setActiveTab("messages"));
    }, [inRoom, activeTab]);

    // 2) 打开的会话房间：退它回会话列表（仅逐级模式；一刀切模式下由桌面直接关掉微信）
    useEffect(() => {
        if (!inRoom) return;
        return registerBackLayer(() => {
            setActiveSession(null);
            setActiveMascot(false);
        });
        // activeSession 对象每次加载都可能是新引用，按 id 判断即可
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inRoom, activeSession?.id, activeMascot]);

    // Wait for IndexedDB hydration before rendering
    if (!dbReady) return null;

    return (
        <div
            className="chat-app absolute inset-0 flex flex-col overflow-hidden z-10"
            {...(activeSession || activeMascot ? { "data-room-active": "" } : {})}
            {...(hideTabBar ? { "data-tabbar-hidden": "" } : {})}
        >
            {/* Chat app-level custom CSS (lower priority than per-session CSS) */}
            <SessionCustomCSS css={chatAppCSS || ""} scope=".chat-app" nightKey={nightSlotKeys.chatApp} />
            {/* The Main Content Area */}
            <div className="chat-main-content relative flex-1 flex flex-col overflow-hidden" {...(activeSession || activeMascot ? { "data-covered-by-room": "" } : {})}>
                {activeTab === "messages" && <ChatMessageList onCloseApp={onClose} activeSession={activeSession} onSelectSession={(session) => { setActiveMascot(false); setActiveSession(session); }} onSelectMascot={handleSelectMascot} />}
                {activeTab === "contacts" && (
                    <ChatContactsList
                        onCloseApp={onClose}
                        onSelectSession={handleSelectContact}
                        onSelectMascot={handleSelectMascot}
                        pendingAddContactId={pendingAddContactId}
                        onPendingAddContactConsumed={() => setPendingAddContactId(null)}
                        onPendingAddContactBack={() => {
                            const sessionId = addContactReturnSessionRef.current;
                            addContactReturnSessionRef.current = null;
                            if (!sessionId) return;
                            const session = loadChatSessions().find(s => s.id === sessionId);
                            if (!session) return;
                            setActiveSession(session);
                            setActiveTab("messages");
                        }}
                    />
                )}
                {activeTab === "feeds" && <MomentsFeed onCloseApp={onClose} />}
                {activeTab === "me" && (
                    <UserProfilePanel
                        onClose={() => setActiveTab("messages")}
                        initialOpen={initialSubPage ?? null}
                        onInitialOpenConsumed={onSubPageConsumed}
                    />
                )}
            </div>

            {/* Bottom Navigation Bar — hide when inside a chat room */}
            <nav className="chat-tab-bar chat-bottom-glass-bar" data-ui="nav" style={{ display: activeSession || activeMascot || hideTabBar ? "none" : undefined }}>
                <button
                    className={`chat-tab ${activeTab === "messages" ? "chat-tab-active" : ""}`}
                    onClick={() => setActiveTab("messages")}
                >
                    <MessageCircleIcon active={activeTab === "messages"} />
                    <span style={{ fontSize: "calc(10px*var(--app-text-scale,1))", color: activeTab === "messages" ? undefined : "var(--c-text)" }}>消息</span>
                </button>
                <button
                    className={`chat-tab ${activeTab === "contacts" ? "chat-tab-active" : ""}`}
                    onClick={() => setActiveTab("contacts")}
                >
                    <UsersIcon active={activeTab === "contacts"} />
                    <span style={{ fontSize: "calc(10px*var(--app-text-scale,1))", color: activeTab === "contacts" ? undefined : "var(--c-text)" }}>联系人</span>
                </button>
                <button
                    className={`chat-tab ${activeTab === "feeds" ? "chat-tab-active" : ""}`}
                    onClick={() => setActiveTab("feeds")}
                >
                    <CompassIcon active={activeTab === "feeds"} />
                    <span style={{ fontSize: "calc(10px*var(--app-text-scale,1))", color: activeTab === "feeds" ? undefined : "var(--c-text)" }}>动态</span>
                </button>
                <button
                    className={`chat-tab ${activeTab === "me" ? "chat-tab-active" : ""}`}
                    onClick={() => setActiveTab("me")}
                >
                    <MeIcon active={activeTab === "me"} />
                    <span style={{ fontSize: "calc(10px*var(--app-text-scale,1))", color: activeTab === "me" ? undefined : "var(--c-text)" }}>主页</span>
                </button>
            </nav>

            {/* Chat Rooms — all visited sessions stay mounted, only active one is visible */}
            {[...visitedSessions.values()].map(sess => (
                <div key={sess.id} style={{ display: activeSession?.id === sess.id ? undefined : 'none' }} className="chat-room-layer absolute inset-0">
                    <ChatRoom
                        session={sess}
                        onBack={() => setActiveSession(null)}
                        onDeleted={() => {
                            // 会话已删除：把缓存的聊天室一并卸载，避免僵尸挂载
                            setVisitedSessions(prev => {
                                const next = new Map(prev);
                                next.delete(sess.id);
                                return next;
                            });
                            setActiveSession(null);
                        }}
                    />
                </div>
            ))}
            {activeMascot && (
                <div className="chat-room-layer absolute inset-0">
                    <MascotChatRoom
                        onBack={() => setActiveMascot(false)}
                        onDeleted={() => setActiveMascot(false)}
                    />
                </div>
            )}
        </div>
    );
});

// Refined Icons
function MessageCircleIcon({ active }: { active: boolean }) {
    return <MessageCircle fill="none" stroke="currentColor" strokeWidth={active ? 1.8 : 1.7} size={20} style={{ transform: active ? "scale(1.1)" : "scale(1)", transition: "all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1)" }} />;
}

function UsersIcon({ active }: { active: boolean }) {
    return <Users fill="none" stroke="currentColor" strokeWidth={active ? 1.8 : 1.7} size={20} style={{ transform: active ? "scale(1.1)" : "scale(1)", transition: "all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1)" }} />;
}

function CompassIcon({ active }: { active: boolean }) {
    return <Aperture fill="none" stroke="currentColor" strokeWidth={active ? 1.8 : 1.7} size={20} style={{ transform: active ? "scale(1.1) rotate(25deg)" : "scale(1) rotate(0deg)", transition: "all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1)" }} />;
}

function MeIcon({ active }: { active: boolean }) {
    return <UserRound fill="none" stroke="currentColor" strokeWidth={active ? 1.8 : 1.7} size={20} style={{ transform: active ? "scale(1.1)" : "scale(1)", transition: "all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1)" }} />;
}
