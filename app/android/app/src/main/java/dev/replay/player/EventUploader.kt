package dev.replay.player

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/* ------------------------------------------------------------------------- */
/* Configuration and device identity                                          */
/* ------------------------------------------------------------------------- */

data class ReplaySyncConfig(
    val server: String = "",
    val token: String = "",
    val sendOutputNames: Boolean = true,
    val sendModel: Boolean = true,
    val allowRemoteControl: Boolean = true,
) {
    val configured: Boolean get() = server.isNotBlank() && token.isNotBlank()
}

data class SyncStatus(
    val lastSyncAt: String?,
    val waiting: Int,
    val rejected: Int,
    val lastError: String?,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("lastSyncAt", lastSyncAt ?: JSONObject.NULL)
        put("waiting", waiting)
        put("rejected", rejected)
        put("lastError", lastError ?: JSONObject.NULL)
    }
}

/**
 * Replay upload settings live in their own SharedPreferences file, outside the player config that
 * is logged. The device token is only ever read for the Authorization header and never written to
 * the diagnostics ring.
 */
object ReplaySyncStore {
    private const val PREFS = "replay_sync"
    private const val KEY_SERVER = "server"
    private const val KEY_TOKEN = "token"
    private const val KEY_SEND_OUTPUT_NAMES = "send_output_names"
    private const val KEY_SEND_MODEL = "send_model"
    private const val KEY_ALLOW_REMOTE = "allow_remote_control"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_LAST_SYNC = "last_sync_at"
    private const val KEY_LAST_ERROR = "last_error"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(context: Context): ReplaySyncConfig {
        val p = prefs(context)
        return ReplaySyncConfig(
            server = (p.getString(KEY_SERVER, "") ?: "").trim().trimEnd('/'),
            token = p.getString(KEY_TOKEN, "") ?: "",
            sendOutputNames = p.getBoolean(KEY_SEND_OUTPUT_NAMES, true),
            sendModel = p.getBoolean(KEY_SEND_MODEL, true),
            allowRemoteControl = p.getBoolean(KEY_ALLOW_REMOTE, true),
        )
    }

    fun save(context: Context, config: ReplaySyncConfig) {
        prefs(context).edit()
            .putString(KEY_SERVER, config.server.trim().trimEnd('/'))
            .putString(KEY_TOKEN, config.token.trim())
            .putBoolean(KEY_SEND_OUTPUT_NAMES, config.sendOutputNames)
            .putBoolean(KEY_SEND_MODEL, config.sendModel)
            .putBoolean(KEY_ALLOW_REMOTE, config.allowRemoteControl)
            .apply()
    }

    /** Stable random ULID made once at install, so renaming the device keeps its history. */
    @Synchronized
    fun deviceId(context: Context): String {
        val p = prefs(context)
        val existing = p.getString(KEY_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val id = Ulid.newId()
        p.edit().putString(KEY_DEVICE_ID, id).apply()
        return id
    }

    fun lastSyncAt(context: Context): String? =
        prefs(context).getString(KEY_LAST_SYNC, null)

    fun setLastSyncAt(context: Context, value: String?) {
        val editor = prefs(context).edit()
        if (value != null) editor.putString(KEY_LAST_SYNC, value) else editor.remove(KEY_LAST_SYNC)
        editor.apply()
    }

    fun lastError(context: Context): String? =
        prefs(context).getString(KEY_LAST_ERROR, null)

    fun setLastError(context: Context, value: String?) {
        val editor = prefs(context).edit()
        if (value != null) editor.putString(KEY_LAST_ERROR, value.take(300)) else editor.remove(KEY_LAST_ERROR)
        editor.apply()
    }
}

/** Builds the `deviceInfo` block once per process. The model switch is applied at upload time. */
object DeviceInfoProvider {
    @Volatile private var cached: DeviceInfo? = null

    fun init(context: Context) {
        if (cached != null) return
        cached = build(context.applicationContext)
    }

    fun get(): DeviceInfo? = cached

