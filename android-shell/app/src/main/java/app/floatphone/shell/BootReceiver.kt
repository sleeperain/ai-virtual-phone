package app.floatphone.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** 开机自启推送服务（部分国产 ROM 需用户在系统设置里允许自启动才会生效）。 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
            runCatching { PushService.start(context) }
            // 定时唤醒的闹钟挂在系统上，重启会被清空——不补这一步，
            // 重启过之后所有「过多久联系我」就永久失效了（见 TimedWakeAlarm.restoreAll）。
            runCatching { TimedWakeAlarm(context).restoreAll() }
        }
    }
}
