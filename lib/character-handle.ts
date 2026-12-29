// lib/character-handle.ts
// 手记里角色名下面那行 ID（@xxx）。
// 从前直接用角色的 wechatID（手机号格式），看着像真手机号，很出戏；
// 现在改成角色名的拼音：中文名转小写拼音，重名时补一个稳定的序号。

import { pinyin } from "pinyin-pro";

import type { Character } from "./character-types";
import { loadCharacters } from "./character-storage";

type HandleSource = Pick<Character, "id" | "name" | "accountId">;

/** 角色名 → 小写拼音字母串（`.slice` 前先去掉所有非字母数字，空格也一起吃掉） */
function romanize(name: string): string {
    const text = (name ?? "").trim();
    if (!text) return "";
    let raw = "";
    try {
        // 不传 type: "array"，pinyin-pro 直接返回空格分隔的字符串
        raw = pinyin(text, { toneType: "none", nonZh: "consecutive" });
    } catch {
        // 拼音库出问题（极少见）时退回原名，至少不会显示成空白
        raw = text;
    }
    return raw.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const _baseCache = new Map<string, string>();

function baseOf(character: HandleSource): string {
    const key = `${character.id}\u0000${character.name ?? ""}`;
    const cached = _baseCache.get(key);
    if (cached !== undefined) return cached;
    // 拼音为空（名字全是笔画、符号等）时兜底成 char，不至于显示成空的 @
    const base = romanize(character.name ?? "").slice(0, 20) || "char";
    _baseCache.set(key, base);
    return base;
}

/**
 * 角色在手记里显示的 ID（不含 @ 前缀）。
 * 角色档案里手填了「账号ID」就用它（去掉自带的前导 @）；没填就退回角色名的拼音。
 * 同名的角色按角色 id 排序补序号：第一个仍是 `linshen`，后面依次 `linshen2`、`linshen3`。
 * 序号只跟名字和别人撞不撞有关，角色改名后会自然跟着变。
 */
export function characterHandle(character: HandleSource | null | undefined): string {
    if (!character) return "";
    const custom = (character.accountId ?? "").trim().replace(/^@+/, "");
    if (custom) return custom;
    const base = baseOf(character);
    let all: Character[];
    try {
        all = loadCharacters();
    } catch {
        return base;
    }
    const sameBaseIds = all
        .filter(item => item.id && baseOf(item) === base)
        .map(item => item.id)
        .sort();
    if (sameBaseIds.length <= 1) return base;
    const index = sameBaseIds.indexOf(character.id);
    if (index <= 0) return base;
    return `${base}${index + 1}`;
}
