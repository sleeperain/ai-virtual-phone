# Float 小手机 · 安卓壳（FloatShell）

一个极薄的安卓 App 壳：全屏 WebView 直接加载你自己的线上站点，外加一个**不依赖 Google 服务**的
离线推送长连接。目标用户：安卓机上收不到 Web Push 的用户
（国行机无 GMS、或所在网络到不了 Google 推送服务器）。

## 它解决什么

| 能力 | 网页版（安卓 Chrome） | 安卓壳 |
| --- | --- | --- |
| 页面功能 | ✅ | ✅ 完全一致（加载同一网页） |
| 离线推送 | 依赖 FCM（需 GMS + 能连 Google） | ✅ 自建 Supabase Realtime 长连接，无 GMS 也能收 |
| 网页更新 | 自动 | ✅ 同样自动（壳只是浏览器，部署即生效） |
| 导出备份文件 | ✅ 落到浏览器下载目录 | ✅ 落到 `Download/float/`（1.1.0 起，目录可改） |

## 1.2.0 新增

| 功能 | 说明 |
|---|---|
| 应用名 | 桌面显示为 **floatOS**（包名仍是 `app.floatphone.shell`，不影响覆盖升级） |
| 覆盖更新 | 应用内检查更新 → 下载 → 拉起系统安装器，**用户点一次确认**（Android 不允许静默自装） |
| 推送修复 | 通知权限不再阻止前台服务启动；`onResume` 复检；常驻通知频道提到 LOW 且有新频道 ID |
| 手机使用时长 | 新增角色工具「查看手机使用时长」，默认关闭，需要 `PACKAGE_USAGE_STATS` 特殊权限 |

### 覆盖更新的发布通道

工作流在配好签名密钥后会把构建产物发到固定的 GitHub Release：

- tag：`shell-latest`
- 资产：`floatOS.apk`（已签名）+ `version.json`

`version.json` 形如 `{"versionCode":123,"versionName":"1.2.0","notes":"..."}`。
应用内 `UpdateChecker` 读它并与本机 `BuildConfig.VERSION_CODE` 比对。

⚠️ **两个硬前提，缺一不可**：
1. **签名必须固定**。CI 每次新的 debug 签名都不一样，覆盖安装必然报签名冲突，
   只能卸载重装（会清掉 WebView 数据）。所以要走这条路必须先配
   `SHELL_KEYSTORE_BASE64` 等四个 Secret，用 release 包。
2. **versionCode 必须递增**。工作流用 `github.run_number` 自动填，不要手改回固定值。

没配签名密钥时，发布步骤会跳过（未签名包装不上，发出去只会让人下到坏文件）。

### 手机使用时长的权限

`PACKAGE_USAGE_STATS` 是**特殊权限**，不在普通弹窗里。路径：
系统设置 → 应用 → 特殊应用权限（或「使用情况访问权限」）→ floatOS → 允许。

进入 设置 → 工具箱 → 内置能力，打开「查看手机使用时长」后，
下方会出现权限状态与「去开启权限」按钮。工具默认关闭，且只在私聊里注入
（群聊不注入，避免别的角色顺带看到这些数据）；浏览器和 iOS 上不注入。

## 备份导出（1.1.0 起）

WebView 不支持 `blob:` 下载：网页的导出是 `URL.createObjectURL(blob)` + `a[download]`，
在浏览器里能存文件，在壳里原本只会弹一句「正在导出…」然后什么都没有。

现在改由原生落盘（`ShellDownloads.kt`）：

- 网页经 `AndroidShell` 桥分成三段调用：`beginSave` → 多次 `appendChunk` → `finishSave`，
  每片 512KB 的 base64，避免整份备份一次过桥把内存吃爆；
- Android 10+ 走 `MediaStore.Downloads`，**不需要任何存储权限**，写完前 `IS_PENDING`
  保证文件管理里看不到半成品；Android 8/9 写公共下载目录，安装时申请存储权限
  （`maxSdkVersion=28`，10+ 上不会出现这个权限）；
- 落点默认 `Download/float/`，可在 **设置 → 数据管理 → 下载位置** 改成别的子目录。
  只能改「下载」目录下的子目录：原生侧会过滤 `..`、反斜杠、非法字符，最多 3 层。
- 保存成功会直接提示真实路径（如 `Download/float/ai-phone-backup-2026-12-12T10-00-00.zip`）。

网页侧的实现是 `lib/shell-bridge.ts`，调用点在 `lib/download-utils.ts` 的
`downloadFile()`。老版本 APK（没有 `beginSave`）会自动降级回原来的路径，
不会因为桥方法缺失而报错——想用这个功能必须重新构建并安装 1.1.0 以上的包。

推送链路：`push-generate` 边缘函数生成完离线消息后，除了发 Web Push，
还会向 Supabase Realtime 的个人频道 `shellpush:<userId>` 广播一份；
壳内前台服务保持一条 WebSocket 长连接订阅该频道，收到即弹系统通知。
设置页的「测试」按钮走同一条链路，可直接验证。

