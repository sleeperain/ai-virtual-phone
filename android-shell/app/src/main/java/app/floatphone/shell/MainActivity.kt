package app.floatphone.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import org.json.JSONObject

/**
 * Float 小手机安卓壳：全屏 WebView 直接加载线上站点。
 * 网页每次部署即时生效，本壳只负责原生能力（推送长连接、文件上下行、外链）。
 */
class MainActivity : AppCompatActivity() {

    companion object {
        val SITE_URL: String = BuildConfig.SITE_URL
        /** 1.4.0：新增角色定时唤醒（AlarmManager，不依赖推送云）。 */
        const val VERSION = "1.4.0"
        /** 来电接听等场景的站内深链（必须以 SITE_URL 开头，否则忽略） */
        const val EXTRA_OPEN_URL = "open_url"
    }

    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    /** 网页的下载落盘通道（blob 在 WebView 里存不下来，见 ShellDownloads.kt）。 */
    private lateinit var downloads: ShellDownloads
    /** 系统闹钟（只能新建，见 AlarmScheduler.kt）。 */
    private lateinit var alarms: AlarmScheduler
    /** 真实日历读写（只碰 floatOS 专用日历，见 CalendarBridge.kt）。 */
    private lateinit var calendar: CalendarBridge
    /** 角色定时唤醒（系统闹钟，见 TimedWakeAlarm.kt）。 */
    private lateinit var timedWakes: TimedWakeAlarm
    /** 网络状态只读快照（见 NetworkStatus.kt）。 */
    private lateinit var networkStatus: NetworkStatus
    /** 城市级定位（见 CoarseLocation.kt）。只声明了 COARSE，系统不会给精确位置。 */
    private lateinit var coarseLocation: CoarseLocation

