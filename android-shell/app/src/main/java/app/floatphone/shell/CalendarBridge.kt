package app.floatphone.shell

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.TimeZone

/**
 * 真实系统日历的读写通道。
 *
 * ## 隔离原则（最重要的一条）
 *
 * 角色写日程时**只写一个专用日历**（`floatOS`，ACCOUNT_TYPE_LOCAL，不参与云同步），
 * 绝不碰用户原有的日历。原因：
 *   1) 时间/标题没有唯一键，查重不可靠 —— 重复了也只会重复在自己那个日历里，一眼能看出；
 *   2) 万一写错，用户可以在系统日历里按日历色整块删掉，不会伤到自己的日程；
 *   3) 不参与同步 = 不会跑到 OPPO 云、也不会出现在别人共享的日历里。
 *
 * ## 已知的 ROM 风险
 *
 * 新建 `ACCOUNT_TYPE_LOCAL` 的日历在 AOSP 上可行，但 ColorOS / MIUI 这类定制
 * ROM 未必允许。所以**不假设能建**：先探测（probe），建不了就如实返回
 * `canCreate=false`，由调用方决定是退回「写进第一个可写日历」还是干脆不给写。
 *
 * ## 权限
 *
 * `READ_CALENDAR` / `WRITE_CALENDAR` 是运行时权限，用户点一次即可，
 * 比悬浮窗、使用情况访问这些特殊权限宽松得多。
 */
class CalendarBridge(private val context: Context) {

    companion object {
        /** 本应用专用日历的标识，改它等于放弃之前写进去的日程 */
        private const val LOCAL_ACCOUNT = "floatOS"
        private const val CALENDAR_NAME = "floatOS"
        private const val CALENDAR_DISPLAY = "小手机"
        private const val CALENDAR_COLOR = 0xFF7B6BB8.toInt()
        private const val MAX_EVENTS = 100
        private const val MAX_QUERY_DAYS = 31
    }

    /* ── 权限 ─────────────────────────────────────────────── */

    fun hasRead(): Boolean = granted(Manifest.permission.READ_CALENDAR)
    fun hasWrite(): Boolean = granted(Manifest.permission.WRITE_CALENDAR)
    fun hasBoth(): Boolean = hasRead() && hasWrite()

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    /* ── 探测：这台机器上到底能干什么 ──────────────────────── */

    /**
     * 返回 JSON：
     *   { ok, hasRead, hasWrite, canWrite, canCreateLocal, calendars:[...], error }
     *
     * `canCreateLocal` 会真的试着建一次（建成功就留着用），失败则 false。
     */
    fun probe(): String {
        val result = JSONObject()
        result.put("ok", false)
        result.put("hasRead", hasRead())
        result.put("hasWrite", hasWrite())
        if (!hasRead()) {
            result.put("error", "没有读取日历权限")
            return result.toString()
        }
        return try {
            val calendars = JSONArray()
            var anyWritable = false
            val projection = arrayOf(
                CalendarContract.Calendars._ID,
                CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
                CalendarContract.Calendars.ACCOUNT_NAME,
                CalendarContract.Calendars.ACCOUNT_TYPE,
                CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
                CalendarContract.Calendars.VISIBLE,
            )
            context.contentResolver.query(
                CalendarContract.Calendars.CONTENT_URI,
                projection,
                null,
                null,
                null,
            )?.use { cursor ->
                while (cursor.moveToNext()) {
                    val access = cursor.getInt(4)
                    val canWrite = access >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR
                    if (canWrite) anyWritable = true
                    calendars.put(
                        JSONObject().apply {
                            put("id", cursor.getLong(0))
                            put("displayName", cursor.getString(1) ?: "")
                            put("accountName", cursor.getString(2) ?: "")
                            put("accountType", cursor.getString(3) ?: "")
                            put("accessLevel", access)
                            put("canWrite", canWrite)
                            put("visible", cursor.getInt(5) == 1)
                            put("isFloatOs", cursor.getString(3) == CalendarContract.ACCOUNT_TYPE_LOCAL
                                && cursor.getString(2) == LOCAL_ACCOUNT)
                        },
                    )
                }
            }
            val ownId = findOwnCalendarId()
            result.put("ok", true)
            result.put("calendars", calendars)
            result.put("canWrite", anyWritable)
            result.put("ownCalendarId", ownId ?: -1)
            // 已经有一个就直接用；没有才去试着建 —— 不为了探测而建库
            result.put("canCreateLocal", if (ownId != null) true else ensureOwnCalendar() != null)
            result.toString()
        } catch (error: Throwable) {
            result.put("error", "读取日历失败：${error.message ?: error.javaClass.simpleName}")
            result.toString()
        }
    }

