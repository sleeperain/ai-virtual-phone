"use client";

import type { CSSProperties, ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";

/**
 * 「设置」「外观」主页的原生单行列表。
 * 样式在 styles/phone-native-ui.css（.nv-list / .nv-row / .nv-row-* ）。
 *
 * 设计约定：
 *  · 一张卡片里每一行只写标题（+ 可选一行说明），说明单行省略；
 *  · 图标默认 19px 细线（lucide，stroke 1.8），传了 accent 则渲染成
 *    「业务色淡底 + 同色线条」的 28px 小方块，与设置子页里的一套配色一致；
 *  · 右侧要么是控件（开关）、要么是数值、要么是箭头，不混排挤压；
 *  · 开关行可以整行点击（控件自己会 stopPropagation，不会双触发）。
 */

export function NativeList({ children }: { children: ReactNode }) {
  return <div className="nv-list">{children}</div>;
}

export function NativeGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <section className="nv-group">
      {label ? <h3 className="nv-group-label">{label}</h3> : null}
      {children}
    </section>
  );
}

export type NativeRowProps = {
  icon?: LucideIcon;
  /**
   * 业务色：给了就渲染成「彩色底 + 同色图标」的小方块（设置 / 外观各模块惯用的配色）。
   * 不给就是一块中性灰细线图标。
   */
  accent?: string;
  label: ReactNode;
  desc?: ReactNode;
  /** 右侧文字（例如「已设置」「默认」） */
  value?: ReactNode;
  /** 右侧控件（开关等） */
  control?: ReactNode;
  /** 右侧箭头：默认「有控件就不显示」，其余情况显示 */
  chevron?: boolean;
  onClick?: () => void;
  /** 危险操作：图标与标题用 --c-danger */
  danger?: boolean;
};

export function NativeRow({
  icon: Icon,
  accent,
  label,
  desc,
  value,
  control,
  chevron,
  onClick,
  danger,
}: NativeRowProps) {
  const showChevron = chevron ?? !control;

  const className = `nv-row${danger ? " nv-row-danger" : ""}${onClick ? "" : " nv-row-static"}`;
  const iconClass = `nv-row-icon${accent ? " nv-row-icon-accent" : ""}`;
  const iconStyle = accent ? ({ "--icon-color": accent } as CSSProperties) : undefined;

  const inner = (
    <>
      <span className={iconClass} style={iconStyle}>
        {/* 有业务色时图形固定 16px（圆形底 30px）；无业务色时 19px 中性细线 */}
        {Icon ? <Icon size={accent ? 16 : 19} strokeWidth={accent ? 1.9 : 1.8} aria-hidden="true" /> : null}
      </span>
      <span className="nv-row-body">
        <span className="nv-row-label">{label}</span>
        {desc ? <span className="nv-row-desc">{desc}</span> : null}
      </span>
      {control ? (
        // 控件区吃掉点击：整行可点切换时不会连点两次
        <span className="nv-row-trailing" onClick={event => event.stopPropagation()}>
          {control}
        </span>
      ) : value !== undefined ? (
        <span className="nv-row-trailing">
          <span className="nv-row-value">{value}</span>
        </span>
      ) : null}
      {showChevron ? <ChevronRight size={17} strokeWidth={1.7} className="nv-row-chevron" aria-hidden="true" /> : null}
    </>
  );

  if (onClick) {
    return (
      <button type="button" className={className} onClick={onClick}>
        {inner}
      </button>
    );
  }

  return <div className={className}>{inner}</div>;
}
