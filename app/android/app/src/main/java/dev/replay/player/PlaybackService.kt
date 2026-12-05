package dev.replay.player

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.math.pow

/**
 * The native player. Owns one ExoPlayer plus a MediaSession, which gives the notification,
 * lock screen, Bluetooth/headset buttons and audio focus. All queue operations, tracking and
 * downloads keep running when the WebView is gone.
 */
class PlaybackService : MediaSessionService() {

    companion object {
        @Volatile
        var instance: PlaybackService? = null
            private set

        /** 'levels' is polled at ~30 Hz while an audio-reactive screen is open. */
        private const val LEVELS_INTERVAL_MS = 33L

        /**
         * When the tap starts mid-stream the frames it sees now will reach the speaker a sink
         * buffer later; this delay lines the first emitted frame up with what is heard.
         */
        private const val LEVELS_START_LATENCY_MS = 200L
    }

    private lateinit var player: ExoPlayer
    private lateinit var session: MediaSession
    private lateinit var db: Db
    private lateinit var tracker: PlayTracker
    private lateinit var scrobbler: Scrobbler

    /* Audio-reactive levels: the tee lives in the audio sink, the ring hands frames to the UI. */
    private val levelRing = LevelRing()
    private val levelTap = LevelTap(levelRing)
    private val levelsScratch = LevelFrame()
    private var levelsEnabled = false
    private var levelsPolling = false
    private var levelsEpoch = -1
    private var levelsBaseFrames = 0L
    private var levelsBasePositionMs = 0L
    private var levelsLastStamp = Long.MIN_VALUE

    @Volatile
    private var config = PlayerConfig()
    private var lastError: String? = null
    private var lastTrack: TrackItem? = null

    /* Saved-session restore: tracks are kept so configure() can refresh their URLs. */
    private var sessionRestored = false
    private var sessionTracks: List<TrackItem> = emptyList()
    private var restoringSession = false
    private var saveScheduled = false
    private var saveTick = 0
    private val saveRunnable = Runnable {
        saveScheduled = false
        saveSession()
    }

    private val main = Handler(Looper.getMainLooper())

    /** Set while replace-the-queue commands are running, so their transitions are not tracked. */
    private var suppressTransition = false
    private var suppressAutoRecord = false
    private var ignoreNextSeek = false
    private var pendingStartReason: ReasonStart? = null
    private var pendingEndReason: ReasonEnd? = null
    private var lastMediaIndex = -1

    private val networkListener: (NetworkState) -> Unit = { state ->
        if (state.online) scrobbler.retryPending()
        emitState()
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        EnergyStats.init(this)

        NetworkMonitor.init(this)
        db = Db.get(this)
        config = ConfigStore.loadConfig(this)
        Downloads.get(this).init()

        player = ExoPlayer.Builder(this, LevelsRenderersFactory(this, levelTap))
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                /* handleAudioFocus= */ true
            )
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        player.repeatMode = Player.REPEAT_MODE_OFF

        scrobbler = Scrobbler(db) { config }
        tracker = PlayTracker(player, db, { config }, scrobbler) { event ->
            event?.let { EventBus.emitPlay(it.toJson()) }
        }
        scrobbler.onScrobbled = { playId -> tracker.onScrobbled(playId) }
        player.addListener(playerListener)

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        session = MediaSession.Builder(this, player)
            .setSessionActivity(sessionActivity)
            .build()
        // Register the session with the service now: without a MediaController connection
        // nothing else would add it, and the notification / foreground service would never
        // appear.
        addSession(session)

        // Any record left open in a previous process is orphaned: close it at its checkpoint.
        db.closeOpenPlaysOnStartup()

        restoreSession()

        NetworkMonitor.addListener(networkListener)
        ServiceHub.attach(this)
        startTickers()
        if (NetworkMonitor.online) scrobbler.retryPending()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    /* --------------------------------------------------------------------- */
    /* Player events                                                          */
    /* --------------------------------------------------------------------- */

    private val playerListener = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            DiagLog.log(
                "mediaItemTransition index=${player.currentMediaItemIndex} " +
                    "reason=${transitionName(reason)} item=${mediaItem?.mediaId ?: "null"}"
            )
            if (mediaItem == null) {
                lastMediaIndex = -1
                return
            }
            if (suppressTransition) {
                suppressTransition = false
                lastMediaIndex = player.currentMediaItemIndex
                return
            }

            val track = trackOf(mediaItem)
            if (track == null) return

            // A queue edit / remote skip that only makes an item current while nothing is
            // playing must not open a play record.
            if (pendingStartReason == null && pendingEndReason == null &&
                tracker.current == null && !player.isPlaying
            ) {
                lastMediaIndex = player.currentMediaItemIndex
                emitQueue()
                return
            }