    private fun build(context: Context): DeviceInfo {
        val config = context.resources.configuration
        val kind = if (config.smallestScreenWidthDp >= 600) "tablet" else "phone"
        val manufacturer = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        val model = "$manufacturer ${Build.MODEL}".trim()
        val os = "Android ${Build.VERSION.RELEASE}"
        val appVersion = runCatching {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName
        }.getOrNull() ?: ""
        return DeviceInfo(
            id = ReplaySyncStore.deviceId(context),
            kind = kind,
            model = model,
            os = os,
            appVersion = appVersion,
        )
    }
}

/* ------------------------------------------------------------------------- */
/* Uploader                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Uploads closed play records to Replay (EVENTS.md v2).
 *
 * Runs when the app starts / the config changes, when the network returns, 30 s (debounced) after a
 * record closes, every 15 minutes while the playback service lives, and on "Sync now". Accepted and
 * duplicate ids are marked localSynced and stay in the local log for the Activity screen; rejected
 * ids keep their error and are only retried from Diagnostics ("Retry rejected").
 */
object EventUploader {
    private const val BATCH_SIZE = 500
    private const val CLOSE_DEBOUNCE_MS = 30_000L
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 10_000
    private const val HEALTH_TIMEOUT_MS = 5_000
    private const val MAX_BACKOFF_MS = 15 * 60_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mutex = Mutex()
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var appContext: Context? = null
    @Volatile private var failures = 0
    @Volatile private var nextAttemptAt = 0L
    private var closeDebounce: Job? = null
    private var retryJob: Job? = null

    fun init(context: Context) {
        appContext = context.applicationContext
        DeviceInfoProvider.init(context)
    }

    /** 30 s after the last closed record, so a skip right after a track change uploads once. */
    fun scheduleAfterClose() {
        if (appContext == null) return
        closeDebounce?.cancel()
        closeDebounce = scope.launch {
            delay(CLOSE_DEBOUNCE_MS)
            mutex.withLock { runSync(force = false) }
        }
    }

    fun requestSync(force: Boolean = false, onDone: ((SyncStatus) -> Unit)? = null) {
        val context = appContext ?: run {
            onDone?.let { callback -> main.post { callback(emptyStatus()) } }
            return
        }
        scope.launch {
            mutex.withLock { runSync(force) }
            val status = status(context)
            main.post { onDone?.invoke(status) }
        }
    }

    fun retryRejected(onDone: ((SyncStatus) -> Unit)? = null) {
        val context = appContext ?: return
        scope.launch {
            Db.get(context).retryRejectedPlays()
            ReplaySyncStore.setLastError(context, null)
            mutex.withLock { runSync(force = true) }
            val status = status(context)
            main.post { onDone?.invoke(status) }
        }
    }

    fun status(context: Context): SyncStatus {
        val db = Db.get(context)
        val rejected = db.rejectedUploadCount()
        val error = ReplaySyncStore.lastError(context) ?: db.lastUploadError()
        return SyncStatus(
            lastSyncAt = ReplaySyncStore.lastSyncAt(context),
            waiting = db.waitingUploadCount(),
            rejected = rejected,
            lastError = error,
        )
    }

    fun statusJson(context: Context): JSONObject = status(context).toJson()

    fun emitStatus(context: Context) {
        EventBus.emitSync(statusJson(context))
    }

    /* --------------------------------------------------------------------- */

    private fun emptyStatus(): SyncStatus = SyncStatus(null, 0, 0, null)