    /* ── 专用日历 ─────────────────────────────────────────── */

    /** 找已经建好的 floatOS 日历；没有返回 null。 */
    fun findOwnCalendarId(): Long? {
        if (!hasRead()) return null
        return try {
            context.contentResolver.query(
                CalendarContract.Calendars.CONTENT_URI,
                arrayOf(CalendarContract.Calendars._ID),
                "${CalendarContract.Calendars.ACCOUNT_NAME}=? AND ${CalendarContract.Calendars.ACCOUNT_TYPE}=?",
                arrayOf(LOCAL_ACCOUNT, CalendarContract.ACCOUNT_TYPE_LOCAL),
                null,
            )?.use { cursor -> if (cursor.moveToFirst()) cursor.getLong(0) else null }
        } catch (error: Throwable) {
            null
        }
    }

    /**
     * 建（或复用）专用日历，返回 calendarId；失败返回 null。
     *
     * 注意 `CALLER_IS_SYNCADAPTER`：不带上这个参数时，系统日历在部分 ROM 上
     * 会拒绝插入账户级日历行。带上后需要同时提供 ACCOUNT_NAME / ACCOUNT_TYPE。
     */
    fun ensureOwnCalendar(): Long? {
        if (!hasWrite()) return null
        findOwnCalendarId()?.let { return it }

        val timeZone = TimeZone.getDefault().id
        val values = ContentValues().apply {
            put(CalendarContract.Calendars.ACCOUNT_NAME, LOCAL_ACCOUNT)
            put(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(CalendarContract.Calendars.NAME, CALENDAR_NAME)
            put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, CALENDAR_DISPLAY)
            put(CalendarContract.Calendars.CALENDAR_COLOR, CALENDAR_COLOR)
            put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
            put(CalendarContract.Calendars.OWNER_ACCOUNT, LOCAL_ACCOUNT)
            put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, timeZone)
            put(CalendarContract.Calendars.VISIBLE, 1)
            // 不参与同步：这就是「不跑到云上」的关键
            put(CalendarContract.Calendars.SYNC_EVENTS, 0)
        }
        val uri = CalendarContract.Calendars.CONTENT_URI.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, LOCAL_ACCOUNT)
            .appendQueryParameter(
                CalendarContract.Calendars.ACCOUNT_TYPE,
                CalendarContract.ACCOUNT_TYPE_LOCAL,
            )
            .build()
        return try {
            val inserted = context.contentResolver.insert(uri, values)
            inserted?.let { ContentUris.parseId(it) }
        } catch (error: Throwable) {
            null
        }
    }

    /* ── 写入 ─────────────────────────────────────────────── */

    /**
     * 写一条日程。**只写 floatOS 专用日历**，硬编码，不接受外部传 calendarId。
     *
     * 参数是 JSON 字符串（JS 桥传对象很麻烦）：
     *   { title, beginMs, endMs, allDay?, location?, description? }
     * 返回：{ ok, eventId, calendarId, beginMs, endMs, allDay, error }
     */
    fun insertEvent(payload: String): String {
        val result = JSONObject()
        result.put("ok", false)
        if (!hasWrite()) {
            result.put("error", "没有写入日历权限")
            return result.toString()
        }
        val calendarId = ensureOwnCalendar()
        if (calendarId == null) {
            result.put("error", "无法创建专用日历（当前系统不允许新建本地日历）")
            return result.toString()
        }

        return try {
            val input = JSONObject(payload)
            val title = input.optString("title").trim().ifEmpty { "日程" }.take(200)
            var beginMs = input.optLong("beginMs", 0L)
            var endMs = input.optLong("endMs", 0L)
            val allDay = input.optBoolean("allDay", false)
            if (beginMs <= 0L) {
                result.put("error", "缺少开始时间")
                return result.toString()
            }
            if (endMs <= beginMs) endMs = beginMs + 60 * 60 * 1000L

            if (allDay) {
                // 全天事件：DTSTART/DTEND 必须是**当地时区午夜**，并把 DTEND 放到次日。
                // 直接用 UTC 毫秒会显示成「23:00 - 次日 23:00」这种错位。
                val startCal = Calendar.getInstance().apply {
                    timeInMillis = beginMs
                    set(Calendar.HOUR_OF_DAY, 0)
                    set(Calendar.MINUTE, 0)
                    set(Calendar.SECOND, 0)
                    set(Calendar.MILLISECOND, 0)
                }
                beginMs = startCal.timeInMillis
                val endCal = (startCal.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, 1) }
                endMs = endCal.timeInMillis
            }

            val values = ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, calendarId)
                put(CalendarContract.Events.TITLE, title)
                put(CalendarContract.Events.DTSTART, beginMs)
                put(CalendarContract.Events.DTEND, endMs)
                put(CalendarContract.Events.ALL_DAY, if (allDay) 1 else 0)
                put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                if (allDay) put(CalendarContract.Events.EVENT_END_TIMEZONE, TimeZone.getDefault().id)
                input.optString("location").trim().takeIf { it.isNotEmpty() }
                    ?.let { put(CalendarContract.Events.EVENT_LOCATION, it.take(200)) }
                input.optString("description").trim().takeIf { it.isNotEmpty() }
                    ?.let { put(CalendarContract.Events.DESCRIPTION, it.take(2000)) }
            }
            val uri = context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, values)
                ?: run {
                    result.put("error", "系统拒绝写入日程")
                    return result.toString()
                }
            result.put("ok", true)
            result.put("eventId", ContentUris.parseId(uri))
            result.put("calendarId", calendarId)
            result.put("title", title)
            result.put("beginMs", beginMs)
            result.put("endMs", endMs)
            result.put("allDay", allDay)
            result.toString()
        } catch (error: Throwable) {
            result.put("error", "写入失败：${error.message ?: error.javaClass.simpleName}")
            result.toString()
        }
    }

    /* ── 读取 ─────────────────────────────────────────────── */

    /**
     * 查未来 [days] 天的日程。只读**专用日历**，不碰用户其它日历 —— 这是隐私边界：
     * 系统日历里可能有公司会议、家庭共享日程，角色不该看到。
     *
     * 返回：{ ok, days, from, to, events:[{id,title,beginMs,endMs,allDay,location}], error }
     */
    fun queryEvents(days: Int): String {
        val result = JSONObject()
        result.put("ok", false)
        if (!hasRead()) {
            result.put("error", "没有读取日历权限")
            return result.toString()
        }
        val calendarId = findOwnCalendarId()
        if (calendarId == null) {
            result.put("ok", true)
            result.put("days", days)
            result.put("events", JSONArray())
            result.put("note", "还没有创建专用日历，先写一条日程就会出现")
            return result.toString()
        }

        val span = days.coerceIn(1, MAX_QUERY_DAYS)
        val from = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
        }
        val to = (from.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, span) }

        return try {
            val events = JSONArray()
            // 用 Instances 而不是 Events：重复日程也能按发生实例展开
            val builder = CalendarContract.Instances.CONTENT_URI.buildUpon()
            ContentUris.appendId(builder, from.timeInMillis)
            ContentUris.appendId(builder, to.timeInMillis)
            val projection = arrayOf(
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.ALL_DAY,
                CalendarContract.Instances.EVENT_LOCATION,
            )
            context.contentResolver.query(
                builder.build(),
                projection,
                "${CalendarContract.Instances.CALENDAR_ID}=?",
                arrayOf(calendarId.toString()),
                "${CalendarContract.Instances.BEGIN} ASC",
            )?.use { cursor ->
                while (cursor.moveToNext() && events.length() < MAX_EVENTS) {
                    events.put(
                        JSONObject().apply {
                            put("id", cursor.getLong(0))
                            put("title", cursor.getString(1) ?: "")
                            put("beginMs", cursor.getLong(2))
                            put("endMs", cursor.getLong(3))
                            put("allDay", cursor.getInt(4) == 1)
                            put("location", cursor.getString(5) ?: "")
                        },
                    )
                }
            }
            result.put("ok", true)
            result.put("days", span)
            result.put("from", from.timeInMillis)
            result.put("to", to.timeInMillis)
            result.put("events", events)
            result.toString()
        } catch (error: Throwable) {
            result.put("error", "查询日程失败：${error.message ?: error.javaClass.simpleName}")
            result.toString()
        }
    }
}
