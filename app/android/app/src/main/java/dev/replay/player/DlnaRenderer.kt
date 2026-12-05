package dev.replay.player

import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.DeviceInfo
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

private const val AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1"
private const val RENDERING_CONTROL = "urn:schemas-upnp-org:service:RenderingControl:1"
private const val CONNECTION_MANAGER = "urn:schemas-upnp-org:service:ConnectionManager:1"

/* ------------------------------------------------------------------------- */
/* SOAP helpers                                                               */
/* ------------------------------------------------------------------------- */

private fun soapEnvelope(inner: String): String =
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
        "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
        "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
        "<s:Body>$inner</s:Body></s:Envelope>"

internal fun soapRequest(
    controlUrl: String,
    serviceType: String,
    action: String,
    inner: String,
): String? {
    var connection: HttpURLConnection? = null
    return try {
        val body = soapEnvelope(inner).toByteArray(Charsets.UTF_8)
        val conn = URL(controlUrl).openConnection() as HttpURLConnection
        connection = conn
        conn.requestMethod = "POST"
        conn.connectTimeout = 4000
        conn.readTimeout = 6000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"")
        conn.setRequestProperty("SOAPACTION", "\"$serviceType#$action\"")
        conn.outputStream.use { it.write(body) }
        if (conn.responseCode !in 200..299) {
            DiagLog.log("dlna soap $action failed http=${conn.responseCode}")
            return null
        }
        conn.inputStream.bufferedReader().use { it.readText() }
    } catch (e: Exception) {
        DiagLog.log("dlna soap $action error: ${DiagLog.safe(e.message)}")
        null
    } finally {
        connection?.let { runCatching { it.disconnect() } }
    }
}

internal fun xmlText(xml: String?, tag: String): String? {
    if (xml.isNullOrBlank()) return null
    val pattern = Regex(
        "<(?:[A-Za-z0-9]+:)?${Regex.escape(tag)}[^>]*>(.*?)" +
            "</(?:[A-Za-z0-9]+:)?${Regex.escape(tag)}>",
        setOf(RegexOption.DOT_MATCHES_ALL)
    )
    return pattern.find(xml)?.groupValues?.getOrNull(1)?.trim()
}

internal fun xmlEscape(value: String): String = value
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&apos;")

internal fun fetchDlnaProtocolInfo(controlUrl: String): String {
    val response = soapRequest(
        controlUrl,
        CONNECTION_MANAGER,
        "GetProtocolInfo",
        "<u:GetProtocolInfo xmlns:u=\"$CONNECTION_MANAGER\"/>",
    ) ?: return ""
    return xmlText(response, "Sink")
        ?.replace("&amp;", "&")
        ?.replace("&lt;", "<")
        ?.replace("&gt;", ">")
        ?.trim()
        ?: ""
}

internal fun parseUpnpTime(value: String?): Long {
    if (value.isNullOrBlank()) return -1L
    val text = value.trim()
    if (text.startsWith("NOT_IMPLEMENTED") || text == "00:00:00") {
        return if (text == "00:00:00") 0L else -1L
    }
    val parts = text.split(':')
    if (parts.size !in 2..3) return -1L
    return try {
        val hours = if (parts.size == 3) parts[0].toDoubleOrNull() ?: 0.0 else 0.0
        val minutes = parts[parts.size - 2].toDoubleOrNull() ?: 0.0
        val seconds = parts[parts.size - 1].toDoubleOrNull() ?: 0.0
        ((hours * 3600.0 + minutes * 60.0 + seconds) * 1000.0).toLong()
    } catch (_: Exception) {
        -1L
    }
}

private fun formatUpnpTime(ms: Long): String {
    val total = (ms.coerceAtLeast(0L) / 1000L).toInt()
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return String.format(java.util.Locale.US, "%02d:%02d:%02d", h, m, s)
}

/* ------------------------------------------------------------------------- */
/* AVTransport / RenderingControl                                             */
/* ------------------------------------------------------------------------- */

