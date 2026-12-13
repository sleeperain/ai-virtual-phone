package app.floatphone.shell

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import org.json.JSONObject

/**
 * 角色「过多久联系我」的原生定时唤醒。
 *
 * ## 为什么需要它
 *
 * 网页侧的定时唤醒（lib/timed-wake-storage.ts + follow-up-service 的 3 秒轮询）
 * 只有在 WebView 进程活着时才会触发。App 被用户从最近任务里划掉、或被系统回收之后
 * 什么都没发生——用户看到的就是「说好一小时后找我，一小时后什么都没有」。
 *
 * 这里把「到点」这件事交给系统：AlarmManager 的闹钟存在系统里，**进程被杀也照样触发**。
 * 触发时由 TimedWakeReceiver 弹一条本地通知，用户点进来就落到那个会话；
 * 页面起来之后 follow-up-service 的轮询发现 fireAt 已过，立刻生成回复。
 * 全程不依赖 Supabase / 推送云，纯本地。
 *
 * ## 为什么比预约时刻晚 FIRE_GRACE_MS 才响
 *
 * 页面活着的时候自己会在几秒内处理掉这件事，并回头调用 cancel 撤销闹钟。
 * 留一段缓冲期，让「正常路径」有机会先跑完——否则会出现
 * 「通知已经弹了、消息其实也已经生成了」的重复打扰。
 * 只有进程真的死了、没人来撤销，闹钟才会走到弹通知这一步。
 *
 * ## 闹钟的存活边界
 *
 * 闹钟挂在系统上，进程被杀不影响；但**手机重启会清空**。
 * 所以预约内容额外持久化在 SharedPreferences 里，由 BootReceiver 开机时重新上膛。
 */
class TimedWakeAlarm(private val context: Context) {

    companion object {
        /** 比预约时刻晚多久真正响铃（见类注释「为什么晚 FIRE_GRACE_MS」）。 */
        const val FIRE_GRACE_MS = 90_000L

        const val EXTRA_ID = "timed_wake_id"
        const val EXTRA_SESSION_ID = "timed_wake_session"
        const val EXTRA_TITLE = "timed_wake_title"
        const val EXTRA_BODY = "timed_wake_body"

        private const val PREFS = "timed_wake_alarms_v1"
        private const val KEY_ITEMS = "items"
        /** 上限跟网页侧一致（会话级各一条，实际远到不了）。 */
        private const val MAX_ITEMS = 40
    }

    private fun prefs() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /* ── 持久化 ───────────────────────────────────────────────────── */

    private fun readItems(): MutableMap<String, JSONObject> {
        val raw = prefs().getString(KEY_ITEMS, null) ?: return mutableMapOf()
        val result = mutableMapOf<String, JSONObject>()
        runCatching {
            val root = JSONObject(raw)
            for (key in root.keys()) {
                result[key] = root.optJSONObject(key) ?: continue
            }
        }
        return result
    }

    private fun writeItems(items: Map<String, JSONObject>) {
        val root = JSONObject()
        for ((key, value) in items) root.put(key, value)
        prefs().edit().putString(KEY_ITEMS, root.toString()).apply()
    }

    /* ── 权限 ─────────────────────────────────────────────────────── */

    /**
     * 能不能用「精确」闹钟。
     *
     * Android 12（S）起 SCHEDULE_EXACT_ALARM 是特殊权限；13 之后新装的 App 默认
     * **不授予**，14 更严。拿不到就只能退到 setAndAllowWhileIdle——照样会响，
     * 但系统可能攒到附近几个唤醒点一起放行（Doze 下最多偏几分钟到十几分钟）。
     */
    fun canScheduleExact(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
        return runCatching { manager.canScheduleExactAlarms() }.getOrDefault(false)
    }

