import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { previewMessagesForApi, sendLLMRequest, ChatEngineError } from "./chat-engine";
import { assemblePromptPayload, ensureTrailingUserTurn, type LLMMessage } from "./llm-prompt-assembler";
import { loadBindingConfig, loadApiConfigs, loadPresets, loadWorldBooks, loadRegexes, resolveBinding, resolveUserIdentity } from "./settings-storage";
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { formatDiaryEntryContext, parseDiaryEntryContent, type ParsedDiaryEntry } from "./diary-entry-utils";
import type { DiaryEntry, DiaryEntryTrigger } from "./diary-entry-types";
import { loadDiaryEntriesForIdentity, resolveDiarySelfNickname } from "./diary-entry-storage";
import { resolveCharacterIdentityId } from "./persona-scope";
import { beginDiaryGeneration, endDiaryGeneration } from "./diary-generating-tracker";

type ResolvedDiaryEntryGeneration = {
  character: Character;
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  messages: LLMMessage[];
  userName: string;
};

async function resolveDiaryEntryGeneration(
  characterId: string,
  entries: DiaryEntry[],
): Promise<ResolvedDiaryEntryGeneration> {
  const character = loadCharacters().find(entry => entry.id === characterId);
  if (!character) throw new ChatEngineError("找不到要写日记的角色。");

  const bindings = loadBindingConfig();
  const slot = resolveBinding(bindings, character.id, "diary");
  if (!slot.apiConfigId) {
    throw new ChatEngineError(`未给「日记」绑定 ${character.name} 的 API 配置。`);
  }

  const apiConfig = loadApiConfigs().find(entry => entry.id === slot.apiConfigId);
  if (!apiConfig) throw new ChatEngineError(`找不到 ${character.name} 的 API 配置。`);

  const presets = loadPresets();
  let preset = slot.presetId ? presets.find(entry => entry.id === slot.presetId) ?? null : null;
  if (!preset) preset = presets.find(entry => entry.builtIn) ?? null;

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (slot.worldBookIds || [])
    .map(id => allWorldBooks.find(entry => entry.id === id))
    .filter(Boolean) as WorldBookConfig[];

  const allRegexes = loadRegexes();
  const regexes = (slot.regexIds || [])
    .map(id => allRegexes.find(entry => entry.id === id))
    .filter(Boolean) as RegexConfig[];

  const baseUserIdentity = resolveUserIdentity(character.id, "diary");
  // 手记里「我」的昵称是手记专属的那一份（没设过才退回账号昵称）
  const diaryNickname = resolveDiarySelfNickname(baseUserIdentity?.name ?? "");
  const userIdentity = baseUserIdentity && diaryNickname
    ? { ...baseUserIdentity, name: diaryNickname }
    : baseUserIdentity;
  const userName = userIdentity?.name ?? "用户";
  const memConfig = loadMemoryConfig();
  // chatAsHistory：把私聊读成真正的对话历史，user 的发言走 user、角色的发言走
  // assistant，和聊天/剧情一致；而不是全部压进 <shortTermMemory> 的 system 文本里。
  const prepared = prepareShortTermContext(character.id, "diary", {
    userName,
    chatAsHistory: true,
  });
  // 角色写自己的日记只参考角色自己写过的日记，绝不掺进用户手写的「我的日记」——
  // 否则角色写日记很容易变成回应用户日记，而不是像平常一样正常记录自己的生活。
  // 用户日记该不该被角色知道，由聊天时的记忆/近期动态注入负责，与这里无关。
  //
  // 日记按用户身份分开存：这里只读「这个角色绑定的那个账号」名下的那份日记，
  // 别的账号的日记（包括角色自己的）完全读不到。
  const scopedEntries = (() => {
    try {
      const ownerIdentityId = resolveCharacterIdentityId(character.id) || "";
      if (ownerIdentityId) return loadDiaryEntriesForIdentity(ownerIdentityId);
    } catch {
      /* 绑定读不出来就退回调用方传进来的那份 */
    }
    return entries;
  })();
  const ownEntries = scopedEntries.filter(entry => entry.authorType !== "user");

  const [memories, coreMemories] = await Promise.all([
    retrieveMemoriesForPrompt(character.id, prepared.wbActivationContext, memConfig).catch(() => []),
    retrieveCoreMemoriesForPrompt(character.id, memConfig).catch(() => []),
  ]);

  const messages = assemblePromptPayload({
    character,
    history: prepared.truncatedHistory,
    preset,
    worldBooks,
    regexes,
    userIdentity,
    appId: "diary",
    appTags: ["diary", "entries"],
    longTermMemories: formatLongTermMemories(memories),
    coreMemories: formatCoreMemories(coreMemories),
    worldBookActivationContext: prepared.wbActivationContext,
    recentBlocks: prepared.recentBlocks,
    unifiedRecentItems: prepared.unifiedRecentItems,
    diaryEntryContext: formatDiaryEntryContext(ownEntries),
  });

  // 日记是「写给自己看的书面记录」，不是聊天消息。文体约束必须写在这条 user 指令里：
  // 只有预设的 diary_entry_generation 条目压不住——聊天历史是以真实对话形式注入的
  // （chatAsHistory），加上原指令只有「请开始写这篇日记」一句，模型很容易顺着对话往下写，
  // 出来就是"你一句我一句"的线上聊天腔。
  ensureTrailingUserTurn(messages, [
    `请开始写${character.name}这一篇日记。`,
    "",
    "这一篇是写给自己看的日记，不是聊天消息，请严格按下面的文体来：",
    "- 用第一人称写一段连贯的日记文字，像真的在本子上写下来；可以碎碎念、停顿、改口、写得很短。",
    "- 不要写成对话或聊天记录：不要出现「角色名:」「你:」「我:」这类说话人前缀，不要一问一答，不要模拟语音条、表情包、拍一拍、转账、引用这类聊天标签。",
    "- 不要直接对用户说话，不要征求回应，不要用提问收尾（日记里自问自答可以）。",
    "- 不要把聊天记录原文复述一遍，只写这段经历在你心里留下了什么。",
    "- 具体到时间、地点、物件、动作；宁可短，也不要空泛抒情和总结腔。",
  ].join("\n"));

  return { character, apiConfig, preset, regexes, messages, userName };
}

export async function generateDiaryEntryForCharacter(
  characterId: string,
  entries: DiaryEntry[],
  _trigger: DiaryEntryTrigger = "manual",
): Promise<ParsedDiaryEntry> {
  // Tracked at the engine so every caller (manual + background timer) shows up
  // in the diary app's "generating" indicator, even across app re-entry.
  beginDiaryGeneration(characterId);
  try {
    const resolved = await resolveDiaryEntryGeneration(characterId, entries);
    const raw = await sendLLMRequest(
      resolved.apiConfig,
      resolved.preset,
      resolved.messages,
      resolved.regexes,
      { characterName: `日记:${resolved.character.name}`, userName: resolved.userName },
      { appId: "diary", appTags: ["diary", "entries"] },
    );
    return parseDiaryEntryContent(raw);
  } finally {
    endDiaryGeneration(characterId);
  }
}

export async function previewDiaryEntryPromptPayload(
  characterId: string,
  entries: DiaryEntry[],
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
  const resolved = await resolveDiaryEntryGeneration(characterId, entries);
  return {
    messages: previewMessagesForApi(resolved.apiConfig, resolved.preset, resolved.messages),
    characterName: `日记:${resolved.character.name}`,
    model: resolved.apiConfig.defaultModel,
    presetName: resolved.preset?.name ?? "默认预设",
  };
}
