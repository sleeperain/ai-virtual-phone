import { loadCharacters } from "./character-storage";
import {
  loadBindingConfig,
  loadApiConfigs,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { assemblePromptPayload, isWorldBookEntryActivated, type LLMMessage } from "./llm-prompt-assembler";
import { applyLlmRequestHooksForPreview, previewMessagesForApi, sendLLMRequestPreferStream, ChatEngineError } from "./chat-engine";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { buildCalendarScheduleMarker, getCurrentCalendarScheduleForPrompt } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { parseStoryResponse } from "./story-parser";
import { nightSlotKeys, resolveNightRegexes } from "./night-mode";
import { STORY_PARSER_VERSION } from "./story-parser";
import { loadStoryMessages, replaceStoryMessages, type StoryExtraBindings, type StoryMessage } from "./story-storage";
import type { ChatMessage } from "./chat-storage";
import { MacroEngine } from "./macro-engine";

const DEFAULT_STORY_FOLD_TAGS = "think,thinking,summary";
const DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS = "think,thinking";

export type StoryGenerationResult = {
  rawText: string;
  renderedText: string;
  storySummary: string;
  regexSignature: string;
  parserVersion: number;
  promptMessages: LLMMessage[];
  model: string;
  presetName: string;
  /** 幕后：模型给出的「后续剧情修改意见」，已从正文里摘出来；没有就不带这个字段 */
  storySuggestion?: string;
};

export type StoryPreviewResult = {
  messages: LLMMessage[];
  characterName: string;
  model: string;
  presetName: string;
};

function escapeTagName(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripContextExcludedTags(text: string, excludedTags?: string): string {
  const tags = Array.from(new Set((excludedTags ?? DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS).split(",").map(t => t.trim()).filter(Boolean)));
  if (tags.length === 0) return text;

  const tagAlternation = tags.map(escapeTagName).join("|");
  const rx = new RegExp(`<(${tagAlternation})>[\\s\\S]*?<\\/\\1>`, "gi");
  return text.replace(rx, "").replace(/\n{3,}/g, "\n\n").trim();
}

function toHistoryMessage(message: StoryMessage, contextExcludedTags?: string): ChatMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    content: stripContextExcludedTags(message.rawContent, contextExcludedTags),
    status: "sent",
    createdAt: message.createdAt,
    // 剧情里的 system 消息就是「指令」发的系统指令：和聊天的系统指令一样单独成一条 system，不和前后合并
    ...(message.role === "system" ? { mediaType: "system_instruction" as const } : {}),
  };
}

/** 剧情里 system 的只有「指令」发的才进提示词；报错提示（「重试失败…」）也是 system，不能当指令发给模型 */
function isPromptStoryMessage(message: StoryMessage): boolean {
  return message.role !== "system" || message.instruction === true;
}

/** 上次回复之后发的系统指令，挪到这次输入的紧前面：【前面所有】【系统指令】【新输入】。
 *  剧情历史和私聊、日记这些按时间混排，指令发出去到你输入之间要是有别处的记录，
 *  就会插在两者中间，指令看着像一条旧记录，模型不当回事（聊天里两者总挨着）。
 *  发完指令点重试时，指令在输入后面，也一样挪到前面 */
function pinPendingInstructions(history: ChatMessage[]): ChatMessage[] {
  let lastUser = -1;
  let lastAssistant = -1;
  history.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
    if (message.role === "assistant") lastAssistant = index;
  });
  if (lastUser < 0 || lastUser < lastAssistant) return history;
  const anchor = Date.parse(history[lastUser].createdAt);
  if (!Number.isFinite(anchor)) return history;
  const pending = history.filter((message, index) => index > lastAssistant && message.mediaType === "system_instruction");
  if (pending.length === 0) return history;
  // 时间线按时间排，所以时间改到输入前一点点；数组里也挪过去
  const pinned = pending.map((message, order) => ({
    ...message,
    createdAt: new Date(anchor - (pending.length - order)).toISOString(),
  }));
  const pendingIds = new Set(pending.map(message => message.id));
  const rest = history.filter(message => !pendingIds.has(message.id));
  const inputAt = rest.indexOf(history[lastUser]);
  return [...rest.slice(0, inputAt), ...pinned, ...rest.slice(inputAt)];
}

/** 番外多一个 story_extra 标签：日历、经期这些只进正篇，不进番外 */
function storyAppTags(extra?: boolean): string[] {
  return extra ? ["story", "story_extra"] : ["story"];
}

