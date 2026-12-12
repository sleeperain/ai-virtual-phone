package app.floatphone.shell

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import androidx.annotation.RequiresApi
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * 网页侧「下载」的原生落盘通道。
 *
 * 为什么需要它：WebView 不支持 blob: URL 下载——`setDownloadListener` 收到 blob: 时
 * 只能 ignore（DownloadManager 无法接受 blob，页面里的 a[download] 也存不了文件）。
 * 而小手机的备份导出（lib/download-utils.ts 的 downloadFile）正是
 * `URL.createObjectURL(blob)` + `a[download]`，于是在壳里点「导出备份」只会看到
 * 一句「正在导出…」，文件永远不出现。
 *
 * 这里提供分段写入接口，由网页把 Blob 切成 base64 分片逐段送过来，
 * 原生侧拼成文件写进系统「下载」目录下的子目录：
 *   - Android 10+：走 MediaStore.Downloads，无需任何存储权限，
 *     IS_PENDING 保证文件写完之前不被相册/文件管理器看到半成品；
 *   - Android 8/9：走公共 Downloads 目录的 FileOutputStream，
 *     需要 WRITE_EXTERNAL_STORAGE（manifest 里 maxSdkVersion=28）。
 *
 * 为什么分段：整份备份的 base64 字符串可能有几十 MB，一次性通过 JS 桥传会同时
 * 在 JS 堆和 Java 堆里各留一份，手机上极易 OOM。分段后常驻内存只有一片。
 *
 * 会话（token → 输出流）存在 ConcurrentHashMap 里，因为 JS 桥的调用线程
 * （JavaBridge）与主线程不同，且多次调用之间不保证同线程。
 */
class ShellDownloads(private val context: Context) {

    companion object {
        private const val PREFS = "float_shell"
        private const val KEY_SUBDIR = "download_subdir"

        /** 默认落点：Download/float/ */
        const val DEFAULT_SUBDIR = "float"

        private const val MAX_SUBDIR_DEPTH = 3
        private const val MAX_SEGMENT_LEN = 40
        private const val MAX_FILENAME_LEN = 120
    }

    private class Session(
        val output: OutputStream,
        /** MediaStore 插入的记录（Android 10+），失败时要删掉 */
        val uri: Uri?,
        /** Android 8/9 的目标文件，失败时要删掉 */
        val file: File?,
        /** 给用户看的落点，如 Download/float/xxx.zip */
        val display: String,
    )

    private val sessions = ConcurrentHashMap<String, Session>()

    @Volatile
    private var lastError: String? = null

    fun getLastError(): String? = lastError

    private fun prefs() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    // ── 下载子目录 ──────────────────────────────────────────────

    fun getSubdir(): String = prefs().getString(KEY_SUBDIR, DEFAULT_SUBDIR) ?: DEFAULT_SUBDIR

    /** 保存子目录。非法字符会被清掉，返回最终生效的值。 */
    fun setSubdir(raw: String): String {
        val clean = sanitizeSubdir(raw)
        prefs().edit().putString(KEY_SUBDIR, clean).apply()
        return clean
    }

    /** 给界面显示用，如「下载/float」 */
    fun describeDir(): String {
        val subdir = getSubdir()
        return if (subdir.isBlank()) Environment.DIRECTORY_DOWNLOADS
        else "${Environment.DIRECTORY_DOWNLOADS}/$subdir"
    }

    /**
     * 子目录过闸：只允许 a-z A-Z 0-9 中文 _ - 空格，按 / 分级但最多 3 层，
     * 每层截到 40 字符。目的是挡住 `..`、绝对路径、反斜杠这些能写到 Downloads
     * 之外的东西——这个字符串最终会拼进文件路径。
     */
    fun sanitizeSubdir(raw: String?): String {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return DEFAULT_SUBDIR
        val segments = text.split('/', '\\')
            .map { segment -> segment.filter { it.isLetterOrDigit() || it == '_' || it == '-' || it == ' ' }.trim() }
            .filter { it.isNotEmpty() && it != "." && it != ".." }
            .take(MAX_SUBDIR_DEPTH)
            .map { it.take(MAX_SEGMENT_LEN) }
        return if (segments.isEmpty()) DEFAULT_SUBDIR else segments.joinToString("/")
    }

    // ── 分段写入 ────────────────────────────────────────────────

