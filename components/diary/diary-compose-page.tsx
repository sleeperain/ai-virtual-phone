"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Camera, ChevronDown, ChevronLeft, List, ListChecks, Quote, Strikethrough } from "lucide-react";

import type { Character } from "@/lib/character-types";
import type {
  DiaryEntry,
  DiaryEntryAuthorType,
  DiaryEntryBlock,
  DiaryEntryVisibility,
} from "@/lib/diary-entry-types";

export type ComposeTarget =
  | { mode: "create"; characterId: string; authorType: DiaryEntryAuthorType }
  | { mode: "edit"; entry: DiaryEntry };

export type ComposeSaveInput = {
  characterId: string;
  authorType?: DiaryEntryAuthorType;
  username: string;
  title: string;
  mood: string;
  weather: string;
  tags: string[];
  signature: string;
  visibility: DiaryEntryVisibility;
  visibleTo: string[];
  blocks: DiaryEntryBlock[];
};

type DraftBlock = { localId: string } & DiaryEntryBlock;

const DIARY_VISIBILITY_LABELS: Record<DiaryEntryVisibility, string> = {
  private: "私密",
  public: "公开",
  partial: "仅部分人可见",
};

function makeLocalId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `b_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function toDraftBlocks(blocks: DiaryEntryBlock[]): DraftBlock[] {
  return blocks.map(block => ({ localId: makeLocalId(), ...block }));
}

function stripDraftBlocks(blocks: DraftBlock[]): DiaryEntryBlock[] {
  return blocks.map(({ localId: _localId, ...block }) => block as DiaryEntryBlock);
}

function makeEmptyBlock(type: DiaryEntryBlock["type"]): DraftBlock {
  const localId = makeLocalId();
  if (type === "quote") return { localId, type, text: "" };
  if (type === "correction") return { localId, type, text: "", replacement: "" };
  if (type === "todo") return { localId, type, items: [{ text: "", done: false }] };
  if (type === "bullet") return { localId, type, items: [""] };
  if (type === "image") return { localId, type, caption: "", description: "" };
  return { localId, type: "paragraph", text: "" };
}

function draftBlockHasContent(block: DiaryEntryBlock): boolean {
  if (block.type === "paragraph" || block.type === "quote") return block.text.trim().length > 0;
  if (block.type === "correction") return block.text.trim().length > 0 || (block.replacement ?? "").trim().length > 0;
  if (block.type === "image") return block.description.trim().length > 0;
  if (block.type === "todo") return block.items.some(item => item.text.trim().length > 0);
  if (block.type === "bullet") return block.items.some(item => item.trim().length > 0);
  return false;
}

type SentenceSpan = { text: string; start: number; end: number };

/** 按句号 / 问号 / 叹号 / 分号 / 换行切句，并记住每句在原文里的起止位置 */
function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ("。！？；!?;\n".includes(text[i])) {
      spans.push({ text: text.slice(start, i + 1), start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < text.length) spans.push({ text: text.slice(start), start, end: text.length });
  if (spans.length === 0) spans.push({ text, start: 0, end: text.length });
  return spans;
}

/** 随内容自动长高的多行输入，输入时页面不会跳 */
function AutoTextarea({ value, placeholder, className, onChange, onFocus, onCursor }: {
  value: string;
  placeholder: string;
  className: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
  /** 光标/选区变化时回报位置，用来判断「引用」要作用在哪一句 */
  onCursor?: (pos: number) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  useLayoutEffect(resize, [resize, value]);
  useEffect(() => {
    // 字体加载完高度会变，重新量一次
    const id = window.setTimeout(resize, 80);
    return () => window.clearTimeout(id);
  }, [resize]);
  return (
    <textarea
      ref={ref}
      className={className}
      value={value}
      placeholder={placeholder}
      onChange={event => {
        onChange(event.target.value);
        onCursor?.(event.target.selectionStart);
      }}
      onFocus={onFocus}
      onSelect={event => onCursor?.((event.target as HTMLTextAreaElement).selectionStart)}
      rows={1}
    />
  );
}

/**
 * 写日记 / 编辑日记：整页编辑器（不再是弹窗）。
 * 顶部栏复用详情页那套（返回 + 居中标题）；标题一行、正文接在下面、底部一条工具栏。
 * 正文按「块」存（段落 / 引用 / 涂改 / 待办 / 要点 / 配图），但视觉上连成一篇连续的文章。
 */
export function DiaryComposePage({ target, characters, defaultSignature, onSave, onBack }: {
  target: ComposeTarget;
  characters: Character[];
  /** 「用户设置 → 署名」里配的署名（没配就用当前账号名） */
  defaultSignature: string;
  onSave: (input: ComposeSaveInput, editingId?: string) => void;
  onBack: () => void;
}) {
  const editingEntry = target.mode === "edit" ? target.entry : null;
  const characterId = target.mode === "edit" ? target.entry.characterId : target.characterId;
  const authorType: DiaryEntryAuthorType = editingEntry ? editingEntry.authorType : target.authorType;

  const [title, setTitle] = useState(editingEntry?.title ?? "");
  const [draftBlocks, setDraftBlocks] = useState<DraftBlock[]>(() =>
    editingEntry && editingEntry.blocks.length > 0 ? toDraftBlocks(editingEntry.blocks) : [makeEmptyBlock("paragraph")]
  );
  const [visibility, setVisibility] = useState<DiaryEntryVisibility>(editingEntry?.visibility ?? "private");
  const [visibleTo, setVisibleTo] = useState<string[]>(editingEntry?.visibleTo ?? []);
  const [permissionOpen, setPermissionOpen] = useState(false);
  // 心情 / 天气 / 标签：标题分割线下方、正文上方那两行，编辑旧日记时带出原值
  const [mood, setMood] = useState(editingEntry?.mood ?? "");
  const [weather, setWeather] = useState(editingEntry?.weather ?? "");
  // 标签在界面上是一行文字，存的时候再拆成数组
  const [tagsInput, setTagsInput] = useState((editingEntry?.tags ?? []).join("、"));
  /** 光标现在在哪一块里：底部工具都以这一块为基准 */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  /** 最近一次光标位置：取消引用时只作用在这一句上 */
  const cursorRef = useRef<{ blockId: string; pos: number } | null>(null);

  const canSave = Boolean(title.trim()) || draftBlocks.some(draftBlockHasContent);

  const updateBlock = useCallback((localId: string, patch: Partial<DiaryEntryBlock>) => {
    setDraftBlocks(blocks => blocks.map(block => (block.localId === localId ? { ...block, ...patch } as DraftBlock : block)));
  }, []);

  const removeBlock = useCallback((localId: string) => {
    setDraftBlocks(blocks => {
      const rest = blocks.filter(block => block.localId !== localId);
      // 至少留一块能写的地方，全删光就补一个空段落
      return rest.length > 0 ? rest : [makeEmptyBlock("paragraph")];
    });
  }, []);

  /** 光标所在的块；没聚焦时用最后一块 */
  const anchorId = useCallback(
    () => focusedId ?? draftBlocks[draftBlocks.length - 1]?.localId ?? null,
    [draftBlocks, focusedId],
  );

  /** 在光标所在块的下方插入新块 */
  const insertAfterAnchor = useCallback((block: DraftBlock) => {
    setDraftBlocks(blocks => {
      const anchor = focusedId;
      const index = blocks.findIndex(item => item.localId === anchor);
      const at = index < 0 ? blocks.length : index + 1;
      return [...blocks.slice(0, at), block, ...blocks.slice(at)];
    });
    setFocusedId(block.localId);
  }, [focusedId]);

  // 涂改：光标下方单独开两行（原文 / 改成），第一行右侧「取消」
  const insertCorrection = useCallback(() => insertAfterAnchor(makeEmptyBlock("correction")), [insertAfterAnchor]);
  // 配图：光标下方插入一个方框
  const insertImage = useCallback(() => insertAfterAnchor(makeEmptyBlock("image")), [insertAfterAnchor]);

  /** 光标所在那段变成待办：行首出现勾选框，原有文字带过去；已经是待办就再加一行 */
  const makeTodo = useCallback(() => {
    const anchor = anchorId();
    setDraftBlocks(blocks => blocks.map(block => {
      if (block.localId !== anchor) return block;
      if (block.type === "todo") return { ...block, items: [...block.items, { text: "", done: false }] };
      const text = block.type === "paragraph" || block.type === "quote" ? block.text : "";
      return { localId: block.localId, type: "todo", items: [{ text, done: false }] } as DraftBlock;
    }));
  }, [anchorId]);

  /** 光标所在那段变成要点：行首一个实心圆点 */
  const makeBullet = useCallback(() => {
    const anchor = anchorId();
    setDraftBlocks(blocks => blocks.map(block => {
      if (block.localId !== anchor) return block;
      if (block.type === "bullet") return { ...block, items: [...block.items, ""] };
      const text = block.type === "paragraph" || block.type === "quote" ? block.text : "";
      return { localId: block.localId, type: "bullet", items: [text] } as DraftBlock;
    }));
  }, [anchorId]);

  /**
   * 引用：普通段落点一下整段变成引用，之后输入的字都带下划线；
   * 再点一次只取消光标所在的那一句，同一个引用里的其他句子仍然是引用。
   */
  const toggleQuote = useCallback(() => {
    const anchor = anchorId();
    const index = draftBlocks.findIndex(block => block.localId === anchor);
    if (index < 0) return;
    const block = draftBlocks[index];

    if (block.type === "paragraph") {
      const quoted: DraftBlock = { localId: block.localId, type: "quote", text: block.text };
      setDraftBlocks(blocks => blocks.map(item => (item.localId === anchor ? quoted : item)));
      return;
    }
    if (block.type !== "quote") return;

    // 光标在哪个句子里就取消哪一句；拿不到光标（比如用键盘切过来）就当在末尾
    const cursor = cursorRef.current?.blockId === anchor ? cursorRef.current.pos : block.text.length;
    const sentences = splitSentences(block.text);
    const hit = sentences.find(item => cursor >= item.start && cursor <= item.end) ?? sentences[sentences.length - 1];
    // 这一句是空的：整段退回普通段落（否则中间会留一个空段）
    if (!hit || hit.text.trim().length === 0) {
      const plain: DraftBlock = { localId: block.localId, type: "paragraph", text: block.text };
      setDraftBlocks(blocks => blocks.map(item => (item.localId === anchor ? plain : item)));
      return;
    }

    // 拆成 前句（仍是引用）+ 这一句（转普通段落）+ 后句（仍是引用）
    const pieces: DraftBlock[] = [];
    const head = block.text.slice(0, hit.start);
    const tail = block.text.slice(hit.end);
    if (head.trim().length > 0) pieces.push({ localId: makeLocalId(), type: "quote", text: head });
    pieces.push({ localId: block.localId, type: "paragraph", text: hit.text });
    if (tail.trim().length > 0) pieces.push({ localId: makeLocalId(), type: "quote", text: tail });

    setDraftBlocks(blocks => [...blocks.slice(0, index), ...pieces, ...blocks.slice(index + 1)]);
    cursorRef.current = { blockId: block.localId, pos: hit.text.length };
  }, [anchorId, draftBlocks]);

  const anchorType = draftBlocks.find(block => block.localId === anchorId())?.type;
  const quoteActive = anchorType === "quote";

  /**
   * 待办 / 要点里某一行删空后再按退格：只删掉这一行；
   * 删到一行不剩才把整块退回普通段落，行首的勾选框 / 圆点一起消失。
   * （之前是把整块直接变段落，多行清单会连带丢掉其他行。）
   */
  const handleLineBackspace = useCallback((blockId: string, index: number) => {
    setDraftBlocks(blocks => blocks.map(block => {
      if (block.localId !== blockId) return block;
      if (block.type === "todo") {
        const rest = block.items.filter((_, i) => i !== index);
        return rest.length > 0
          ? { ...block, items: rest }
          : { localId: block.localId, type: "paragraph", text: "" } as DraftBlock;
      }
      if (block.type === "bullet") {
        const rest = block.items.filter((_, i) => i !== index);
        return rest.length > 0
          ? { ...block, items: rest }
          : { localId: block.localId, type: "paragraph", text: "" } as DraftBlock;
      }
      return block;
    }));
  }, []);

  const handleSave = () => {
    if (!canSave) return;
    const blocks = stripDraftBlocks(draftBlocks.filter(draftBlockHasContent));
    onSave({
      characterId,
      authorType,
      // 署名和 ID 都在「用户设置 → 署名」里改，这里不再问
      username: editingEntry?.username ?? "",
      title: title.trim(),
      mood: mood.trim(),
      weather: weather.trim(),
      // 逗号、顿号、空格都当分隔符，只留非空的
      tags: tagsInput
        .split(/[,，、;；\s]+/)
        .map(item => item.trim())
        .filter(Boolean),
      signature: editingEntry?.signature ?? defaultSignature,
      visibility,
      visibleTo: visibility === "partial" ? visibleTo : [],
      blocks,
    }, editingEntry?.id);
  };

  const toggleVisibleTo = (id: string) => {
    setVisibleTo(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
  };

  return (
    <section className="diary-app diary-entry-app diary-compose-page">
      {/* 顶部栏：和详情页一样，左边返回、中间标题 */}
      <header className="diary-app-header diary-entry-header diary-detail-header">
        <button type="button" className="diary-icon-btn" onClick={onBack} aria-label="返回">
          <ChevronLeft size={20} />
        </button>
        <div>
          <h1>{editingEntry ? "编辑日记" : "写日记"}</h1>
        </div>
        <span className="diary-header-spacer" />
      </header>

      <div className="diary-compose-page-scroll">
        <div className="diary-compose-page-sheet">
          <input
            className="diary-compose-page-title"
            value={title}
            onChange={event => setTitle(event.target.value)}
            placeholder="标题（可选）"
            maxLength={80}
            aria-label="日记标题"
          />
          <div className="diary-compose-page-divider" aria-hidden="true" />

          {/* 分割线下方、正文上方：心情和天气同一行，标签单独一行，不加分割线 */}
          <div className="diary-compose-page-meta">
            <div className="diary-compose-page-meta-row is-pair">
              <label className="diary-compose-page-meta-field">
                <span className="diary-compose-page-meta-label">心情</span>
                <input
                  className="diary-compose-page-meta-input"
                  value={mood}
                  onChange={event => setMood(event.target.value)}
                  placeholder="可不填"
                  maxLength={20}
                  aria-label="心情"
                />
              </label>
              <label className="diary-compose-page-meta-field">
                <span className="diary-compose-page-meta-label">天气</span>
                <input
                  className="diary-compose-page-meta-input"
                  value={weather}
                  onChange={event => setWeather(event.target.value)}
                  placeholder="可不填"
                  maxLength={20}
                  aria-label="天气"
                />
              </label>
            </div>
            <div className="diary-compose-page-meta-row">
              <label className="diary-compose-page-meta-field">
                <span className="diary-compose-page-meta-label">标签</span>
                <input
                  className="diary-compose-page-meta-input"
                  value={tagsInput}
                  onChange={event => setTagsInput(event.target.value)}
                  placeholder="多个用逗号隔开"
                  maxLength={60}
                  aria-label="标签"
                />
              </label>
            </div>
          </div>

          <div className="diary-compose-page-body">
            {draftBlocks.map(block => {
              const setFocus = () => setFocusedId(block.localId);

              if (block.type === "paragraph" || block.type === "quote") {
                return (
                  <AutoTextarea
                    key={block.localId}
                    className={`diary-compose-page-line ${block.type === "quote" ? "is-quote" : ""}`}
                    value={block.text}
                    placeholder="写点什么..."
                    onChange={text => updateBlock(block.localId, { text })}
                    onFocus={setFocus}
                    onCursor={pos => { cursorRef.current = { blockId: block.localId, pos }; }}
                  />
                );
              }

              if (block.type === "correction") {
                return (
                  <div key={block.localId} className="diary-compose-page-correction" onFocusCapture={setFocus}>
                    <div className="diary-compose-page-correction-row">
                      <input
                        value={block.text}
                        onChange={event => updateBlock(block.localId, { text: event.target.value })}
                        placeholder="原文"
                        aria-label="涂改前的原句"
                      />
                    </div>
                    <input
                      value={block.replacement ?? ""}
                      onChange={event => updateBlock(block.localId, { replacement: event.target.value })}
                      placeholder="改成"
                      aria-label="涂改后的话"
                    />
                    {/* 「取消」和配图方框里的那颗放在同一个位置：块的右下角 */}
                    <button type="button" className="diary-compose-page-cancel" onClick={() => removeBlock(block.localId)}>
                      取消
                    </button>
                  </div>
                );
              }

              if (block.type === "todo") {
                return (
                  <div key={block.localId} className="diary-compose-page-list" onFocusCapture={setFocus}>
                    {block.items.map((item, index) => (
                      <div key={index} className="diary-compose-page-list-row">
                        <input
                          type="checkbox"
                          className="diary-compose-page-check"
                          checked={item.done}
                          aria-label="标记完成"
                          onChange={event => updateBlock(block.localId, {
                            items: block.items.map((entry, i) => (i === index ? { ...entry, done: event.target.checked } : entry)),
                          })}
                        />
                        <input
                          className="diary-compose-page-list-input"
                          value={item.text}
                          placeholder={index === 0 ? "待办" : ""}
                          onChange={event => updateBlock(block.localId, {
                            items: block.items.map((entry, i) => (i === index ? { ...entry, text: event.target.value } : entry)),
                          })}
                          onKeyDown={event => {
                            // 这一行已经空了再按退格：删掉这行（删光了整块退回普通段落）
                            if (event.key === "Backspace" && item.text.length === 0) {
                              event.preventDefault();
                              handleLineBackspace(block.localId, index);
                            }
                          }}
                        />
                      </div>
                    ))}
                  </div>
                );
              }

              if (block.type === "bullet") {
                return (
                  <div key={block.localId} className="diary-compose-page-list" onFocusCapture={setFocus}>
                    {block.items.map((item, index) => (
                      <div key={index} className="diary-compose-page-list-row">
                        {/* 行首那个 • ：实心圆 SVG，和正文同一个视觉重量 */}
                        <svg className="diary-compose-page-bullet" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                          <circle cx="7" cy="7" r="2.6" fill="currentColor" />
                        </svg>
                        <input
                          className="diary-compose-page-list-input"
                          value={item}
                          placeholder={index === 0 ? "要点" : ""}
                          onChange={event => updateBlock(block.localId, {
                            items: block.items.map((text, i) => (i === index ? event.target.value : text)),
                          })}
                          onKeyDown={event => {
                            if (event.key === "Backspace" && item.length === 0) {
                              event.preventDefault();
                              handleLineBackspace(block.localId, index);
                            }
                          }}
                        />
                      </div>
                    ))}
                  </div>
                );
              }

              return (
                <div key={block.localId} className="diary-compose-page-image" onFocusCapture={setFocus}>
                  <AutoTextarea
                    className="diary-compose-page-image-input"
                    value={block.description}
                    placeholder="描述这张想放的图片…"
                    onChange={description => updateBlock(block.localId, { description })}
                    onFocus={setFocus}
                  />
                  <button type="button" className="diary-compose-page-cancel" onClick={() => removeBlock(block.localId)}>
                    取消
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 底部栏：左边插入类工具，右边权限 + 发送 */}
      <div className="diary-compose-page-bar">
        <div className="diary-compose-page-tools">
          <button type="button" className="diary-compose-tool" onClick={insertCorrection} aria-label="涂改" title="涂改">
            <Strikethrough size={20} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`diary-compose-tool ${quoteActive ? "is-active" : ""}`}
            onClick={toggleQuote}
            aria-label="引用"
            aria-pressed={quoteActive}
            title="引用"
          >
            <Quote size={20} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button type="button" className="diary-compose-tool" onClick={makeTodo} aria-label="待办" title="待办">
            <ListChecks size={20} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button type="button" className="diary-compose-tool" onClick={makeBullet} aria-label="要点" title="要点">
            <List size={20} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button type="button" className="diary-compose-tool" onClick={insertImage} aria-label="配图" title="配图">
            <Camera size={20} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>

        <div className="diary-compose-page-actions">
          <div className="diary-hub-permission">
            <button
              type="button"
              className="diary-hub-permission-btn"
              onClick={() => setPermissionOpen(open => !open)}
              aria-haspopup="true"
              aria-expanded={permissionOpen}
            >
              {DIARY_VISIBILITY_LABELS[visibility]}
              <ChevronDown size={12} />
            </button>
            {permissionOpen ? (
              <>
                <div className="diary-hub-permission-backdrop" onClick={() => setPermissionOpen(false)} />
                <div className="diary-hub-permission-menu" role="menu">
                  {(Object.keys(DIARY_VISIBILITY_LABELS) as DiaryEntryVisibility[]).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={visibility === mode}
                      className={visibility === mode ? "is-active" : ""}
                      onClick={() => {
                        setVisibility(mode);
                        if (mode !== "partial") setPermissionOpen(false);
                      }}
                    >
                      {DIARY_VISIBILITY_LABELS[mode]}
                    </button>
                  ))}
                  {visibility === "partial" ? (
                    <div className="diary-hub-permission-people">
                      {characters.length === 0 ? (
                        <p>暂无角色可选</p>
                      ) : characters.map(character => (
                        <label key={character.id}>
                          <input
                            type="checkbox"
                            checked={visibleTo.includes(character.id)}
                            onChange={() => toggleVisibleTo(character.id)}
                          />
                          <span>{character.name}</span>
                        </label>
                      ))}
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
          <button type="button" className="diary-hub-send-btn" onClick={handleSave} disabled={!canSave}>
            发送
          </button>
        </div>
      </div>
    </section>
  );
}
