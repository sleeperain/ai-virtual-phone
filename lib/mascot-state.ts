// lib/mascot-state.ts
// Global mascot state — shared between widget and floating ball.

type MascotState = "widget" | "animating_in" | "animating_out" | "floating";

export const MASCOT_TRANSITION_MS = 320;

let _state: MascotState = "widget";
let _panelOpen = false;
let _widgetRect: DOMRect | null = null;
const _listeners = new Set<() => void>();
let _transitionTimer: ReturnType<typeof setTimeout> | null = null;

function notify() { _listeners.forEach((fn) => fn()); }

function scheduleState(nextState: MascotState) {
  if (_transitionTimer) clearTimeout(_transitionTimer);
  _transitionTimer = setTimeout(() => {
    _state = nextState;
    _transitionTimer = null;
    notify();
  }, MASCOT_TRANSITION_MS);
}

export function getMascotState() { return _state; }
export function isMascotPanelOpen() { return _panelOpen; }
export function getMascotWidgetRect() { return _widgetRect; }

/**
 * 让小卷现身。
 * widgetRect 是桌面上「AI助手」组件的矩形，飞入动画从这个矩形飞出来。
 * 传 null 表示「没有来源组件」（比如从悬浮球宫格召唤）：没有起点可飞，
 * 直接落到 floating 态，否则会白等一次过渡时长、中间什么都看不见。
 */
export function activateMascot(widgetRect: DOMRect | null) {
  if (_transitionTimer) clearTimeout(_transitionTimer);
  _widgetRect = widgetRect;
  if (!widgetRect) {
    _state = "floating";
    notify();
    return;
  }
  _state = "animating_in";
  notify();
  scheduleState("floating");
}

export function deactivateMascot() {
  if (_transitionTimer) clearTimeout(_transitionTimer);
  _panelOpen = false;
  _state = "animating_out";
  notify();
  scheduleState("widget");
}

export function toggleMascotPanel() {
  _panelOpen = !_panelOpen;
  notify();
}

/** 无条件展开面板（已经开着就什么都不做）。外部召唤用：点一下总该看到对话面板 */
export function openMascotPanel() {
  if (_panelOpen) return;
  _panelOpen = true;
  notify();
}

export function closeMascotPanel() {
  _panelOpen = false;
  notify();
}

export function subscribeMascot(fn: () => void) {
  _listeners.add(fn);
  return () => { _listeners.delete(fn); };
}
