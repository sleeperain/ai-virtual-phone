# 安卓壳权限清单

> 改 `android-shell/app/src/main/AndroidManifest.xml` 时对照这一页。
> 最后更新：随「城市级定位」那批一起。

## 为什么按「用户会不会看到提示」分组

权限在安卓里分成好几档，用户看到的东西完全不同：

- **普通权限**：装好就有，用户一辈子不会看到任何提示；
- **运行时权限**：第一次用到时弹窗，用户点「允许/拒绝」；
- **特殊权限**：没有弹窗，必须用户自己进系统设置里翻出来打开。

三档里**只有特殊权限会"看起来很开了其实没开"**——功能静默失效，用户和开发者都看不出来。
所以排查「某个功能不好使」时，优先怀疑第三组。

---

## 一、普通权限（安装即授予）

| 权限 | 用途 | 代码里在哪用 |
|---|---|---|
| `INTERNET` | 联网 | 全局 |
| `ACCESS_NETWORK_STATE` | 网络状态 | `NetworkStatus.kt` |
| `VIBRATE` | 来电/消息振动 | `CallAlert.kt` |
| `SET_ALARM` | 在系统时钟里**新建**闹钟 | `AlarmScheduler.kt` |
| `USE_EXACT_ALARM` | 应用自己的精确闹钟（13+） | `TimedWakeAlarm.kt` |
| `FOREGROUND_SERVICE` | 前台服务 | `PushService.kt` |
| `FOREGROUND_SERVICE_DATA_SYNC` | 前台服务的 dataSync 类型 | `PushService.kt` |
| `RECEIVE_BOOT_COMPLETED` | 开机自启 | `BootReceiver.kt` |

这几条不需要任何处理，声明了就有。

---

## 二、运行时权限（系统弹窗）

| 权限 | 用途 | 拒绝的后果 | 授权入口 |
|---|---|---|---|
| `POST_NOTIFICATIONS` | 通知（Android 13+） | 收不到角色消息通知 | 首次启动自动申请；也可在权限页跳系统设置 |
| `READ_CALENDAR` + `WRITE_CALENDAR` | 真实日历（只碰 floatOS 专用日历） | 角色读写不了日程 | 权限页「去设置」 |
| `RECORD_AUDIO` | 语音条、按住说话 | 发不了语音 | WebView `onPermissionRequest` 转授 |
| `CAMERA` | 视频通话 | 打不了视频 | 同上 |
| `ACCESS_COARSE_LOCATION` | 城市级定位 | 角色不知道你在哪 | 权限页「去设置」 |

### 定位为什么只有 COARSE

**这一条是整个清单里最需要注意的**：manifest 里**只有 `ACCESS_COARSE_LOCATION`，
没有 `ACCESS_FINE_LOCATION`**，这是刻意的。

安卓的规则是「系统怎么问用户，取决于声明了什么」：

- 只声明 COARSE → 系统直接给模糊定位（约 1~3 公里），**不弹**「是否允许精确位置」；
- 两个都声明 → Android 12+ 会弹精确/大致的二选一，用户可能选精确。

所以「只到城市级」是靠声明保证的，**不是拿到精确再自己丢掉**。再加一层：
`CoarseLocation.kt` 拿到模糊坐标后只做一次反向地理编码，交出去的是
**城市名 + 城市中心坐标**，用户站的那条街不会出现在返回值、聊天记录或
任何 MCP 请求里。

⚠️ **不要"顺手"把 FINE 加上**。加了之后系统会变成询问精确位置，
用户看到的权限提示变了，而功能上完全不需要。

---

## 三、特殊权限（必须手动去系统设置开）

**排查「功能不好使」先查这一组。**

| 权限 | 系统里的位置 | 用途 | 没开的症状 |
|---|---|---|---|
| `PACKAGE_USAGE_STATS` | 设置 → 应用 → 特殊权限 → 使用情况访问权限 | 角色「查看手机使用时长」 | 工具返回「未获得权限」 |
| `SCHEDULE_EXACT_ALARM` | 设置 → 应用 → 特殊权限 → 闹钟和提醒 | Android 12/13 的精确闹钟路径 | 提醒会晚几分钟到十几分钟（不精确的兜底仍生效） |
| `REQUEST_INSTALL_PACKAGES` | 设置 → 应用 → 特殊权限 → 安装未知应用 | APK 覆盖更新 | 更新时拉不起安装器 |
| `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` | 设置 → 电池 → 应用耗电管理（各家叫法不同） | 后台保活 | 进程被冻结，闹钟和推送一起哑掉 |

国产 ROM（ColorOS / MIUI / HyperOS 等）**除了电池优化，还要单独开「自启动」**，
否则重启手机后 `BootReceiver` 根本不执行。这一项没有稳定可跳转的 Intent，
只能让用户自己翻：设置 → 应用 → 自启动管理。

---

## 四、按系统版本收窄的

| 权限 | 限制 | 原因 |
|---|---|---|
| `WRITE_EXTERNAL_STORAGE` | `maxSdkVersion="28"` | Android 10+ 走 `MediaStore.Downloads`，不需要它。加限制免得在 10+ 上多要一个用户看不懂的权限 |
| `USE_FULL_SCREEN_INTENT` | Android 14+ 需用户确认 | 来电全屏 |