    /** 跳「闹钟和提醒」授权页。返回 false 表示这个系统版本没有该页面。 */
    fun openExactAlarmSettings(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        return runCatching {
            context.startActivity(
                Intent(
                    Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            true
        }.getOrDefault(false)
    }

    /* ── 预约 ─────────────────────────────────────────────────────── */

    /**
     * 构造这条预约对应的 PendingIntent。
     *
     * `item` 可以为 null——撤销路径上不该依赖记录还在：记录被别处清掉、
     * 但系统闹钟还挂着时，仍然要能撤掉它，否则会弹一条无主通知。
     *
     * action 必须带上 id：PendingIntent 按 (requestCode, Intent 的
     * action/data/type/component) 判等，extras 不参与判等。只靠 id.hashCode()
     * 做 requestCode 的话，两条 id 哈希碰撞的预约会互相覆盖。
     */
    private fun buildIntent(id: String, item: JSONObject?): Intent =
        Intent(context, TimedWakeReceiver::class.java).apply {
            action = "app.floatphone.shell.TIMED_WAKE.$id"
            putExtra(EXTRA_ID, id)
            putExtra(EXTRA_SESSION_ID, item?.optString("sessionId").orEmpty())
            putExtra(EXTRA_TITLE, item?.optString("title").orEmpty())
            putExtra(EXTRA_BODY, item?.optString("body").orEmpty())
        }

    /** 新建或更新（上膛用）。 */
    private fun pendingIntentFor(id: String, item: JSONObject?): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            id.hashCode(),
            buildIntent(id, item),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    /** 只查不建（撤销用）。没上过膛时返回 null，不会凭空造一个。 */
    private fun existingPendingIntentFor(id: String): PendingIntent? =
        PendingIntent.getBroadcast(
            context,
            id.hashCode(),
            buildIntent(id, null),
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
        )

    /**
     * 上膛：把这条预约交给系统闹钟。
     * 返回 JSON：`{ ok, exact, triggerAt }`；失败时 `{ ok:false, reason }`。
     */
    private fun arm(item: JSONObject): JSONObject {
        val result = JSONObject()
        val id = item.optString("id")
        val fireAt = item.optLong("fireAt", 0L)
        if (id.isEmpty() || fireAt <= 0L) {
            result.put("ok", false)
            result.put("reason", "invalid")
            return result
        }

        val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (manager == null) {
            result.put("ok", false)
            result.put("reason", "no_alarm_service")
            return result
        }

        val triggerAt = fireAt + FIRE_GRACE_MS
        val now = System.currentTimeMillis()
        // 已经过去的不再补闹钟：页面一起来轮询就会自己处理，补一个只会立刻弹通知。
        if (triggerAt <= now) {
            result.put("ok", false)
            result.put("reason", "already_due")
            return result
        }

        val pending = pendingIntentFor(id, item)

        val exact = canScheduleExact()
        val ok = runCatching {
            if (exact) {
                // setExactAndAllowWhileIdle：Doze 下也能准点唤醒
                manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending)
            } else {
                // 没有精确闹钟权限时的降级：仍然会响，时间可能被系统攒批延后
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending)
            }
            true
        }.getOrDefault(false)

        result.put("ok", ok)
        result.put("exact", exact)
        result.put("triggerAt", triggerAt)
        if (!ok) result.put("reason", "set_failed")
        return result
    }

    /**
     * 新增/覆盖一条预约。同一个 id 重复调用会先撤旧的再上新的。
     * 返回 JSON 字符串，见 arm()。
     */
    fun schedule(id: String, fireAt: Long, title: String, body: String, sessionId: String): String {
        if (id.isEmpty() || fireAt <= 0L) {
            return JSONObject().apply {
                put("ok", false)
                put("reason", "invalid")
            }.toString()
        }

        cancelInternal(id, dropRecord = false)

        val items = readItems()
        // 超出上限时丢掉最早到期的那条，宁可漏一条也不要无限堆积。
        // 必须连系统闹钟一起撤掉——只从记录里删的话，那条闹钟还在系统里挂着，
        // 到点会弹一条指向已弃预约的通知，用户点进去发现什么都没有。
        if (items.size >= MAX_ITEMS) {
            items.entries
                .minByOrNull { it.value.optLong("fireAt", Long.MAX_VALUE) }
                ?.let { oldest ->
                    cancelInternal(oldest.key, dropRecord = false)
                    items.remove(oldest.key)
                }
        }

        val item = JSONObject().apply {
            put("id", id)
            put("fireAt", fireAt)
            put("title", title)
            put("body", body)
            put("sessionId", sessionId)
            put("createdAt", System.currentTimeMillis())
        }
        items[id] = item
        writeItems(items)

        return arm(item).toString()
    }

