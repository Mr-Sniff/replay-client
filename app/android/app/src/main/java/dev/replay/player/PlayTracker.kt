package dev.replay.player

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.Player
import java.util.TimeZone

/**
 * Owns the currently open play record.
 *
 * Time accounting is done from SystemClock.elapsedRealtime() deltas and only while
 * player.isPlaying is true, so buffering and pauses never count. The open record is written
 * to SQLite every 10 seconds and on every pause, and the pause timeout closes it with
 * "pause-timeout" at the moment the pause started if it lasts longer than 30 minutes.
 *
 * EVENTS.md v2 fields are collected while the play runs: the output and speed are time-weighted
 * (the most-used one wins), foreground/screen-off/lyrics time is parted out of msPlayed, and the
 * buffering clock only runs while playWhenReady is true.
 */
class PlayTracker(
    private var player: Player,
    private val db: Db,
    private val config: () -> PlayerConfig,
    private val scrobbler: Scrobbler,
    private val onChanged: (PlayEvent?) -> Unit,
) {
    companion object {
        private const val SAVE_INTERVAL_MS = 10_000L
        private const val PAUSE_TIMEOUT_MS = 30 * 60 * 1000L
    }

    var current: PlayEvent? = null
        private set

    /** Reason to use when playback resumes after the old record was already closed. */
    @Volatile
    var resumeReason: ReasonStart? = null

    /** Lyrics tab or full-screen lyrics are open; the tracker parts this out of msPlayed. */
    @Volatile
    var lyricsVisible: Boolean = false

    /**
     * Set while the sound leaves through a cast/DLNA renderer. The time-weighted EVENTS.md v2
     * `output` then records "cast" + the device name instead of the phone's speaker/Bluetooth.
     */
    @Volatile
    var externalOutput: OutputInfo? = null

    /**
     * The service switches between the local ExoPlayer and the cast/DLNA player. Fold the time
     * that belongs to the old player before reading anything from the new one.
     */
    fun setPlayer(newPlayer: Player) {
        if (player === newPlayer) return
        fold()
        player = newPlayer
        if (player.isPlaying) onPlayingStarted()
    }

    /** Re-sample the output after a cast session starts or ends. */
    fun refreshOutput() {
        if (current == null) return
        fold()
        currentOutput = outputNow()
    }

    private var currentItem: TrackItem? = null
    private val main = Handler(Looper.getMainLooper())

    private var playStartRt: Long? = null
    private var accumulatedMs = 0L
    private var lastSaveRt = 0L
    private var lastEmitRt = 0L
    private var pauseStartWall = 0L
    private var pauseTimeout: Runnable? = null
    private var scrobbleAttempted = false

    /* v2 per-item accumulators, reset at the start of every record. */
    private var stallBaseMs = 0L
    private var bufferingStartRt: Long? = null
    private var currentOutput = OutputInfo("speaker", null)
    private val speedMs = LinkedHashMap<Float, Long>()
    private val outputMs = LinkedHashMap<String, Long>()
    private val outputNames = HashMap<String, String?>()

    /**
     * Close the previous record (if any) and open a new one for [track]. [endReason] is the
     * reason recorded for the previous play; null means "unknown" (the usual case is that the
     * caller already closed it explicitly). [startPositionMs] is where inside the song playback
     * began and [queuePosition] is its 0-based index in the play queue.
     */
    fun start(
        track: TrackItem,
        startReason: ReasonStart,
        endReason: ReasonEnd?,
        fromDownload: Boolean,
        durationMs: Long,
        startPositionMs: Long = 0L,
        queuePosition: Int = -1,
    ) {
        close(endReason ?: ReasonEnd.UNKNOWN, System.currentTimeMillis())
        val cfg = config()
        val now = System.currentTimeMillis()
        val startRt = SystemClock.elapsedRealtime()
        currentOutput = outputNow()
        speedMs.clear()
        outputMs.clear()
        outputNames.clear()
        stallBaseMs = 0L
        bufferingStartRt = if (isBuffering()) startRt else null
        val event = PlayEvent(
            id = Ulid.newId(),
            device = cfg.effectiveDeviceName,
            source = "player-android",
            player = "Replay Player",
            startMs = now,
            endMs = null,
            msPlayed = 0L,
            reasonStart = startReason,
            reasonEnd = null,
            seeks = 0,
            offline = !NetworkMonitor.online,
            shuffle = player.shuffleModeEnabled,
            title = track.title,
            artist = track.artist,
            album = track.album,
            durationMs = if (track.durationMs > 0) track.durationMs else durationMs,
            navidromeId = track.id,
            localFromDownload = fromDownload,
            localScrobbled = false,
            localSynced = false,
            checkpointMs = now,
            v = 2,
            deviceInfo = DeviceInfoProvider.get(),
            tzOffsetMin = TimeZone.getDefault().getOffset(now) / 60_000,
            startPositionMs = startPositionMs.coerceAtLeast(0L),
            context = track.context,
            queuePosition = queuePosition.takeIf { it >= 0 },
            repeat = repeatName(player.repeatMode),
            network = NetworkMonitor.type(),
            outputType = currentOutput.type,
            outputName = currentOutput.name,
            formatCodec = track.suffix,
            formatBitrateKbps = track.bitrateKbps,
            formatTranscoded = track.transcoded,
            albumId = track.albumId,
            artistId = track.artistId,
            artists = track.artists,
            trackNumber = track.trackNumber,
        )
        current = event
        currentItem = track
        accumulatedMs = 0L
        playStartRt = if (player.isPlaying) startRt else null
        lastSaveRt = startRt
        lastEmitRt = lastSaveRt
        scrobbleAttempted = false
        resumeReason = null
        cancelPauseTimeout()
        db.insertPlay(event)
        scrobbler.nowPlaying(track)
        onChanged(event)
    }

    /**
     * Close the open record. [endMs] is the wall-clock moment the play ended; pause-timeout
     * and appclose use their own moments, everything else uses "now".
     */
    fun close(reasonEnd: ReasonEnd, endMs: Long = System.currentTimeMillis()) {
        val event = current ?: return
        fold()
        settleBuffering()
        event.msPlayed = accumulatedMs
        maybeScrobble(event)
        cancelPauseTimeout()
        event.endMs = endMs
        event.reasonEnd = reasonEnd
        event.stallMs = stallBaseMs
        event.endPositionMs = when {
            reasonEnd == ReasonEnd.TRACKDONE && event.durationMs > 0 -> event.durationMs
            else -> player.currentPosition.coerceAtLeast(0L)
        }
        chooseOutput(event)
        chooseSpeed(event)
        event.offline = event.offline || !NetworkMonitor.online
        event.checkpointMs = System.currentTimeMillis()
        current = null
        currentItem = null
        playStartRt = null
        accumulatedMs = 0L
        bufferingStartRt = null
        db.updatePlay(event)
        onChanged(event)
        if (reasonEnd == ReasonEnd.PAUSE_TIMEOUT || reasonEnd == ReasonEnd.APPCLOSE) {
            resumeReason = ReasonStart.UNKNOWN
        }
    }

    /**
     * Handler timers stop in deep sleep, so the pause timeout may not have fired yet when
     * playback resumes. Check the wall clock before resuming: call before ensureRecord().
     */
    fun closeIfPauseExpired() {
        if (current == null) return
        if (pauseTimeout == null || pauseStartWall <= 0L) return
        if (System.currentTimeMillis() - pauseStartWall < PAUSE_TIMEOUT_MS) return
        close(ReasonEnd.PAUSE_TIMEOUT, pauseStartWall)
        resumeReason = ReasonStart.UNKNOWN
    }

    fun onPlayingStarted() {
        cancelPauseTimeout()
        if (current == null) return
        currentOutput = outputNow()
        if (player.isPlaying && playStartRt == null) {
            playStartRt = SystemClock.elapsedRealtime()
        }
        if (isBuffering() && bufferingStartRt == null) {
            bufferingStartRt = SystemClock.elapsedRealtime()
        }
        lastSaveRt = SystemClock.elapsedRealtime()
    }

    fun onPlayingStopped() {
        fold()
        saveNow(emit = true)
        val event = current ?: return
        // Buffering is not a pause: don't start the 30 minute timer for it.
        if (player.playWhenReady && player.playbackState == Player.STATE_BUFFERING) return
        schedulePauseTimeout(event)
    }

    /** Tracks "waiting for data while it should have been playing" (EVENTS.md stallMs). */
    fun setBuffering(buffering: Boolean) {
        val now = SystemClock.elapsedRealtime()
        if (buffering) {
            if (bufferingStartRt == null) bufferingStartRt = now
        } else {
            val started = bufferingStartRt
            if (started != null) {
                stallBaseMs += (now - started).coerceAtLeast(0L)
                bufferingStartRt = null
            }
        }
    }

    /** Called once per second by the service. */
    fun tick() {
        val event = current ?: return
        currentOutput = outputNow()
        fold()
        if (event.durationMs <= 0) {
            val playerDuration = player.duration
            if (playerDuration != C.TIME_UNSET && playerDuration > 0) {
                event.durationMs = playerDuration
            }
        }
        event.msPlayed = accumulatedMs
        event.stallMs = stallNow()

        val nowRt = SystemClock.elapsedRealtime()
        if (nowRt - lastSaveRt >= SAVE_INTERVAL_MS) {
            event.checkpointMs = System.currentTimeMillis()
            db.updatePlay(event)
            lastSaveRt = nowRt
        }
        if (nowRt - lastEmitRt >= SAVE_INTERVAL_MS) {
            onChanged(event)
            lastEmitRt = nowRt
        }
        maybeScrobble(event)
    }

    /** A seek inside the current item: count it and add the distance to seekMs.fwd/back. */
    fun onSeek(fromMs: Long, toMs: Long) {
        val event = current ?: return
        event.seeks += 1
        if (toMs > fromMs) event.seekFwdMs += toMs - fromMs
        else if (toMs < fromMs) event.seekBackMs += fromMs - toMs
    }

    /**
     * Add time an outgoing crossfade tail actually plays, so a track that was crossfaded into
     * the next one is still recorded as played to its end rather than as a skip.
     */
    fun creditExtra(extraMs: Long) {
        if (extraMs <= 0L || current == null) return
        fold()
        accumulatedMs += extraMs
        current?.msPlayed = accumulatedMs
    }

    /** The outgoing record fades into the next one: remember the configured fade length. */
    fun noteCrossfade(durationMs: Long) {
        current?.crossfadeMs = durationMs.coerceAtLeast(0L)
    }

    /** A star/rating action from the UI: only the play's own song updates the open record. */
    fun noteRating(songId: String, starred: Boolean?, rating: Int?) {
        val event = current ?: return
        if (event.navidromeId != songId) return
        var changed = false
        if (starred != null && event.starred != starred) {
            event.starred = starred
            changed = true
        }
        if (rating != null && event.rating != rating) {
            event.rating = rating
            changed = true
        }
        if (changed) {
            db.updatePlay(event)
            onChanged(event)
        }
    }

    fun onScrobbled(playId: String) {
        val event = current
        if (event != null && event.id == playId && !event.localScrobbled) {
            event.localScrobbled = true
            db.updatePlay(event)
            onChanged(event)
        }
    }

    /** Live copy of the open record, including the time elapsed since the last fold. */
    fun snapshot(): PlayEvent? {
        val event = current ?: return null
        fold()
        event.msPlayed = accumulatedMs
        event.stallMs = stallNow()
        return event.copy()
    }

    /* --------------------------------------------------------------------- */

    private fun isBuffering(): Boolean =
        player.playWhenReady && player.playbackState == Player.STATE_BUFFERING

    private fun outputNow(): OutputInfo = externalOutput ?: AudioOutputTracker.current()

    private fun stallNow(): Long {
        val started = bufferingStartRt ?: return stallBaseMs
        return stallBaseMs + (SystemClock.elapsedRealtime() - started).coerceAtLeast(0L)
    }

    private fun settleBuffering() {
        setBuffering(false)
    }

    private fun fold() {
        val startedAt = playStartRt ?: return
        val now = SystemClock.elapsedRealtime()
        if (now > startedAt) {
            val delta = now - startedAt
            accumulatedMs += delta
            val event = current
            if (event != null) {
                val speed = player.playbackParameters.speed
                speedMs[speed] = (speedMs[speed] ?: 0L) + delta
                val output = currentOutput
                val key = "${output.type}\u0000${output.name ?: ""}"
                outputMs[key] = (outputMs[key] ?: 0L) + delta
                outputNames[key] = output.name
                if (lyricsVisible) event.lyricsMs += delta
                if (EnergyStats.isForegroundNow()) event.foregroundMs += delta
                if (!EnergyStats.isScreenOnNow()) event.screenOffMs += delta
            }
        }
        currentOutput = outputNow()
        playStartRt = if (player.isPlaying) now else null
    }

    private fun chooseOutput(event: PlayEvent) {
        val best = outputMs.maxByOrNull { it.value }
        if (best == null) {
            event.outputType = currentOutput.type
            event.outputName = currentOutput.name
            return
        }
        val parts = best.key.split('\u0000')
        event.outputType = parts.getOrNull(0)?.takeIf { it.isNotBlank() } ?: "speaker"
        event.outputName = outputNames[best.key] ?: parts.getOrNull(1)?.takeIf { it.isNotBlank() }
    }

    private fun chooseSpeed(event: PlayEvent) {
        val best = speedMs.maxByOrNull { it.value }?.key
        event.speed = (best ?: player.playbackParameters.speed).toDouble()
    }

    private fun repeatName(mode: Int): String = when (mode) {
        Player.REPEAT_MODE_ONE -> "one"
        Player.REPEAT_MODE_ALL -> "all"
        else -> "off"
    }

    private fun saveNow(emit: Boolean) {
        val event = current ?: return
        event.msPlayed = accumulatedMs
        event.stallMs = stallNow()
        event.checkpointMs = System.currentTimeMillis()
        db.updatePlay(event)
        lastSaveRt = SystemClock.elapsedRealtime()
        if (emit) {
            onChanged(event)
            lastEmitRt = lastSaveRt
        }
    }

    private fun schedulePauseTimeout(event: PlayEvent) {
        cancelPauseTimeout()
        pauseStartWall = System.currentTimeMillis()
        val endAtPause = pauseStartWall
        val runnable = Runnable {
            pauseTimeout = null
            if (player.isPlaying) return@Runnable
            if (current?.id != event.id) return@Runnable
            close(ReasonEnd.PAUSE_TIMEOUT, endAtPause)
            resumeReason = ReasonStart.UNKNOWN
        }
        pauseTimeout = runnable
        main.postDelayed(runnable, PAUSE_TIMEOUT_MS)
    }

    private fun cancelPauseTimeout() {
        pauseTimeout?.let { main.removeCallbacks(it) }
        pauseTimeout = null
    }

    private fun maybeScrobble(event: PlayEvent) {
        if (scrobbleAttempted || event.localScrobbled) return
        val cfg = config()
        if (!cfg.scrobble) return
        val item = currentItem ?: return
        val duration = event.durationMs
        val threshold = scrobbleThresholdMs(duration, cfg)
        if (event.msPlayed < threshold) return
        scrobbleAttempted = true
        scrobbler.submit(event.id, item, event.startMs)
    }

    private fun scrobbleThresholdMs(durationMs: Long, cfg: PlayerConfig): Long {
        if (durationMs in 1L until 30_000L) return durationMs
        val percentMs = if (durationMs > 0) {
            (durationMs.toDouble() * cfg.scrobblePercent / 100.0).toLong()
        } else {
            Long.MAX_VALUE
        }
        val maxMs = (cfg.scrobbleMaxSeconds.coerceAtLeast(0.0) * 1000.0).toLong()
        val threshold = minOf(percentMs, maxMs)
        return threshold.coerceAtLeast(30_000L)
    }
}
