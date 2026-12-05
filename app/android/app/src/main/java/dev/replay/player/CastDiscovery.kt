package dev.replay.player

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Xml
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
import com.google.android.gms.cast.CastMediaControlIntent
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import org.json.JSONObject
import org.xmlpull.v1.XmlPullParser
import java.io.StringReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** A renderer/Chromecast the user can pick in the "Play on" sheet. */
data class CastDevice(
    val id: String,
    val name: String,
    val type: String, // "chromecast" | "dlna"
    val model: String? = null,
    val dlna: DlnaDevice? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("type", type)
        model?.takeIf { it.isNotBlank() }?.let { put("model", it) }
    }
}

/** Everything needed to talk to one DLNA renderer. */
data class DlnaDevice(
    val id: String,
    val name: String,
    val model: String?,
    val location: String,
    val avTransportUrl: String,
    val renderingControlUrl: String?,
    val connectionManagerUrl: String?,
    val protocolInfo: String,
)

/**
 * Discovers Chromecast routes through the Cast SDK's MediaRouter selector and DLNA renderers via
 * an SSDP M-SEARCH. Runs only while the "Play on" sheet is open (the caller stops it), with a hard
 * 15 s cap. Known DLNA devices are kept between scans so a reopened sheet is not empty.
 */
class CastDiscovery(
    private val context: Context,
    private val onDevices: (List<CastDevice>, Boolean) -> Unit,
) {
    companion object {
        private const val SCAN_MAX_MS = 15_000L
        private const val SSDP_MS = 4_000L
        private const val SSDP_ADDRESS = "239.255.255.250"
        private const val SSDP_PORT = 1900
    }

    private val main = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()
    private val scanning = AtomicBoolean(false)
    @Volatile private var stopRequested = false
    @Volatile private var udpSocket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null

    private val dlnaDevices = LinkedHashMap<String, CastDevice>()
    @Volatile private var chromecastRoutes: List<CastDevice> = emptyList()

    private val router: MediaRouter? by lazy {
        runCatching { MediaRouter.getInstance(context.applicationContext) }.getOrNull()
    }

    private val selector: MediaRouteSelector? by lazy {
        runCatching {
            MediaRouteSelector.Builder()
                .addControlCategory(
                    CastMediaControlIntent.categoryForCast(
                        CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID
                    )
                )
                .build()
        }.getOrNull()
    }

    private val routeCallback = object : MediaRouter.Callback() {
        override fun onRouteAdded(router: MediaRouter, route: MediaRouter.RouteInfo) {
            refreshRoutes()
        }

        override fun onRouteRemoved(router: MediaRouter, route: MediaRouter.RouteInfo) {
            refreshRoutes()
        }

        override fun onRouteChanged(router: MediaRouter, route: MediaRouter.RouteInfo) {
            refreshRoutes()
        }
    }

    private val scanTimeout = Runnable { stop() }

    fun start() {
        if (!scanning.compareAndSet(false, true)) {
            emit()
            return
        }
        stopRequested = false
        startChromecastRoutes()
        startDlnaSearch()
        main.removeCallbacks(scanTimeout)
        main.postDelayed(scanTimeout, SCAN_MAX_MS)
        emit()
    }

    fun stop() {
        main.removeCallbacks(scanTimeout)
        scanning.set(false)
        stopRequested = true
        stopChromecastRoutes()
        runCatching { udpSocket?.close() }
        udpSocket = null
        releaseMulticastLock()
        emit()
    }

    fun isScanning(): Boolean = scanning.get()

    fun device(id: String): CastDevice? =
        chromecastRoutes.firstOrNull { it.id == id }
            ?: dlnaDevices[id]

    /** Route selection is what makes the Cast SDK connect; CastPlayer then takes over. */
    fun selectChromecast(routeId: String): Boolean {
        val mediaRouter = router ?: return false
        val route = runCatching {
            mediaRouter.routes.firstOrNull { it.id == routeId }
        }.getOrNull() ?: return false
        return runCatching {
            mediaRouter.selectRoute(route)
            true
        }.getOrDefault(false)
    }

    fun shutdown() {
        stop()
        executor.shutdownNow()
    }

    private fun emit() {
        val devices = chromecastRoutes + dlnaDevices.values
        main.post { onDevices(devices, scanning.get()) }
    }

    /* --------------------------------------------------------------------- */
    /* Chromecast                                                             */
    /* --------------------------------------------------------------------- */

    private fun castAvailable(): Boolean = runCatching {
        GoogleApiAvailability.getInstance()
            .isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
    }.getOrDefault(false)

    private fun startChromecastRoutes() {
        if (!castAvailable()) return
        val mediaRouter = router ?: return
        val routeSelector = selector ?: return
        // Initialising CastContext registers the Cast media route provider.
        runCatching { CastContext.getSharedInstance(context) }
        runCatching {
            mediaRouter.addCallback(
                routeSelector,
                routeCallback,
                MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY
            )
        }
        refreshRoutes()
    }

    private fun stopChromecastRoutes() {
        val mediaRouter = router ?: return
        runCatching { mediaRouter.removeCallback(routeCallback) }
    }

    private fun refreshRoutes() {
        val mediaRouter = router ?: return
        val routeSelector = selector ?: return
        val routes = runCatching {
            mediaRouter.routes
                .filter { it.matchesSelector(routeSelector) && it.isEnabled }
                .map { route ->
                    CastDevice(
                        id = route.id,
                        name = route.name,
                        type = "chromecast",
                        model = null,
                    )
                }
        }.getOrDefault(emptyList())
        chromecastRoutes = routes
        emit()
    }

    /* --------------------------------------------------------------------- */
    /* DLNA / SSDP                                                            */
    /* --------------------------------------------------------------------- */

    private fun startDlnaSearch() {
        acquireMulticastLock()
        executor.execute {
            try {
                ssdpSearch()
            } catch (e: Exception) {
                DiagLog.log("dlna discovery failed: ${DiagLog.safe(e.message)}")
            }
        }
    }

    private fun ssdpSearch() {
        val socket = DatagramSocket()
        udpSocket = socket
        socket.soTimeout = 1000
        try {
            val request = "M-SEARCH * HTTP/1.1\r\n" +
                "HOST: $SSDP_ADDRESS:$SSDP_PORT\r\n" +
                "MAN: \"ssdp:discover\"\r\n" +
                "MX: 2\r\n" +
                "ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n" +
                "USER-AGENT: Android/Replay\r\n\r\n"
            val payload = request.toByteArray(Charsets.UTF_8)
            val address = InetAddress.getByName(SSDP_ADDRESS)
            repeat(3) {
                if (stopRequested) return
                runCatching {
                    socket.send(DatagramPacket(payload, payload.size, address, SSDP_PORT))
                }
                Thread.sleep(250)
            }
            val deadline = SystemClock.elapsedRealtime() + SSDP_MS
            val seen = HashSet<String>()
            while (!stopRequested && scanning.get() &&
                SystemClock.elapsedRealtime() < deadline
            ) {
                val buffer = ByteArray(8192)
                val packet = DatagramPacket(buffer, buffer.size)
                try {
                    socket.receive(packet)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (_: Exception) {
                    break
                }
                val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
                val location = header(text, "location") ?: continue
                if (!seen.add(location)) continue
                val device = runCatching { loadDevice(location) }.getOrNull() ?: continue
                val cast = CastDevice(
                    id = device.id,
                    name = device.name,
                    type = "dlna",
                    model = device.model,
                    dlna = device,
                )
                main.post {
                    if (!scanning.get()) return@post
                    dlnaDevices[cast.id] = cast
                    emit()
                }
            }
        } finally {
            runCatching { socket.close() }
            if (udpSocket === socket) udpSocket = null
        }
    }

    private fun header(text: String, name: String): String? {
        for (line in text.lineSequence()) {
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            if (line.substring(0, colon).trim().equals(name, ignoreCase = true)) {
                return line.substring(colon + 1).trim()
            }
        }
        return null
    }

    private fun loadDevice(location: String): DlnaDevice? {
        val xml = fetch(location) ?: return null
        return parseDescription(xml, location)
    }

    private fun fetch(url: String): String? {
        var connection: java.net.HttpURLConnection? = null
        return try {
            val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
            connection = conn
            conn.connectTimeout = 3000
            conn.readTimeout = 4000
            conn.instanceFollowRedirects = true
            if (conn.responseCode !in 200..299) return null
            conn.inputStream.bufferedReader().use { it.readText() }
        } catch (e: Exception) {
            DiagLog.log("dlna description failed: ${DiagLog.safe(e.message)}")
            null
        } finally {
            connection?.let { runCatching { it.disconnect() } }
        }
    }

    private fun parseDescription(xml: String, location: String): DlnaDevice? {
        val parser = Xml.newPullParser()
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false)
        parser.setInput(StringReader(xml))

        var friendlyName = ""
        var modelName: String? = null
        var udn: String? = null
        var urlBase: String? = null
        var serviceType: String? = null
        var controlUrl: String? = null
        val services = ArrayList<Pair<String, String>>()

        var event = parser.eventType
        while (event != XmlPullParser.END_DOCUMENT) {
            if (event == XmlPullParser.START_TAG) {
                when (parser.name.substringAfter(':').lowercase()) {
                    "friendlyname" -> friendlyName = parser.nextText().trim()
                    "modelname" -> modelName = parser.nextText().trim().takeIf { it.isNotBlank() }
                    "udn" -> udn = parser.nextText().trim().takeIf { it.isNotBlank() }
                    "urlbase" -> urlBase = parser.nextText().trim().takeIf { it.isNotBlank() }
                    "servicetype" -> serviceType = parser.nextText().trim()
                    "controlurl" -> controlUrl = parser.nextText().trim()
                    "service" -> {
                        serviceType = null
                        controlUrl = null
                    }
                }
            } else if (event == XmlPullParser.END_TAG &&
                parser.name.substringAfter(':').equals("service", ignoreCase = true)
            ) {
                val type = serviceType
                val control = controlUrl
                if (!type.isNullOrBlank() && !control.isNullOrBlank()) {
                    services.add(type to control)
                }
                serviceType = null
                controlUrl = null
            }
            event = parser.next()
        }

        val av = services.firstOrNull { it.first.contains(":AVTransport:") }
            ?: return null
        val rendering = services.firstOrNull { it.first.contains(":RenderingControl:") }
        val connection = services.firstOrNull { it.first.contains(":ConnectionManager:") }
        val base = urlBase ?: location
        val avUrl = resolve(base, av.second)
        val renderingUrl = rendering?.let { resolve(base, it.second) }
        val connectionUrl = connection?.let { resolve(base, it.second) }
        val protocolInfo = connectionUrl?.let { fetchProtocolInfo(it) } ?: ""
        val name = friendlyName.ifBlank {
            modelName ?: "DLNA renderer"
        }
        return DlnaDevice(
            id = udn ?: location,
            name = name,
            model = modelName,
            location = location,
            avTransportUrl = avUrl,
            renderingControlUrl = renderingUrl,
            connectionManagerUrl = connectionUrl,
            protocolInfo = protocolInfo,
        )
    }

    private fun resolve(base: String, control: String): String = try {
        URI(base).resolve(control).toString()
    } catch (_: Exception) {
        control
    }

    private fun acquireMulticastLock() {
        try {
            val wifi = context.applicationContext
                .getSystemService(Context.WIFI_SERVICE) as? WifiManager
            multicastLock = wifi?.createMulticastLock("replay:cast-discovery")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            // SSDP may still work on some devices without the lock.
        }
    }

    private fun releaseMulticastLock() {
        multicastLock?.let { lock ->
            runCatching { if (lock.isHeld) lock.release() }
        }
        multicastLock = null
    }
}

/**
 * The renderer's sink protocolInfo list (ConnectionManager GetProtocolInfo), e.g.
 * "http-get:*:audio/flac:*,http-get:*:audio/mpeg:*". Used to pick a format it can play.
 */
private fun fetchProtocolInfo(controlUrl: String): String? {
    val serviceType = "urn:schemas-upnp-org:service:ConnectionManager:1"
    val xml = soapRequest(
        controlUrl,
        serviceType,
        "GetProtocolInfo",
        "<u:GetProtocolInfo xmlns:u=\"$serviceType\"/>",
    )
    return xmlText(xml, "Sink")
        ?.replace("&lt;", "<")
        ?.replace("&gt;", ">")
        ?.replace("&quot;", "\"")
        ?.replace("&apos;", "'")
        ?.replace("&amp;", "&")
}
