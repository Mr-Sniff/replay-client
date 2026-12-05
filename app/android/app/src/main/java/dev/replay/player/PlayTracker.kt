package dev.replay.player

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.Player

/**
 * Owns the currently open play record.
 *
 * Time accounting is done from SystemClock.elapsedRealtime() deltas and only while
 * player.isPlaying is true, so buffering and pauses never count. The open record is written
 * to SQLite every 10 seconds and on every pause, and the pause timeout closes it with
 * "pause-timeout" at the moment the pause started if it lasts longer than 30 minutes.
 */
class PlayTracker(
    private val player: Player,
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

    private var currentItem: TrackItem? = null
    private val main = Handler(Looper.getMainLooper())

    private var playStartRt: Long? = null
    private var accumulatedMs = 0L
    private var lastSaveRt = 0L
    private var lastEmitRt = 0L
    private var pauseStartWall = 0L
    private var pauseTimeout: Runnable? = null
    private var scrobbleAttempted = false

    /**
     * Close the previous record (if any) and open a new one for [track]. [endReason] is the
     * reason recorded for the previous play; null means "unknown" (the usual case is that the
     * caller already closed it explicitly).
     */
    fun start(
        track: TrackItem,
        startReason: ReasonStart,
        endReason: ReasonEnd?,
        fromDownload: Boolean,
        durationMs: Long,
    ) {
        close(endReason ?: ReasonEnd.UNKNOWN, System.currentTimeMillis())
        val cfg = config()
        val now = System.currentTimeMillis()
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
        )
        current = event
        currentItem = track
        accumulatedMs = 0L
        playStartRt = if (player.isPlaying) SystemClock.elapsedRealtime() else null
        lastSaveRt = SystemClock.elapsedRealtime()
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
        event.msPlayed = accumulatedMs
        maybeScrobble(event)
        cancelPauseTimeout()
        event.endMs = endMs
        event.reasonEnd = reasonEnd
        event.msPlayed = accumulatedMs
        event.offline = event.offline || !NetworkMonitor.online
        event.checkpointMs = System.currentTimeMillis()
        current = null
        currentItem = null
        playStartRt = null
        accumulatedMs = 0L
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
        if (player.isPlaying && playStartRt == null) {
            playStartRt = SystemClock.elapsedRealtime()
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

    /** Called once per second by the service. */
    fun tick() {
        val event = current ?: return
        fold()
        if (event.durationMs <= 0) {
            val playerDuration = player.duration
            if (playerDuration != C.TIME_UNSET && playerDuration > 0) {
                event.durationMs = playerDuration
            }
        }
        event.msPlayed = accumulatedMs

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

    fun onSeek() {
        current?.let { it.seeks += 1 }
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
        return event.copy()
    }

    /* --------------------------------------------------------------------- */

    private fun fold() {
        val startedAt = playStartRt ?: return
        val now = SystemClock.elapsedRealtime()
        if (now > startedAt) accumulatedMs += now - startedAt
        playStartRt = if (player.isPlaying) now else null
    }

    private fun saveNow(emit: Boolean) {
        val event = current ?: return
        event.msPlayed = accumulatedMs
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