    private fun runSync(force: Boolean) {
        val context = appContext ?: return
        val config = ReplaySyncStore.load(context)
        if (!config.configured) return
        val now = System.currentTimeMillis()
        if (!force && now < nextAttemptAt) {
            // Failed recently: leave the retry to the backoff deadline or the 15 minute ticker.
            return
        }
        val db = Db.get(context)
        try {
            checkHealth(config)
            while (true) {
                val batch = db.pendingUploadPlays(BATCH_SIZE)
                if (batch.isEmpty()) break
                val (syncedIds, rejectedIds) = postEvents(config, batch)
                db.markPlaysSynced(syncedIds)
                rejectedIds.forEach { (id, error) -> db.markPlayRejected(id, error) }
                if (syncedIds.isEmpty() && rejectedIds.isEmpty()) {
                    throw IOException("Replay did not report the batch")
                }
            }
            failures = 0
            nextAttemptAt = 0L
            ReplaySyncStore.setLastSyncAt(context, isoUtc(System.currentTimeMillis()))
            ReplaySyncStore.setLastError(context, null)
            DiagLog.log(
                "replay sync ok waiting=${db.waitingUploadCount()} rejected=${db.rejectedUploadCount()}"
            )
        } catch (e: Exception) {
            failures += 1
            val backoff = (30_000L shl (failures - 1).coerceIn(0, 5))
                .coerceAtMost(MAX_BACKOFF_MS)
            nextAttemptAt = System.currentTimeMillis() + backoff
            val message = e.message ?: "Replay sync failed"
            ReplaySyncStore.setLastError(context, message)
            DiagLog.log("replay sync failed: ${DiagLog.stripUrl(message)}")
            scheduleRetry(backoff)
        }
        emitStatus(context)
    }

    private fun scheduleRetry(delayMs: Long) {
        retryJob?.cancel()
        retryJob = scope.launch {
            delay(delayMs)
            mutex.withLock { runSync(force = false) }
        }
    }

    /** GET /healthz; a 404 means "POST anyway". Network errors fail fast. */
    private fun checkHealth(config: ReplaySyncConfig) {
        val connection = open("${config.server}/healthz", "GET", HEALTH_TIMEOUT_MS)
        try {
            val code = connection.responseCode
            if (code == 404) return
            if (code !in 200..399) throw IOException("Health check HTTP $code")
        } finally {
            runCatching { connection.disconnect() }
        }
    }

    private fun postEvents(
        config: ReplaySyncConfig,
        batch: List<PlayEvent>,
    ): Pair<List<String>, Map<String, String>> {
        val events = JSONArray()
        batch.forEach { play ->
            val json = play.toJson(config.sendModel, config.sendOutputNames)
            // Local bookkeeping never leaves the device.
            json.remove("localFromDownload")
            json.remove("localScrobbled")
            json.remove("localSynced")
            json.remove("localUploadError")
            events.put(json)
        }
        val body = JSONObject().apply {
            put("sentAt", isoUtc(System.currentTimeMillis()))
            put("events", events)
        }
        val connection = open("${config.server}/api/events", "POST", CONNECT_TIMEOUT_MS)
        try {
            connection.setRequestProperty("Authorization", "Bearer ${config.token}")
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.doOutput = true
            connection.outputStream.use { out ->
                out.write(body.toString().toByteArray(Charsets.UTF_8))
                out.flush()
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                throw IOException("Upload HTTP $code${if (text.isNotBlank()) ": ${text.take(120)}" else ""}")
            }
            val response = runCatching { JSONObject(text) }.getOrNull()
                ?: throw IOException("Upload returned invalid JSON")
            val rejected = LinkedHashMap<String, String>()
            response.optJSONArray("rejected")?.let { array ->
                for (i in 0 until array.length()) {
                    val item = array.optJSONObject(i) ?: continue
                    val id = item.optString("id", "")
                    if (id.isBlank()) continue
                    rejected[id] = item.optString("error", "rejected")
                }
            }
            val accepted = response.optInt("accepted", 0)
            val duplicates = response.optInt("duplicates", 0)
            if (accepted + duplicates + rejected.size < batch.size) {
                throw IOException("Replay did not account for the whole batch")
            }
            val synced = batch.map { it.id }.filter { it !in rejected }
            return synced to rejected
        } finally {
            runCatching { connection.disconnect() }
        }
    }

    private fun open(url: String, method: String, timeoutMs: Int): HttpURLConnection {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = timeoutMs
        connection.readTimeout = timeoutMs
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", "application/json")
        return connection
    }

    /** Shared by SessionSync so remote-control traffic uses the same connection rules. */
    internal fun connection(url: String, method: String, timeoutMs: Int): HttpURLConnection =
        open(url, method, timeoutMs)
}
