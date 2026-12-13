package app.floatphone.shell

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.PowerManager
import org.json.JSONObject

/**
 * 当前网络状态的只读快照。
 *
 * ## 为什么不用权限
 *
 * `ConnectivityManager` 查传输类型、带宽估算、是否计费网络、是否已通过联网校验，
 * 都属于 **normal 权限**范畴：manifest 里有 `ACCESS_NETWORK_STATE`（本项目早已声明）
 * 就够了，用户不需要点任何授权。
 *
 * **没有做的两件事**，都是因为代价远大于收益：
 *   · 信号强度（dBm）与小区信息：跨版本要求不一，Android 12+ 拿蜂窝信息还要定位权限。
 *   · WiFi 名称（SSID）：Android 8.1 起要求定位权限 + 系统定位开关打开。
 *
 * 所以这个类拿到的永远是「网络类型 + 质量估计」，不含任何能定位到人的信息。
 *
 * ## 和网页侧 navigator.connection 的分工
 *
 * Network Information API 只在 Chromium 系可用，字段也偏「估算」；
 * 这里能给出它给不了的两样东西：
 *   · `validated`——**真的能连通互联网**。网页侧的 `navigator.onLine` 只表示
 *     「网卡连着」，连上一个没有外网的 WiFi 时它照样报 true，是最容易误判的一种状态。
 *   · `metered`——是否计费网络（流量），角色据此别建议看视频。
 */
class NetworkStatus(private val context: Context) {

    private fun transportOf(capabilities: NetworkCapabilities): String = when {
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
        // 部分设备（尤其折叠屏、平板）还有蓝牙共享网络，认不出来时给 unknown，
        // 不要瞎猜成 wifi——角色据此说的话会被用户当场戳破。
        else -> "unknown"
    }

    /**
     * 返回 JSON 字符串：
     *   { ok, transport, validated, metered, downKbps, upKbps, powerSave, error }
     *
     * `ok=false` 表示拿不到 ConnectivityManager（极少见），此时其余字段不可信。
     */
    fun snapshot(): String {
        val result = JSONObject()
        result.put("ok", false)

        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (manager == null) {
            result.put("error", "系统没有提供网络连接服务")
            return result.toString()
        }

        try {
            val network = manager.activeNetwork
            if (network == null) {
                // 完全没有活动网络：这不是错误，是「飞行模式 / 没插卡 / WiFi 关了」。
                result.put("ok", true)
                result.put("transport", "none")
                result.put("validated", false)
                result.put("metered", false)
                result.put("powerSave", isPowerSaveMode())
                return result.toString()
            }

            val caps = manager.getNetworkCapabilities(network)
            if (caps == null) {
                result.put("ok", true)
                result.put("transport", "unknown")
                result.put("validated", false)
            } else {
                result.put("ok", true)
                result.put("transport", transportOf(caps))
                // VALIDATED：系统实测过可以访问公网。连上 WiFi 但门户未认证时它是 false。
                result.put("validated", caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
                // NOT_METERED 取反才是用户能理解的「是否在花流量」
                val notMetered = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                result.put("metered", !notMetered)
                result.put("downKbps", caps.linkDownstreamBandwidthKbps)
                result.put("upKbps", caps.linkUpstreamBandwidthKbps)
            }

            result.put("powerSave", isPowerSaveMode())
            return result.toString()
        } catch (error: Throwable) {
            result.put("ok", false)
            result.put("error", error.message ?: error.javaClass.simpleName)
            return result.toString()
        }
    }

    /** 系统省电模式开着时，后台任务与网络请求都会受限，值得让角色知道。 */
    private fun isPowerSaveMode(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return false
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return runCatching { power.isPowerSaveMode }.getOrDefault(false)
    }
}
