"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";

import { WidgetRenderer, WidgetToneProvider } from "@/components/widgets/widget-renderer";
import { WIDGET_SIZE_CELLS, type WidgetSize } from "@/lib/widget-types";
import {
  addLockWidget,
  canAddLockWidget,
  canPlaceAt,
  createDefaultLockWidgetEntries,
  getLockDiyCatalog,
  getLockWidgetCatalog,
  loadLockWidgetEntries,
  moveLockWidget,
  removeLockWidget,
  saveLockWidgetEntries,
  toWidgetInstances,
  type LockDiyCatalogEntry,
  type LockWidgetEntry,
} from "@/lib/lock-widgets";

/* ══════════════════════════════════════════
   锁屏上的组件区（4 列 × 4 行）

   两个用法（mode）：
   - "view"（默认）= 锁屏正式态：只看不能改。不响应长按、不可拖拽、
     组件内容是惰性的（不吃点击），手指划过就是上滑解锁。
   - "edit" = 外观 → 开屏动画 → 设置锁屏组件 的预览页：一直处于编辑态，
     可拖动换位置 / 增删，组件内容可点击（比如点文字组件弹窗改文案）。

   编辑交互：
   - 点一下组件 = 选中它：出虚线框 + × 删除按钮；点空白处取消选中
   - 选中后**再点一次**才触发组件自己的动作（弹窗改文字、弹出选图）
   - 按住组件拖动 → 拖影跟随手指，落到哪个格就在哪个格显示落点框
   - 松手合法就落位，兄弟组件用 FLIP 平滑让位（grid 行列本身不可过渡）

   组件渲染复用桌面 WidgetRenderer（view 态用 preview 跳过桌面网格定位），
   尺寸由外层 grid 的格子决定，不依赖桌面的 --slot-* 变量。
   ══════════════════════════════════════════ */

/** 超过这个位移才算"在拖"，避免轻点误触 */
const DRAG_THRESHOLD = 6;

type DragState = {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  element: HTMLElement;
  ghostW: number;
  ghostH: number;
  active: boolean;
  targetRow: number;
  targetCol: number;
};

/** 编辑态下由外面的「添加组件」按钮调用 openPicker 打开选择器 */
export type LockWidgetAreaHandle = {
  openPicker: () => void;
  /** 恢复默认：清掉全部自定义摆放，只留出厂那条「极简大号时钟」 */
  resetToDefault: () => void;
};

export const LockWidgetArea = forwardRef<
  LockWidgetAreaHandle,
  {
    /**
     * "view"（默认）= 锁屏正式态：只看不能改。
     * "edit" = 设置页的预览：一直编辑态，可拖动/增删，组件内容可点开编辑文字。
     */
    mode?: "view" | "edit";
    /**
     * 选择器挂到哪个节点里。预览是缩放渲染的（见 LockWidgetsSettingsPage），
     * 选择器留在里面会跟着缩小、位置也不对，所以传一个页面级的宿主节点，
     * 由它用 position:absolute 盖住整页。不传就原地渲染（固定定位，盖住整屏）。
     */
    pickerHost?: HTMLElement | null;
    /**
     * 预览页填当前预览背景的明暗（light/dark）。预览里没有桌面壁纸，
     * 组件靠采样 DOM 判不准，所以由外层直接告诉它。
     * 不填 = 组件自己判断（真实锁屏读锁屏的 data-tone，桌面采样壁纸）。
     */
    tone?: "light" | "dark";
  }
