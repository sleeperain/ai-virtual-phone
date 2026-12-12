package app.floatphone.shell

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * APK 覆盖更新。
 *
 * Android 的硬限制：**应用不能静默安装自己**。能做的只有
 * 「检查 → 下载 → 拉起系统安装器 → 用户点一次确认」，最后那一下必须用户点。
 *
 * 两个前提，缺一不可：
 *   1) 新包与已装包的签名一致，否则系统拒绝覆盖（INSTALL_FAILED_UPDATE_INCOMPATIBLE）；
 *   2) versionCode 必须比已装的大，否则系统也拒绝。
 *
 * 版本信息来源：GitHub Release 的固定 tag `shell-latest`，里面有两个资产——
 *   version.json  {"versionCode":123,"versionName":"1.2.0","notes":"..."}
 *   floatOS.apk   已签名的安装包
 * 公开仓库无需 token；用固定 tag 而不是 latest，是为了让下载地址恒定不变。
 */
class UpdateChecker(private val context: Context) {

    companion object {
        private const val TAG = "shell-latest"
        private const val REPO = "sleeperain/ai-virtual-phone"
        private const val BASE = "https://github.com/$REPO/releases/download/$TAG"

        /** 版本清单（很小，直接 GET） */
        private const val MANIFEST_URL = "$BASE/version.json"
        /** 安装包。改打包方式时只改这里。 */
        private const val APK_URL = "$BASE/floatOS.apk"

        private const val APK_NAME = "floatOS-update.apk"
    }

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    /** 有下载任务在跑时不再接受第二次点击：重复下载会把 cache 目录写花。 */
    private val busy = AtomicBoolean(false)

    @Volatile
    private var lastDownloadPath: File? = null

    @Volatile
    private var lastError: String? = null

    fun getLastError(): String? = lastError

    private fun updateDir(): File = File(context.cacheDir, "shell-updates").apply { mkdirs() }

    /**
     * 比对远端 versionCode 与本机。返回 JSON 字符串（JS 桥只方便传字符串）：
     *   { ok, hasUpdate, current, latest, versionName, notes, error }
     */
    fun check(): String {
        val result = JSONObject()
        val current = BuildConfig.VERSION_CODE
        result.put("ok", false)
        result.put("current", current)
        result.put("hasUpdate", false)
        // 写法规避两件事：
        //   1) 不用 `return try { ... }`：try 的最后一个表达式不是 String，类型对不上；
        //   2) 不在 use{} 里写非局部 return：虽然 use 是 inline 所以合法，
        //      但和 catch 混在一起读起来容易出错，改成只填 result。
        try {
            val request = Request.Builder().url(MANIFEST_URL).build()
            val response = client.newCall(request).execute()
            response.use { res ->
                if (!res.isSuccessful) {
                    result.put("error", "版本清单获取失败（HTTP ${res.code}）")
                } else {
                    val body = res.body?.string().orEmpty()
                    val manifest = JSONObject(body)
                    val latest = manifest.optInt("versionCode", 0)
                    result.put("ok", true)
                    result.put("latest", latest)
                    result.put("versionName", manifest.optString("versionName"))
                    result.put("notes", manifest.optString("notes"))
                    result.put("hasUpdate", latest > current)
                }
            }
        } catch (error: Throwable) {
            result.put("error", error.message ?: error.javaClass.simpleName)
        }
        // Kotlin 的块体函数（fun x(): String { ... }）不会把最后一行表达式当返回值，
        // 必须显式 return。漏了就是 "A 'return' expression required in a function
        // with a block body"（CI 实报，UpdateChecker.kt:98）。
        return result.toString()
    }

    /** 是否已允许「安装未知应用」。没允许时拉起安装器会静默失败。 */
    fun canInstallPackages(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.packageManager.canRequestPackageInstalls()
        else true

    /** 跳「安装未知应用」授权页。 */
    fun openInstallPermissionSettings(): Boolean = try {
        context.startActivity(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (error: Throwable) {
        // 少数 ROM 没有这个页，退到应用详情页
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
        false
    }

    /**
     * 下载并拉起安装器。异步执行，立即返回
     *   { ok, status="downloading"|"needsPermission"|"error", message }
     * 下载完成与失败通过 onDone 回调主线程（用于 Toast）。
     */
    fun startDownload(onDone: (success: Boolean, message: String) -> Unit): String {
        val result = JSONObject()
        if (!busy.compareAndSet(false, true)) {
            result.put("ok", true)
            result.put("status", "downloading")
            result.put("message", "已在下载中，请稍候…")
            return result.toString()
        }
        if (!canInstallPackages()) {
            busy.set(false)
            result.put("ok", false)
            result.put("status", "needsPermission")
            result.put("message", "请先允许本应用安装未知应用")
            return result.toString()
        }

        result.put("ok", true)
        result.put("status", "downloading")
        result.put("message", "正在下载更新…")

        thread(name = "shell-update") {
            lastError = null
            var success = false
            var message = "更新下载完成，请在弹出的安装界面确认"
            try {
                val target = File(updateDir(), APK_NAME)
                if (target.exists()) target.delete()
                val request = Request.Builder().url(APK_URL).build()
                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IllegalStateException("下载失败（HTTP ${response.code}）")
                    val body = response.body ?: throw IllegalStateException("下载内容为空")
                    target.outputStream().use { output -> body.byteStream().copyTo(output) }
                }
                if (target.length() < 1024L * 100) {
                    // 常见于 CDN 返回了一个错误页而不是 APK，交给安装器只会得到「解析包时出现问题」
                    target.delete()
                    throw IllegalStateException("下载到的文件不是有效安装包")
                }
                lastDownloadPath = target
                success = true
                launchInstaller(target)
            } catch (error: Throwable) {
                lastError = error.message ?: error.javaClass.simpleName
                message = "更新失败：$lastError"
            } finally {
                busy.set(false)
            }
            android.os.Handler(context.mainLooper).post { onDone(success, message) }
        }
        return result.toString()
    }

    /** 用 FileProvider 把 cache 里的 APK 交给系统包安装器。 */
    private fun launchInstaller(apk: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(intent)
    }

    /** 清理上次下载残留（安装完成后 cache 里那份就没用了）。 */
    fun clearCache() {
        runCatching { updateDir().listFiles()?.forEach { it.delete() } }
        lastDownloadPath = null
    }
}
