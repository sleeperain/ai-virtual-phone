"use client";

import { useEffect, useState } from "react";
import { subscribeAppPage, takePendingAppPage } from "@/lib/app-page-entries";
import { Brain, MoreHorizontal, Sparkles } from "lucide-react";
import { MemoryBankPage } from "./memory/memory-bank-page";
import { VnAssetPage } from "./vn/vn-asset-page";
import { loadCharacters } from "@/lib/character-storage";
import { PageShell } from "./ui/page-shell";
import { FeaturedCard, type FeaturedCardItem } from "./ui/card-grid";
import { BINDING_ACCENTS, CONTENT_APP_ACCENTS } from "@/lib/ui-accent-colors";

export type ResourceSubPage = "main" | "memory" | "vn_assets";
type MemoryView = "list" | "detail" | "settings";

const RESOURCE_MENU: Omit<FeaturedCardItem, "onClick">[] = [
    {
        id: "memory",
        icon: Brain,
        label: "记忆库",
        desc: "角色记忆档案",
        iconColor: BINDING_ACCENTS.memory,
        glassIcon: "memory",
    },
    {
        id: "vn_assets",
        icon: Sparkles,
        label: "漫卷资源",
        desc: "场景与角色立绘",
        iconColor: CONTENT_APP_ACCENTS.vn,
        glassIcon: "vn-assets",
    },
];

export function PhoneResourcesApp({ onClose, onNotice, initialPage, onInitialPageConsumed }: {
    onClose: () => void;
    onNotice?: (msg: string) => void;
    initialPage?: ResourceSubPage;
    /**
     * 「进来落在哪一页」被认领后回调，外层据此复位。
     * 不复位这份值就会一直留着：用户从悬浮球点过「记忆库」之后，
     * 哪怕下次是从桌面点资源图标进来，也还是会落在记忆库而不是资源库首页。
     */
    onInitialPageConsumed?: () => void;
}) {
    const [currentPage, setCurrentPage] = useState<ResourceSubPage>(initialPage ?? "main");
    const [memoryView, setMemoryView] = useState<MemoryView>("list");
    const [prevMemoryView, setPrevMemoryView] = useState<MemoryView>("list");
    const [memoryCharId, setMemoryCharId] = useState<string>("");
    const [memoryCharName, setMemoryCharName] = useState<string>("");


    // 悬浮球等入口的统一跳转通道（见 lib/app-page-entries.ts）：
    // 刚挂载读一次待落地标记，已经开着就认领事件当场翻页。
    // 原来只靠 initialPage 这个 prop，而 openApp("resources") 会把 props 里的目标页
    // 重置回 "main"，从悬浮球点「记忆库」就落不到记忆库页了。
    useEffect(() => {
        const applyTarget = (page?: string) => {
            if (page === "memory" || page === "vn_assets") setCurrentPage(page);
        };
        const pending = takePendingAppPage("resource");
        if (pending) applyTarget(pending.page);
        return subscribeAppPage("resource", target => applyTarget(target.page));
    }, []);

    useEffect(() => {
        // 「main」是资源库自己的首页，不需要被当成一次外部跳转来认领
        if (!initialPage || initialPage === "main") return;
        setCurrentPage(initialPage);
        // 认领后立刻让外层复位成 main：这份值只对「这次进来」有效，
        // 留着的话下次从桌面打开资源 App 还会被它拽到记忆库去
        onInitialPageConsumed?.();
    }, [initialPage, onInitialPageConsumed]);

    const handleBack = () => {
        if (currentPage === "memory") {
            if (memoryView === "settings") {
                setMemoryView(prevMemoryView);
            } else if (memoryView === "detail") {
                // 退出详情页就丢掉选中的角色：否则回到列表后再点右上角设置，
                // 设置页会继续绑在刚才那个角色上，显示成「那个角色的记忆设置」
                setMemoryView("list");
                setMemoryCharId("");
                setMemoryCharName("");
            } else {
                setCurrentPage("main");
                setMemoryView("list");
                setMemoryCharId("");
                setMemoryCharName("");
            }
        } else if (currentPage === "vn_assets") {
            setCurrentPage("main");
        } else if (currentPage !== "main") {
            setCurrentPage("main");
        } else {
            onClose();
        }
    };

    const handleSelectChar = (charId: string) => {
        const chars = loadCharacters();
        const char = chars.find(c => c.id === charId);
        setMemoryCharId(charId);
        setMemoryCharName(char?.name ?? "");
        setMemoryView("detail");
    };

    const title = currentPage === "main" ? "资源库"
        : currentPage === "memory"
            ? (memoryView === "settings" ? "记忆设置" : memoryView === "detail" ? (memoryCharName || "记忆详情") : "记忆库")
            : currentPage === "vn_assets" ? "漫卷资源"
                : "资源库";

    const showSettingsIcon = currentPage === "memory" && memoryView !== "settings";
    // 记忆库首页（选角色的那一页）自己排头部：「← Back + 竖排日期」写在页面里，
    // PageShell 的顶栏整条让位（样式见 styles/memory.css 的 .mem-picker-shell）。
    const isMemoryList = currentPage === "memory" && memoryView === "list";

    const openMemorySettings = () => {
        // 从列表页进设置时不该带着上一次看过的角色，
        // 否则角色级操作（手动操作 / 记忆认知）会对一个没在看的角色生效
        if (memoryView === "list") {
            setMemoryCharId("");
            setMemoryCharName("");
        }
        setPrevMemoryView(memoryView);
        setMemoryView("settings");
    };

    const shellClassName = currentPage === "memory" && memoryView === "detail"
        ? "mem-detail"
        : isMemoryList
            ? "mem-picker-shell"
            : undefined;

    return (
        <PageShell
            title={title}
            onBack={handleBack}
            className={shellClassName}
            rightAction={showSettingsIcon ? (
                <button
                    onClick={openMemorySettings}
                    className="page-back-btn"
                    type="button"
                    aria-label="更多"
                >
                    <MoreHorizontal size={22} strokeWidth={1.5} />
                </button>
            ) : undefined}
        >
            <div
                className="flex-1 relative"
                style={{
                    overflowY: currentPage === "memory" && memoryView === "detail" ? "hidden" : "auto"
                }}
            >
                {currentPage === "main" && (
                    <div className="page-menu">
                        <div>
                            <h3 className="settings-menu-section-title">Resources</h3>
                            <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 12 }}>
                                {RESOURCE_MENU.map((item) => (
                                    <FeaturedCard
                                        key={item.id}
                                        item={{
                                            ...item,
                                            onClick: () => setCurrentPage(item.id === "vn_assets" ? "vn_assets" : "memory"),
                                        }}
                                    />
                                ))}
                            </div>
                        </div>
                    </div>
                )}

                {currentPage === "vn_assets" && (
                    <VnAssetPage onNotice={onNotice} />
                )}

                {currentPage === "memory" && (
                    <MemoryBankPage
                        view={memoryView}
                        selectedCharId={memoryCharId}
                        onSelectChar={handleSelectChar}
                        onNotice={onNotice}
                        onBack={handleBack}
                        onOpenSettings={openMemorySettings}
                    />
                )}
            </div>
        </PageShell>
    );
}