data class DlnaPosition(
    val positionMs: Long,
    val durationMs: Long,
    val trackUri: String?,
)

/** One renderer's SOAP endpoint. All methods block; callers run them off the main thread. */
class DlnaRenderer(private val device: DlnaDevice) {

    fun setUri(uri: String, metadata: String): Boolean {
        val response = soapRequest(
            device.avTransportUrl,
            AV_TRANSPORT,
            "SetAVTransportURI",
            "<u:SetAVTransportURI xmlns:u=\"$AV_TRANSPORT\">" +
                "<InstanceID>0</InstanceID>" +
                "<CurrentURI>${xmlEscape(uri)}</CurrentURI>" +
                "<CurrentURIMetaData>${xmlEscape(metadata)}</CurrentURIMetaData>" +
                "</u:SetAVTransportURI>",
        )
        return response != null
    }

    fun play(): Boolean = rendererAction("Play", "<Speed>1</Speed>")

    fun pause(): Boolean = rendererAction("Pause", "")

    fun stop(): Boolean = rendererAction("Stop", "")

    fun seek(positionMs: Long): Boolean = rendererAction(
        "Seek",
        "<Unit>REL_TIME</Unit><Target>${formatUpnpTime(positionMs)}</Target>",
    )

    private fun rendererAction(action: String, extra: String): Boolean {
        val response = soapRequest(
            device.avTransportUrl,
            AV_TRANSPORT,
            action,
            "<u:$action xmlns:u=\"$AV_TRANSPORT\">" +
                "<InstanceID>0</InstanceID>$extra</u:$action>",
        )
        return response != null
    }

    fun position(): DlnaPosition? {
        val response = soapRequest(
            device.avTransportUrl,
            AV_TRANSPORT,
            "GetPositionInfo",
            "<u:GetPositionInfo xmlns:u=\"$AV_TRANSPORT\">" +
                "<InstanceID>0</InstanceID></u:GetPositionInfo>",
        ) ?: return null
        val position = parseUpnpTime(xmlText(response, "RelTime"))
        val duration = parseUpnpTime(xmlText(response, "TrackDuration"))
        return DlnaPosition(
            positionMs = position.coerceAtLeast(0L),
            durationMs = duration,
            trackUri = xmlText(response, "TrackURI"),
        )
    }

    fun transportState(): String? {
        val response = soapRequest(
            device.avTransportUrl,
            AV_TRANSPORT,
            "GetTransportInfo",
            "<u:GetTransportInfo xmlns:u=\"$AV_TRANSPORT\">" +
                "<InstanceID>0</InstanceID></u:GetTransportInfo>",
        ) ?: return null
        return xmlText(response, "CurrentTransportState")?.uppercase()
    }

    fun volume(): Int {
        val url = device.renderingControlUrl ?: return -1
        val response = soapRequest(
            url,
            RENDERING_CONTROL,
            "GetVolume",
            "<u:GetVolume xmlns:u=\"$RENDERING_CONTROL\">" +
                "<InstanceID>0</InstanceID><Channel>Master</Channel></u:GetVolume>",
        ) ?: return -1
        return xmlText(response, "CurrentVolume")?.toIntOrNull() ?: -1
    }

    fun setVolume(volume: Int): Boolean {
        val url = device.renderingControlUrl ?: return false
        val response = soapRequest(
            url,
            RENDERING_CONTROL,
            "SetVolume",
            "<u:SetVolume xmlns:u=\"$RENDERING_CONTROL\">" +
                "<InstanceID>0</InstanceID><Channel>Master</Channel>" +
                "<DesiredVolume>${volume.coerceIn(0, 100)}</DesiredVolume></u:SetVolume>",
        )
        return response != null
    }
}

