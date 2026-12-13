package app.floatphone.shell

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Looper
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 「{{user}}在哪个城市」——只到城市级的位置读取。
 *
 * ## 为什么只精度到城市
 *
 * Android 的定位权限只有两档：ACCESS_COARSE_LOCATION（模糊）和
 * ACCESS_FINE_LOCATION（精确）。**系统怎么问用户，取决于 manifest 声明了什么**：
 *
 *   · 只声明 COARSE → 系统直接给模糊定位（约 1~3 公里），用户看不到
 *     "精确/大致" 的选择框；
 *   · 两个都声明 → Android 12+ 会弹「是否允许精确位置」，用户可能选精确。
 *
 * 所以这里**刻意只声明 COARSE**，manifest 里没有 FINE。这不是"拿到精确再自己
 * 丢掉"——系统层面就不会给到门牌号，比事后裁剪诚实得多。
 *
 * ## 更关键的一步：坐标不外泄
 *
 * 即便模糊定位也有 1~3 公里，那仍然能定位到某个小区。所以这个类拿到的原始坐标
 * **只用来做一次反向地理编码**，返回给网页的是：
 *   · 城市名（「杭州市」）
 *   · **该城市的中心坐标**（Geocoder 返回的 Address 自带），而不是用户所在的坐标
 *
 * 也就是说，网页侧、角色、以及后面接的地图 MCP，看到的都是「杭州」这个粒度，
 * 拿不到用户当时站的那条街。原始坐标连 SharedPreferences 都不会写。
 *
 * ## 拿不到城市名时怎么办
 *
 * 宁可返回失败，也不把模糊坐标当成结果交出去。
 * 无 GMS 的国行 ROM 上 Geocoder 可能不可用（isPresent 为 false 或返回空），
 * 这时明确告诉调用方「查不到城市」，而不是退而求其次给一个 1 公里精度的点。
 */
class CoarseLocation(private val context: Context) {

    companion object {
        /** 成功结果的新鲜度：同一进程内 10 分钟内复用，避免角色每轮都去打 GPS。 */
        private const val CACHE_TTL_MS = 10 * 60 * 1000L
        /**
         * 失败结果的新鲜度：只要 1 分钟。
         *
         * 失败**也必须缓存**——一次定位尝试最长会占住定位硬件十几秒
         * （网络定位 6 秒 + GPS 6 秒），而「室内拿不到位置」通常连着几次都不成功。
         * 不缓存的话，角色每调一次工具就要白耗十几秒定位，既费电也会把手机捂热。
         * 时间给得短是为了不把「用户刚走出去、现在能定位了」也一起挡掉。
         */
        private const val FAIL_CACHE_TTL_MS = 60 * 1000L
        /** 单个 provider 的最长等待。等不到就换下一个，都没有就报失败。 */
        private const val LOCATE_TIMEOUT_MS = 6000L
        /** lastKnown 最多认多旧的：超过 2 小时的坐标对"你现在在哪"没有参考价值。 */
        private const val LAST_KNOWN_MAX_AGE_MS = 2 * 60 * 60 * 1000L
    }

    private val lock = Any()
    private var cachedResult: String? = null
    private var cachedAt = 0L
    /** 上次缓存的是一次成功还是一次失败——决定它按哪个 TTL 过期 */
    private var cachedOk = false

    /* ── 权限 ─────────────────────────────────────────────────────── */

    fun hasPermission(): Boolean = ContextCompat.checkSelfPermission(
        context, Manifest.permission.ACCESS_COARSE_LOCATION,
    ) == PackageManager.PERMISSION_GRANTED

    /* ── 主入口 ───────────────────────────────────────────────────── */

    /**
     * 返回 JSON 字符串：
     *   { ok, city, province, lat, lon, accuracyM, ageMs, error }
     *
     * 成功时 lat/lon 是**城市中心坐标**，不是用户所在坐标。
     * 失败时 ok=false 且带 error（没有权限 / 定位不可用 / 查不到城市）。
     */
    fun query(): String {
        if (!hasPermission()) {
            return fail("没有定位权限，需要在「设置 → Android 权限设置」里授权")
        }

        synchronized(lock) {
            val now = System.currentTimeMillis()
            if (cachedResult != null) {
                val ttl = if (cachedOk) CACHE_TTL_MS else FAIL_CACHE_TTL_MS
                if (now - cachedAt < ttl) return cachedResult!!
            }

            // 成功和失败都缓存：失败不缓存的话，一次「查不到」之后每调一次工具
            // 都要重新点一次定位硬件（见 FAIL_CACHE_TTL_MS 的注释）。
            val text = compute(now)
            cachedResult = text
            cachedAt = now
            cachedOk = isOkResult(text)
            return text
        }
    }

