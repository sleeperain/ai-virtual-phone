package app.floatphone.shell

import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import android.provider.AlarmClock
import org.json.JSONObject
import java.util.Calendar

/**
 * 设置（新建）系统闹钟。
 *
 * ## Android 能做什么、不能做什么
 *
 * 只能**新建**：`AlarmClock.ACTION_SET_ALARM`。
 * **不能**读取、修改、删除已有闹钟——系统没有开放的接口，`ACTION_DISMISS_ALARM`
 * 只用于关掉正在响铃的那一个。所以「把 7 点的闹钟改到 8 点」这类需求做不到，
 * 能做的只有「再给你加一个」。
 *
 * ## 为什么可能还是会弹界面
 *
 * `EXTRA_SKIP_UI=true` 只是「尽量」不弹。AOSP 上通常被尊重，但国内定制 ROM
 * （ColorOS / MIUI 等）经常忽略它，最后还是打开时钟 App 让用户确认一次。
 * 这不是坏事：闹钟关系到第二天能不能起来，让用户看一眼收件时间更安全。
 * 所以这里不把「弹了界面」当失败，只用不同 message 说明。
 *
 * ## 权限
 *
 * `SET_ALARM` 是普通权限，安装时自动授予，无需运行时申请。
 */
class AlarmScheduler(private val context: Context) {

    companion object {
        private const val MAX_LABEL_LEN = 60
        private const val MAX_DAYS = 7
    }

    /**
     * 新建闹钟。返回 JSON：
     *   { ok, hour, minute, label, dayRolled, skipUiRequested, error }
     *
     * `dayRolled=true` 表示「你给的时分今天已经过了，已设到明天」——
     * 调用方必须把这件事告诉用户/角色，否则角色会说「6 点叫你」而实际是明早 6 点。
     */
    fun setAlarm(hour: Int, minute: Int, label: String, days: IntArray? = null): String {
        val result = JSONObject()
        result.put("ok", false)
        if (hour !in 0..23 || minute !in 0..59) {
            result.put("error", "时间不合法：时 0-23、分 0-59")
            return result.toString()
        }

        // 判断是否已经过了今天这个时刻：用设备本地时区，不要用 UTC。
        val now = Calendar.getInstance()
        val target = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, hour)
            set(Calendar.MINUTE, minute)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        // 只有「今天这个时刻已经过去」才顺延到明天。
        // 不要加宽限窗口：那会让「现在 5:59:30，让我 6:00 叫我」被推到明天，
        // 也就是用户眼看着时间快到、闹钟却设在 24 小时后。
        val rolled = target.timeInMillis <= now.timeInMillis
        if (rolled) target.add(Calendar.DAY_OF_YEAR, 1)

        val safeLabel = label.trim().take(MAX_LABEL_LEN)
        val safeDays = days
            ?.filter { it in 1..7 }
            ?.distinct()
            ?.take(MAX_DAYS)
            ?.toIntArray()
            ?.takeIf { it.isNotEmpty() }

        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(AlarmClock.EXTRA_HOUR, hour)
            putExtra(AlarmClock.EXTRA_MINUTES, minute)
            if (safeLabel.isNotEmpty()) {
                // 两个都塞：不同 ROM 读的键不一样（MESSAGE 是 AOSP 的，EXTRA_MESSAGE 兼容旧版）
                putExtra(AlarmClock.EXTRA_MESSAGE, safeLabel)
            }
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            // 只有调用方明确给了重复日才带 DAYS：不传时是「单次闹钟」，
            // 行为最可预测（各家对 EXTRA_DAYS 的支持程度不一）。
            safeDays?.let { putExtra(AlarmClock.EXTRA_DAYS, it) }
        }

        return try {
            context.startActivity(intent)
            result.put("ok", true)
            result.put("hour", hour)
            result.put("minute", minute)
            result.put("label", safeLabel)
            result.put("dayRolled", rolled)
            result.put("repeatDays", safeDays?.joinToString(",") ?: "")
            result.put("skipUiRequested", true)
            result.toString()
        } catch (error: Throwable) {
            // 没有时钟 App、或被 ROM 拦掉，都会走到这里
            result.put("error", "无法打开系统闹钟：${error.message ?: error.javaClass.simpleName}")
            result.toString()
        }
    }

    /** 最近一个已设闹钟的时间（仅供状态展示；读不到返回 -1）。 */
    fun nextAlarmAt(): Long {
        val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return -1L
        val info = manager.nextAlarmClock ?: return -1L
        return info.triggerTime
    }
}
