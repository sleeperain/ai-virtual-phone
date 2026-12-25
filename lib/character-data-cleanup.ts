// lib/character-data-cleanup.ts
// 删角色时的一站式数据清理：
//   - 聊天侧引用走 character-chat-cleanup（会话 / 联系人 / 朋友圈残留）
//   - 这里收走「按角色存」的其它数据：日记、日记回应队列、记忆与记忆计数
// 全部按 characterId 定位，跨所有用户身份（账号）分区一起清。

import { kvRemove } from "./kv-db";
import { deleteDiaryEntriesForCharacter } from "./diary-entry-storage";
import { cancelDiaryRepliesForCharacter } from "./diary-reply-service";
import { deleteCharacterMemories } from "./memory-storage";

/** 记忆相关的按角色 key 前缀（计数与摘要时间戳，见 memory-storage.ts） */
const CHARACTER_MEMORY_KEY_PREFIXES = [
  "ai_phone_mem_evt_count_",
  "ai_phone_mem_last_sum_",
  "ai_phone_mem_core_count_",
  "ai_phone_mem_last_core_sum_",
];

/**
 * 角色被删除后，清掉它名下的数据。
 * 某一步失败不影响其它步——删角色本身不能因为清理出错而失败。
 */
export async function removeCharacterData(characterId: string): Promise<void> {
  const id = String(characterId || "").trim();
  if (!id) return;

  // 日记：它自己写的整条删掉，用户日记里只把它从「仅部分人可见」名单摘掉
  try {
    deleteDiaryEntriesForCharacter(id);
  } catch (error) {
    console.warn("[CharacterData] 清理日记失败:", error);
  }

  // 还没触发的日记回应任务
  try {
    cancelDiaryRepliesForCharacter(id);
  } catch (error) {
    console.warn("[CharacterData] 清理日记回应队列失败:", error);
  }

  // 长期记忆 / 核心记忆（IndexedDB，按 characterId 索引）
  try {
    await deleteCharacterMemories(id);
  } catch (error) {
    console.warn("[CharacterData] 清理角色记忆失败:", error);
  }

  // 记忆计数器与摘要时间戳
  for (const prefix of CHARACTER_MEMORY_KEY_PREFIXES) {
    try {
      kvRemove(prefix + id);
    } catch {
      /* 单个键删不掉不影响其它 */
    }
  }
}
