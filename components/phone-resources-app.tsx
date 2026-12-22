"use client";

import { useEffect, useState } from "react";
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
    /** 记忆库长期记忆的「月份子页」：有值时顶栏返回键变成「‹ 五月」，点了回索引页 */
    const [monthPage, setMonthPage] = useState<{ title: string; onBack: () => void } | null>(null);

    useEffect(() => {
        // 「main」是资源库自己的首页，不需要被当成一次外部跳转来认领
        if (!initialPage || initialPage === "main") return;
        setCurrentPage(initialPage);
        // 认领后立刻让外层复位成 main：这份值只对「这次进来」有效，
        // 留着的话下次从桌面打开资源 App 还会被它拽到记忆库去
        onInitialPageConsumed?.();
    }, [initialPage, onInitialPageConsumed]);

    const handleBack = () => {
        // 月份子页的返回只退一层：先回长期记忆的月份索引，不退出记忆详情
        if (currentPage === "memory" && monthPage) {
            monthPage.onBack();
            return;
        }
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

    // 月份子页：顶栏只留「‹ 五月」这一个返回键，右上角设置入口也收起（留着就回不到索引了不直观）
    const showSettingsIcon = currentPage === "memory" && memoryView !== "settings" && !monthPage;

    return (
        <PageShell
            title={monthPage ? "" : title}
            backTitle={monthPage ? monthPage.title : undefined}
            onBack={handleBack}
            className={
                monthPage
                    ? "mem-detail mem-month-header"
                    : currentPage === "memory" && memoryView === "detail" ? "mem-detail" : undefined
            }
            rightAction={showSettingsIcon ? (
                <button
                    onClick={() => {
                        // 从列表页进设置时不该带着上一次看过的角色，
                        // 否则角色级操作（手动操作 / 记忆认知）会对一个没在看的角色生效
                        if (memoryView === "list") {
                            setMemoryCharId("");
                            setMemoryCharName("");
                        }
                        setPrevMemoryView(memoryView);
                        setMemoryView("settings");
                    }}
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
                        onMonthPageChange={setMonthPage}
                    />
                )}
            </div>
        </PageShell>
    );
}
