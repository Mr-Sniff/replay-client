package dev.replay.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.TrafficStats
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

/**
 * Where the app spends energy, per local calendar day and for the current process.
 *
 * Android's battery page only shows totals ("CPU 2h30m", "wake locks 40m"). This keeps the same
 * numbers broken down by the thing that caused them: foreground/background × screen on/off ×
 * playing/idle, plus visualizer, dot animation, downloads and network. Everything is persisted to
 * SharedPreferences JSON, so a day survives process death; the "session" record starts with this
 * process.
 *
 * Sampling is deliberately cheap: one main-thread Handler tick every 60 s, plus immediate samples on
 * state transitions. No AlarmManager, no WakeLock, no receivers other than the screen on/off pair.
 */
object EnergyStats {

    private const val PREFS = "replay_energy"
    private const val KEY_DAYS = "days_v1"
    private const val TICK_MS = 60_000L
    private const val KEEP_DAYS = 7

    private const val CONTEXT_FG = 0
    private const val CONTEXT_BG_ON = 1
    private const val CONTEXT_BG_OFF = 2
    private const val CONTEXT_COUNT = 3

    private class Ctx {
        var wallMs = 0L
        var cpuMs = 0L
        var batteryDrop = 0f
    }

    private class Counters(val date: String, val sinceMs: Long) {
        val ctx = Array(CONTEXT_COUNT * 2) { Ctx() }
        var playbackMs = 0L
        var playbackStreamMs = 0L
        var playbackLocalMs = 0L
        var wakeMediaMs = 0L
        var wakeDownloadMs = 0L
        var downloadServiceMs = 0L
        var downloadBytes = 0L
        var otherBytes = 0L
        var vizFgMs = 0L
        var vizBgMs = 0L
        var vizFrames = 0L
        var vizFgFrames = 0L
        var vizBgFrames = 0L
        var dotFrames = 0L
        var dotAnimMs = 0L
        var dotSettledMs = 0L
        var lyricsMs = 0L
        var lyricsTicks = 0L
        var batteryDrop = 0f
        var chargingMs = 0L
        var batteryLevel = -1
        var charging = false
    }

    private val lock = Any()
    private var appContext: Context? = null
    private var started = false

    private val days = LinkedHashMap<String, Counters>()
    private var session: Counters? = null

    private var foreground = true
    private var screenOn = true
    private var playing = false
    private var localPlay = false

    private var lastElapsed = 0L
    private var lastCpu = 0L
    private var lastNetBytes = -1L
    private var lastVizFrames = 0L
    private var lastLevel = -1f
    private var lastCharging = false

    private var downloadRunning = false
    private var downloadChargedAt = 0L

    /** Bytes actually written by [Downloads], read and cleared by each sample. */
    private val pendingDownloadBytes = AtomicLong()

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val next = when (intent?.action) {
                Intent.ACTION_SCREEN_ON -> true
                Intent.ACTION_SCREEN_OFF -> false
                else -> screenState()
            }
            setScreenOn(next)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Lifecycle                                                              */
    /* --------------------------------------------------------------------- */

    fun init(context: Context) {
        synchronized(lock) {
            if (started) return
            val app = context.applicationContext
            appContext = app
            loadLocked(app)
            session = Counters("", System.currentTimeMillis())
            ensureTodayLocked()

            val now = SystemClock.elapsedRealtime()
            lastElapsed = now
            lastCpu = Process.getElapsedCpuTime()
            lastVizFrames = PlaybackService.instance?.visualizerFrames() ?: 0L
            lastNetBytes = uidNetworkBytes()
            screenOn = screenState()
            // A service-only process starts in the background; the plugin's load()/resume flips
            // this to true once an activity actually exists.
            foreground = false
            playing = PlaybackService.instance?.isPlayingNow() ?: false
            localPlay = PlaybackService.instance?.isLocalNow() ?: false

            registerScreenReceiver(app)
            started = true
            sampleLocked()
            persistLocked()
            startTicker()
        }
    }

    private fun startTicker() {
        val h = Handler(Looper.getMainLooper())
        h.postDelayed(object : Runnable {
            override fun run() {
                // Once a minute is cheap enough to make the day record durable immediately.
                runCatching { flush() }
                h.postDelayed(this, TICK_MS)
            }
        }, TICK_MS)
    }

