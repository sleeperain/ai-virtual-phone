# 给 AI 助手 / 协作者的仓库约定

> 小坊或其它 AI agent 接手本仓库时，先读这一页，不要每次都让用户重复交代。

## 仓库性质

**这是用户自己的 fork，可以直接改代码。** 不需要走「对比官方版本 → 提交贡献」那套上游流程，
也不要把改动当成「只能提建议」——用户要的是直接落地到代码里。

## 技术栈

- Next.js（App Router）+ TypeScript + React
- `app/` 路由、`components/` 组件、`lib/` 业务逻辑、`styles/` 样式
- `android-shell/` 是 Kotlin 写的 WebView 壳（原生层）
- 所有 LLM 调用走用户自带的 API key，项目本身不内置模型服务
- 数据全部存在浏览器 IndexedDB（`lib/kv-db.ts` 是 KV 层）

## 部署与分支

- `main` = 正常设备版；`test` = 兼容设备版（部分设备全屏/显示异常时部署它）
- 可部署到 Netlify / Vercel
- 自部署必须设 `NEXT_PUBLIC_SELF_HOSTED_MODE=true`
- 云端功能（账号、便签墙、游戏大厅、应用市场、黑市、离线推送）需要自建 Supabase

## 改代码时的注意点

- **大文件一律用 find/replace 局部编辑**，不要整体重写（`desktop-shell.tsx` 有 5800 行）
- 改 UI 前先看 `styles/` 里对应文件的约定注释，很多写法是有历史原因的
- 主题 CSS 变量由 `desktop-shell.tsx` 的 `themeOverridesCSS` 注入到 `:root`；
  任何**在桌面挂载之前**渲染的独立屏幕（如锁屏 `components/lock-screen.tsx`）
  都拿不到这些变量，必须自己内联一份
- 原生层改动（`android-shell/`）需要重新构建 APK 并 bump `versionCode`

## 排错顺序

1. 产品用法问题 → 查「答疑文档」
2. 某个 APP / 游戏 / 剧场自身行为不对 → 读它的源码定位
3. 环境问题（API 连不上 / 存储满 / 页面崩溃 / 设备兼容）→ 跑「环境体检」
