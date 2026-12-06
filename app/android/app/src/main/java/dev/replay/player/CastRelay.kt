package dev.replay.player

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.PowerManager
import androidx.annotation.OptIn
import androidx.media3.cast.DefaultMediaItemConverter
import androidx.media3.cast.MediaItemConverter
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import com.google.android.gms.cast.MediaQueueItem
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.security.SecureRandom
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * What the cast target can decode. Chromecast supports FLAC, MP3, AAC/MP4, Ogg/Opus and WAV;
 * a DLNA renderer depends on its ConnectionManager Sink protocolInfo list.
 */
data class RelayTarget(
    val supportsFlac: Boolean,
    val supportsOgg: Boolean,
    val supportsMp4: Boolean,
    val supportsWav: Boolean,
    val supportsMp3: Boolean,
) {
    val fallbackFormat: String
        get() = when {
            supportsMp3 -> "mp3"
            supportsFlac -> "flac"
            supportsOgg -> "opus"
            else -> "mp3"
        }

    fun supportsSuffix(suffix: String?): Boolean = when (suffix?.lowercase()) {
        "flac" -> supportsFlac
        "ogg", "oga", "opus" -> supportsOgg
        "mp4", "m4a", "aac" -> supportsMp4
        "wav", "wave" -> supportsWav
        "mp3" -> supportsMp3
        else -> false
    }

    companion object {
        /**
         * Chromecast/Google TV: MP3 only. Real Chromecasts decode FLAC/Opus/AAC, but TVs with Cast
         * built in often don't (hi-res FLAC and ALAC fail with a black screen), so everything else
         * is transcoded to MP3 320 by the server.
         */
        val CAST = RelayTarget(
            supportsFlac = false,
            supportsOgg = false,
            supportsMp4 = false,
            supportsWav = false,
            supportsMp3 = true,
        )

        fun dlna(protocolInfo: String): RelayTarget {
            fun has(token: String): Boolean =
                protocolInfo.contains(token, ignoreCase = true)
            val known = protocolInfo.isNotBlank()
            return RelayTarget(
                supportsFlac = has("audio/flac") || has("audio/x-flac"),
                supportsOgg = has("audio/ogg") || has("audio/opus") || has("audio/x-opus"),
                supportsMp4 = has("audio/mp4") || has("audio/aac") || has("audio/x-m4a"),
                supportsWav = has("audio/wav") || has("audio/x-wav"),
                // A renderer that did not answer GetProtocolInfo usually still handles MP3.
                supportsMp3 = !known || has("audio/mpeg") || has("audio/mp3"),
            )
        }
    }
}

/**
 * Small HTTP relay on the phone that the cast device reads from. The phone is the only thing that
 * talks to Navidrome (which may live behind Tailscale), so it proxies the stream and forwards
 * Range requests; downloaded tracks are served straight from disk.
 */