    private fun registerScreenReceiver(context: Context) {
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_SCREEN_OFF)
            }
            ContextCompat.registerReceiver(
                context,
                screenReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        } catch (_: Exception) {
            // Without the receiver isInteractive is still sampled on every tick.
        }
    }

    /* --------------------------------------------------------------------- */
    /* State transitions (called by the plugin / PlaybackService)             */
    /* --------------------------------------------------------------------- */

    fun setForeground(value: Boolean) = transition { foreground = value }

    fun setScreenOn(value: Boolean) = transition { screenOn = value }

    /** Read-only state for the tracker's foregroundMs/screenOffMs accounting. */
    fun isForegroundNow(): Boolean = synchronized(lock) { foreground }

    fun isScreenOnNow(): Boolean = synchronized(lock) { screenOn }

    fun setPlaying(value: Boolean, local: Boolean) {
        synchronized(lock) {
            if (playing == value && localPlay == local) return
            if (started) sampleLocked()
            playing = value
            localPlay = local
            persistLocked()
        }
    }

    private inline fun transition(update: () -> Unit) {
        synchronized(lock) {
            if (started) sampleLocked()
            update()
            persistLocked()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Sampling                                                               */
    /* --------------------------------------------------------------------- */

    fun sampleNow() {
        synchronized(lock) {
            if (!started) return
            sampleLocked()
            persistLocked()
        }
    }

    /** Sample and make the write synchronous; call on pause/destroy, where the process may die. */
    fun flush() {
        synchronized(lock) {
            if (!started) return
            sampleLocked()
            persistLocked(commit = true)
        }
    }

    private fun sampleLocked() {
        if (!started) return
        val nowElapsed = SystemClock.elapsedRealtime()
        val nowCpu = Process.getElapsedCpuTime()
        val wall = (nowElapsed - lastElapsed).coerceAtLeast(0L)
        val cpu = (nowCpu - lastCpu).coerceAtLeast(0L)

        val day = ensureTodayLocked()
        val s = session
        // Self-heal a missed screen broadcast: the elapsed stretch keeps the state that was in
        // the field at the start of this sample, the next one uses the real value.
        val actualScreenOn = screenState()

        if (wall > 0) {
            val index = contextIndexLocked()
            day.ctx[index].wallMs += wall
            day.ctx[index].cpuMs += cpu
            s?.ctx?.get(index)?.let {
                it.wallMs += wall
                it.cpuMs += cpu
            }
            if (playing) {
                day.playbackMs += wall
                s?.playbackMs = (s?.playbackMs ?: 0L) + wall
                if (localPlay) {
                    day.playbackLocalMs += wall
                    s?.playbackLocalMs = (s?.playbackLocalMs ?: 0L) + wall
                } else {
                    day.playbackStreamMs += wall
                    s?.playbackStreamMs = (s?.playbackStreamMs ?: 0L) + wall
                }
                // ExoPlayer is configured with C.WAKE_MODE_NETWORK, so while playing it gears the
                // CPU and Wi-Fi for us: the playing time is the Media3 wake-lock time.
                day.wakeMediaMs += wall
                s?.wakeMediaMs = (s?.wakeMediaMs ?: 0L) + wall
            }
            if (PlaybackService.instance?.visualizerActive() == true) {
                if (foreground && screenOn) {
                    day.vizFgMs += wall
                    s?.vizFgMs = (s?.vizFgMs ?: 0L) + wall
                } else {
                    day.vizBgMs += wall
                    s?.vizBgMs = (s?.vizBgMs ?: 0L) + wall
                }
            }
            if (lastCharging) {
                day.chargingMs += wall
                s?.chargingMs = (s?.chargingMs ?: 0L) + wall
            }
        }

        sampleDownloadServiceLocked(day, s, nowElapsed)
        sampleVisualizerFramesLocked(day, s)
        sampleNetworkLocked(day, s)
        sampleBatteryLocked(day, s)

        screenOn = actualScreenOn
        lastElapsed = nowElapsed
        lastCpu = nowCpu
    }

    private fun contextIndexLocked(): Int {
        // A foreground activity with the screen off is not user-visible either: treat it as
        // background/screen-off, where the WebView and dot animation should both be idle.
        val base = when {
            !screenOn -> CONTEXT_BG_OFF
            foreground -> CONTEXT_FG
            else -> CONTEXT_BG_ON
        }
        return base * 2 + if (playing) 1 else 0
    }

    private fun sampleDownloadServiceLocked(day: Counters, s: Counters?, nowElapsed: Long) {
        if (!downloadRunning) return
        val delta = (nowElapsed - downloadChargedAt).coerceAtLeast(0L)
        downloadChargedAt = nowElapsed
        if (delta <= 0) return
        day.downloadServiceMs += delta
        day.wakeDownloadMs += delta
        s?.let {
            it.downloadServiceMs += delta
            it.wakeDownloadMs += delta
        }
    }

    private fun sampleVisualizerFramesLocked(day: Counters, s: Counters?) {
        val frames = PlaybackService.instance?.visualizerFrames() ?: lastVizFrames
        if (frames > lastVizFrames) {
            val delta = frames - lastVizFrames
            day.vizFrames += delta
            s?.vizFrames = (s?.vizFrames ?: 0L) + delta
            if (foreground && screenOn) {
                day.vizFgFrames += delta
                s?.vizFgFrames = (s?.vizFgFrames ?: 0L) + delta
            } else {
                day.vizBgFrames += delta
                s?.vizBgFrames = (s?.vizBgFrames ?: 0L) + delta
            }
        }
        lastVizFrames = frames
    }

    private fun sampleNetworkLocked(day: Counters, s: Counters?) {
        val direct = pendingDownloadBytes.getAndSet(0L)
        if (direct > 0) {
            day.downloadBytes += direct
            s?.downloadBytes = (s?.downloadBytes ?: 0L) + direct
        }

        val total = uidNetworkBytes()
        if (total < 0) return
        if (lastNetBytes < 0) {
            lastNetBytes = total
            return
        }
        val delta = (total - lastNetBytes).coerceAtLeast(0L)
        lastNetBytes = total
        // Download bytes are counted as they are written, so what remains is streaming, covers,
        // metadata requests and everything else.
        val other = (delta - direct).coerceAtLeast(0L)
        if (other > 0) {
            day.otherBytes += other
            s?.otherBytes = (s?.otherBytes ?: 0L) + other
        }
    }

    private fun sampleBatteryLocked(day: Counters, s: Counters?) {
        val context = appContext ?: return
        val intent = try {
            context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        } catch (_: Exception) {
            null
        } ?: return

        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, 100).coerceAtLeast(1)
        val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN)
        val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
        val percent = if (level >= 0) level * 100f / scale else -1f
        val charging = plugged != 0 ||
            status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL

        if (lastLevel >= 0f && percent >= 0f && !charging && !lastCharging && percent < lastLevel) {
            val drop = lastLevel - percent
            val index = contextIndexLocked()
            day.batteryDrop += drop
            day.ctx[index].batteryDrop += drop
            s?.let {
                it.batteryDrop += drop
                it.ctx[index].batteryDrop += drop
            }
        }

        val rounded = if (percent >= 0f) percent.roundToInt() else -1
        day.batteryLevel = rounded
        day.charging = charging
        s?.batteryLevel = rounded
        s?.charging = charging
        lastLevel = percent
        lastCharging = charging
    }

    /* --------------------------------------------------------------------- */
    /* Downloads and JS meter                                                 */
    /* --------------------------------------------------------------------- */

    /** Called from the download workers for every chunk actually written to disk. */
    fun addDownloadBytes(bytes: Long) {
        if (bytes > 0) pendingDownloadBytes.addAndGet(bytes)
    }

    fun downloadServiceStarted() {
        synchronized(lock) {
            if (!started || downloadRunning) return
            sampleLocked()
            downloadRunning = true
            downloadChargedAt = SystemClock.elapsedRealtime()
        }
    }

    fun downloadServiceStopped() {
        synchronized(lock) {
            if (!started) return
            // sampleLocked() charges the final stretch of service/wake-lock time.
            sampleLocked()
            downloadRunning = false
            persistLocked(commit = true)
        }
    }

    /** Deltas counted in the WebView (dot frames, lyrics overlay) since the last report. */
    fun reportJs(
        dotFrames: Long,
        dotAnimMs: Long,
        dotSettledMs: Long,
        lyricsMs: Long,
        lyricsTicks: Long,
    ) {
        synchronized(lock) {
            if (!started) return
            val day = ensureTodayLocked()
            val s = session
            day.dotFrames += dotFrames.coerceAtLeast(0L)
            day.dotAnimMs += dotAnimMs.coerceAtLeast(0L)
            day.dotSettledMs += dotSettledMs.coerceAtLeast(0L)
            day.lyricsMs += lyricsMs.coerceAtLeast(0L)
            day.lyricsTicks += lyricsTicks.coerceAtLeast(0L)
            s?.let {
                it.dotFrames += dotFrames.coerceAtLeast(0L)
                it.dotAnimMs += dotAnimMs.coerceAtLeast(0L)
                it.dotSettledMs += dotSettledMs.coerceAtLeast(0L)
                it.lyricsMs += lyricsMs.coerceAtLeast(0L)
                it.lyricsTicks += lyricsTicks.coerceAtLeast(0L)
            }
            persistLocked()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Reporting / reset                                                      */
    /* --------------------------------------------------------------------- */

    fun statsJson(): JSONObject {
        synchronized(lock) {
            if (started) {
                sampleLocked()
                persistLocked()
            }
            val today = ensureTodayLocked()
            val daysArray = JSONArray()
            days.values.sortedBy { it.date }.forEach { daysArray.put(toJson(it)) }
            return JSONObject().apply {
                put("today", toJson(today))
                put("days", daysArray)
                put("session", session?.let { toJson(it) } ?: JSONObject.NULL)
                put("sinceMs", today.sinceMs)
            }
        }
    }

    fun reset() {
        synchronized(lock) {
            if (!started) return
            days.clear()
            session = Counters("", System.currentTimeMillis())
            ensureTodayLocked()
            // Start a fresh sampling baseline so no pre-reset stretch leaks into the new stats.
            lastElapsed = SystemClock.elapsedRealtime()
            lastCpu = Process.getElapsedCpuTime()
            lastNetBytes = uidNetworkBytes()
            lastVizFrames = PlaybackService.instance?.visualizerFrames() ?: 0L
            if (downloadRunning) downloadChargedAt = SystemClock.elapsedRealtime()
            lastLevel = -1f
            pendingDownloadBytes.set(0L)
            persistLocked(commit = true)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Persistence                                                            */
    /* --------------------------------------------------------------------- */

    private fun loadLocked(context: Context) {
        val raw = try {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_DAYS, null)
        } catch (_: Exception) {
            null
        } ?: return
        try {
            val array = JSONArray(raw)
            for (i in 0 until array.length()) {
                val obj = array.optJSONObject(i) ?: continue
                val counters = fromJson(obj)
                if (counters.date.isNotBlank()) days[counters.date] = counters
            }
            pruneLocked()
        } catch (_: Exception) {
            days.clear()
        }
    }

    private fun persistLocked(commit: Boolean = false) {
        val context = appContext ?: return
        val array = JSONArray()
        days.values.sortedBy { it.date }.forEach { array.put(toJson(it)) }
        try {
            val editor = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            editor.putString(KEY_DAYS, array.toString())
            if (commit) editor.commit() else editor.apply()
        } catch (_: Exception) {
            // Stats are best effort; never break playback over a failed preference write.
        }
    }

    private fun ensureTodayLocked(): Counters {
        val day = LocalDate.now()
        val key = day.toString()
        days[key]?.let { return it }
        val start = day.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
        val counters = Counters(key, start)
        days[key] = counters
        pruneLocked()
        return counters
    }

    private fun pruneLocked() {
        if (days.size <= KEEP_DAYS) return
        days.keys.sortedDescending().drop(KEEP_DAYS).forEach { days.remove(it) }
    }

    private fun toJson(c: Counters): JSONObject = JSONObject().apply {
        put("date", c.date)
        put("sinceMs", c.sinceMs)
        put("wallMs", c.ctx.sumOf { it.wallMs })
        put("cpuMs", c.ctx.sumOf { it.cpuMs })
        put("playbackMs", c.playbackMs)
        put("playbackStreamMs", c.playbackStreamMs)
        put("playbackLocalMs", c.playbackLocalMs)
        put("wakeMediaMs", c.wakeMediaMs)
        put("wakeDownloadMs", c.wakeDownloadMs)
        put("downloadServiceMs", c.downloadServiceMs)
        put("downloadBytes", c.downloadBytes)
        put("otherBytes", c.otherBytes)
        put("vizFgMs", c.vizFgMs)
        put("vizBgMs", c.vizBgMs)
        put("vizFrames", c.vizFrames)
        put("vizFgFrames", c.vizFgFrames)
        put("vizBgFrames", c.vizBgFrames)
        put("dotFrames", c.dotFrames)
        put("dotAnimMs", c.dotAnimMs)
        put("dotSettledMs", c.dotSettledMs)
        put("lyricsMs", c.lyricsMs)
        put("lyricsTicks", c.lyricsTicks)
        put("batteryDrop", c.batteryDrop.toDouble())
        put("batteryLevel", c.batteryLevel)
        put("charging", c.charging)
        put("chargingMs", c.chargingMs)
        put("contexts", JSONArray().apply {
            for (index in 0 until c.ctx.size) {
                val ctx = c.ctx[index]
                put(JSONObject().apply {
                    put("context", contextName(index / 2))
                    put("playing", index % 2 == 1)
                    put("wallMs", ctx.wallMs)
                    put("cpuMs", ctx.cpuMs)
                    put("batteryDrop", ctx.batteryDrop.toDouble())
                })
            }
        })
    }

    private fun fromJson(obj: JSONObject): Counters {
        val counters = Counters(
            obj.optString("date", ""),
            obj.optLong("sinceMs", System.currentTimeMillis()),
        )
        counters.playbackMs = obj.optLong("playbackMs")
        counters.playbackStreamMs = obj.optLong("playbackStreamMs")
        counters.playbackLocalMs = obj.optLong("playbackLocalMs")
        counters.wakeMediaMs = obj.optLong("wakeMediaMs")
        counters.wakeDownloadMs = obj.optLong("wakeDownloadMs")
        counters.downloadServiceMs = obj.optLong("downloadServiceMs")
        counters.downloadBytes = obj.optLong("downloadBytes")
        counters.otherBytes = obj.optLong("otherBytes")
        counters.vizFgMs = obj.optLong("vizFgMs")
        counters.vizBgMs = obj.optLong("vizBgMs")
        counters.vizFrames = obj.optLong("vizFrames")
        counters.vizFgFrames = obj.optLong("vizFgFrames")
        counters.vizBgFrames = obj.optLong("vizBgFrames")
        counters.dotFrames = obj.optLong("dotFrames")
        counters.dotAnimMs = obj.optLong("dotAnimMs")
        counters.dotSettledMs = obj.optLong("dotSettledMs")
        counters.lyricsMs = obj.optLong("lyricsMs")
        counters.lyricsTicks = obj.optLong("lyricsTicks")
        counters.batteryDrop = obj.optDouble("batteryDrop", 0.0).toFloat()
        counters.batteryLevel = obj.optInt("batteryLevel", -1)
        counters.charging = obj.optBoolean("charging", false)
        counters.chargingMs = obj.optLong("chargingMs")
        val contexts = obj.optJSONArray("contexts")
        if (contexts != null) {
            for (i in 0 until contexts.length()) {
                val entry = contexts.optJSONObject(i) ?: continue
                val base = baseIndex(entry.optString("context", "fg"))
                val index = base * 2 + if (entry.optBoolean("playing", false)) 1 else 0
                counters.ctx[index].wallMs = entry.optLong("wallMs")
                counters.ctx[index].cpuMs = entry.optLong("cpuMs")
                counters.ctx[index].batteryDrop = entry.optDouble("batteryDrop", 0.0).toFloat()
            }
        }
        return counters
    }

    /* --------------------------------------------------------------------- */
    /* Platform helpers                                                       */
    /* --------------------------------------------------------------------- */

    private fun screenState(): Boolean {
        val power = appContext?.getSystemService(Context.POWER_SERVICE) as? PowerManager
        return power?.isInteractive ?: true
    }

    private fun uidNetworkBytes(): Long {
        val uid = Process.myUid()
        val rx = TrafficStats.getUidRxBytes(uid)
        val tx = TrafficStats.getUidTxBytes(uid)
        if (rx == TrafficStats.UNSUPPORTED.toLong() || tx == TrafficStats.UNSUPPORTED.toLong()) {
            return -1L
        }
        if (rx < 0 || tx < 0) return -1L
        return rx + tx
    }

    private fun baseIndex(name: String): Int = when (name) {
        "bg-on" -> CONTEXT_BG_ON
        "bg-off" -> CONTEXT_BG_OFF
        else -> CONTEXT_FG
    }

    private fun contextName(base: Int): String = when (base) {
        CONTEXT_BG_ON -> "bg-on"
        CONTEXT_BG_OFF -> "bg-off"
        else -> "fg"
    }
}
