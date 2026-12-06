package dev.replay.player

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.palette.graphics.Palette
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * Capacitor bridge for app/src/lib/native/player.ts. All methods map straight onto
 * PlaybackService / Downloads / Db; playback commands are executed on the main thread.
 */
@CapacitorPlugin(name = "ReplayPlayer")
class ReplayPlayerPlugin : Plugin(), EventBus.Listener {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun load() {
        val appContext = context.applicationContext
        NetworkMonitor.init(appContext)
        AudioOutputTracker.init(appContext)
        EventUploader.init(appContext)
        EnergyStats.init(appContext)
        Downloads.get(appContext).init()
        EventBus.addListener(this)
        ServiceHub.ensure(appContext)
        // App start: upload waiting records even before playback starts.
        if (NetworkMonitor.online) EventUploader.requestSync(force = false)
        // The plugin only loads with an activity, so the app is foreground from here on until
        // handleOnPause (a service-only process keeps the default background state).
        EnergyStats.setForeground(true)
    }

    /*
     * Background: the WebView is hidden, so the per-second 'state' and the ~30 Hz 'levels' events
     * would only wake its renderer for nothing, and the PCM analysis would burn CPU for a screen
     * nobody sees. Both stop on pause; on resume the visualizer is restored to what the page asked
     * for and the page gets one fresh state + queue snapshot. Playback and tracking are unaffected.
     */
    @Volatile
    private var foreground = true
    private var visualizerWanted = false

    override fun handleOnPause() {
        foreground = false
        EnergyStats.setForeground(false)
        SessionSync.onActivity(foreground = false)
        // Never start the service from here: the app is going to the background.
        ServiceHub.current()?.setVisualizer(false)
        EnergyStats.flush()
    }

    override fun handleOnResume() {
        foreground = true
        EnergyStats.setForeground(true)
        SessionSync.onActivity(foreground = true)
        ServiceHub.current()?.let { service ->
            if (visualizerWanted) service.setVisualizer(true)
            send("state", service.stateJson())
            send("queue", service.queueJson())
        }
        // Finish an install that was waiting for the "install unknown apps" permission screen.
        AppUpdater.resumePending(context.applicationContext) { json -> send("update", json) }
    }

    override fun handleOnDestroy() {
        EventBus.removeListener(this)
        EnergyStats.setForeground(false)
        EnergyStats.flush()
        scope.cancel()
    }

    /* --------------------------------------------------------------------- */
    /* Events                                                                 */
    /* --------------------------------------------------------------------- */

    override fun onState(json: JSONObject) = send("state", json)
    override fun onQueue(json: JSONObject) = send("queue", json)
    override fun onPlay(json: JSONObject) = send("play", json)
    override fun onDownloads(json: JSONObject) = send("downloads", json)
    override fun onNetwork(json: JSONObject) = send("network", json)
    override fun onLevels(json: JSONObject) = send("levels", json)
    override fun onSync(json: JSONObject) = send("sync", json)
    override fun onUpdate(json: JSONObject) = send("update", json)
    override fun onToast(json: JSONObject) = send("toast", json)
    override fun onCastDevices(json: JSONObject) = send("castDevices", json)