class CastRelay(
    private val context: Context,
    private val target: RelayTarget,
    private val trackProvider: (String) -> TrackItem?,
) {
    companion object {
        private const val CHUNK = 64 * 1024
        private const val TOKEN_CHARS =
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    }

    @Volatile
    var baseUrl: String? = null
        private set

    private val token: String = randomToken()
    private val running = AtomicBoolean(false)

    /** Requests served so far; 0 after a while means the receiver can't reach the phone. */
    @Volatile
    var requestCount = 0
        private set
    private var serverSocket: ServerSocket? = null
    private var executor: ExecutorService? = null
    private var acceptThread: Thread? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null

    /** Binds to the LAN IPv4 and returns the base URL (`http://ip:port/<token>`). */
    @Synchronized
    fun start(): String {
        if (running.get()) return baseUrl ?: ""
        val ip = lanAddress()
        val socket = ServerSocket()
        try {
            socket.reuseAddress = true
            socket.bind(InetSocketAddress(ip, 0), 32)
        } catch (e: Exception) {
            runCatching { socket.close() }
            throw IllegalStateException("Not on Wi-Fi", e)
        }
        serverSocket = socket
        baseUrl = "http://${ip.hostAddress}:${socket.localPort}/$token"
        val pool = Executors.newCachedThreadPool()
        executor = pool
        running.set(true)
        acquireLocks()
        val thread = Thread({
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                DiagLog.log("cast relay connection from ${client.inetAddress?.hostAddress}")
                runCatching { pool.execute { runCatching { serve(client) } } }
            }
        }, "replay-cast-relay")
        thread.isDaemon = true
        acceptThread = thread
        thread.start()
        DiagLog.log("cast relay started at ${ip.hostAddress}:${socket.localPort}")
        return baseUrl ?: ""
    }

    @Synchronized
    fun stop() {
        if (!running.getAndSet(false) && serverSocket == null) {
            releaseLocks()
            return
        }
        runCatching { serverSocket?.close() }
        serverSocket = null
        acceptThread = null
        baseUrl = null
        executor?.shutdownNow()
        executor = null
        releaseLocks()
        DiagLog.log("cast relay stopped")
    }

    fun trackUri(track: TrackItem): String =
        "${baseUrl ?: ""}/track/${Uri.encode(track.id)}"

    fun coverUri(track: TrackItem): String? {
        val hasCover = !track.coverUrl.isNullOrBlank() ||
            !Downloads.get(context).localCover(track).isNullOrBlank()
        if (!hasCover) return null
        return "${baseUrl ?: ""}/cover/${Uri.encode(track.id)}"
    }

    /** MIME type of the bytes [serveTrack] will actually send for this track. */
    fun mimeTypeFor(track: TrackItem): String = mimeType(effectiveSuffix(track))

    /* --------------------------------------------------------------------- */
    /* HTTP                                                                   */
    /* --------------------------------------------------------------------- */

    private fun serve(client: Socket) {
        client.use { socket ->
            socket.soTimeout = 20_000
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            val requestLine = readLine(input) ?: return
            requestCount++
            val headers = java.util.TreeMap<String, String>(String.CASE_INSENSITIVE_ORDER)
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim()] =
                        line.substring(colon + 1).trim()
                }
            }
            val parts = requestLine.split(' ')
            if (parts.size < 2) {
                writeStatus(output, 400, "Bad Request")
                return
            }
            val method = parts[0].uppercase()
            if (method != "GET" && method != "HEAD") {
                writeStatus(output, 405, "Method Not Allowed")
                return
            }
            val path = parts[1].substringBefore('?')
            val segments = path.trim('/').split('/')
            if (segments.size < 3 || segments[0] != token) {
                writeStatus(output, 404, "Not Found")
                return
            }
            val id = runCatching { URLDecoder.decode(segments[2], "UTF-8") }.getOrNull()
            val track = id?.let { trackProvider(it) }
            if (track == null) {
                writeStatus(output, 404, "Not Found")
                return
            }
            val headOnly = method == "HEAD"
            if (requestCount <= 6) {
                DiagLog.log(
                    "cast relay ${method} ${segments[1]} from ${socket.inetAddress?.hostAddress} " +
                        "range=${headers["Range"] ?: "-"}"
                )
            }
            when (segments[1]) {
                "track" -> serveTrack(track, headers, output, headOnly)
                "cover" -> serveCover(track, headers, output, headOnly)
                else -> writeStatus(output, 404, "Not Found")
            }
            output.flush()
        }
    }

    private fun serveTrack(
        track: TrackItem,
        headers: Map<String, String>,
        output: OutputStream,
        headOnly: Boolean,
    ) {
        val local = Downloads.get(context).localFile(track)
        val localSuffix = local?.extension?.lowercase()
        if (local != null && target.supportsSuffix(localSuffix ?: track.suffix)) {
            serveFile(local, mimeType(localSuffix ?: track.suffix), headers, output, headOnly)
            return
        }
        val suffix = effectiveSuffix(track)
        val url = effectiveStreamUrl(track, suffix)
        if (url.isBlank()) {
            writeStatus(output, 404, "Not Found")
            return
        }
        proxy(url, mimeType(suffix), headers, output, headOnly)
    }

    private fun serveCover(
        track: TrackItem,
        headers: Map<String, String>,
        output: OutputStream,
        headOnly: Boolean,
    ) {
        val localCover = Downloads.get(context).localCover(track)
        if (!localCover.isNullOrBlank()) {
            val file = File(localCover)
            if (file.exists()) {
                serveFile(file, imageMime(localCover), headers, output, headOnly)
                return
            }
        }
        val url = track.coverUrl
        if (url.isNullOrBlank()) {
            writeStatus(output, 404, "Not Found")
            return
        }
        proxy(url, "image/jpeg", headers, output, headOnly)
    }

    private fun effectiveSuffix(track: TrackItem): String {
        val local = Downloads.get(context).localFile(track)
        val original = track.suffix?.lowercase()?.takeIf { it.isNotBlank() }
            ?: local?.extension?.lowercase()
        return if (original != null && target.supportsSuffix(original)) {
            original
        } else {
            target.fallbackFormat
        }
    }

    private fun effectiveStreamUrl(track: TrackItem, suffix: String): String {
        val original = track.streamUrl
        if (original.isBlank()) return ""
        val originalSuffix = track.suffix?.lowercase()
        if (originalSuffix != null && target.supportsSuffix(originalSuffix)) return original
        if (track.transcoded == true && originalSuffix == suffix) return original
        return transcodeUrl(original, suffix)
    }

    private fun transcodeUrl(url: String, format: String): String = try {
        val uri = Uri.parse(url)
        val builder = uri.buildUpon().clearQuery()
        for (name in uri.queryParameterNames) {
            if (name == "format" || name == "maxBitRate") continue
            uri.getQueryParameters(name).forEach { value ->
                builder.appendQueryParameter(name, value)
            }
        }
        builder.appendQueryParameter("format", format)
        builder.appendQueryParameter("maxBitRate", "320")
        builder.build().toString()
    } catch (_: Exception) {
        url
    }

    private fun serveFile(
        file: File,
        mime: String,
        headers: Map<String, String>,
        output: OutputStream,
        headOnly: Boolean,
    ) {
        val length = file.length()
        val range = parseRange(headers["Range"], length)
        RandomAccessFile(file, "r").use { raf ->
            if (range == null) {
                writeHead(output, 200, "OK", mime, length, null)
                if (!headOnly) copy(raf, output, 0L, length)
                return
            }
            val (start, end) = range
            if (start >= length) {
                output.write(
                    ("HTTP/1.1 416 Range Not Satisfiable\r\n" +
                        "Content-Range: bytes */$length\r\n" +
                        "Content-Length: 0\r\nConnection: close\r\n\r\n").toByteArray()
                )
                return
            }
            val count = end - start + 1
            writeHead(
                output, 206, "Partial Content", mime, count,
                "bytes $start-$end/$length"
            )
            if (!headOnly) copy(raf, output, start, count)
        }
    }

    private fun copy(raf: RandomAccessFile, output: OutputStream, start: Long, count: Long) {
        raf.seek(start)
        val buffer = ByteArray(CHUNK)
        var remaining = count
        while (remaining > 0) {
            val read = raf.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
            if (read <= 0) break
            output.write(buffer, 0, read)
            remaining -= read
        }
    }

    private fun proxy(
        url: String,
        fallbackMime: String,
        headers: Map<String, String>,
        output: OutputStream,
        headOnly: Boolean,
    ) {
        var connection: HttpURLConnection? = null
        try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = true
                requestMethod = if (headOnly) "HEAD" else "GET"
                setRequestProperty("Accept-Encoding", "identity")
            }
            connection = conn
            headers["Range"]?.let { conn.setRequestProperty("Range", it) }
            headers["User-Agent"]?.let { conn.setRequestProperty("User-Agent", it) }
            val code = conn.responseCode
            if (code !in 200..299 && code != 416) {
                DiagLog.log("cast relay upstream HTTP $code")
                writeStatus(output, 502, "Bad Gateway")
                return
            }
            val upstreamType = conn.contentType
                ?.substringBefore(';')
                ?.trim()
                ?.takeIf { it.startsWith("audio/") || it.startsWith("image/") }
            val mime = upstreamType ?: fallbackMime
            val length = conn.contentLengthLong
            if (requestCount <= 6) {
                DiagLog.log("cast relay upstream $code ${conn.contentType} length=$length")
            }
            val contentRange = conn.getHeaderField("Content-Range")
            val sb = StringBuilder()
            sb.append("HTTP/1.1 ")
                .append(code)
                .append(
                    when (code) {
                        206 -> " Partial Content"
                        416 -> " Range Not Satisfiable"
                        else -> " OK"
                    }
                )
                .append("\r\n")
            sb.append("Content-Type: ").append(mime).append("\r\n")
            if (length >= 0) sb.append("Content-Length: ").append(length).append("\r\n")
            if (contentRange != null) {
                sb.append("Content-Range: ").append(contentRange).append("\r\n")
            }
            sb.append("Accept-Ranges: bytes\r\n")
            sb.append("Connection: close\r\n\r\n")
            output.write(sb.toString().toByteArray())
            if (!headOnly && code != 416) {
                conn.inputStream.use { input -> copy(input, output) }
            }
        } catch (e: Exception) {
            DiagLog.log("cast relay proxy failed: ${DiagLog.safe(e.message)}")
            runCatching { writeStatus(output, 502, "Bad Gateway") }
        } finally {
            connection?.let { runCatching { it.disconnect() } }
        }
    }

    private fun copy(input: InputStream, output: OutputStream) {
        val buffer = ByteArray(CHUNK)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            output.write(buffer, 0, read)
        }
    }

    private fun readLine(input: InputStream): String? {
        val bytes = ArrayList<Byte>()
        while (true) {
            val value = input.read()
            if (value < 0) return if (bytes.isEmpty()) null else String(toByteArray(bytes))
            if (value == '\n'.code) break
            if (value != '\r'.code) bytes.add(value.toByte())
            if (bytes.size > 16_384) return null
        }
        return String(toByteArray(bytes))
    }

    private fun toByteArray(list: List<Byte>): ByteArray {
        val out = ByteArray(list.size)
        list.forEachIndexed { index, value -> out[index] = value }
        return out
    }

    private fun writeStatus(output: OutputStream, code: Int, message: String) {
        output.write(
            ("HTTP/1.1 $code $message\r\nContent-Length: 0\r\n" +
                "Connection: close\r\n\r\n").toByteArray()
        )
        output.flush()
    }

    private fun writeHead(
        output: OutputStream,
        code: Int,
        status: String,
        mime: String,
        length: Long,
        contentRange: String?,
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(code).append(' ').append(status).append("\r\n")
        sb.append("Content-Type: ").append(mime).append("\r\n")
        sb.append("Content-Length: ").append(length).append("\r\n")
        sb.append("Accept-Ranges: bytes\r\n")
        if (contentRange != null) {
            sb.append("Content-Range: ").append(contentRange).append("\r\n")
        }
        sb.append("Connection: close\r\n\r\n")
        output.write(sb.toString().toByteArray())
    }

    private fun parseRange(header: String?, length: Long): Pair<Long, Long>? {
        if (header.isNullOrBlank() || !header.startsWith("bytes=", ignoreCase = true)) {
            return null
        }
        val spec = header.substringAfter('=').substringBefore(',').trim()
        if (spec.isEmpty()) return null
        val dash = spec.indexOf('-')
        if (dash < 0) return null
        val startText = spec.substring(0, dash).trim()
        val endText = spec.substring(dash + 1).trim()
        return try {
            if (startText.isEmpty()) {
                val suffix = endText.toLong()
                if (suffix <= 0) return null
                val start = (length - suffix).coerceAtLeast(0L)
                start to (length - 1)
            } else {
                val start = startText.toLong().coerceAtLeast(0L)
                val end = if (endText.isEmpty()) {
                    length - 1
                } else {
                    endText.toLong().coerceAtMost(length - 1)
                }
                if (start > end) return null
                start to end
            }
        } catch (_: Exception) {
            null
        }.takeIf { length > 0 }
    }

    private fun mimeType(suffix: String?): String = when (suffix?.lowercase()) {
        "flac" -> "audio/flac"
        "mp3" -> "audio/mpeg"
        "opus", "ogg", "oga" -> "audio/ogg"
        "m4a", "mp4", "aac", "alac" -> "audio/mp4"
        "wav", "wave" -> "audio/wav"
        "wma" -> "audio/x-ms-wma"
        "aiff", "aif" -> "audio/aiff"
        else -> "application/octet-stream"
    }

    private fun imageMime(path: String): String = when {
        path.endsWith(".png", ignoreCase = true) -> "image/png"
        path.endsWith(".webp", ignoreCase = true) -> "image/webp"
        else -> "image/jpeg"
    }

    private fun randomToken(): String {
        val random = SecureRandom()
        return buildString(32) {
            repeat(32) { append(TOKEN_CHARS[random.nextInt(TOKEN_CHARS.length)]) }
        }
    }

    /* --------------------------------------------------------------------- */
    /* Network and wake locks                                                 */
    /* --------------------------------------------------------------------- */

    /**
     * The LAN IPv4 of the Wi-Fi/ethernet interface. The default network may be a VPN (Tailscale),
     * so walk all networks instead of trusting activeNetwork alone.
     */
    private fun lanAddress(): Inet4Address {
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE)
            as? ConnectivityManager
            ?: throw IllegalStateException("Not on Wi-Fi")
        val candidates = ArrayList<android.net.Network>()
        manager.activeNetwork?.let { candidates.add(it) }
        runCatching { candidates.addAll(manager.allNetworks.toList()) }
        // A VPN (Tailscale) reports its underlying transport too, so it also "has" Wi-Fi: skip
        // VPNs, and only accept a private LAN address (never Tailscale's 100.64/10).
        val lanNetworks = candidates.distinct().filter { network ->
            val caps = manager.getNetworkCapabilities(network) ?: return@filter false
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
        }
        for (network in lanNetworks) {
            val properties = manager.getLinkProperties(network) ?: continue
            val address = properties.linkAddresses
                .map { it.address }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { it.isSiteLocalAddress && !it.isLoopbackAddress }
            if (address != null) return address
        }
        throw IllegalStateException("Not on Wi-Fi")
    }

    private fun acquireLocks() {
        try {
            val wifi = context.applicationContext
                .getSystemService(Context.WIFI_SERVICE) as? WifiManager
            wifiLock = wifi?.createWifiLock(
                WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                "replay:cast"
            )?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            // The relay still works while the screen is on.
        }
        try {
            val power = context.applicationContext
                .getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = power?.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "replay:cast"
            )?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            // Best effort.
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { lock -> runCatching { if (lock.isHeld) lock.release() } }
        wakeLock = null
        wifiLock?.let { lock -> runCatching { if (lock.isHeld) lock.release() } }
        wifiLock = null
    }
}