/* ------------------------------------------------------------------------- */
/* Player adapter                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Minimal Media3 Player over one DLNA renderer. The queue lives here; the renderer only plays one
 * AVTransport item at a time, so a 1 s poll detects the end of a track and advances the queue.
 * PlaybackService can treat it exactly like the CastPlayer: play/pause/seek/next/previous,
 * positions, transitions and volume.
 */
@OptIn(UnstableApi::class)
class DlnaPlayer(
    private val relay: CastRelay,
    private val device: DlnaDevice,
) : SimpleBasePlayer(Looper.getMainLooper()) {

    private data class Entry(
        val item: MediaItem,
        val track: TrackItem?,
        val durationMs: Long,
    )

    private val handler = Handler(Looper.getMainLooper())
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val renderer = DlnaRenderer(device)

    private val entries = ArrayList<Entry>()
    private var index = 0
    private var playWhenReady = false
    private var playbackState = Player.STATE_IDLE
    private var repeatMode = Player.REPEAT_MODE_OFF
    private var deviceVolume = 100
    private var startedPlaying = false
    private var released = false

    private var positionMs = 0L
    private var durationMs = 0L

    companion object {
        private val COMMANDS: Player.Commands = Player.Commands.Builder()
            .addAll(
                Player.COMMAND_PLAY_PAUSE,
                Player.COMMAND_PREPARE,
                Player.COMMAND_STOP,
                Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_NEXT,
                Player.COMMAND_SEEK_TO_PREVIOUS,
                Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
                Player.COMMAND_GET_TIMELINE,
                Player.COMMAND_SET_REPEAT_MODE,
                Player.COMMAND_GET_DEVICE_VOLUME,
                Player.COMMAND_SET_DEVICE_VOLUME,
                Player.COMMAND_GET_VOLUME,
            )
            .build()

        private val REMOTE_DEVICE_INFO = DeviceInfo.Builder(DeviceInfo.PLAYBACK_TYPE_REMOTE)
            .setMinVolume(0)
            .setMaxVolume(100)
            .build()
    }

    init {
        io.execute {
            val volume = renderer.volume()
            if (volume >= 0) {
                handler.post {
                    if (!released) {
                        deviceVolume = volume
                        invalidateState()
                    }
                }
            }
        }
    }

    /* ---- SimpleBasePlayer ---- */

    override fun getState(): SimpleBasePlayer.State {
        val builder = SimpleBasePlayer.State.Builder()
            .setAvailableCommands(COMMANDS)
            .setPlayWhenReady(playWhenReady, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
            .setPlaybackState(playbackState)
            .setRepeatMode(repeatMode)
            .setShuffleModeEnabled(false)
            .setIsLoading(playbackState == Player.STATE_BUFFERING)
            .setPlaybackParameters(PlaybackParameters.DEFAULT)
            .setDeviceInfo(REMOTE_DEVICE_INFO)
            .setDeviceVolume(deviceVolume)
            .setIsDeviceMuted(false)
            .setPlaylist(entries.mapIndexed { position, entry ->
                SimpleBasePlayer.MediaItemData.Builder("$position:${entry.item.mediaId}")
                    .setMediaItem(entry.item)
                    .setMediaMetadata(entry.item.mediaMetadata)
                    .setDurationUs(
                        if (entry.durationMs > 0) entry.durationMs * 1000L else C.TIME_UNSET
                    )
                    .build()
            })
            .setCurrentMediaItemIndex(if (entries.isEmpty()) 0 else index)
        if (entries.isNotEmpty()) builder.setContentPositionMs(positionMs)
        return builder.build()
    }

    override fun handleSetMediaItems(
        mediaItems: MutableList<MediaItem>,
        startIndex: Int,
        startPositionMs: Long,
    ): ListenableFuture<*> {
        entries.clear()
        mediaItems.forEach { item ->
            val track = trackOf(item)
            entries.add(Entry(item, track, track?.durationMs ?: 0L))
        }
        index = if (entries.isEmpty()) 0 else startIndex.coerceIn(0, entries.lastIndex)
        positionMs = startPositionMs.coerceAtLeast(0L)
        durationMs = entries.getOrNull(index)?.durationMs ?: 0L
        playbackState = if (entries.isEmpty()) Player.STATE_IDLE else Player.STATE_READY
        startedPlaying = false
        stopPolling()
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handlePrepare(): ListenableFuture<*> {
        if (entries.isEmpty()) {
            playbackState = Player.STATE_IDLE
            invalidateState()
            return Futures.immediateVoidFuture()
        }
        playbackState = Player.STATE_BUFFERING
        invalidateState()
        load(index, positionMs, playWhenReady)
        return Futures.immediateVoidFuture()
    }

    override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
        this.playWhenReady = playWhenReady
        if (playWhenReady) {
            when {
                entries.isEmpty() -> playbackState = Player.STATE_IDLE
                playbackState == Player.STATE_ENDED -> load(index, 0L, true)
                playbackState == Player.STATE_IDLE -> {
                    playbackState = Player.STATE_BUFFERING
                    load(index, positionMs, true)
                }
                else -> io.execute { renderer.play() }
            }
        } else {
            io.execute { renderer.pause() }
            stopPolling()
            startedPlaying = false
            if (entries.isNotEmpty() && playbackState != Player.STATE_ENDED) {
                playbackState = Player.STATE_READY
            }
        }
        if (playWhenReady && playbackState != Player.STATE_ENDED) schedulePoll()
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handleSeek(
        mediaItemIndex: Int,
        positionMs: Long,
        seekCommand: Int,
    ): ListenableFuture<*> {
        if (entries.isEmpty()) return Futures.immediateVoidFuture()
        val target = mediaItemIndex.coerceIn(0, entries.lastIndex)
        val position = positionMs.coerceAtLeast(0L)
        if (target != index || playbackState == Player.STATE_ENDED) {
            index = target
            this.positionMs = position
            durationMs = entries[target].durationMs
            startedPlaying = false
            playbackState = Player.STATE_BUFFERING
            load(target, position, playWhenReady)
        } else {
            this.positionMs = position
            io.execute { renderer.seek(position) }
        }
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handleSetRepeatMode(repeatMode: Int): ListenableFuture<*> {
        this.repeatMode = repeatMode
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handleSetDeviceVolume(volume: Int, flags: Int): ListenableFuture<*> {
        val clamped = volume.coerceIn(0, 100)
        deviceVolume = clamped
        io.execute { renderer.setVolume(clamped) }
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handleStop(): ListenableFuture<*> {
        playWhenReady = false
        playbackState = Player.STATE_IDLE
        startedPlaying = false
        stopPolling()
        io.execute { renderer.stop() }
        invalidateState()
        return Futures.immediateVoidFuture()
    }

    override fun handleRelease(): ListenableFuture<*> {
        released = true
        playWhenReady = false
        handler.removeCallbacksAndMessages(null)
        if (!io.isShutdown) {
            runCatching { io.execute { renderer.stop() } }
            io.shutdown()
        }
        return Futures.immediateVoidFuture()
    }

    /* ---- transport ---- */

    private fun load(entryIndex: Int, startMs: Long, autoplay: Boolean) {
        if (released) return
        val entry = entries.getOrNull(entryIndex) ?: return
        val track = entry.track
        if (track == null) {
            fail()
            return
        }
        positionMs = startMs
        durationMs = if (entry.durationMs > 0) entry.durationMs else track.durationMs
        startedPlaying = false
        io.execute {
            val uri = relay.trackUri(track)
            val metadata = didl(track)
            var ok = renderer.setUri(uri, metadata)
            if (ok && startMs > 0) ok = renderer.seek(startMs)
            if (ok && autoplay) ok = renderer.play()
            handler.post {
                if (released || index != entryIndex) return@post
                if (ok) {
                    playbackState = Player.STATE_READY
                    if (autoplay) {
                        startedPlaying = true
                        schedulePoll()
                    }
                } else {
                    fail()
                }
                invalidateState()
            }
        }
    }

    private fun fail() {
        playWhenReady = false
        playbackState = Player.STATE_IDLE
        invalidateState()
        EventBus.emitToast(
            JSONObject().put("text", "Couldn't reach ${device.name}")
        )
    }

    private fun schedulePoll() {
        stopPolling()
        handler.postDelayed(pollRunnable, 1000L)
    }

    private fun stopPolling() {
        handler.removeCallbacks(pollRunnable)
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (released || !playWhenReady || io.isShutdown) return
            io.execute {
                val position = renderer.position()
                val transport = renderer.transportState()
                handler.post {
                    if (released || !playWhenReady) return@post
                    if (position != null) {
                        if (position.durationMs > 0) durationMs = position.durationMs
                        if (position.positionMs >= 0) positionMs = position.positionMs
                    }
                    val playing = transport == "PLAYING"
                    if (playing) startedPlaying = true
                    var advanced = false
                    if (playbackState != Player.STATE_BUFFERING) {
                        when {
                            startedPlaying && transport == "STOPPED" -> {
                                advance()
                                advanced = true
                            }
                            startedPlaying && durationMs > 0 &&
                                positionMs >= durationMs - 1500L -> {
                                advance()
                                advanced = true
                            }
                            playing -> playbackState = Player.STATE_READY
                        }
                    }
                    invalidateState()
                    if (playWhenReady && !advanced) {
                        handler.postDelayed(this, 1000L)
                    }
                }
            }
        }
    }

    private fun advance() {
        startedPlaying = false
        when {
            repeatMode == Player.REPEAT_MODE_ONE -> {
                positionMs = 0L
                load(index, 0L, true)
            }
            index + 1 < entries.size -> {
                index += 1
                positionMs = 0L
                durationMs = entries[index].durationMs
                playbackState = Player.STATE_BUFFERING
                load(index, 0L, true)
            }
            repeatMode == Player.REPEAT_MODE_ALL && entries.isNotEmpty() -> {
                index = 0
                positionMs = 0L
                durationMs = entries[0].durationMs
                playbackState = Player.STATE_BUFFERING
                load(0, 0L, true)
            }
            else -> {
                playWhenReady = false
                playbackState = Player.STATE_ENDED
                positionMs = durationMs
                stopPolling()
            }
        }
        invalidateState()
    }

    private fun didl(track: TrackItem): String {
        val mime = relay.mimeTypeFor(track)
        val uri = relay.trackUri(track)
        val art = relay.coverUri(track)
        val builder = StringBuilder()
        builder.append("<DIDL-Lite ")
            .append("xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" ")
            .append("xmlns:dc=\"http://purl.org/dc/elements/1.1/\" ")
            .append("xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">")
            .append("<item id=\"").append(xmlEscape(track.id)).append("\" ")
            .append("parentID=\"0\" restricted=\"1\">")
            .append("<dc:title>").append(xmlEscape(track.title)).append("</dc:title>")
            .append("<dc:creator>").append(xmlEscape(track.artist)).append("</dc:creator>")
            .append("<upnp:artist>").append(xmlEscape(track.artist)).append("</upnp:artist>")
            .append("<upnp:album>").append(xmlEscape(track.album)).append("</upnp:album>")
        if (art != null) {
            builder.append("<upnp:albumArtURI>").append(xmlEscape(art))
                .append("</upnp:albumArtURI>")
        }
        builder.append("<upnp:class>object.item.audioItem.musicTrack</upnp:class>")
        builder.append("<res protocolInfo=\"http-get:*:")
            .append(xmlEscape(mime))
            .append(":*\">")
            .append(xmlEscape(uri))
            .append("</res>")
            .append("</item></DIDL-Lite>")
        return builder.toString()
    }

    private fun trackOf(item: MediaItem): TrackItem? =
        item.mediaMetadata.extras?.getString("track")?.let { TrackItem.fromJson(it) }
}
