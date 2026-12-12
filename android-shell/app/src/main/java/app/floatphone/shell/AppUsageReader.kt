package app.floatphone.shell

import android.app.AppOpsManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.ConcurrentHashMap

/**
 * 「查看用户手机使用时长」的数据源。
 *
 * 逻辑在 `lib/app-usage-tool.ts` → 角色工具「查看用户手机使用时长」（默认关闭）。
 *
 * 权限：`PACKAGE_USAGE_STATS` 是**特殊权限**，不在普通运行时弹窗里，用户得去
 * 「设置 → 使用情况访问权限」手动给本应用开。所以要先用 AppOpsManager 自查，
 * 没开就返回 hasAccess=false，让网页侧引导用户去开，而不是给一个空列表
 * （空列表会让角色以为「TA 今天什么都没用」）。
 *
 * 聚合口径：`queryUsageStats` 按 INTERVAL_DAILY 返回**每包每天一条**，
 * 区间跨多天时同一个包会有多条，必须按包名累加，否则会严重低估。
 */
class AppUsageReader(private val context: Context) {

    companion object {
        private const val MAX_APPS = 25
        /** 低于 60 秒的包直接丢掉：真实使用里这类绝大多数是系统组件，噪声极大 */
        private const val MIN_MS = 60_000L
    }

    /** 包名 → 应用名。Binder 调用不便宜，缓存住。 */
    private val labelCache = ConcurrentHashMap<String, String>()

    fun hasUsageAccess(): Boolean {
        val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName,
            )
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName,
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    /** 跳「使用情况访问权限」设置页。 */
    fun openUsageAccessSettings(): Boolean = try {
        context.startActivity(
            Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (error: Throwable) {
        // 个别 ROM 没有这个入口，退到应用详情页，至少不是死路
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
        false
    }

    /**
     * 查最近 [days] 天各应用前台用时。返回 JSON 字符串：
     * {
     *   ok, hasAccess,
     *   from, to,                       // ISO 时间
     *   totalMs,                        // 全部应用前台用时之和
     *   apps: [{ pkg, label, ms }]      // 按 ms 降序，最多 MAX_APPS 条
     * }
     */
    fun query(days: Int): String {
        val result = JSONObject()
        val access = hasUsageAccess()
        result.put("ok", false)
        result.put("hasAccess", access)
        if (!access) {
            result.put("error", "未获得「使用情况访问权限」")
            return result.toString()
        }

        val spanDays = days.coerceIn(1, 30)
        val end = System.currentTimeMillis()
        val start = Calendar.getInstance().apply {
            timeInMillis = end
            add(Calendar.DAY_OF_YEAR, -(spanDays - 1))
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }.timeInMillis

        return try {
            val manager = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
            val buckets = manager.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, end)
                ?: emptyList()

            // 按包名累加：跨天时同一包会返回多条
            val perPackage = HashMap<String, Long>()
            for (bucket in buckets) {
                val pkg = bucket.packageName ?: continue
                val foreground = bucket.totalTimeInForeground
                if (foreground <= 0) continue
                perPackage[pkg] = (perPackage[pkg] ?: 0L) + foreground
            }
            // 我们自己的包不算「手机使用」——角色关心的是 TA 在别的 App 里干了什么
            perPackage.remove(context.packageName)

            val entries = perPackage.entries
                .filter { it.value >= MIN_MS }
                .sortedByDescending { it.value }
                .take(MAX_APPS)

            val apps = JSONArray()
            var total = 0L
            for (entry in entries) {
                total += entry.value
                apps.put(JSONObject().apply {
                    put("pkg", entry.key)
                    put("label", labelFor(entry.key))
                    put("ms", entry.value)
                })
            }

            result.put("ok", true)
            result.put("from", isoLocal(start))
            result.put("to", isoLocal(end))
            result.put("days", spanDays)
            result.put("totalMs", total)
            result.put("apps", apps)
            result.toString()
        } catch (error: Throwable) {
            result.put("error", error.message ?: error.javaClass.simpleName)
            result.toString()
        }
    }

    private fun labelFor(pkg: String): String {
        labelCache[pkg]?.let { return it }
        val label = try {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getApplicationInfo(pkg, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getApplicationInfo(pkg, 0)
            }
            context.packageManager.getApplicationLabel(info).toString()
        } catch (error: Throwable) {
            // 包名对不上（已卸载/多用户）：退回包名，别让整条记录消失
            pkg
        }
        labelCache[pkg] = label
        return label
    }

    private fun isoLocal(ms: Long): String {
        val format = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
        return format.format(java.util.Date(ms))
    }
}
