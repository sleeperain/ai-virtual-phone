import type { DwellingFurniture, DwellingLayout, DwellingMarker, DwellingPosition } from "./dwelling-storage";
import { loadDwellingLayout } from "./dwelling-storage";
import { findCohabForCharacter, resolveCohabGeneratorId, type CohabEntry } from "./dwelling-cohab";
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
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
import { assemblePromptPayload, type LLMMessage } from "./llm-prompt-assembler";
import { previewMessagesForApi, sendLLMRequest } from "./chat-engine";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { buildCalendarScheduleMarker } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";

// ── Resolve configs (same pattern as story-engine) ──

function resolveDwellingConfigs(characterId: string) {
    const bindings = loadBindingConfig();
    const slot = resolveBinding(bindings, characterId, "dwelling");

    const apiConfigs = loadApiConfigs();
    const apiConfig = apiConfigs.find(c => c.id === slot.apiConfigId) ?? apiConfigs[0];

    const presets = loadPresets();
    let preset = slot.presetId ? presets.find(p => p.id === slot.presetId) ?? null : null;
    if (!preset) preset = presets.find(p => p.builtIn) ?? null;

    const allWbs = loadWorldBooks();
    const worldBooks = (slot.worldBookIds || []).map(id => allWbs.find(w => w.id === id)).filter(Boolean) as WorldBookConfig[];

    const allRegexes = loadRegexes();
    const regexes = (slot.regexIds || []).map(id => allRegexes.find(r => r.id === id)).filter(Boolean) as RegexConfig[];

    return { apiConfig, preset, worldBooks, regexes };
}

// ── Build prompt messages via preset assembler ──

async function buildDwellingMessages(
    characterId: string,
    preset: PresetConfig | null,
    worldBooks: WorldBookConfig[],
    regexes: RegexConfig[],
    appTags: string[],
    dwellingContext?: string,
    macros?: { dwellingRoom?: string; dwellingFurniture?: string; dwellingItem?: string; dwellingItemPreview?: string },
): Promise<LLMMessage[]> {
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) throw new Error("角色不存在");

    const userIdentity = resolveUserIdentity(characterId, "dwelling");
    const memConfig = loadMemoryConfig();
    const { recentBlocks, wbActivationContext, unifiedRecentItems } = prepareShortTermContext(characterId, "dwelling", {
        userName: userIdentity?.name ?? "用户",
        history: [],
    });

    const [memories, coreMemories] = await Promise.all([
        retrieveMemoriesForPrompt(characterId, wbActivationContext, memConfig).catch(() => null),
        retrieveCoreMemoriesForPrompt(characterId, memConfig).catch(() => null),
    ]);

    return assemblePromptPayload({
        character,
        history: [],
        preset,
        worldBooks,
        regexes,
        userIdentity,
        appId: "dwelling",
        appTags,
        scheduleSummary: buildCalendarScheduleMarker("character", characterId, getWeekStartIso(new Date())),
        coreMemories: coreMemories ? formatCoreMemories(coreMemories) : "",
        longTermMemories: memories ? formatLongTermMemories(memories) : "",
        worldBookActivationContext: wbActivationContext,
        recentBlocks,
        unifiedRecentItems,
        dwellingContext,
        dwellingRoom: macros?.dwellingRoom,
        dwellingFurniture: macros?.dwellingFurniture,
        dwellingItem: macros?.dwellingItem,
        dwellingItemPreview: macros?.dwellingItemPreview,
    });
}

// ── Valid positions for dedup ─────────────────

const ALL_POSITIONS: DwellingPosition[] = [
    "top-left", "top-center", "top-right",
    "center-left", "center", "center-right",
    "bottom-left", "bottom-center", "bottom-right",
];

function deduplicatePositions(rooms: DwellingLayout["rooms"]): void {
    for (const room of rooms) {
        const used = new Set<string>();
        for (const f of room.furniture) {
            if (!ALL_POSITIONS.includes(f.position)) f.position = "center";
            if (used.has(f.position)) {
                const free = ALL_POSITIONS.find(p => !used.has(p));
                if (free) f.position = free;
            }
            used.add(f.position);
        }
    }
}

// ── Marker sanitize + position fallback ───────

/** 标注点安全范围：避开顶部玻璃栏区和底部引言区 */
const MARKER_X_MIN = 0.08, MARKER_X_MAX = 0.92;
const MARKER_Y_MIN = 0.24, MARKER_Y_MAX = 0.82;

