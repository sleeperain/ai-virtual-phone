"use client";

// components/memory/memory-search-bar.tsx
// 记忆库通用搜索栏：长期记忆页与核心记忆分类页签共用同一套，
// 样式见 styles/memory.css 的 .mem-search-bar。
// 结构：卡片行 → 放大镜图标 + 输入框（方形尖角）+（有内容时）清空按钮 +（可选）右侧附加按钮。

import type { ReactNode } from "react";
import { Search, X } from "lucide-react";

type Props = {
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
    /** 回车且有内容时触发（长期记忆用来跑向量召回测试） */
    onSubmit?: () => void;
    /** 点清空按钮：默认只把 value 置空；调用方还要顺带清别的状态（如相关度排序）就传这个 */
    onClear?: () => void;
    /** 右侧附加按钮（长期记忆的「向量召回测试」） */
    trailing?: ReactNode;
};

export function MemorySearchBar({ value, onChange, placeholder, onSubmit, onClear, trailing }: Props) {
    return (
        <div className="g-card mem-search-bar">
            <Search size={15} className="text-secondary" />
            <input
                type="text"
                className="ui-input ui-input-inline ts-12"
                placeholder={placeholder}
                value={value}
                onChange={event => onChange(event.target.value)}
                onKeyDown={event => {
                    if (onSubmit && event.key === "Enter" && value.trim()) {
                        event.preventDefault();
                        onSubmit();
                    }
                }}
            />
            {value && (
                <button
                    type="button"
                    className="ui-bare-btn text-secondary"
                    onClick={() => (onClear ? onClear() : onChange(""))}
                    title="清空搜索"
                >
                    <X size={15} />
                </button>
            )}
            {trailing}
        </div>
    );
}