`USE_EXACT_ALARM` 和 `SCHEDULE_EXACT_ALARM` 是同一功能的两条路径：
前者 13+ 装好即授予，后者是老路径、14 之后对新装默认不授予。
两条都声明，代码里用 `canScheduleExact()` 自查后决定用哪个。

---

## 五、uses-feature（不是权限）

```xml
<uses-feature android:name="android.hardware.camera" android:required="false" />
<uses-feature android:name="android.hardware.microphone" android:required="false" />
```

`required="false"` 不能省：写成 true 的话，没有摄像头的设备（电视盒、部分平板）
在应用市场里会被判成不兼容，装都装不上。

---

## 六、刻意**没有**申请的权限

记在这里是为了避免以后有人"顺手补上"。

| 权限 | 为什么不要 |
|---|---|
| `ACCESS_FINE_LOCATION` | 见上文。加了会改变系统询问方式 |
| `READ_SMS` | 只给默认短信应用，基本申请不到；通过通知监听绕路会引入更大的隐私问题 |
| `READ_CONTACTS` / `READ_PHONE_STATE` | 与本产品定位无关，纯增授权负担 |
| `SYSTEM_ALERT_WINDOW` | 悬浮球是网页内的，不需要真正的系统悬浮窗 |
| `QUERY_ALL_PACKAGES` | 能让「使用时长」显示出应用名和图标，但 Google Play 对此有审核要求。自己用可以加 |
| `BIND_NOTIFICATION_LISTENER_SERVICE` | 可读全部通知内容，隐私风险极高，已明确否决 |
| `FOREGROUND_SERVICE_MEDIA_PLAYBACK` | 音乐在 WebView 里播，不需要原生媒体服务 |

---

## 七、权限设置页里的开关

「设置 → Android 权限设置」把两件事摆在同一行：

- **上面的小字**：系统权限状态（已授权 / 未获得 + 「去设置」）；
- **右边的开关**：允不允许**角色**调用这个工具。

两者是「与」的关系。分开是因为经常出现「系统给了权限，但角色开关没开」，
或者反过来——用户会以为是功能坏了。

页面按**分组**展示，每组上方一行灰色小字组名（`.android-perm-group-title`）。
分组依据是「用户会去哪找这个东西」，不是权限的技术类型——
「设置手机闹钟」用 `SET_ALARM`、「角色定时唤醒」用 `AlarmManager`，实现毫无关系，
但用户想到的都是"闹钟"，所以同组。

| 分组 | 开关 | 系统权限 | 角色能力 ID |
|---|---|---|---|
| 系统权限 | 读取手机使用时长 | `PACKAGE_USAGE_STATS` | `app_usage` |
| 系统权限 | 查看网络状态 | **无** | `network_status` |
| 通知 | 本地消息通知 | `POST_NOTIFICATIONS` | 聊天设置里的「消息提醒」 |
| 日历 | 读写真实手机日程 | `READ/WRITE_CALENDAR` | `real_calendar` |
| 闹钟 | 设置手机闹钟 | `SET_ALARM`（自动） | `real_alarm` |
| 闹钟 | 角色定时唤醒 | `SCHEDULE_EXACT_ALARM` | `timed_wake` |
| 定位 | 知道你在哪个城市 | `ACCESS_COARSE_LOCATION` | `user_location` |
| 后台保活 | 关闭电池优化 | — | 无开关，纯跳转 |
| 后台保活 | 应用设置（自启动） | — | 无开关，纯跳转 |

分组定义在 `lib/android-permissions.ts`：

- `AndroidPermissionGroup`：`system` / `notification` / `calendar` / `alarm` / `location`
- 每个条目带 `group` 字段决定归属；
- `getAndroidPermissionGroups()` 按 `ANDROID_PERMISSION_GROUP_ORDER` 切组，
  **空组不返回**——将来某条被删掉时不会留下只有标题的空段落；
- 「后台保活」不走这套数据（它没有系统权限也没有角色开关），
  在 `components/settings/android-permissions.tsx` 里单独渲染成一段。

### 两个特殊的开关

**「角色定时唤醒」**：`requiresPermission: false`。没有精确闹钟权限也能用，
只是可能晚几分钟（退到 `setAndAllowWhileIdle`）。按别的条目那样禁用开关
会让用户以为功能坏了。

**「查看网络状态」**：完全不需要权限，状态永远显示「无需授权」。
`requiresPermission: false`。

但两者在**「当前壳版本不支持」时一律禁用**——那种情况开了也调不通。

---

## 排查顺序

功能不生效时，按这个顺序查：

1. **壳版本够不够**：老 APK 上没有新的桥方法，页面显示「当前客户端版本暂不支持」；
2. **特殊权限开了没**：第三组，最容易"以为开了"；
3. **角色开关开了没**：权限页右边的开关；
4. **是不是浏览器**：所有原生能力在浏览器里都不存在，这是沙箱边界不是 bug。
