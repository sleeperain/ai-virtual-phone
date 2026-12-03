"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, ChevronLeft, Pencil, Plus, RefreshCw, Trash2, Users, Wand2 } from "lucide-react";
import type { Character } from "@/lib/character-types";
import { loadCharacters } from "@/lib/character-storage";
import type { DwellingLayout } from "@/lib/dwelling-storage";
import {
    adoptDwellingData,
    clearDwellingData,
    clearDwellingItemHtml,
    collectRoomImageRefs,
    loadDwellingLayout,
    saveDwellingLayout,
} from "@/lib/dwelling-storage";
import { deleteMediaRef } from "@/lib/media-cache-storage";
import { isKvHydrated } from "@/lib/kv-db";
import { generateDwellingLayout } from "@/lib/dwelling-engine";
import {
    cohabLayoutKey,
    createCohabEntry,
    deleteCohabEntry,
    loadCohabEntries,
    pruneMissingMembers,
    updateCohabEntry,
    type CohabEntry,
} from "@/lib/dwelling-cohab";

export type CohabPageProps = {
    /** 返回角色栖所列表 */
    onBack: () => void;
    /** 进入某个成员的栖所页面 */
    onEnterCharacter: (charId: string) => void;
    /** 居所布局生成/清空后，通知宿主的角色状态缓存同步 */
    onLayoutSaved?: (entryId: string, layout: DwellingLayout | null) => void;
};

type EditorState =
    | { mode: "create" }
    | { mode: "edit"; entry: CohabEntry }
    | null;