/** overrides：番外单独的绑定。哪项没填（或绑的东西已经删了）就跟随剧情。
 *  sessionId：哪个剧情窗口（正篇 / 番外），夜间模式里它另绑了一套正则就拿来渲染 */
function resolveStoryConfigs(characterId: string, overrides?: StoryExtraBindings, sessionId?: string): {
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  /** 渲染用的正则：夜间模式里这个窗口另绑了一套就用它（提示词照日间的 regexes） */
  renderRegexes: RegexConfig[];
  worldBooks: WorldBookConfig[];
  regexSignature: string;
  summaryTag: string;
} {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, characterId, "story");
  if (!activeSlot.apiConfigId) {
    throw new ChatEngineError(`No API Configuration bound for ${character.name}. Please go to Settings -> 绑定管理 -> 剧情 to assign one.`);
  }

  const apiConfigs = loadApiConfigs();
  const apiConfig = (overrides?.apiConfigId ? apiConfigs.find((config) => config.id === overrides.apiConfigId) : undefined)
    ?? apiConfigs.find((config) => config.id === activeSlot.apiConfigId);
  if (!apiConfig) {
    throw new ChatEngineError(`API Configuration not found for ${character.name}.`);
  }

  const presets = loadPresets();
  const overridePreset = overrides?.presetId ? presets.find((item) => item.id === overrides.presetId) || null : null;
  let preset = overridePreset ?? (activeSlot.presetId ? presets.find((item) => item.id === activeSlot.presetId) || null : null);
  if (!preset) {
    preset = presets.find((item) => item.builtIn) ?? null;
  }

  const allRegexes = loadRegexes();
  const charBinding = bindings.characterBindings.find((item) => item.characterId === characterId);
  const storyOverrideRegexIds = charBinding?.appOverrides.story?.regexIds;
  const regexIds = overrides?.regexIds
    ?? (storyOverrideRegexIds && storyOverrideRegexIds.length > 0
      ? storyOverrideRegexIds
      : activeSlot.regexIds || []);
  const regexes = regexIds
    .map((id) => allRegexes.find((regex) => regex.id === id))
    .filter(Boolean) as RegexConfig[];

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (overrides?.worldBookIds ?? activeSlot.worldBookIds ?? [])
    .map((id) => allWorldBooks.find((worldBook) => worldBook.id === id))
    .filter(Boolean) as WorldBookConfig[];
  const summaryTag = preset?.story_summary_tag?.trim() || "summary";

  const renderRegexes = resolveNightRegexes(sessionId ? nightSlotKeys.storyRegex(sessionId) : undefined, regexes, allRegexes);

  return {
    apiConfig,
    preset,
    regexes,
    renderRegexes,
    worldBooks,
    // 签名跟着渲染用的正则走：日间 / 夜间换了正则，消息要重新渲染
    regexSignature: [...renderRegexes.map((regex) => `${regex.id}:${regex.updatedAt}`), `summary:${summaryTag}`].join("|"),
    summaryTag,
  };
}

export function getStoryRenderSignature(characterId: string, overrides?: StoryExtraBindings, sessionId?: string): { regexSignature: string; parserVersion: number; regexes: RegexConfig[] } {
  const { regexSignature, regexes } = resolveStoryConfigs(characterId, overrides, sessionId);
  return {
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    regexes,
  };
}

