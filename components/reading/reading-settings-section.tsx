"use client";

import type { ReactNode } from "react";

type Props = {
    icon: ReactNode;
    title: string;
    /** 收起时右边那行小字，一眼看出这块现在是什么设置 */
    summary?: string;
    defaultOpen?: boolean;
    /** 平铺：不用折叠块，标题 + 内容直接铺出来（阅读外观的整页子页用这个） */
    flat?: boolean;
    /** 平铺时连标题一起省掉（子页标题已经说明了内容，比如自定义 CSS 页） */
    hideHeading?: boolean;
    children: ReactNode;
};

/** 阅读设置 / 阅读外观里的一块。默认收起——两个弹窗都长到要翻半天，
 *  平时只需要看见有哪些块，点开再调。
 *  flat=true 时不做折叠，标题和内容平铺（整页里的子页用）。 */
export function ReadingSettingsSection({ icon, title, summary, defaultOpen = false, flat = false, hideHeading = false, children }: Props) {
    if (flat) {
        return (
            <section className="reading-settings-flat">
                {!hideHeading && (
                    <div className="reading-settings-heading">
                        {icon}
                        <span>{title}</span>
                    </div>
                )}
                <div className="reading-settings-flat-body">{children}</div>
            </section>
        );
    }
    return (
        <details className="reading-fold reading-settings-fold" open={defaultOpen}>
            <summary className="reading-fold-summary">
                <span className="reading-settings-fold-title">
                    {icon}
                    <span>{title}</span>
                </span>
                {summary && <span className="reading-settings-fold-hint">{summary}</span>}
            </summary>
            <div className="reading-fold-body">{children}</div>
        </details>
    );
}
