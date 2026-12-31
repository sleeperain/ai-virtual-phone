// lib/app-page-entries.ts
// 「跳到某个 App 的某一页」的唯一声明处。
//
// 为什么要有这份表：
//   悬浮球宫格、设置页的「添加功能」、以及以后别的入口，都需要知道
//   「有哪些可跳转的目标、它叫什么、跳到哪」。以前这些东西散在三处：
//   宫格清单写在 orb-menu-store、跳转 switch 写在 orb-menu、还有三套各自为政的
//   sessionStorage 标记 + window 事件（设置 / 主题 / 音乐）。加一个入口要改四五处，
//   而且容易忘。
//
// 现在改成：
//   1. 在这里加一条 APP_PAGE_ENTRIES（kind + label + target）；
//   2. 如果 target.type 是新的一类，在 desktop-shell 的 onNavigate 里加一个 case，
//      目标 App 里用 subscribeAppPage(自己的 type) 认领（挂载时另用 takePendingAppPage）。
//   宫格清单、类型、文案、设置页列表全部自动跟上，不用再去改第二份名单。
//
// 还差一件事：图标。宫格和设置页各有一份按 kind 取图标的 switch
// （components/orb-menu.tsx 的 OrbItemGlyph、components/settings/orb-menu-settings.tsx
// 的 OrbSettingsGlyph），这两处是 lucide 组件、没法塞进纯 .ts 文件。
// 加新入口时记得各加一个分支，不加会落到「提示词」的兜底图标上。
//
// 注意：target 的 type 是「交给谁处理」，不是「哪个 App」——
//   settings / resource / theme / music / chat 各对应一个 App；home / panel 不是 App 跳转
//   （回桌面、开面板），但走同一条分发，调用方就不用关心区别。
//   action 更特别：它不跳也不开面板，由宫格自己就地执行（目前只有「本地导出」）。
//
// chat 是唯一的动态目标：具体跳到哪个会话要到点击那一刻才知道（见 lib/recent-chat.ts），
// 所以它的 target 不带 id。宫格里会给它多渲染一行灰字标出当前指向谁。

/**
 * 浮层面板（不是跳 App）：提示词、快捷操作、小卷助手，以及开关型的「桌面歌词」。
 * 「桌面歌词」在宫格里的语义是开关（点一下显示、再点一下收起），
 * 具体由 components/music/music-float.tsx 领事件后 toggle，
 * 见 lib/orb-menu-store.ts 里 ORB_TOGGLE_DESKTOP_LYRICS_EVENT 的说明。
 * 「小卷助手」是把桌宠小卷叫出来（桌面没装「AI助手」组件时也要能弹，
 * 只现身不展开面板），由 components/mascot/mascot-float.tsx 认领，
 * 见 ORB_OPEN_MASCOT_EVENT。
 */
export type PromptPanelId = "prompt-viewer" | "quick-action" | "mascot" | "desktop-lyrics";

/**
 * 聊天 App 里可以直接落到的子页（都在「主页」tab 下面）：
 *   plugins = 扩展插件（插件安装 / 启停 / 错误日志）
 *   api-log = 后台记录（底层调用大模型日志）
 */
export type ChatSubPage = "plugins" | "api-log";

/** 一个可跳转目标的描述。调用方只认这个结构，不关心底层怎么实现 */
export type AppPageTarget =
    /** 回桌面 */
    | { type: "home" }
    /** 打开提示词 / 快捷操作浮层面板，或召唤小卷助手 */
    | { type: "panel"; panel: PromptPanelId }
    /** 设置 App 的某个子页（page 见 components/phone-settings-app.tsx 的 SubPage） */
    | { type: "settings"; page: string; addPicker?: boolean }
    /** 资源 App 的某个子页（记忆库在 memory 下）。
     * 认领方式与 theme / music 相同：writePendingAppPage + dispatchAppPage 双通道
     * （不能用 desktop-shell 的 resourcesInitialPage —— openApp 会把它重置回 "main"）。 */
    | { type: "resource"; page: "memory" | "vn_assets" }
    /** 主题（外观）App 的某个分页（section 见 components/phone-theme-app.tsx 的 ThemeSection） */
    | { type: "theme"; section: string }
    /** 音乐 App 的某个标签页（tab 见 components/music/music-app.tsx 的 TabId） */
    | { type: "music"; tab: string }
    /**
     * 聊天 App。
     *   - 带 page：直接落到聊天里的某个子页（扩展插件 / 后台记录）；
     *   - 不带 page：「用户最近一次发消息」的那个会话（单聊或群聊）。
     *     这是唯一一个动态目标：具体是谁要到点击那一刻才知道，所以 target 里不带 id，
     *     由 desktop-shell 分发时用 lib/recent-chat.ts 现算。
     */
    | { type: "chat"; page?: ChatSubPage }
    /**
     * 就地执行一个动作（不跳 App，也不开浮层）。
     * 目前只有 local-export：在悬浮球宫格里直接跑一次完整备份，
     * 等同「设置 → 数据管理 → 导出备份」，进度和结果由 lib/local-export-store.ts 管，
     * 宫格那一格自己订阅着画进度环。desktop-shell 的 onNavigate 落到 default 分支即可。
     */
    | { type: "action"; action: "local-export" };

