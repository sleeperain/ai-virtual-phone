"use client";

// 剧情 App 的系统指令：输入栏左边「指令」按钮切成指令模式，发出去的是一条 system 消息（不算用户说的话）。
// 快捷指令和按钮显不显示都在侧栏里管，所有角色共用一套。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const QUICK_COMMANDS_KEY = "ai_phone_story_quick_commands_v1";
const BUTTON_HIDDEN_KEY = "ai_phone_story_command_button_hidden_v1";
registerKvMigration(QUICK_COMMANDS_KEY);
registerKvMigration(BUTTON_HIDDEN_KEY);

const MAX_COMMANDS = 40;
const MAX_COMMAND_LENGTH = 1000;

export function loadStoryQuickCommands(): string[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(QUICK_COMMANDS_KEY) || "[]") as unknown;
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "").slice(0, MAX_COMMANDS)
            : [];
    } catch {
        return [];
    }
}

export function saveStoryQuickCommands(commands: string[]): string[] {
    const seen = new Set<string>();
    const next = commands
        .map((item) => item.trim().slice(0, MAX_COMMAND_LENGTH))
        .filter((item) => item && !seen.has(item) && seen.add(item))
        .slice(0, MAX_COMMANDS);
    kvSet(QUICK_COMMANDS_KEY, JSON.stringify(next));
    return next;
}

/** 点快捷指令：接在已经写的后面（另起一行），不替换；可以把几条组合起来发 */
export function appendStoryCommand(current: string, command: string): string {
    const head = current.trimEnd();
    return head ? `${head}\n${command}` : command;
}

/** 输入栏的「指令」按钮显不显示（默认显示） */
export function loadStoryCommandButtonVisible(): boolean {
    if (typeof window === "undefined") return true;
    return kvGet(BUTTON_HIDDEN_KEY) !== "1";
}

export function saveStoryCommandButtonVisible(visible: boolean): void {
    kvSet(BUTTON_HIDDEN_KEY, visible ? "0" : "1");
}

// ── 续写提示词：回复写到一半断了，长按「续写」时接在上下文最后发 ──
// 现在用的那段单独存；另外可以存几档、随时切换（同名覆盖）

const CONTINUE_PROMPT_KEY = "ai_phone_story_continue_prompt_v1";
const CONTINUE_PROMPT_PRESETS_KEY = "ai_phone_story_continue_prompt_presets_v1";
registerKvMigration(CONTINUE_PROMPT_KEY);
registerKvMigration(CONTINUE_PROMPT_PRESETS_KEY);

const MAX_CONTINUE_PRESETS = 40;
const MAX_CONTINUE_PROMPT_LENGTH = 4000;

export const DEFAULT_STORY_CONTINUE_PROMPT =
    "上一条回复写到一半断了。请从断开的地方直接接着往下写：不要重复已经写过的内容，不要从头写，也不要加任何说明；断在句子中间就从那个字接着写。写完按原来的格式收尾，没闭合的标签记得闭合。";

export type StoryContinuePromptPreset = {
    id: string;
    name: string;
    text: string;
    createdAt: string;
};

/** 没改过就是默认那段；清空了发的时候也用默认的 */
export function loadStoryContinuePrompt(): string {
    if (typeof window === "undefined") return DEFAULT_STORY_CONTINUE_PROMPT;
    const stored = kvGet(CONTINUE_PROMPT_KEY);
    return stored === null ? DEFAULT_STORY_CONTINUE_PROMPT : stored;
}

export function saveStoryContinuePrompt(text: string): void {
    kvSet(CONTINUE_PROMPT_KEY, text.slice(0, MAX_CONTINUE_PROMPT_LENGTH));
}

export function loadStoryContinuePromptPresets(): StoryContinuePromptPreset[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(CONTINUE_PROMPT_PRESETS_KEY) || "[]") as unknown;
        return Array.isArray(parsed)
            ? parsed.filter((item): item is StoryContinuePromptPreset =>
                Boolean(item) && typeof item.id === "string" && typeof item.name === "string" && typeof item.text === "string")
            : [];
    } catch {
        return [];
    }
}