export function CohabPage({ onBack, onEnterCharacter, onLayoutSaved }: CohabPageProps) {
    const [characters, setCharacters] = useState<Character[]>([]);
    const [entries, setEntries] = useState<CohabEntry[]>([]);
    const [hasLayout, setHasLayout] = useState<Record<string, boolean>>({});
    const [generatingId, setGeneratingId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [editor, setEditor] = useState<EditorState>(null);
    /** 行内改名：正在改的居所 id 与输入值 */
    const [renameId, setRenameId] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState("");
    const [confirmRebuild, setConfirmRebuild] = useState<CohabEntry | null>(null);
    const [confirmRemove, setConfirmRemove] = useState<CohabEntry | null>(null);

    const refreshEntries = useCallback(async () => {
        const chars = loadCharacters();
        setCharacters(chars);
        // 角色被删掉后不该留在居所里当幽灵成员。但只有「角色数据确实读出来了」
        // 才能这么判断：kv 没水合完/水合失败时 loadCharacters() 返回空数组，
        // 照剪不误就是把所有居所当成成员全没了直接删掉（数据文件级别的误删）。
        const canPrune = isKvHydrated() && chars.length > 0;
        const list = canPrune ? pruneMissingMembers(chars.map(c => c.id)) : loadCohabEntries();
        setEntries(list);
        const flags: Record<string, boolean> = {};
        for (const entry of list) {
            const cached = await loadDwellingLayout(cohabLayoutKey(entry.id));
            flags[entry.id] = Boolean(cached);
        }
        setHasLayout(flags);
    }, []);

    useEffect(() => {
        void refreshEntries();
    }, [refreshEntries]);

    const membersOf = useCallback(
        (entry: CohabEntry) => entry.memberIds
            .map(id => characters.find(c => c.id === id))
            .filter((c): c is Character => Boolean(c)),
        [characters],
    );

    const handleGenerate = useCallback(async (entry: CohabEntry, mode: "full" | "items") => {
        if (generatingId) return;
        setGeneratingId(entry.id);
        setError(null);
        try {
            const key = cohabLayoutKey(entry.id);
            const previous = mode === "full" ? await loadDwellingLayout(key) : null;
            // 生成统一由居所的「生成用角色」执行（引擎内部解析），这里传任意成员即可
            const { layout, error: genError } = await generateDwellingLayout(entry.memberIds[0], mode);
            if (!layout) {
                // 生成失败绝不能动库里的旧布局：以前是先清后生成，API 一报错
                // 整个家（含成员各自探索过的物品）就被清空了
                setError(genError || "生成失败");
                return;
            }
            const saved = await saveDwellingLayout(key, layout);
            if (saved) {
                // 新布局已经替换上去了，这时才清旧房间图与旧物品正文
                for (const ref of collectRoomImageRefs(previous?.layout ?? null)) void deleteMediaRef(ref);
                if (mode === "full") await clearDwellingItemHtml(key);
            } else {
                setError("住所已生成，但写入本地数据库失败（存储可能已满或被其它页面占用），刷新后会丢失。建议先导出备份。");
            }
            setHasLayout(prev => ({ ...prev, [entry.id]: true }));
            await onLayoutSaved?.(entry.id, layout);
        } finally {
            setGeneratingId(null);
        }
    }, [generatingId, onLayoutSaved]);

    const dropLayout = useCallback(async (entry: CohabEntry) => {
        const key = cohabLayoutKey(entry.id);
        const cached = await loadDwellingLayout(key);
        for (const ref of collectRoomImageRefs(cached?.layout ?? null)) void deleteMediaRef(ref);
        await clearDwellingData(key);
        setHasLayout(prev => ({ ...prev, [entry.id]: false }));
        onLayoutSaved?.(entry.id, null);
    }, [onLayoutSaved]);

    function startRename(entry: CohabEntry) {
        setRenameId(entry.id);
        setRenameValue(entry.name);
    }

    function commitRename() {
        if (!renameId) return;
        const current = entries.find(e => e.id === renameId);
        const next = renameValue.trim();
        setRenameId(null);
        if (!current || !next || next === current.name) return;
        updateCohabEntry(renameId, { name: next });
        void refreshEntries();
    }

    function handleEditorSubmit(input: { name: string; address: string; memberIds: string[]; generatorCharId?: string }) {
        // 成员被挪走后，原居所可能被摘空而作废。这时先把原居所那份布局（含已探索
        // 物品）搬到新家，否则它就成了谁都解析不到的孤儿数据——表现就是「房间和
        // 探索过的内容凭空消失」，而库里其实还留着。
        const before = loadCohabEntries();
        const oldHomes = new Map<string, string>();
        for (const id of input.memberIds) {
            const old = before.find(e => e.memberIds.includes(id));
            if (old) oldHomes.set(id, old.id);
        }

        const saved = editor?.mode === "edit"
            ? updateCohabEntry(editor.entry.id, input)
            : createCohabEntry(input);
        setEditor(null);

        if (saved) {
            const survivors = new Set(loadCohabEntries().map(e => e.id));
            const orphanIds = [...new Set(oldHomes.values())].filter(id => !survivors.has(id) && id !== saved.id);
            const sourceId = orphanIds.find(id => oldHomes.get(input.memberIds[0] ?? "") === id) ?? orphanIds[0];
            if (sourceId) void adoptDwellingData(cohabLayoutKey(sourceId), cohabLayoutKey(saved.id));
        }
        void refreshEntries();
    }

    async function handleRemoveEntry(entry: CohabEntry) {
        await dropLayout(entry);
        deleteCohabEntry(entry.id);
        setConfirmRemove(null);
        void refreshEntries();
    }

    return (
        <div className="dw-cohab-page">
            <div className="dwelling-header">
                <button className="dw-back" onClick={onBack} aria-label="返回"><ChevronLeft size={18} /></button>
                <h1 className="dw-title-wide">共同居所<span className="dw-title-en">TOGETHER</span></h1>
                <button className="dw-back dw-header-round" onClick={() => setEditor({ mode: "create" })} title="新增共同居所" aria-label="新增共同居所">
                    <Plus size={16} />
                </button>
            </div>

            {error && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setError(null)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">生成失败</div>
                        <div className="dw-confirm-msg dw-error-msg">{error}</div>
                        <div className="dw-confirm-actions">
                            <button className="dw-confirm-btn" onClick={() => setError(null)}>知道了</button>
                        </div>
                    </div>
                </div>
            )}

            {entries.length === 0 && (
                <div className="dwelling-empty">
                    <span>还没有共同居所<br />把住在一起的角色归到一处，生成同一个家</span>
                    <button className="dwelling-generate-btn" onClick={() => setEditor({ mode: "create" })}>
                        <Plus size={16} />新增共同居所
                    </button>
                </div>
            )}

            {entries.length > 0 && (
                <div className="dw-cohab-list">
                    {entries.map(entry => {
                        const members = membersOf(entry);
                        const isBusy = generatingId === entry.id;
                        const ready = Boolean(hasLayout[entry.id]);
                        return (
                            <div className="dw-cohab-card" key={entry.id}>
                                <div className="dw-cohab-card-head">
                                    {renameId === entry.id ? (
                                        <input
                                            className="dw-cohab-name-input"
                                            value={renameValue}
                                            autoFocus
                                            maxLength={24}
                                            onChange={e => setRenameValue(e.target.value)}
                                            onBlur={commitRename}
                                            onKeyDown={e => {
                                                if (e.key === "Enter") commitRename();
                                                if (e.key === "Escape") setRenameId(null);
                                            }}
                                        />
                                    ) : (
                                        <button className="dw-cohab-name" onClick={() => startRename(entry)} title="点击改名">
                                            {entry.name}<Pencil size={11} />
                                        </button>
                                    )}
                                    <span className="dw-cohab-state" data-ready={ready ? "true" : undefined}>
                                        {isBusy ? "生成中…" : ready ? "已生成" : "未生成"}
                                    </span>
                                </div>

                                {entry.address && (
                                    <div className="dw-cohab-address">{entry.address}</div>
                                )}

                                <div className="dw-cohab-members">
                                    {members.map(m => (
                                        <button
                                            key={m.id}
                                            className="dwelling-char-chip dw-cohab-member"
                                            onClick={() => onEnterCharacter(m.id)}
                                            title={`进入 ${m.name} 的栖所`}
                                        >
                                            <span className="dw-chip-zh">{m.name}</span>
                                        </button>
                                    ))}
                                    {members.length === 0 && <span className="dw-cohab-hint">成员角色都没了</span>}
                                </div>

                                {members.length > 1 && (
                                    <div className="dw-cohab-note">
                                        共住 {members.length} 人 · 生成与刷新都作用于同一个家
                                    </div>
                                )}

                                <div className="dw-cohab-actions">
                                    <button
                                        className="dw-cohab-btn"
                                        onClick={() => void handleGenerate(entry, ready ? "items" : "full")}
                                        disabled={isBusy || members.length === 0}
                                        title={ready ? "保持房间与家具，只更新屋里物品" : "生成完整住所布局"}
                                    >
                                        {ready ? <RefreshCw size={13} /> : <Wand2 size={13} />}
                                        {ready ? "刷新物品" : "生成住所"}
                                    </button>
                                    <button
                                        className="dw-cohab-btn"
                                        onClick={() => setConfirmRebuild(entry)}
                                        disabled={isBusy || !ready}
                                    >
                                        <Wand2 size={13} />重建
                                    </button>
                                    <button
                                        className="dw-cohab-btn"
                                        onClick={() => setEditor({ mode: "edit", entry })}
                                        disabled={isBusy}
                                    >
                                        <Users size={13} />成员
                                    </button>
                                    <button
                                        className="dw-cohab-btn dw-cohab-btn-danger"
                                        onClick={() => setConfirmRemove(entry)}
                                        disabled={isBusy}
                                    >
                                        <Trash2 size={13} />删除
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                    <div className="dw-cohab-tip">
                        同住的成员在各自栖所里看到的是同一个家；成员页里刷新只会改动屋里的物品，布局统一在这里维护。
                    </div>
                </div>
            )}

            {editor && (
                <CohabEditor
                    characters={characters}
                    entries={entries}
                    initial={editor.mode === "edit" ? editor.entry : undefined}
                    onCancel={() => setEditor(null)}
                    onSubmit={handleEditorSubmit}
                />
            )}

            {confirmRebuild && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setConfirmRebuild(null)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">重建共同居所</div>
                        <div className="dw-confirm-msg">
                            会重新生成「{confirmRebuild.name}」的全部房间、家具和物品<br />
                            已有的房间图和探索过的物品会一起清掉
                        </div>
                        <div className="dw-confirm-actions">
                            <button className="dw-confirm-btn dw-confirm-btn-cancel" onClick={() => setConfirmRebuild(null)}>再想想</button>
                            <button className="dw-confirm-btn dw-confirm-btn-danger" onClick={() => { const entry = confirmRebuild; setConfirmRebuild(null); void handleGenerate(entry, "full"); }}>重建</button>
                        </div>
                    </div>
                </div>
            )}

            {confirmRemove && (
                <div className="dw-confirm-overlay">
                    <div className="dw-confirm-shade" onClick={() => setConfirmRemove(null)} />
                    <div className="dw-confirm-card">
                        <div className="dw-confirm-title">要拆掉这个家吗？</div>
                        <div className="dw-confirm-msg">
                            「{confirmRemove.name}」的共同居所设定和已生成的布局都会消失<br />
                            成员角色本身不受影响，各自回到独居状态
                        </div>
                        <div className="dw-confirm-actions">
                            <button className="dw-confirm-btn dw-confirm-btn-cancel" onClick={() => setConfirmRemove(null)}>再想想</button>
                            <button className="dw-confirm-btn dw-confirm-btn-danger" onClick={() => void handleRemoveEntry(confirmRemove)}>解散</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ── 居所设定表单（新增 / 编辑成员） ──────────────

function CohabEditor({
    characters,
    entries,
    initial,
    onSubmit,
    onCancel,
}: {
    characters: Character[];
    entries: CohabEntry[];
    initial?: CohabEntry;
    onSubmit: (input: { name: string; address: string; memberIds: string[]; generatorCharId?: string }) => void;
    onCancel: () => void;
}) {
    const [name, setName] = useState(initial?.name ?? "");
    const [address, setAddress] = useState(initial?.address ?? "");
    const [memberIds, setMemberIds] = useState<string[]>(initial?.memberIds ?? []);
    const [generatorCharId, setGeneratorCharId] = useState<string | undefined>(initial?.generatorCharId);

    /** 角色已被别的居所占用时不允许重复选择（一个角色只能住一个家） */
    function occupiedBy(charId: string): CohabEntry | null {
        return entries.find(e => e.id !== initial?.id && e.memberIds.includes(charId)) ?? null;
    }

    function toggle(charId: string) {
        if (occupiedBy(charId)) return;
        setMemberIds(prev => prev.includes(charId) ? prev.filter(id => id !== charId) : [...prev, charId]);
    }

    function submit() {
        if (memberIds.length === 0) return;
        onSubmit({
            name: name.trim(),
            address: address.trim(),
            memberIds,
            generatorCharId: generatorCharId && memberIds.includes(generatorCharId) ? generatorCharId : memberIds[0],
        });
    }

    const effectiveGenerator = generatorCharId && memberIds.includes(generatorCharId) ? generatorCharId : memberIds[0];

    return (
        <div className="dw-confirm-overlay">
            <div className="dw-confirm-shade" onClick={onCancel} />
            <div className="dw-confirm-card dw-cohab-editor" role="dialog" aria-modal="true">
                <div className="dw-confirm-title">{initial ? "编辑共同居所" : "新增共同居所"}</div>

                <label className="dw-cohab-field">
                    <span>居所名称</span>
                    <input
                        className="dw-cohab-input"
                        value={name}
                        maxLength={24}
                        placeholder="比如：合租公寓"
                        autoFocus
                        onChange={e => setName(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") submit(); }}
                    />
                </label>

                <label className="dw-cohab-field">
                    <span>家庭地址（可选）</span>
                    <input
                        className="dw-cohab-input"
                        value={address}
                        maxLength={80}
                        placeholder="可留空，比如：上海市静安区 xx 路 12 号 5 楼"
                        onChange={e => setAddress(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") submit(); }}
                    />
                </label>

                <div className="dw-cohab-field">
                    <span>同住角色</span>
                    <div className="dw-cohab-picks">
                        {characters.map(c => {
                            const occupied = occupiedBy(c.id);
                            const active = memberIds.includes(c.id);
                            return (
                                <button
                                    key={c.id}
                                    className="dw-cohab-pick"
                                    data-active={active ? "true" : undefined}
                                    data-disabled={occupied ? "true" : undefined}
                                    disabled={Boolean(occupied)}
                                    onClick={() => toggle(c.id)}
                                    title={occupied ? `已住在「${occupied.name}」` : undefined}
                                >
                                    <span>{c.name}</span>
                                    {active && <Check size={12} />}
                                    {occupied && <small>已在{occupied.name}</small>}
                                </button>
                            );
                        })}
                        {characters.length === 0 && <span className="dw-cohab-hint">还没有角色，先去创建一个吧</span>}
                    </div>
                </div>

                {memberIds.length > 1 && (
                    <div className="dw-cohab-field">
                        <span>生成用角色（决定这个家的生成视角与 API 预设）</span>
                        <div className="dw-cohab-picks">
                            {memberIds.map(id => {
                                const c = characters.find(x => x.id === id);
                                if (!c) return null;
                                return (
                                    <button
                                        key={id}
                                        className="dw-cohab-pick"
                                        data-active={effectiveGenerator === id ? "true" : undefined}
                                        onClick={() => setGeneratorCharId(id)}
                                    >
                                        <span>{c.name}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                )}

                <div className="dw-confirm-actions">
                    <button className="dw-confirm-btn dw-confirm-btn-cancel" onClick={onCancel}>取消</button>
                    <button className="dw-confirm-btn" disabled={memberIds.length === 0} onClick={submit}>保存</button>
                </div>
            </div>
        </div>
    );
}