    /**
     * 定位权限申请。回调里不做事：系统弹窗是异步的，
     * 网页侧应该回到前台后用 hasLocationPermission() 再查一次真实状态。
     */
    private val locationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* 结果由网页回来时自查 */ }

    /**
     * 日历运行时权限申请。回调里不做事：系统弹窗是异步的，
     * 网页侧应该回到前台后用 hasCalendarReadPermission() 再查一次真实状态。
     */
    private val calendarPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { /* 结果由网页回来时自查 */ }

    /** 点通知进来时要打开的会话；等 onPageFinished 再注入，冷启动时不能早于 JS 就绪 */
    private var pendingOpenSessionId: String? = null
    /** APK 覆盖更新（见 UpdateChecker.kt）。 */
    private lateinit var updater: UpdateChecker
    /** 应用使用时长（见 AppUsageReader.kt）。 */
    private lateinit var usageReader: AppUsageReader
    /** 通知权限本次进程内是否已经申请过：避免每一次 onResume 都弹一次 */
    private var pendingNotifAsk = false

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        val data = result.data?.data
        callback.onReceiveValue(if (data != null) arrayOf(data) else emptyArray())
    }

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        // 不再以「授权结果」决定是否启动推送服务：前台服务本身不需要通知权限
        // 也能跑，只是通知显示不出来。以前授权失败就什么都不做，导致用户在
        // 系统里后来把权限打开也毫无作用（这条路径只会走一次，且拒绝两次后
        // 系统不再弹窗，launcher 会直接返回 false）。启动逻辑统一由
        // ensurePushService() 负责，它会在 onResume 里反复核对。
        ensurePushService()
    }

    // Android 8/9 写公共「下载」目录需要存储权限（10+ 走 MediaStore，不需要）。
    // 拒绝也不拦启动：真到导出那一步才会失败，错误由 ShellDownloads 给出可读说明。
    private val storagePermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* 结果由 ShellDownloads 在写入时再判一次 */ }

    // 网页侧 getUserMedia（通话按住说话、语音条录音、视频通话摄像头）触发的
    // WebView 权限请求：先要系统运行时权限，拿到后再转授给页面。
    // 不实现 onPermissionRequest 时 WebView 会静默拒绝，页面永远拿不到麦克风。
    private var pendingWebPermissionRequest: android.webkit.PermissionRequest? = null

    private val webPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        val request = pendingWebPermissionRequest ?: return@registerForActivityResult
        pendingWebPermissionRequest = null
        val granted = request.resources.filter { resource ->
            webResourcePermissions(resource).all {
                ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
            }
        }
        if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
    }

    private fun webResourcePermissions(resource: String): List<String> = when (resource) {
        android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE -> listOf(Manifest.permission.RECORD_AUDIO)
        android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE -> listOf(Manifest.permission.CAMERA)
        else -> emptyList()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, true)
        downloads = ShellDownloads(this)
        alarms = AlarmScheduler(this)
        calendar = CalendarBridge(this)
        timedWakes = TimedWakeAlarm(this)
        // 上次进程被杀时留下的预约：闹钟本身还在系统里，这里只补一次「已过期的清掉」
        runCatching { timedWakes.restoreAll() }
        networkStatus = NetworkStatus(this)
        coarseLocation = CoarseLocation(this)
        updater = UpdateChecker(this)
        usageReader = AppUsageReader(this)
        // 音量键默认调媒体流：WebView 里的语音条/TTS 都走媒体流播放，
        // 不设的话短音频没在播时按键调的是铃声，用户感觉"音量键无效、声音巨大"
        volumeControlStream = AudioManager.STREAM_MUSIC

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            userAgentString = "$userAgentString FloatShell/$VERSION"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)

        webView.addJavascriptInterface(ShellBridge(), "AndroidShell")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                val scheme = url.scheme ?: return false
                // 站内导航留在壳里；http(s) 外链和自定义协议（shortcuts:// 等）交给系统
                if (scheme == "http" || scheme == "https") {
                    if (url.host == Uri.parse(SITE_URL).host) return false
                    return runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, url)); true
                    }.getOrDefault(true)
                }
                return runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, url)); true
                }.getOrDefault(true)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                // 页面就绪后才注入：冷启动时事件早于 JS 引擎准备好会被丢掉
                pendingOpenSessionId?.let { sessionId ->
                    pendingOpenSessionId = null
                    injectOpenSession(view, sessionId)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) {
                val supported = request.resources.filter { webResourcePermissions(it).isNotEmpty() }
                if (supported.isEmpty()) { request.deny(); return }
                val missing = supported.flatMap { webResourcePermissions(it) }
                    .distinct()
                    .filter { ContextCompat.checkSelfPermission(this@MainActivity, it) != PackageManager.PERMISSION_GRANTED }
                if (missing.isEmpty()) { request.grant(supported.toTypedArray()); return }
                if (pendingWebPermissionRequest != null) { request.deny(); return }
                pendingWebPermissionRequest = request
                webPermissionLauncher.launch(missing.toTypedArray())
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                filePathCallback?.onReceiveValue(emptyArray())
                filePathCallback = callback
                return runCatching {
                    fileChooserLauncher.launch(params.createIntent()); true
                }.getOrElse {
                    filePathCallback = null; false
                }
            }
        }

        // 备份导出等下载：交给系统下载管理器，落到公共下载目录
        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            runCatching {
                if (url.startsWith("blob:") || url.startsWith("data:")) {
                    // blob/data 现在由页面经 AndroidShell 桥分段写盘（ShellDownloads.kt），
                    // 正常情况下根本走不到这里。真走到这里说明页面没认出壳环境，
                    // 以前那句「正在导出…」只会让用户干等，改成明确说明。
                    Toast.makeText(this, "此文件需要应用内保存，请重试或更新应用", Toast.LENGTH_SHORT).show()
                    return@DownloadListener
                }
                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    addRequestHeader("User-Agent", userAgent)
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS,
                        android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType),
                    )
                }
                (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
                Toast.makeText(this, "已开始下载到「下载」目录", Toast.LENGTH_SHORT).show()
            }
        })

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
            }
        })

        // 点「角色消息」通知冷启动：记下要打开的会话，等页面加载完再注入
        pendingOpenSessionId = intent?.getStringExtra(PushService.EXTRA_OPEN_SESSION_ID)
        intent?.removeExtra(PushService.EXTRA_OPEN_SESSION_ID)

        // 冷启动带深链（如来电接听）直接加载目标；否则加载首页
        webView.loadUrl(consumeOpenUrl(intent) ?: SITE_URL)
        ensurePushService()
        ensureLegacyStoragePermission()
    }

    /**
     * 把「要打开哪个会话」交给网页：写 window.__shellOpenSessionId 并派发事件。
     *
     * 为什么用注入而不是改 URL：站内是 SPA，loadUrl 带 query 会触发整页重载，
     * 用户刚点通知就得看一次全屏加载。注入变量 + 自定义事件是零重载的。
     * 网页侧的消费方见 lib/shell-bridge.ts 的 consumePendingOpenSession()。
     */
    private fun injectOpenSession(view: WebView, sessionId: String) {
        val quoted = org.json.JSONObject.quote(sessionId)
        view.evaluateJavascript(
            "(function(){try{" +
                "window.__shellOpenSessionId=$quoted;" +
                "window.dispatchEvent(new CustomEvent('shell-open-session',{detail:{sessionId:$quoted}}));" +
                "}catch(e){}})();",
            null,
        )
    }

    /** Android 8/9 写公共「下载」目录要存储权限；10+ 走 MediaStore 不需要。 */
    private fun ensureLegacyStoragePermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return
        @Suppress("DEPRECATION")
        val permission = Manifest.permission.WRITE_EXTERNAL_STORAGE
        if (ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED) return
        runCatching { storagePermissionLauncher.launch(permission) }
    }

    /** singleTask：App 已在运行时（如全屏来电页接听）通过 onNewIntent 送达深链 */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val target = consumeOpenUrl(intent) ?: return
        // SPA 已加载：loadUrl 到同页 hash 只触发 hashchange，不会整页重载
        webView.loadUrl(target)
    }

    private fun consumeOpenUrl(intent: Intent?): String? {
        val target = intent?.getStringExtra(EXTRA_OPEN_URL) ?: return null
        intent.removeExtra(EXTRA_OPEN_URL)
        return target.takeIf { it.startsWith(SITE_URL) }
    }

    /**
     * 启动推送前台服务，并在需要时补一次通知权限申请。
     *
     * 两件事必须分开：**服务要不要跑**和**通知能不能显示**。
     * 旧实现把两者绑在一起（没权限就不启动服务），结果是用户拒绝一次
     * ——或系统在拒绝两次后不再弹窗——推送就永久性死掉，而界面上没有任何
     * 提示，用户去系统设置里打开权限也救不回来（只走 onCreate 一次）。
     *
     * 现在：服务无条件启动；权限只决定通知是否可见，缺失就申请一次，
     * 申请用 pendingNotifAsk 保证每个进程生命周期只问一次，不会反复骚扰。
     */
    private fun ensurePushService() {
        PushService.start(this)
        if (Build.VERSION.SDK_INT < 33) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        if (pendingNotifAsk) return
        pendingNotifAsk = true
        runCatching { notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
    }

    override fun onResume() {
        super.onResume()
        // 恢复 WebView 的运行状态并通知页面「可见了」。
        // 配合下面的 onPause：网页靠 document.visibilityState 判断要不要弹系统通知
        //（前台已经在弹横幅了，再弹一条系统通知是骚扰）。不调这两个方法时 WebView
        // 永远认为自己可见，切到后台也不会有任何 visibilitychange。
        runCatching { webView.onResume() }
        // 用户可能刚在系统设置里开了通知权限/关掉了电池限制，回到前台就同步一次状态
        ensurePushService()
    }

    override fun onPause() {
        // 让 WebView 进入后台态：页面的 visibilitychange 才会触发 hidden。
        // 注意不要用 pauseTimers()——那会连网页的定时器一起停掉，
        // 后台消息生成（follow-up 等）就断了。
        runCatching { webView.onPause() }
        super.onPause()
    }

    override fun onDestroy() {
        CookieManager.getInstance().flush()
        webView.destroy()
        super.onDestroy()
    }

    /** 暴露给网页的原生桥（网页侧可用 window.AndroidShell 特性检测壳环境）。 */
    inner class ShellBridge {
        @JavascriptInterface
        fun getVersion(): String = VERSION

        /** 打开本应用的系统设置页（引导用户关电池限制、开自启动）。 */
        @JavascriptInterface
        fun openAppSettings() {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }

        /** 请求忽略电池优化（保活关键一步）。 */
        @SuppressLint("BatteryLife")
        @JavascriptInterface
        fun requestIgnoreBatteryOptimization() {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }

        // ── 下载落盘 ────────────────────────────────────────────────
        // 网页侧封装在 lib/shell-bridge.ts，调用方是 lib/download-utils.ts。
        // 分三段（begin / append / finish）而不是一把梭，是为了不把整份备份的
        // base64 字符串一次性塞过 JS 桥（几十 MB 会两边各留一份，手机上必 OOM）。

        /** 开始保存，返回 token；空串表示失败，原因用 getLastError() 取。 */
        @JavascriptInterface
        fun beginSave(filename: String, mimeType: String, subdir: String): String =
            downloads.begin(filename, mimeType, subdir)

        /** 追加一段 base64。返回 false 表示写失败，会话已作废。 */
        @JavascriptInterface
        fun appendChunk(token: String, base64: String): Boolean = downloads.append(token, base64)

        /** 收尾，返回给用户看的落点（如 Download/float/xxx.zip）；空串表示失败。 */
        @JavascriptInterface
        fun finishSave(token: String): String = downloads.finish(token)

        @JavascriptInterface
        fun abortSave(token: String) {
            downloads.abort(token)
        }

        @JavascriptInterface
        fun getLastError(): String = downloads.getLastError() ?: ""

        /** 当前下载子目录（相对系统「下载」目录）。 */
        @JavascriptInterface
        fun getDownloadSubdir(): String = downloads.getSubdir()

        /** 设置下载子目录，返回清洗后真正生效的值。 */
        @JavascriptInterface
        fun setDownloadSubdir(subdir: String): String = downloads.setSubdir(subdir)

        /** 给设置界面显示的落点，如「Download/float」。 */
        @JavascriptInterface
        fun describeDownloadDir(): String = downloads.describeDir()

        // ── 通知权限状态（网页侧据此显示「去开通知」引导） ──────────────

        @JavascriptInterface
        fun hasNotificationPermission(): Boolean =
            Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED

        /** 跳本应用的系统通知设置页（不是应用详情页，少点两下）。 */
        @JavascriptInterface
        fun openNotificationSettings() {
            runCatching {
                val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                } else {
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                }
                startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }

        // ── 覆盖更新（见 UpdateChecker.kt） ────────────────────────────

        /** 检查更新。返回 JSON 字符串，见 UpdateChecker.check()。 */
        @JavascriptInterface
        fun checkForUpdate(): String = updater.check()

        /** 是否已允许安装未知应用。 */
        @JavascriptInterface
        fun canInstallApk(): Boolean = updater.canInstallPackages()

        /** 跳「安装未知应用」授权页。 */
        @JavascriptInterface
        fun openInstallPermission(): Boolean = updater.openInstallPermissionSettings()

        /**
         * 下载并拉起安装器（异步，立即返回 JSON）。
         * 完成/失败的结果通过 window 事件 shell-update-result 派发回网页。
         */
        @JavascriptInterface
        fun downloadAndInstallUpdate(): String {
            val payload = updater.startDownload { success, message ->
                val detail = JSONObject().apply {
                    put("success", success)
                    put("message", message)
                }.toString()
                // 在 UI 线程回抛给网页；调用点已经保证在 main looper
                runCatching {
                    webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('shell-update-result',{detail:$detail}))",
                        null,
                    )
                }
            }
            return payload
        }

        /** 清掉缓存里下载过的安装包。 */
        @JavascriptInterface
        fun clearUpdateCache() {
            updater.clearCache()
        }

        // ── 本地通知（不依赖 Supabase，见 PushService.showLocalMessage） ──────
        // 网页在 App 内检测到新角色消息时调用。点通知会回到本 App 并
        // 通过 shell-open-session 事件让网页切到那个会话（见 injectOpenSession）。

        /**
         * 弹一条本地通知。sessionId 用于点击跳转：为空则只打开 App。
         * 返回 true 表示已经交给系统（不代表用户允许通知——权限状态用
         * hasNotificationPermission() 单独查）。
         */
        @JavascriptInterface
        fun showLocalNotification(title: String, body: String, sessionId: String): Boolean = runCatching {
            PushService.showLocalMessage(
                this@MainActivity,
                title.ifEmpty { "小手机" },
                body.ifEmpty { "有新消息" },
                sessionId,
            )
            true
        }.getOrDefault(false)

        // ── 系统闹钟（见 AlarmScheduler.kt） ────────────────────────────
        // 只能新建，不能读取/修改/删除已有闹钟——系统没开这个口子。
        // 返回 JSON 字符串；dayRolled=true 表示「今天这个点已过，已设到明天」。

        @JavascriptInterface
        fun setAlarm(hour: Int, minute: Int, label: String): String =
            alarms.setAlarm(hour, minute, label, null)

        /** 带重复日（1=周一 … 7=周日）的闹钟。部分 ROM 会忽略重复日。 */
        @JavascriptInterface
        fun setRepeatingAlarm(hour: Int, minute: Int, label: String, daysCsv: String): String {
            val days = daysCsv.split(',')
                .mapNotNull { it.trim().toIntOrNull() }
                .filter { it in 1..7 }
                .distinct()
                .toIntArray()
            return alarms.setAlarm(hour, minute, label, days.takeIf { it.isNotEmpty() })
        }

        /** 最近一个已设闹钟的触发时间（毫秒）；读不到返回 -1。 */
        @JavascriptInterface
        fun nextAlarmAt(): Long = alarms.nextAlarmAt()

        // ── 角色定时唤醒（见 TimedWakeAlarm.kt） ──────────────────────
        // 和上面那几个方法不是一回事：上面是「在系统时钟里新建一个闹钟」（用户能看见），
        // 这里是「本应用自己的定时任务」，用来解决 App 被杀之后
        // 「说好一小时后找我，结果什么都没有」的问题。全程不依赖 Supabase。

        /**
         * 预约一条定时唤醒。fireAt 是毫秒时间戳（网页侧 TimedWakeSchedule.fireAt）。
         * 到点（+90s 缓冲）弹本地通知；返回 JSON，见 TimedWakeAlarm.arm()。
         */
        @JavascriptInterface
        fun scheduleTimedWake(id: String, fireAt: Long, title: String, body: String, sessionId: String): String =
            timedWakes.schedule(id, fireAt, title, body, sessionId)

        /** 撤掉一条定时唤醒（网页处理完、或用户取消预约时调用）。 */
        @JavascriptInterface
        fun cancelTimedWake(id: String) {
            timedWakes.cancel(id)
        }

        /** 全部撤掉。 */
        @JavascriptInterface
        fun cancelAllTimedWakes() {
            timedWakes.cancelAll()
        }

        /** 当前还挂着的预约（JSON 数组字符串），供网页侧对账。 */
        @JavascriptInterface
        fun listTimedWakes(): String = timedWakes.list()

        /** 是否已获得「精确闹钟」权限（13+ 装好即有；12/14 可能需要用户手动开）。 */
        @JavascriptInterface
        fun hasExactAlarmPermission(): Boolean = timedWakes.canScheduleExact()

        // ── 网络状态（见 NetworkStatus.kt） ────────────────────────────
        // 只读、不要任何额外权限（ACCESS_NETWORK_STATE 早已声明）。
        // 给不出信号强度和 WiFi 名称，也不该给——那两个要定位权限。

        /** 当前网络快照。返回 JSON，见 NetworkStatus.snapshot()。 */
        @JavascriptInterface
        fun queryNetworkStatus(): String = networkStatus.snapshot()

        // ── 城市级定位（见 CoarseLocation.kt） ─────────────────────────
        // 算上 manifest 只声明了 ACCESS_COARSE_LOCATION，系统不会给精确位置。
        // 返回值里的坐标是「城市中心」，不是用户所在坐标。

        /** 是否已获得定位权限。 */
        @JavascriptInterface
        fun hasLocationPermission(): Boolean = coarseLocation.hasPermission()

        /**
         * 申请定位权限。
         *
         * 返回 true 表示「已授权」或「弹窗已经拉起来了」——**不代表用户点了允许**。
         * 系统弹窗是异步的，网页侧要回到前台后再用 hasLocationPermission() 查一次。
         */
        @JavascriptInterface
        fun requestLocationPermission(): Boolean {
            if (coarseLocation.hasPermission()) return true
            return runCatching {
                locationPermissionLauncher.launch(Manifest.permission.ACCESS_COARSE_LOCATION)
            }.isSuccess
        }

        /** 查当前城市。返回 JSON，见 CoarseLocation.query()。 */
        @JavascriptInterface
        fun queryLocationCity(): String = coarseLocation.query()

        /** 跳「闹钟和提醒」授权页。返回 false 表示系统版本没有该页面。 */
        @JavascriptInterface
        fun openExactAlarmSettings(): Boolean = timedWakes.openExactAlarmSettings()

        // ── 真实日历（见 CalendarBridge.kt） ────────────────────────────
        // 读写都只针对 floatOS 专用日历，不碰用户原有日历。

        @JavascriptInterface
        fun hasCalendarReadPermission(): Boolean = calendar.hasRead()

        @JavascriptInterface
        fun hasCalendarWritePermission(): Boolean = calendar.hasWrite()

        /**
         * 申请日历读写权限。
         *
         * 返回 true 表示「已授权」或「权限弹窗已经拉起来了」——**不代表用户点了允许**。
         * 系统弹窗是异步的，想知道结果，网页侧要回到前台后用 hasCalendar*Permission()
         * 再查一次。
         *
         * 为什么不能只返回 hasBoth()：第一次调用时权限必然还没给，那样返回 false 会让
         * 网页把「弹窗正常打开了」误判成「系统页打不开」，弹出错误的提示。
         */
        @JavascriptInterface
        fun requestCalendarPermission(): Boolean {
            if (calendar.hasBoth()) return true
            return runCatching {
                calendarPermissionLauncher.launch(
                    arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
                )
            }.isSuccess
        }

        /** 探测：能读吗、能写吗、能不能建专用日历、有哪些日历。返回 JSON。 */
        @JavascriptInterface
        fun probeCalendar(): String = calendar.probe()

        /** 写一条日程到专用日历。参数与返回见 CalendarBridge.insertEvent。 */
        @JavascriptInterface
        fun insertCalendarEvent(payloadJson: String): String = calendar.insertEvent(payloadJson)

        /** 查未来 days 天的日程（只读专用日历）。 */
        @JavascriptInterface
        fun queryCalendarEvents(days: Int): String = calendar.queryEvents(days)

        // ── 应用使用时长（见 AppUsageReader.kt） ────────────────────────

        /** 是否已获得「使用情况访问权限」。 */
        @JavascriptInterface
        fun hasUsageAccess(): Boolean = usageReader.hasUsageAccess()

        /** 跳「使用情况访问权限」设置页。 */
        @JavascriptInterface
        fun openUsageAccessSettings(): Boolean = usageReader.openUsageAccessSettings()

        /** 查最近 days 天各应用用时，返回 JSON 字符串（见 AppUsageReader.query）。 */
        @JavascriptInterface
        fun queryAppUsage(days: Int): String = usageReader.query(days)
    }
}
