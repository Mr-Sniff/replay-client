package dev.replay.player

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Connectivity state. online = the active network is VALIDATED (has real internet access),
 * wifi = the active network is NOT_METERED (wifi or ethernet). Download jobs wait for wifi
 * when wifiOnly is set; the tracker records "offline" when online is false.
 */
object NetworkMonitor {
    private val listeners = CopyOnWriteArrayList<(NetworkState) -> Unit>()
    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()

    @Volatile private var initialized = false
    @Volatile var online: Boolean = false
        private set
    @Volatile var wifi: Boolean = false
        private set
    /** EVENTS.md `network`: wifi | cellular | ethernet | none at the moment of the play. */
    @Volatile private var transport: String = "none"
        private set

    fun init(context: Context) {
        if (initialized) return
        synchronized(lock) {
            if (initialized) return
            initialized = true
            val manager = context.applicationContext
                .getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (manager != null) {
                refresh(manager)
                try {
                    manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                        override fun onAvailable(network: Network) = refresh(manager)
                        override fun onLost(network: Network) = refresh(manager)
                        override fun onCapabilitiesChanged(
                            network: Network,
                            networkCapabilities: NetworkCapabilities,
                        ) = refresh(manager)
                    })
                } catch (_: Exception) {
                    // No network callbacks available; getNetwork() still reports the last state.
                }
            }
        }
    }

    fun state(): NetworkState = NetworkState(online, wifi)

    /** wifi | cellular | ethernet | none, for EVENTS.md `network`. */
    fun type(): String = transport

    fun addListener(listener: (NetworkState) -> Unit) {
        if (!listeners.contains(listener)) listeners.add(listener)
    }

    fun removeListener(listener: (NetworkState) -> Unit) {
        listeners.remove(listener)
    }

    @Synchronized
    private fun refresh(manager: ConnectivityManager) {
        val capabilities = manager.activeNetwork?.let { manager.getNetworkCapabilities(it) }
        val newOnline = capabilities != null &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        val newWifi = capabilities != null &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        val newTransport = when {
            capabilities == null ||
                !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) -> "none"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            newWifi -> "wifi"
            else -> "none"
        }
        val changed = newOnline != online || newWifi != wifi
        online = newOnline
        wifi = newWifi
        transport = newTransport
        if (changed) {
            val state = NetworkState(newOnline, newWifi)
            if (listeners.isNotEmpty()) {
                main.post {
                    listeners.forEach { it(state) }
                }
            }
            EventBus.emitNetwork(state.toJson())
        }
    }
}