/**
 * Cast player media items store relay URLs, but the local queue must keep its own file/stream URLs.
 * The original URI rides along in the MediaMetadata extras (DefaultMediaItemConverter also stores
 * the whole item in the receiver's customData) and is restored when the session ends.
 */
@OptIn(UnstableApi::class)
class RelayMediaItemConverter(
    private val relay: () -> CastRelay?,
    private val trackOf: (MediaItem) -> TrackItem?,
    private val originalItemFor: (String) -> MediaItem?,
) : MediaItemConverter {
    private val base = DefaultMediaItemConverter()

    override fun toMediaQueueItem(mediaItem: MediaItem): MediaQueueItem {
        val current = relay()
        val track = trackOf(mediaItem)
        if (current == null || current.baseUrl.isNullOrBlank() || track == null) {
            // The TV would get the phone's own URL (Tailscale/file), which it can't open.
            DiagLog.log(
                "cast item without relay: relay=${current != null} " +
                    "base=${!current?.baseUrl.isNullOrBlank()} track=${track != null}"
            )
            return base.toMediaQueueItem(mediaItem)
        }
        val extras = android.os.Bundle(mediaItem.mediaMetadata.extras ?: android.os.Bundle())
            .apply {
                putString(
                    "replayOriginalUri",
                    mediaItem.localConfiguration?.uri?.toString().orEmpty()
                )
            }
        val metadata = mediaItem.mediaMetadata.buildUpon()
            .setExtras(extras)
            .setArtworkUri(current.coverUri(track)?.let { Uri.parse(it) })
            .build()
        val relayed = mediaItem.buildUpon()
            .setUri(Uri.parse(current.trackUri(track)))
            .setMimeType(current.mimeTypeFor(track))
            .setMediaMetadata(metadata)
            .build()
        return base.toMediaQueueItem(relayed)
    }

    /**
     * The default converter does not put MediaMetadata extras in its customData, so the original
     * local item cannot be rebuilt from the queue item alone. The service still has the untouched
     * queue in its local ExoPlayer: return that exact item (URI, extras and artwork included).
     */
    override fun toMediaItem(queueItem: MediaQueueItem): MediaItem {
        val converted = runCatching { base.toMediaItem(queueItem) }.getOrNull()
            ?: return MediaItem.EMPTY
        originalItemFor(converted.mediaId)?.let { return it }
        val extras = converted.mediaMetadata.extras
        val original = extras?.getString("replayOriginalUri")?.takeIf { it.isNotBlank() }
        return if (original != null) {
            converted.buildUpon().setUri(Uri.parse(original)).build()
        } else {
            converted
        }
    }
}