const POSITION_MARKERS: Record<DwellingPosition, DwellingMarker> = {
    "top-left": { x: 0.26, y: 0.3 }, "top-center": { x: 0.5, y: 0.26 }, "top-right": { x: 0.74, y: 0.3 },
    "center-left": { x: 0.24, y: 0.5 }, "center": { x: 0.5, y: 0.48 }, "center-right": { x: 0.76, y: 0.5 },
    "bottom-left": { x: 0.27, y: 0.7 }, "bottom-center": { x: 0.5, y: 0.72 }, "bottom-right": { x: 0.73, y: 0.7 },
};

function clampMarker(m: DwellingMarker): DwellingMarker {
    return {
        x: Math.min(MARKER_X_MAX, Math.max(MARKER_X_MIN, m.x)),
        y: Math.min(MARKER_Y_MAX, Math.max(MARKER_Y_MIN, m.y)),
    };
}

/** 取家具标注点：优先 LLM 输出的 marker，旧数据/缺失时按九宫格 position 兜底 */
export function resolveFurnitureMarker(f: DwellingFurniture): DwellingMarker {
    const m = f.marker;
    if (m && Number.isFinite(m.x) && Number.isFinite(m.y)) return clampMarker(m);
    return POSITION_MARKERS[f.position] ?? POSITION_MARKERS.center;
}

function sanitizeLayoutExtras(rooms: DwellingLayout["rooms"]): void {
    for (const room of rooms) {
        if (typeof room.en === "string") room.en = room.en.trim().toUpperCase().slice(0, 24) || undefined;
        else room.en = undefined;
        if (typeof room.imagePrompt === "string") room.imagePrompt = room.imagePrompt.trim() || undefined;
        else room.imagePrompt = undefined;
        for (const f of room.furniture) {
            if (typeof f.en === "string") f.en = f.en.trim().toUpperCase().slice(0, 24) || undefined;
            else f.en = undefined;
            const m = f.marker as unknown;
            if (m && typeof m === "object"
                && Number.isFinite((m as DwellingMarker).x) && Number.isFinite((m as DwellingMarker).y)) {
                f.marker = clampMarker(m as DwellingMarker);
            } else {
                f.marker = undefined;
            }
        }
    }
}

// ── Strip markdown fences + parse JSON ────────

function extractJSON(text: string): unknown | null {
    let s = text.trim();

    // Strip thinking / reasoning tags
    s = s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    s = s.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").trim();
    s = s.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").trim();

    // Try markdown fence first
    const fenceMatch = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
        try { return JSON.parse(fenceMatch[1].trim()); } catch { /* fall through */ }
    }

    // Try parsing as-is
    try { return JSON.parse(s); } catch { /* fall through */ }

    // Try to find the outermost { ... } or [ ... ]
    const braceStart = s.indexOf("{");
    const bracketStart = s.indexOf("[");
    const start = braceStart >= 0 && (bracketStart < 0 || braceStart < bracketStart) ? braceStart : bracketStart;
    if (start >= 0) {
        const openChar = s[start];
        const closeChar = openChar === "{" ? "}" : "]";
        // Find matching close from the end
        const end = s.lastIndexOf(closeChar);
        if (end > start) {
            try { return JSON.parse(s.slice(start, end + 1)); } catch { /* fall through */ }
        }
    }

    console.warn("[Dwelling] Failed to extract JSON from LLM output:", s.slice(0, 500));
    return null;
}

// ── Format existing layout as compact context text ──

export function formatDwellingContext(layout: DwellingLayout, updatedAt: string): string {
    const ts = updatedAt.slice(0, 16).replace("T", " ");
    const lines = [`[房屋布局 ${ts} 更新]`];
    for (const room of layout.rooms) {
        const parts: string[] = [];
        for (const f of room.furniture) {
            const items = f.items.map(i => {
                const detail = i.preview ? `${i.name}(${i.preview})` : i.name;
                return detail;
            }).join("、");
            parts.push(`${f.label}：${items}`);
        }
        lines.push(`◆ ${room.name}\n  ${parts.join("\n  ")}`);
    }
    return lines.join("\n");
}

// ── Cohabitation（共同居所）上下文 ────────────

/** 单个成员塞进提示词的设定摘录上限：多人同住不能把所有人的角色卡全文都塞进去 */
const COHAB_MEMBER_BRIEF_LIMIT = 420;

