"use client";

import { Bookmark, ChevronLeft, X } from "lucide-react";

export type ReadingBookmarkListItem = {
    id: string;
    chapterTitle: string;
    /** 位置标签：PDF 是「第N页」，TXT 是全书百分比 */
    where: string;
    excerpt: string;
};

type Props = {
    items: ReadingBookmarkListItem[];
    onJump: (id: string) => void;
    onRemove: (id: string) => void;
    onClose: () => void;
};

/** 书签（整页列表）。
 *  以前是弹窗，字小、条数多了要在一个小框里滚；现在跟阅读设置一样是独立整页，
 *  行高和字号按整页重新给过。 */
export function ReadingBookmarksPage({ items, onJump, onRemove, onClose }: Props) {
    return (
        <div className="reading-app-surface reading-settings-page reading-bookmarks-page" data-no-nav="true">
            <header className="reading-settings-page-header">
                <button
                    type="button"
                    className="page-back-btn reading-settings-page-back"
                    onClick={onClose}
                    aria-label="返回"
                >
                    <ChevronLeft size={20} strokeWidth={2} />
                </button>
                <span className="reading-settings-page-title">书签</span>
                <span className="reading-settings-page-spacer" aria-hidden="true" />
            </header>

            <div className="reading-settings-page-body">
                {items.length === 0 ? (
                    <div className="reading-bookmarks-empty">
                        <Bookmark size={26} strokeWidth={1.5} />
                        <p>还没有书签。</p>
                        <p>读到想记住的地方，点右上角缎带图标就能加一条。</p>
                    </div>
                ) : (
                    <div className="reading-bookmarks-card">
                        {items.map((item) => (
                            <div key={item.id} className="reading-bookmarks-row">
                                <button
                                    type="button"
                                    className="reading-bookmarks-jump"
                                    onClick={() => onJump(item.id)}
                                >
                                    <span className="reading-bookmarks-where">
                                        <span className="reading-bookmarks-chapter">{item.chapterTitle}</span>
                                        <span className="reading-bookmarks-at">{item.where}</span>
                                    </span>
                                    {item.excerpt && (
                                        <span className="reading-bookmarks-excerpt">{item.excerpt}</span>
                                    )}
                                </button>
                                <button
                                    type="button"
                                    className="reading-bookmarks-remove"
                                    onClick={() => onRemove(item.id)}
                                    aria-label={`删除书签 ${item.chapterTitle}`}
                                >
                                    <X size={17} strokeWidth={2} />
                                </button>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