    /**
     * 开始一次保存，返回 token；失败返回空串（原因见 getLastError()）。
     * 不用抛异常：JS 桥里抛出的 Java 异常在部分 WebView 上会变成
     * 「未被捕获的 JS 错误」，调用方拿不到可读信息。
     */
    fun begin(filename: String, mimeType: String, subdirArg: String?): String {
        lastError = null
        val safeName = sanitizeFilename(filename)
        if (safeName.isEmpty()) {
            lastError = "文件名不合法"
            return ""
        }
        val mime = mimeType.trim().ifEmpty { "application/octet-stream" }
        val subdir = sanitizeSubdir(subdirArg ?: getSubdir())

        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) beginMediaStore(safeName, mime, subdir)
            else beginLegacy(safeName, subdir)
        } catch (error: Throwable) {
            lastError = "无法创建文件：${error.message ?: error.javaClass.simpleName}"
            ""
        }
    }

    // MediaStore.Downloads / IS_PENDING / RELATIVE_PATH 都是 API 29 才有的符号。
    // 调用点已经用 Build.VERSION.SDK_INT >= Q 守住，这里补注解是为了让 Lint 的
    // NewApi 检查闭嘴（不加的话 assembleRelease 的 lintVital 可能直接报错中断）。
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun beginMediaStore(filename: String, mime: String, subdir: String): String {
        val relative = if (subdir.isBlank()) "${Environment.DIRECTORY_DOWNLOADS}/"
        else "${Environment.DIRECTORY_DOWNLOADS}/$subdir/"
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, filename)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, relative)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: run { lastError = "系统没有接受这个下载记录"; return "" }
        val stream = resolver.openOutputStream(uri)
            ?: run {
                resolver.delete(uri, null, null)
                lastError = "无法打开输出流"
                return ""
            }
        val token = UUID.randomUUID().toString()
        val displayDir = relative.trimEnd('/')
        sessions[token] = Session(BufferedOutputStream(stream, 64 * 1024), uri, null, "$displayDir/$filename")
        return token
    }

    private fun beginLegacy(filename: String, subdir: String): String {
        @Suppress("DEPRECATION")
        val root = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        val dir = if (subdir.isBlank()) root else File(root, subdir)
        if (!dir.exists() && !dir.mkdirs()) {
            lastError = "无法创建目录 ${dir.absolutePath}"
            return ""
        }
        val target = uniqueFile(dir, filename)
        val stream = FileOutputStream(target)
        val token = UUID.randomUUID().toString()
        sessions[token] = Session(BufferedOutputStream(stream, 64 * 1024), null, target, target.absolutePath)
        return token
    }

    /** Android 8/9 没有 MediaStore 的自动重名处理，这里自己加 (1)(2) 后缀。 */
    private fun uniqueFile(dir: File, filename: String): File {
        val dot = filename.lastIndexOf('.')
        val base = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        var candidate = File(dir, filename)
        var index = 1
        while (candidate.exists() && index < 1000) {
            candidate = File(dir, "$base ($index)$ext")
            index += 1
        }
        return candidate
    }

    /** 追加一段 base64；返回 false 表示失败（原因见 getLastError()）。 */
    fun append(token: String, base64: String): Boolean {
        val session = sessions[token]
        if (session == null) {
            lastError = "写入会话已失效"
            return false
        }
        return try {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            session.output.write(bytes)
            true
        } catch (error: Throwable) {
            lastError = "写入失败：${error.message ?: error.javaClass.simpleName}"
            cleanup(token, deleteFile = true)
            false
        }
    }

    /** 收尾：返回给用户看的落点路径；失败返回空串。 */
    fun finish(token: String): String {
        val session = sessions[token] ?: run {
            lastError = "写入会话已失效"
            return ""
        }
        return try {
            session.output.flush()
            session.output.close()
            // IS_PENDING 是 API 29 的字段，抽成独立方法加注解，
            // 否则 finish() 里直接写会让 Lint 的 NewApi 检查在这里报错。
            session.uri?.let { publish(it) }
            sessions.remove(token)
            session.display
        } catch (error: Throwable) {
            lastError = "保存失败：${error.message ?: error.javaClass.simpleName}"
            cleanup(token, deleteFile = true)
            ""
        }
    }

    /** 把 MediaStore 记录的 IS_PENDING 清零：此刻文件才在「文件管理」里出现。 */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun publish(uri: Uri) {
        val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
        context.contentResolver.update(uri, values, null, null)
    }

    fun abort(token: String) {
        cleanup(token, deleteFile = true)
    }

    private fun cleanup(token: String, deleteFile: Boolean) {
        val session = sessions.remove(token) ?: return
        runCatching { session.output.close() }
        if (!deleteFile) return
        runCatching {
            if (session.uri != null) context.contentResolver.delete(session.uri, null, null)
            else session.file?.delete()
        }
    }

    fun sanitizeFilename(raw: String?): String {
        val text = raw.orEmpty()
            .replace('/', '_')
            .replace('\\', '_')
            .replace('\u0000', '_')
            .trim()
        if (text.isEmpty() || text == "." || text == "..") return ""
        return text.take(MAX_FILENAME_LEN)
    }
}
