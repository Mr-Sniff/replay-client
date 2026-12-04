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
        Downloads.get(appContext).init()
        EventBus.addListener(this)
        ServiceHub.ensure(appContext)
    }

    override fun handleOnDestroy() {
        EventBus.removeListener(this)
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

    private fun send(eventName: String, json: JSONObject) {
        runCatching {
            notifyListeners(eventName, JSObject.fromJSONObject(json), false)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Configuration and playback                                             */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun configure(call: PluginCall) {
        val config = try {
            PlayerConfig.fromJson(call.data)
        } catch (e: Exception) {
            call.reject(e.message ?: "Invalid configuration")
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
        val items = readItems(call.getArray("items"))
        if (items == null) {
            call.reject("items missing")
            return
        }
        val startIndex = call.getInt("startIndex") ?: 0
        val startPositionMs = ((call.data.opt("startPositionMs") as? Number)?.toLong() ?: 0L)
        val shuffle = call.getBoolean("shuffle")
        val reason = call.getString("reason")?.let { ReasonStart.fromWire(it) }
            ?: ReasonStart.CLICKROW
        ensureNotificationPermission()
        onService(call) { service ->
            service.setQueue(items, startIndex, startPositionMs, shuffle, reason)
            call.resolve()
        }
    }

    @PluginMethod
    fun play(call: PluginCall) {
        ensureNotificationPermission()
        onService(call) { service ->
            service.play()
            call.resolve()
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        onService(call) { service ->
            service.pause()
            call.resolve()
        }
    }

    @PluginMethod
    fun toggle(call: PluginCall) {
        ensureNotificationPermission()
        onService(call) { service ->
            service.toggle()
            call.resolve()
        }
    }

    @PluginMethod
    fun next(call: PluginCall) {
        onService(call) { service ->
            service.next()
            call.resolve()
        }
    }

    @PluginMethod
    fun previous(call: PluginCall) {
        onService(call) { service ->
            service.previous()
            call.resolve()
        }
    }

    @PluginMethod
    fun seekTo(call: PluginCall) {
        val positionMs = ((call.data.opt("positionMs") as? Number)?.toLong() ?: 0L)
        onService(call) { service ->
            service.seekTo(positionMs)
            call.resolve()
        }
    }

    @PluginMethod
    fun skipTo(call: PluginCall) {
        val index = call.getInt("index")
        if (index == null) {
            call.reject("index missing")
            return
        }
        onService(call) { service ->
            service.skipTo(index)
            call.resolve()
        }
    }

    @PluginMethod
    fun addNext(call: PluginCall) {
        val items = readItems(call.getArray("items"))
        if (items == null) {
            call.reject("items missing")
            return
        }
        onService(call) { service ->
            service.addNext(items)
            call.resolve()
        }
    }

    @PluginMethod
    fun addToQueue(call: PluginCall) {
        val items = readItems(call.getArray("items"))
        if (items == null) {
            call.reject("items missing")
            return
        }
        onService(call) { service ->
            service.addToQueue(items)
            call.resolve()
        }
    }

    @PluginMethod
    fun removeAt(call: PluginCall) {
        val index = call.getInt("index")
        if (index == null) {
            call.reject("index missing")
            return
        }
        onService(call) { service ->
            service.removeAt(index)
            call.resolve()
        }
    }

    @PluginMethod
    fun move(call: PluginCall) {
        val from = call.getInt("from")
        val to = call.getInt("to")
        if (from == null || to == null) {
            call.reject("from/to missing")
            return
        }
        onService(call) { service ->
            service.move(from, to)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearQueue(call: PluginCall) {
        onService(call) { service ->
            service.clearQueue()
            call.resolve()
        }
    }

    @PluginMethod
    fun setShuffle(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        onService(call) { service ->
            service.setShuffle(enabled)
            call.resolve()
        }
    }

    @PluginMethod
    fun setRepeat(call: PluginCall) {
        val mode = call.getString("mode") ?: "off"
        onService(call) { service ->
            service.setRepeat(mode)
            call.resolve()
        }
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        onService(call) { service ->
            resolveJson(call, service.stateJson())
        }
    }

    @PluginMethod
    fun getQueue(call: PluginCall) {
        onService(call) { service ->
            resolveJson(call, service.queueJson())
        }
    }

    /* --------------------------------------------------------------------- */
    /* Tracking                                                               */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getPlays(call: PluginCall) {
        val limit = call.getInt("limit") ?: 100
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
        val id = call.getString("id")
        if (id == null) {
            call.reject("id missing")
            return
        }
        onService(call) { service ->
            service.deletePlay(id)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearPlays(call: PluginCall) {
        onService(call) { service ->
            service.clearPlays()
            call.resolve()
        }
    }

    @PluginMethod
    fun getScrobbleQueue(call: PluginCall) {
        scope.launch {
            try {
                val pending = withContext(Dispatchers.IO) {
                    Db.get(context).pendingScrobbleCount()
                }
                call.resolve(JSObject().put("pending", pending))
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not read the scrobble queue")
            }
        }
    }

    /* --------------------------------------------------------------------- */
    /* Downloads                                                              */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun download(call: PluginCall) {
        val items = readItems(call.getArray("items"))
        if (items == null) {
            call.reject("items missing")
            return
        }
        val group = DownloadGroup.fromJson(call.getObject("group"))
        if (group == null) {
            call.reject("group missing")
            return
        }
        scope.launch {
            try {
                withContext(Dispatchers.IO) { Downloads.get(context).enqueue(items, group) }
                call.resolve()
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not queue the download")
            }
        }
    }

    @PluginMethod
    fun getDownloads(call: PluginCall) {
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
                call.reject(e.message ?: "Could not read downloads")
            }
        }
    }

    @PluginMethod
    fun deleteDownloads(call: PluginCall) {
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
                call.reject(e.message ?: "Could not delete downloads")
            }
        }
    }

    @PluginMethod
    fun deleteAllDownloads(call: PluginCall) {
        scope.launch {
            try {
                withContext(Dispatchers.IO) { Downloads.get(context).deleteAll() }
                call.resolve()
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not delete downloads")
            }
        }
    }

    @PluginMethod
    fun setDownloadSettings(call: PluginCall) {
        try {
            val settings = DownloadSettings.fromJson(call.data)
            Downloads.get(context).updateSettings(settings)
            call.resolve()
        } catch (e: Exception) {
            call.reject(e.message ?: "Invalid download settings")
        }
    }

    @PluginMethod
    fun getDownloadSettings(call: PluginCall) {
        try {
            resolveJson(call, Downloads.get(context).downloadSettings().toJson())
        } catch (e: Exception) {
            call.reject(e.message ?: "Could not read download settings")
        }
    }

    /* --------------------------------------------------------------------- */
    /* Network and artwork                                                    */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun getNetwork(call: PluginCall) {
        try {
            NetworkMonitor.init(context)
            resolveJson(call, NetworkMonitor.state().toJson())
        } catch (e: Exception) {
            call.reject(e.message ?: "Could not read the network state")
        }
    }

    @PluginMethod
    fun getImageColors(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("url missing")
            return
        }
        scope.launch {
            try {
                val colors = withContext(Dispatchers.IO) { imageColors(url) }
                val array = JSArray()
                colors.forEach { array.put(it) }
                call.resolve(JSObject().put("colors", array))
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not load image")
            }
        }
    }

    /* --------------------------------------------------------------------- */
    /* Visualizer                                                             */
    /* --------------------------------------------------------------------- */

    @PluginMethod
    fun setVisualizer(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        onService(call) { service ->
            service.setVisualizer(enabled)
            call.resolve()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Helpers                                                                */
    /* --------------------------------------------------------------------- */

    private fun onService(call: PluginCall, block: (PlaybackService) -> Unit) {
        ServiceHub.withService(context) { service ->
            if (service == null) {
                call.reject("Playback service is not running")
            } else {
                try {
                    block(service)
                } catch (e: Exception) {
                    call.reject(e.message ?: "Playback error")
                }
            }
        }
    }

    private fun resolveJson(call: PluginCall, json: JSONObject) {
        try {
            call.resolve(JSObject.fromJSONObject(json))
        } catch (e: Exception) {
            call.reject(e.message ?: "JSON error")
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