    /** 真正去取位置并转城市。**只在这里碰定位硬件**，别处都不该再调它。 */
    private fun compute(now: Long): String {
        val raw = locateRaw()
            ?: return fail("这台设备暂时拿不到位置（可能定位服务被关闭，或刚开机还没定位成功）")

        val resolved = resolveCity(raw)
            ?: return fail("定位到了，但没查到城市名（这台设备的地名服务可能不可用）")

        val result = JSONObject().apply {
            put("ok", true)
            put("city", resolved.city)
            put("province", resolved.province)
            // 城市中心坐标，不是用户坐标
            put("lat", resolved.lat)
            put("lon", resolved.lon)
            put("accuracyM", raw.accuracy.toDouble())
            put("ageMs", now - raw.time)
        }
        return result.toString()
    }

    private fun isOkResult(json: String): Boolean = runCatching {
        JSONObject(json).optBoolean("ok", false)
    }.getOrDefault(false)

    private fun fail(message: String): String = JSONObject().apply {
        put("ok", false)
        put("error", message)
    }.toString()

    /* ── 取一个原始模糊坐标（只在内存里用） ─────────────────────────── */

    private fun locateRaw(): Location? {
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
        if (!manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
            && !manager.isProviderEnabled(LocationManager.GPS_PROVIDER)
        ) {
            return null
        }

        // 先看有没有现成的：网络定位的 lastKnown 通常就是最近一次基站/WiFi 定位，
        // 对城市级完全够用，而且不用等。
        val fresh = bestLastKnown(manager)
        if (fresh != null && System.currentTimeMillis() - fresh.time < LAST_KNOWN_MAX_AGE_MS) {
            return fresh
        }

        // 没有现成的就请求一次单次定位，最多等 LOCATE_TIMEOUT_MS。
        // 网络定位优先（室内也能出结果），拿不到再试 GPS。
        for (provider in listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER)) {
            if (!manager.isProviderEnabled(provider)) continue
            requestOnce(manager, provider)?.let { return it }
        }
        return fresh
    }

    private fun bestLastKnown(manager: LocationManager): Location? {
        var best: Location? = null
        for (provider in listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER)) {
            if (!manager.isProviderEnabled(provider)) continue
            val location = runCatching {
                if (hasPermission()) manager.getLastKnownLocation(provider) else null
            }.getOrNull() ?: continue
            if (best == null || location.time > best!!.time) best = location
        }
        return best
    }

    /** 请求一次定位并阻塞等待（JavascriptInterface 跑在非主线程，可以等）。 */
    private fun requestOnce(manager: LocationManager, provider: String): Location? {
        val latch = CountDownLatch(1)
        var received: Location? = null

        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                if (received == null) {
                    received = location
                    latch.countDown()
                }
            }
            // API 29 起废弃但仍被旧系统调用，保留空实现兼容 minSdk 26
            @Deprecated("Deprecated in API 29")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
            override fun onProviderEnabled(provider: String) = Unit
            override fun onProviderDisabled(provider: String) = Unit
        }

        val registered = runCatching {
            manager.requestLocationUpdates(provider, 0L, 0f, listener, Looper.getMainLooper())
            true
        }.getOrDefault(false)
        if (!registered) return null

        return try {
            latch.await(LOCATE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            received
        } catch (interrupted: InterruptedException) {
            Thread.currentThread().interrupt()
            null
        } finally {
            runCatching { manager.removeUpdates(listener) }
        }
    }

    /* ── 坐标 → 城市（并且只把城市交出去） ─────────────────────────── */

    private class ResolvedCity(
        val city: String,
        val province: String,
        /** 城市中心坐标，来自 Geocoder 的 Address，不是用户坐标 */
        val lat: Double,
        val lon: Double,
    )

    @Suppress("DEPRECATION")
    private fun resolveCity(location: Location): ResolvedCity? {
        // 用中文结果：英文 ROM 上会返回 "Hangzhou" 之类，对接国内的 MCP 工具不合适。
        val geocoder = Geocoder(context, Locale.SIMPLIFIED_CHINESE)
        if (!Geocoder.isPresent()) return null

        val addresses = runCatching {
            geocoder.getFromLocation(location.latitude, location.longitude, 1)
        }.getOrNull()

        val address = addresses?.firstOrNull() ?: return null

        // 城市名有多种拿法，按可靠性排序：
        // locality（杭州市）→ subAdminArea（某些 ROM 只填这个）→ adminArea（省份，最后兜底）
        val city = sequenceOf(
            address.locality,
            address.subAdminArea,
            address.adminArea,
        ).firstOrNull { !it.isNullOrBlank() }?.trim()
            ?: return null

        val province = address.adminArea?.trim().orEmpty()

        // 关键：把坐标换成 **城市中心**。address 自带该行政区的中心坐标，
        // 用它替代用户原始坐标，交给上层的就只是"杭州"这个粒度的点。
        val centerLat = address.latitude
        val centerLon = address.longitude
        val hasCenter = centerLat != 0.0 && centerLon != 0.0

        return if (hasCenter) {
            ResolvedCity(city, province, centerLat, centerLon)
        } else {
            // 极少数 ROM 不填 Address 的坐标：这时不给坐标，
            // 只给城市名——宁可让调用方拿不到经纬度，也不把用户坐标漏出去。
            ResolvedCity(city, province, Double.NaN, Double.NaN)
        }
    }
}