            val startReason: ReasonStart
            val endReason: ReasonEnd
            if (pendingStartReason != null || pendingEndReason != null) {
                startReason = pendingStartReason ?: ReasonStart.UNKNOWN
                endReason = pendingEndReason ?: ReasonEnd.UNKNOWN
            } else {
                when (reason) {
                    Player.MEDIA_ITEM_TRANSITION_REASON_AUTO,
                    Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> {
                        startReason = ReasonStart.TRACKDONE
                        endReason = ReasonEnd.TRACKDONE
                    }
                    Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> {
                        val backward = isBackward(player.currentMediaItemIndex, lastMediaIndex)
                        startReason = if (backward) ReasonStart.BACKBTN else ReasonStart.FWDBTN
                        endReason = if (backward) ReasonEnd.BACKBTN else ReasonEnd.FWDBTN
                    }
                    else -> {
                        startReason = ReasonStart.UNKNOWN
                        endReason = ReasonEnd.UNKNOWN
                    }
                }
            }
            pendingStartReason = null
            pendingEndReason = null
            lastMediaIndex = player.currentMediaItemIndex
            lastError = null

            tracker.start(
                track = track,
                startReason = startReason,
                endReason = endReason,
                fromDownload = isDownloaded(mediaItem),
                durationMs = track.durationMs,
            )
            lastTrack = track
            // While playing, the local/stream split changes with the item: keep the battery
            // breakdown's playing bucket in step with what is actually coming out of the speaker.
            EnergyStats.setPlaying(player.isPlaying, isDownloaded(mediaItem))
            applyReplayGain(track)

            // A repeat / single-item next also reports a SEEK discontinuity; it belongs to
            // the transition we just recorded, not to a user seek inside the new play.
            ignoreNextSeek = true
            main.post { ignoreNextSeek = false }

