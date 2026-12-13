"use client";

// 设置 → Android 权限设置
//
// 每行两件事摆在一起：上面是能力名（menu-label），下面是系统权限状态（menu-desc），
// 最右一个开关控制「角色能不能调这个工具」。风格全部复用设置页既有类
// （menu-item / menu-label / menu-desc / menu-right），只有状态文字与蓝色链接
// 用了本页专属的几个 class（见 styles/android-permissions.css）。
//
// 按分组展示（系统权限 / 通知 / 日历 / 闹钟 / 定位 / 后台保活），每组上方一行
// 灰色小字组名。分组依据是「用户会去哪找这个东西」而不是权限的技术类型——
// 「设置手机闹钟」和「角色定时唤醒」实现完全不同（前者 SET_ALARM、后者 AlarmManager），
// 但用户想到的都是"闹钟"，所以放同一组。
//
// 为什么状态要在小字里、而不是另开一行开关：
//   「系统给了权限」和「允许角色使用」是两件事，做成两个开关用户会分不清谁管谁。
//   系统权限在这儿只做「状态 + 去设置」入口，开关只表示角色可用性；
//   没拿到系统权限时开关直接禁用——否则用户以为开了、角色那边却一直调不通。

import { useCallback, useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";

import { Toggle } from "@/components/ui/form";
import { isAndroidShell } from "@/lib/shell-bridge";
import {
  getAndroidPermissionGroups,
  readAndroidKeepAliveActions,
  setAndroidPermissionEnabled,
  type AndroidKeepAliveAction,
  type AndroidPermissionEntry,
} from "@/lib/android-permissions";

/** 一组权限（一把条目 + 上方那行灰色组名） */
type PermissionGroup = ReturnType<typeof getAndroidPermissionGroups>[number];

export function AndroidPermissionSettings({ onNotice }: { onNotice?: (message: string) => void }) {
    // 这个组件只在设置 App 被打开时才挂载（用户交互后），不存在服务端渲染，
    // 所以直接用惰性初值判断环境——写成 false + useEffect 会先闪一帧「当前环境不支持」。
    const [installed] = useState(() => isAndroidShell());
    const [groups, setGroups] = useState<PermissionGroup[]>([]);
    const [keepAlive, setKeepAlive] = useState<AndroidKeepAliveAction[]>([]);

    const refresh = useCallback(() => {
        setGroups(getAndroidPermissionGroups());
        setKeepAlive(readAndroidKeepAliveActions());
    }, []);

    useEffect(() => {
        refresh();
    }, [refresh]);

    // 用户很可能刚从系统设置页回来（点了「去设置」），回前台就重查一遍。
    // 不重查的话页面还显示「未获得」，用户会以为授权没生效。
    useEffect(() => {
        if (!installed) return;
        const onVisible = () => {
            if (document.visibilityState === "visible") refresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        window.addEventListener("pageshow", refresh);
        return () => {
            document.removeEventListener("visibilitychange", onVisible);
            window.removeEventListener("pageshow", refresh);
        };
    }, [installed, refresh]);

    if (!installed) {
        return (
            <div className="page-menu">
                <div className="ui-group-card">
                    <span className="menu-label">当前环境不支持</span>
                    <span className="menu-desc !mt-0">
                        这些能力需要 floatOS 安卓客户端才能使用。浏览器没有读取系统数据的通路，与是否授权无关。
                    </span>
                </div>
            </div>
        );
    }

    const statusText = (entry: AndroidPermissionEntry) => {
        if (entry.permission === "unsupported") return "当前客户端版本暂不支持";
        // 网络状态那条不需要任何权限（ACCESS_NETWORK_STATE 安装即授予），
        // 显示「安装时已自动授权」会让人以为后台申请了什么，这里说清是「无需授权」。
        if (entry.id === "network_status" && entry.permission === "auto") return "无需授权";
        if (entry.permission === "auto") return "安装时已自动授权";
        return entry.permission === "granted" ? "已授权" : "未获得系统权限";
    };

    // 抽成函数而不是内联在 map 里：现在要按分组渲染，同一段渲染逻辑
    // 会被每一组各调一次，写在 map 里面就得复制 N 份。
    const renderRow = (entry: AndroidPermissionEntry) => {
        const ok = entry.permission === "granted" || entry.permission === "auto";
        const canGrant = entry.permission === "denied" && Boolean(entry.openSettings);
        // 老壳里没有这条原生实现（unsupported）时，开关一律禁用：
        // 这种情况下开不开都调不通，让人能点等于骗他。
        // 注意不能只看 requiresPermission——「角色定时唤醒」和「查看网络状态」
        // 都故意设成 false（拿不到权限也能用），但「当前壳不支持」是真不能用。
        const toggleDisabled = entry.permission === "unsupported"
            || (entry.requiresPermission && !ok);

        // data-readonly-item 与数据管理页里带开关的行同一写法：
        // 它让整行不被当成可点的按钮，只有右侧 Toggle 响应点击。
        return (
            <div key={entry.id} className="menu-item data-readonly-item android-perm-row">
                <div className="menu-label-group">
                    <span className="menu-label">{entry.label}</span>
                    <span
                        className="menu-desc android-perm-status"
                        data-state={ok ? "granted" : entry.permission === "denied" ? "denied" : "unsupported"}
                    >
                        {ok ? `• ${statusText(entry)}` : statusText(entry)}
                        {canGrant && (
                            <>
                                <span className="android-perm-sep">，</span>
                                <button
                                    type="button"
                                    className="android-perm-link"
                                    onClick={() => {
                                        const opened = entry.openSettings?.() ?? false;
                                        if (!opened) {
                                            onNotice?.("系统设置页打不开，请到手机设置里手动授权");
                                            return;
                                        }
                                        // 用户切出去再回来会走 visibilitychange 那条重查，
                                        // 这里只是兜底（个别 ROM 切回来不触发）
                                        window.setTimeout(refresh, 1200);
                                    }}
                                >
                                    去设置
                                </button>
                                <ChevronRight size={13} className="android-perm-chevron" />
                            </>
                        )}
                    </span>
                </div>
                <span className="menu-right">
                    <Toggle
                        checked={entry.enabled}
                        disabled={toggleDisabled}
                        onChange={next => {
                            setAndroidPermissionEnabled(entry.id, next);
                            refresh();
                        }}
                    />
                </span>
            </div>
        );
    };

    return (
        <div className="page-menu">
            {/* 每组一段：上方一行灰色组名，下面才是条目卡片。
                空组不会出现在 groups 里（见 getAndroidPermissionGroups），
                所以不会留下只有标题的空段落。 */}
            {groups.map(section => (
                <section key={section.group} className="android-perm-section">
                    <h3 className="android-perm-group-title">{section.label}</h3>
                    <div className="menu-group">
                        {section.entries.map(renderRow)}
                    </div>
                </section>
            ))}

            {/* 保活入口：纯跳转、没有角色开关，所以单独一组。
                国产 ROM 杀后台十次有八次是这两条没开（电池优化还在冻结进程、
                自启动被关导致重启后 BootReceiver 不执行）。 */}
            {keepAlive.length > 0 && (
                <section className="android-perm-section">
                    <h3 className="android-perm-group-title">后台保活</h3>
                    <div className="menu-group">
                        {keepAlive.map(action => (
                            <button
                                key={action.id}
                                type="button"
                                className="menu-item android-perm-action"
                                onClick={() => {
                                    if (!action.run()) {
                                        onNotice?.("系统设置页打不开，请到手机设置里手动操作");
                                    }
                                }}
                            >
                                <div className="menu-label-group">
                                    <span className="menu-label">{action.label}</span>
                                    <span className="menu-desc">{action.desc}</span>
                                </div>
                                <span className="menu-right">
                                    <ChevronRight size={15} />
                                </span>
                            </button>
                        ))}
                    </div>
                    <p className="android-perm-hint">
                        角色「过多久联系我」靠系统闹钟提醒，进程被杀也会响，但手机重启后要靠「自启动」补回来。
                        这两项在不同系统里叫法不一样（ColorOS：电池 → 应用耗电管理；自启动：应用 → 自启动管理），
                        找不到就进上面的「应用设置」页翻一遍。
                    </p>
                </section>
            )}
        </div>
    );
}
