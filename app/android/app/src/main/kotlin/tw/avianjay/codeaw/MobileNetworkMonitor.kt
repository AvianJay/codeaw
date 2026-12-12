package tw.avianjay.codeaw

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.EventChannel

/**
 * Tells Dart (lib/data/data_saver.dart) whether the default network is a mobile one, so data
 * saving can follow it. Sends the answer when Dart starts listening and after each change;
 * sends nothing while there is no network, so a moment between networks does not count.
 */
class MobileNetworkMonitor(context: Context) : EventChannel.StreamHandler {
    private val connectivity = context.applicationContext.getSystemService(ConnectivityManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var callback: ConnectivityManager.NetworkCallback? = null
    private var sink: EventChannel.EventSink? = null
    private var last: Boolean? = null

    override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
        stop()
        val cm = connectivity ?: return
        sink = events
        cm.activeNetwork?.let(cm::getNetworkCapabilities)?.let { emit(isMobile(it)) }
        val watcher = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                val mobile = isMobile(capabilities)
                main.post { if (callback === this) emit(mobile) }
            }
        }
        try {
            cm.registerDefaultNetworkCallback(watcher)
            callback = watcher
        } catch (_: RuntimeException) {
            // Too many callbacks or no permission: keep the first answer.
        }
    }

    override fun onCancel(arguments: Any?) = stop()

    /** Also called when the activity, and the engine with it, goes away without Dart cancelling. */
    fun stop() {
        callback?.let { runCatching { connectivity?.unregisterNetworkCallback(it) } }
        callback = null
        sink = null
        last = null
    }

    private fun emit(mobile: Boolean) {
        val events = sink ?: return
        if (mobile == last) return
        last = mobile
        events.success(mobile)
    }

    companion object {
        /** Cellular, or a metered network such as Wi-Fi from a phone hotspot. */
        fun isMobile(capabilities: NetworkCapabilities): Boolean = when {
            // A VPN reports the transports of the networks under it.
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> true
            // The bridge is often reached over Tailscale. A VPN counts as metered unless its app
            // opts out, even on home Wi-Fi, so only its transports say where the data goes.
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> false
            else -> !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        }
    }
}