    /** 撤掉一条预约（网页处理完、或用户取消）。 */
    fun cancel(id: String) {
        cancelInternal(id, dropRecord = true)
    }

    private fun cancelInternal(id: String, dropRecord: Boolean) {
        if (id.isEmpty()) return
        // 先撤系统闹钟再改记录：反过来的话，万一中途出错，
        // 记录没了而闹钟还挂着，到点会弹一条指向已删预约的通知。
        val pending = existingPendingIntentFor(id)
        if (pending != null) {
            val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            if (manager != null) runCatching { manager.cancel(pending) }
            pending.cancel()
        }
        if (dropRecord) {
            val items = readItems()
            if (items.remove(id) != null) writeItems(items)
        }
    }

    /** 全部撤掉（「关掉所有主动消息」时用）。 */
    fun cancelAll() {
        for (id in readItems().keys.toList()) cancelInternal(id, dropRecord = false)
        writeItems(emptyMap())
    }

    /** 当前还挂着的预约（JSON 数组字符串），供网页侧对账。 */
    fun list(): String {
        val array = org.json.JSONArray()
        for (item in readItems().values) array.put(item)
        return array.toString()
    }

    /** 已经响过：从记录里摘掉，避免开机重复上膛。 */
    fun markFired(id: String) {
        val items = readItems()
        if (items.remove(id) != null) writeItems(items)
    }

    /**
     * 开机后重新上膛。
     *
     * 手机重启会清空 AlarmManager 里的所有闹钟，而预约记录还在
     * SharedPreferences 里——不补这一步，重启过之后所有定时唤醒就永久失效了。
     * 已经过期的直接摘掉（用户开机时会看到页面自己的轮询处理结果）。
     */
    fun restoreAll() {
        val items = readItems()
        if (items.isEmpty()) return
        val now = System.currentTimeMillis()
        val keep = mutableMapOf<String, JSONObject>()
        for ((id, item) in items) {
            val fireAt = item.optLong("fireAt", 0L)
            // 只丢「已过期」和「数据坏掉」的。
            // 上膛失败也**保留**记录——闹钟没挂上是有可能自己好的
            // （用户这时才去系统里开了精确闹钟权限、或系统闹钟服务短暂异常），
            // 下次启动还能再试一次；丢掉的代价是这条提醒永久消失。
            if (fireAt <= 0L || fireAt + FIRE_GRACE_MS <= now) continue
            arm(item)
            keep[id] = item
        }
        writeItems(keep)
    }
}

/**
 * 定时唤醒到点时的接收方。
 *
 * 只做三件事：弹通知、摘记录、交还。
 * **不试图拉起 Activity**——Android 10 起后台启动 Activity 被系统拦掉了，
 * 想拉起只会失败。通知由用户点击，才是唯一被允许的入口。
 */
class TimedWakeReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(TimedWakeAlarm.EXTRA_ID).orEmpty()
        if (id.isEmpty()) return

        val sessionId = intent.getStringExtra(TimedWakeAlarm.EXTRA_SESSION_ID).orEmpty()
        val title = intent.getStringExtra(TimedWakeAlarm.EXTRA_TITLE).orEmpty().ifEmpty { "小手机" }
        val body = intent.getStringExtra(TimedWakeAlarm.EXTRA_BODY).orEmpty().ifEmpty { "有人在等你回话" }

        // 复用 PushService 的「角色消息」渠道：同样的高优先级、点通知落回会话
        runCatching { PushService.showLocalMessage(context, title, body, sessionId) }

        runCatching { TimedWakeAlarm(context).markFired(id) }
    }
}