/**
 * 入口的来源分组：「添加功能」面板按它分段列出，同来源的排在一起，
 * 用户在设置里见过的东西就不用去外面找。
 */
export type AppPageGroup = "common" | "settings" | "chat" | "resource" | "music" | "theme";

/** 分组顺序与标题（标题就是面板里那行灰色小字） */
export const APP_PAGE_GROUPS: readonly { id: AppPageGroup; label: string }[] = [
    // 「常用」放最前：这几格是天天要按的，排在第一位才不用往下找
    { id: "common", label: "常用" },
    { id: "settings", label: "设置" },
    { id: "chat", label: "聊天" },
    { id: "resource", label: "资源" },
    { id: "music", label: "音乐" },
    { id: "theme", label: "主题" },
];

/** 宫格里一格 = 一条入口 */
export type AppPageEntry = {
    /** 稳定 id：宫格里的唯一标记，也是存进配置的值 */
    kind: string;
    /** 宫格里显示的文字，同时也是「添加功能」面板里的选项名 */
    label: string;
    /** 功能原本所在的位置：决定它在「添加功能」面板里归到哪一组 */
    group: AppPageGroup;
    target: AppPageTarget;
};

/**
 * 所有可以被悬浮球跳转的入口。
 *
 * 顺序即「添加功能」面板里列出的顺序；宫格默认排布另见 orb-menu-store 的
 * DEFAULT_FUNCTION_KINDS（功能位比格子多，默认只挑常用的九个）。
 *
 * 加新入口的判断标准（别把 App 的每个子页都塞进来）：
 *   - 它不能是这个 App 的默认落点 —— 默认落点用「最近打开」就行，单列一格是重复；
 *   - 得省掉至少一步操作，不让用户开了 App 再自己点；
 *   - 宫格只有 9 格，放之前先想清楚它是常驻还是偶尔。
 */
export const APP_PAGE_ENTRIES = [
    // ── 常用：天天要按的几格（浮层 / 回桌面）──
    { kind: "prompt-viewer", label: "提示词", group: "common", target: { type: "panel", panel: "prompt-viewer" } },
    { kind: "quick-action", label: "快捷操作", group: "common", target: { type: "panel", panel: "quick-action" } },
    // 小卷（桌面 AI 助手）：不依赖桌面上的「AI助手」组件，点了就现身并弹面板。
    // 面板本体在 components/mascot/mascot-float.tsx，由 OrbMenu 就地派事件唤起。
    { kind: "mascot-assistant", label: "小卷助手", group: "common", target: { type: "panel", panel: "mascot" } },
    { kind: "home", label: "主桌面", group: "common", target: { type: "home" } },
    // ── 设置：设置 App 里的各个子页（page 见 phone-settings-app 的 SubPage）──
    { kind: "api-settings", label: "API 设置", group: "settings", target: { type: "settings", page: "api" } },
    { kind: "presets", label: "预设", group: "settings", target: { type: "settings", page: "presets" } },
    { kind: "worldbook", label: "世界书", group: "settings", target: { type: "settings", page: "worldbook" } },
    { kind: "binding", label: "配置绑定", group: "settings", target: { type: "settings", page: "binding" } },
    { kind: "regex", label: "正则规则", group: "settings", target: { type: "settings", page: "regex" } },
    { kind: "identity", label: "用户身份", group: "settings", target: { type: "settings", page: "identity" } },
    { kind: "data-export", label: "数据管理", group: "settings", target: { type: "settings", page: "data" } },
    // 「本地导出」不是跳转：点一下就在原地跑一次完整备份（等同数据管理页的「导出备份」），
    // 进度环和「导出成功」都画在宫格这一格上，见 lib/local-export-store.ts。
    { kind: "local-export", label: "本地导出", group: "settings", target: { type: "action", action: "local-export" } },
    { kind: "cloud-services", label: "云服务", group: "settings", target: { type: "settings", page: "cloud" } },
    { kind: "toolbox", label: "工具箱", group: "settings", target: { type: "settings", page: "toolbox" } },
    { kind: "orb-settings", label: "悬浮球设置", group: "settings", target: { type: "settings", page: "orbMenu" } },
    // ── 聊天：聊天 App 里的子页，以及「最近交流」这个动态会话目标 ──
    // 扩展插件 / 后台记录 落在「聊天 → 主页」下的两个子页，见 ChatSubPage。
    { kind: "chat-plugins", label: "扩展插件", group: "chat", target: { type: "chat", page: "plugins" } },
    { kind: "chat-api-log", label: "后台记录", group: "chat", target: { type: "chat", page: "api-log" } },
    // 动态目标：点的时候才知道是谁，宫格里会在这行下面用灰字标出具体名称。
    // 默认不放进宫格（默认排布见 orb-menu-store 的 DEFAULT_FUNCTION_KINDS），
    // 需要的人在「添加功能」里自己勾。
    { kind: "recent-chat", label: "最近交流", group: "chat", target: { type: "chat" } },
    // ── 资源：资源 App 里的子页 ──
    { kind: "memory", label: "记忆库", group: "resource", target: { type: "resource", page: "memory" } },
    // ── 音乐：音乐 App 的标签页，以及「桌面歌词」这个开关 ──
    { kind: "music-search", label: "搜索音乐", group: "music", target: { type: "music", tab: "search" } },
    // 开关型入口：点一下显示桌面歌词、再点一下收起。
    // 没有在放歌时点了不会有可见变化（歌词浮窗本身要跟着曲目才出现）。
    { kind: "desktop-lyrics", label: "桌面歌词", group: "music", target: { type: "panel", panel: "desktop-lyrics" } },
    // ── 主题：外观（主题）App 的分页 ──
    { kind: "theme-css", label: "全局 CSS", group: "theme", target: { type: "theme", section: "css" } },
] as const satisfies readonly AppPageEntry[];

