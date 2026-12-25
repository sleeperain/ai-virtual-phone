"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, X } from "lucide-react";
// 底部工具栏用 mdi 这套（和桌面图标同一套标准图形），不用手绘路径
import {
  mdiAccount,
  mdiCameraOutline,
  mdiFormatListBulleted,
  mdiFormatListChecks,
  mdiFormatQuoteClose,
  mdiFormatStrikethrough,
  mdiRobot,
  mdiSend,
} from "@mdi/js";

import type { Character } from "@/lib/character-types";
import type {
  DiaryEntry,
  DiaryEntryAuthorType,
  DiaryEntryBlock,
  DiaryEntryVisibility,
} from "@/lib/diary-entry-types";
import {
  DIARY_IMAGE_MAX_COUNT,
  checkDiaryImageFile,
  deleteDiaryImage,
  loadDiaryImages,
  probeDiaryImageStorage,
  saveDiaryImage,
} from "@/lib/diary-image-storage";
import { loadDiaryDefaultVisibilitySetting } from "@/lib/diary-entry-storage";
import { appToastId, showAppToast } from "@/lib/app-toast";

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

/**
 * 草稿块：localId 是本地的，previewUrl 只在上传过程中临时用。
 * 两个都不落库（保存前由 stripDraftBlocks 剥掉）。
 */
type DraftBlock = { localId: string; previewUrl?: string } & DiaryEntryBlock;

const DIARY_VISIBILITY_LABELS: Record<DiaryEntryVisibility, string> = {
  private: "私密",
  friends: "仅好友",
  partial: "仅部分人可见",
  public: "公开",
};

