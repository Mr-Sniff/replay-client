package dev.replay.player

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URLEncoder

/**
 * Publishes the current PlaybackService session to Replay and long-polls for remote commands.
 *
 * Publishing is debounced (2 s) after a track/transport/queue change and refreshed every 30 s
 * while playing. The long-poll only runs while the service lives and "Allow remote control" is
 * on; it exits when the service stops, so a stopped service causes no wakeups. Both loops back
 * off on errors.
 */
object SessionSync {
    private const val DEBOUNCE_MS = 2_000L
    private const val TICK_MS = 30_000L
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 10_000
    private const val LONG_POLL_READ_TIMEOUT_MS = 35_000
    private const val MAX_BACKOFF_MS = 60_000L
    /** Keep listening for remote commands this long after the last play / app use. */
    private const val ACTIVE_GRACE_MS = 10 * 60_000L

    /** App in the foreground (set by the plugin). */
    @Volatile private var appForeground = false
    /** Playing right now (set by PlaybackService; the player itself is main-thread only). */
    @Volatile private var playingNow = false
    /** Last time this device was playing or the app was open (elapsedRealtime). */
    @Volatile private var lastActiveRt = 0L

    /**
     * Remote control only needs the long-poll while this device is in use: playing, the app open,
     * or within [ACTIVE_GRACE_MS] of that. Otherwise polling stops completely (no radio wake-ups
     * every 25 s for hours while paused in the background) and restarts on the next play / open.
     */
    private fun inUse(): Boolean {
        if (playingNow || appForeground) {
            lastActiveRt = android.os.SystemClock.elapsedRealtime()
            return true
        }
        return android.os.SystemClock.elapsedRealtime() - lastActiveRt < ACTIVE_GRACE_MS
    }