export async function generateStoryCompletion(
  characterId: string,
  history: StoryMessage[],
  options?: { sessionFoldTags?: string; sessionContextExcludedTags?: string; signal?: AbortSignal; bindings?: StoryExtraBindings; extra?: boolean; injectShortTerm?: boolean; directive?: string },
): Promise<StoryGenerationResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const sessionId = history[history.length - 1]?.sessionId;
  const { apiConfig, preset, regexes, renderRegexes, worldBooks, regexSignature, summaryTag } = resolveStoryConfigs(characterId, options?.bindings, sessionId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const llmMessages = await buildStoryPromptMessages(characterId, history, preset, regexes, worldBooks, effectiveContextExcludedTags, options?.injectShortTerm !== false, options?.directive);

  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character.name, userIdentity?.name ?? "用户");

  // 剧情一次生成很长：优先流式，避免 iOS Safari 约 60 秒无数据就断开（见 sendLLMRequestPreferStream）
  const rawOutput = await sendLLMRequestPreferStream(apiConfig, preset, llmMessages, regexes, {
    characterName: character.name,
  }, { skipOutputRegex: true, includeReasoning: true, appId: "story", appTags: storyAppTags(options?.extra), characterId, signal: options?.signal });

  const parsed = parseStoryResponse(rawOutput, renderRegexes, {
    summaryTag,
    foldTags: effectiveFoldTags,
    macroEngine,
    activeTags: ["story"],
  });
  return {
    rawText: parsed.rawText,
    renderedText: parsed.renderedText,
    storySummary: parsed.summaryText,
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    promptMessages: llmMessages,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

/** 幕后：和模型本体讨论角色设定与剧情。
 *  上下文只有幕后自己的对话，不带剧情正文历史、不带记忆区和其它 App 的时间线；
 *  幕后指令以「请求末尾的独立系统块」注入（behindDirective），压过预设里的扮演与输出格式要求；
 *  回复也不提取摘要、不写进记忆区 */
export async function generateStoryBehindCompletion(
  characterId: string,
  history: StoryMessage[],
  directive: string,
  options?: { signal?: AbortSignal; bindings?: StoryExtraBindings; extra?: boolean },
): Promise<StoryGenerationResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const sessionId = history[history.length - 1]?.sessionId;
  const { apiConfig, preset, regexes, renderRegexes, worldBooks, regexSignature, summaryTag } = resolveStoryConfigs(characterId, options?.bindings, sessionId);

  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character.name, userIdentity?.name ?? "用户");
  const llmMessages = buildBehindPromptMessages(character, history, worldBooks, directive, macroEngine, sessionId, userIdentity);

  const rawOutput = await sendLLMRequestPreferStream(apiConfig, preset, llmMessages, regexes, {
    characterName: character.name,
  }, { skipOutputRegex: true, includeReasoning: true, appId: "story", appTags: storyAppTags(options?.extra), characterId, signal: options?.signal });

  const parsed = parseStoryResponse(rawOutput, renderRegexes, {
    summaryTag,
    foldTags: DEFAULT_STORY_FOLD_TAGS,
    macroEngine,
    activeTags: ["story"],
  });
  // 模型要是还按剧情格式套了 <content>/<summary>，幕后这边把外壳剥掉，只留讨论的正文
  const behindText = stripStoryWrappers(parsed.rawText);
  // 回复里附的「后续剧情修改意见」单独摘出来（正文里不再重复显示）
  const { text: cleanText, suggestion } = extractBehindSuggestion(behindText);
  return {
    rawText: cleanText,
    renderedText: cleanText,
    // 幕后不进记忆区，摘要留空
    storySummary: "",
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    promptMessages: llmMessages,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
    ...(suggestion ? { storySuggestion: suggestion } : {}),
  };
}

// 幕后回复里的「后续剧情修改意见」标签：约定写在默认幕后指令里（lib/story-commands），
// 模型有意见时才输出这一段。这里兼容模型用方括号写的情况
const SUGGESTION_RX = /<剧情修改>([\s\S]*?)<\/剧情修改>|【剧情修改】([\s\S]*?)【\/?剧情修改】/;

/** 把回复里的修改意见摘出来：返回去掉这段的正文 + 意见内容（没写就是空串）。
 *  只认最后一个：模型有时会在前面重复贴一遍旧意见 */
export function extractBehindSuggestion(text: string): { text: string; suggestion: string } {
  let rest = text;
  let suggestion = "";
  for (let guard = 0; guard < 8; guard += 1) {
    const match = rest.match(SUGGESTION_RX);
    if (!match) break;
    const content = (match[1] ?? match[2] ?? "").trim();
    if (content) suggestion = content;
    rest = rest.slice(0, match.index) + rest.slice((match.index ?? 0) + match[0].length);
  }
  return {
    text: rest.replace(/\n{3,}/g, "\n\n").trim(),
    suggestion: suggestion.replace(/^\s*[-*•]\s*/gm, "- ").trim(),
  };
}

/** 幕后的回复不该用剧情的输出格式：有 <content> 就只取里面的，<summary> 整块丢掉，再把残留的标签摘掉 */
function stripStoryWrappers(text: string): string {
  let next = text.replace(/<summary>[\s\S]*?<\/summary>/gi, "").replace(/<\/?summary>/gi, "");
  const block = next.match(/<content>([\s\S]*?)<\/content>/i);
  if (block) next = block[1];
  return next.replace(/<\/?content>/gi, "").trim();
}