    private fun send(eventName: String, json: JSONObject) {
        if (!foreground && (eventName == "state" || eventName == "levels")) return
        runCatching {
            notifyListeners(eventName, JSObject.fromJSONObject(json), false)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Configuration and playback                                             */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun configure(call: PluginCall) {
        logCall("configure", "server=${DiagLog.stripUrl(call.getString("server") ?: "")} user=${call.getString("user") ?: ""}")

        val config = try {
            PlayerConfig.fromJson(call.data)
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Invalid configuration")
            return
        }
        ConfigStore.saveConfig(context, config)
        onService(call) { service ->
            service.updateConfig(config)
            call.resolve()
        }
    }

    @PluginMethod
    fun setQueue(call: PluginCall) {
        logCall("setQueue", "items=${call.getArray("items")?.length() ?: 0} startIndex=${DiagLog.safe(call.data.opt("startIndex"))} shuffle=${DiagLog.safe(call.data.opt("shuffle"))}")

        val items = readItems(call.getArray("items"))
        if (items == null) {
            rejectCall(call, "items missing")
            return
        }
        val startIndex = ((call.data.opt("startIndex") as? Number)?.toInt() ?: 0)
        val startPositionMs = ((call.data.opt("startPositionMs") as? Number)?.toLong() ?: 0L)
        val shuffle = call.getBoolean("shuffle")
        val reason = call.getString("reason")?.let { ReasonStart.fromWire(it) }
            ?: ReasonStart.CLICKROW
        val context = PlayContext.fromJson(call.getObject("context"))
        ensureNotificationPermission()
        onService(call) { service ->
            service.setQueue(items, startIndex, startPositionMs, shuffle, reason, context)
            call.resolve()
        }
    }

    @PluginMethod
    fun play(call: PluginCall) {
        logCall("play")

        ensureNotificationPermission()
        onService(call) { service ->
            service.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        logCall("pause")

        onService(call) { service ->
            service.pause()
            call.resolve()
        }
    }

    @PluginMethod
    fun toggle(call: PluginCall) {
        logCall("toggle")

        ensureNotificationPermission()
        onService(call) { service ->
            service.toggle()
            call.resolve()
        }
    }

    @PluginMethod
    fun next(call: PluginCall) {
        logCall("next")

        onService(call) { service ->
            service.next()
            call.resolve()
        }
    }

    @PluginMethod
    fun previous(call: PluginCall) {
        logCall("previous")
        val force = call.getBoolean("force", false) == true

        onService(call) { service ->
            service.previous(force)
            call.resolve()
        }
    }

    @PluginMethod
    fun seekTo(call: PluginCall) {
        logCall("seekTo", "positionMs=${DiagLog.safe(call.data.opt("positionMs"))}")

        val positionMs = ((call.data.opt("positionMs") as? Number)?.toLong() ?: 0L)
        onService(call) { service ->
            service.seekTo(positionMs)
            call.resolve()
        }
    }

    @PluginMethod
    fun skipTo(call: PluginCall) {
        logCall("skipTo", "index=${DiagLog.safe(call.data.opt("index"))}")

        val index = (call.data.opt("index") as? Number)?.toInt()
        if (index == null) {
            rejectCall(call, "index missing")
            return
        }
        onService(call) { service ->
            service.skipTo(index)
            call.resolve()
        }
    }

    @PluginMethod
    fun addNext(call: PluginCall) {
        logCall("addNext", "items=${call.getArray("items")?.length() ?: 0}")

        val items = readItems(call.getArray("items"))
        if (items == null) {
            rejectCall(call, "items missing")
            return
        }
        val context = PlayContext.fromJson(call.getObject("context"))
        onService(call) { service ->
            service.addNext(items, context)
            call.resolve()
        }
    }

    @PluginMethod
    fun addToQueue(call: PluginCall) {
        logCall("addToQueue", "items=${call.getArray("items")?.length() ?: 0}")

        val items = readItems(call.getArray("items"))
        if (items == null) {
            rejectCall(call, "items missing")
            return
        }
        val context = PlayContext.fromJson(call.getObject("context"))
        onService(call) { service ->
            service.addToQueue(items, context)
            call.resolve()
        }
    }

    @PluginMethod
    fun removeAt(call: PluginCall) {
        logCall("removeAt", "index=${DiagLog.safe(call.data.opt("index"))}")

        val index = (call.data.opt("index") as? Number)?.toInt()
        if (index == null) {
            rejectCall(call, "index missing")
            return
        }
        onService(call) { service ->
            service.removeAt(index)
            call.resolve()
        }
    }

    @PluginMethod
    fun move(call: PluginCall) {
        logCall("move", "from=${DiagLog.safe(call.data.opt("from"))} to=${DiagLog.safe(call.data.opt("to"))}")

        val from = (call.data.opt("from") as? Number)?.toInt()
        val to = (call.data.opt("to") as? Number)?.toInt()
        if (from == null || to == null) {
            rejectCall(call, "from/to missing")
            return
        }
        onService(call) { service ->
            service.move(from, to)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearQueue(call: PluginCall) {
        logCall("clearQueue")

        onService(call) { service ->
            service.clearQueue()
            call.resolve()
        }
    }

    @PluginMethod
    fun setShuffle(call: PluginCall) {
        logCall("setShuffle", "enabled=${DiagLog.safe(call.data.opt("enabled"))}")

        val enabled = call.getBoolean("enabled") ?: false
        onService(call) { service ->
            service.setShuffle(enabled)
            call.resolve()
        }
    }

    @PluginMethod
    fun setRepeat(call: PluginCall) {
        logCall("setRepeat", "mode=${DiagLog.safe(call.data.opt("mode"))}")

        val mode = call.getString("mode") ?: "off"
        onService(call) { service ->
            service.setRepeat(mode)
            call.resolve()
        }
    }

    @PluginMethod
    fun setSpeed(call: PluginCall) {
        logCall("setSpeed", "speed=${DiagLog.safe(call.data.opt("speed"))}")

        val speed = (call.data.opt("speed") as? Number)?.toDouble() ?: 1.0
        onService(call) { service ->
            service.setSpeed(speed.toFloat())
            call.resolve()
        }
    }

    @PluginMethod
    fun setSleepTimer(call: PluginCall) {
        logCall(
            "setSleepTimer",
            "minutes=${DiagLog.safe(call.data.opt("minutes"))} " +
                "finishSong=${DiagLog.safe(call.data.opt("finishSong"))}"
        )

        val minutes = (call.data.opt("minutes") as? Number)?.toInt() ?: 0
        val finishSong = call.getBoolean("finishSong") ?: false
        onService(call) { service ->
            service.setSleepTimer(minutes, finishSong)
            call.resolve()
        }
    }

    @PluginMethod
    fun extendSleepTimer(call: PluginCall) {
        logCall("extendSleepTimer", "minutes=${DiagLog.safe(call.data.opt("minutes"))}")

        val minutes = (call.data.opt("minutes") as? Number)?.toInt() ?: 5
        onService(call) { service ->
            service.extendSleepTimer(minutes)
            call.resolve()
        }
    }

    @PluginMethod
    fun cancelSleepTimer(call: PluginCall) {
        logCall("cancelSleepTimer")

        onService(call) { service ->
            service.cancelSleepTimer()
            call.resolve()
        }
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        logCall("getState")

        onService(call) { service ->
            resolveJson(call, service.stateJson())
        }
    }

    @PluginMethod
    fun getQueue(call: PluginCall) {
        logCall("getQueue")

        onService(call) { service ->
            resolveJson(call, service.queueJson())
        }
    }

    /* --------------------------------------------------------------------- */
    /* Casting                                                                */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun startCastDiscovery(call: PluginCall) {
        logCall("startCastDiscovery")
        onService(call) { service ->
            service.startCastDiscovery()
            call.resolve()
        }
    }

    @PluginMethod
    fun stopCastDiscovery(call: PluginCall) {
        logCall("stopCastDiscovery")
        // Discovery may outlive the WebView; stopping it is always safe.
        ServiceHub.current()?.let { service -> runCatching { service.stopCastDiscovery() } }
        call.resolve()
    }

    @PluginMethod
    fun castTo(call: PluginCall) {
        val id = call.getString("id")
        logCall("castTo", "id=${DiagLog.safe(id)}")
        if (id.isNullOrBlank()) {
            rejectCall(call, "id missing")
            return
        }
        onService(call) { service ->
            service.castTo(id)
            call.resolve()
        }
    }

    @PluginMethod
    fun stopCasting(call: PluginCall) {
        logCall("stopCasting")
        onService(call) { service ->
            service.stopCasting()
            call.resolve()
        }
    }

    @PluginMethod
    fun setCastVolume(call: PluginCall) {
        val volume = ((call.data.opt("volume") as? Number)?.toInt() ?: 0)
        logCall("setCastVolume", "volume=$volume")
        onService(call) { service ->
            service.setCastVolume(volume)
            call.resolve()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Tracking                                                               */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getPlays(call: PluginCall) {
        logCall("getPlays", "limit=${DiagLog.safe(call.data.opt("limit"))}")

        val limit = ((call.data.opt("limit") as? Number)?.toInt() ?: 100)
        val beforeStart = call.getString("beforeStart")
        val sinceStart = call.getString("sinceStart")
        onService(call) { service ->
            val plays = service.getPlays(limit, beforeStart, sinceStart)
            val array = JSArray()
            plays.forEach { array.put(it.toJson()) }
            call.resolve(JSObject().put("plays", array))
        }
    }

    @PluginMethod
    fun deletePlay(call: PluginCall) {
        logCall("deletePlay", "id=${DiagLog.safe(call.getString("id"))}")

        val id = call.getString("id")
        if (id == null) {
            rejectCall(call, "id missing")
            return
        }
        onService(call) { service ->
            service.deletePlay(id)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearPlays(call: PluginCall) {
        logCall("clearPlays")

        onService(call) { service ->
            service.clearPlays()
            call.resolve()
        }
    }

    @PluginMethod
    fun getScrobbleQueue(call: PluginCall) {
        logCall("getScrobbleQueue")

        scope.launch {
            try {
                val pending = withContext(Dispatchers.IO) {
                    Db.get(context).pendingScrobbleCount()
                }
                call.resolve(JSObject().put("pending", pending))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not read the scrobble queue")
            }
        }
    }

    /* --------------------------------------------------------------------- */
    /* EVENTS.md v2 UI hooks and Replay upload                                */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun setLyricsVisible(call: PluginCall) {
        val visible = call.getBoolean("visible") ?: false
        onService(call) { service ->
            service.setLyricsVisible(visible)
            call.resolve()
        }
    }

    @PluginMethod
    fun noteRating(call: PluginCall) {
        logCall(
            "noteRating",
            "songId=${DiagLog.safe(call.getString("songId"))} " +
                "starred=${DiagLog.safe(call.data.opt("starred"))} " +
                "rating=${DiagLog.safe(call.data.opt("rating"))}"
        )
        val songId = call.getString("songId")
        if (songId.isNullOrBlank()) {
            rejectCall(call, "songId missing")
            return
        }
        val starred = call.getBoolean("starred")
        val rating = (call.data.opt("rating") as? Number)?.toInt()
        if (starred == null && rating == null) {
            call.resolve()
            return
        }
        onService(call) { service ->
            service.noteRating(songId, starred, rating)
            call.resolve()
        }
    }

    @PluginMethod
    fun setReplayConfig(call: PluginCall) {
        val config = ReplaySyncConfig(
            server = (call.getString("server") ?: "").trim().trimEnd('/'),
            token = (call.getString("token") ?: "").trim(),
            sendOutputNames = call.getBoolean("sendOutputNames") ?: true,
            sendModel = call.getBoolean("sendModel") ?: true,
            allowRemoteControl = call.getBoolean("allowRemoteControl") ?: true,
        )
        // Never log the token itself, only whether one is set.
        logCall(
            "setReplayConfig",
            "server=${DiagLog.stripUrl(config.server)} " +
                "token=${if (config.token.isBlank()) "missing" else "set"} " +
                "sendOutputNames=${config.sendOutputNames} sendModel=${config.sendModel} " +
                "allowRemoteControl=${config.allowRemoteControl}"
        )
        try {
            ReplaySyncStore.save(context, config)
            SessionSync.configChanged()
            EventUploader.requestSync(force = true)
            call.resolve()
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not save Replay settings")
        }
    }

    @PluginMethod
    fun syncNow(call: PluginCall) {
        logCall("syncNow")
        EventUploader.requestSync(force = true, onDone = { status ->
            resolveJson(call, status.toJson())
        })
    }

    @PluginMethod
    fun getSyncStatus(call: PluginCall) {
        logCall("getSyncStatus")
        try {
            resolveJson(call, EventUploader.statusJson(context))
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not read the sync status")
        }
    }

    @PluginMethod
    fun retryRejected(call: PluginCall) {
        logCall("retryRejected")
        EventUploader.retryRejected(onDone = { status ->
            resolveJson(call, status.toJson())
        })
    }

    /* --------------------------------------------------------------------- */
    /* Handoff / remote control                                               */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getSessions(call: PluginCall) {
        logCall("getSessions")
        val config = ReplaySyncStore.load(context)
        if (!config.configured) {
            call.resolve(JSObject().put("sessions", JSArray()))
            return
        }
        scope.launch {
            try {
                val sessions = withContext(Dispatchers.IO) { SessionSync.fetchSessions(config) }
                val array = JSArray()
                sessions.forEach { array.put(JSObject.fromJSONObject(it)) }
                call.resolve(JSObject().put("sessions", array))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not load devices")
            }
        }
    }

    @PluginMethod
    fun getWordLyrics(call: PluginCall) {
        val songId = call.getString("songId")
        val config = ReplaySyncStore.load(context)
        if (songId.isNullOrBlank() || !config.configured) {
            call.resolve(JSObject().put("lyrics", JSONObject.NULL))
            return
        }
        scope.launch {
            val doc = runCatching {
                withContext(Dispatchers.IO) { SessionSync.fetchWordLyrics(config, songId) }
            }.onFailure { DiagLog.log("word lyrics failed: ${DiagLog.safe(it.message)}") }.getOrNull()
            call.resolve(JSObject().put("lyrics", doc?.let { JSObject.fromJSONObject(it) } ?: JSONObject.NULL))
        }
    }

    @PluginMethod
    fun requestWordSync(call: PluginCall) {
        val songId = call.getString("songId")
        val config = ReplaySyncStore.load(context)
        if (songId.isNullOrBlank()) {
            rejectCall(call, "songId missing")
            return
        }
        if (!config.configured) {
            rejectCall(call, "Replay is not configured")
            return
        }
        val title = call.getString("title") ?: ""
        val artist = call.getString("artist") ?: ""
        val album = call.getString("album")
        scope.launch {
            try {
                val request = withContext(Dispatchers.IO) {
                    SessionSync.requestWordSync(config, songId, title, artist, album)
                }
                val status = request?.optString("status").orEmpty().ifBlank { "queued" }
                call.resolve(JSObject().put("status", status))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not request word sync")
            }
        }
    }

    @PluginMethod
    fun getWordSyncRequests(call: PluginCall) {
        val config = ReplaySyncStore.load(context)
        if (!config.configured) {
            call.resolve(JSObject().put("requests", JSArray()))
            return
        }
        scope.launch {
            try {
                val requests = withContext(Dispatchers.IO) { SessionSync.fetchWordSyncRequests(config) }
                val array = JSArray()
                requests.forEach { array.put(JSObject.fromJSONObject(it)) }
                call.resolve(JSObject().put("requests", array))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not load word sync requests")
            }
        }
    }

    @PluginMethod
    fun takeover(call: PluginCall) {
        logCall("takeover", "deviceId=${DiagLog.safe(call.getString("deviceId"))}")
        val deviceId = call.getString("deviceId")
        if (deviceId.isNullOrBlank()) {
            rejectCall(call, "deviceId missing")
            return
        }
        val config = ReplaySyncStore.load(context)
        if (!config.configured) {
            rejectCall(call, "Replay is not configured")
            return
        }
        scope.launch {
            try {
                val session = withContext(Dispatchers.IO) {
                    SessionSync.fetchSessions(config)
                        .firstOrNull { it.optString("deviceId") == deviceId }
                }
                if (session == null) {
                    rejectCall(call, "That device is no longer sharing a session")
                    return@launch
                }
                val service = ServiceHub.current()
                if (service == null) {
                    rejectCall(call, "Playback service is not running")
                    return@launch
                }
                withContext(Dispatchers.Main.immediate) {
                    service.takeover(session)
                }
                withContext(Dispatchers.IO) {
                    runCatching { SessionSync.sendCommand(config, deviceId, JSONObject().put("type", "takeover")) }
                }
                call.resolve()
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not continue on this device")
            }
        }
    }

    @PluginMethod
    fun sendCommand(call: PluginCall) {
        val deviceId = call.getString("deviceId")
        if (deviceId.isNullOrBlank()) {
            rejectCall(call, "deviceId missing")
            return
        }
        val command = call.getObject("command")
        if (command == null) {
            rejectCall(call, "command missing")
            return
        }
        logCall("sendCommand", "deviceId=${DiagLog.safe(deviceId)} type=${DiagLog.safe(command.optString("type"))}")
        val config = ReplaySyncStore.load(context)
        if (!config.configured) {
            rejectCall(call, "Replay is not configured")
            return
        }
        val body = try {
            JSONObject(command.toString())
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Invalid command")
            return
        }
        scope.launch {
            try {
                withContext(Dispatchers.IO) { SessionSync.sendCommand(config, deviceId, body) }
                call.resolve()
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not send the command")
            }
        }
    }

    /** Logout/app close: DELETE /api/sessions/me. */
    @PluginMethod
    fun deleteSession(call: PluginCall) {
        logCall("deleteSession")
        SessionSync.deleteSession()
        call.resolve()
    }

    /* --------------------------------------------------------------------- */
    /* App updates                                                            */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun checkForUpdate(call: PluginCall) {
        logCall("checkForUpdate")
        val server = ReplaySyncStore.load(context).server
        if (server.isBlank()) {
            try {
                val current = AppUpdater.current(context)
                resolveJson(
                    call,
                    JSONObject()
                        .put("available", false)
                        .put("reason", "no-server")
                        .put(
                            "current",
                            JSONObject()
                                .put("versionCode", current.versionCode)
                                .put("versionName", current.versionName),
                        )
                )
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not read the app version")
            }
            return
        }
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { AppUpdater.check(context, server) }
                resolveJson(call, result)
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not check for updates")
            }
        }
    }

    @PluginMethod
    fun downloadUpdate(call: PluginCall) {
        logCall("downloadUpdate")
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    AppUpdater.download(context.applicationContext) { state ->
                        EventBus.emitUpdate(state)
                    }
                }
                resolveJson(call, JSONObject().put("state", "ready"))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not download the update")
            }
        }
    }

    @PluginMethod
    fun installUpdate(call: PluginCall) {
        logCall("installUpdate")
        try {
            val state = AppUpdater.install(context.applicationContext)
            EventBus.emitUpdate(JSONObject().put("state", state))
            resolveJson(call, JSONObject().put("state", state))
        } catch (e: Exception) {
            EventBus.emitUpdate(
                JSONObject()
                    .put("state", "error")
                    .put("error", e.message ?: "Could not install the update")
            )
            rejectCall(call, e.message ?: "Could not install the update")
        }
    }

    /* --------------------------------------------------------------------- */
    /* Downloads                                                              */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun download(call: PluginCall) {
        logCall("download", "items=${call.getArray("items")?.length() ?: 0}")

        val items = readItems(call.getArray("items"))
        if (items == null) {
            rejectCall(call, "items missing")
            return
        }
        val group = DownloadGroup.fromJson(call.getObject("group"))
        if (group == null) {
            rejectCall(call, "group missing")
            return
        }
        scope.launch {
            try {
                withContext(Dispatchers.IO) { Downloads.get(context).enqueue(items, group) }
                call.resolve()
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not queue the download")
            }
        }
    }

    @PluginMethod
    fun getDownloads(call: PluginCall) {
        logCall("getDownloads")

        scope.launch {
            try {
                val snapshot = withContext(Dispatchers.IO) {
                    Downloads.get(context).snapshot()
                }
                val tracks = JSArray()
                snapshot.tracks.forEach { tracks.put(it.toJson()) }
                val result = JSObject()
                result.put("tracks", tracks)
                result.put("usedBytes", snapshot.usedBytes)
                result.put("freeBytes", snapshot.freeBytes)
                call.resolve(result)
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not read downloads")
            }
        }
    }

    @PluginMethod
    fun deleteDownloads(call: PluginCall) {
        logCall("deleteDownloads", "ids=${call.getArray("ids")?.length() ?: 0}")

        val array = call.getArray("ids")
        val ids = ArrayList<String>()
        if (array != null) {
            for (i in 0 until array.length()) {
                val id = array.optString(i, "")
                if (id.isNotBlank()) ids.add(id)
            }
        }
        scope.launch {
            try {
                withContext(Dispatchers.IO) { Downloads.get(context).delete(ids) }
                call.resolve()
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not delete downloads")
            }
        }
    }

    @PluginMethod
    fun deleteAllDownloads(call: PluginCall) {
        logCall("deleteAllDownloads")

        scope.launch {
            try {
                withContext(Dispatchers.IO) { Downloads.get(context).deleteAll() }
                call.resolve()
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not delete downloads")
            }
        }
    }

    @PluginMethod
    fun setDownloadSettings(call: PluginCall) {
        logCall("setDownloadSettings")

        try {
            val settings = DownloadSettings.fromJson(call.data)
            Downloads.get(context).updateSettings(settings)
            call.resolve()
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Invalid download settings")
        }
    }

    @PluginMethod
    fun getDownloadSettings(call: PluginCall) {
        logCall("getDownloadSettings")

        try {
            resolveJson(call, Downloads.get(context).downloadSettings().toJson())
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not read download settings")
        }
    }

    /* --------------------------------------------------------------------- */
    /* Network and artwork                                                    */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getNetwork(call: PluginCall) {
        logCall("getNetwork")

        try {
            NetworkMonitor.init(context)
            resolveJson(call, NetworkMonitor.state().toJson())
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not read the network state")
        }
    }

    @PluginMethod
    fun getImageColors(call: PluginCall) {
        logCall("getImageColors", "url=${DiagLog.stripUrl(call.getString("url") ?: "")}")

        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            rejectCall(call, "url missing")
            return
        }
        scope.launch {
            try {
                val colors = withContext(Dispatchers.IO) { imageColors(url) }
                val array = JSArray()
                colors.forEach { array.put(it) }
                call.resolve(JSObject().put("colors", array))
            } catch (e: Exception) {
                rejectCall(call, e.message ?: "Could not load image")
            }
        }
    }

    /* --------------------------------------------------------------------- */
    /* Visualizer                                                             */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun setVisualizer(call: PluginCall) {
        logCall("setVisualizer", "enabled=${DiagLog.safe(call.data.opt("enabled"))}")

        val enabled = call.getBoolean("enabled") ?: false
        visualizerWanted = enabled
        onService(call) { service ->
            service.setVisualizer(enabled && foreground)
            call.resolve()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Diagnostics                                                            */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getDiagnostics(call: PluginCall) {
        logCall("getDiagnostics")
        val array = JSArray()
        DiagLog.all().forEach { array.put(it) }
        call.resolve(JSObject().put("lines", array))
    }

    @PluginMethod
    fun clearDiagnostics(call: PluginCall) {
        logCall("clearDiagnostics")
        DiagLog.clear()
        call.resolve()
    }

    /* --------------------------------------------------------------------- */
    /* Battery breakdown                                                      */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getEnergyStats(call: PluginCall) {
        logCall("getEnergyStats")
        try {
            resolveJson(call, EnergyStats.statsJson())
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not read energy stats")
        }
    }

    @PluginMethod
    fun resetEnergyStats(call: PluginCall) {
        logCall("resetEnergyStats")
        try {
            EnergyStats.reset()
            call.resolve()
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not reset energy stats")
        }
    }

    /**
     * Deltas from the WebView meter (dot-matrix and lyrics rendering), every 60 s. This fires far
     * too often for the diagnostics ring, so it does not log each call.
     */
    @PluginMethod
    fun reportEnergy(call: PluginCall) {
        try {
            fun longArg(name: String): Long =
                ((call.data.opt(name) as? Number)?.toDouble() ?: 0.0).toLong()
            EnergyStats.reportJs(
                dotFrames = longArg("dotFrames"),
                dotAnimMs = longArg("dotAnimMs"),
                dotSettledMs = longArg("dotSettledMs"),
                lyricsMs = longArg("lyricsMs"),
                lyricsTicks = longArg("lyricsTicks"),
            )
            call.resolve()
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "Could not record energy stats")
        }
    }

    /* --------------------------------------------------------------------- */
    /* Helpers                                                                */
    /* --------------------------------------------------------------------- */


    private fun logCall(name: String, details: String = "") {
        DiagLog.log(if (details.isBlank()) "call $name" else "call $name $details")
    }

    private fun rejectCall(call: PluginCall, message: String) {
        DiagLog.log("reject: $message")
        call.reject(message)
    }

    private fun onService(call: PluginCall, block: (PlaybackService) -> Unit) {
        ServiceHub.withService(context) { service ->
            if (service == null) {
                rejectCall(call, "Playback service is not running")
            } else {
                try {
                    block(service)
                } catch (e: Exception) {
                    rejectCall(call, e.message ?: "Playback error")
                }
            }
        }
    }

    private fun resolveJson(call: PluginCall, json: JSONObject) {
        try {
            call.resolve(JSObject.fromJSONObject(json))
        } catch (e: Exception) {
            rejectCall(call, e.message ?: "JSON error")
        }
    }

    private fun readItems(array: JSArray?): List<TrackItem>? {
        if (array == null) return null
        val items = ArrayList<TrackItem>(array.length())
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val item = TrackItem.fromJson(obj)
            if (item.id.isNotBlank()) items.add(item)
        }
        return items
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        try {
            if (ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
            val currentActivity = activity ?: return
            ActivityCompat.requestPermissions(
                currentActivity,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                4711
            )
        } catch (_: Exception) {
            // The system will still show the foreground-service notification in task manager.
        }
    }

    private fun imageColors(source: String): List<String> {
        val bitmap = loadBitmap(source)
            ?: throw IllegalArgumentException("Could not load image")
        try {
            val palette = Palette.from(bitmap).maximumColorCount(24).generate()
            val swatches = listOfNotNull(
                palette.vibrantSwatch,
                palette.lightVibrantSwatch,
                palette.darkVibrantSwatch,
                palette.mutedSwatch,
                palette.dominantSwatch,
            )
            val result = LinkedHashSet<String>()
            swatches.forEach { swatch ->
                result.add(String.format(Locale.US, "#%06X", 0xFFFFFF and swatch.rgb))
            }
            return result.toList()
        } finally {
            bitmap.recycle()
        }
    }

    private fun loadBitmap(source: String): Bitmap? {
        val capacitorPrefix = "/_capacitor_file_"
        if (source.contains(capacitorPrefix)) {
            val path = source.substringAfter(capacitorPrefix)
            return BitmapFactory.decodeFile(Uri.decode(path))
        }
        return when {
            source.startsWith("http://") || source.startsWith("https://") -> {
                val connection = URL(source).openConnection() as HttpURLConnection
                try {
                    connection.connectTimeout = 10_000
                    connection.readTimeout = 20_000
                    connection.inputStream.use { BitmapFactory.decodeStream(it) }
                } finally {
                    runCatching { connection.disconnect() }
                }
            }
            source.startsWith("file://") -> BitmapFactory.decodeFile(Uri.parse(source).path)
            source.startsWith("content://") -> context.contentResolver
                .openInputStream(Uri.parse(source))
                ?.use { BitmapFactory.decodeStream(it) }
            else -> BitmapFactory.decodeFile(source)
        }
    }
}