function makeLocalId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `b_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function toDraftBlocks(blocks: DiaryEntryBlock[]): DraftBlock[] {
  return blocks.map(block => ({ localId: makeLocalId(), ...block }));
}

function stripDraftBlocks(blocks: DraftBlock[]): DiaryEntryBlock[] {
  return blocks.map(({ localId: _localId, previewUrl: _previewUrl, ...block }) => block as DiaryEntryBlock);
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

/** 把一段文字包成指定类型的块（用到「这一句」的场景都走这里） */
function makeTextBlock(
  type: "paragraph" | "quote" | "todo" | "bullet",
  localId: string,
  text: string,
): DraftBlock {
  if (type === "paragraph") return { localId, type: "paragraph", text };
  if (type === "quote") return { localId, type: "quote", text };
  if (type === "todo") return { localId, type: "todo", items: [{ text, done: false }] };
  return { localId, type: "bullet", items: [text] };
}

function draftBlockHasContent(block: DiaryEntryBlock): boolean {
  if (block.type === "paragraph" || block.type === "quote") return block.text.trim().length > 0;
  if (block.type === "correction") return block.text.trim().length > 0 || (block.replacement ?? "").trim().length > 0;
  // 相册上传的图没有描述文字也算内容；描述型配图仍然要求写了描述
  if (block.type === "image") return Boolean(block.assetId) || block.description.trim().length > 0;
  if (block.type === "todo") return block.items.some(item => item.text.trim().length > 0);
  if (block.type === "bullet") return block.items.some(item => item.trim().length > 0);
  return false;
}

type SentenceSpan = { text: string; start: number; end: number };

/**
 * 按句号 / 问号 / 叹号 / 分号切句，并记住每句在原文里的起止位置。
 * 换行不当作句子边界（换行就不管了）。
 */
function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ("。！？；!?;".includes(text[i])) {
      spans.push({ text: text.slice(start, i + 1), start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < text.length) spans.push({ text: text.slice(start), start, end: text.length });
  if (spans.length === 0) spans.push({ text, start: 0, end: text.length });
  return spans;
}

/** 光标在哪一句上；没给光标位置就当成在末尾 */
function pickSentence(text: string, pos?: number): SentenceSpan {
  const spans = splitSentences(text);
  const at = typeof pos === "number" ? pos : text.length;
  return spans.find(item => at >= item.start && at <= item.end) ?? spans[spans.length - 1];
}

/** mdi 图标：24 格标准图形，纯色填充，尺寸跟字号一起缩放 */
function MdiIcon({ path, size = 22 }: { path: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/** 随内容自动长高的多行输入，输入时页面不会跳 */
function AutoTextarea({ value, placeholder, className, onChange, onFocus, onCursor, autoFocus }: {
  value: string;
  placeholder: string;
  className: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
  /** 光标/选区变化时回报位置，用来判断「引用」要作用在哪一句 */
  onCursor?: (pos: number) => void;
  /** 刚新建出来的空段落：挂上去就抢焦点，用户可以直接往下写 */
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  // 新插入的空段落直接聚焦，光标落在末尾（内容为空时就是开头）
  useEffect(() => {
    if (!autoFocus) return;
    const el = ref.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [autoFocus]);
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
export function DiaryComposePage({ target, characters, defaultSignature, userAvatar, onSave, onBack }: {
  target: ComposeTarget;
  characters: Character[];
  /** 「用户设置 → 署名」里配的署名（没配就用当前账号名） */
  defaultSignature: string;
  /** 当前账号的头像：作者是「我」时，标题左侧就显示它 */
  userAvatar?: string;
  onSave: (input: ComposeSaveInput, editingId?: string) => void;
  onBack: () => void;
}) {
  const editingEntry = target.mode === "edit" ? target.entry : null;
  const characterId = target.mode === "edit" ? target.entry.characterId : target.characterId;
  const authorType: DiaryEntryAuthorType = editingEntry ? editingEntry.authorType : target.authorType;

  // 标题左侧那枚圆形头像：作者是谁就显示谁（「我」用账号头像，TA 用角色头像）
  const authorCharacter = characters.find(item => item.id === characterId) ?? null;
  const authorIsMine = authorType === "user";
  const authorName = authorIsMine
    ? defaultSignature
    : (editingEntry?.characterName || authorCharacter?.name || "TA");
  const authorAvatar = authorIsMine ? (userAvatar ?? "") : (authorCharacter?.avatar ?? "");

  const [title, setTitle] = useState(editingEntry?.title ?? "");
  const [draftBlocks, setDraftBlocks] = useState<DraftBlock[]>(() =>
    editingEntry && editingEntry.blocks.length > 0 ? toDraftBlocks(editingEntry.blocks) : [makeEmptyBlock("paragraph")]
  );
  // 新写一篇：权限默认值取「用户设置 → 隐私 → 新日记默认权限」；
  // 编辑旧日记时用它自己原来的（含「仅部分人可见」勾的那些人）
  const [visibility, setVisibility] = useState<DiaryEntryVisibility>(
    editingEntry?.visibility ?? loadDiaryDefaultVisibilitySetting().visibility,
  );
  const [visibleTo, setVisibleTo] = useState<string[]>(
    editingEntry?.visibleTo ?? loadDiaryDefaultVisibilitySetting().visibleTo,
  );
  const [permissionOpen, setPermissionOpen] = useState(false);
  // 心情 / 天气 / 标签：标题分割线下方、正文上方那两行，编辑旧日记时带出原值
  const [mood, setMood] = useState(editingEntry?.mood ?? "");
  const [weather, setWeather] = useState(editingEntry?.weather ?? "");
  // 标签在界面上是一行文字，存的时候再拆成数组
  const [tagsInput, setTagsInput] = useState((editingEntry?.tags ?? []).join("、"));
  /** 光标现在在哪一块里：底部工具都以这一块为基准 */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  /** 刚新建的空段落 id：挂载后抢一次焦点，之后清掉 */
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
  /** 最近一次光标位置：引用 / 待办 / 要点都只作用在光标所在的这一句（清单里就是这一行） */
  const cursorRef = useRef<{ blockId: string; pos: number; lineIndex?: number } | null>(null);
  /** 配图按钮上方的小菜单（文字图片 / 手机相册上传） */
  const [imageMenuOpen, setImageMenuOpen] = useState(false);
  /** 相册上传：选图用的隐藏 input */
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  /** assetId → dataURL，本地预览用（和提交进条目的 assetId 是同一批） */
  const [uploadedImages, setUploadedImages] = useState<Record<string, string>>({});
  const [imageUploading, setImageUploading] = useState(false);
  /** 解码不出来的图（多为历史里没转码就存进来的 HEIC）：方格上标一句「加载失败」，别留白格子 */
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  /**
   * 素材库里读不到数据的 assetId。
   * 之前这些图在图片条里直接渲染成空白，用户既看不见也删不掉；
   * 现在单独标出来，并给一个「清理失效图片」的出口。
   */
  const [lostAssetIds, setLostAssetIds] = useState<Set<string>>(() => new Set());
  /** 编辑旧日记时，图片是否已经从素材库读回来过（读完才敢判断哪张是「丢了」） */
  const [imagesLoaded, setImagesLoaded] = useState(false);
  /**
   * 这张图彻底存不进去（格式解不开 / 本地存储写不进）时的原因，localId → 文案。
   * 失败也把方格留在图片条里：之前是直接删掉占位块，用户看不到任何痕迹，
   * 反馈里就成了「压根没显示任何，也无从删起」。
   */
  const [uploadErrors, setUploadErrors] = useState<Record<string, string>>({});
  /** 正在全屏编辑的文字图片块 id；null = 没在编辑 */
  const [editingTextImageId, setEditingTextImageId] = useState<string | null>(null);
  /** 黑遮罩里的草稿文字 */
  const [textImageDraft, setTextImageDraft] = useState("");
  /** 进入编辑前这段文字原本是什么：点「取消」时用它判断要不要直接丢掉这个空方格 */
  const textImageOriginalRef = useRef("");

  // 编辑已有日记时，把里面已上传的图片读回来显示
  useEffect(() => {
    const ids = (editingEntry?.blocks ?? [])
      .filter((block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image")
      .map(block => block.assetId)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) {
      setImagesLoaded(true);
      return;
    }
    let cancelled = false;
    void loadDiaryImages(ids).then(map => {
      if (cancelled) return;
      setUploadedImages(prev => ({ ...prev, ...map }));
      // 库里读不到的记下来：这些是当初没转码就落库的坏记录（如 HEIC）
      setLostAssetIds(new Set(ids.filter(id => !map[id])));
      setImagesLoaded(true);
    });
    return () => { cancelled = true; };
  }, [editingEntry]);

  // 只有图片、没有文字也算有内容（之前 draftBlockHasContent 对只有 assetId 的图返回 false）
  const canSave = Boolean(title.trim()) || draftBlocks.some(draftBlockHasContent);

  /**
   * 正文第一行（第一个段落/引用块）的 id。
   * 「写点什么…」这句占位只挂在第一行上：后面每加一个空段落都重复一遍太吵，
   * 写完第一行之后正文本身也没有占位了。
   */
  const firstTextBlockId = draftBlocks.find(
    block => block.type === "paragraph" || block.type === "quote",
  )?.localId ?? null;

  const updateBlock = useCallback((localId: string, patch: Partial<DiaryEntryBlock> & { previewUrl?: string }) => {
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

  /**
   * 文字图片：不再往正文里塞方框（排版上图片统一收在底部栏上方的图片条），
   * 只往草稿末尾挂一个空的图片块，然后直接进黑遮罩写文字。
   */
  const insertImage = useCallback(() => {
    // 文字图片不再插进正文流：先在图片条末尾放一个空方格，然后直接进黑遮罩写文字
    const image = makeEmptyBlock("image");
    setDraftBlocks(blocks => [...blocks, image]);
    textImageOriginalRef.current = "";
    setTextImageDraft("");
    setEditingTextImageId(image.localId);
  }, []);

  /** 现在这篇里已有的相册图片块数量（上限 9） */
  const uploadedImageBlocks = draftBlocks.filter(
    (block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image" && Boolean(block.assetId),
  );

  /**
   * 相册上传：压缩后存进素材库，再按顺序追加图片块。
   * 压缩逻辑完全复用朋友圈那套（saveDiaryImage → theme-storage），
   * 所以设置里的自动压缩清理也会一并覆盖这些图。
   */
  const handleAlbumPick = useCallback(async (files: File[] | null) => {
    if (!files || files.length === 0) return;
    const room = DIARY_IMAGE_MAX_COUNT - uploadedImageBlocks.length;
    if (room <= 0) {
      // 统一走 lib/app-toast：之前用的 global-notice 事件没有任何宿主监听，
      // 提示全被吞了，用户只能看到「什么反应都没有」
      showAppToast({ id: appToastId("diary-image"), text: `一篇日记最多 ${DIARY_IMAGE_MAX_COUNT} 张图片` });
      return;
    }
    const picked = files.slice(0, room);
    const invalid = picked.map(checkDiaryImageFile).find(Boolean);
    if (invalid) {
      showAppToast({ id: appToastId("diary-image"), text: invalid });
      return;
    }

    // 顺手探一下本地素材库：不通就给个预警，但不阻断上传。
    // 阻断会让「探测本身误判」变成又一次「点了完全没反应」，
    // 真正的失败后面每张图都会各自报错，信息不会丢。
    const storageProblem = await probeDiaryImageStorage();
    if (storageProblem) {
      showAppToast({
        id: appToastId("diary-image"),
        text: `本地素材库可能写不进去：${storageProblem}。仍会尝试上传`,
        duration: 5000,
      });
    }

    // 先把方格 + 本地预览（blob URL）挂上去：选完立刻能看到图，
    // 压缩入库再慢慢做。之前是等压缩完才插块，大图要等好几秒，看着像「上传失败」。
    const pending = picked.map(file => ({
      file,
      localId: makeLocalId(),
      previewUrl: URL.createObjectURL(file),
    }));
    setDraftBlocks(blocks => [
      ...blocks,
      ...pending.map(item => ({
        localId: item.localId,
        type: "image" as const,
        description: "",
        previewUrl: item.previewUrl,
      })),
    ]);

    setImageUploading(true);
    let failed = 0;
    let firstError = "";
    try {
      // 逐张处理：一张失败不影响其它张
      for (const item of pending) {
        try {
          const { assetId, dataUrl } = await saveDiaryImage(item.file);
          setUploadedImages(prev => ({ ...prev, [assetId]: dataUrl }));
          // 转码好了：清掉占位期间可能记下的失败标记，让方格重新去加载这张图
          setFailedImages(prev => {
            if (!prev[item.localId]) return prev;
            const next = { ...prev };
            delete next[item.localId];
            return next;
          });
          // 入库完成：方格从 blob 预览切成素材库里那份压缩图
          setDraftBlocks(blocks => blocks.map(block => {
            if (block.localId !== item.localId) return block;
            const { previewUrl: _used, ...rest } = block;
            return { ...rest, assetId } as DraftBlock;
          }));
        } catch (error) {
          failed += 1;
          if (!firstError) firstError = error instanceof Error ? error.message : String(error);
          console.warn("[DiaryCompose] 图片保存失败:", error);
          // 这张存不进去：方格留着并标出「上传失败」，让用户看得见也删得掉。
          // 之前这里直接把块删了，界面恢复原样，用户完全无从察觉发生了什么。
          setUploadErrors(prev => ({
            ...prev,
            [item.localId]: error instanceof Error ? error.message : "上传失败",
          }));
          setDraftBlocks(blocks => blocks.map(block => {
            if (block.localId !== item.localId) return block;
            // 这个 blob 预览本来就解不出来，清掉免得一直转圈
            const { previewUrl: _broken, ...rest } = block;
            return rest as DraftBlock;
          }));
        } finally {
          // 等这一轮渲染换成 dataURL 之后再回收 blob URL
          window.setTimeout(() => URL.revokeObjectURL(item.previewUrl), 2000);
        }
      }
    } finally {
      setImageUploading(false);
    }

    if (failed > 0) {
      showAppToast({
        id: appToastId("diary-image"),
        text: failed === pending.length
          ? `图片保存失败${firstError ? `：${firstError}` : "，请重试"}`
          : `${failed} 张图片没能保存，其余已经加进来了`,
        // 失败原因通常较长，多留一会儿让用户看清
        duration: 4200,
      });
    }
  }, [uploadedImageBlocks.length]);

  /** 删掉一张图片（上传图只从这篇里移除，素材由媒体维护在无引用时回收） */
  const removeUploadedImage = useCallback((localId: string) => {
    setDraftBlocks(blocks => {
      const rest = blocks.filter(block => block.localId !== localId);
      return rest.length > 0 ? rest : [makeEmptyBlock("paragraph")];
    });
    // 连同这一格的失败原因一起清掉，别留着影响下次复用
    setUploadErrors(prev => {
      if (!prev[localId]) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
  }, []);

  /** 图片条里的全部图片块（上传图 + 文字图），顺序即添加顺序 */
  const imageBlocks = draftBlocks.filter(
    (block): block is Extract<DiaryEntryBlock, { type: "image" }> => block.type === "image",
  );

  /**
   * 图片条里有没有坏格子（决定要不要显示清理入口）。
   * 三种都算：上传直接失败（没有 assetId，只有 uploadErrors）、库里读不到、
   * 库里有但解不出来。漏掉第一种的话，失败格会一直留在图片条里清不掉。
   */
  const hasInvalidImages = imageBlocks.some(block => {
    if (uploadErrors[block.localId]) return true;
    if (!block.assetId) return false;
    if (lostAssetIds.has(block.assetId)) return true;
    return Boolean(failedImages[block.localId]);
  });

  /**
   * 最近一次上传失败的原因，直接印在图片条上方。
   * toast 依赖宿主组件挂载，万一没挂上就什么都看不到；
   * 这条文字写在页面里，一定能看见，也方便直接截图反馈。
   */
  const uploadErrorText = Object.values(uploadErrors)[0] ?? "";

  /**
   * 一次性清掉失效的图片格子：这些图本来也显示不出来，留着只会挡路。
   * 「加载失败」的那条在素材库里还留着一条坏记录，顺手一起删掉，别白占空间。
   */
  const removeInvalidImages = useCallback(() => {
    // 先在 updater 外面挑出要删的素材：updater 内部做副作用在严格模式下会跑两遍
    const brokenAssetIds = draftBlocks
      .filter(block => block.type === "image" && block.assetId && failedImages[block.localId])
      .map(block => (block as Extract<DiaryEntryBlock, { type: "image" }>).assetId)
      .filter((id): id is string => Boolean(id));

    setDraftBlocks(blocks => {
      const rest = blocks.filter(block => {
        if (block.type !== "image") return true;
        // 上传直接失败的格子：没有 assetId，靠 uploadErrors 认出来
        if (uploadErrors[block.localId]) return false;
        if (!block.assetId) return true;
        return !lostAssetIds.has(block.assetId) && !failedImages[block.localId];
      });
      return rest.length > 0 ? rest : [makeEmptyBlock("paragraph")];
    });

    // 失败格的错误文案也要一起清掉，否则同一个 localId 复用时状态会串
    setUploadErrors(prev => {
      const next = { ...prev };
      for (const block of draftBlocks) {
        if (next[block.localId]) delete next[block.localId];
      }
      return next;
    });

    // 库里有记录却显示不出来的，才是真占地方的那条；「丢失」的本来就没记录
    for (const assetId of brokenAssetIds) {
      void deleteDiaryImage(assetId).catch(() => undefined);
    }
  }, [draftBlocks, failedImages, lostAssetIds, uploadErrors]);

  const openTextImageEditor = useCallback((blockId: string) => {
    const block = draftBlocks.find(item => item.localId === blockId);
    if (!block || block.type !== "image") return;
    textImageOriginalRef.current = block.description;
    setTextImageDraft(block.description);
    setEditingTextImageId(blockId);
  }, [draftBlocks]);

  /** 黑遮罩「保存」：把文字写回这个图片块 */
  const saveTextImage = useCallback(() => {
    if (!editingTextImageId) return;
    updateBlock(editingTextImageId, { description: textImageDraft.trim() });
    setEditingTextImageId(null);
  }, [editingTextImageId, textImageDraft, updateBlock]);

  /** 黑遮罩「取消」：放弃这次的文字。本来就没写过的空方格直接丢掉，免得留个白格子 */
  const cancelTextImage = useCallback(() => {
    if (!editingTextImageId) return;
    if (!textImageOriginalRef.current.trim()) removeBlock(editingTextImageId);
    setEditingTextImageId(null);
  }, [editingTextImageId, removeBlock]);

  /** 点在正文区空白处（图片框下面、最后一段之后）：就在末尾补一个空段落并聚焦 */
  const appendParagraph = useCallback(() => {
    const last = draftBlocks[draftBlocks.length - 1];
    if (last && last.type === "paragraph" && last.text.trim().length === 0) {
      setFocusedId(last.localId);
      setPendingFocusId(last.localId);
      return;
    }
    const paragraph = makeEmptyBlock("paragraph");
    setDraftBlocks(blocks => [...blocks, paragraph]);
    setFocusedId(paragraph.localId);
    setPendingFocusId(paragraph.localId);
  }, [draftBlocks]);

  /**
   * 引用 / 待办 / 要点：三个工具都只作用在**光标所在的那一句**上（清单块里就是光标所在那一行）。
   * - 那一句还不是这个类型：拆出来变成这个类型，前后的句子原样留着；
   * - 已经是这个类型：只把这一句取消回普通段落，同一个块里别的句子不动。
   * 换行不算句子边界。
   */
  const applyLineKind = useCallback((kind: "quote" | "todo" | "bullet") => {
    const anchor = anchorId();
    const index = draftBlocks.findIndex(block => block.localId === anchor);
    if (index < 0) return;
    const block = draftBlocks[index];
    const cursor = cursorRef.current && cursorRef.current.blockId === anchor ? cursorRef.current : null;
    const targetType: "paragraph" | "quote" | "todo" | "bullet" = block.type === kind ? "paragraph" : kind;

    /** 用拆出来的几块替换掉原来那一块，焦点落在「这一句」上 */
    const replaceWith = (pieces: DraftBlock[], focusId: string, focusPos: number) => {
      setDraftBlocks(blocks => [...blocks.slice(0, index), ...pieces, ...blocks.slice(index + 1)]);
      setFocusedId(focusId);
      cursorRef.current = { blockId: focusId, pos: focusPos };
    };

    // ---- 段落 / 引用：按句切，只动光标那一句 ----
    if (block.type === "paragraph" || block.type === "quote") {
      const srcType = block.type;
      const pick = pickSentence(block.text, cursor?.pos);
      // 这一句是空的（比如新开的空段落）：整块直接换类型 / 退回段落
      if (pick.text.trim().length === 0) {
        const whole = makeTextBlock(targetType, block.localId, block.text);
        setDraftBlocks(blocks => blocks.map(item => (item.localId === anchor ? whole : item)));
        setFocusedId(block.localId);
        return;
      }
      const current = makeTextBlock(targetType, makeLocalId(), pick.text);
      const head = block.text.slice(0, pick.start);
      const tail = block.text.slice(pick.end);
      const pieces: DraftBlock[] = [];
      if (head.length > 0) pieces.push(makeTextBlock(srcType, makeLocalId(), head));
      pieces.push(current);
      if (tail.length > 0) pieces.push(makeTextBlock(srcType, makeLocalId(), tail));
      replaceWith(pieces, current.localId, pick.text.length);
      return;
    }

    // ---- 待办 / 要点：只动光标所在那一行 ----
    if (block.type === "todo") {
      const lineIndex = Math.min(Math.max(cursor?.lineIndex ?? 0, 0), Math.max(block.items.length - 1, 0));
      const lineText = block.items[lineIndex]?.text ?? "";
      const restItems = block.items.filter((_, i) => i !== lineIndex);
      const current = makeTextBlock(targetType, makeLocalId(), lineText);
      const restBlock: DraftBlock | null = restItems.length > 0
        ? { localId: makeLocalId(), type: "todo", items: restItems }
        : null;
      const pieces = restBlock
        ? (lineIndex > 0 ? [restBlock, current] : [current, restBlock])
        : [current];
      replaceWith(pieces, current.localId, lineText.length);
      return;
    }

    if (block.type === "bullet") {
      const lineIndex = Math.min(Math.max(cursor?.lineIndex ?? 0, 0), Math.max(block.items.length - 1, 0));
      const lineText = block.items[lineIndex] ?? "";
      const restItems = block.items.filter((_, i) => i !== lineIndex);
      const current = makeTextBlock(targetType, makeLocalId(), lineText);
      const restBlock: DraftBlock | null = restItems.length > 0
        ? { localId: makeLocalId(), type: "bullet", items: restItems }
        : null;
      const pieces = restBlock
        ? (lineIndex > 0 ? [restBlock, current] : [current, restBlock])
        : [current];
      replaceWith(pieces, current.localId, lineText.length);
      return;
    }

    // ---- 涂改 / 配图这种没字可切的块：在它下面插一个空块 ----
    insertAfterAnchor(makeEmptyBlock(kind));
  }, [anchorId, draftBlocks, insertAfterAnchor]);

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
      {/* 相册上传用的隐藏文件框：多选，最多 9 张 */}
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={event => {
          // 必须先把 FileList 快照成普通数组，再清 value。
          // 给 input.value 赋空串会清掉已选文件，FileList 跟着变空；
          // 之前传的是 FileList 引用，上传函数第一行就因为 length === 0 直接 return，
          // 于是不报错、不提示、界面毫无变化——「什么都没发生」的真凶就在这里。
          // （朋友圈那页没这毛病，因为它先取出了 File 对象本身再清 value。）
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void handleAlbumPick(files);
        }}
      />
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

      {/* 从标签行到底部栏之间整块区域都能点：点到空白就当「接着写正文」，末尾补一个空段落并聚焦。
          落在输入框、按钮、涂改/待办/要点/配图这些块本身上的点击不拦，走它们自己的逻辑 */}
      <div
        className="diary-compose-page-scroll"
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest(
            "input, textarea, button, label, "
            + ".diary-compose-page-title-row, .diary-compose-page-meta, "
            + ".diary-compose-page-correction, .diary-compose-page-list",
          )) return;
          appendParagraph();
        }}
      >
        <div className="diary-compose-page-sheet">
          {/* 标题这一行：最左侧是这条日记作者的圆形头像，右侧还是标题输入 */}
          <div className="diary-compose-page-title-row">
            <span className="diary-compose-page-avatar" aria-hidden="true">
              {authorAvatar
                ? <img src={authorAvatar} alt={authorName} draggable={false} />
                : authorIsMine ? <MdiIcon path={mdiAccount} size={18} /> : <MdiIcon path={mdiRobot} size={18} />}
            </span>
            <input
              className="diary-compose-page-title"
              value={title}
              onChange={event => setTitle(event.target.value)}
              placeholder="标题（可选）"
              maxLength={80}
              aria-label="日记标题"
            />
          </div>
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
              const setFocus = () => {
                setFocusedId(block.localId);
                setPendingFocusId(null);
              };

              // 图片不进正文流：文字图片和相册图片统一排在底部栏上方的图片条里
              if (block.type === "image") return null;

              if (block.type === "paragraph" || block.type === "quote") {
                return (
                  <AutoTextarea
                    key={block.localId}
                    className={`diary-compose-page-line ${block.type === "quote" ? "is-quote" : ""}`}
                    value={block.text}
                    placeholder={block.localId === firstTextBlockId ? "写点什么..." : ""}
                    onChange={text => updateBlock(block.localId, { text })}
                    onFocus={setFocus}
                    onCursor={pos => { cursorRef.current = { blockId: block.localId, pos }; }}
                    autoFocus={pendingFocusId === block.localId}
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
                          onSelect={event => {
                            // 记下光标在哪一行：待办 / 要点 / 引用都只作用这一行
                            cursorRef.current = {
                              blockId: block.localId,
                              pos: event.currentTarget.selectionStart ?? 0,
                              lineIndex: index,
                            };
                          }}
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
                          onSelect={event => {
                            cursorRef.current = {
                              blockId: block.localId,
                              pos: event.currentTarget.selectionStart ?? 0,
                              lineIndex: index,
                            };
                          }}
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

              return null;
            })}
          </div>
        </div>
      </div>

      {/* 图片条：所有图片（文字图片 + 相册上传）都排在这里——底部栏正上方，横向一行。
          方格右上角是「取消 / ×」，点了就把这张图从这篇日记里去掉。 */}
      {imageBlocks.length > 0 ? (
        <>
          {/* 失败原因直接印在图片条上方：不依赖 toast 宿主，一定能看见 */}
          {uploadErrorText ? (
            <p className="diary-compose-media-error">{uploadErrorText}</p>
          ) : null}
          <div className="diary-compose-media-strip">
          {imageBlocks.map(block => {
            // 相册图在入库前先挂一个 blob URL 占位，所以「有 previewUrl」也算照片而不是文字图。
            // 存失败的格子要显式排除掉，否则会被当成（可编辑的）文字图片。
            const uploadError = uploadErrors[block.localId];
            const isText = !block.assetId && !block.previewUrl && !uploadError;
            const src = block.assetId ? (uploadedImages[block.assetId] ?? "") : (block.previewUrl ?? "");
            // 素材库里压根没有这条记录：这是「丢了」的图，和「解码失败」不是一回事
            const isLost = Boolean(block.assetId) && imagesLoaded && lostAssetIds.has(block.assetId as string);
            const isBroken = Boolean(block.assetId) && Boolean(failedImages[block.localId]);
            return (
              <div key={block.localId} className="diary-compose-media-cell">
                <button
                  type="button"
                  className="diary-compose-media-thumb"
                  data-kind={isText ? "text" : "photo"}
                  data-state={uploadError ? "failed" : isText ? undefined : isLost ? "lost" : isBroken ? "broken" : undefined}
                  onClick={() => {
                    // 上传的图点开无意义；文字图片点方格进黑遮罩放大编辑
                    if (isText) openTextImageEditor(block.localId);
                  }}
                  aria-label={uploadError ? `上传失败：${uploadError}` : isText ? "编辑文字图片" : isLost || isBroken ? "这张图片已失效" : "已上传的图片"}
                >
                  {uploadError ? (
                    // 失败原因挂在 title 上：手机上长按/悬停也能看到完整文案
                    <span className="diary-compose-media-hint" title={uploadError}>上传失败</span>
                  ) : isText ? (
                    <span className="diary-compose-media-text">
                      {block.description.trim() || "输入文字"}
                    </span>
                  ) : src && !isBroken ? (
                    <img
                      src={src}
                      alt=""
                      draggable={false}
                      // 解码失败就在格子上说清楚，而不是一直空着让人以为还在加载
                      onError={() => setFailedImages(prev => ({ ...prev, [block.localId]: true }))}
                    />
                  ) : (
                    <span className="diary-compose-media-hint">
                      {/* 三种状态分开说：库里有记录但解不开 = 加载失败；
                          库里没有这条记录 = 图片已丢失；还在转码 = 处理中 */}
                      {isLost ? "图片已丢失" : isBroken ? "加载失败" : "处理中…"}
                    </span>
                  )}
                </button>
                {/* 移除按钮压在图片内部右上角，无底色无边框：文字图片是「取消」，相册图是「×」 */}
                <button
                  type="button"
                  className="diary-compose-media-remove"
                  data-kind={isText ? "text" : "photo"}
                  data-state={uploadError ? "failed" : isText ? undefined : isLost ? "lost" : isBroken ? "broken" : undefined}
                  onClick={() => removeUploadedImage(block.localId)}
                  aria-label={isText ? "取消这张文字图片" : "删除这张图片"}
                >
                  {isText ? "取消" : <X size={14} strokeWidth={2.4} />}
                </button>
              </div>
            );
          })}
          {/* 有失效图片时给一条出口：一键把「丢失 / 加载失败」的格子全去掉，不用一张张点 × */}
          {hasInvalidImages ? (
            <button
              type="button"
              className="diary-compose-media-cleanup"
              onClick={removeInvalidImages}
            >
              清理失效图片
            </button>
          ) : null}
          </div>
        </>
      ) : null}

      {/* 文字图片的全屏编辑：黑遮罩 + 白字，视觉沿用朋友圈那套全屏预览（MediaPreviewOverlay） */}
      {editingTextImageId && typeof document !== "undefined" ? createPortal(
        <div className="diary-text-image-overlay" onClick={cancelTextImage}>
          <textarea
            className="diary-text-image-input"
            value={textImageDraft}
            autoFocus
            placeholder="写点什么…"
            aria-label="文字图片内容"
            onClick={event => event.stopPropagation()}
            onChange={event => setTextImageDraft(event.target.value)}
          />
          <div className="diary-text-image-actions" onClick={event => event.stopPropagation()}>
            <button type="button" className="diary-text-image-btn" onClick={cancelTextImage}>
              取消
            </button>
            <button type="button" className="diary-text-image-btn" onClick={saveTextImage}>
              保存
            </button>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* 底部栏：左边插入类工具，右边权限 + 发送 */}
      <div className="diary-compose-page-bar">
        <div className="diary-compose-page-tools">
          <button type="button" className="diary-compose-tool" onClick={insertCorrection} aria-label="涂改" title="涂改">
            <MdiIcon path={mdiFormatStrikethrough} />
          </button>
          <button
            type="button"
            className={`diary-compose-tool ${quoteActive ? "is-active" : ""}`}
            onClick={() => applyLineKind("quote")}
            aria-label="引用"
            aria-pressed={quoteActive}
            title="引用"
          >
            <MdiIcon path={mdiFormatQuoteClose} />
          </button>
          <button
            type="button"
            className="diary-compose-tool"
            onClick={() => applyLineKind("todo")}
            aria-label="待办"
            title="待办"
          >
            <MdiIcon path={mdiFormatListChecks} />
          </button>
          <button
            type="button"
            className="diary-compose-tool"
            onClick={() => applyLineKind("bullet")}
            aria-label="要点"
            title="要点"
          >
            <MdiIcon path={mdiFormatListBulleted} />
          </button>
          {/* 配图：点了在按钮上方弹出两个选项（文字图片 / 手机相册上传）。
              弹层直接复用「日记权限」那套菜单 UI（diary-hub-permission-*）。 */}
          <div className="diary-hub-permission diary-compose-image-tool">
            <button
              type="button"
              className={`diary-compose-tool ${imageMenuOpen ? "is-active" : ""}`}
              onClick={() => setImageMenuOpen(open => !open)}
              aria-label="配图"
              aria-haspopup="true"
              aria-expanded={imageMenuOpen}
              title="配图"
            >
              <MdiIcon path={mdiCameraOutline} />
            </button>
            {imageMenuOpen ? (
              <>
                <div className="diary-hub-permission-backdrop" onClick={() => setImageMenuOpen(false)} />
                <div className="diary-hub-permission-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setImageMenuOpen(false);
                      insertImage();
                    }}
                  >
                    文字图片
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={imageUploading || uploadedImageBlocks.length >= DIARY_IMAGE_MAX_COUNT}
                    onClick={() => {
                      setImageMenuOpen(false);
                      albumInputRef.current?.click();
                    }}
                  >
                    {imageUploading ? "上传中…" : "手机相册上传"}
                  </button>
                </div>
              </>
            ) : null}
          </div>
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
          {/* 发送：绿色拟态按钮，文字左侧一个纸飞机（只这一页用，别处不动） */}
          <button
            type="button"
            className="diary-hub-send-btn diary-compose-send"
            onClick={handleSave}
            // 还有图片在压缩入库时不发：没入库的图不会被存进这篇日记
            disabled={!canSave || imageUploading}
          >
            <MdiIcon path={mdiSend} size={16} />
            发送
          </button>
        </div>
      </div>
    </section>
  );
}