>(function LockWidgetArea({ mode = "view", pickerHost, tone }, ref) {
  const editing = mode === "edit";
  const [entries, setEntries] = useState<LockWidgetEntry[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [diyCatalog, setDiyCatalog] = useState<LockDiyCatalogEntry[]>([]);
  const [dropTarget, setDropTarget] = useState<{ row: number; col: number; rows: number; cols: number } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  /** 编辑态里当前被点中的组件：只有它显示 × 删除按钮。
      以前是所有组件一直抖 + 一直挂着 ×，太吵也不方便看。现在点一下才选中。 */
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const gridRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const entriesRef = useRef<LockWidgetEntry[]>([]);
  /** 刚拖完那一下松手浏览器还会补一个 click，吞掉它——
      否则拖完会被当成「点了一下」顺手选中（甚至弹出改文字的弹窗）。 */
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const loaded = loadLockWidgetEntries();
    setEntries(loaded);
    entriesRef.current = loaded;
  }, []);

  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  const widgets = useMemo(() => toWidgetInstances(entries), [entries]);

  const commit = useCallback((next: LockWidgetEntry[]) => {
    setEntries(next);
    entriesRef.current = next;
    saveLockWidgetEntries(next);
  }, []);

  /** 编辑态里组件自己改配置（文字组件弹窗点保存）就落库，和桌面同一套 onConfigChange */
  const handleWidgetConfigChange = useCallback((widgetId: string, config: Record<string, unknown>) => {
    const next = entriesRef.current.map((entry) => (
      entry.id === widgetId ? { ...entry, config } : entry
    ));
    commit(next);
  }, [commit]);

  /* ── FLIP：让位平滑。grid 行列不可过渡，靠 transform 补一段 ── */
  const flipRectsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) {
      flipRectsRef.current = new Map();
      return;
    }
    const gridRect = grid.getBoundingClientRect();
    const prev = flipRectsRef.current;
    const next = new Map<string, { x: number; y: number }>();
    const moved: HTMLElement[] = [];

    grid.querySelectorAll<HTMLElement>("[data-lock-flip-id]").forEach((el) => {
      const key = el.dataset.lockFlipId ?? "";
      if (!key) return;
      // 量之前清掉上一轮残留，避免量到动画中间值
      if (el.dataset.flipActive) {
        el.style.transition = "none";
        el.style.transform = "";
        delete el.dataset.flipActive;
      }
      const rect = el.getBoundingClientRect();
      const x = rect.left - gridRect.left;
      const y = rect.top - gridRect.top;
      next.set(key, { x, y });
      const before = prev.get(key);
      if (!before) return;
      const dx = before.x - x;
      const dy = before.y - y;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      el.style.transition = "none";
      el.style.transform = `translate(${dx}px, ${dy}px)`;
      el.dataset.flipActive = "1";
      moved.push(el);
    });

    if (moved.length) {
      void moved[0].offsetWidth; // 强制 reflow，让起始 transform 生效
      for (const el of moved) {
        el.style.transition = "transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        el.style.transform = "";
      }
      window.setTimeout(() => {
        for (const el of moved) {
          el.style.transition = "";
          delete el.dataset.flipActive;
        }
      }, 240);
    }

    flipRectsRef.current = next;
  }, [entries]);

  /* ── 网格几何：指针 → 格子（1-based） ── */
  const pointerToCell = useCallback((clientX: number, clientY: number) => {
    const grid = gridRef.current;
    if (!grid) return null;
    const rect = grid.getBoundingClientRect();
    const computed = getComputedStyle(grid);
    const colGap = parseFloat(computed.columnGap) || 10;
    const rowGap = parseFloat(computed.rowGap) || 10;
    const colW = (rect.width - colGap * 3) / 4;
    const rowH = (rect.height - rowGap * 3) / 4;
    if (colW <= 0 || rowH <= 0) return null;
    const col = Math.floor((clientX - rect.left) / (colW + colGap)) + 1;
    const row = Math.floor((clientY - rect.top) / (rowH + rowGap)) + 1;
    return {
      row: Math.min(4, Math.max(1, row)),
      col: Math.min(4, Math.max(1, col)),
    };
  }, []);

  /* ── 拖拽 ── */
  const endDrag = useCallback((commitMove: boolean) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setDraggingId(null);
    setDropTarget(null);
    if (ghostRef.current) {
      ghostRef.current.style.display = "none";
      ghostRef.current.innerHTML = "";
    }
    if (!drag) return;
    if (!commitMove || !drag.active) return;
    // 拖过就吞掉松手补上来的那个 click
    suppressClickRef.current = true;
    const next = moveLockWidget(entriesRef.current, drag.id, drag.targetRow, drag.targetCol);
    if (next !== entriesRef.current) commit(next);
  }, [commit]);

  const handleWidgetPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>, entry: LockWidgetEntry) => {
    if (!editing) return;
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    if (!WIDGET_SIZE_CELLS[entry.size]) return;
    dragRef.current = {
      id: entry.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      // 抓取点相对组件左上角的偏移，拖动时保持手感
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      element,
      ghostW: rect.width,
      ghostH: rect.height,
      active: false,
      targetRow: entry.row,
      targetCol: entry.col,
    };
    // 这里不抓指针：一按下就 setPointerCapture 会把随后的 click 重定向到槽位本身，
    // 组件内部「点文字弹编辑框」就收不到了（编辑预览页要靠它改文字）。
    // 抓指针推迟到真的拖动起来那一刻（见 onMove），轻点不受影响。
    event.stopPropagation();
  }, [editing]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;

      if (!drag.active) {
        if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        drag.active = true;
        // 真拖起来了才抓指针：拖出组件范围（甚至拖到 iframe 上）也还能收到 move/up
        try {
          drag.element.setPointerCapture(drag.pointerId);
        } catch {
          // 老浏览器没有 pointer capture，window 上的监听兜底
        }
        setDraggingId(drag.id);
        const ghost = ghostRef.current;
        if (ghost) {
          ghost.innerHTML = "";
          const clone = drag.element.cloneNode(true) as HTMLElement;
          clone.style.width = `${drag.ghostW}px`;
          clone.style.height = `${drag.ghostH}px`;
          ghost.appendChild(clone);
          ghost.style.display = "block";
          ghost.style.width = `${drag.ghostW}px`;
          ghost.style.height = `${drag.ghostH}px`;
        }
      }

      const ghost = ghostRef.current;
      if (ghost) {
        ghost.style.transform = `translate3d(${event.clientX - drag.offsetX}px, ${event.clientY - drag.offsetY}px, 0)`;
      }

      // 用组件左上角推落点，比用指针更贴近"组件会落在哪"
      const anchor = pointerToCell(event.clientX - drag.offsetX + 4, event.clientY - drag.offsetY + 4);
      if (!anchor) return;
      const dragEntry = entriesRef.current.find((item) => item.id === drag.id);
      if (!dragEntry) return;
      const cells = WIDGET_SIZE_CELLS[dragEntry.size] ?? [1, 1];
      const [rows, cols] = cells;
      // 落点尽量不越界
      const row = Math.min(4 - rows + 1, Math.max(1, anchor.row));
      const col = Math.min(4 - cols + 1, Math.max(1, anchor.col));
      drag.targetRow = row;
      drag.targetCol = col;
      const ok = canPlaceAt(entriesRef.current, dragEntry.size, row, col, drag.id);
      setDropTarget(ok ? { row, col, rows, cols } : null);
    };

    const onUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      endDrag(true);
    };

    const onCancel = () => {
      if (dragRef.current) endDrag(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [endDrag, pointerToCell]);

  const handleAdd = useCallback((type: string, size: WidgetSize) => {
    const next = addLockWidget(entriesRef.current, type, size);
    if (next) commit(next);
    setPickerOpen(false);
    setSelectedId(null);
  }, [commit]);

  /** DIY 模板是用户随时在桌面那边增删的，每次打开选择器都重读一遍，别用启动时的快照 */
  const openPicker = useCallback(() => {
    setDiyCatalog(getLockDiyCatalog());
    setPickerOpen(true);
  }, []);

  /** 恢复默认：DEFAULT_ENTRIES 一份副本存回去。
      这是给「某些组件点不到、删不掉」（比如 DIY 的 iframe 吃掉点击）准备的兜底：
      不用选中，一按就整份重置。 */
  const resetToDefault = useCallback(() => {
    commit(createDefaultLockWidgetEntries());
    setSelectedId(null);
    setPickerOpen(false);
  }, [commit]);

  useImperativeHandle(ref, () => ({ openPicker, resetToDefault }), [openPicker, resetToDefault]);

  /** 选择器里的一行：内置组件和用户自定义组件共用同一套外观 */
  const renderPickerItem = (type: string, size: WidgetSize, name: string, key: string) => {
    const disabled = !canAddLockWidget(entriesRef.current, size);
    return (
      <button
        key={key}
        type="button"
        className="lock-widget-picker-item"
        disabled={disabled}
        onClick={() => handleAdd(type, size)}
      >
        <span className="lock-widget-picker-item-name">{name}</span>
        <span className="lock-widget-picker-item-meta">
          {disabled ? "放不下了" : size}
        </span>
        {!disabled && <Plus size={14} strokeWidth={2} aria-hidden />}
      </button>
    );
  };

  /** 组件选择器（底部弹出）。有 pickerHost 就挂到它里面——设置页的预览是缩放渲染的，
      留在原位会被一起缩小、位置也对不上；宿主给的是页面级节点（position:relative）。 */
  const renderPicker = () => {
    const sheet = (
      <div
        className={`lock-widget-picker${pickerHost ? " lock-widget-picker-hosted" : ""}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => setPickerOpen(false)}
      >
        <div className="lock-widget-picker-sheet" onClick={(event) => event.stopPropagation()}>
          <div className="lock-widget-picker-head">
            <span>添加组件</span>
            <button
              type="button"
              className="lock-widget-picker-close"
              onClick={() => setPickerOpen(false)}
              aria-label="关闭"
            >
              ×
            </button>
          </div>
          <div className="lock-widget-picker-list">
            {/* 用户自己 DIY 的组件排在前面：锁屏上能直接用自己做的，才是这次加的初衷 */}
            {diyCatalog.length > 0 && (
              <>
                <div className="lock-widget-picker-group">我的自定义组件</div>
                {diyCatalog.map((entry) =>
                  renderPickerItem(entry.type, entry.size, entry.name, `diy-${entry.type}`)
                )}
              </>
            )}
            <div className="lock-widget-picker-group">内置组件</div>
            {lockedCatalog().map((entry) =>
              renderPickerItem(entry.type, entry.size, entry.name, `${entry.type}-${entry.size}`)
            )}
          </div>
        </div>
      </div>
    );
    return pickerHost ? createPortal(sheet, pickerHost) : sheet;
  };

  /** 拖动时的拖影（克隆）。有 pickerHost 就挂到它下面，避免被预览的 scale 缩坏 */
  const ghostNode = (() => {
    const ghost = <div ref={ghostRef} className="lock-widget-ghost" aria-hidden />;
    return pickerHost ? createPortal(ghost, pickerHost) : ghost;
  })();

  const area = (
    <div
      className="lock-widget-area"
      data-editing={editing ? "1" : undefined}
    >
      {/* 点空白处取消选中：× 收起来 */}
      <div
        className="lock-widget-grid"
        ref={gridRef}
        onClick={(event) => {
          if (!editing) return;
          if ((event.target as HTMLElement).closest(".lock-widget-slot")) return;
          setSelectedId(null);
        }}
      >
        {widgets.map((widget) => {
          const cells = WIDGET_SIZE_CELLS[widget.size] ?? [1, 1];
          const [rows, cols] = cells;
          const selected = editing && selectedId === widget.id;
          return (
            <div
              key={widget.id}
              className="lock-widget-slot"
              data-lock-flip-id={widget.id}
              data-dragging={draggingId === widget.id ? "1" : undefined}
              data-selected={selected ? "1" : undefined}
              style={{
                gridRow: `${widget.row} / span ${rows}`,
                gridColumn: `${widget.col} / span ${cols}`,
              }}
              onPointerDown={(event) => {
                if (!editing) return; // 锁屏正式态：不拖、不改，手指划过就是上滑解锁
                const entry = entries.find((item) => item.id === widget.id);
                if (!entry) return;
                handleWidgetPointerDown(event, entry);
              }}
              onClickCapture={(event) => {
                if (!editing) return;
                // 刚拖完补上来的 click：吞掉，不计成「点了一下」
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  event.stopPropagation();
                  event.preventDefault();
                  return;
                }
                // 没选中时：这一下只用来「选中它」（露出 ×），把点击吞掉，
                // 免得顺带把组件自己的弹窗也打开。
                if (selectedId !== widget.id) {
                  event.stopPropagation();
                  event.preventDefault();
                  setSelectedId(widget.id);
                  return;
                }
                // 已选中：放行，让组件的内容点击生效（比如弹窗改文字）
              }}
            >
              {/* view（锁屏正式态）走 preview 渲染：内容惰性、不吃指针事件，
                  手指划过组件也能上滑解锁。
                  edit（外观 → 开屏动画 → 设置锁屏组件）是正式渲染：组件内容可点，
                  比如点文字组件弹窗改文案——配置改完通过 onConfigChange 直接落库。 */}
              {editing ? (
                <WidgetRenderer widget={widget} onConfigChange={handleWidgetConfigChange} />
              ) : (
                <WidgetRenderer widget={widget} preview />
              )}
              {selected && (
                <button
                  type="button"
                  className="lock-widget-remove"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedId(null);
                    commit(removeLockWidget(entriesRef.current, widget.id));
                  }}
                  aria-label="移除组件"
                >
                  ×
                </button>
              )}
            </div>
          );
        })}

        {/* 拖拽落点提示：和桌面同一个视觉语言 */}
        {dropTarget && (
          <div
            className="lock-widget-drop"
            style={{
              gridRow: `${dropTarget.row} / span ${dropTarget.rows}`,
              gridColumn: `${dropTarget.col} / span ${dropTarget.cols}`,
            }}
          />
        )}
      </div>

      {/* 拖影：跟着手指走的克隆。
          预览页（有 pickerHost）里挂到宿主上：预览整体是 scale 缩过的，
          拖影留在里面会跟着缩、位置也对不上（它按视口坐标跟着指针走）。 */}
      {ghostNode}

      {pickerOpen && renderPicker()}
    </div>
  );

  return tone ? <WidgetToneProvider tone={tone}>{area}</WidgetToneProvider> : area;
});

/* 目录是纯静态的，取一次就够（避免每次渲染重建数组） */
let catalogCache: ReturnType<typeof getLockWidgetCatalog> | null = null;
function lockedCatalog() {
  if (!catalogCache) catalogCache = getLockWidgetCatalog();
  return catalogCache;
}