/** 正文里最近一轮（那条用户输入 + 角色的回复），原文完整带上、不截断——
 *  幕后讨论「这段为什么这么写、后面怎么接」时的参考。只取这一轮，更早的正文不带 */
function recentStoryTurnText(sessionId: string, userName: string, charName: string): string {
  if (!sessionId) return "";
  const story = loadStoryMessages(sessionId).filter((message) => !message.behind && message.role !== "system");
  let assistantIndex = -1;
  for (let i = story.length - 1; i >= 0; i -= 1) {
    if (story[i].role === "assistant") { assistantIndex = i; break; }
  }
  if (assistantIndex === -1) return "";
  let userIndex = -1;
  for (let i = assistantIndex - 1; i >= 0; i -= 1) {
    if (story[i].role === "user") { userIndex = i; break; }
  }
  const lines: string[] = [];
  if (userIndex >= 0) lines.push(`${userName}：${story[userIndex].rawContent.trim()}`);
  lines.push(`${charName}：${story[assistantIndex].rawContent.trim()}`);
  return lines.join("\n\n");
}

/** 与角色绑定的用户设定（resolveUserIdentity 解析出的那份，和正文用的同一个来源）：
 *  幕后讨论「用户这个角色 / 创作者是谁」时也要让模型知道 */