## 一键构建（GitHub Actions）

仓库已带工作流 `.github/workflows/android-shell.yml`：

1. 在仓库 **Settings → Secrets and variables → Actions → Variables** 新建
   `SHELL_SITE_URL`，值为你的 HTTPS 站点地址。手动运行工作流时也可以临时填写
   `site_url`，它会覆盖仓库变量。
2. GitHub 仓库页 → **Actions** → **Build Android Shell APK** → **Run workflow**。
   （改动 `android-shell/**` 并推到 main 也会自动触发。）
3. 跑完后在该次运行的 **Artifacts** 里下载：
   - `float-shell-debug` —— debug 签名，**下载即可直接安装**，日常自用选这个；
   - `float-shell-release` —— 未配置签名密钥时是未签名包（装不了），配置后是正式签名包。

### 正式签名（可选，想长期分发再做）

本地生成一个密钥库（一次性）：

```bash
keytool -genkeypair -v -keystore shell.keystore -alias floatshell \
  -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 shell.keystore   # 得到一长串 base64
```

在仓库 **Settings → Secrets and variables → Actions** 添加四个 Secret：

| Secret | 内容 |
| --- | --- |
| `SHELL_KEYSTORE_BASE64` | 上面 base64 输出 |
| `SHELL_KEYSTORE_PASSWORD` | 密钥库密码 |
| `SHELL_KEY_ALIAS` | `floatshell`（或你起的别名） |
| `SHELL_KEY_PASSWORD` | 密钥密码 |

之后每次构建的 release 包即为已签名版。注意：debug 包和 release 包
签名不同，互相覆盖安装前要先卸载旧的。

## 安装与首次设置

1. 把 APK 传到手机（微信文件传输助手 / 网盘 / 数据线均可），点开安装，
   系统提示「未知来源」时允许本次安装。
2. 打开 App → 正常登录账号。
3. 允许**通知权限**（首次启动会弹）。
4. 保活（收推送的关键，尤其国产 ROM）：
   - 系统设置里把「小手机」加入**电池优化白名单 / 无限制后台**；
   - 允许**自启动**（小米/华为/OPPO/vivo 在各自的手机管家里）;
   - 最近任务里把它**锁定**（下拉卡片 → 锁），避免一键清理杀掉。
5. 通知栏会有一条「小手机 · 后台连接」的常驻小通知——这是长连接保活的
   代价。不想看到可以长按它 → 把「后台连接」这个通知渠道关掉显示，
   **不要关「角色消息」渠道**。

设置 → 离线推送里点「测试」：杀掉后台，约 6 秒后应收到系统通知即为连通。

## 数据存放与迁移

壳内网页数据（聊天记录、角色等）存在 App 自己的 WebView 沙箱里，
和手机浏览器**不互通**。从浏览器搬家：

- 浏览器里 设置 → 数据管理 → **导出备份**，壳里同一入口**导入**；
- 或两边都登录同一账号，用**云端备份**过渡。

卸载 App 会清掉壳内数据，卸载前记得先导出或云备份。

## 更新模型

- **网页功能更新**：零成本。壳加载的是线上站点，Netlify 一部署，壳里即刻生效。
- **APK 更新**：只有改壳本身（推送逻辑、原生能力）才需要重新构建安装，预期很少。

## 实现速览

```
android-shell/
├── app/src/main/java/app/floatphone/shell/
│   ├── MainActivity.kt   # 全屏 WebView：站内导航/外链/文件选择/下载/返回键
│   ├── PushService.kt    # 前台服务：借 WebView Cookie 取配置 → WS 长连接订阅 shellpush:<userId>
│   └── BootReceiver.kt   # 开机自启
└── ...gradle 工程
```

- 壳的 UA 追加了 ` FloatShell/<版本>`，网页可借 `window.AndroidShell`
  或 UA 识别壳环境；桥上有 `getVersion()` / `openAppSettings()` /
  `requestIgnoreBatteryOptimization()` 三个方法。
- 推送服务首次连上后会向站点注册一条合成订阅（endpoint `shell:<userId>`），
  用途是让离线消息排期的「账号已订阅」门控放行；服务端对它只做
  Realtime 广播，不做 Web Push 投递。
- 壳内设置页的「离线推送」开关由壳自动接管（显示为已开启且不可关），
  Web Push 在 WebView 里本来就不可用。

## 服务端前提

- Supabase 项目已按 `docs/push-supabase.sql` 配好离线推送（pg_cron + 边缘函数）。
- `supabase/functions/push-generate/index.ts` 需要是包含 shellpush 广播的最新版
  （改动后需重新部署边缘函数）。
- Realtime 广播用 service key 直接调 HTTP API，无需额外建表或改配置。