            emitQueue()
            emitState()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            EnergyStats.setPlaying(isPlaying, player.currentMediaItem?.let { isDownloaded(it) } == true)
            if (isPlaying) {
                val wasRestored = sessionRestored
                sessionRestored = false
                tracker.closeIfPauseExpired()
                ensureRecord(
                    remoteStart = true,
                    startReason = if (wasRestored) ReasonStart.APPLOAD else null,
                )
                tracker.onPlayingStarted()
            } else {
                tracker.onPlayingStopped()
                saveSession()
            }
            if (levelsEnabled) {
                if (isPlaying) {
                    // Pause does not move the media clock or the frame stamps, so the existing
                    // mapping is still valid; just resume picking frames.
                    startLevelsPolling()
                } else {
                    stopLevelsPolling(emitZero = true)
                }
            }
            emitState()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            emitState()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            DiagLog.log(
                "playbackState=${playbackStateName(playbackState)} " +
                    "mediaItemCount=${player.mediaItemCount} index=${player.currentMediaItemIndex}"
            )
            when (playbackState) {
                Player.STATE_READY -> lastError = null
                Player.STATE_ENDED -> tracker.close(ReasonEnd.TRACKDONE)
            }
            emitState()
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            DiagLog.log(
                "positionDiscontinuity reason=${discontinuityName(reason)} " +
                    "old=${oldPosition.mediaItemIndex}@${oldPosition.positionMs} " +
                    "new=${newPosition.mediaItemIndex}@${newPosition.positionMs}"
            )
            // A seek or auto transition moves the media clock: re-anchor the level timestamps so
            // the ring does not keep matching frames from the old position.
            if (levelsEnabled) {
                rebaseLevels(extraDelayMs = LEVELS_START_LATENCY_MS)
            }
            if (reason != Player.DISCONTINUITY_REASON_SEEK) return
            if (ignoreNextSeek) {
                ignoreNextSeek = false
                return
            }
            if (oldPosition.mediaItemIndex != newPosition.mediaItemIndex) return
            tracker.onSeek()
            scheduleSessionSave()
            emitState()
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            emitQueue()
            emitState()
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            scheduleSessionSave()
            emitState()
        }

        override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
            scheduleSessionSave()
            emitQueue()
            emitState()
        }

        override fun onPlayerError(error: PlaybackException) {
            lastError = error.message ?: "Playback error"
            DiagLog.log(
                "playerError code=${PlaybackException.getErrorCodeName(error.errorCode)} " +
                    "message=${DiagLog.stripUrl(error.message ?: "")} " +
                    "cause=${error.cause?.let { DiagLog.throwable(it) } ?: "none"}"
            )
            emitState()
        }
    }

    /* --------------------------------------------------------------------- */
    /* Commands used by the plugin                                            */
    /* --------------------------------------------------------------------- */

    fun updateConfig(newConfig: PlayerConfig) {
        config = newConfig
        refreshRestoredUrls()
        applyReplayGain(lastTrack ?: currentTrack())
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun setQueue(
        items: List<TrackItem>,
        startIndex: Int,
        startPositionMs: Long,
        shuffle: Boolean?,
        reason: ReasonStart,
    ) {
        pendingStartReason = null
        pendingEndReason = null
        ignoreNextSeek = true
        suppressAutoRecord = true
        lastError = null
        sessionRestored = false
        sessionTracks = emptyList()
        try {
            tracker.close(ReasonEnd.FWDBTN)
            if (items.isEmpty()) {
                player.stop()
                player.clearMediaItems()
                lastTrack = null
                lastMediaIndex = -1
                PlaybackSessionStore.clear(this, sync = true)
            } else {
                val mediaItems = items.map { buildMediaItem(it) }
                val index = startIndex.coerceIn(0, mediaItems.lastIndex)
                suppressTransition = true
                if (shuffle != null) player.shuffleModeEnabled = shuffle
                player.setMediaItems(mediaItems, index, startPositionMs.coerceAtLeast(0L))
                if (shuffle == true && mediaItems.size > 1) {
                    // ExoPlayer's default shuffle order puts the chosen start item somewhere in the
                    // middle, so with repeat off the tracks before it never play. Put the tapped
                    // track first and shuffle the rest, matching the web fallback and expectations.
                    val rest = (0 until mediaItems.size).filter { it != index }.shuffled()
                    val order = (listOf(index) + rest).toIntArray()
                    player.setShuffleOrder(
                        androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                            order,
                            System.nanoTime()
                        )
                    )
                }
                tracker.start(
                    track = items[index],
                    startReason = reason,
                    endReason = null,
                    fromDownload = isDownloaded(mediaItems[index]),
                    durationMs = items[index].durationMs,
                )
                lastTrack = items[index]
                lastMediaIndex = player.currentMediaItemIndex
                applyReplayGain(items[index])
                player.prepare()
                player.playWhenReady = true
            }
        } catch (e: Exception) {
            lastError = e.message ?: "Could not start playback"
        } finally {
            suppressTransition = false
            suppressAutoRecord = false
            ignoreNextSeek = false
            main.post { ignoreNextSeek = false }
        }
        emitQueue()
        emitState()
    }

    fun play() {
        if (player.mediaItemCount == 0) return
        if (player.playbackState == Player.STATE_ENDED) {
            pendingStartReason = ReasonStart.UNKNOWN
            player.seekTo(0, 0L)
        }
        if (player.playbackState == Player.STATE_IDLE) player.prepare()
        // A queue restored from the saved session has no play record yet: pressing play
        // continues that session rather than starting a new one out of nowhere.
        val startReason = if (sessionRestored && tracker.current == null) {
            ReasonStart.APPLOAD
        } else {
            null
        }
        ensureRecord(remoteStart = false, startReason = startReason)
        player.playWhenReady = true
        lastError = null
        scheduleSessionSave()
        emitState()
    }

    fun pause() {
        player.pause()
        saveSession()
        emitState()
    }

    fun toggle() {
        if (player.playWhenReady) pause() else play()
    }

    fun next() {
        DiagLog.log(
            "next() count=${player.mediaItemCount} index=${player.currentMediaItemIndex} " +
                "hasNext=${player.hasNextMediaItem()} playing=${player.isPlaying} " +
                "shuffle=${player.shuffleModeEnabled} repeat=${repeatName(player.repeatMode)}"
        )
        if (player.mediaItemCount == 0) return
        // Walk the play order ourselves. seekToNextMediaItem() returns the same item when
        // repeat is ONE, so a manual "next" looked like it did nothing on a phone.
        val order = playOrderIndices()
        val position = order.indexOf(player.currentMediaItemIndex)
        val nextPosition = when {
            position < 0 -> -1
            position + 1 < order.size -> position + 1
            player.repeatMode == Player.REPEAT_MODE_ALL -> 0
            else -> -1
        }
        if (nextPosition < 0) {
            DiagLog.log("next() ignored: end of queue")
            return
        }
        pendingEndReason = ReasonEnd.FWDBTN
        pendingStartReason = ReasonStart.FWDBTN
        if (position < 0) player.seekToNextMediaItem() else player.seekTo(order[nextPosition], 0L)
        if (pendingStartReason != null) {
            // No transition happened (single item wrapping to itself).
            pendingStartReason = null
            pendingEndReason = null
        }
        emitState()
    }

    fun previous() {
        DiagLog.log(
            "previous() count=${player.mediaItemCount} index=${player.currentMediaItemIndex} " +
                "position=${player.currentPosition} hasNext=${player.hasNextMediaItem()} " +
                "hasPrevious=${player.hasPreviousMediaItem()} shuffle=${player.shuffleModeEnabled}"
        )
        if (player.mediaItemCount == 0) return
        if (player.currentPosition > 3000L) {
            // Restarting the song is a seek, not a new play record.
            player.seekTo(0L)
            emitState()
            return
        }
        // As with next(), don't let repeat ONE turn "previous" into "restart this song".
        val order = playOrderIndices()
        val position = order.indexOf(player.currentMediaItemIndex)
        val previousPosition = when {
            position > 0 -> position - 1
            position == 0 && player.repeatMode == Player.REPEAT_MODE_ALL -> order.lastIndex
            else -> -1
        }
        if (previousPosition < 0) {
            pendingStartReason = null
            pendingEndReason = null
            player.seekTo(0L)
            emitState()
            return
        }
        pendingEndReason = ReasonEnd.BACKBTN
        pendingStartReason = ReasonStart.BACKBTN
        player.seekTo(order[previousPosition], 0L)
        if (pendingStartReason != null) {
            pendingStartReason = null
            pendingEndReason = null
        }
        emitState()
    }

    fun seekTo(positionMs: Long) {
        DiagLog.log(
            "seekTo($positionMs) count=${player.mediaItemCount} " +
                "index=${player.currentMediaItemIndex} hasNext=${player.hasNextMediaItem()} " +
                "duration=${player.duration}"
        )
        player.seekTo(positionMs.coerceAtLeast(0L))
        emitState()
    }

    fun skipTo(index: Int) {
        DiagLog.log(
            "skipTo($index) count=${player.mediaItemCount} " +
                "mediaIndex=${player.currentMediaItemIndex} shuffle=${player.shuffleModeEnabled}"
        )
        val order = playOrderIndices()
        if (index !in order.indices) return
        val mediaIndex = order[index]
        if (mediaIndex == player.currentMediaItemIndex) {
            player.seekTo(0L)
            if (player.playbackState == Player.STATE_IDLE) player.prepare()
            player.playWhenReady = true
            emitState()
            return
        }
        pendingEndReason = ReasonEnd.FWDBTN
        pendingStartReason = ReasonStart.CLICKROW
        player.seekTo(mediaIndex, 0L)
        if (pendingStartReason != null) {
            pendingStartReason = null
            pendingEndReason = null
        }
        if (player.playbackState == Player.STATE_IDLE) player.prepare()
        player.playWhenReady = true
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun addNext(items: List<TrackItem>) {
        if (items.isEmpty()) return
        sessionRestored = false
        val mediaItems = items.map { buildMediaItem(it) }
        val count = player.mediaItemCount
        val shuffled = player.shuffleModeEnabled
        val oldOrder = playOrderIndices().toList()
        val index = if (count == 0) {
            0
        } else {
            (player.currentMediaItemIndex + 1).coerceAtMost(count)
        }
        player.addMediaItems(index, mediaItems)
        if (shuffled && count > 0) {
            // Appending to the timeline is not enough with shuffle on: ExoPlayer inserts the new
            // items at random positions in the play order. Put them right after the current item.
            val added = mediaItems.size
            val order = oldOrder.map { if (it >= index) it + added else it }.toMutableList()
            val currentPosition = order.indexOf(player.currentMediaItemIndex)
            val insertAt = if (currentPosition >= 0) currentPosition + 1 else order.size
            order.addAll(insertAt, (index until index + added).toList())
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    order.toIntArray(),
                    System.nanoTime()
                )
            )
        }
        lastMediaIndex = player.currentMediaItemIndex
        emitQueue()
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun addToQueue(items: List<TrackItem>) {
        if (items.isEmpty()) return
        sessionRestored = false
        val count = player.mediaItemCount
        val shuffled = player.shuffleModeEnabled
        val oldOrder = playOrderIndices().toList()
        player.addMediaItems(items.map { buildMediaItem(it) })
        if (shuffled && count > 0) {
            // Match the web fallback: appended tracks join the end of the play order.
            val order = oldOrder + (count until count + items.size)
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    order.toIntArray(),
                    System.nanoTime()
                )
            )
        }
        lastMediaIndex = player.currentMediaItemIndex
        emitQueue()
        emitState()
    }

    fun removeAt(index: Int) {
        val order = playOrderIndices()
        if (index !in order.indices) return
        sessionRestored = false
        val mediaIndex = order[index]
        val wasCurrent = mediaIndex == player.currentMediaItemIndex
        if (wasCurrent) {
            pendingEndReason = ReasonEnd.UNKNOWN
            pendingStartReason = ReasonStart.UNKNOWN
        }
        player.removeMediaItem(mediaIndex)
        if (wasCurrent && player.mediaItemCount == 0) {
            tracker.close(ReasonEnd.UNKNOWN)
        }
        lastMediaIndex = player.currentMediaItemIndex
        emitQueue()
        emitState()
    }

    @OptIn(UnstableApi::class)
    fun move(from: Int, to: Int) {
        val order = playOrderIndices()
        if (from !in order.indices || to !in order.indices || from == to) return
        sessionRestored = false
        if (player.shuffleModeEnabled) {
            // The UI moves rows in play order. Moving timeline items would leave the shuffle order
            // untouched, so rebuild the shuffle order exactly as the user sees it.
            val next = order.toMutableList()
            val item = next.removeAt(from)
            next.add(to, item)
            player.setShuffleOrder(
                androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                    next.toIntArray(),
                    System.nanoTime()
                )
            )
        } else {
            player.moveMediaItem(order[from], order[to])
        }
        lastMediaIndex = player.currentMediaItemIndex
        emitQueue()
        emitState()
    }

    fun clearQueue() {
        pendingStartReason = null
        pendingEndReason = null
        suppressTransition = true
        sessionRestored = false
        sessionTracks = emptyList()
        main.removeCallbacks(saveRunnable)
        saveScheduled = false
        try {
            tracker.close(ReasonEnd.ENDPLAY)
            player.stop()
            player.clearMediaItems()
            lastTrack = null
            lastMediaIndex = -1
        } finally {
            suppressTransition = false
        }
        PlaybackSessionStore.clear(this, sync = true)
        emitQueue()
        emitState()
    }

    fun setShuffle(enabled: Boolean) {
        player.shuffleModeEnabled = enabled
        emitQueue()
        emitState()
    }

    fun setRepeat(mode: String) {
        player.repeatMode = when (mode.lowercase()) {
            "one" -> Player.REPEAT_MODE_ONE
            "all" -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }
        emitState()
    }

    /**
     * Turns the PCM tap on/off. Analysis is skipped entirely while off, and no 'levels' events are
     * sent. Switching on while playing starts a fresh epoch and waits out the sink buffer so the
     * visuals line up with the speaker.
     */
    fun setVisualizer(enabled: Boolean) {
        if (levelsEnabled == enabled) return
        EnergyStats.sampleNow()
        levelsEnabled = enabled
        levelTap.setEnabled(enabled)
        if (enabled) {
            levelsEpoch = levelRing.epoch
            levelsBaseFrames = 0L
            levelsBasePositionMs = positionMs() +
                if (player.isPlaying) LEVELS_START_LATENCY_MS else 0L
            levelsLastStamp = Long.MIN_VALUE
            if (player.isPlaying) {
                startLevelsPolling()
            } else {
                emitZeroLevels()
            }
        } else {
            stopLevelsPolling(emitZero = levelsPolling)
        }
        // Re-baseline so the next elapsed stretch is charged to the new visualizer state.
        EnergyStats.sampleNow()
    }

    /* --------------------------------------------------------------------- */
    /* Reads used by the plugin                                               */
    /* --------------------------------------------------------------------- */

    /** Battery breakdown hooks: cheap volatile reads, no player commands. */
    fun isPlayingNow(): Boolean = ::player.isInitialized && player.isPlaying

    fun isLocalNow(): Boolean =
        ::player.isInitialized && player.currentMediaItem?.let { isDownloaded(it) } == true

    fun visualizerActive(): Boolean = levelsEnabled

    fun visualizerFrames(): Long = levelTap.analysisFrames

    fun stateJson(): JSONObject {
        val count = player.mediaItemCount
        val item = player.currentMediaItem
        val track = item?.let { trackOf(it) }
        val playerDuration = player.duration
        val duration = when {
            playerDuration != C.TIME_UNSET && playerDuration > 0 -> playerDuration
            track != null && track.durationMs > 0 -> track.durationMs
            else -> 0L
        }
        return JSONObject().apply {
            put("playing", player.isPlaying)
            put("buffering", player.playbackState == Player.STATE_BUFFERING)
            put("index", if (count == 0) -1 else playOrderPosition(player.currentMediaItemIndex))
            put("current", track?.toJson() ?: JSONObject.NULL)
            put("positionMs", if (count == 0) 0L else player.currentPosition.coerceAtLeast(0L))
            put("durationMs", duration)
            put("shuffle", player.shuffleModeEnabled)
            put("repeat", repeatName(player.repeatMode))
            put("fromDownload", item?.let { isDownloaded(it) } ?: false)
            lastError?.let { put("error", it) }
        }
    }

    fun queueJson(): JSONObject {
        val order = playOrderIndices()
        val items = JSONArray()
        for (mediaIndex in order) {
            val item = player.getMediaItemAt(mediaIndex)
            trackOf(item)?.let { items.put(it.toJson()) }
        }
        val current = if (order.isEmpty()) {
            -1
        } else {
            val position = order.indexOf(player.currentMediaItemIndex)
            if (position < 0) -1 else position
        }
        return JSONObject().apply {
            put("items", items)
            put("index", current)
        }
    }

    fun getPlays(limit: Int, beforeStart: String?, sinceStart: String?): List<PlayEvent> {
        val before = parseIsoUtc(beforeStart)
        val since = parseIsoUtc(sinceStart)
        val rows = db.getPlays(limit, before, since).toMutableList()
        val live = tracker.snapshot()
        if (live != null &&
            (before == null || live.startMs < before) &&
            (since == null || live.startMs >= since)
        ) {
            val index = rows.indexOfFirst { it.id == live.id }
            if (index >= 0) rows[index] = live else rows.add(0, live)
        }
        rows.sortByDescending { it.startMs }
        return rows
    }

    fun deletePlay(id: String) {
        if (tracker.current?.id == id) tracker.close(ReasonEnd.UNKNOWN)
        db.deletePlay(id)
    }

    fun clearPlays() {
        if (tracker.current != null) tracker.close(ReasonEnd.UNKNOWN)
        db.clearPlays()
    }

    /* --------------------------------------------------------------------- */
    /* Internals                                                              */
    /* --------------------------------------------------------------------- */

    /* --------------------------------------------------------------------- */
    /* Session persistence                                                    */
    /* --------------------------------------------------------------------- */

    /**
     * Rebuild the queue saved by a previous process. The player stays paused: Continue in the
     * UI is what actually starts playback (and opens a play record with reasonStart=appload).
     */
    @OptIn(UnstableApi::class)
    private fun restoreSession() {
        val saved = PlaybackSessionStore.load(this) ?: return
        if (saved.items.isEmpty()) {
            PlaybackSessionStore.clear(this)
            return
        }
        restoringSession = true
        try {
            val tracks = saved.items.map { refreshTrackUrls(it) }
            val mediaItems = tracks.map { buildMediaItem(it) }
            if (mediaItems.isEmpty()) return
            val index = saved.index.coerceIn(0, mediaItems.lastIndex)
            player.repeatMode = repeatMode(saved.repeat)
            player.shuffleModeEnabled = saved.shuffle
            player.setMediaItems(mediaItems, index, saved.positionMs.coerceAtLeast(0L))
            if (saved.shuffle && mediaItems.size > 1) {
                player.setShuffleOrder(
                    androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder(
                        saved.order.toIntArray(),
                        System.nanoTime()
                    )
                )
            }
            player.prepare()
            lastTrack = tracks[index]
            lastMediaIndex = index
            applyReplayGain(tracks[index])
            sessionTracks = tracks
            sessionRestored = true
            DiagLog.log(
                "restored session items=${tracks.size} index=$index " +
                    "positionMs=${saved.positionMs} shuffle=${saved.shuffle} repeat=${saved.repeat}"
            )
        } catch (e: Exception) {
            DiagLog.log("restore session failed: ${e.message ?: "unknown"}")
            PlaybackSessionStore.clear(this)
        } finally {
            restoringSession = false
        }
        emitQueue()
        emitState()
    }

    private fun saveSession(sync: Boolean = false) {
        if (!::player.isInitialized || restoringSession) return
        main.removeCallbacks(saveRunnable)
        saveScheduled = false

        val count = player.mediaItemCount
        if (count == 0) {
            PlaybackSessionStore.clear(this, sync)
            return
        }
        val tracks = ArrayList<TrackItem>(count)
        for (i in 0 until count) {
            val track = trackOf(player.getMediaItemAt(i))
            if (track == null) {
                // A missing payload would make the restored queue differ from the real one;
                // don't persist a broken session.
                PlaybackSessionStore.clear(this, sync)
                return
            }
            tracks.add(track)
        }
        val session = PlaybackSession(
            items = tracks,
            order = playOrderIndices().toList(),
            index = player.currentMediaItemIndex.coerceIn(0, tracks.lastIndex),
            positionMs = player.currentPosition.coerceAtLeast(0L),
            shuffle = player.shuffleModeEnabled,
            repeat = repeatName(player.repeatMode),
        )
        PlaybackSessionStore.save(this, session, sync)
    }

    private fun scheduleSessionSave() {
        if (saveScheduled || restoringSession) return
        saveScheduled = true
        main.postDelayed(saveRunnable, 500L)
    }

    /**
     * The service can be created before configure() reaches it. ConfigStore already has the
     * previous credentials, and this makes a later configure() fix stream/cover URLs of the
     * restored queue without touching the user's position or playing state.
     */
    @OptIn(UnstableApi::class)
    private fun refreshRestoredUrls() {
        if (!sessionRestored || sessionTracks.isEmpty()) return
        if (player.isPlaying) return
        if (player.mediaItemCount != sessionTracks.size) return
        val refreshed = sessionTracks.map { refreshTrackUrls(it) }
        if (refreshed == sessionTracks) return
        val index = player.currentMediaItemIndex
        val position = player.currentPosition.coerceAtLeast(0L)
        for (i in refreshed.indices) {
            player.replaceMediaItem(i, buildMediaItem(refreshed[i]))
        }
        if (index in refreshed.indices) player.seekTo(index, position)
        sessionTracks = refreshed
        lastTrack = refreshed.getOrNull(index)
        applyReplayGain(lastTrack)
        DiagLog.log("refreshed restored session urls items=${refreshed.size}")
    }

    /** Saved track JSON carries the URLs from queue time; rebind them to the current config. */
    private fun refreshTrackUrls(track: TrackItem): TrackItem {
        if (config.server.isBlank() || config.user.isBlank() || config.token.isBlank()) return track
        return track.copy(
            streamUrl = refreshUrl(track.streamUrl),
            coverUrl = track.coverUrl?.let { refreshUrl(it) },
            downloadUrl = track.downloadUrl?.let { refreshUrl(it) },
        )
    }

    private fun refreshUrl(url: String): String {
        if (url.isBlank()) return url
        val uri = Uri.parse(url)
        val scheme = uri.scheme ?: return url
        if (scheme != "http" && scheme != "https") return url
        return try {
            val server = Uri.parse(config.server)
            val builder = Uri.Builder()
                .scheme(server.scheme ?: scheme)
                .encodedAuthority(server.encodedAuthority)
                .encodedPath(uri.encodedPath ?: "")
            val authKeys = setOf("u", "t", "s", "v", "c", "f")
            for (name in uri.queryParameterNames) {
                if (name in authKeys) continue
                uri.getQueryParameters(name).forEach { value ->
                    builder.appendQueryParameter(name, value)
                }
            }
            builder.appendQueryParameter("u", config.user)
            builder.appendQueryParameter("t", config.token)
            builder.appendQueryParameter("s", config.salt)
            builder.appendQueryParameter("v", "1.16.1")
            builder.appendQueryParameter("c", config.client)
            builder.appendQueryParameter("f", "json")
            builder.build().toString()
        } catch (_: Exception) {
            url
        }
    }

    private fun repeatMode(mode: String): Int = when (mode.lowercase()) {
        "one" -> Player.REPEAT_MODE_ONE
        "all" -> Player.REPEAT_MODE_ALL
        else -> Player.REPEAT_MODE_OFF
    }

    private fun ensureRecord(remoteStart: Boolean, startReason: ReasonStart? = null) {
        if (suppressAutoRecord) return
        if (tracker.current != null) return
        val item = player.currentMediaItem ?: return
        val track = trackOf(item) ?: return
        val reason = startReason
            ?: tracker.resumeReason
            ?: if (remoteStart) ReasonStart.REMOTE else ReasonStart.UNKNOWN
        tracker.start(
            track = track,
            startReason = reason,
            endReason = null,
            fromDownload = isDownloaded(item),
            durationMs = track.durationMs,
        )
        lastTrack = track
    }

    private fun currentTrack(): TrackItem? = player.currentMediaItem?.let { trackOf(it) }

    private fun trackOf(item: MediaItem): TrackItem? =
        item.mediaMetadata.extras?.getString("track")?.let { TrackItem.fromJson(it) }

    private fun isDownloaded(item: MediaItem): Boolean =
        item.mediaMetadata.extras?.getBoolean("fromDownload") == true

    private fun buildMediaItem(track: TrackItem): MediaItem {
        val downloads = Downloads.get(this)
        val localAudio = downloads.localFile(track)
        val localCover = downloads.localCover(track)

        val extras = Bundle().apply {
            putString("track", track.toJson().toString())
            putBoolean("fromDownload", localAudio != null)
        }
        val artworkUri = when {
            localCover != null -> Uri.fromFile(File(localCover))
            !track.coverUrl.isNullOrBlank() -> Uri.parse(track.coverUrl)
            else -> null
        }
        val metadata = MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artist)
            .setAlbumTitle(track.album)
            .setArtworkUri(artworkUri)
            .setExtras(extras)
            .build()

        val builder = MediaItem.Builder()
            .setMediaId(track.id)
            .setMediaMetadata(metadata)
        if (localAudio != null) {
            builder.setUri(Uri.fromFile(localAudio))
        } else if (track.streamUrl.isNotBlank()) {
            builder.setUri(Uri.parse(track.streamUrl))
        }
        return builder.build()
    }

    private fun applyReplayGain(track: TrackItem?) {
        if (track == null) {
            player.volume = 1f
            return
        }
        val gainDb = when (config.replayGain) {
            "track" -> track.replayGainTrack ?: track.replayGainAlbum
            "album" -> track.replayGainAlbum ?: track.replayGainTrack
            else -> null
        }
        player.volume = if (gainDb == null) {
            1f
        } else {
            val linear = 10.0.pow((gainDb + config.replayGainPreampDb) / 20.0)
            linear.coerceIn(0.0, 1.0).toFloat()
        }
    }

    /** The queue in play order: identity when unshuffled, the ExoPlayer shuffle order otherwise. */
    @OptIn(UnstableApi::class)
    private fun playOrderIndices(): IntArray {
        val count = player.mediaItemCount
        if (count <= 0) return IntArray(0)
        if (count == 1) return intArrayOf(0)
        if (!player.shuffleModeEnabled) return IntArray(count) { it }

        val shuffleOrder = player.getShuffleOrder()
        val seen = BooleanArray(count)
        val result = IntArray(count)
        var index = shuffleOrder.getFirstIndex()
        var written = 0
        while (written < count && index in 0 until count && !seen[index]) {
            seen[index] = true
            result[written++] = index
            index = shuffleOrder.getNextIndex(index)
        }
        if (written < count) {
            for (i in 0 until count) {
                if (!seen[i]) result[written++] = i
            }
        }
        return result
    }

    private fun playOrderPosition(mediaIndex: Int): Int {
        if (mediaIndex < 0 || player.mediaItemCount == 0) return -1
        val order = playOrderIndices()
        val position = order.indexOf(mediaIndex)
        return if (position < 0) -1 else position
    }

    private fun isBackward(newIndex: Int, oldIndex: Int): Boolean {
        if (oldIndex < 0) return false
        val order = playOrderIndices()
        val oldPosition = order.indexOf(oldIndex)
        val newPosition = order.indexOf(newIndex)
        if (oldPosition < 0 || newPosition < 0) return newIndex < oldIndex
        if (order.size > 1 && newPosition == 0 && oldPosition == order.size - 1) return false
        if (order.size > 1 && oldPosition == 0 && newPosition == order.size - 1) return true
        return newPosition < oldPosition
    }

    private fun repeatName(mode: Int): String = when (mode) {
        Player.REPEAT_MODE_ONE -> "one"
        Player.REPEAT_MODE_ALL -> "all"
        else -> "off"
    }

    private fun transitionName(reason: Int): String = when (reason) {
        Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> "repeat"
        Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> "auto"
        Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "seek"
        Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED -> "playlist"
        else -> "other($reason)"
    }

    private fun discontinuityName(reason: Int): String = when (reason) {
        Player.DISCONTINUITY_REASON_AUTO_TRANSITION -> "auto"
        Player.DISCONTINUITY_REASON_SEEK -> "seek"
        Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT -> "seek-adjustment"
        Player.DISCONTINUITY_REASON_SKIP -> "skip"
        Player.DISCONTINUITY_REASON_INTERNAL -> "internal"
        else -> "other($reason)"
    }

    private fun playbackStateName(state: Int): String = when (state) {
        Player.STATE_IDLE -> "idle"
        Player.STATE_BUFFERING -> "buffering"
        Player.STATE_READY -> "ready"
        Player.STATE_ENDED -> "ended"
        else -> "other($state)"
    }

    private fun emitState() {
        if (!::player.isInitialized) return
        EventBus.emitState(stateJson())
    }

    private fun emitQueue() {
        if (!::player.isInitialized) return
        EventBus.emitQueue(queueJson())
        scheduleSessionSave()
    }

    private fun positionMs(): Long =
        if (::player.isInitialized) player.currentPosition.coerceAtLeast(0L) else 0L

    /* --------------------------------------------------------------------- */
    /* Audio levels                                                           */
    /* --------------------------------------------------------------------- */

    private fun rebaseLevels(extraDelayMs: Long) {
        levelsEpoch = levelRing.epoch
        levelsBaseFrames = levelTap.framesSinceFlush
        levelsBasePositionMs = positionMs() + extraDelayMs
        levelsLastStamp = Long.MIN_VALUE
    }

    private fun startLevelsPolling() {
        levelsPolling = true
        main.removeCallbacks(levelsTicker)
        main.post(levelsTicker)
    }

    private fun stopLevelsPolling(emitZero: Boolean) {
        levelsPolling = false
        main.removeCallbacks(levelsTicker)
        if (emitZero) emitZeroLevels()
    }

    /**
     * Picks the analysed frame whose input-frame stamp corresponds to the position currently being
     * heard. Frames are produced ahead of the speaker, so matching instead of "take the newest"
     * keeps the visuals in time. Frames the tap has not reached yet simply wait for the next tick.
     */
    private fun emitLevelsFrame() {
        val sampleRate = levelTap.sampleRate
        if (sampleRate <= 0) return
        val position = positionMs()
        val epoch = levelRing.epoch
        if (epoch != levelsEpoch) {
            // The sink was flushed/seeked: frame zero belongs to the new stream position.
            levelsEpoch = epoch
            levelsBaseFrames = 0L
            levelsBasePositionMs = position
            levelsLastStamp = Long.MIN_VALUE
        }
        val frames = levelTap.framesSinceFlush
        if (levelsBaseFrames > frames) levelsBaseFrames = frames
        val target = levelsBaseFrames +
            (position - levelsBasePositionMs) * sampleRate / 1000L
        if (target < 0L) return
        if (!levelRing.read(target, levelsScratch)) return
        if (levelsScratch.stampFrames == levelsLastStamp) return
        levelsLastStamp = levelsScratch.stampFrames
        EventBus.emitLevels(levelsJson(levelsScratch))
    }

    private fun emitZeroLevels() {
        EventBus.emitLevels(JSONObject().apply {
            put("rms", 0f)
            put("peak", 0f)
            put("bands", JSONArray().apply { repeat(LevelAnalyzer.BAND_COUNT) { put(0f) } })
            put("beat", false)
        })
    }

    private fun levelsJson(frame: LevelFrame): JSONObject {
        val bands = JSONArray()
        for (band in frame.bands) bands.put(round3(band))
        return JSONObject().apply {
            put("rms", round3(frame.rms))
            put("peak", round3(frame.peak))
            put("bands", bands)
            put("beat", frame.beat)
        }
    }

    private fun round3(value: Float): Float =
        Math.round(value.coerceIn(0f, 1f) * 1000f) / 1000f

    /* --------------------------------------------------------------------- */
    /* Levels ticker                                                          */
    /* --------------------------------------------------------------------- */

    private val levelsTicker = object : Runnable {
        override fun run() {
            if (!levelsEnabled || !levelsPolling) return
            if (!player.isPlaying) {
                stopLevelsPolling(emitZero = true)
                return
            }
            try {
                emitLevelsFrame()
            } catch (_: Throwable) {
                // Never let the levels ticker die.
            }
            main.postDelayed(this, LEVELS_INTERVAL_MS)
        }
    }

    /* --------------------------------------------------------------------- */
    /* Tickers                                                                */
    /* --------------------------------------------------------------------- */

    private val ticker = object : Runnable {
        override fun run() {
            try {
                if (player.isPlaying) ensureRecord(remoteStart = false)
                tracker.tick()
                if (player.isPlaying) {
                    emitState()
                    saveTick++
                    if (saveTick >= 10) {
                        saveTick = 0
                        saveSession()
                    }
                }
            } catch (_: Throwable) {
                // Never let the ticker die.
            }
            main.postDelayed(this, 1000L)
        }
    }

    private val retryTicker = object : Runnable {
        override fun run() {
            runCatching { scrobbler.retryPending() }
            main.postDelayed(this, 180_000L)
        }
    }

    private fun startTickers() {
        main.removeCallbacks(ticker)
        main.removeCallbacks(retryTicker)
        main.postDelayed(ticker, 1000L)
        main.postDelayed(retryTicker, 180_000L)
    }

    /* --------------------------------------------------------------------- */
    /* Lifecycle                                                              */
    /* --------------------------------------------------------------------- */

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiping the app away while music plays keeps playing (and tracking). If nothing is
        // playing, Media3 stops the service and onDestroy closes the open play with appclose.
        // Save here too: the process may go away without a guaranteed onDestroy.
        runCatching { saveSession(sync = true) }
        runCatching { EnergyStats.flush() }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runCatching { saveSession(sync = true) }
        runCatching {
            EnergyStats.setPlaying(false, false)
            EnergyStats.flush()
        }
        main.removeCallbacks(ticker)
        main.removeCallbacks(retryTicker)
        main.removeCallbacks(levelsTicker)
        main.removeCallbacks(saveRunnable)
        levelsEnabled = false
        levelsPolling = false
        levelTap.setEnabled(false)
        if (::tracker.isInitialized) tracker.close(ReasonEnd.APPCLOSE)
        NetworkMonitor.removeListener(networkListener)
        if (::session.isInitialized) session.release()
        if (::player.isInitialized) player.release()
        instance = null
        ServiceHub.detach(this)
        super.onDestroy()
    }
}