function behindUserPersonaText(
  identity: { name?: string; gender?: string; age?: string; occupation?: string; bio?: string; customSettings?: string } | null | undefined,
  fallbackName: string,
): string {
  const lines = [
    `名称：${identity?.name?.trim() || fallbackName}`,
    identity?.gender && identity.gender !== "保密" ? `性别：${identity.gender}` : "",
    identity?.age?.trim() ? `年龄：${identity.age.trim()}` : "",
    identity?.occupation?.trim() ? `职业：${identity.occupation.trim()}` : "",
    identity?.bio?.trim() ? `简介：\n${identity.bio.trim()}` : "",
    identity?.customSettings?.trim() ? `补充设定：\n${identity.customSettings.trim()}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** 幕后的提示词：彻底抛开预设（没有预设条目、没有扮演要求、没有输出格式），
 *  自己拼一份——一条 system（角色设定 + 用户设定 + 世界书激活条目 + 上一轮正文 + 幕后指令），
 *  后面接幕后自己的对话。正文只带最近一轮作参考，不带整段历史、不带记忆区、不带日程和其它 App 的时间线 */
function buildBehindPromptMessages(
  character: { name: string; persona?: string; personality?: string; tags?: string[] },
  history: StoryMessage[],
  worldBooks: WorldBookConfig[],
  directive: string,
  engine: MacroEngine,
  sessionId?: string,
  userIdentity?: { name?: string; gender?: string; age?: string; occupation?: string; bio?: string; customSettings?: string } | null,
): LLMMessage[] {
  // 幕后的报错提示也是 behind 的 system 消息，但它是给人看的，不能当成对话发给模型
  const behind = history.filter((message) => message.behind === true && message.role !== "system");
  // 世界书按幕后最近的对话做关键词激活（常驻条目不看关键词）
  const activation = behind.slice(-10).map((message) => message.rawContent).join("\n");
  const bookSections: string[] = [];
  for (const wb of worldBooks) {
    const active = (wb.entries || []).filter((entry) => (
      !entry.disable && (entry.constant || isWorldBookEntryActivated(entry, activation))
    ));
    const body = [...active]
      .sort((a, b) => (a.insertion_order ?? 50) - (b.insertion_order ?? 50))
      .map((entry) => engine.expand(entry.content).trim())
      .filter(Boolean)
      .join("\n\n");
    if (body) bookSections.push(`### ${wb.name || wb.id}\n${body}`);
  }

  const tags = (character.tags || []).map((tag) => String(tag).trim()).filter(Boolean).join("、");
  const cardSections = [
    `名称：${character.name}${tags ? `（标签：${tags}）` : ""}`,
    character.persona?.trim() ? `人设：\n${engine.expand(character.persona.trim())}` : "",
    character.personality?.trim() ? `性格：\n${engine.expand(character.personality.trim())}` : "",
  ].filter(Boolean);

  const userName = userIdentity?.name?.trim() || engine.userName?.trim() || "用户";
  const userPersona = behindUserPersonaText(userIdentity, userName);
  const recentTurn = recentStoryTurnText(sessionId || "", userName, character.name);

  const systemText = [
    "下面是你要和创作者讨论的角色资料。当前是「幕后」模式：你不是在扮演这个角色，而是在和创作者一起讨论 TA 和这部剧情。",
    `创作者的称呼：${userName}`,
    `【角色设定】\n${cardSections.join("\n\n")}`,
    `【用户设定（与这个角色绑定的那份）】\n${userPersona}`,
    bookSections.length > 0 ? `【世界书】\n${bookSections.join("\n\n")}` : "",
    recentTurn ? `【上一轮正文（供参考：正文里刚写完的一段，可以用它解释这段是怎么衔接的、后面可以往哪走）】\n${recentTurn}` : "",
    directive,
  ].filter(Boolean).join("\n\n");

  return [
    { role: "system", content: systemText },
    ...behind.map((message) => ({
      role: (message.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: message.rawContent,
    })),
  ];
}

/** 新写的这段接到写了一半的那条后面：
 *  - 思维链（<think> 块）只留在整条最前面那一份，新写的这段前面的去掉，不然会插在正文中间
 *  - 写了一半的那段里 <content> 还没闭合、模型又从 <content> 开头写，就去掉重复的开头标签
 *  - 不另加空白：断在句子中间就直接接上；新写的自己带了换行的照留 */
function joinStoryContinuation(partial: string, addition: string): string {
  let next = addition.replace(/^\s*<(think|thinking)>[\s\S]*?<\/\1>\s*/i, "");
  if (/<content>/i.test(partial) && !/<\/content>/i.test(partial)) next = next.replace(/^\s*<content>\s*/i, "");
  return partial + next;
}

/** 续写：最后那条回复写到一半断了。提示词照普通剧情拼（上下文里带着写了一半的这条），
 *  最后再加一条续写提示词（当系统指令发）；返回的是接好之后的整条，重新解析过 */
export async function generateStoryContinuation(
  characterId: string,
  history: StoryMessage[],
  partial: StoryMessage,
  continuePrompt: string,
  options?: { sessionFoldTags?: string; sessionContextExcludedTags?: string; signal?: AbortSignal; bindings?: StoryExtraBindings; extra?: boolean; injectShortTerm?: boolean },
): Promise<StoryGenerationResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const { apiConfig, preset, regexes, renderRegexes, worldBooks, regexSignature, summaryTag } = resolveStoryConfigs(characterId, options?.bindings, partial.sessionId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  // 续写提示词排在写了一半的那条后面：历史以 assistant 收尾，不会被挪到输入前面
  const instruction: StoryMessage = {
    id: `continue_${Date.now().toString(36)}`,
    sessionId: partial.sessionId,
    role: "system",
    instruction: true,
    rawContent: continuePrompt,
    renderedContent: continuePrompt,
    createdAt: new Date().toISOString(),
  };
  const llmMessages = await buildStoryPromptMessages(characterId, [...history, instruction], preset, regexes, worldBooks, effectiveContextExcludedTags, options?.injectShortTerm !== false);

  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character.name, userIdentity?.name ?? "用户");

  const rawOutput = await sendLLMRequestPreferStream(apiConfig, preset, llmMessages, regexes, {
    characterName: character.name,
  }, { skipOutputRegex: true, includeReasoning: true, appId: "story", appTags: storyAppTags(options?.extra), characterId, signal: options?.signal });

  const parsed = parseStoryResponse(joinStoryContinuation(partial.rawContent, rawOutput), renderRegexes, {
    summaryTag,
    foldTags: effectiveFoldTags,
    macroEngine,
    activeTags: ["story"],
  });
  return {
    rawText: parsed.rawText,
    renderedText: parsed.renderedText,
    storySummary: parsed.summaryText,
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    promptMessages: llmMessages,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

async function buildStoryPromptMessages(
  characterId: string,
  history: StoryMessage[],
  preset: PresetConfig | null,
  regexes: RegexConfig[],
  worldBooks: WorldBookConfig[],
  contextExcludedTags: string = DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS,
  injectShortTerm = true,
  directive?: string,
): Promise<LLMMessage[]> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const userIdentity = resolveUserIdentity(characterId, "story");
  const historyMessages = pinPendingInstructions(
    history.filter(isPromptStoryMessage).map((message) => toHistoryMessage(message, contextExcludedTags)),
  );
  const memConfig = loadMemoryConfig();
  const { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems } = prepareShortTermContext(characterId, "story", {
    userName: userIdentity?.name ?? "用户",
    history: historyMessages,
    // 侧栏里打开了「注入短期记忆」：连聊天流水 / 线下摘要也一并注入剧情上下文
    includeChatSources: injectShortTerm,
  });

  const [memories, coreMemories] = await Promise.all([
    retrieveMemoriesForPrompt(characterId, wbActivationContext, memConfig).catch(() => null),
    retrieveCoreMemoriesForPrompt(characterId, memConfig).catch(() => null),
  ]);

  const now = new Date();
  // 侧栏里的「注入短期记忆」关掉时：不带其它 App 的动态 / 近期事件，
  // 哪怕预设里 shortTermMemory 那条开着也不注入；本窗口的剧情历史照常带上
  const effectiveRecentBlocks = injectShortTerm ? recentBlocks : [];
  const effectiveRecentItems = injectShortTerm
    ? unifiedRecentItems
    : unifiedRecentItems.filter((item) => item.kind === "history");

  const promptMessages = await assemblePromptPayload({
    character,
    history: truncatedHistory,
    preset,
    worldBooks,
    regexes,
    userIdentity,
    appId: "story",
    scheduleSummary: buildCalendarScheduleMarker("character", characterId, getWeekStartIso(now)),
    currentSchedule: getCurrentCalendarScheduleForPrompt("character", characterId, now),
    coreMemories: coreMemories ? formatCoreMemories(coreMemories) : "",
    longTermMemories: memories ? formatLongTermMemories(memories) : "",
    worldBookActivationContext: wbActivationContext,
    recentBlocks: effectiveRecentBlocks,
    unifiedRecentItems: effectiveRecentItems,
  });
  // 点餐：这段指令挂在请求最末尾的独立系统块里，压过预设里「用户说的话要接着回应」那类扮演要求
  const mealDirective = directive?.trim();
  return mealDirective ? [...promptMessages, { role: "system" as const, content: mealDirective }] : promptMessages;
}

export async function previewStoryPromptPayload(
  characterId: string,
  history: StoryMessage[],
  options?: { sessionContextExcludedTags?: string; bindings?: StoryExtraBindings; extra?: boolean; injectShortTerm?: boolean },
): Promise<StoryPreviewResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }
  const { apiConfig, preset, regexes, worldBooks } = resolveStoryConfigs(characterId, options?.bindings);
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const built = await buildStoryPromptMessages(characterId, history, preset, regexes, worldBooks, effectiveContextExcludedTags, options?.injectShortTerm !== false);
  // 日历、备忘录、经期是真正发请求时由 llm.request 加进去的，预览也跑一遍才和实际一致
  const hooked = await applyLlmRequestHooksForPreview(preset, built, "story", { characterId, appTags: storyAppTags(options?.extra) });
  return {
    messages: previewMessagesForApi(apiConfig, hooked.preset, hooked.messages),
    characterName: character.name,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

export function rebuildStorySessionRenderCache(
  characterId: string,
  sessionId: string,
  options?: { sessionFoldTags?: string; bindings?: StoryExtraBindings },
): StoryMessage[] {
  const { regexSignature, parserVersion } = getStoryRenderSignature(characterId, options?.bindings, sessionId);
  const { renderRegexes, summaryTag } = resolveStoryConfigs(characterId, options?.bindings, sessionId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;

  const character = loadCharacters().find((c) => c.id === characterId);
  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character?.name ?? "", userIdentity?.name ?? "用户");

  const rebuilt = loadStoryMessages(sessionId).map((message) => {
    // 幕后的回复不是剧情正文：原样显示，不解析出摘要
    if (message.role !== "assistant" || message.behind) {
      return {
        ...message,
        renderedContent: message.renderedContent || message.rawContent,
        regexSignature,
        parserVersion,
      };
    }
    const parsed = parseStoryResponse(message.rawContent, renderRegexes, {
      summaryTag,
      foldTags: effectiveFoldTags,
      macroEngine,
      activeTags: ["story"],
    });
    return {
      ...message,
      renderedContent: parsed.renderedText,
      storySummary: parsed.summaryText || message.storySummary,
      regexSignature,
      parserVersion,
    };
  });
  replaceStoryMessages(sessionId, rebuilt);
  return rebuilt;
}