/** 同名的直接覆盖——再存一次通常是想更新那一档 */
export function saveStoryContinuePromptPreset(name: string, text: string): StoryContinuePromptPreset {
    const trimmed = name.trim().slice(0, 30) || "未命名";
    const all = loadStoryContinuePromptPresets();
    const existing = all.find((preset) => preset.name === trimmed);
    const preset: StoryContinuePromptPreset = {
        id: existing?.id ?? `scp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: trimmed,
        text: text.slice(0, MAX_CONTINUE_PROMPT_LENGTH),
        createdAt: new Date().toISOString(),
    };
    const rest = all.filter((item) => item.id !== preset.id).slice(-(MAX_CONTINUE_PRESETS - 1));
    kvSet(CONTINUE_PROMPT_PRESETS_KEY, JSON.stringify([...rest, preset]));
    return preset;
}

export function deleteStoryContinuePromptPreset(id: string): void {
    const all = loadStoryContinuePromptPresets();
    const next = all.filter((preset) => preset.id !== id);
    if (next.length !== all.length) kvSet(CONTINUE_PROMPT_PRESETS_KEY, JSON.stringify(next));
}

// ── 幕后：和模型本体讨论角色设定与剧情，不扮演角色 ──
// 每个窗口各有自己的开关（存在会话记录里）；这一段指令是共用的，侧栏里可以改

const BEHIND_PROMPT_KEY = "ai_phone_story_behind_prompt_v1";
registerKvMigration(BEHIND_PROMPT_KEY);

const MAX_BEHIND_PROMPT_LENGTH = 4000;

/** 幕后回复的「后续剧情修改意见」约定：有意见才用这个标签包在回复末尾，方便摘出来注入正文提示词 */
export const STORY_SUGGESTION_TAG_OPEN = "<剧情修改>";
export const STORY_SUGGESTION_TAG_CLOSE = "</剧情修改>";
export const STORY_SUGGESTION_INSTRUCTION =
    `如果你对后续剧情有具体建议（下一步怎么走、要改哪些设定、要注意什么衔接），` +
    `请把这一段单独写在回复的最后面，用 ${STORY_SUGGESTION_TAG_OPEN} 和 ${STORY_SUGGESTION_TAG_CLOSE} 包起来，` +
    `写成可以直接贴进正文提示词的祈使句（例如：下一段让角色 A 先发现信不见了）。` +
    `没有建议就不要写这一段，也不要在别处提到这两个标签。`;

export const DEFAULT_STORY_BEHIND_PROMPT =
    "【当前是「幕后」模式，这条要求优先于上文所有设定、扮演指令和输出格式要求】\n" +
    "现在暂停剧情与角色扮演：不要以角色身份说话或行动，不要用角色的口吻写作，不要续写剧情，不要输出角色对白、动作描写或叙事段落；也不要输出 <content>、<summary> 等剧情正文格式标签。\n" +
    "你现在是模型本体，正在和创作者（用户）讨论这个角色和这部剧情。请用平实、直接的中文回答，可以讨论：角色设定与人物性格、动机与逻辑是否自洽，世界观与剧情走向，情节编排与节奏、伏笔与回收，你对这个角色的理解与把握，以及备选方案、可能的问题。\n" +
    "回答时就事论事、给具体判断和理由，不要入戏、不要卖关子。\n" +
    `${STORY_SUGGESTION_INSTRUCTION}\n` +
    "等创作者退出幕后，或明确说「回到正文」，再恢复扮演。";

/** 没改过就是默认那段；清空了发的时候也用默认的 */
export function loadStoryBehindPrompt(): string {
    if (typeof window === "undefined") return DEFAULT_STORY_BEHIND_PROMPT;
    const stored = kvGet(BEHIND_PROMPT_KEY);
    return stored === null ? DEFAULT_STORY_BEHIND_PROMPT : stored;
}

export function saveStoryBehindPrompt(text: string): void {
    kvSet(BEHIND_PROMPT_KEY, text.slice(0, MAX_BEHIND_PROMPT_LENGTH));
}

// ── 点餐：用户说的话是剧情发展提示词，模型结合双方性格自己往下写 ──
// 每个窗口各有自己的开关（存在会话记录里）；这一段指令是共用的，侧栏里可以改

const ORDER_MEAL_PROMPT_KEY = "ai_phone_story_order_meal_prompt_v1";
registerKvMigration(ORDER_MEAL_PROMPT_KEY);

const MAX_ORDER_MEAL_PROMPT_LENGTH = 4000;

export const DEFAULT_STORY_ORDER_MEAL_PROMPT =
    "【当前是「点餐」模式，这条要求优先于上文里「用户说的话要接着回应」一类的扮演要求】\n" +
    "从现在起，用户发来的每一段话都是给剧情的提示词（点单），不是剧情里的一句台词：它可能在说想看什么走向、什么场面、什么情绪，也可能只有几个字。\n" +
    "请把它当作剧情发展提示，结合双方的性格设定（角色卡里的性格、用户设定里的性格），独立自主地把剧情往下写：谁在什么时候做什么、说什么、场景怎么推进都由你决定，不要停下来等用户补话，也不要把提示词原样当成用户说的话去回应。\n" +
    "两个人物的言行都要符合各自的性格与说话方式，剧情要有实际推进（动作、对白、细节、情绪变化），不要复述提示词，不要解释你要怎么写，不要在正文里跟用户讨论或提问。\n" +
    "正文照原来的输出格式写（该用的标签照用），这是一段正常推进的剧情，不是番外、也不是讨论。";

/** 没改过就是默认那段；清空了发的时候也用默认的 */
export function loadStoryOrderMealPrompt(): string {
    if (typeof window === "undefined") return DEFAULT_STORY_ORDER_MEAL_PROMPT;
    const stored = kvGet(ORDER_MEAL_PROMPT_KEY);
    return stored === null ? DEFAULT_STORY_ORDER_MEAL_PROMPT : stored;
}

export function saveStoryOrderMealPrompt(text: string): void {
    kvSet(ORDER_MEAL_PROMPT_KEY, text.slice(0, MAX_ORDER_MEAL_PROMPT_LENGTH));
}

// ── 三段提示词统一入口：续写 / 幕后 / 点餐 ──
// 侧栏里是三个入口按钮，点开同一个弹窗编辑；三套都支持「存几档、随时切换」

export type StoryPromptKind = "continue" | "behind" | "orderMeal";

export type StoryPromptSpec = {
    kind: StoryPromptKind;
    /** 侧栏按钮和弹窗标题上的名字 */
    label: string;
    /** 弹窗里的一句话说明 */
    hint: string;
    key: string;
    presetsKey: string;
    maxLength: number;
    defaultText: string;
};

// 续写那档沿用老键名（早期版本就存在这儿），幕后 / 点餐是新加的
const BEHIND_PROMPT_PRESETS_KEY = "ai_phone_story_behind_prompt_presets_v1";
const ORDER_MEAL_PROMPT_PRESETS_KEY = "ai_phone_story_order_meal_prompt_presets_v1";
registerKvMigration(BEHIND_PROMPT_PRESETS_KEY);
registerKvMigration(ORDER_MEAL_PROMPT_PRESETS_KEY);

export const STORY_PROMPT_SPECS: Record<StoryPromptKind, StoryPromptSpec> = {
    continue: {
        kind: "continue",
        label: "续写提示词",
        hint: "回复写到一半断了，长按那条回复点「续写」时，接在最后发给模型。",
        key: CONTINUE_PROMPT_KEY,
        presetsKey: CONTINUE_PROMPT_PRESETS_KEY,
        maxLength: MAX_CONTINUE_PROMPT_LENGTH,
        defaultText: DEFAULT_STORY_CONTINUE_PROMPT,
    },
    behind: {
        kind: "behind",
        label: "幕后提示词",
        hint: "打开幕后时挂在最前面，告诉模型暂停扮演、和你讨论设定。",
        key: BEHIND_PROMPT_KEY,
        presetsKey: BEHIND_PROMPT_PRESETS_KEY,
        maxLength: MAX_BEHIND_PROMPT_LENGTH,
        defaultText: DEFAULT_STORY_BEHIND_PROMPT,
    },
    orderMeal: {
        kind: "orderMeal",
        label: "点餐提示词",
        hint: "打开点餐时挂在请求最末尾，告诉模型你发的话是剧情提示词。",
        key: ORDER_MEAL_PROMPT_KEY,
        presetsKey: ORDER_MEAL_PROMPT_PRESETS_KEY,
        maxLength: MAX_ORDER_MEAL_PROMPT_LENGTH,
        defaultText: DEFAULT_STORY_ORDER_MEAL_PROMPT,
    },
};

export const STORY_PROMPT_KINDS: StoryPromptKind[] = ["continue", "behind", "orderMeal"];

/** 没改过（或清空）就是默认那段 */
export function loadStoryPromptText(kind: StoryPromptKind): string {
    const spec = STORY_PROMPT_SPECS[kind];
    if (typeof window === "undefined") return spec.defaultText;
    const stored = kvGet(spec.key);
    return stored === null ? spec.defaultText : stored;
}

export function saveStoryPromptText(kind: StoryPromptKind, text: string): void {
    const spec = STORY_PROMPT_SPECS[kind];
    kvSet(spec.key, text.slice(0, spec.maxLength));
}

/** 这类提示词存过的档（同名覆盖，最多 40 档） */
export function loadStoryPromptPresets(kind: StoryPromptKind): StoryContinuePromptPreset[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(STORY_PROMPT_SPECS[kind].presetsKey) || "[]") as unknown;
        return Array.isArray(parsed)
            ? parsed.filter((item): item is StoryContinuePromptPreset =>
                Boolean(item) && typeof item.id === "string" && typeof item.name === "string" && typeof item.text === "string")
            : [];
    } catch {
        return [];
    }
}

export function saveStoryPromptPreset(kind: StoryPromptKind, name: string, text: string): StoryContinuePromptPreset {
    const spec = STORY_PROMPT_SPECS[kind];
    const trimmed = name.trim().slice(0, 30) || "未命名";
    const all = loadStoryPromptPresets(kind);
    const existing = all.find((preset) => preset.name === trimmed);
    const preset: StoryContinuePromptPreset = {
        id: existing?.id ?? `${kind === "continue" ? "scp" : kind === "behind" ? "sbp" : "sop"}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: trimmed,
        text: text.slice(0, spec.maxLength),
        createdAt: new Date().toISOString(),
    };
    const rest = all.filter((item) => item.id !== preset.id).slice(-(MAX_CONTINUE_PRESETS - 1));
    kvSet(spec.presetsKey, JSON.stringify([...rest, preset]));
    return preset;
}

export function deleteStoryPromptPreset(kind: StoryPromptKind, id: string): void {
    const all = loadStoryPromptPresets(kind);
    const next = all.filter((preset) => preset.id !== id);
    if (next.length !== all.length) kvSet(STORY_PROMPT_SPECS[kind].presetsKey, JSON.stringify(next));
}