function compactText(text: string | undefined, limit: number): string {
    if (!text) return "";
    return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

/**
 * 把「共同居所」写成一段上下文：有哪些人、各自留下的痕迹、生成时的分工。
 * 走 dwellingContext 注入（内置预设里的 ◇ 栖所 marker），因此不需要改内置预设、
 * 也不会因为升预设版本覆盖掉用户的自定义内容。
 */
export function buildCohabContext(entry: CohabEntry, generatorCharId: string): string {
    const all = loadCharacters();
    const members = entry.memberIds
        .map(id => all.find(c => c.id === id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));
    if (members.length === 0) return "";

    const names = members.map(m => m.name).join("、");
    const address = (entry.address ?? "").trim();
    const lines: string[] = [
        "<cohab_context>",
        `这是共同居所「${entry.name}」：${names} 一起住在这里，不是任何一个人的独居住所。`,
    ];
    if (address) {
        lines.push(`家庭地址：${address}`);
        lines.push("房间布局与房间质感要符合这个地址所暗示的地段、户型、楼层、年代和居住条件（例如城市/街区氛围、老房子还是新房、公寓楼还是独栋），不要写成与地址不符的住宅；地址本身不必写进房间描述里。");
    }
    lines.push(
        "本次生成的是这整个家的房间布局，请当成多人共同生活的完整住宅来写。",
        "",
        "共同居住的成员：",
    );
    for (const m of members) {
        const isSubject = m.id === generatorCharId;
        lines.push(`- ${m.name}${isSubject ? "（本次以 ta 的视角整理，但房子是大家的）" : ""}`);
        const personality = compactText(m.personality, 120);
        if (personality) lines.push(`  性格：${personality}`);
        const brief = compactText(m.briefPersona || m.persona, COHAB_MEMBER_BRIEF_LIMIT);
        if (brief) lines.push(`  设定：${brief}`);
    }
    lines.push("");
    lines.push("生成要求：");
    lines.push("- 房间结构必须同时容纳所有人：既有共同使用的公共空间（客厅、厨房、餐厅、卫生间、阳台等），也要有每个人的私人空间或私人角落（卧室、书桌、床头、衣柜一侧等）");
    lines.push("- 公共空间里的物品要体现多人共处的生活痕迹（成对或多份的物件、共用的东西、谁给谁留的东西、一点点摩擦的痕迹），不要写成单人独居");
    lines.push("- 每个成员的房间或角落要能一眼看出属于谁，符合各自的人设、习惯和彼此的关系");
    lines.push("- 布局是这个家的共同契约：房间结构、家具、标注点位置要稳定反映这个家的样貌，不要偏袒某一个人，也不要把其他成员写成陌生人或客人");
    lines.push("- 输出格式与约束同下：仍然只输出纯 JSON；房间 3~6 个，每个房间 2~5 件家具，每件家具 2~4 个物品");
    lines.push("</cohab_context>");
    return lines.join("\n");
}

function joinContextBlocks(...blocks: Array<string | undefined>): string | undefined {
    const parts = blocks.map(b => (b ?? "").trim()).filter(Boolean);
    return parts.length ? parts.join("\n\n") : undefined;
}

// ── Generate room layout ──────────────────────

export type DwellingRefreshMode = "full" | "items";

export async function generateDwellingLayout(
    characterId: string,
    mode: DwellingRefreshMode = "full",
    signal?: AbortSignal,
): Promise<{ layout: DwellingLayout | null; error?: string }> {
    // 共同居所：所有成员共用一份布局，生成统一由居所的「生成用角色」执行，
    // 这样 {{char}}、API 与预设绑定都稳定，不会点谁就换一套风格。
    const cohab = findCohabForCharacter(characterId);
    const subjectCharId = resolveCohabGeneratorId(cohab, characterId);
    const cohabContext = cohab ? buildCohabContext(cohab, subjectCharId) : "";

    const { apiConfig, preset, worldBooks, regexes } = resolveDwellingConfigs(subjectCharId);
    if (!apiConfig) return { layout: null, error: "未找到可用的 API 配置" };

    // Load existing layout for context injection（存储层会把成员角色解析到居所那份布局）
    const oldCached = await loadDwellingLayout(subjectCharId);
    const dwellingContext = joinContextBlocks(
        cohabContext,
        oldCached ? formatDwellingContext(oldCached.layout, oldCached.updatedAt) : undefined,
    );

    // items mode requires existing layout
    if (mode === "items" && !oldCached) mode = "full";

    const appTags = ["dwelling", mode === "items" ? "items" : "full"];

    try {
        const llmMessages = await buildDwellingMessages(subjectCharId, preset, worldBooks, regexes, appTags, dwellingContext);

        const rawOutput = await sendLLMRequest(apiConfig, preset, llmMessages, regexes, {
            characterName: loadCharacters().find(c => c.id === subjectCharId)?.name,
        }, {
            appId: "dwelling",
            appTags,
        });

        if (!rawOutput) return { layout: null, error: "LLM 返回为空" };

        const parsed = extractJSON(rawOutput);
        if (!parsed || typeof parsed !== "object") {
            return { layout: null, error: "无法解析 LLM 返回的 JSON" };
        }

        const obj = parsed as Record<string, unknown>;
        if (!Array.isArray(obj.rooms) || obj.rooms.length === 0) {
            return { layout: null, error: "LLM 返回格式不正确（缺少 rooms）" };
        }

        let layout = obj as DwellingLayout;
        // Ensure every room has furniture array, every furniture has items array
        for (const room of layout.rooms) {
            if (!Array.isArray(room.furniture)) room.furniture = [];
            for (const f of room.furniture) {
                if (!Array.isArray(f.items)) f.items = [];
            }
        }

        // Items mode: merge new items into old layout structure
        if (mode === "items" && oldCached) {
            const oldLayout = structuredClone(oldCached.layout);
            const newItemsMap = new Map<string, typeof layout.rooms[0]["furniture"][0]["items"]>();
            for (const room of layout.rooms) {
                for (const f of room.furniture) {
                    newItemsMap.set(`${room.id}_${f.id}`, f.items);
                }
            }
            for (const room of oldLayout.rooms) {
                for (const f of room.furniture) {
                    const newItems = newItemsMap.get(`${room.id}_${f.id}`);
                    if (newItems) f.items = newItems;
                }
            }
            layout = oldLayout;
        }

        deduplicatePositions(layout.rooms);
        sanitizeLayoutExtras(layout.rooms);

        return { layout };
    } catch (e) {
        const msg = e instanceof Error ? e.message : "生成失败";
        return { layout: null, error: msg };
    }
}

// ── Generate HTML for a single item ──

export async function generateItemHtml(
    characterId: string,
    roomName: string,
    furnitureLabel: string,
    itemName: string,
    itemPreview: string,
): Promise<{ html: string | null; error?: string }> {
    const { apiConfig, preset, worldBooks, regexes } = resolveDwellingConfigs(characterId);
    if (!apiConfig) return { html: null, error: "未找到可用的 API 配置" };
    const appTags = ["dwelling", "explore"];

    // 探索者本人（谁点开的就按谁的视角与记忆写），但要知道这是共同居所里的东西
    const cohab = findCohabForCharacter(characterId);
    const cohabContext = cohab ? buildCohabContext(cohab, characterId) : undefined;

    try {
        const llmMessages = await buildDwellingMessages(
            characterId, preset, worldBooks, regexes,
            appTags,
            cohabContext,
            { dwellingRoom: roomName, dwellingFurniture: furnitureLabel, dwellingItem: itemName, dwellingItemPreview: itemPreview },
        );
        const rawOutput = await sendLLMRequest(apiConfig, preset, llmMessages, regexes, {
            characterName: loadCharacters().find(c => c.id === characterId)?.name,
        }, {
            appId: "dwelling",
            appTags,
        });

        return { html: rawOutput || null };
    } catch (e) {
        const msg = e instanceof Error ? e.message : "生成失败";
        return { html: null, error: msg };
    }
}

export async function previewDwellingPromptPayload(
    characterId: string,
    mode: DwellingRefreshMode | "explore" = "full",
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
    // 共同居所：预览要和实际生成完全一致（同一个生成用角色 + 居所上下文）
    const cohab = findCohabForCharacter(characterId);
    const subjectCharId = resolveCohabGeneratorId(cohab, characterId);
    const cohabContext = cohab ? buildCohabContext(cohab, subjectCharId) : undefined;
    const { apiConfig, preset, worldBooks, regexes } = resolveDwellingConfigs(subjectCharId);
    if (!apiConfig) throw new Error("未找到可用的 API 配置");
    const character = loadCharacters().find(c => c.id === subjectCharId);
    const cached = await loadDwellingLayout(subjectCharId);
    const dwellingContext = joinContextBlocks(
        cohabContext,
        cached ? formatDwellingContext(cached.layout, cached.updatedAt) : undefined,
    );
    const appTags = mode === "explore"
        ? ["dwelling", "explore"]
        : ["dwelling", mode === "items" ? "items" : "full"];
    const llmMessages = mode === "explore"
        ? await buildDwellingMessages(
            subjectCharId,
            preset,
            worldBooks,
            regexes,
            appTags,
            cohabContext,
            {
                dwellingRoom: cached?.layout.rooms[0]?.name ?? "房间",
                dwellingFurniture: cached?.layout.rooms[0]?.furniture[0]?.label ?? "家具",
                dwellingItem: cached?.layout.rooms[0]?.furniture[0]?.items[0]?.name ?? "物品",
                dwellingItemPreview: cached?.layout.rooms[0]?.furniture[0]?.items[0]?.preview ?? "物品外观与细节",
            },
        )
        : await buildDwellingMessages(subjectCharId, preset, worldBooks, regexes, appTags, dwellingContext);

    return {
        messages: previewMessagesForApi(apiConfig, preset, llmMessages),
        characterName: `栖所:${character?.name ?? characterId}`,
        model: apiConfig.defaultModel,
        presetName: preset?.name ?? "默认预设",
    };
}