/** 所有入口的 kind 联合类型（宫格配置里的 kind 就是这些之一） */
export type AppPageEntryKind = typeof APP_PAGE_ENTRIES[number]["kind"];

/** 按 kind 取入口定义 */
export function getAppPageEntry(kind: string): AppPageEntry | undefined {
    return APP_PAGE_ENTRIES.find(entry => entry.kind === kind) as AppPageEntry | undefined;
}

/** 按 kind 取显示文字，取不到就原样返回 kind */
export function appPageEntryLabel(kind: string): string {
    return getAppPageEntry(kind)?.label ?? kind;
}

/**
 * 取某一组入口：分组内顺序 = 入口表里的声明顺序。
 * 「添加功能」面板按 APP_PAGE_GROUPS 的顺序逐段渲染，段内再用这个取。
 */
export function appPageEntriesByGroup(group: AppPageGroup): AppPageEntry[] {
    return APP_PAGE_ENTRIES.filter(entry => entry.group === group) as AppPageEntry[];
}

// ── 跨组件交接：待落地标记 + 事件 ──
//
// 跳"某个 App 的某一页"时，App 可能还没挂载（这时候要给它留一份标记，挂载时读），
// 也可能已经开着（这时候直接派事件让它当场翻页）。两条通道都要，缺一条就会出现
// 「第一次点有效、再点没反应」。

/** sessionStorage 里放一份「待落地的目标」，App 挂载时读一次并清掉 */
export const APP_PAGE_PENDING_KEY = "app-page-pending-target";
/** 已经开着的 App 认领这个事件，自己翻页 */
export const APP_PAGE_NAVIGATE_EVENT = "app-page-navigate";

function safeSession(): Storage | null {
    if (typeof window === "undefined") return null;
    try {
        return window.sessionStorage;
    } catch {
        // 隐私模式下可能不可用
        return null;
    }
}

/** 落一份待落地标记（App 还没挂载时用） */
export function writePendingAppPage(target: AppPageTarget): void {
    try {
        safeSession()?.setItem(APP_PAGE_PENDING_KEY, JSON.stringify(target));
    } catch {
        // 写不进去也不致命：事件那条路仍然有效
    }
}

/**
 * 读并清掉待落地标记。
 * 只认 type 对得上的目标——比如音乐 App 读到的是 theme 的目标就不该抢，
 * 留给主题 App，并把它写回去。
 */
export function takePendingAppPage<T extends AppPageTarget["type"]>(
    type: T,
): Extract<AppPageTarget, { type: T }> | null {
    const store = safeSession();
    if (!store) return null;
    try {
        const raw = store.getItem(APP_PAGE_PENDING_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<AppPageTarget> | null;
        if (!parsed || parsed.type !== type) return null;
        store.removeItem(APP_PAGE_PENDING_KEY);
        return parsed as Extract<AppPageTarget, { type: T }>;
    } catch {
        return null;
    }
}

/** 通知已经挂载的 App 翻页 */
export function dispatchAppPage(target: AppPageTarget): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(APP_PAGE_NAVIGATE_EVENT, { detail: { target } }));
}

/**
 * 订阅「跳到我的某一页」。
 * 传自己的 type，只有对得上的目标才会回调——每个 App 各订各的，互不打扰。
 */
export function subscribeAppPage<T extends AppPageTarget["type"]>(
    type: T,
    handler: (target: Extract<AppPageTarget, { type: T }>) => void,
): () => void {
    if (typeof window === "undefined") return () => {};
    const listener = (event: Event) => {
        const target = (event as CustomEvent).detail?.target as AppPageTarget | undefined;
        if (!target || target.type !== type) return;
        handler(target as Extract<AppPageTarget, { type: T }>);
    };
    window.addEventListener(APP_PAGE_NAVIGATE_EVENT, listener);
    return () => window.removeEventListener(APP_PAGE_NAVIGATE_EVENT, listener);
}