    /** Called on play/pause changes and when the app comes to the foreground or leaves it. */
    fun onActivity(foreground: Boolean? = null, playing: Boolean? = null) {
        if (foreground != null) appForeground = foreground
        if (playing != null) playingNow = playing
        if (inUse()) restartPolling()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile private var appContext: Context? = null
    @Volatile private var service: PlaybackService? = null

    private var publishJob: Job? = null
    private var tickerJob: Job? = null
    private var pollJob: Job? = null

    fun init(context: Context, playbackService: PlaybackService) {
        appContext = context.applicationContext
        service = playbackService
        restartPolling()
        requestPublish()
        startTicker()
    }

    fun detach(playbackService: PlaybackService) {
        if (service === playbackService) service = null
    }

    /** The service is going away: stop the loops and remove the published session. */
    fun stop() {
        publishJob?.cancel()
        tickerJob?.cancel()
        pollJob?.cancel()
        publishJob = null
        tickerJob = null
        pollJob = null
        deleteSession()
        service = null
    }

    /** Settings / token changed: restart polling and publish the current state again. */
    fun configChanged() {
        restartPolling()
        requestPublish()
    }

    /** Queue or transport changed; coalesce a burst into one PUT 2 s from now. */
    fun requestPublish() {
        val context = appContext ?: return
        if (!ReplaySyncStore.load(context).configured) return
        publishJob?.cancel()
        publishJob = scope.launch {
            delay(DEBOUNCE_MS)
            val current = service ?: return@launch
            runCatching { publishNowSuspend(current) }
        }
    }

    /** ExoPlayer may only be read on the main thread; build the JSON there, PUT on IO. */
    private suspend fun publishNowSuspend(playbackService: PlaybackService) {
        val context = appContext ?: return
        val config = ReplaySyncStore.load(context)
        if (!config.configured) return
        val body = withContext(Dispatchers.Main.immediate) { playbackService.sessionJson() }
        val result = request(config, "PUT", "/api/sessions/me", body, CONNECT_TIMEOUT_MS)
        if (result.status !in 200..299) throw IOException("Session publish HTTP ${result.status}")
    }

    /** DELETE this device's session (logout, app close). */
    fun deleteSession() {
        publishJob?.cancel()
        publishJob = null
        val context = appContext ?: return
        val config = ReplaySyncStore.load(context)
        if (!config.configured) return
        scope.launch {
            runCatching { request(config, "DELETE", "/api/sessions/me", null, CONNECT_TIMEOUT_MS) }
        }
    }

    private fun startTicker() {
        tickerJob?.cancel()
        tickerJob = scope.launch {
            while (isActive) {
                delay(TICK_MS)
                val current = service ?: break
                val playing = withContext(Dispatchers.Main.immediate) { current.isPlayingNow() }
                if (playing) runCatching { publishNowSuspend(current) }
            }
        }
    }

    private fun restartPolling() {
        val context = appContext ?: return
        val config = ReplaySyncStore.load(context)
        if (!config.configured || !config.allowRemoteControl) return
        if (pollJob?.isActive == true) return
        pollJob = scope.launch {
            var backoff = 0L
            while (isActive) {
                val current = ReplaySyncStore.load(context)
                val target = service
                if (!current.configured || !current.allowRemoteControl || target == null) break
                if (!inUse()) break
                try {
                    val result = request(
                        current,
                        "GET",
                        "/api/sessions/me/commands?wait=25",
                        null,
                        LONG_POLL_READ_TIMEOUT_MS,
                    )
                    if (result.status == 401) {
                        delay(15_000)
                        continue
                    }
                    if (result.status !in 200..299) {
                        throw IOException("Command poll HTTP ${result.status}")
                    }
                    backoff = 0L
                    val commands = result.json?.optJSONArray("commands")
                    for (i in 0 until (commands?.length() ?: 0)) {
                        val command = commands?.optJSONObject(i) ?: continue
                        withContext(Dispatchers.Main.immediate) {
                            target.handleRemoteCommand(command)
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    backoff = if (backoff == 0L) 5_000L else (backoff * 2).coerceAtMost(MAX_BACKOFF_MS)
                    delay(backoff)
                }
            }
        }
    }

    private data class HttpResult(val status: Int, val json: JSONObject?)

    /** Another device's sessions, as published to Replay (used by the plugin's Devices sheet). */
    internal fun fetchSessions(config: ReplaySyncConfig): List<JSONObject> {
        val result = request(config, "GET", "/api/sessions", null, READ_TIMEOUT_MS)
        if (result.status !in 200..299) throw IOException("Sessions HTTP ${result.status}")
        val array = result.json?.optJSONArray("sessions")
        val out = ArrayList<JSONObject>()
        for (i in 0 until (array?.length() ?: 0)) {
            array?.optJSONObject(i)?.let { out.add(it) }
        }
        return out
    }

    /** Word-synced lyrics from Replay's /api/lyrics, or null when the server has none. */
    internal fun fetchWordLyrics(config: ReplaySyncConfig, songId: String): JSONObject? {
        val path = "/api/lyrics/${URLEncoder.encode(songId, "UTF-8")}"
        val result = request(config, "GET", path, null, READ_TIMEOUT_MS)
        return if (result.status == 200) result.json else null
    }

    /** Queue word-sync generation on Replay; the answer carries the request status. */
    internal fun requestWordSync(
        config: ReplaySyncConfig,
        songId: String,
        title: String,
        artist: String,
        album: String?,
    ): JSONObject? {
        val body = JSONObject()
            .put("songId", songId)
            .put("title", title)
            .put("artist", artist)
        if (!album.isNullOrBlank()) body.put("album", album)
        val result = request(config, "POST", "/api/lyrics/requests", body, READ_TIMEOUT_MS)
        if (result.status !in 200..299) throw IOException("Word sync HTTP ${result.status}")
        return result.json
    }

    /** Word-sync requests queued on Replay, newest first. */
    internal fun fetchWordSyncRequests(config: ReplaySyncConfig): List<JSONObject> {
        val result = request(config, "GET", "/api/lyrics/requests", null, READ_TIMEOUT_MS)
        if (result.status !in 200..299) throw IOException("Word sync requests HTTP ${result.status}")
        val array = result.json?.optJSONArray("requests")
        val out = ArrayList<JSONObject>()
        for (i in 0 until (array?.length() ?: 0)) {
            array?.optJSONObject(i)?.let { out.add(it) }
        }
        return out
    }

    internal fun sendCommand(config: ReplaySyncConfig, deviceId: String, command: JSONObject) {
        val path = "/api/sessions/${URLEncoder.encode(deviceId, "UTF-8")}/commands"
        val result = request(config, "POST", path, command, READ_TIMEOUT_MS)
        if (result.status !in 200..299) throw IOException("Command HTTP ${result.status}")
    }

    private fun request(
        config: ReplaySyncConfig,
        method: String,
        path: String,
        body: JSONObject?,
        readTimeoutMs: Int,
    ): HttpResult {
        val connection: HttpURLConnection =
            EventUploader.connection("${config.server}$path", method, CONNECT_TIMEOUT_MS)
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = readTimeoutMs
        connection.setRequestProperty("Authorization", "Bearer ${config.token}")
        try {
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.outputStream.use { out ->
                    out.write(body.toString().toByteArray(Charsets.UTF_8))
                    out.flush()
                }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val json = runCatching { JSONObject(text) }.getOrNull()
            return HttpResult(code, json)
        } finally {
            runCatching { connection.disconnect() }
        }
    }
}
